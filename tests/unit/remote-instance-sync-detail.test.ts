import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The sync-config result must state the config-document verdict explicitly.
 *
 * After the engine/bootstrap push has aligned opencode.json (providers and
 * other keys), the diff of a routine sync is often only skills — a correct
 * diff, but a detail that only says "synced N file(s)" reads to the user as
 * "the providers/opencode config were not synced". Guardrail: the detail must
 * name the config-document outcome — either "config document unchanged
 * (... already identical, not rewritten)" or "config document merged and
 * written to <basename>".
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
    // tar application surface: record the file list actually packaged (files the peer already landed under the script's semantics count as backup)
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

let ws: string
let ctlDir: string
let peerDir: string
const cleanups: Array<() => void> = []

function seedControl(): void {
  mkdirSync(join(ctlDir, 'command'), { recursive: true })
  mkdirSync(join(ws, 'skills-root', 'demo'), { recursive: true })
  writeFileSync(join(ctlDir, 'opencode.json'), JSON.stringify({
    theme: 'dark',
    providers: { alpha: { options: { baseURL: 'https://api.example.com' } } },
  }))
  writeFileSync(join(ctlDir, 'AGENTS.md'), '# ctl\n')
  writeFileSync(join(ctlDir, 'command', 'review.md'), 'review\n')
  writeFileSync(join(ws, 'skills-root', 'demo', 'SKILL.md'), 'skill v1\n')
}

/** The peer already holds everything the bootstrap push aligned (except one drifted skills file). */
function seedPeerBootstrapped(): void {
  mkdirSync(join(peerDir, 'command'), { recursive: true })
  mkdirSync(join(peerDir, 'skills'), { recursive: true })
  writeFileSync(join(peerDir, 'opencode.json'), readFileSync(join(ctlDir, 'opencode.json')))
  writeFileSync(join(peerDir, 'AGENTS.md'), readFileSync(join(ctlDir, 'AGENTS.md')))
  writeFileSync(join(peerDir, 'command', 'review.md'), readFileSync(join(ctlDir, 'command', 'review.md')))
  writeFileSync(join(peerDir, 'skills', 'SKILL.md'), 'skill v1\n')
}

async function managerWithSkillsSource(): Promise<InstanceManagerLike> {
  const store = createRemoteInstancesStore(join(ws, 'remote-instances.json'), { flushOnExit: false })
  // The skills local source is a separate root in the ~/.agents/skills shape (pointed at the fixture here)
  process.env.HOME = ws
  mkdirSync(join(ws, '.agents'), { recursive: true })
  const m = createRemoteInstanceManager({ store, localConfigDir: ctlDir, localAuthPath: join(ws, 'auth.json') })
  store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
  cleanups.push(() => m.dispose())
  return m
}
type InstanceManagerLike = { syncConfig(id: string, opts?: Record<string, unknown>): Promise<{ ok: boolean; detail: string }> }

describe('sync-config detail states the config-document verdict', () => {
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'ocrc-syncdetail-'))
    ctlDir = join(ws, 'ctl', '.config', 'opencode')
    peerDir = join(ws, 'peer', '.config', 'opencode')
    mkdirSync(ctlDir, { recursive: true })
    mkdirSync(peerDir, { recursive: true })
    mkdirSync(join(ws, '.agents', 'skills'), { recursive: true })
    peer.staged.length = 0
    seedControl()
    // Skills source mapping: the skills tree itself lives in ~/.agents/skills (walkEntry reads from here)
    mkdirSync(join(ws, '.agents', 'skills', 'demo'), { recursive: true })
    writeFileSync(join(ws, '.agents', 'skills', 'demo', 'SKILL.md'), 'skill v1\n')
  })
  afterEach(() => {
    delete process.env.HOME
    while (cleanups.length) cleanups.pop()!()
    rmSync(ws, { recursive: true, force: true })
  })

  it('config document already identical, only skills drifted → the detail names "config document unchanged"', async () => {
    seedPeerBootstrapped()
    const m = await managerWithSkillsSource()
    writeFileSync(join(ws, '.agents', 'skills', 'demo', 'new.md'), 'drift\n')
    const r = await m.syncConfig('demo@peer', { only: ['skills'] })
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('config document unchanged')
    expect(r.detail).toContain('synced 2 file(s)')
    // On-disk surface: the staged package carries only the skills drift (config document unchanged → not in the package)
    expect(peer.staged).toHaveLength(1)
    expect(peer.staged[0]!.files).toEqual(['skills/demo/SKILL.md', 'skills/demo/new.md'])
  })

  it('config document differs → the detail names "config document merged and written to opencode.json"', async () => {
    seedPeerBootstrapped()
    const m = await managerWithSkillsSource()
    const cfg = JSON.parse(readFileSync(join(ctlDir, 'opencode.json'), 'utf8')) as { providers: Record<string, unknown> }
    cfg.providers.beta = { options: { baseURL: 'https://api.example.net/v1' } }
    writeFileSync(join(ctlDir, 'opencode.json'), JSON.stringify(cfg))
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('config document merged and written to opencode.json')
    expect(r.detail).toContain('synced 2 file(s)')
    // The merged document really is in the package (opencode.json + the skills file the peer lacks)
    expect(peer.staged[0]!.files).toEqual(['opencode.json', 'skills/demo/SKILL.md'])
  })
})
