import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'
import { createRemoteInstancesStore, remoteInstancesPath } from '../../src/core/remote-instances.js'
import { ocrcHome } from '../../src/utils/paths.js'

/**
 * CLI contract for the single "ready" exit:
 *   · the sync-auth prefix follows credentialState: verified→OK (exit 0),
 *     staged→STAGED (exit 0, no OK), anything else→FAIL (exit 1);
 *   · the bootstrap completion line has two shapes (verified carries the
 *     definition-surface wording; unverified names the reason);
 *   · up/status/plan must never print an unqualified "ready" (locked by a
 *     source scan);
 *   · observed.auth.sync keeps its three-value vocabulary and is not polluted
 *     by the six-state credentialState.
 */

const world = vi.hoisted(() => ({
  auth: {
    ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: 'credentials verified 2/2',
    provider: { state: 'verified', checks: [], detail: 'provider/default-model definitions verified' },
  } as Record<string, unknown>,
  verify: undefined as Record<string, unknown> | undefined,
}))

vi.mock('../../src/core/remote-instance-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-bridge.js')>()
  return {
    ...actual,
    createRemoteInstanceManager: () => ({
      plan: async () => ({ reachable: true, target: 'demo@peer:22', actions: ['push payload'] }),
      apply: async () => ({ ok: true, detail: 'pushed' }),
      syncAuth: async () => world.auth,
      syncConfig: async () => ({ ok: true, detail: 'config synced' }),
      up: async () => ({ ok: true, detail: 'HTTP healthy' }),
      verifyAuth: async () => world.verify ?? world.auth,
      pairLink: async () => ({ ok: true, detail: 'pairing link generated', link: 'openchamber://pair?t=x', url: 'http://127.0.0.1:46411' }),
      status: () => undefined,
      dispose: () => {},
    }),
  }
})

class ExitError extends Error {
  constructor(readonly code: string | number | null) { super(`exit ${code}`) }
}

let exitMock: { mockRestore(): void } | undefined
let logs: string[] = []
let origLog: typeof console.log
let home = ''

function capture(): void {
  exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
    throw new ExitError(code ?? 0)
  }) as never)
  logs = []
  origLog = console.log
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
}
function restore(): void {
  exitMock?.mockRestore()
  exitMock = undefined
  if (origLog) console.log = origLog
}
async function run(argv: string[]): Promise<number> {
  try {
    await main(argv)
    return 0
  } catch (err) {
    if (err instanceof ExitError) return Number(err.code)
    throw err
  }
}

const ROOT = join(__dirname, '..', '..')

