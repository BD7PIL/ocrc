import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_APP_VERSION, instanceIdFor } from '../../src/core/remote-instance.js'
import { flagAll, main, parseFlags } from '../../src/cli/remote.js'

/**
 * remote CLI flag-parsing contract (regression for a real-machine bug):
 *
 *   `node dist/cli/index.js remote up --yes demo@192.0.2.101` used to fail with
 *   "an instance id or --target user@host[:port] is required" — the old
 *   parseFlags consumed any non-`--` token immediately following a `--flag` as
 *   that flag's value, so `--yes` swallowed the positional instance id and the
 *   rest came up empty; boolean flags only survived by luck when written after
 *   the positional argument.
 *
 *   After the fix: known boolean flags (BOOL_FLAGS, aligned with each
 *   subcommand's flags.has(...)) are always true and never consume the next
 *   token; valued flags additionally accept the inline `--flag=value` form
 *   (both forms equivalent); flags outside the boolean set keep the exact
 *   "--flag value" behavior.
 *
 * Two test layers:
 *   · parseFlags/flagAll pure-function unit tests (the parser itself, clause
 *     by clause);
 *   · main() contract tests (the vi.mock manager pattern from
 *     cli-remote-up.test.ts): assert that `up --yes <id>` reaches the manager
 *     with the right id and opts.yes — all zero-network (add/list are purely
 *     local registration and reads).
 */

const world = vi.hoisted(() => ({
  upOutcome: { ok: true, detail: 'online' } as { ok?: boolean; detail?: string; needsConsent?: boolean; actions?: string[] },
  upCalls: [] as Array<{ id: string; opts: Record<string, unknown> | undefined }>,
}))

vi.mock('../../src/core/remote-instance-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-bridge.js')>()
  return {
    ...actual,
    createRemoteInstanceManager: () => ({
      up: async (id: string, opts: Record<string, unknown> | undefined) => {
        world.upCalls.push({ id, opts })
        return world.upOutcome
      },
      logs: () => [],
      status: () => undefined,
      dispose: () => {},
    }),
  }
})

const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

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
  home = mkdtempSync(join(tmpdir(), 'ocrc-cli-flags-'))
  world.upOutcome = { ok: true, detail: 'online' }
  world.upCalls = []
  const saved = process.env.OCRC_HOME
  process.env.OCRC_HOME = home
  return () => { process.env.OCRC_HOME = saved }
})

