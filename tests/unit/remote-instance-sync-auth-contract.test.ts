import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import type { SyncAuthOutcome } from '../../src/core/remote-instance-bridge.js'

/**
 * sync-auth 结果契约（2026-12-25 规格评审通过版）——写后证据定级：
 *   · verified 需要 (a)∧(b) 双重指纹（读回==推送载荷 ∧ 读回==当前控制端）；
 *   · 仅 (a)（首连 key 已被控制端轮换）→ partial + 固定文案点名 id；
 *   · (a)败(b)成（另一写入方已让对端拿到当前 key）→ 计入生效，detail 专用文案；
 *   · 同 id 多行不同指纹 → 不得 verified，点名行数；
 *   · 坏 JSON / 纯 OAuth / 空集合 → 零写入早拒绝（不触发合并写、不触发引擎推送）。
 */

const KEY_A = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-0001'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  probeOut: '',
  mergeOut: '',
  mergeCode: 0 as number | null,
  mergeCalls: 0,
  mergeInputs: [] as string[],
  engineOut: '',
  engineCode: 0 as number | null,
  engineThrow: undefined as Error | undefined,
  engineCalls: 0,
  engineInputs: [] as string[],
  /** 引擎推送面触发时调用（模拟控制端在推送同时轮换了本地 auth.json） */
  onEnginePush: undefined as (() => void) | undefined,
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async () => ({ code: 0, stdout: peer.probeOut, stderr: '' }),
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (command.includes('CAS_EXPECT')) {
        peer.mergeCalls += 1
        peer.mergeInputs.push(String(input))
        return { code: peer.mergeCode, stdout: peer.mergeOut, stderr: '' }
      }
      if (command.includes('OC_PW') || command.includes('OC_PORT')) {
        peer.engineCalls += 1
        peer.engineInputs.push(String(input))
        peer.onEnginePush?.()
        if (peer.engineThrow) throw peer.engineThrow
        return { code: peer.engineCode, stdout: peer.engineOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')
const { decideAuthSyncV2 } = await import('../../src/core/instance-config.js')

describe('sync-auth 六态契约（写后证据定级）', () => {
  let dir: string
  let authPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-credcontract-'))
    authPath = join(dir, 'auth.json')
    peer.probeOut = ''
    peer.mergeOut = ''
    peer.mergeCode = 0
    peer.mergeCalls = 0
    peer.mergeInputs = []
    peer.engineOut = ''
    peer.engineCode = 0
    peer.engineThrow = undefined
    peer.engineCalls = 0
    peer.engineInputs = []
    peer.onEnginePush = undefined
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function writeAuth(doc: Record<string, unknown>): void {
    writeFileSync(authPath, JSON.stringify(doc))
  }

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'store.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
    return { m, store }
  }

  /** 引擎运行中的标准探针输出（readback 由 creds 给出）。 */
  function runningProbe(creds: Array<{ id: string; key?: string; fp?: string }>, authSha = '1'.repeat(64), db = 'present'): string {
    const lines = [`AUTHFILE ${authSha}`, '1770000000', `DB=${db}`]
    if (db === 'present') lines.push('DB=present'); else lines.push(`DB=${db}`)
    lines.push('ENGINE=running')
    for (const c of creds) {
      if (c.fp) lines.push(`CRED ${c.id} ${c.fp} 32 ${'x'.repeat(4)}`)
      else if (c.key) lines.push(`CRED ${c.id} ${fp(c.key)} ${c.key.length} ${c.key.slice(-4)}`)
      else lines.push(`CRED ${c.id} no-key(oauth)`)
    }
    return lines.join('\n') + '\n'
  }

  it('verified 基线：引擎运行、全量 updated、读回 (a)∧(b) 成立', async () => {
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } })
    const probe = runningProbe([
      { id: 'synth-a', key: KEY_A },
      { id: 'synth-b', key: KEY_B },
    ])
    peer.probeOut = probe
    peer.mergeOut = 'MERGED updated=2 kept=0'
    peer.engineOut = 'OK synth-a\nOK synth-b'
    const { m } = manager()
    const r: SyncAuthOutcome = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.ok).toBe(true)
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    expect(r.pending).toEqual([])
    expect(r.detail).toContain('凭据已验证 2/2')
    // 冻结元数据 = 本次推送字节（key）的 sha256 前 12 位
    expect(r.pushedFp?.['synth-a']).toBe(fp(KEY_A))
    expect(r.pushedFp?.['synth-b']).toBe(fp(KEY_B))
    // oauth 不进任何下行载荷
    expect(peer.mergeInputs.join('')).not.toContain('oauth')
    expect(peer.engineInputs.join('')).not.toContain('oauth')
    // 输出与载荷不含 key 明文
    expect(JSON.stringify(r)).not.toContain(KEY_A)
    expect(JSON.stringify(r)).not.toContain(KEY_B)
  })

  it('A6 仅 (a)：推后控制端轮换 → partial + 固定文案点名 id', async () => {
    const KEY_A2 = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-rotated'
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } })
    // 读回 = 首连 key（推送生效），控制端却在推送同时换成了新 key
    peer.probeOut = runningProbe([{ id: 'synth-a', key: KEY_A }, { id: 'synth-b', key: KEY_B }])
    peer.mergeOut = 'MERGED updated=2 kept=0'
    peer.engineOut = 'OK synth-a\nOK synth-b'
    peer.onEnginePush = () => writeAuth({ 'synth-a': { type: 'api', key: KEY_A2 }, 'synth-b': { type: 'api', key: KEY_B } })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('partial')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('对端已生效首连时的 key，控制端期间已更换（synth-a）——重跑 sync-auth')
  })

  it('A7 (a)败(b)成：另一写入方已让对端拿到当前 key → 计入生效 + 专用文案（钉死）', async () => {
    const KEY_A2 = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-rotated'
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } })
    // 读回 = 新 key（推送应答 OK 但读回不是推送载荷——另一写入方生效）
    peer.onEnginePush = () => {
      writeAuth({ 'synth-a': { type: 'api', key: KEY_A2 }, 'synth-b': { type: 'api', key: KEY_B } })
      peer.probeOut = runningProbe([{ id: 'synth-a', key: KEY_A2 }, { id: 'synth-b', key: KEY_B }])
    }
    peer.mergeOut = 'MERGED updated=2 kept=0'
    peer.engineOut = 'OK synth-a\nOK synth-b'
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    // 钉死：项级 (b) 门 → 计入生效 → verified（不是 partial）
    expect(r.credentialState).toBe('verified')
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    // 专用文案（项级 (b) 门钉死）：点名 id + 「无需重跑」
    expect(r.detail).toContain('synth-a：对端已是当前 key（另一写入方生效），本次推送未核——无需重跑')
  })

  it('A8 同 id 多行不同指纹 → 不得 verified，点名行数', async () => {
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } })
    peer.probeOut = [
      `AUTHFILE ${'1'.repeat(64)}`, '1770000000', 'DB=present', 'ENGINE=running',
      `CRED synth-a ${fp(KEY_A)} 32 aaaa`,
      `CRED synth-a deadbeefcafe 32 bbbb`,
      `CRED synth-b ${fp(KEY_B)} 32 bbbb`,
    ].join('\n')
    peer.mergeOut = 'MERGED updated=2 kept=0'
    peer.engineOut = 'OK synth-a\nOK synth-b'
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('synth-a')
    expect(r.detail).toContain('2 行')
  })

  it('A2 坏 JSON：任何 stdin 写入前拒绝', async () => {
    writeFileSync(authPath, '{not json at all')
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('auth.json')
    expect(peer.mergeCalls).toBe(0)
    expect(peer.engineCalls).toBe(0)
  })

  it('A3 纯 OAuth / 空集合：零写入零推送、skippedOauth 点名、无「0/0」', async () => {
    writeAuth({ 'oauth-x': { type: 'oauth', key: 'not-an-api-key' } })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.skippedOauth).toContain('oauth-x')
    expect(peer.mergeCalls).toBe(0)
    expect(peer.engineCalls).toBe(0)
    expect(r.detail).not.toContain('0/0')
    // 空对象同罪
    writeAuth({})
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('refused')
    expect(peer.mergeCalls).toBe(0)
  })

  it('A3b decideAuthSyncV2 local=[] → unknown（不再假 match）', () => {
    const v = decideAuthSyncV2({ local: [], probe: { authFile: 'missing', engine: 'running', creds: [{ id: 'x', fp: 'a' }] } })
    expect(v.sync).toBe('unknown')
    expect(v.reason).toContain('控制端没有可推送的 api 凭据')
  })

  it('staged：引擎未跑 + 库缺失（写后复核 db=missing 收口）', async () => {
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } })
    peer.probeOut = `AUTHFILE=MISSING\nDB=missing\nENGINE=not-running\n`
    peer.mergeOut = 'MERGED updated=2 kept=0'
    peer.engineOut = 'ENGINE=not-running'
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('staged')
    expect(r.ok).toBe(true) // 冻结的命令级语义：staged = 命令完成可陈述的工作
    expect(r.detail).toContain('首次启动')
    expect(r.detail).toContain('迁入')
    expect(r.pending.sort()).toEqual(['synth-a', 'synth-b'])
    expect(r.detail).not.toContain('0/0')
  })

  it('A10 传输中断：读回证据缺失 → unknown，绝不 verified/staged', async () => {
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A } })
    peer.probeOut = '' // 探测输出不可用（传输中断形状）
    peer.mergeOut = 'MERGED updated=1 kept=0'
    peer.engineOut = 'OK synth-a'
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    // staged 同理需要写后 db 证据：推送应答 not-running 但读回不可用 → unknown
    peer.engineOut = 'ENGINE=not-running'
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('unknown')
  })

  it('引擎推送 throw 不吞成成功 → failed', async () => {
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A } })
    peer.probeOut = runningProbe([])
    peer.mergeOut = 'MERGED updated=1 kept=0'
    peer.engineThrow = new Error('channel died mid-push')
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('failed')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('引擎凭据推送异常')
  })

  it('CAS CONFLICT → refused 零写入语义（对端文件被并发改动）', async () => {
    writeAuth({ 'synth-a': { type: 'api', key: KEY_A } })
    peer.probeOut = runningProbe([])
    peer.mergeOut = 'CONFLICT cafe12'
    peer.engineOut = 'OK synth-a'
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('对端文件在合并期间被改动')
    expect(peer.engineCalls).toBe(0)
  })
})
