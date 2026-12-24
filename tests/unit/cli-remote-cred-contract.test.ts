import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'
import { createRemoteInstancesStore, remoteInstancesPath } from '../../src/core/remote-instances.js'
import { ocrcHome } from '../../src/utils/paths.js'

/**
 * 单一「就绪」出口的 CLI 契约（规格 §6）：
 *   · sync-auth 前缀按 credentialState：verified→OK（exit 0）、staged→STAGED
 *     （exit 0，不打 OK）、其余→FAIL（exit 1）；
 *   · bootstrap 完成行两形态（verified 带降级文案；未核验点名原因）；
 *   · up/status/plan 禁用无限定「就绪」（源面扫描锁定）；
 *   · observed.auth.sync 三值不被六态污染（A13）。
 */

const world = vi.hoisted(() => ({
  auth: {
    ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2',
    provider: { state: 'verified', checks: [], detail: 'Provider/默认模型定义已核验' },
  } as Record<string, unknown>,
  verify: undefined as Record<string, unknown> | undefined,
}))

vi.mock('../../src/core/remote-instance-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-bridge.js')>()
  return {
    ...actual,
    createRemoteInstanceManager: () => ({
      plan: async () => ({ reachable: true, target: 'demo@peer:22', actions: ['推载荷'] }),
      apply: async () => ({ ok: true, detail: '已推送' }),
      syncAuth: async () => world.auth,
      syncConfig: async () => ({ ok: true, detail: '配置已同步' }),
      up: async () => ({ ok: true, detail: 'HTTP 健康' }),
      verifyAuth: async () => world.verify ?? world.auth,
      pairLink: async () => ({ ok: true, detail: '配对链接已生成', link: 'openchamber://pair?t=x', url: 'http://127.0.0.1:46411' }),
      status: () => undefined,
      dispose: () => {},
    }),
  }
})

class ExitError extends Error {
  constructor(readonly code: string | number | null) { super(`exit ${code}`) }
}

let exitMock: { mockRestore(): void } | undefined
let logs: string[] = []
let origLog: typeof console.log
let home = ''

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

const ROOT = join(__dirname, '..', '..')

describe('sync-auth CLI 前缀按 credentialState（A4 / 单一出口）', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ocrc-clicred-'))
    const saved = process.env.OCRC_HOME
    process.env.OCRC_HOME = home
    const store = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo' })
    store.flush()
    // 世界状态逐用例复位（A4 staged 等用例会改写 world.auth——不隔离会污染
    // 后续 bootstrap 完成行用例）
    world.auth = {
      ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2',
      provider: { state: 'verified', checks: [], detail: 'Provider/默认模型定义已核验' },
    }
    world.verify = undefined
    return () => { process.env.OCRC_HOME = saved }
  })
  afterEach(() => {
    restore()
    rmSync(home, { recursive: true, force: true })
  })

  it('verified → OK 前缀，exit 0', async () => {
    world.auth = { ok: true, credentialState: 'verified', effective: ['a'], detail: '凭据已验证 1/1' }
    capture()
    try {
      expect(await run(['sync-auth', 'demo@peer'])).toBe(0)
      expect(logs.join('\n')).toContain('OK')
      expect(logs.join('\n')).not.toContain('STAGED')
    } finally { restore() }
  })

  it('A4 staged → STAGED 固定文案（不打 OK），exit 0', async () => {
    world.auth = { ok: true, credentialState: 'staged', effective: [], detail: '凭据已预置' }
    capture()
    try {
      expect(await run(['sync-auth', 'demo@peer'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('STAGED 预置待验证——启动后复核，当前不可当作已就绪')
      expect(out).not.toMatch(/^OK/m)
    } finally { restore() }
  })

  it('refused → FAIL，exit 1', async () => {
    world.auth = { ok: false, credentialState: 'refused', effective: [], detail: '引擎库已初始化' }
    capture()
    try {
      expect(await run(['sync-auth', 'demo@peer'])).toBe(1)
      expect(logs.join('\n')).toContain('FAIL')
    } finally { restore() }
  })

  it('A11 完成行两形态：verified（含降级文案）', async () => {
    world.auth = { ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: '凭据已验证 2/2' }
    world.verify = { ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: '凭据已验证 2/2', provider: { state: 'verified', checks: [], detail: 'Provider/默认模型定义已核验' } }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      // 规格 v2 §5：定义面核验通过 → 完成行按 provider.state 生成（无固定「未核验」文案）
      expect(out).toContain('完成：demo@peer（凭据已验证 2/2；Provider/默认模型定义已核验）')
    } finally { restore() }
  })

  it('A11 完成行两形态：unverified（点名原因，不可当作已就绪）', async () => {
    world.auth = { ok: true, credentialState: 'staged', effective: [], detail: '凭据已预置' }
    world.verify = { ok: true, credentialState: 'staged', effective: [], detail: '引擎仍未初始化', provider: { state: 'unknown', checks: [], detail: '引擎未运行' } }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      // 两个 warn 步骤会追加「；N 条告警见上方 WARN」——这里锁 clause 本体
      // （staged 不再有预置文案：bootstrap 直接给 detail 原文——staged 无生产者）
      expect(out).toContain('完成：demo@peer（凭据未核验——不可当作已就绪：引擎仍未初始化')
    } finally { restore() }
  })

  it('A11 完成行两形态：n/a（--no-sync-auth）', async () => {
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-sync-auth', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('完成：demo@peer（凭据未核验——不可当作已就绪：按 --no-sync-auth 跳过）')
    } finally { restore() }
  })

  it('P20/P8 定义面 n/a → ready=unverified + 「未比对」完成行（不粉饰）', async () => {
    world.verify = {
      ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2',
      provider: { state: 'n/a', checks: [], detail: '' },
    }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('完成：demo@peer（凭据未核验——不可当作已就绪：凭据已验证；Provider/默认模型未比对——控制端未配置')
      expect(out).toContain('WARN verify-auth')
    } finally { restore() }
  })

  it('P16 定义面 partial → 完成行点名失败项；ready=unverified', async () => {
    world.verify = {
      ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2',
      provider: {
        state: 'partial', checks: [
          { id: 'cfgdoc', ok: false, reason: '配置文档 model 冲突：doc a1b2c3d4 声明 x/1 ≠ 期望 synth-a/mx' },
        ], detail: '定义核验未全过',
      },
    }
    capture()
    try {
      expect(await run(['bootstrap', '--target', 'demo@peer', '--yes', '--no-open-pairlink'])).toBe(0)
      const out = logs.join('\n')
      expect(out).toContain('凭据未核验——不可当作已就绪：凭据已验证；Provider/默认模型：partial——cfgdoc')
      expect(out).toContain('WARN verify-auth')
    } finally { restore() }
  })
})

