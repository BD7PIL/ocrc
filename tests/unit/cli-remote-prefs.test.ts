import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, remoteHelp } from '../../src/cli/remote.js'
import { createRemoteInstancesStore, remoteInstancesPath } from '../../src/core/remote-instances.js'
import { ocrcHome } from '../../src/utils/paths.js'

/** CLI preference carry commands: --only/--dry-run forwarding, --json + exit codes, help. */

const REMOTE_NAMES = ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json', 'plugin-switches.json.last-good'] as const

const peer = vi.hoisted(() => ({
  remoteFiles: {} as Record<string, string | undefined>,
  readCalls: 0,
  writeCalls: [] as Array<{ dir: string; script: string; files: Record<string, string> }>,
}))

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function readOutput(files: Record<string, string | undefined>): string {
  let out = ''
  for (const name of REMOTE_NAMES) {
    const text = files[name]
    if (text === undefined) { out += `OCRC_MISSING ${name}\n`; continue }
    out += `OCRC_FILE ${name} BEGIN\n${b64(text)}\n\nOCRC_FILE ${name} END\n`
  }
  return out
}

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async () => ({ code: 0, stdout: '', stderr: '' }),
    sshRunWithStdin: async (_target: unknown, _command: string, input: string | Buffer) => {
      const payload = typeof input === 'string' ? input : input.toString('utf8')
      const script = Buffer.from(payload, 'base64').toString('utf8')
      if (script.includes('OCRC_FILE')) {
        peer.readCalls += 1
        return { code: 0, stdout: readOutput(peer.remoteFiles), stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    pipeTarOverSsh: async (_target: unknown, dir: string, script: string) => {
      const orderMatch = /for f in ([^;]+); do/.exec(script)
      const order = (orderMatch ? orderMatch[1].trim().split(/\s+/) : []).filter((name) => REMOTE_NAMES.includes(name as never))
      const files: Record<string, string> = {}
      for (const name of order) files[name] = readFileSync(join(dir, name), 'utf8')
      peer.writeCalls.push({ dir, script, files })
      for (const [name, content] of Object.entries(files)) peer.remoteFiles[name] = content
      const tag = /B="\$HOME\/\.ocrc\/backups\/openchamber-prefs\/([^"]+)"/.exec(script)?.[1] ?? ''
      const lines = Object.keys(files).map((name) => `wrote: ${name}`)
      lines.push(`backup: /home/demo/.ocrc/backups/openchamber-prefs/${tag}`)
      lines.push('ocrc-prefs: applied')
      return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' }
    },
  }
})

class ExitError extends Error {
  constructor(readonly code: string | number | null) { super(`exit ${code}`) }
}

let exitMock: { mockRestore(): void } | undefined
let logs: string[] = []
let origLog: typeof console.log
let home = ''
let ctlDir = ''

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
async function runWithReadbackTimer(argv: string[]): Promise<number> {
  vi.useFakeTimers()
  try {
    const promise = run(argv)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2500)
    await vi.advanceTimersByTimeAsync(2500)
    return await promise
  } finally {
    vi.useRealTimers()
  }
}

function writeLocalFiles(): void {
  mkdirSync(ctlDir, { recursive: true })
  writeFileSync(join(ctlDir, 'settings.json'), JSON.stringify({ language: 'en', keep: 'local', desktopUiPassword: 'local-secret', theme: 'dark' }, null, 2))
  writeFileSync(join(ctlDir, 'preferences.json'), JSON.stringify({ version: 1, fields: { a: { value: 2, updatedAt: 2 } } }, null, 2))
  writeFileSync(join(ctlDir, 'routing.json'), JSON.stringify({ enabled: false }, null, 2))
  writeFileSync(join(ctlDir, 'plugin-switches.json'), JSON.stringify({ version: 1, disabled: [] }, null, 2))
}

