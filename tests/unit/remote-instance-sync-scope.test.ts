import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The per-entry sync scope (the panel's "Sync scope" card): record
 * persistence, the push default (a sync without an explicit `only` follows the
 * record; an explicit `only` overrides), the pull direction gate, and the
 * scope's hard boundary — it operates ONLY over the existing whitelist entry
 * set and can never grow the sync surface (no settings.json keys, no
 * routing.json, no plugin-switches.json, no extensions.json, no
 * preferences.json — those stay out per the sync-surface boundary decision).
 */

const peer = vi.hoisted(() => ({
  staged: [] as Array<{ files: string[]; deletes: string[] }>,
}))

function walkFiles(root: string, emit: string, sub: string, out: Array<{ rel: string; abs: string }>): void {
  const abs = sub === '' ? root : join(root, sub)
  if (!existsSyncSafe(abs)) return
  const st = statSync(abs)
  if (st.isFile()) { out.push({ rel: emit, abs }); return }
  for (const name of readdirSync(abs)) {
    const child = sub === '' ? name : `${sub}/${name}`
    walkFiles(root, `${emit}/${name}`, child, out)
  }
}
function existsSyncSafe(p: string): boolean { try { return statSync(p).isDirectory() || statSync(p).isFile() } catch { return false } }

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const reply = (command: string) => {
    // Peer config read: two B64 layers + a whitelisted LIST (computed live from the fixture directory)
    if (command.includes('B64_JSON')) {
      const D = peerDir
      const lines: string[] = []
      for (const [tag, name] of [['JSON', 'opencode.json'], ['JSONC', 'opencode.jsonc']] as const) {
        const f = join(D, name)
        if (existsSyncSafe(f)) {
          lines.push(`B64_${tag}_BEGIN`)
          lines.push(readFileSync(f).toString('base64'))
          lines.push(`B64_${tag}_END`)
        }
      }
      lines.push('AUTH=present', 'LIST_BEGIN')
      const files: Array<{ rel: string; abs: string }> = []
      for (const e of ['opencode.json', 'opencode.jsonc', 'AGENTS.md', 'CLAUDE.md', 'command', 'skills']) {
        if (existsSyncSafe(join(D, e))) walkFiles(D, e, e, files)
      }
      for (const f of files.sort((a, b) => a.rel.localeCompare(b.rel))) {
        lines.push(`${createHash('sha256').update(readFileSync(f.abs)).digest('hex').slice(0, 16)} ${f.rel}`)
      }
      lines.push('LIST_END')
      return { code: 0, stdout: lines.join('\n'), stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => reply(command),
    // tar application surface: record the file list actually packaged
    pipeTarOverSsh: async (_target: unknown, dir: string, script: string) => {
      const files: string[] = []
      const walk = (base: string, rel: string) => {
        for (const name of readdirSync(base)) {
          const abs = join(base, name)
          const r2 = rel ? `${rel}/${name}` : name
          if (statSync(abs).isDirectory()) walk(abs, r2)
          else files.push(r2)
        }
      }
      walk(dir, '')
      const deleteSpec = /for rel in (.+?); do/.exec(script)?.[1] ?? ''
      const deletes = [...deleteSpec.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1])
      peer.staged.push({ files: files.sort(), deletes })
      const lines = files.map((f) => `new: ${f}`)
      lines.push('sync-config: applied')
      return { code: 0, stdout: lines.join('\n'), stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')
const { INSTANCE_SYNC_ENTRIES, sanitizeSyncScope, syncScopeDirection, pushScopeFileFilter, formatSyncScope } = await import('../../src/core/instance-config.js')

type ManagerLike = {
  syncConfig(id: string, opts?: Record<string, unknown>): Promise<{ ok: boolean; detail: string }>
  pullFiles(id: string, opts?: Record<string, unknown>): Promise<{ ok: boolean; detail: string }>
  dispose(): void
}

let ws: string
let ctlDir: string
let peerDir: string
let storePath: string
const cleanups: Array<() => void> = []

function seedControl(): void {
  mkdirSync(join(ctlDir, 'command'), { recursive: true })
  writeFileSync(join(ctlDir, 'opencode.json'), JSON.stringify({
    theme: 'dark',
    providers: { alpha: { options: { baseURL: 'https://api.example.com' } } },
  }))
  writeFileSync(join(ctlDir, 'AGENTS.md'), '# ctl\n')
  writeFileSync(join(ctlDir, 'CLAUDE.md'), '# claude ctl\n')
  writeFileSync(join(ctlDir, 'command', 'review.md'), 'review\n')
}

/** The peer holds an older snapshot: everything differs a little, so every
 *  whitelisted entry has a push action until the scope removes it. */
function seedPeerStale(): void {
  mkdirSync(join(peerDir, 'command'), { recursive: true })
  mkdirSync(join(peerDir, 'skills'), { recursive: true })
  writeFileSync(join(peerDir, 'opencode.json'), JSON.stringify({ theme: 'light' }))
  writeFileSync(join(peerDir, 'AGENTS.md'), '# old\n')
  writeFileSync(join(peerDir, 'CLAUDE.md'), '# claude old\n')
  writeFileSync(join(peerDir, 'command', 'review.md'), 'review old\n')
  writeFileSync(join(peerDir, 'skills', 'SKILL.md'), 'skill old\n')
}

async function manager(scope?: Record<string, string>): Promise<ManagerLike> {
  const store = createRemoteInstancesStore(storePath, { flushOnExit: false })
  process.env.HOME = ws
  mkdirSync(join(ws, '.agents', 'skills', 'demo'), { recursive: true })
  writeFileSync(join(ws, '.agents', 'skills', 'demo', 'SKILL.md'), 'skill new\n')
  const m = createRemoteInstanceManager({ store, localConfigDir: ctlDir, localAuthPath: join(ws, 'auth.json') })
  store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
  if (scope !== undefined) store.update('demo@peer', { syncScope: scope as never })
  cleanups.push(() => m.dispose())
  cleanups.push(() => store.flush())
  return m
}

describe('sync scope — record persistence (remote-instances.json)', () => {
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'ocrc-syncscope-'))
    ctlDir = join(ws, 'ctl', '.config', 'opencode')
    peerDir = join(ws, 'peer', '.config', 'opencode')
    mkdirSync(ctlDir, { recursive: true })
    mkdirSync(peerDir, { recursive: true })
    storePath = join(ws, 'remote-instances.json')
    peer.staged.length = 0
    seedControl()
  })
  afterEach(() => {
    delete process.env.HOME
    while (cleanups.length) cleanups.pop()!()
    rmSync(ws, { recursive: true, force: true })
  })

  it('absent scope reads back undefined — the default is exactly today\'s behavior (every entry participates)', () => {
    const store = createRemoteInstancesStore(storePath, { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo' })
    expect(store.get('demo@peer')?.syncScope).toBeUndefined()
  })

  it('a set scope survives the normalize → disk → reload round trip', () => {
    const store = createRemoteInstancesStore(storePath, { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo' })
    store.update('demo@peer', { syncScope: { skills: 'skip', 'AGENTS.md': 'pull', command: 'push' } })
    expect(store.get('demo@peer')?.syncScope).toEqual({ skills: 'skip', 'AGENTS.md': 'pull', command: 'push' })
    store.flush()
    expect(existsSync(storePath)).toBe(true)
    const onDisk = JSON.parse(readFileSync(storePath, 'utf-8')) as { instances: Array<{ syncScope?: unknown }> }
    expect(onDisk.instances[0]!.syncScope).toEqual({ skills: 'skip', 'AGENTS.md': 'pull', command: 'push' })
    // A fresh store (the supervisor-restart shape) reads the same field back.
    const reopened = createRemoteInstancesStore(storePath, { flushOnExit: false })
    expect(reopened.get('demo@peer')?.syncScope).toEqual({ skills: 'skip', 'AGENTS.md': 'pull', command: 'push' })
  })

  it('normalize drops unknown entry names and unknown direction values (closed set)', () => {
    const store = createRemoteInstancesStore(storePath, { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo' })
    store.update('demo@peer', { syncScope: { skills: 'skip', 'routing.json': 'pull', command: 'banana', 'settings.json': 'push' } as never })
    expect(store.get('demo@peer')?.syncScope).toEqual({ skills: 'skip' })
    // An empty result reads back as undefined: no scope and empty scope are the same state.
    store.update('demo@peer', { syncScope: {} })
    expect(store.get('demo@peer')?.syncScope).toBeUndefined()
  })
})

describe('sync scope — sanitize and direction helpers', () => {
  it('sanitizeSyncScope keeps exactly the whitelist surface and nothing else', () => {
    expect(sanitizeSyncScope({
      'opencode.json': 'push', 'opencode.jsonc': 'both' as never, AGENTS: 'skip',
      'CLAUDE.md': 'skip', command: 'pull', skills: 'skip',
    })).toEqual({ 'opencode.json': 'push', 'CLAUDE.md': 'skip', command: 'pull', skills: 'skip' })
    expect(sanitizeSyncScope(null)).toBeUndefined()
    expect(sanitizeSyncScope('skills')).toBeUndefined()
    expect(sanitizeSyncScope(['skills'])).toBeUndefined()
  })

  it('direction resolution: absent entry/field = both (the pre-scope behavior)', () => {
    expect(syncScopeDirection(undefined, 'skills')).toBe('both')
    expect(syncScopeDirection({ skills: 'skip' }, 'command')).toBe('both')
    expect(syncScopeDirection({ skills: 'skip' }, 'skills')).toBe('skip')
  })

  it('pushScopeFileFilter: whitelist paths obey the scope, non-whitelist paths are not governed; undefined when no scope', () => {
    expect(pushScopeFileFilter(undefined)).toBeUndefined()
    const f = pushScopeFileFilter({ skills: 'skip', 'AGENTS.md': 'pull' })!
    expect(f('skills/demo/SKILL.md')).toBe(false)
    expect(f('AGENTS.md')).toBe(false)
    expect(f('command/review.md')).toBe(true)
    // Outside the whitelist the scope has no opinion.
    expect(f('agent/old.md')).toBe(true)
  })

  it('formatSyncScope names the default and the customized state (CLI visibility)', () => {
    expect(formatSyncScope(undefined)).toContain('default')
    expect(formatSyncScope({ skills: 'skip', command: 'pull' })).toBe('2 customized: skills=skip, command=pull')
  })
})

describe('sync scope — syncConfig follows the record when no explicit selection is given', () => {
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'ocrc-syncscope-'))
    ctlDir = join(ws, 'ctl', '.config', 'opencode')
    peerDir = join(ws, 'peer', '.config', 'opencode')
    mkdirSync(ctlDir, { recursive: true })
    mkdirSync(peerDir, { recursive: true })
    storePath = join(ws, 'remote-instances.json')
    peer.staged.length = 0
    seedControl()
    seedPeerStale()
  })
  afterEach(() => {
    delete process.env.HOME
    while (cleanups.length) cleanups.pop()!()
    rmSync(ws, { recursive: true, force: true })
  })

  it('excluded entries produce no actions: skills=skip keeps the skills tree out of the package', async () => {
    const m = await manager({ skills: 'skip' })
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(peer.staged).toHaveLength(1)
    expect(peer.staged[0]!.files.some((f) => f.startsWith('skills/'))).toBe(false)
    expect(peer.staged[0]!.files).toContain('AGENTS.md')
    expect(r.detail).toContain('sync scope:')
    expect(r.detail).toContain('outside the default push scope')
  })

  it('direction honored: pull-only entries are not pushed (AGENTS.md=pull stays home)', async () => {
    const m = await manager({ 'AGENTS.md': 'pull' })
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(peer.staged[0]!.files).not.toContain('AGENTS.md')
    expect(peer.staged[0]!.files).toContain('CLAUDE.md')
  })

  it('push-only entries still push (command=push), and an explicit only overrides a skip', async () => {
    const m = await manager({ command: 'push', skills: 'skip' })
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(peer.staged[0]!.files).toContain('command/review.md')
    expect(peer.staged[0]!.files.some((f) => f.startsWith('skills/'))).toBe(false)
    // Explicit selection wins over the scope — the tree/--only is the per-run override.
    const r2 = await m.syncConfig('demo@peer', { only: ['skills'] })
    expect(r2.ok).toBe(true)
    expect(peer.staged[1]!.files.some((f) => f.startsWith('skills/'))).toBe(true)
    expect(r2.detail).not.toContain('sync scope:')
  })

  it('a scope-excluded config document is not merged or written (opencode.json=skip)', async () => {
    const m = await manager({ 'opencode.json': 'skip' })
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(peer.staged[0]!.files).not.toContain('opencode.json')
    expect(r.detail).toContain('config document not rewritten (outside the default push scope)')
    // The other entries still travel — the gate is per entry.
    expect(peer.staged[0]!.files).toContain('AGENTS.md')
  })

  it('when the scope excludes every difference, nothing is written and the detail says so truthfully', async () => {
    const m = await manager({
      'opencode.json': 'skip', 'AGENTS.md': 'skip', 'CLAUDE.md': 'skip', command: 'skip', skills: 'skip',
    })
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(peer.staged).toHaveLength(0)
    expect(r.detail).toContain('every difference is outside the default push scope')
  })

  it('configDiff exposes the scope surface: the whitelist entry list plus this record\'s scope', async () => {
    const m = await manager({ skills: 'skip' })
    const bridge = m as unknown as { configDiff(id: string): Promise<{ syncEntries: string[]; syncScope?: Record<string, string> }> }
    const d = await bridge.configDiff('demo@peer')
    expect(d.syncEntries).toEqual(INSTANCE_SYNC_ENTRIES.map((e) => e.entry))
    expect(d.syncScope).toEqual({ skills: 'skip' })
  })
})

describe('sync scope — pullFiles direction gate', () => {
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'ocrc-syncscope-'))
    ctlDir = join(ws, 'ctl', '.config', 'opencode')
    peerDir = join(ws, 'peer', '.config', 'opencode')
    mkdirSync(ctlDir, { recursive: true })
    mkdirSync(peerDir, { recursive: true })
    storePath = join(ws, 'remote-instances.json')
    peer.staged.length = 0
    seedControl()
    seedPeerStale()
  })
  afterEach(() => {
    delete process.env.HOME
    while (cleanups.length) cleanups.pop()!()
    rmSync(ws, { recursive: true, force: true })
  })

  it('push-only and excluded entries refuse a pull, naming the scope; absent scope never refuses', async () => {
    const m = await manager({ command: 'push', 'CLAUDE.md': 'skip' })
    const blocked = await m.pullFiles('demo@peer', { paths: ['command'] })
    expect(blocked.ok).toBe(false)
    expect(blocked.detail).toContain('sync scope')
    expect(blocked.detail).toContain('command')
    const blocked2 = await m.pullFiles('demo@peer', { paths: ['CLAUDE.md'] })
    expect(blocked2.ok).toBe(false)
    expect(blocked2.detail).toContain('CLAUDE.md')
  })

  it('without a scope the same request passes the scope gate (it fails later, on the pullable check — never on the scope)', async () => {
    delete process.env.HOME
    while (cleanups.length) cleanups.pop()!()
    const m = await manager()
    // keep.txt is not a whitelisted entry, so it is not pullable — the
    // rejection proves the request got past the scope gate without spawning
    // the pull transport.
    const r = await m.pullFiles('demo@peer', { paths: ['command', 'keep.txt'] })
    expect(r.ok).toBe(false)
    expect(r.detail).not.toContain('sync scope:')
    expect(r.detail).toContain('keep.txt')
  })
})

describe('sync scope — boundary tripwire (the scope never grows the sync surface)', () => {
  it('the scope-configurable entry set equals the existing whitelist exactly', () => {
    expect(INSTANCE_SYNC_ENTRIES.map((e) => e.entry)).toEqual([
      'opencode.json', 'opencode.jsonc', 'AGENTS.md', 'CLAUDE.md', 'command', 'skills',
    ])
  })

  it('boundary-forbidden names are dropped even when a hand-edited record names them', () => {
    const hostile = {
      'settings.json': 'push', 'routing.json': 'pull', 'plugin-switches.json': 'skip',
      'extensions.json': 'push', 'preferences.json': 'pull', 'auth.json': 'skip',
      'agentControlToolEnabled': 'push', skills: 'skip',
    }
    expect(sanitizeSyncScope(hostile)).toEqual({ skills: 'skip' })
  })
})
