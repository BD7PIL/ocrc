import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'

/**
 * `ocrc remote up` exit-code contract (auto-provisioning):
 *   · non-interactive, provisioning required, no --yes → the manager returns
 *     needsConsent and the CLI exits **2** (usage tier, same gate as
 *     bootstrap's non-interactive refusal); the message says plainly "will
 *     push X to the remote, add --yes to proceed" and lists the actions — not
 *     one byte is written;
 *   · --yes lets it through (opts.yes === true is passed to the manager);
 *   · --no-provision is forwarded verbatim (skip auto-provisioning, just
 *     start).
 *
 * The manager is a vi.mock stub: only the CLI-level parameter passing and the
 * exit-code mapping matter here; the manager's provisioning decisions belong
 * to remote-instance-up-provision.test.ts.
 */

const world = vi.hoisted(() => ({
  upOutcome: { ok: false, needsConsent: true, actions: ['push OpenChamber 2.11.0 to ~/.ocrc/remote/openchamber/2.11.0'], detail: 'start precondition not met (OpenChamber 2.11.0 missing) — will push OpenChamber 2.11.0 to the remote; add --yes to proceed (or --dry-run to preview)' } as { ok?: boolean; detail?: string; needsConsent?: boolean; actions?: string[] },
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
  home = mkdtempSync(join(tmpdir(), 'ocrc-cli-up-'))
  world.upOutcome = { ok: false, needsConsent: true, actions: ['push OpenChamber 2.11.0 to ~/.ocrc/remote/openchamber/2.11.0'], detail: 'start precondition not met (OpenChamber 2.11.0 missing) — will push OpenChamber 2.11.0 to the remote; add --yes to proceed (or --dry-run to preview)' }
  world.upCalls = []
  const saved = process.env.OCRC_HOME
  process.env.OCRC_HOME = home
  return () => { process.env.OCRC_HOME = saved }
})

afterEach(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

/** Register a provisioning-tier peer (the real store lives under a temp
 *  OCRC_HOME, never the real ~/.ocrc). The store debounces writes by 100 ms
 *  and the CLI's fresh store reads the file — flush before returning. */
function register(): string {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({ host: 'peer', user: 'demo', egress: 'direct', appVersion: '2.11.0', instancePort: 26101, localPort: 46411 })
  store.flush()
  return rec.id
}

describe('cli remote up — auto-provisioning exit-code contract', () => {
  it('non-interactive, provisioning required, no --yes → exit 2; the message says plainly "will push … add --yes to proceed" and lists the actions', async () => {
    const id = register()
    capture()
    try {
      const code = await run(['up', id, '--no-proxy'])
      expect(code).toBe(2)
      const out = [...logs, ...errors].join('\n')
      expect(out).toContain('will push OpenChamber 2.11.0 to the remote')
      expect(out).toContain('--yes')
      expect(out).toContain('push OpenChamber 2.11.0 to ~/.ocrc/remote/openchamber/2.11.0')
      // No consent of any kind in the opts passed to the manager (the decision
      // belongs to the manager; the CLI only forwards intent)
      expect(world.upCalls).toHaveLength(1)
      expect(world.upCalls[0]!.opts?.yes).toBe(false)
      expect(world.upCalls[0]!.opts?.confirm).toBeUndefined()
    } finally { restore() }
  })

  it('--yes lets it through: opts.yes === true, success takes the normal finish (prints the open address, exit 0)', async () => {
    const id = register()
    world.upOutcome = { ok: true, detail: 'remote instance online; instance ready on :26101' }
    capture()
    try {
      const code = await run(['up', id, '--no-proxy', '--yes'])
      expect(code).toBe(0)
      expect(world.upCalls[0]!.opts?.yes).toBe(true)
      expect(logs.join('\n')).toContain('open: http://127.0.0.1:46411')
    } finally { restore() }
  })

  it('--no-provision is forwarded verbatim to the manager (skip auto-provisioning, just start)', async () => {
    const id = register()
    world.upOutcome = { ok: true, detail: 'remote instance online; instance ready on :26101' }
    capture()
    try {
      const code = await run(['up', id, '--no-proxy', '--yes', '--no-provision'])
      expect(code).toBe(0)
      expect(world.upCalls[0]!.opts?.noProvision).toBe(true)
    } finally { restore() }
  })

  it('non-interactive with --yes: no confirm gate is passed (TTY interactive confirmation only happens on a real terminal)', async () => {
    const id = register()
    world.upOutcome = { ok: true, detail: 'online' }
    capture()
    try {
      await run(['up', id, '--no-proxy', '--yes'])
      expect(world.upCalls[0]!.opts?.confirm).toBeUndefined()
    } finally { restore() }
  })
})
