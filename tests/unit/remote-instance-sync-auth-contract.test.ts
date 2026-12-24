import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'
import type { SyncAuthOutcome } from '../../src/core/remote-instance-bridge.js'

/**
 * sync-auth 六态契约（核验修正规格 §2，写后证据定级，一个 ssh 程序内完成）：
 *   · verified 需要 (a)∧(b) 双指纹 + 唯一活动行 + 前后代际复验通过；
 *   · 仅 (a)（首连 key 已被控制端轮换）→ partial + 固定文案点名 id；
 *   · (a)败(b)成 → 计入生效 + 「无需重跑」专用文案；
 *   · 提交后回执丢失 / 提交时代际变化 → 「结果不能确认」，绝无静默 OK；
 *   · 同 id 多活动行 / 活动位不可读 / integrationID 不可用 → unknown；
 *   · 良性 inactive 历史行不计冲突。
 */

const KEY_A = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-0001'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  runOut: '',
  runCode: 0 as number,
  stdinInputs: [] as string[],
  /** 推杆 stdin 触发时调用（模拟提交期间控制端 auth.json 轮换）。 */
  onStdin: undefined as (() => void) | undefined,
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async () => ({ code: 0, stdout: '', stderr: '' }),
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (command.includes('OCRC-AUTHSYNC-RUN')) {
        peer.stdinInputs.push(String(input))
        peer.onStdin?.()
        return { code: peer.runCode, stdout: peer.runOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')
const { decideAuthSyncV2 } = await import('../../src/core/instance-config.js')

function runOut(o: {
  genPre?: 0 | 1
  genPost?: 0 | 1
  replies?: Array<{ id: string; ok: boolean; reason?: string }>
  credsPost?: Array<{ id: string; key?: string; active?: boolean | '?' }>
  runDone?: boolean
} = {}): string {
  const lines: string[] = [`AUTHFILE ${'1'.repeat(64)}`, '1770000000', 'DB=present']
  lines.push(...makeTranscript().split('\n'))
  lines.push('BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960')
  lines.push('GEN phase=bind ok=1')
  lines.push('ENGINE=running')
  lines.push('CREDS phase=pre')
  lines.push(`GEN phase=pre ok=${o.genPre ?? 1}`)
  if ((o.genPre ?? 1) === 1) {
    for (const r of o.replies ?? []) lines.push(r.ok ? `REPLY ok ${r.id}` : `REPLY err ${r.id} ${r.reason ?? 'HTTP-500'}`)
    lines.push('CREDS phase=post')
    for (const c of o.credsPost ?? []) {
      if (c.key) lines.push(`CRED ${c.id} ${c.active === false ? 0 : 1} ${fp(c.key)} ${c.key.length} ${c.key.slice(-4)}`)
      else lines.push(`CRED ${c.id} ${c.active ?? '?'} no-key(oauth)`)
    }
    lines.push(`GEN phase=post ok=${o.genPost ?? 1}`)
  }
  if (o.runDone !== false) lines.push('RUN_DONE')
  return lines.join('\n') + '\n'
}

describe('sync-auth 六态契约（写后证据定级）', () => {
  let dir: string
  let authPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-credcontract-'))
    authPath = join(dir, 'auth.json')
    peer.runOut = ''
    peer.runCode = 0
    peer.stdinInputs = []
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } }))
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'store.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: APP_VERSION, instancePort: INSTANCE_PORT, enginePath: ENGINE_PIN })
    return { m, store }
  }

  it('verified 基线：同代际提交 + 全量 REPLY + 读回 (a)∧(b) 成立', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    const r: SyncAuthOutcome = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.ok).toBe(true)
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    expect(r.pending).toEqual([])
    expect(r.detail).toContain('凭据已验证 2/2')
    // 冻结元数据 = 本次提交载荷（key）的 sha256 前 12 位
    expect(r.pushedFp?.['synth-a']).toBe(fp(KEY_A))
    expect(r.pushedFp?.['synth-b']).toBe(fp(KEY_B))
    // 一个 ssh 程序、一次载荷；oauth 不进任何下行载荷
    expect(peer.stdinInputs).toHaveLength(1)
    expect(peer.stdinInputs.join('')).not.toContain('oauth')
    expect(JSON.stringify(r)).not.toContain(KEY_A)
    expect(JSON.stringify(r)).not.toContain(KEY_B)
  })

  it('A6 仅 (a)：提交期间控制端轮换（读回=首连 key、控制端=新 key）→ partial 固定文案', async () => {
    const KEY_A2 = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-rotated'
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    // 提交进行中控制端把 synth-a 换成新 key（载荷还是首连 key）
    peer.onStdin = () => writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A2 }, 'synth-b': { type: 'api', key: KEY_B } }))
    const r = await m.syncAuth('demo@peer')
    peer.onStdin = undefined
    expect(r.credentialState).toBe('partial')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('对端已生效首连时的 key，控制端期间已更换（synth-a）——重跑 sync-auth')
  })

  it('A7 (a)败(b)成：提交期间对端被另一写入方写成当前 key → 计入生效 + 「无需重跑」', async () => {
    const KEY_A2 = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-rotated'
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A2, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    // 载荷=首连 key；提交进行中控制端轮换（对端读回=当前 key）
    peer.onStdin = () => writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A2 }, 'synth-b': { type: 'api', key: KEY_B } }))
    const r = await m.syncAuth('demo@peer')
    peer.onStdin = undefined
    expect(r.credentialState).toBe('verified')
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    expect(r.detail).toContain('synth-a：对端已是当前 key（另一写入方生效），本次推送未核——无需重跑')
  })

  it('A8 同 id 多行活动凭据 → unknown，点名行数', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-a', key: 'sk-second-key-000000', active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('synth-a')
    expect(r.detail).toContain('2 行活动凭据')
  })

  it('活动位不可读 / integrationID 不可用 → unknown（不回退）', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [{ id: 'synth-a', active: '?' }, { id: 'synth-b', key: KEY_B, active: true }],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('活动位不可用')

    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }],
      credsPost: [{ id: '?', key: KEY_A, active: true }],
    })
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('unknown')
    expect(r2.detail).toContain('integrationID')
  })

  it('良性 inactive 历史行不计冲突（唯一活动行匹配 → verified）', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: 'sk-older-key-000000000', active: false },
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.detail).toContain('凭据已验证 2/2')
  })

  it('提交时代际变化（pre=0）→ 零 REPLY、结果不能确认', async () => {
    peer.runOut = runOut({ genPre: 0 })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('结果不能确认')
    expect(r.detail).not.toContain('已验证')
  })

  it('POST 中途引擎换代际（post=0）→ 结果不能确认，无静默 OK', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
      genPost: 0,
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('结果不能确认')
    expect(r.detail).toContain('代际')
    expect(r.detail).not.toContain('凭据已验证')
  })

  it('回执丢失（ssh 失败）→ unknown「结果不能确认」，不含「零写/已回滚」', async () => {
    peer.runCode = 255
    peer.runOut = ''
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('结果不能确认')
    expect(r.detail).not.toContain('零写')
    expect(r.detail).not.toContain('已回滚')
    expect(r.detail).not.toContain('零写入')
  })

  it('提交后读回不可用（无 post 组）→ unknown，绝不 verified/staged', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    // staged 不复活：任何 unknown 形状都不给 staged
    expect(r.credentialState).not.toBe('staged')
  })

  it('A2/A3 坏 JSON 与纯 OAuth：载荷发出前拒绝（stdin 零记录）', async () => {
    writeFileSync(authPath, '{not json')
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(peer.stdinInputs).toHaveLength(0)
    writeFileSync(authPath, JSON.stringify({ 'oauth-x': { type: 'oauth', key: 'k' } }))
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('refused')
    expect(peer.stdinInputs).toHaveLength(0)
    m.dispose()
  })

  it('A3b decideAuthSyncV2：多活动行 unknown；inactive 良性历史不计；? 行不回退', async () => {
    const running = (creds: Array<{ id: string; active?: '0' | '1' | '?'; fp?: string }>) => ({
      authFile: undefined,
      engine: 'running' as const,
      creds: creds.map((c) => ({ id: c.id, active: c.active, fp: c.fp, len: c.fp ? 32 : undefined, tail4: c.fp ? 'aaaa' : undefined })),
    })
    const multi = decideAuthSyncV2({ local: [{ id: 'a', fp: 'f1' }], probe: running([{ id: 'a', active: '1', fp: 'f1' }, { id: 'a', active: '1', fp: 'f2' }]) })
    expect(multi.sync).toBe('unknown')
    const benign = decideAuthSyncV2({ local: [{ id: 'a', fp: 'f1' }], probe: running([{ id: 'a', active: '0', fp: 'zz' }, { id: 'a', active: '1', fp: 'f1' }]) })
    expect(benign.sync).toBe('match')
    const unusable = decideAuthSyncV2({ local: [{ id: 'a', fp: 'f1' }], probe: running([{ id: '?', active: '1', fp: 'f1' }]) })
    expect(unusable.sync).toBe('unknown')
    const unreadable = decideAuthSyncV2({ local: [{ id: 'a', fp: 'f1' }], probe: running([{ id: 'a', active: '?', fp: 'f1' }]) })
    expect(unreadable.sync).toBe('unknown')
  })
})