afterEach(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

/** Register a peer (the real store lives under a temp OCRC_HOME, never the
 *  real ~/.ocrc). The store debounces writes by 100 ms and the CLI's fresh
 *  store reads the file — flush before returning. */
function register(): string {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({ host: '192.0.2.101', user: 'demo', egress: 'direct', appVersion: '2.11.0', instancePort: 26101, localPort: 46411 })
  store.flush()
  return rec.id
}

describe('parseFlags — boolean flags do not swallow values / inline assignment', () => {
  it('up --yes <id>: a boolean flag does not swallow the positional argument (minimal repro of the real-machine bug)', () => {
    const { _, flags } = parseFlags(['up', '--yes', 'demo@192.0.2.101'])
    expect(_).toEqual(['up', 'demo@192.0.2.101'])
    expect(flags.get('yes')).toBe(true)
  })

  it('--yes <id>: boolean flag written before the positional argument; the id is no longer swallowed', () => {
    const { _, flags } = parseFlags(['--yes', 'inst-1'])
    expect(_).toEqual(['inst-1'])
    expect(flags.get('yes')).toBe(true)
  })

  it('--app-version=2.11.2 and --app-version 2.11.2 are equivalent', () => {
    const inline = parseFlags(['--app-version=2.11.2'])
    const spaced = parseFlags(['--app-version', '2.11.2'])
    expect(inline.flags.get('app-version')).toBe('2.11.2')
    expect(spaced.flags.get('app-version')).toBe('2.11.2')
    expect(inline._).toEqual([])
    expect(spaced._).toEqual([])
  })

  it('flags outside the boolean set are unchanged: --host H / --user U still take values, and the values stay out of the positionals', () => {
    const { _, flags } = parseFlags(['bootstrap', '--host', 'H', '--user', 'u'])
    expect(_).toEqual(['bootstrap'])
    expect(flags.get('host')).toBe('H')
    expect(flags.get('user')).toBe('u')
  })

  it('boolean flag at the end (no following token) is still true — prior behavior unchanged', () => {
    const { _, flags } = parseFlags(['up', 'inst-1', '--yes'])
    expect(_).toEqual(['up', 'inst-1'])
    expect(flags.get('yes')).toBe(true)
  })

  it('valued flag followed by another flag: does not swallow --token (prior behavior unchanged); the latter parses independently', () => {
    const { flags } = parseFlags(['--host', '--yes'])
    expect(flags.get('host')).toBe(true)
    expect(flags.get('yes')).toBe(true)
  })

  it('inline values have no effect on boolean flags: --yes=false is still always true (boolean flags have no negated form)', () => {
    const { _, flags } = parseFlags(['--yes=false', 'inst-1'])
    expect(_).toEqual(['inst-1'])
    expect(flags.get('yes')).toBe(true)
  })

  it('flagAll collects both forms; --component does not swallow a following --token (prior behavior unchanged)', () => {
    expect(flagAll(['--component', 'a', '--component=b', 'x', '--component', 'b'], 'component')).toEqual(['a', 'b', 'b'])
    expect(flagAll(['--component', '--dry-run'], 'component')).toEqual([])
  })
})

describe('cli remote up — parser regression (--yes no longer eats the id)', () => {
  it('up --yes <id>: positionals resolve to the instance id; the manager receives the right id and opts.yes === true', async () => {
    const id = register()
    capture()
    try {
      const code = await run(['up', '--yes', id, '--no-proxy'])
      expect(code).toBe(0)
      expect(world.upCalls).toHaveLength(1)
      expect(world.upCalls[0]!.id).toBe(id)
      expect(world.upCalls[0]!.opts?.yes).toBe(true)
    } finally { restore() }
  })

  it('up --yes --target demo@192.0.2.101: --target still receives its value and yes is still boolean true', async () => {
    capture()
    try {
      const code = await run(['up', '--yes', '--target', 'demo@192.0.2.101', '--no-proxy'])
      expect(code).toBe(0)
      expect(world.upCalls).toHaveLength(1)
      expect(world.upCalls[0]!.id).toBe(instanceIdFor({ host: '192.0.2.101', user: 'demo' }))
      expect(world.upCalls[0]!.opts?.yes).toBe(true)
    } finally { restore() }
  })
})

describe('cli remote add/list — both --app-version forms are equivalent (purely local registration, zero network)', () => {
  it('--app-version=2.11.2 and --app-version 2.11.2 store the same value in the record, and it is really applied (≠ other values)', async () => {
    expect(DEFAULT_APP_VERSION).not.toBe('2.11.2') // guard: the comparison value must differ from the default for the assertion to mean anything
    capture()
    let inlineJson: string
    let spacedJson: string
    let otherJson: string
    try {
      // add's store write is 100 ms-debounced and list's fresh store reads the
      // file (same as the note in cli-remote-up.test.ts) — wait for it to land
      // before reading.
      const settle = () => new Promise((r) => setTimeout(r, 150))
      await run(['add', '--host', 'peer', '--app-version=2.11.2'])
      await settle()
      logs = []; errors = []
      await run(['list', '--json'])
      inlineJson = [...logs, ...errors].join('\n')
      logs = []; errors = []
      await run(['add', '--host', 'peer', '--app-version', '2.11.2'])
      await settle()
      logs = []; errors = []
      await run(['list', '--json'])
      spacedJson = [...logs, ...errors].join('\n')
      logs = []; errors = []
      await run(['add', '--host', 'peer', '--app-version', '2.11.3'])
      await settle()
      logs = []; errors = []
      await run(['list', '--json'])
      otherJson = [...logs, ...errors].join('\n')
    } finally { restore() }
    expect(inlineJson).toBe(spacedJson)
    expect(inlineJson).not.toBe(otherJson)
    expect(inlineJson).toContain('2.11.2')
  })
})
