import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

/**
 * verifyAuth × 定义面（规格 v2 §3/§4/§5）——HTTP 面前的 ssh 缝集成：
 *   · provider 探测**只在 verifyAuth 内**（P18）：独立 syncAuth 零 provider
 *     探测请求；plan()/status() 走旧探测脚本，零新引擎端点请求；
 *   · P17 refused 零请求：控制端 model 形状异常 → provider.state=refused 且
 *     provider 探测脚本 0 次、引擎写 0 次；
 *   · P8/P20 n/a：控制端没有 provider/model → 定义面零请求 + 固定 credentialNote。
 */

const KEY_A = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-0001'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  authProbeOut: '',
  providerProbeOut: '',
  engineOut: '',
  engineCalls: 0,
  authProbeCalls: 0,
  providerProbeCalls: 0,
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const dispatch = (command: string) => {
    if (command.includes('OCRC-PROVIDER-PROBE')) {
      peer.providerProbeCalls += 1
      return { code: 0, stdout: peer.providerProbeOut, stderr: '' }
    }
    if (command.includes('AUTHFILE')) {
      peer.authProbeCalls += 1
      return { code: 0, stdout: peer.authProbeOut, stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    ...actual,
    sshRun: async (_t: unknown, command: string) => dispatch(command),
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (command.includes('CAS_EXPECT')) return { code: 0, stdout: 'MERGED updated=2 kept=0', stderr: '' }
      if (command.includes('OC_PW') || command.includes('OC_PORT')) {
        peer.engineCalls += 1
        void input
        return { code: 0, stdout: 'OK', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

/** 运行中引擎的凭据/定义探针（合成）：
 *  authProbeOut：CRED 两行与控制端一致；providerProbeOut：全绿定义面。 */
function goodAuthProbe(authSha = '1'.repeat(64)): string {
  const lines = [`AUTHFILE ${authSha}`, '1770000000', 'DB=present', 'ENGINE=running']
  for (const [id, key] of [['synth-a', KEY_A], ['synth-b', KEY_B]] as const) lines.push(`CRED ${id} ${fp(key)} ${key.length} ${key.slice(-4)}`)
  return lines.join('\n') + '\n'
}

function goodProviderProbe(): string {
  return [
    'ENGINE=running',
    'CFGDOC a1b2c3d4 1 synth-a/mx synth-a,synth-b',
    'CFGDOC_DONE 1',
    'PROV synth-a active @synth/pa synth-a',
    'PROV synth-b active - synth-b',
    'PROVDONE 2',
    'MODEL synth-a mx 1 ready',
    'DEF synth-a mx',
  ].join('\n') + '\n'
}

describe('verifyAuth × 定义面（探测路径限定 / refused 零请求 / n/a）', () => {
  let dir: string
  let authPath: string
  let cfgDir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-provverify-'))
    authPath = join(dir, 'auth.json')
    cfgDir = join(dir, 'cfg')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } }))
    peer.authProbeOut = goodAuthProbe()
    peer.providerProbeOut = goodProviderProbe()
    peer.engineCalls = 0
    peer.authProbeCalls = 0
    peer.providerProbeCalls = 0
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'store.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: cfgDir, localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
    return m
  }

  function seedConfig(cfg: Record<string, unknown>): void {
    writeFileSync(join(cfgDir, 'opencode.json'), JSON.stringify(cfg))
  }

  it('端到端：凭据 verified + 定义面全绿 → provider.state=verified；provider 探测恰好 1 次', async () => {
    seedConfig({ providers: { 'synth-a': { npm: '@synth/pa' }, 'synth-b': {} }, model: 'synth-a/mx' })
    const m = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.provider.state).toBe('verified')
    expect(r.provider.checks.every((c) => c.ok)).toBe(true)
    expect(peer.providerProbeCalls).toBe(1)
    expect(peer.engineCalls).toBe(0) // 凭据读回全中 → 无子集推送
    // 定义面不落 store：observed 仍只有三值 auth
    m.dispose()
  })

  it('P17 refused 零请求：model 形状异常 → provider refused、零 provider 探测、零引擎写', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: { provider: 'synth-a', model: 'mx' } } as unknown as Record<string, unknown>)
    const m = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.provider.state).toBe('refused')
    expect(r.provider.detail).toContain('model 形状不支持')
    expect(peer.providerProbeCalls).toBe(0)
    expect(peer.engineCalls).toBe(0) // 凭据读回全中，无子集推送 → 零引擎写
    expect(r.credentialState).toBe('verified') // 凭据面不受定义面拒绝影响
  })

  it('P20/P8 n/a：控制端无 provider/model → 定义面 n/a 零请求；固定 credentialNote 由 bootstrap 产出', async () => {
    seedConfig({ theme: 'dark' })
    const m = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.provider.state).toBe('n/a')
    expect(peer.providerProbeCalls).toBe(0)
    expect(r.credentialState).toBe('verified')
  })

  it('P18 路径限定：独立 syncAuth 零 provider 探测；provider 探测唯一调用点在 verifyAuth（源面锁定）', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    const m = manager()
    await m.syncAuth('demo@peer')
    expect(peer.providerProbeCalls).toBe(0)
    m.dispose()
    // 源面：buildProviderProbeScript 的调用点全仓只有 verifyAuth 一处（plan/status/syncAuth 零新请求的结构保证）
    const bridge = readFileSync(join(__dirname, '..', '..', 'src', 'core', 'remote-instance-bridge.ts'), 'utf8')
    expect(bridge.match(/buildProviderProbeScript\(/g)?.length).toBe(1)
  })
})
