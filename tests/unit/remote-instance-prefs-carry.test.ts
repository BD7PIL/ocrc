import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Preference carry bridge tests: the real manager against an intercepted ssh/tar
 * seam. B1 reads a mocked remote file table; B2 updates it from the staging
 * directory and the B3 read-back sees the updated table (with explicit
 * override hooks for mismatch/failure cases). The read-back delay uses fake
 * timers so the suite stays fast.
 */

const REMOTE_NAMES = ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json', 'plugin-switches.json.last-good'] as const

const peer = vi.hoisted(() => ({
  localDir: '',
  remoteFiles: {} as Record<string, string | undefined>,
  readbackFiles: undefined as Record<string, string | undefined> | undefined,
  readCalls: 0,
  readScripts: [] as string[],
  writeCalls: [] as Array<{ dir: string; script: string; files: Record<string, string> }>,
  readOverride: undefined as undefined | ((script: string) => { code: number | null; stdout: string; stderr: string }),
  writeOverride: undefined as undefined | ((ctx: { dir: string; script: string; files: Record<string, string> }) => { code: number | null; stdout: string; stderr: string }),
}))

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function readOutput(files: Record<string, string | undefined>): string {
  let out = ''
  for (const name of REMOTE_NAMES) {
    const text = files[name]
    if (text === undefined) {
      out += `OCRC_MISSING ${name}\n`
      continue
    }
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
      peer.readScripts.push(script)
      peer.readCalls += 1
      if (peer.readOverride) return peer.readOverride(script)
      const files = peer.readCalls > 1 && peer.readbackFiles ? peer.readbackFiles : peer.remoteFiles
      return { code: 0, stdout: readOutput(files), stderr: '' }
    },
    pipeTarOverSsh: async (_target: unknown, dir: string, script: string) => {
      const orderMatch = /for f in ([^;]+); do/.exec(script)
      const order = orderMatch ? orderMatch[1].trim().split(/\s+/) : readdirSync(dir)
      const files: Record<string, string> = {}
      for (const name of order) files[name] = readFileSync(join(dir, name), 'utf8')
      peer.writeCalls.push({ dir, script, files })
      if (peer.writeOverride) return peer.writeOverride({ dir, script, files })
      const tag = /B="\$HOME\/\.ocrc\/backups\/openchamber-prefs\/([^"]+)"/.exec(script)?.[1] ?? ''
      for (const [name, content] of Object.entries(files)) peer.remoteFiles[name] = content
      const lines: string[] = []
      for (const name of Object.keys(files)) lines.push(`wrote: ${name}`)
      lines.push(`backup: /home/demo/.ocrc/backups/openchamber-prefs/${tag}`)
      lines.push('ocrc-prefs: applied')
      return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

let root = ''

const LOCAL_SETTINGS = { language: 'en', keep: 'local', desktopUiPassword: 'local-secret', theme: 'dark' }
const LOCAL_PREFS = { version: 1, fields: { a: { value: 2, updatedAt: 20 }, localOnly: { value: 3, updatedAt: 20 } } }
const LOCAL_ROUTING = { enabled: false }
const LOCAL_SWITCHES = { version: 1, disabled: ['b'], syncSet: true }

const REMOTE_SETTINGS = { keep: 'old', remoteOnlyKey: true, desktopUiPassword: 'remote-secret', language: 'fr' }
const REMOTE_PREFS = { version: 1, extraTop: { x: 1 }, fields: { a: { value: 1, updatedAt: 10 }, remoteOnly: { value: 7, updatedAt: 10 } } }

function writeLocal(files: Record<string, string | undefined>): void {
  mkdirSync(peer.localDir, { recursive: true })
  for (const name of REMOTE_NAMES) {
    const text = files[name]
    const target = join(peer.localDir, name)
    if (text === undefined) rmSync(target, { force: true })
    else writeFileSync(target, text)
  }
}

function writeLocalDocs(over: Partial<Record<'settings.json' | 'preferences.json' | 'routing.json' | 'plugin-switches.json' | 'plugin-switches.json.last-good', string | undefined>> = {}): void {
  const files: Record<string, string | undefined> = {
    'settings.json': JSON.stringify(LOCAL_SETTINGS, null, 2),
    'preferences.json': JSON.stringify(LOCAL_PREFS, null, 2),
    'routing.json': JSON.stringify(LOCAL_ROUTING, null, 2),
    'plugin-switches.json': JSON.stringify(LOCAL_SWITCHES, null, 2),
    'plugin-switches.json.last-good': undefined,
    ...over,
  }
  writeLocal(files)
}

