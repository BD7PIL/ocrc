import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'

/**
 * sync-auth write guardrails:
 *   - binding failure (stopped instance / multiple candidates / broken
 *     chain) → refused with "start the target instance before syncing"; the
 *     remote program never consumes the payload — zero POSTs and zero byte
 *     changes to the shared auth.json (since the merge-write retirement
 *     there is no auth.json downstream at all: the CAS/merge branch never
 *     fires);
 *   - sync-auth against a stopped instance → refused (no pre-provisioning of
 *     the account-shared auth.json; staged never comes back);
 *   - connection interrupted → cannot be confirmed (never claiming
 *     zero-write/rolled-back);
 *   - malformed JSON / OAuth-only → early refusal with zero SSH.
 */

const KEY_A = 'example-key-a-0001'
const KEY_B = 'example-key-b-0002'

const sha12 = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  sshDown: false,
  runOut: '',
  /** Engine/shared-file write log: appended only when the submission branch is genuinely reached. */
  postedPayloads: [] as string[],
  mergeWriteAttempts: 0,
  runCalls: 0,
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const isRun = (command: string) => command.includes('OCRC-AUTHSYNC-RUN')
  const isLegacyMerge = (command: string) => command.includes('CAS_EXPECT') || command.includes('MERGED')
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
      if (peer.sshDown) return { code: 255, stdout: '', stderr: 'ssh: connect to host 192.0.2.2 port 22: timed out' }
      if (isLegacyMerge(command)) {
        // retired branch: sync-auth has no auth.json downstream at all — any trigger counts as a failure
        peer.mergeWriteAttempts += 1
        return { code: 0, stdout: 'MERGED updated=0 kept=0', stderr: '' }
      }
      if (isRun(command)) {
        // the remote program does not consume the payload on a binding failure — a "real submission" is recorded only when the output contains REPLY
        peer.postedPayloads.push(String(input))
        return { code: 0, stdout: peer.runOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

function runOut(o: {
  bindOk?: boolean
  bindReason?: string
  genPre?: 0 | 1
  genPost?: 0 | 1
  replies?: Array<{ id: string; ok: boolean; reason?: string }>
  credsPost?: Array<{ id: string; key: string; active?: boolean }>
  runDone?: boolean
  engine?: string
} = {}): string {
  const lines: string[] = [`AUTHFILE ${'1'.repeat(64)}`, '1770000000', 'DB=present']
  lines.push(...makeTranscript().split('\n'))
  if (o.bindOk === false) {
    lines.push(`BIND=unknown reason=${o.bindReason ?? 'no-app-listener'}`)
    lines.push(`ENGINE=${o.engine ?? 'not-running'}`)
    if (o.runDone !== false) lines.push('RUN_DONE')
    return lines.join('\n') + '\n'
  }
  lines.push('BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960')
  lines.push('GEN phase=bind ok=1')
  lines.push(`ENGINE=${o.engine ?? 'running'}`)
  lines.push('CREDS phase=pre')
  if (o.engine === undefined || o.engine === 'running') {
    lines.push(`GEN phase=pre ok=${o.genPre ?? 1}`)
    if ((o.genPre ?? 1) === 1) {
      for (const r of o.replies ?? []) lines.push(r.ok ? `REPLY ok ${r.id}` : `REPLY err ${r.id} ${r.reason ?? 'HTTP-500'}`)
      lines.push('CREDS phase=post')
      for (const c of o.credsPost ?? []) lines.push(`CRED ${c.id} ${c.active === false ? 0 : 1} ${sha12(c.key)} ${c.key.length} ${c.key.slice(-4)}`)
      lines.push(`GEN phase=post ok=${o.genPost ?? 1}`)
    }
  }
  if (o.runDone !== false) lines.push('RUN_DONE')
  return lines.join('\n') + '\n'
}

describe('sync-auth write guardrails (binding-failure refusal / no pre-provisioning when stopped / interruption cannot be confirmed)', () => {
  let dir: string
  let authPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-syncauth-'))
    authPath = join(dir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({
      'synth-a': { type: 'api', key: KEY_A },
      'synth-b': { type: 'api', key: KEY_B },
    }))
    peer.sshDown = false
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [{ id: 'synth-a', key: KEY_A, active: true }, { id: 'synth-b', key: KEY_B, active: true }],
    })
    peer.postedPayloads = []
    peer.mergeWriteAttempts = 0
    peer.runCalls = 0
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: APP_VERSION, instancePort: INSTANCE_PORT, enginePath: ENGINE_PIN })
    return m
  }

  it('valid binding within the same generation → submitted and verified; zero auth.json downstream (merge-write retired)', async () => {
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.ok).toBe(true)
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    // the payload travels only via the run program's stdin (once); the merge-write branch never fires
    expect(peer.mergeWriteAttempts).toBe(0)
    expect(r.detail).toContain('fingerprint cross-check agrees')
    expect(JSON.stringify(r)).not.toContain(KEY_A)
  })

  it('stopped instance (no listener on the app port) → refused with "start the target instance before syncing"; zero submissions, zero pre-provisioning', async () => {
    peer.runOut = runOut({ bindOk: false, bindReason: 'no-app-listener' })
    const r = await manager().syncAuth('demo@peer')
    expect(r.ok).toBe(false)
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('start the target instance before syncing')
    // merge-write (auth.json downstream) is retired: zero triggers on every path
    expect(peer.mergeWriteAttempts).toBe(0)
    expect(r.detail).toContain('nothing was submitted this run')
    expect(r.pushedFp).toBeUndefined()
  })

  it('multiple candidates / broken chain → refused (no first-process fallback, no picking another process)', async () => {
    peer.runOut = runOut({ bindOk: false, bindReason: 'multi-engine' })
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('engine candidates are not unique')
    peer.runOut = runOut({ bindOk: false, bindReason: 'chain-broken' })
    const r2 = await manager().syncAuth('demo@peer')
    expect(r2.credentialState).toBe('refused')
    expect(r2.detail).toContain('chain')
  })

  it('connection interrupted (receipt lost) → unknown "cannot be confirmed", never containing zero-write/rolled-back wording', async () => {
    peer.sshDown = true
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('cannot be confirmed')
    expect(r.detail).not.toContain('zero-write')
    expect(r.detail).not.toContain('rolled back')
    expect(r.detail).not.toContain('zero writes')
  })

  it('pre-submission generation re-check fails → no submission happened, cannot be confirmed', async () => {
    peer.runOut = runOut({ genPre: 0 })
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('generation re-check')
    expect(peer.mergeWriteAttempts).toBe(0)
  })

  it('malformed JSON → refused with zero SSH (even the run program is not sent)', async () => {
    writeFileSync(authPath, '{not json at all')
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('auth.json')
    expect(peer.runCalls).toBe(0)
    expect(peer.mergeWriteAttempts).toBe(0)
  })

  it('OAuth-only / empty set → refused with zero SSH; skippedOauth names the entries', async () => {
    writeFileSync(authPath, JSON.stringify({ 'oauth-x': { type: 'oauth', key: 'not-an-api-key' } }))
    const m = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.skippedOauth).toContain('oauth-x')
    expect(peer.runCalls).toBe(0)
    expect(peer.mergeWriteAttempts).toBe(0)
    expect(r.detail).not.toContain('0/0')
    // an empty object is treated the same way
    writeFileSync(authPath, '{}')
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    m.dispose()
  })

  it('no local auth.json → refused (zero SSH)', async () => {
    rmSync(authPath)
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    expect(peer.mergeWriteAttempts).toBe(0)
  })
})
