import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'

/**
 * verify-auth (read-only recheck) — zero writes on every path:
 *   - missing rows / ambiguity / readback parse failure / process swap / no
 *     frozen baseline / refused expectation — **zero POSTs, zero file
 *     writes, zero automatic retries** (the submission payload
 *     OCRC_RUN_MODE='sync' is always 0 copies — the read-only recheck sends
 *     only the mode=verify stdin payload; the program body itself travels
 *     via stdin too, so stdin transport is no longer evidence of
 *     "submission");
 *   - only a complete readback verifies; a missing readback is never dressed
 *     up as verified.
 */

const KEY_A = 'example-key-a-0001'
const KEY_B = 'example-key-b-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  runOut: '',
  runCalls: 0,
  submitCalls: 0,
  runInputs: [] as string[],
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const isRun = (command: string) => command.includes('OCRC-AUTHSYNC-RUN')
  return {
    ...actual,
    sshRun: async (_t: unknown, command: string) => {
      if (isRun(command)) {
        peer.runCalls += 1
        return { code: 0, stdout: peer.runOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (!isRun(command)) return { code: 0, stdout: '', stderr: '' }
      peer.runCalls += 1
      peer.runInputs.push(String(input))
      // the run program body also travels via stdin; only the sync-mode payload counts as a submission.
      if (String(input).includes("OCRC_RUN_MODE='sync'")) peer.submitCalls += 1
      return { code: 0, stdout: peer.runOut, stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

function runOut(o: {
  creds?: Array<{ id: string; key?: string; active?: boolean }>
  bindOk?: boolean
  genBind?: 0 | 1
  genPost?: 0 | 1
  credsParseFail?: boolean
  cfg?: boolean
  runDone?: boolean
} = {}): string {
  const lines: string[] = [`AUTHFILE ${'1'.repeat(64)}`, '1770000000', 'DB=present']
  lines.push(...makeTranscript().split('\n'))
  if (o.bindOk === false) {
    lines.push('BIND=unknown reason=multi-engine', 'ENGINE=probe-fail', 'RUN_DONE')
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
  if (o.cfg !== false) {
    lines.push('CFGDOC 1 TARGET_SYNC a1b2c3d4 1 synth-a/mx - synth-a', 'CFGDOC_DONE 1')
    lines.push('PROV synth-a enabled @synth/pa synth-a 1', 'PROVDONE 1')
    lines.push('MODEL synth-a mx 1 ready', 'DEF synth-a mx')
  }
  lines.push(`GEN phase=post ok=${o.genPost ?? 1}`)
  if (o.runDone !== false) lines.push('RUN_DONE')
  return lines.join('\n') + '\n'
}

describe('verify-auth: zero writes on every path (missing rows/ambiguity/parse failure/process swap/no baseline/refused expectation)', () => {
  let dir: string
  let authPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-verifyauth-'))
    authPath = join(dir, 'auth.json')
    peer.runOut = runOut()
    peer.runCalls = 0
    peer.submitCalls = 0
    peer.runInputs = []
    writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A }, 'synth-b': { type: 'api', key: KEY_B } }))
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'store.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: APP_VERSION, instancePort: INSTANCE_PORT, enginePath: ENGINE_PIN })
    return m
  }

  it('complete readback → verified; zero submissions, exactly one read-only ssh', async () => {
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.credentialState).toBe('verified')
    expect(peer.submitCalls).toBe(0)
    expect(peer.runCalls).toBe(1)
    m.dispose()
  })

  it('missing rows (the engine readback lacks one row) → partial naming the backfill path; zero POSTs, zero automatic retries', async () => {
    peer.runOut = runOut({ creds: [{ id: 'synth-a', key: KEY_A, active: true }] })
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A), 'synth-b': fp(KEY_B) } })
    expect(r.credentialState).toBe('partial')
    expect(r.pending).toContain('synth-b')
    expect(JSON.stringify(r)).toContain('sync-auth')
    expect(peer.submitCalls).toBe(0)
    expect(peer.runCalls).toBe(1)
    m.dispose()
  })

  it('ambiguity (two active credential rows for one id) → unknown naming the row count; zero POSTs', async () => {
    peer.runOut = runOut({ creds: [{ id: 'synth-a', key: KEY_A, active: true }, { id: 'synth-a', key: 'example-other-key', active: true }] })
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('active credential rows')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('readback parse failure → unknown; zero POSTs', async () => {
    peer.runOut = runOut({ credsParseFail: true })
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('cannot be confirmed')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('process swap (post-collection generation failure) → unknown; zero POSTs', async () => {
    peer.runOut = runOut({ genPost: 0 })
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('a process swap cannot be ruled out')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('no frozen baseline and no api credentials on the control side → refused, zero SSH, zero writes', async () => {
    writeFileSync(authPath, JSON.stringify({ 'x-oauth': { type: 'oauth', key: 't' } }))
    const m = manager()
    const r = await m.verifyAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('refused expectation (invalid source-side config) → zero SSH, zero engine requests, zero writes', async () => {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'cfg'), { recursive: true })
    writeFileSync(join(dir, 'cfg', 'opencode.json'), '{ broken')
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('refused')
    expect(r.provider.state).toBe('refused')
    expect(peer.runCalls).toBe(0)
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('binding failure → unknown; zero POSTs', async () => {
    peer.runOut = runOut({ bindOk: false })
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })

  it('truncated output (no RUN_DONE) → unknown; zero POSTs', async () => {
    peer.runOut = runOut({ runDone: false })
    const m = manager()
    const r = await m.verifyAuth('demo@peer', { pushed: { 'synth-a': fp(KEY_A) } })
    expect(r.credentialState).toBe('unknown')
    expect(peer.submitCalls).toBe(0)
    m.dispose()
  })
})