function setRemoteDefaults(over: Record<string, string | undefined> = {}): void {
  peer.remoteFiles = {
    'settings.json': JSON.stringify(REMOTE_SETTINGS),
    'preferences.json': JSON.stringify(REMOTE_PREFS),
    'routing.json': undefined,
    'plugin-switches.json': undefined,
    'plugin-switches.json.last-good': undefined,
    ...over,
  }
}

function manager(over: Record<string, unknown> = {}) {
  const store = createRemoteInstancesStore(join(root, 'remote-instances.json'), { flushOnExit: false })
  const instance = createRemoteInstanceManager({ store, localOpenchamberDir: peer.localDir })
  store.upsert({
    host: 'peer', user: 'demo', uiPassword: 'pw-secret', instancePort: 2610,
    egress: 'direct', provision: 'reuse', appVersion: '2.3.3',
    enginePath: '/home/demo/.ocrc/remote/engine/opencode', ...over,
  })
  return { m: instance, id: 'demo@peer' }
}

/** Run a manager call with fake timers so the B3 2s read-back delay resolves
 *  immediately; timers created inside the call are advanced in both passes. */
async function withReadbackTimer<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers()
  try {
    const promise = fn()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2500)
    await vi.advanceTimersByTimeAsync(2500)
    return await promise
  } finally {
    vi.useRealTimers()
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ocrc-prefsync-'))
  peer.localDir = join(root, '.config', 'openchamber')
  mkdirSync(peer.localDir, { recursive: true })
  peer.remoteFiles = {}
  peer.readbackFiles = undefined
  peer.readCalls = 0
  peer.readScripts = []
  peer.writeCalls = []
  peer.readOverride = undefined
  peer.writeOverride = undefined
  writeLocalDocs()
  setRemoteDefaults()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('prefsInfo', () => {
  it('computes the plan states (merged counts / changed / new) and reads once', async () => {
    const logs = await manager().m.prefsInfo('demo@peer')
    expect(logs.ok).toBe(true)
    expect(logs.detail).toBe('4 preference file(s) checked')
    expect(peer.readCalls).toBe(1)
    const byFile = new Map(logs.files.map((plan) => [plan.file, plan]))
    expect(byFile.get('settings.json')).toMatchObject({
      local: true, remote: true, state: 'merged',
      settings: { changed: 2, added: 0, keptRemote: 2 },
      detail: 'changed 2, added 0, keptRemote 2',
    })
    expect(byFile.get('preferences.json')).toMatchObject({ local: true, remote: true, state: 'changed' })
    expect(byFile.get('routing.json')).toMatchObject({ local: true, remote: false, state: 'new' })
    expect(byFile.get('plugin-switches.json')).toMatchObject({ local: true, remote: false, state: 'new' })
  })

  it('remote unreachable → ok:false, all four unknown, detail names the failure', async () => {
    peer.readOverride = () => ({ code: 255, stdout: '', stderr: 'ssh: connect timed out\n' })
    const out = await manager().m.prefsInfo('demo@peer')
    expect(out.ok).toBe(false)
    expect(out.detail).toContain('failed to read the remote OpenChamber preference files')
    expect(out.detail).toContain('ssh: connect timed out')
    expect(out.files).toHaveLength(4)
    expect(out.files.every((plan) => plan.state === 'unknown')).toBe(true)
    expect(out.files.find((plan) => plan.file === 'settings.json')?.local).toBe(true)
  })

  it('corrupt JSON → ok:false, the related file is unknown and the detail names it', async () => {
    peer.remoteFiles['settings.json'] = '{bad'
    const remoteBad = await manager().m.prefsInfo('demo@peer')
    expect(remoteBad.ok).toBe(false)
    expect(remoteBad.detail).toContain('remote settings.json is not valid JSON')
    expect(remoteBad.files.find((plan) => plan.file === 'settings.json')?.state).toBe('unknown')
    expect(remoteBad.files.find((plan) => plan.file === 'preferences.json')?.state).toBe('changed')

    setRemoteDefaults()
    writeLocalDocs({ 'preferences.json': '{bad' })
    const localBad = await manager().m.prefsInfo('demo@peer')
    expect(localBad.ok).toBe(false)
    expect(localBad.detail).toContain('control-side preferences.json is not valid JSON')
    expect(localBad.files.find((plan) => plan.file === 'preferences.json')?.state).toBe('unknown')
  })
})

describe('syncPrefs', () => {
  it('full flow: merge settings/preferences, copy routing/plugin-switches + last-good, back up, read back and report notes', async () => {
    const logs: string[] = []
    const { m, id } = manager()
    const out = await withReadbackTimer(() => m.syncPrefs(id, { onLog: (line) => logs.push(line) }))
    expect(out.ok).toBe(true)
    expect(out.wrote).toEqual(['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'])
    expect(out.backup).toMatch(/^\/home\/demo\/\.ocrc\/backups\/openchamber-prefs\//)
    expect(out.plan?.find((plan) => plan.file === 'settings.json')?.state).toBe('merged')
    expect(out.notes).toContain('plugin-switches.json denials take effect after the instance refreshes or restarts')
    expect(out.notes.some((note) => note.includes('remote-only field(s) kept'))).toBe(true)
    expect(peer.writeCalls).toHaveLength(1)
    const written = peer.writeCalls[0]
    expect(Object.keys(written.files).sort()).toEqual([
      'plugin-switches.json', 'plugin-switches.json.last-good', 'preferences.json', 'routing.json', 'settings.json',
    ])
    expect(written.script).toContain('umask 077')
    expect(written.script).toContain('chmod 600')
    expect(written.script).toContain("trap 'rm -rf \"$S\"' EXIT")
    expect(written.script).toContain('for f in settings.json preferences.json routing.json plugin-switches.json plugin-switches.json.last-good; do')
    expect(peer.readCalls).toBe(2)

    // settings: local overrides + filtered blacklist/device keys; remote-only and remote blocked keys survive.
    const mergedSettings = JSON.parse(peer.remoteFiles['settings.json']!) as Record<string, unknown>
    expect(mergedSettings).toMatchObject({
      language: 'en', keep: 'local', remoteOnlyKey: true, desktopUiPassword: 'remote-secret',
    })
    expect(mergedSettings).not.toHaveProperty('theme')
    expect(written.files['settings.json']).toMatch(/\n$/)
    expect(written.files['settings.json']).toContain('\n  "language"')

    // preferences: fields-level merge keeps remote unknown top-level key + remote-only field.
    const mergedPrefs = JSON.parse(peer.remoteFiles['preferences.json']!) as {
      version: number; extraTop: unknown; fields: Record<string, { value: unknown }>
    }
    expect(mergedPrefs.version).toBe(1)
    expect(mergedPrefs.extraTop).toEqual({ x: 1 })
    expect(mergedPrefs.fields.a.value).toBe(2)
    expect(mergedPrefs.fields.remoteOnly.value).toBe(7)
    expect(mergedPrefs.fields.localOnly.value).toBe(3)

    expect(peer.remoteFiles['routing.json']).toBe(JSON.stringify(LOCAL_ROUTING, null, 2))
    expect(peer.remoteFiles['plugin-switches.json']).toBe(JSON.stringify(LOCAL_SWITCHES, null, 2))
    expect(peer.remoteFiles['plugin-switches.json.last-good']).toBe(JSON.stringify(LOCAL_SWITCHES, null, 2))
    expect(existsSync(written.dir)).toBe(false)
    expect(logs).toContain('$ sync-prefs settings.json preferences.json routing.json plugin-switches.json')
    expect(logs.some((line) => line.startsWith('wrote: settings.json'))).toBe(true)
    expect(logs.some((line) => line.startsWith('backup: '))).toBe(true)
  })

  it('local last-good is written when present and verified on read-back', async () => {
    const lastGood = JSON.stringify({ version: 1, disabled: ['x'], marker: 'lastgood' })
    writeLocalDocs({ 'plugin-switches.json.last-good': lastGood })
    const out = await withReadbackTimer(() => manager().m.syncPrefs('demo@peer', { files: ['plugin-switches.json'] }))
    expect(out.ok).toBe(true)
    expect(peer.remoteFiles['plugin-switches.json']).toBe(JSON.stringify(LOCAL_SWITCHES, null, 2))
    expect(peer.remoteFiles['plugin-switches.json.last-good']).toBe(lastGood)
    expect(peer.writeCalls[0].files['plugin-switches.json.last-good']).toBe(lastGood)
  })

  it('dry-run writes nothing, returns the plan and an enumerated detail', async () => {
    const out = await manager().m.syncPrefs('demo@peer', { dryRun: true })
    expect(out.ok).toBe(true)
    expect(out.wrote).toEqual([])
    expect(out.backup).toBeUndefined()
    expect(peer.writeCalls).toHaveLength(0)
    expect(peer.readCalls).toBe(1)
    expect(out.detail).toBe('dry run: settings.json merged (changed 2, added 0, kept 2); preferences.json changed; routing.json new; plugin-switches.json new')
    expect(out.plan?.map((plan) => plan.state)).toEqual(['merged', 'changed', 'new', 'new'])
  })

  it('--only subset keeps the apply order settings → … → last-good and leaves unselected files untouched', async () => {
    const out = await withReadbackTimer(() => manager().m.syncPrefs('demo@peer', { files: ['plugin-switches.json', 'settings.json'] }))
    expect(out.ok).toBe(true)
    expect(out.wrote).toEqual(['settings.json', 'plugin-switches.json'])
    expect(Object.keys(peer.writeCalls[0].files)).toEqual(['settings.json', 'plugin-switches.json', 'plugin-switches.json.last-good'])
    expect(peer.writeCalls[0].script).toContain('for f in settings.json plugin-switches.json plugin-switches.json.last-good; do')
    expect(peer.remoteFiles['routing.json']).toBeUndefined()
    expect(peer.remoteFiles['preferences.json']).toBe(JSON.stringify(REMOTE_PREFS))
    expect(out.notes).toContain('plugin-switches.json denials take effect after the instance refreshes or restarts')
    expect(out.notes.some((note) => note.includes('remote-only field'))).toBe(false)
  })

  it('explicit missing/unknown/empty selection fails with zero ssh; default missing files add a note; empty default is a no-op', async () => {
    writeLocalDocs({ 'routing.json': undefined })
    const missing = await manager().m.syncPrefs('demo@peer', { files: ['routing.json'] })
    expect(missing).toMatchObject({ ok: false, wrote: [], notes: [] })
    expect(missing.detail).toContain('control-side preference files missing: routing.json')
    const unknown = await manager().m.syncPrefs('demo@peer', { files: ['nope.json' as never] })
    expect(unknown.ok).toBe(false)
    expect(unknown.detail).toContain('unknown preference files: nope.json')
    const emptyList = await manager().m.syncPrefs('demo@peer', { files: [] })
    expect(emptyList.ok).toBe(false)
    expect(emptyList.detail).toBe('no preference files selected')
    expect(peer.readCalls).toBe(0)
    expect(peer.writeCalls).toHaveLength(0)

    writeLocalDocs({ 'routing.json': undefined, 'plugin-switches.json': undefined })
    const partial = await withReadbackTimer(() => manager().m.syncPrefs('demo@peer'))
    expect(partial.ok).toBe(true)
    expect(partial.notes).toContain('control-side routing.json is missing — skipped')
    expect(partial.notes).toContain('control-side plugin-switches.json is missing — skipped')
    expect(Object.keys(peer.writeCalls[0].files).sort()).toEqual(['preferences.json', 'settings.json'])

    writeLocal({
      'settings.json': undefined, 'preferences.json': undefined, 'routing.json': undefined,
      'plugin-switches.json': undefined, 'plugin-switches.json.last-good': undefined,
    })
    peer.readCalls = 0
    peer.writeCalls = []
    const none = await manager().m.syncPrefs('demo@peer')
    expect(none).toMatchObject({ ok: true, detail: 'nothing to sync: no control-side openchamber preference files', wrote: [], notes: [] })
    expect(peer.readCalls).toBe(0)
    expect(peer.writeCalls).toHaveLength(0)
  })

  it('bad local JSON / bad local last-good refuses with zero ssh', async () => {
    writeLocalDocs({ 'settings.json': '{bad' })
    const bad = await manager().m.syncPrefs('demo@peer')
    expect(bad.ok).toBe(false)
    expect(bad.detail).toContain('control-side settings.json is not valid JSON')
    expect(peer.readCalls).toBe(0)
    expect(peer.writeCalls).toHaveLength(0)

    writeLocalDocs({ 'plugin-switches.json.last-good': '{bad' })
    const badLastGood = await manager().m.syncPrefs('demo@peer')
    expect(badLastGood.ok).toBe(false)
    expect(badLastGood.detail).toContain('plugin-switches.json.last-good is not valid JSON')
    expect(peer.readCalls).toBe(0)
  })

  it('remote corrupt JSON refuses with zero writes and names the file', async () => {
    peer.remoteFiles['settings.json'] = '{bad'
    const out = await manager().m.syncPrefs('demo@peer')
    expect(out.ok).toBe(false)
    expect(out.detail).toBe('remote settings.json is not valid JSON — refusing with zero writes')
    expect(out.wrote).toEqual([])
    expect(peer.readCalls).toBe(1)
    expect(peer.writeCalls).toHaveLength(0)

    setRemoteDefaults({ 'preferences.json': '[]' })
    const prefsBad = await manager().m.syncPrefs('demo@peer')
    expect(prefsBad.ok).toBe(false)
    expect(prefsBad.detail).toContain('remote preferences.json is not valid JSON')
    expect(peer.writeCalls).toHaveLength(0)
  })

  it('ssh read failure fails before any write', async () => {
    peer.readOverride = () => ({ code: 255, stdout: '', stderr: 'Connection refused\n' })
    const out = await manager().m.syncPrefs('demo@peer')
    expect(out.ok).toBe(false)
    expect(out.detail).toContain('failed to read the remote OpenChamber preference files')
    expect(out.detail).toContain('Connection refused')
    expect(out.wrote).toEqual([])
    expect(peer.writeCalls).toHaveLength(0)
  })

  it('read-back mismatch fails with backup + restore lines and still cleans the staging dir', async () => {
    peer.readbackFiles = {
      ...peer.remoteFiles,
      'settings.json': JSON.stringify({ stale: true }),
    }
    const out = await withReadbackTimer(() => manager().m.syncPrefs('demo@peer'))
    expect(out.ok).toBe(false)
    expect(out.wrote).toContain('settings.json')
    const tag = /B="\$HOME\/\.ocrc\/backups\/openchamber-prefs\/([^"]+)"/.exec(peer.writeCalls[0].script)![1]
    const backup = `/home/demo/.ocrc/backups/openchamber-prefs/${tag}`
    expect(out.backup).toBe(backup)
    expect(out.detail).toContain('read-back verification failed')
    expect(out.detail).toContain('settings.json differs after write')
    expect(out.detail).toContain(`backup: ${backup}`)
    expect(out.detail).toContain(`restore with: cp -p ${backup}/settings.json ~/.config/openchamber/settings.json`)
    expect(existsSync(peer.writeCalls[0].dir)).toBe(false)
  })

  it('read-back passes when the remote adds extra preference fields (noted, not failed)', async () => {
    // The default remote already holds an extra remoteOnly field; assert the
    // read-back accepts it and records the note (covered by the full flow too).
    const out = await withReadbackTimer(() => manager().m.syncPrefs('demo@peer', { files: ['preferences.json'] }))
    expect(out.ok).toBe(true)
    expect(out.notes.some((note) => note === 'preferences.json has 1 remote-only field(s) kept (not overwritten)')).toBe(true)
  })

  it('B2 non-zero fails with the echoed backup + restore commands and cleans staging', async () => {
    peer.writeOverride = ({ script, files }) => {
      const tag = /B="\$HOME\/\.ocrc\/backups\/openchamber-prefs\/([^"]+)"/.exec(script)?.[1] ?? ''
      const lines = Object.keys(files).slice(0, 1).map((name) => `wrote: ${name}`)
      lines.push(`backup: /home/demo/.ocrc/backups/openchamber-prefs/${tag}`)
      return { code: 1, stdout: lines.join('\n') + '\n', stderr: 'mv: cannot move\n' }
    }
    const out = await withReadbackTimer(() => manager().m.syncPrefs('demo@peer'))
    expect(out.ok).toBe(false)
    expect(out.wrote).toEqual(['settings.json'])
    const tag = /B="\$HOME\/\.ocrc\/backups\/openchamber-prefs\/([^"]+)"/.exec(peer.writeCalls[0].script)![1]
    const backup = `/home/demo/.ocrc/backups/openchamber-prefs/${tag}`
    expect(out.backup).toBe(backup)
    expect(out.detail).toContain('sync-prefs failed (exit 1): mv: cannot move')
    expect(out.detail).toContain(`backup: ${backup}`)
    expect(out.detail).toContain(`restore with: cp -p ${backup}/settings.json ~/.config/openchamber/settings.json`)
    expect(peer.readCalls).toBe(1)
    expect(existsSync(peer.writeCalls[0].dir)).toBe(false)
  })
})
