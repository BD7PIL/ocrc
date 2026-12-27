import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'
import { createRemoteInstancesStore, remoteInstancesPath } from '../../src/core/remote-instances.js'
import { ocrcHome } from '../../src/utils/paths.js'

/**
 * CLI default alignment (同源): `sync-config` WITHOUT `--only` follows the
 * record's per-entry sync scope (the panel's "Sync scope" card, persisted in
 * ~/.ocrc/remote-instances.json), and an explicit `--only` still overrides it.
 * The real bridge runs here — only the ssh transport is intercepted — so the
 * command layer, the store and the scope default are exercised end to end.
 */

const peer = vi.hoisted(() => ({
  staged: [] as Array<{ files: string[] }>,
  dir: '',
}))

function existsSyncSafe(p: string): boolean { try { return statSync(p).isDirectory() || statSync(p).isFile() } catch { return false } }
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

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const reply = (command: string) => {
    if (command.includes('B64_JSON')) {
      const D = peer.dir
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
    pipeTarOverSsh: async (_target: unknown, dir: string, _script: string) => {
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
      peer.staged.push({ files: files.sort() })
      return { code: 0, stdout: `${files.map((f) => `new: ${f}`).join('\n')}\nsync-config: applied`, stderr: '' }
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

describe('sync-config CLI default follows the record sync scope', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ocrc-cliscope-'))
    const savedOcrc = process.env.OCRC_HOME
    const savedHome = process.env.HOME
    process.env.OCRC_HOME = home
    process.env.HOME = home
    ctlDir = join(home, '.config', 'opencode')
    peer.dir = join(home, 'peer', '.config', 'opencode')
    mkdirSync(ctlDir, { recursive: true })
    mkdirSync(peer.dir, { recursive: true })
    mkdirSync(join(home, '.agents', 'skills', 'demo'), { recursive: true })
    writeFileSync(join(home, '.agents', 'skills', 'demo', 'SKILL.md'), 'skill new\n')
    // Control side: config doc + AGENTS.md + a command file; peer holds stale
    // copies of everything, so every entry has a push action by default.
    writeFileSync(join(ctlDir, 'opencode.json'), JSON.stringify({ theme: 'dark' }))
    writeFileSync(join(ctlDir, 'AGENTS.md'), '# ctl\n')
    mkdirSync(join(ctlDir, 'command'), { recursive: true })
    writeFileSync(join(ctlDir, 'command', 'review.md'), 'review\n')
    writeFileSync(join(peer.dir, 'opencode.json'), JSON.stringify({ theme: 'light' }))
    writeFileSync(join(peer.dir, 'AGENTS.md'), '# old\n')
    mkdirSync(join(peer.dir, 'command'), { recursive: true })
    mkdirSync(join(peer.dir, 'skills'), { recursive: true })
    writeFileSync(join(peer.dir, 'command', 'review.md'), 'review old\n')
    writeFileSync(join(peer.dir, 'skills', 'SKILL.md'), 'skill old\n')
    // The record, with a scope: skills excluded, AGENTS.md pull-only.
    const store = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo' })
    store.update('demo@peer', { syncScope: { skills: 'skip', 'AGENTS.md': 'pull' } })
    store.flush()
    peer.staged.length = 0
    return () => {
      process.env.OCRC_HOME = savedOcrc
      process.env.HOME = savedHome
    }
  })
  afterEach(() => {
    restore()
    rmSync(home, { recursive: true, force: true })
  })

  it('without --only the staged push follows the record scope (skills and AGENTS.md stay out)', async () => {
    capture()
    try {
      expect(await run(['sync-config', 'demo@peer'])).toBe(0)
      expect(logs.join('\n')).toContain('OK')
      expect(peer.staged).toHaveLength(1)
      const files = peer.staged[0]!.files
      expect(files.some((f) => f.startsWith('skills/'))).toBe(false)
      expect(files).not.toContain('AGENTS.md')
      expect(files).toContain('command/review.md')
    } finally { restore() }
  })

  it('an explicit --only overrides the record scope (skills travels despite skip)', async () => {
    capture()
    try {
      expect(await run(['sync-config', 'demo@peer', '--only', 'skills'])).toBe(0)
      expect(peer.staged).toHaveLength(1)
      expect(peer.staged[0]!.files.some((f) => f.startsWith('skills/'))).toBe(true)
    } finally { restore() }
  })

  it('config-diff prints the standing default (the scope is visible where a sync is planned)', async () => {
    capture()
    try {
      expect(await run(['config-diff', 'demo@peer'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('sync scope: 2 customized: skills=skip, AGENTS.md=pull')
    } finally { restore() }
  })
})
