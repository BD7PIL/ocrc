import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'

/**
 * bootstrap 配对链接自动弹出（2.0.0-alpha.26）——CLI 契约，非交互零联网：
 *
 *   · 默认（无旗标）：pairlink 步骤一生成链接就交给 OS 协议处理器——
 *     openUrlExternally 恰好一次、参数就是那条一次性链接；
 *   · `--no-open-pairlink`：完全不调起（无头环境），并打印跳过提示；
 *   · `--open` 与默认自动调起互斥：一次性链接不拉起两遍——自动调起已开过深链时，
 *     显式 --open 只补开本地 http URL；
 *   · pairlink 子命令的 --open 走同一把（utils/open-url.ts）。
 *
 * manager 与 open-url 双桩：manager 回七个全 OK 的步骤，openUrlExternally 记录
 * 调用而不真正 spawn（测试机上 cmd /c start 会真的弹桌面确认页）。
 */

const world = vi.hoisted(() => ({
  opens: [] as string[],
}))

vi.mock('../../src/utils/open-url.js', () => ({
  openUrlExternally: (url: string) => {
    world.opens.push(url)
    return true
  },
}))

vi.mock('../../src/core/remote-instance-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-bridge.js')>()
  return {
    ...actual,
    createRemoteInstanceManager: () => ({
      plan: async () => ({ reachable: true, target: 'demo@192.168.26.101:22', actions: ['推载荷', '装应用'] }),
      apply: async () => ({ ok: true, detail: '已推送' }),
      syncAuth: async () => ({ ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: '凭据已验证 2/2', pushedFp: { a: 'aa', b: 'bb' }, provider: { state: 'verified', checks: [], detail: 'Provider/默认模型定义已核验' } }),
      verifyAuth: async () => ({ ok: true, credentialState: 'verified', effective: ['a', 'b'], detail: '凭据已验证 2/2', provider: { state: 'verified', checks: [], detail: 'Provider/默认模型定义已核验' } }),
      syncConfig: async () => ({ ok: true, detail: '配置已同步' }),
      up: async () => ({ ok: true, detail: '在线' }),
      pairLink: async () => ({
        ok: true,
        detail: '配对链接已生成',
        link: 'openchamber://connect?token=one-time',
        expiresAt: '2026-12-25T00:00:00Z',
        url: 'http://127.0.0.1:46411',
      }),
      status: () => undefined,
      dispose: () => {},
    }),
  }
})

const LINK = 'openchamber://connect?token=one-time'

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
  home = mkdtempSync(join(tmpdir(), 'ocrc-bootstrap-open-'))
  world.opens = []
  const saved = process.env.OCRC_HOME
  process.env.OCRC_HOME = home
  return () => { process.env.OCRC_HOME = saved }
})

afterEach(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

describe('bootstrap 配对链接自动弹出 — 默认开，--no-open-pairlink 关', () => {
  it('默认：链接生成即调起一次（深链原样），且打印链接本体', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.168.26.101', '--yes'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([LINK])
      const out = logs.join('\n')
      expect(out).toContain(LINK)
      expect(out).not.toContain('--no-open-pairlink')
    } finally { restore() }
  })

  it('--no-open-pairlink：一次都不调起，打印跳过提示（无头环境契约）', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.168.26.101', '--yes', '--no-open-pairlink'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([])
      expect(logs.join('\n')).toContain('--no-open-pairlink')
    } finally { restore() }
  })

  it('--open 与自动调起互斥：深链只走默认调起一次，显式 --open 补开本地 http URL', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.168.26.101', '--yes', '--open'])
      expect(code).toBe(0)
      // 本地端口由登记记录推导（不是 pairlink 桩里的占位端口）——锚定终端上
      // 「打开：」那一行的 URL，断言与实际调起一致。
      const printed = logs.join('\n').match(/打开：(http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      expect(printed).toBeTruthy()
      expect(world.opens).toEqual([LINK, printed])
    } finally { restore() }
  })

  it('--no-open-pairlink 之下显式 --open 仍开深链（显式意图不被 opt-out 连坐）', async () => {
    capture()
    try {
      const code = await run(['bootstrap', '--target', 'demo@192.168.26.101', '--yes', '--no-open-pairlink', '--open'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([LINK])
    } finally { restore() }
  })
})

describe('pairlink 子命令 — 与 bootstrap 共用同一把 openUrlExternally', () => {
  it('pairlink --open（--target 临时指认）：调起一次深链；不带 --open 则不调起', async () => {
    capture()
    try {
      const code = await run(['pairlink', '--open', '--target', 'demo@192.168.26.101'])
      expect(code).toBe(0)
      expect(world.opens).toEqual([LINK])
      world.opens = []
      const code2 = await run(['pairlink', '--target', 'demo@192.168.26.101'])
      expect(code2).toBe(0)
      expect(world.opens).toEqual([])
    } finally { restore() }
  })
})
