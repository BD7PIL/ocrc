import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'
import type { SyncAuthOutcome } from '../../src/core/remote-instance-bridge.js'

/**
 * sync-auth six-state contract (evidence classified after the write, all
 * inside one ssh program):
 *   - verified requires both fingerprint cross-checks + a unique active row
 *     + the pre/post generation re-checks passing;
 *   - only the first cross-check holding (the first-connect key has since
 *     been rotated on the control side) → partial with fixed wording naming
 *     the id;
 *   - first check failing while the second holds → counted effective with
 *     dedicated "no rerun needed" wording;
 *   - lost receipt after submission / generation change during submission →
 *     "cannot be confirmed", never a silent OK;
 *   - multiple active rows for one id / unreadable active flag / unusable
 *     integrationID → unknown;
 *   - benign inactive history rows do not count as conflicts.
 */

const KEY_A = 'example-key-a-0001'
const KEY_B = 'example-key-b-0002'

const fp = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  runOut: '',
  runCode: 0 as number,
  stdinInputs: [] as string[],
  /** Invoked when the pusher's stdin fires (simulates the control side rotating auth.json mid-submission). */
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

describe('sync-auth six-state contract (evidence classified after the write)', () => {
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

  it('verified baseline: same-generation submission + all REPLY ok + readback satisfying both fingerprint cross-checks', async () => {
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
    expect(r.detail).toContain('credentials verified 2/2')
    // frozen metadata = the first 12 hex chars of sha256 over the keys inside this submission's payload
    expect(r.pushedFp?.['synth-a']).toBe(fp(KEY_A))
    expect(r.pushedFp?.['synth-b']).toBe(fp(KEY_B))
    // one ssh program, one payload; oauth entries never enter any downstream payload
    expect(peer.stdinInputs).toHaveLength(1)
    expect(peer.stdinInputs.join('')).not.toContain('oauth')
    expect(JSON.stringify(r)).not.toContain(KEY_A)
    expect(JSON.stringify(r)).not.toContain(KEY_B)
  })

  it('first cross-check only: the control side rotates mid-submission (readback = first-connect key, control side = new key) → partial with fixed wording', async () => {
    const KEY_A2 = 'example-key-a-rotated'
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    // mid-submission the control side swaps synth-a to the new key (the payload still carries the first-connect key)
    peer.onStdin = () => writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A2 }, 'synth-b': { type: 'api', key: KEY_B } }))
    const r = await m.syncAuth('demo@peer')
    peer.onStdin = undefined
    expect(r.credentialState).toBe('partial')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('the peer is still on the first-connect key while the control side has rotated since (synth-a) — rerun sync-auth')
  })

  it('first cross-check fails while the second holds: another writer sets the peer to the current key mid-submission → counted effective + "no rerun needed"', async () => {
    const KEY_A2 = 'example-key-a-rotated'
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A2, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    // payload = first-connect key; mid-submission the control side rotates (the peer readback = current key)
    peer.onStdin = () => writeFileSync(authPath, JSON.stringify({ 'synth-a': { type: 'api', key: KEY_A2 }, 'synth-b': { type: 'api', key: KEY_B } }))
    const r = await m.syncAuth('demo@peer')
    peer.onStdin = undefined
    expect(r.credentialState).toBe('verified')
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    expect(r.detail).toContain('the peer already has the current key (another writer took effect); this push was not verified — no rerun needed')
  })

  it('multiple active credential rows for one id → unknown, naming the row count', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-a', key: 'example-second-key', active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('synth-a')
    expect(r.detail).toContain('2 active credential rows')
  })

  it('unreadable active flag / unusable integrationID → unknown (no fallback)', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [{ id: 'synth-a', active: '?' }, { id: 'synth-b', key: KEY_B, active: true }],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('active flag')

    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }],
      credsPost: [{ id: '?', key: KEY_A, active: true }],
    })
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('unknown')
    expect(r2.detail).toContain('integrationID')
  })

  it('benign inactive history rows do not count as conflicts (the unique active row matches → verified)', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [
        { id: 'synth-a', key: 'example-older-key', active: false },
        { id: 'synth-a', key: KEY_A, active: true },
        { id: 'synth-b', key: KEY_B, active: true },
      ],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.detail).toContain('credentials verified 2/2')
  })

  it('generation change during submission (pre=0) → zero REPLY, cannot be confirmed', async () => {
    peer.runOut = runOut({ genPre: 0 })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('cannot be confirmed')
    expect(r.detail).not.toContain('verified')
  })

  it('engine generation changes mid-POST (post=0) → cannot be confirmed, no silent OK', async () => {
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
    expect(r.detail).toContain('cannot be confirmed')
    expect(r.detail).toContain('generation re-check')
    expect(r.detail).not.toContain('credentials verified')
  })

  it('lost receipt (ssh failure) → unknown "cannot be confirmed", never claiming zero-write/rolled-back', async () => {
    peer.runCode = 255
    peer.runOut = ''
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('cannot be confirmed')
    expect(r.detail).not.toContain('zero-write')
    expect(r.detail).not.toContain('rolled back')
    expect(r.detail).not.toContain('zero writes')
  })

  it('post-submission readback unavailable (no post group) → unknown, never verified/staged', async () => {
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [],
    })
    const { m } = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    // staged never comes back: no unknown shape ever yields staged
    expect(r.credentialState).not.toBe('staged')
  })

  it('malformed JSON and OAuth-only auth.json: refused before any payload is sent (zero stdin records)', async () => {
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

  it('decideAuthSyncV2: multiple active rows → unknown; benign inactive history not counted; "?" rows do not fall back', async () => {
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
