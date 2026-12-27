import { afterEach, describe, expect, it, vi } from 'vitest'
import { openUrlExternally, urlSchemeOf } from '../../src/utils/open-url.js'

/**
 * openUrlExternally — the single implementation that hands a link to the OS
 * protocol handler (shared by `pairlink --open`, the bootstrap auto-open,
 * `connect --open` and `open`).
 *
 * Contract:
 *   · the scheme allowlist admits only http:/https:/openchamber:; everything
 *     else (file:/javascript:/scheme-less) is rejected before any spawn — the
 *     decision looks at the scheme only, never at specific characters: query
 *     characters like `&` are legitimate parts of a pairlink and must pass
 *     through verbatim (rejecting metacharacters would break pairing deep
 *     links);
 *   · win32 = `rundll32 url.dll,FileProtocolHandler <url>` — the URL is one
 *     standalone argv token, never re-parsed by cmd.exe (the injection surface
 *     of the old `cmd /c start` form); FileProtocolHandler goes through
 *     ShellExecute, so the registered openchamber:// handler still fires;
 *   · darwin = `open`, everything else = `xdg-open`, detached + unref (the
 *     handler outlives the CLI process);
 *   · failure is not an error path: a synchronous spawn throw returns false,
 *     an async 'error' (headless machines without xdg-open) still returns
 *     true — both paths emit a single stderr line and never exit non-zero.
 *
 * node:child_process is mocked entirely: the tests never launch a real system
 * opener.
 */

const world = vi.hoisted(() => ({
  spawns: [] as Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }>,
  throwOnSpawn: null as Error | null,
  errorAfterSpawn: null as Error | null,
}))

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[], opts: Record<string, unknown>) => {
    world.spawns.push({ cmd, args, opts })
    if (world.throwOnSpawn) throw world.throwOnSpawn
    const handlers: Array<(err: Error) => void> = []
    const err = world.errorAfterSpawn
    if (err) queueMicrotask(() => { for (const h of handlers) h(err) })
    return {
      once: (_event: string, handler: (err: Error) => void) => { handlers.push(handler) },
      unref: () => {},
    }
  },
}))

let logs: string[] = []
let errors: string[] = []
let origLog: typeof console.log
let origError: typeof console.error

function capture(): void {
  logs = []
  errors = []
  origLog = console.log
  origError = console.error
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }
}

function restore(): void {
  if (origLog) console.log = origLog
  if (origError) console.error = origError
}

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform })
  try {
    return fn()
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc)
  }
}

const LINK = 'openchamber://connect?token=one-time'

afterEach(() => {
  restore()
  world.spawns = []
  world.throwOnSpawn = null
  world.errorAfterSpawn = null
})

describe('urlSchemeOf / scheme allowlist', () => {
  it('allows only http/https/openchamber (case-insensitive)', () => {
    expect(urlSchemeOf('http://127.0.0.1:4610')).toBe('http:')
    expect(urlSchemeOf('HTTPS://example.com')).toBe('https:')
    expect(urlSchemeOf('OpenChamber://connect?token=x')).toBe('openchamber:')
    expect(urlSchemeOf('file:///C:/Windows/System32/calc.exe')).toBe('file:')
    expect(urlSchemeOf('javascript:alert(1)')).toBe('javascript:')
    // A Windows drive-letter path parses as a pseudo-scheme like "c:" — not on the allowlist, rejected all the same.
    expect(urlSchemeOf('C:\\some\\path')).toBe('c:')
    expect(urlSchemeOf('example.com/pair')).toBe('')
    expect(urlSchemeOf('')).toBe('')
  })
})