describe('A12/A13 源面锁定', () => {
  it('A12 up/status/plan 无无限定「就绪」——凡 就绪 必带限定词（注释行不计）', () => {
    for (const rel of ['src/core/remote-instance-bridge.ts', 'src/cli/remote.ts', 'src/core/remote-instance-bootstrap.ts']) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      const offenders = src.split('\n')
        .map((line, i) => ({ line, i }))
        // 只锁**用户可见字符串**：注释行（// 或块注释 *）里的措辞不是出口
        .filter(({ line }) => {
          const t = line.trim()
          return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
        })
        .filter(({ line }) => line.includes('就绪') && !line.includes('HTTP 健康') && !line.includes('不可当作已就绪') && !line.includes('未就绪'))
      expect(offenders.map(({ i, line }) => `${rel}:${i + 1} ${line.trim()}`)).toEqual([])
    }
  })

  it('降级文案已按定义面状态生成：固定「未核验」字样退场（P10）', () => {
    for (const rel of ['src/cli/remote.ts', 'src/core/remote-instance-bridge.ts', 'src/core/remote-instance-bootstrap.ts']) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      expect(src, rel).not.toContain('Provider/默认模型未核验')
    }
    const cli = readFileSync(join(ROOT, 'src/cli/remote.ts'), 'utf8')
    expect(cli).toContain('Provider/默认模型定义：')
    const boot = readFileSync(join(ROOT, 'src/core/remote-instance-bootstrap.ts'), 'utf8')
    expect(boot).toContain('Provider/默认模型定义已核验')
  })

  it('A13 observed.auth.sync 只写三值词汇（credentialState 不入 store）', () => {
    const bridge = readFileSync(join(ROOT, 'src/core/remote-instance-bridge.ts'), 'utf8')
    // 注释行先剥离（文档里讨论 staged/partial 不是写入），再窗口扫描
    const lines = bridge.split('\n').filter((line) => {
      const t = line.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    const writers = lines.map((line, i) => ({ line, i })).filter(({ line }) => line.includes('observed'))
    expect(writers.length).toBeGreaterThan(0)
    for (const { i } of writers) {
      const window = lines.slice(Math.max(0, i - 2), i + 3).join('\n')
      expect(window).not.toMatch(/credentialState/)
      expect(window).not.toMatch(/providerState/)
      expect(window).not.toMatch(/'staged'|'partial'/)
    }
  })
})
