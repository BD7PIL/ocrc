import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, HOME, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'

/**
 * verifyAuth × 定义面（核验修正规格 §1–§5）——ssh 缝集成：
 *   · verifyAuth = **一个** ssh 只读程序（绑定 + 凭据读回 + 定义面），零写、
 *     零引擎提交（提交载荷 OCRC_RUN_MODE='sync' 恒 0 份；F1 后程序体本身
 *     也走 stdin，stdin 传输不再等于「提交」）；
 *   · 期望 refused → 零 SSH（连 run 程序都不发）；n/a → 定义面零请求
 *     （OCRC_PROVIDERS=0）；
 *   · 定义面证据不落 store（A13：observed 只有三值 auth）。
 */

const KEY_A = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-0001'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  runOut: '',
  runCalls: 0,
  submitCalls: 0,
  lastRunCommand: '',
  lastRunInput: '',
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const isRun = (command: string) => command.includes('OCRC-AUTHSYNC-RUN')
  return {
    ...actual,
    sshRun: async (_t: unknown, command: string) => {
      if (isRun(command)) {
        peer.runCalls += 1
        peer.lastRunCommand = command
        return { code: 0, stdout: peer.runOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (!isRun(command)) return { code: 0, stdout: '', stderr: '' }
      peer.runCalls += 1
      peer.lastRunCommand = command
      peer.lastRunInput = String(input)
      // F1 后运行程序本体也经 stdin；只有 sync 模式载荷才算「提交」。
      if (peer.lastRunInput.includes("OCRC_RUN_MODE='sync'")) peer.submitCalls += 1
      return { code: 0, stdout: peer.runOut, stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

/** 运行程序合成输出（全绿形状；各用例可覆盖片段）。 */
function runOut(o: {
  creds?: Array<{ id: string; key?: string; active?: boolean }>
  bindOk?: boolean
  bindReason?: string
  genBind?: 0 | 1
  genPost?: 0 | 1
  credsParseFail?: boolean
  cfg?: string[]
  runDone?: boolean
} = {}): string {
  const lines: string[] = [`AUTHFILE ${'1'.repeat(64)}`, '1770000000', 'DB=present']
  lines.push(...makeTranscript().split('\n'))
  if (o.bindOk === false) {
    lines.push(`BIND=unknown reason=${o.bindReason ?? 'no-app-listener'}`, 'ENGINE=not-running', 'RUN_DONE')
    return lines.join('\n') + '\n'
  }
  lines.push('BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960')
  lines.push(`GEN phase=bind ok=${o.genBind ?? 1}`)
  lines.push('ENGINE=running')
  lines.push('CREDS phase=pre')
  if (o.credsParseFail) lines.push('CREDS parse-fail')
  for (const c of o.creds ?? [
    { id: 'synth-a', key: KEY_A, active: true },
    { id: 'synth-b', key: KEY_B, active: true },
  ]) {
    if (c.key) lines.push(`CRED ${c.id} ${c.active === false ? 0 : 1} ${fp(c.key)} ${c.key.length} ${c.key.slice(-4)}`)
    else lines.push(`CRED ${c.id} ${c.active ?? '?'} no-key(oauth)`)
  }
  lines.push(...(o.cfg ?? [
    'CFGDOC 1 TARGET_SYNC a1b2c3d4 1 synth-a/mx - synth-a,synth-b',
    'CFGDOC_DONE 1',
    'PROV synth-a enabled @synth/pa synth-a 1',
    'PROV synth-b auto - synth-b 1',
    'PROVDONE 2',
    'MODEL synth-a mx 1 ready',
    'DEF synth-a mx',
  ]))
  lines.push(`GEN phase=post ok=${o.genPost ?? 1}`)
  if (o.runDone !== false) lines.push('RUN_DONE')
  return lines.join('\n') + '\n'
}

describe('verifyAuth × 定义面（只读、路径限定、refused 零 SSH）', () => {
  let dir: string
  let authPath: string
  let cfgDir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-provverify-'))
    authPath = join(dir, 'auth.json')
    cfgDir = join(dir, 'cfg')
    const { mkdirSync } = require('node:fs') as typeof import('node:fs')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } }))
    peer.runOut = runOut()
    peer.runCalls = 0
    peer.submitCalls = 0
    peer.lastRunCommand = ''
    peer.lastRunInput = ''
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'store.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: cfgDir, localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: APP_VERSION, instancePort: INSTANCE_PORT, enginePath: ENGINE_PIN })
    return { m, store }
  }

  function seedConfig(cfg: Record<string, unknown>): void {
    writeFileSync(join(cfgDir, 'opencode.json'), JSON.stringify(cfg))
  }

  it('端到端：凭据读回一致 + 定义面全绿 → credentialState verified + provider verified；恰一次 ssh、零引擎提交', async () => {
    seedConfig({ providers: { 'synth-a': { package: '@synth/pa' }, 'synth-b': {} }, model: 'synth-a/mx' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.credentialState).toBe('verified')
    expect(r.provider.state).toBe('verified')
    expect(r.provider.checks.every((c) => c.ok)).toBe(true)
    expect(peer.runCalls).toBe(1)
    expect(peer.submitCalls).toBe(0) // 只读：零提交载荷
    // F1 后 lastRunInput 是 base64(编排脚本)——解码后断言选项面
    const runScript = Buffer.from(peer.lastRunInput, 'base64').toString('utf8')
    expect(runScript).toContain("OCRC_PROVIDERS='1'")
    expect(runScript).toContain("OCRC_RUN_MODE='verify'")
    m.dispose()
  })

  it('期望 refused（model 形状不支持）→ provider refused + credentialState refused，零 SSH、零引擎请求、零写', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: { nope: true } } as unknown as Record<string, unknown>)
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.provider.state).toBe('refused')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('零 SSH')
    expect(peer.runCalls).toBe(0)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('n/a（控制端无 provider/model）→ 定义面零请求（providers=0）；bootstrap 侧把 n/a 映射 unverified', async () => {
    seedConfig({ theme: 'dark' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.provider.state).toBe('n/a')
    expect(r.credentialState).toBe('verified')
    expect(peer.runCalls).toBe(1)
    expect(Buffer.from(peer.lastRunInput, 'base64').toString('utf8')).toContain("OCRC_PROVIDERS='0'")
    m.dispose()
  })

  it('providers-only（未指定模型）→ provider partial 点名「控制端未指定默认模型」', async () => {
    seedConfig({ providers: { 'synth-a': {} } })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.provider.state).toBe('partial')
    expect(r.provider.detail).toContain('控制端未指定默认模型')
    m.dispose()
  })

  it('绑定失败 → credential/provider 均 unknown，零引擎提交', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    peer.runOut = runOut({ bindOk: false, bindReason: 'multi-engine' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.provider.state).toBe('unknown')
    expect(r.provider.detail).toContain('引擎候选不唯一')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('取证结束代际复验失败（换进程）→ unknown；零自动重试（sshRun 恒 1）', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    peer.runOut = runOut({ genPost: 0 })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('进程更换')
    expect(peer.runCalls).toBe(1)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('无冻结基准且控制端无 api 凭据 → refused 零 SSH', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'oauth', key: 'x' } }))
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('A13：定义面结论不进 store（observed 只有三值 auth）', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    const { m, store } = manager()
    await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    const observed = store.get('demo@peer')?.observed
    expect(observed?.auth?.sync).toBeDefined()
    expect(JSON.stringify(observed)).not.toContain('providerState')
    expect(JSON.stringify(observed)).not.toContain('verified')
    m.dispose()
  })

  it('源面锁定：buildAuthSyncRunScript 恰 3 处调用，三种模式各恰 1 处；旧首进程探测/独立推送器退役', () => {
    const bridge = readFileSync(join(__dirname, '..', '..', 'src', 'core', 'remote-instance-bridge.ts'), 'utf8')
    expect(bridge.match(/buildAuthSyncRunScript\(/g)?.length).toBe(3)
    expect(bridge.match(/mode: 'verify'/g)?.length).toBe(1)
    expect(bridge.match(/mode: 'sync'/g)?.length).toBe(1)
    expect(bridge.match(/mode: 'creds'/g)?.length).toBe(1)
    // 旧的首进程探测/独立推送器退役：桥内零调用
    expect(bridge).not.toContain('buildProviderProbeScript')
    expect(bridge).not.toContain('buildEngineCredentialPushScript')
    expect(bridge).not.toContain('buildAuthSyncProbeScript')
  })
})