describe('CLI preference commands', () => {
  let restoreEnv: (() => void) | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ocrc-cliprefs-'))
    const savedOcrc = process.env.OCRC_HOME
    const savedHome = process.env.HOME
    const savedProfile = process.env.USERPROFILE
    process.env.OCRC_HOME = home
    process.env.HOME = home
    process.env.USERPROFILE = home
    restoreEnv = () => {
      process.env.OCRC_HOME = savedOcrc
      process.env.HOME = savedHome
      process.env.USERPROFILE = savedProfile
    }
    ctlDir = join(home, '.config', 'openchamber')
    writeLocalFiles()
    peer.remoteFiles = {
      'settings.json': JSON.stringify({ keep: 'old', remoteOnlyKey: true, desktopUiPassword: 'remote-secret' }),
      'preferences.json': JSON.stringify({ version: 1, fields: { a: { value: 1, updatedAt: 1 }, remoteOnly: { value: 7, updatedAt: 1 } } }),
      'routing.json': undefined,
      'plugin-switches.json': undefined,
      'plugin-switches.json.last-good': undefined,
    }
    peer.readCalls = 0
    peer.writeCalls = []
    const store = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    store.upsert({
      host: 'peer', user: 'demo', uiPassword: 'pw', instancePort: 2610,
      egress: 'direct', provision: 'reuse', appVersion: '2.3.3',
    })
    store.flush()
  })

  afterEach(() => {
    restore()
    restoreEnv?.()
    rmSync(home, { recursive: true, force: true })
  })

  it('prefs --json prints the outcome (exit 0/1); text mode prints rows + OK/FAIL', async () => {
    capture()
    expect(await run(['prefs', 'demo@peer', '--json'])).toBe(0)
    const okOut = JSON.parse(logs.join('\n')) as { ok: boolean; files: Array<{ file: string; state: string }> }
    expect(okOut.ok).toBe(true)
    expect(okOut.files.map((file) => [file.file, file.state])).toEqual([
      ['settings.json', 'merged'], ['preferences.json', 'changed'], ['routing.json', 'new'], ['plugin-switches.json', 'new'],
    ])
    restore()

    capture()
    expect(await run(['prefs', 'demo@peer'])).toBe(0)
    expect(logs.join('\n')).toContain('settings.json merged (changed 1, added 1, keptRemote 2)')
    expect(logs.join('\n')).toMatch(/^OK\s+4 preference file\(s\) checked$/m)
    restore()

    peer.remoteFiles['settings.json'] = '{bad'
    capture()
    expect(await run(['prefs', 'demo@peer', '--json'])).toBe(1)
    const failOut = JSON.parse(logs.join('\n')) as { ok: boolean; detail?: string }
    expect(failOut.ok).toBe(false)
    expect(failOut.detail).toContain('remote settings.json is not valid JSON')
    restore()

    capture()
    expect(await run(['prefs', 'demo@peer'])).toBe(1)
    expect(logs.join('\n')).toMatch(/^FAIL remote settings\.json is not valid JSON/m)
    restore()
  })

  it('sync-prefs --dry-run enumerates and writes nothing; --only subset writes only those files; unknown --only fails exit 1', async () => {
    capture()
    expect(await run(['sync-prefs', 'demo@peer', '--dry-run'])).toBe(0)
    expect(logs.join('\n')).toMatch(/^OK\s+dry run: settings\.json merged \(changed 1, added 1, kept 2\); preferences\.json changed; routing\.json new; plugin-switches\.json new$/m)
    expect(peer.writeCalls).toHaveLength(0)
    expect(peer.readCalls).toBe(1)
    restore()

    capture()
    expect(await run(['sync-prefs', 'demo@peer', '--only', 'nope.json'])).toBe(1)
    expect(logs.join('\n')).toMatch(/^FAIL unknown preference files: nope\.json/m)
    expect(peer.writeCalls).toHaveLength(0)
    expect(peer.readCalls).toBe(1)
    restore()

    peer.writeCalls = []
    peer.readCalls = 0
    capture()
    expect(await runWithReadbackTimer(['sync-prefs', 'demo@peer', '--only', 'settings.json', '--only', 'plugin-switches.json'])).toBe(0)
    expect(logs.join('\n')).toMatch(/^OK\s+synced 3 file\(s\)/m)
    expect(Object.keys(peer.writeCalls[0].files)).toEqual(['settings.json', 'plugin-switches.json', 'plugin-switches.json.last-good'])
    expect(peer.remoteFiles['preferences.json']).toBe(JSON.stringify({ version: 1, fields: { a: { value: 1, updatedAt: 1 }, remoteOnly: { value: 7, updatedAt: 1 } } }))
    restore()

    // Missing local file named explicitly → FAIL exit 1, zero ssh.
    rmSync(join(ctlDir, 'routing.json'))
    peer.readCalls = 0
    peer.writeCalls = []
    capture()
    expect(await run(['sync-prefs', 'demo@peer', '--only', 'routing.json'])).toBe(1)
    expect(logs.join('\n')).toContain('control-side preference files missing: routing.json')
    expect(peer.readCalls).toBe(0)
    expect(peer.writeCalls).toHaveLength(0)
    restore()
  })

  it('help lists prefs + sync-prefs', () => {
    expect(remoteHelp).toContain('ocrc remote prefs <id> [--json]')
    expect(remoteHelp).toContain('ocrc remote sync-prefs <id> [--only <file>]... [--dry-run]')
  })
})
