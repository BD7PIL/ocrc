import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'

/**
 * bootstrap pairing-link auto-open (2.0.0-alpha.26) — CLI contract,
 * non-interactive, zero network:
 *
 *   · Default (no flag): as soon as the pairlink step generates the link it is
 *     handed to the OS protocol handler — openUrlExternally exactly once, with
 *     the one-time link as the argument;
 *   · `--no-open-pairlink`: nothing is opened at all (headless environments)
 *     and a skip notice is printed;
 *   · `--open` is mutually exclusive with the default auto-open: the one-time
 *     link is not launched twice — when auto-open already opened the deep link,
 *     an explicit --open only opens the local http URL on top;
 *   · the pairlink subcommand's --open goes through the same helper
 *     (utils/open-url.ts).
 *
 * Double stub, manager + open-url: the manager answers with seven all-OK steps
 * and openUrlExternally records calls without actually spawning (on a real
 * desktop `cmd /c start` would pop the confirmation page).
 */

const world = vi.hoisted(() => ({
  opens: [] as string[],
}))

vi.mock('../../src/utils/open-url.js', () => ({
  openUrlExternally: (url: string) => {
    world.opens.push(url)
    return true
  },
}))

vi.mock('../../src/core/remote-instance-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-bridge.js')>()
  return {
    ...actual,
    createRemoteInstanceManager: () => ({
      plan: async () => ({ reachable: true, target: 'demo@192.0.2.101:22', actions: ['push payload', 'install app'] }),
      apply: async () => ({ ok: true, detail: 'pushed' }),
      syncAuth: async () => ({ ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: 'credentials verified 2/2', pushedFp: { a: 'aa', b: 'bb' }, provider: { state: 'verified', checks: [], detail: 'provider/default-model definitions verified' } }),
      verifyAuth: async () => ({ ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: 'credentials verified 2/2', provider: { state: 'verified', checks: [], detail: 'provider/default-model definitions verified' } }),
      syncConfig: async () => ({ ok: true, detail: 'config synced' }),
      up: async () => ({ ok: true, detail: 'online' }),
      pairLink: async () => ({
        ok: true,
        detail: 'pairing link generated',
        link: 'openchamber://connect?token=one-time',
        expiresAt: '2026-12-25T00:00:00Z',
        url: 'http://127.0.0.1:46411',
      }),
      status: () => undefined,
      dispose: () => {},
    }),
  }
})

const LINK = 'openchamber://connect?token=one-time'

class ExitError extends Error {
  constructor(readonly code: string | number | null) {
    super(`exit ${code}`)
  }
}

let exitMock: { mockRestore(): void } | undefined
let logs: string[] = []
let errors: string[]
let origLog: typeof console.log
let origError: typeof console.error
let home = ''

function capture(): void {
  exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
    throw new ExitError(code ?? 0)
  }) as never)
  logs = []
  errors = []
  origLog = console.log
  origError = console.error
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }
}

function restore(): void {
  exitMock?.mockRestore()
  exitMock = undefined
  if (origLog) console.log = origLog
  if (origError) console.error = origError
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

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ocrc-bootstrap-open-'))
  world.opens = []
  const saved = process.env.OCRC_HOME
  process.env.OCRC_HOME = home
  return () => { process.env.OCRC_HOME = saved }
})

afterEach(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

describe('bootstrap pairing-link auto-open — on by default, --no-open-pairlink turns it off', () => {
  it('default: the link is opened exactly once as soon as it exists (deep link verbatim) and the link itself is printed', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.0.2.101', '--yes'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([LINK])
      const out = logs.join('\n')
      expect(out).toContain(LINK)
      expect(out).not.toContain('--no-open-pairlink')
    } finally { restore() }
  })

  it('--no-open-pairlink: nothing is opened at all, skip notice printed (headless-environment contract)', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.0.2.101', '--yes', '--no-open-pairlink'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([])
      expect(logs.join('\n')).toContain('--no-open-pairlink')
    } finally { restore() }
  })

  it('--open is mutually exclusive with auto-open: the deep link opens once via the default path, explicit --open adds only the local http URL', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.0.2.101', '--yes', '--open'])
      expect(code).toBe(0)
      // The local port is derived from the registration record (not the
      // placeholder port in the pairlink stub) — anchor on the "open:" line's
      // URL in the terminal output and assert it matches what was opened.
      const printed = logs.join('\n').match(/open: (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      expect(printed).toBeTruthy()
      expect(world.opens).toEqual([LINK, printed])
    } finally { restore() }
  })

  it('explicit --open still opens the deep link under --no-open-pairlink (explicit intent is not vetoed by the opt-out)', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.0.2.101', '--yes', '--no-open-pairlink', '--open'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([LINK])
    } finally { restore() }
  })
})

describe('pairlink subcommand — shares the same openUrlExternally helper as bootstrap', () => {
  it('pairlink --open (with --target naming the instance): opens the deep link once; without --open nothing is opened', async () => {
    capture()
    try {
      const code = await run(['pairlink', '--open', '--target', 'demo@192.0.2.101'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([LINK])
      world.opens = []
      const code2 = await run(['pairlink', '--target', 'demo@192.0.2.101'])
      expect(code2).toBe(0)
      expect(world.opens).toEqual([])
    } finally { restore() }
  })
})
