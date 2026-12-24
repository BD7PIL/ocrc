import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * sync-config 的结果必须按面说清（2026-12-24 面板缺陷簇 · 症状 1）。
 *
 * 引擎/bootstrap 已把 opencode.json（provider 等键）推齐之后，一次普通同步的
 * 差异常常只剩 skills——这是正确的 diff，但 detail 只说「同步 N 个文件」，
 * 用户读到的是「provider/openchamber 都没同步」。护栏：detail 必须点名配置
 * 文档这一面的结论——「配置文档无差异（…已一致，未重写）」或「配置文档已
 * 合并写入 <basename>」。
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
    // 对端配置读取：B64 两层 + 白名单 LIST（从 fixture 目录现场算）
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
    // tar 应用面：记录实际打包的文件清单（对端已按脚本语义落地的旧文件算 backup）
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
    providers: { deepseek: { options: { baseURL: 'https://api.deepseek.com' } } },
  }))
  writeFileSync(join(ctlDir, 'AGENTS.md'), '# ctl\n')
  writeFileSync(join(ctlDir, 'command', 'review.md'), 'review\n')
  writeFileSync(join(ws, 'skills-root', 'demo', 'SKILL.md'), 'skill v1\n')
}

/** 对端已持有 bootstrap 推齐的全部内容（除一个 skills 漂移文件）。 */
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
  // 方案 A：skills 的本地源在 ~/.agents/skills 形态的独立根（这里指到 fixture）
  process.env.HOME = ws
  mkdirSync(join(ws, '.agents'), { recursive: true })
  const m = createRemoteInstanceManager({ store, localConfigDir: ctlDir, localAuthPath: join(ws, 'auth.json') })
  store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
  cleanups.push(() => m.dispose())
  return m
}
type InstanceManagerLike = { syncConfig(id: string, opts?: Record<string, unknown>): Promise<{ ok: boolean; detail: string }> }

describe('sync-config detail 按面说清配置文档结论', () => {
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'ocrc-syncdetail-'))
    ctlDir = join(ws, 'ctl', '.config', 'opencode')
    peerDir = join(ws, 'peer', '.config', 'opencode')
    mkdirSync(ctlDir, { recursive: true })
    mkdirSync(peerDir, { recursive: true })
    mkdirSync(join(ws, '.agents', 'skills'), { recursive: true })
    peer.staged.length = 0
    seedControl()
    // 方案 A 源映射：skills 本体放 ~/.agents/skills（walkEntry 从这里读）
    mkdirSync(join(ws, '.agents', 'skills', 'demo'), { recursive: true })
    writeFileSync(join(ws, '.agents', 'skills', 'demo', 'SKILL.md'), 'skill v1\n')
  })
  afterEach(() => {
    delete process.env.HOME
    while (cleanups.length) cleanups.pop()!()
    rmSync(ws, { recursive: true, force: true })
  })

  it('配置文档已一致、只有 skills 漂移 → detail 点名「配置文档无差异」', async () => {
    seedPeerBootstrapped()
    const m = await managerWithSkillsSource()
    writeFileSync(join(ws, '.agents', 'skills', 'demo', 'new.md'), 'drift\n')
    const r = await m.syncConfig('demo@peer', { only: ['skills'] })
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('配置文档无差异')
    expect(r.detail).toContain('同步 2 个文件')
    // 实际落盘面：staged 只有 skills 漂移面（配置文档无差异 → 不在包里）
    expect(peer.staged).toHaveLength(1)
    expect(peer.staged[0]!.files).toEqual(['skills/demo/SKILL.md', 'skills/demo/new.md'])
  })

  it('配置文档有差异 → detail 点名「配置文档已合并写入 opencode.json」', async () => {
    seedPeerBootstrapped()
    const m = await managerWithSkillsSource()
    const cfg = JSON.parse(readFileSync(join(ctlDir, 'opencode.json'), 'utf8')) as { providers: Record<string, unknown> }
    cfg.providers.siliconflow = { options: { baseURL: 'https://api.siliconflow.cn/v1' } }
    writeFileSync(join(ctlDir, 'opencode.json'), JSON.stringify(cfg))
    const r = await m.syncConfig('demo@peer')
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('配置文档已合并写入 opencode.json')
    expect(r.detail).toContain('同步 2 个文件')
    // 合并文档真的在包里（opencode.json + 对端缺的那个 skills 文件）
    expect(peer.staged[0]!.files).toEqual(['opencode.json', 'skills/demo/SKILL.md'])
  })
})
