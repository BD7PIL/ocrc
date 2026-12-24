import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

/**
 * verify-auth（首连承接，规格 §5）：up 健康后、pairlink 前的非致命步骤。
 *
 *   · 以首连冻结的推送载荷指纹为基准读回；缺失/失败子集 → **一次**有界引擎
 *     推送（不循环）→ 再读回 → 终态；
 *   · 引擎中途重启/退出 → 如实 partial/unknown；
 *   · 读回证据缺失（传输中断）→ unknown，绝不 verified（A10 钉死）。
 */

const KEY_A = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-0001'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  probeOut: '',
  engineOut: '',
  engineThrow: undefined as Error | undefined,
  engineCalls: 0,
  engineInputs: [] as string[],
  onEnginePush: undefined as (() => void) | undefined,
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async () => ({ code: 0, stdout: peer.probeOut, stderr: '' }),
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (command.includes('OC_PW') || command.includes('OC_PORT')) {
        peer.engineCalls += 1
        peer.engineInputs.push(String(input))
        peer.onEnginePush?.()
        if (peer.engineThrow) throw peer.engineThrow
        return { code: 0, stdout: peer.engineOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

function probe(creds: Array<{ id: string; key?: string }>, o: { db?: 'present' | 'missing'; engine?: 'running' | 'not-running' } = {}): string {
  const db = o.db ?? 'present'
  const engine = o.engine ?? (db === 'present' ? 'running' : 'not-running')
  const lines = [`AUTHFILE ${'1'.repeat(64)}`, '1770000000', `DB=${db}`, `ENGINE=${engine}`]
  for (const c of creds) if (c.key) lines.push(`CRED ${c.id} ${fp(c.key)} ${c.key.length} ${c.key.slice(-4)}`)
  return lines.join('\n') + '\n'
}

describe('verify-auth：首连读回 → 缺失子集一次有界推送 → 终态', () => {
  let dir: string
  let authPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-verifyauth-'))
    authPath = join(dir, 'auth.json')
    peer.probeOut = ''
    peer.engineOut = ''
    peer.engineThrow = undefined
    peer.engineCalls = 0
    peer.engineInputs = []
    peer.onEnginePush = undefined
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } }))
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'store.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
    return { m, store }
  }

  it('A9 迁移丢项：读回缺 synth-b → 子集推送恰好一次 → 再读回 → verified', async () => {
    peer.probeOut = probe([{ id: 'synth-a', key: KEY_A }]) // 引擎迁移丢了 synth-b
    peer.engineOut = 'OK synth-b'
    peer.onEnginePush = () => { peer.probeOut = probe([{ id: 'synth-a', key: KEY_A }, { id: 'synth-b', key: KEY_B }]) }
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(peer.engineCalls).toBe(1)
    // 子集载荷只含缺失项
    const payload = JSON.parse(peer.engineInputs[0]!) as { providers: Array<{ id: string }> }
    expect(payload.providers.map((p) => p.id)).toEqual(['synth-b'])
    expect(r.credentialState).toBe('verified')
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
  })

  it('A9 子集推送失败 → partial/unknown，无循环（enginePushCalls 恒 1）', async () => {
    peer.probeOut = probe([{ id: 'synth-a', key: KEY_A }])
    peer.engineOut = 'ERR synth-b HTTP 500'
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(peer.engineCalls).toBe(1)
    expect(r.credentialState).toBe('partial')
    expect(r.ok).toBe(false)
    expect(r.failed).toContainEqual(expect.objectContaining({ id: 'synth-b' }))
  })

  it('A9 推送中引擎重启/退出 → 如实 unknown（不宣称 verified）', async () => {
    peer.probeOut = probe([{ id: 'synth-a', key: KEY_A }])
    peer.engineOut = 'ENGINE=not-running'
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(peer.engineCalls).toBe(1)
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
  })

  it('读回已完整 → 不推送（enginePushCalls=0）→ verified', async () => {
    peer.probeOut = probe([{ id: 'synth-a', key: KEY_A }, { id: 'synth-b', key: KEY_B }])
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(peer.engineCalls).toBe(0)
    expect(r.credentialState).toBe('verified')
  })

  it('A10 读回证据缺失（传输中断）→ unknown，绝不 verified', async () => {
    peer.probeOut = ''
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(peer.engineCalls).toBe(0)
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
  })

  it('引擎未运行但库已初始化（up 后崩了）→ unknown（不能确认）', async () => {
    peer.probeOut = probe([], { db: 'present', engine: 'not-running' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(peer.engineCalls).toBe(0)
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('引擎未运行')
  })
})