describe('openUrlExternally — the scheme allowlist rejects before any spawn', () => {
  it('file:// is rejected: no spawn at all, returns false, one stderr line', () => {
    capture()
    const ok = withPlatform('win32', () => openUrlExternally('file:///C:/Windows/System32/calc.exe'))
    expect(ok).toBe(false)
    expect(world.spawns).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('allowlist')
    expect(errors[0]).toContain('file:')
  })

  it('javascript:/scheme-less/drive-letter paths are rejected too; the error names only the scheme, never the token-bearing link', () => {
    capture()
    expect(withPlatform('win32', () => openUrlExternally('javascript:alert(document.cookie)'))).toBe(false)
    expect(withPlatform('win32', () => openUrlExternally('C:\\evil.lnk'))).toBe(false)
    expect(withPlatform('win32', () => openUrlExternally('example.com/pair'))).toBe(false)
    expect(world.spawns).toEqual([])
    // Leading whitespace is not "scheme-less": the trimmed link is admitted as openchamber and the trimmed link is what gets handed over
    const secret = 'openchamber://connect?token=example-secret'
    expect(withPlatform('win32', () => openUrlExternally(`   ${secret}   `))).toBe(true)
    expect(world.spawns).toHaveLength(1)
    expect(world.spawns[0]!.args[1]).toBe(secret)
    expect(errors.join('\n')).not.toContain('example-secret')
  })

  it('http/https/openchamber are opened normally (case-insensitive)', () => {
    capture()
    expect(withPlatform('win32', () => openUrlExternally('http://127.0.0.1:4610'))).toBe(true)
    expect(withPlatform('win32', () => openUrlExternally('HTTPS://example.com/pair'))).toBe(true)
    expect(withPlatform('win32', () => openUrlExternally(LINK))).toBe(true)
    expect(world.spawns).toHaveLength(3)
  })
})

describe('openUrlExternally — platform dispatch', () => {
  it('win32: rundll32 FileProtocolHandler with the URL as one standalone argv token (no cmd.exe re-parsing)', () => {
    capture()
    const ok = withPlatform('win32', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    expect(world.spawns).toEqual([
      { cmd: 'rundll32', args: ['url.dll,FileProtocolHandler', LINK], opts: { stdio: 'ignore', detached: true } },
    ])
    expect(errors).toEqual([])
  })

  it('deep-link fidelity: an openchamber:// link with & query strings passes through verbatim (pairing deep links must not break)', () => {
    capture()
    const deep = 'openchamber://connect?token=abc&device=dev-1&next=%2Fpair&x=a|b^c'
    withPlatform('win32', () => openUrlExternally(deep))
    const sp = world.spawns[0]!
    // one token in, one token out: no shell re-splitting anywhere — & | ^ are all data
    expect(sp.args).toEqual(['url.dll,FileProtocolHandler', deep])
    expect(sp.args.join(' ')).toContain('&device=dev-1')
    // no cmd / start involvement anywhere in the dispatch
    expect(world.spawns.some((s) => s.cmd === 'cmd' || s.args.includes('/c') || s.args.includes('start'))).toBe(false)
  })

  it('injection surface: a URL carrying command-splicing payloads stays data and produces no second command', () => {
    capture()
    const hostile = 'openchamber://p?x=1&calc.exe&start%20evil'
    withPlatform('win32', () => openUrlExternally(hostile))
    expect(world.spawns).toHaveLength(1)
    expect(world.spawns[0]!.cmd).toBe('rundll32')
    expect(world.spawns[0]!.args).toEqual(['url.dll,FileProtocolHandler', hostile])
  })

  it('darwin: open <url>', () => {
    capture()
    const ok = withPlatform('darwin', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    expect(world.spawns[0]).toMatchObject({ cmd: 'open', args: [LINK] })
  })

  it('linux: xdg-open <url>', () => {
    capture()
    const ok = withPlatform('linux', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    expect(world.spawns[0]).toMatchObject({ cmd: 'xdg-open', args: [LINK] })
  })
})

describe('openUrlExternally — failure is a one-line notice, not an error path', () => {
  it('synchronous spawn throw: returns false + one stderr line (never rethrown)', () => {
    capture()
    world.throwOnSpawn = new Error('EACCES')
    const ok = withPlatform('win32', () => openUrlExternally(LINK))
    expect(ok).toBe(false)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('could not open automatically')
    expect(errors[0]).toContain('EACCES')
  })

  it("async 'error' (headless machine without xdg-open): returns true even though spawn fired, one stderr line, no exit", async () => {
    capture()
    world.errorAfterSpawn = new Error('spawn xdg-open ENOENT')
    const ok = withPlatform('linux', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    await new Promise<void>((resolve) => { queueMicrotask(() => resolve()) })
    expect(errors).toEqual([expect.stringContaining('spawn xdg-open ENOENT')])
    expect(errors[0]).toContain('could not open automatically')
  })
})
