import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, HOME, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'

/**
 * verifyAuth × definition face — ssh-seam integration:
 *   - verifyAuth is **one** read-only ssh program (binding + credential
 *     readback + definition face) with zero writes and zero engine
 *     submissions (the submission payload OCRC_RUN_MODE='sync' is always 0
 *     copies; the program body itself also travels via stdin, so stdin
 *     transport no longer equals "submission");
 *   - refused expectation → zero SSH (even the run program is not sent);
 *     n/a → zero definition-face requests (OCRC_PROVIDERS=0);
 *   - definition-face evidence never lands in the store (observed records
 *     only the three-valued auth outcome).
 */

const KEY_A = 'example-key-a-0001'
const KEY_B = 'example-key-b-0002'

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
      // the run program body also travels via stdin; only the sync-mode payload counts as a submission.
      if (peer.lastRunInput.includes("OCRC_RUN_MODE='sync'")) peer.submitCalls += 1
      return { code: 0, stdout: peer.runOut, stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

/** Synthetic run-program output (all-green shape; individual cases override fragments). */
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

describe('verifyAuth × definition face (read-only, path-scoped, refused sends zero SSH)', () => {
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

  it('end-to-end: credential readback matches + definition face all green → credentialState verified + provider verified; exactly one ssh, zero engine submissions', async () => {
    seedConfig({ providers: { 'synth-a': { package: '@synth/pa' }, 'synth-b': {} }, model: 'synth-a/mx' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.credentialState).toBe('verified')
    expect(r.provider.state).toBe('verified')
    expect(r.provider.checks.every((c) => c.ok)).toBe(true)
    expect(peer.runCalls).toBe(1)
    expect(peer.submitCalls).toBe(0) // read-only: zero submission payloads
    // lastRunInput is base64(orchestration script) — decode it before asserting the option surface
    const runScript = Buffer.from(peer.lastRunInput, 'base64').toString('utf8')
    expect(runScript).toContain("OCRC_PROVIDERS='1'")
    expect(runScript).toContain("OCRC_RUN_MODE='verify'")
    m.dispose()
  })

  it('refused expectation (unsupported model shape) → provider refused + credentialState refused; zero SSH, zero engine requests, zero writes', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: { nope: true } } as unknown as Record<string, unknown>)
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.provider.state).toBe('refused')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('zero ssh')
    expect(peer.runCalls).toBe(0)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('n/a (the control side has no provider/model) → zero definition-face requests (providers=0); the bootstrap side maps n/a to unverified', async () => {
    seedConfig({ theme: 'dark' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.provider.state).toBe('n/a')
    expect(r.credentialState).toBe('verified')
    expect(peer.runCalls).toBe(1)
    expect(Buffer.from(peer.lastRunInput, 'base64').toString('utf8')).toContain("OCRC_PROVIDERS='0'")
    m.dispose()
  })

  it('providers-only (no model specified) → provider partial naming "the control side specifies no default model"', async () => {
    seedConfig({ providers: { 'synth-a': {} } })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.provider.state).toBe('partial')
    expect(r.provider.detail).toContain('the control side specifies no default model')
    m.dispose()
  })

  it('binding failure → credential and provider both unknown, zero engine submissions', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    peer.runOut = runOut({ bindOk: false, bindReason: 'multi-engine' })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.provider.state).toBe('unknown')
    expect(r.provider.detail).toContain('engine candidates are not unique')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('post-collection generation re-check fails (process swap) → unknown; zero automatic retries (the sshRun count stays 1)', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    peer.runOut = runOut({ genPost: 0 })
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('a process swap cannot be ruled out')
    expect(peer.runCalls).toBe(1)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('no frozen baseline and no api credentials on the control side → refused with zero SSH', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'oauth', key: 'x' } }))
    const { m } = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('definition-face conclusions never enter the store (observed records only the three-valued auth outcome)', async () => {
    seedConfig({ providers: { 'synth-a': {} }, model: 'synth-a/mx' })
    const { m, store } = manager()
    await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    const observed = store.get('demo@peer')?.observed
    expect(observed?.auth?.sync).toBeDefined()
    expect(JSON.stringify(observed)).not.toContain('providerState')
    expect(JSON.stringify(observed)).not.toContain('verified')
    m.dispose()
  })

  it('source-shape lock: buildAuthSyncRunScript is called exactly 3 times, once per mode; the retired first-process probe and standalone pusher builders have no call sites', () => {
    const bridge = readFileSync(join(__dirname, '..', '..', 'src', 'core', 'remote-instance-bridge.ts'), 'utf8')
    expect(bridge.match(/buildAuthSyncRunScript\(/g)?.length).toBe(3)
    expect(bridge.match(/mode: 'verify'/g)?.length).toBe(1)
    expect(bridge.match(/mode: 'sync'/g)?.length).toBe(1)
    expect(bridge.match(/mode: 'creds'/g)?.length).toBe(1)
    // retired first-process probe / standalone pusher: zero call sites inside the bridge
    expect(bridge).not.toContain('buildProviderProbeScript')
    expect(bridge).not.toContain('buildEngineCredentialPushScript')
    expect(bridge).not.toContain('buildAuthSyncProbeScript')
  })
})