describe('sync-auth CLI prefix follows credentialState (single exit)', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ocrc-clicred-'))
    const saved = process.env.OCRC_HOME
    process.env.OCRC_HOME = home
    const store = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo' })
    store.flush()
    // Reset the world state per case (the staged cases rewrite world.auth —
    // without isolation they would pollute the later bootstrap completion-line
    // cases)
    world.auth = {
      ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: 'credentials verified 2/2',
      provider: { state: 'verified', checks: [], detail: 'provider/default-model definitions verified' },
    }
    world.verify = undefined
    return () => { process.env.OCRC_HOME = saved }
  })
  afterEach(() => {
    restore()
    rmSync(home, { recursive: true, force: true })
  })

  it('verified → OK prefix, exit 0', async () => {
    world.auth = { ok: true, credentialState: 'verified', effective: ['a'], detail: 'credentials verified 1/1' }
    capture()
    try {
      expect(await run(['sync-auth', 'demo@peer'])).toBe(0)
      expect(logs.join('\n')).toContain('OK')
      expect(logs.join('\n')).not.toContain('STAGED')
    } finally { restore() }
  })

  it('staged → fixed STAGED wording (no OK), exit 0', async () => {
    world.auth = { ok: true, credentialState: 'staged', effective: [], detail: 'credentials staged (pending verification)' }
    capture()
    try {
      expect(await run(['sync-auth', 'demo@peer'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('STAGED provisioned, pending verification — recheck once the instance starts; do not treat as ready')
      expect(out).not.toMatch(/^OK/m)
    } finally { restore() }
  })

  it('refused → FAIL, exit 1', async () => {
    world.auth = { ok: false, credentialState: 'refused', effective: [], detail: 'engine store initialized' }
    capture()
    try {
      expect(await run(['sync-auth', 'demo@peer'])).toBe(1)
      expect(logs.join('\n')).toContain('FAIL')
    } finally { restore() }
  })

  it('completion-line shape 1: verified (with definition-surface wording)', async () => {
    world.auth = { ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: 'credentials verified 2/2' }
    world.verify = { ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: 'credentials verified 2/2', provider: { state: 'verified', checks: [], detail: 'provider/default-model definitions verified' } }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      // Definition surface verified → the completion clause is generated from
      // provider.state (there is no fixed "unverified" copy)
      expect(out).toContain('done: demo@peer (credentials verified 2/2; provider/default-model definitions verified)')
    } finally { restore() }
  })

  it('completion-line shape 2: unverified (names the reason, must not read as ready)', async () => {
    world.auth = { ok: true, credentialState: 'staged', effective: [], detail: 'credentials staged (pending verification)' }
    world.verify = { ok: true, credentialState: 'staged', effective: [], detail: 'engine still uninitialized', provider: { state: 'unknown', checks: [], detail: 'engine not running' } }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      // The two warn steps append "; N warning(s) — see WARN above" — this pins
      // the clause itself (staged no longer has canned wording: bootstrap passes
      // the verify detail through verbatim — staged has no producer)
      expect(out).toContain('done: demo@peer (credentials unverified — do not treat as ready: engine still uninitialized')
    } finally { restore() }
  })

  it('completion-line shape 3: n/a (--no-sync-auth)', async () => {
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-sync-auth', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('done: demo@peer (credentials unverified — do not treat as ready: skipped per --no-sync-auth)')
    } finally { restore() }
  })

  it('definition surface n/a → ready=unverified plus a "not compared" completion clause (no sugar-coating)', async () => {
    world.verify = {
      ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: 'credentials verified 2/2',
      provider: { state: 'n/a', checks: [], detail: '' },
    }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('done: demo@peer (credentials unverified — do not treat as ready: credentials verified; provider/default-model not compared — the control side has nothing configured')
      expect(out).toContain('WARN verify-auth')
    } finally { restore() }
  })

  it('definition surface partial → the completion clause names the failed check; ready=unverified', async () => {
    world.verify = {
      ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: 'credentials verified 2/2',
      provider: {
        state: 'partial', checks: [
          { id: 'cfgdoc', ok: false, reason: 'config doc model conflict: doc a1b2c3d4 declares x/1 ≠ expected synth-a/mx' },
        ], detail: 'definition surface did not fully pass',
      },
    }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('credentials unverified — do not treat as ready: credentials verified; provider/default-model: partial — cfgdoc')
      expect(out).toContain('WARN verify-auth')
    } finally { restore() }
  })
})

describe('source-surface locks', () => {
  it('up/status/plan never print an unqualified "ready" — every "ready" carries a qualifier (comment lines do not count)', () => {
    for (const rel of ['src/core/remote-instance-bridge.ts', 'src/cli/remote.ts', 'src/core/remote-instance-bootstrap.ts']) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      const offenders = src.split('\n')
        .map((line, i) => ({ line, i }))
        // Only user-visible strings are locked: wording inside comment lines
        // (// or block-comment *) is not an exit
        .filter(({ line }) => {
          const t = line.trim()
          return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
        })
        .filter(({ line }) => line.includes('treat as ready') && !line.includes('do not treat as ready'))
      expect(offenders.map(({ i, line }) => `${rel}:${i + 1} ${line.trim()}`)).toEqual([])
    }
  })

  it('the degraded wording is generated from the definition-surface state: the fixed "unverified" copy is retired', () => {
    for (const rel of ['src/cli/remote.ts', 'src/core/remote-instance-bridge.ts', 'src/core/remote-instance-bootstrap.ts']) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      expect(src, rel).not.toContain('provider/default model unverified')
    }
    const cli = readFileSync(join(ROOT, 'src/cli/remote.ts'), 'utf8')
    expect(cli).toContain('provider/default-model definitions:')
    const boot = readFileSync(join(ROOT, 'src/core/remote-instance-bootstrap.ts'), 'utf8')
    expect(boot).toContain('provider/default-model definitions verified')
  })

  it('observed.auth.sync writes only the three-value vocabulary (credentialState never enters the store)', () => {
    const bridge = readFileSync(join(ROOT, 'src/core/remote-instance-bridge.ts'), 'utf8')
    // Strip comment lines first (discussing staged/partial in prose is not a
    // write), then scan with a window
    const lines = bridge.split('\n').filter((line) => {
      const t = line.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    const writers = lines.map((line, i) => ({ line, i })).filter(({ line }) => line.includes('observed'))
    expect(writers.length).toBeGreaterThan(0)
    for (const { i } of writers) {
      const window = lines.slice(Math.max(0, i - 2), i + 3).join('\n')
      expect(window).not.toMatch(/credentialState/)
      expect(window).not.toMatch(/providerState/)
      expect(window).not.toMatch(/'staged'|'partial'/)
    }
  })
})
