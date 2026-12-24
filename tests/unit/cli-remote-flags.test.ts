import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_APP_VERSION, instanceIdFor } from '../../src/core/remote-instance.js'
import { flagAll, main, parseFlags } from '../../src/cli/remote.js'

/**
 * remote CLI 参数解析契约（2026-12-24 真机 bug 回归）：
 *
 *   `node dist/cli/index.js remote up --yes demo@192.168.26.101` 曾报
 *   「需要实例 id 或 --target user@host[:port]」——旧 parseFlags 对任何 `--flag`
 *   后面紧跟的非 `--` token 一律当「该 flag 的值」消费掉，`--yes` 把位置参数
 *   实例 id 吃了，rest 为空；布尔旗标只有写在位置参数之后才碰巧能活。
 *
 *   修复后：已知布尔旗标（BOOL_FLAGS，对齐各子命令的 flags.has(...)）恒为
 *   true、不吞下一个 token；有值旗标额外收 `--flag=value` 内联写法（两种写法
 *   等价）；布尔集合外的旗标「--flag value」行为完全不变。
 *
 * 两层测试：
 *   · parseFlags/flagAll 纯函数单测（解析器本体，逐条契约）；
 *   · main() 契约测试（cli-remote-up.test.ts 的 mock 模式）：manager 是
 *     vi.mock 的桩，断言 `up --yes <id>` 到达 manager 的 id 与 opts.yes——
 *     全部零联网（add/list 是纯本地登记与读档）。
 */

const world = vi.hoisted(() => ({
  upOutcome: { ok: true, detail: '在线' } as { ok?: boolean; detail?: string; needsConsent?: boolean; actions?: string[] },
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
  home = mkdtempSync(join(tmpdir(), 'ocrc-cli-flags-'))
  world.upOutcome = { ok: true, detail: '在线' }
  world.upCalls = []
  const saved = process.env.OCRC_HOME
  process.env.OCRC_HOME = home
  return () => { process.env.OCRC_HOME = saved }
})

afterEach(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

/** 登记一台对端（真 store 落在临时 OCRC_HOME，不碰真实 ~/.ocrc）。
 *  store 的写盘有 100ms 去抖，CLI 里新开的 store 读的是文件——先 flush。 */
function register(): string {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({ host: '192.168.26.101', user: 'demo', egress: 'direct', appVersion: '2.11.0', instancePort: 26101, localPort: 46411 })
  store.flush()
  return rec.id
}

describe('parseFlags — 布尔旗标不吞值 / 内联赋值', () => {
  it('up --yes <id>：布尔旗标不吞位置参数（真机 bug 的最小复现）', () => {
    const { _, flags } = parseFlags(['up', '--yes', 'demo@192.168.26.101'])
    expect(_).toEqual(['up', 'demo@192.168.26.101'])
    expect(flags.get('yes')).toBe(true)
  })

  it('--yes <id>：布尔旗标写在位置参数之前，id 不再被吃', () => {
    const { _, flags } = parseFlags(['--yes', 'inst-1'])
    expect(_).toEqual(['inst-1'])
    expect(flags.get('yes')).toBe(true)
  })

  it('--app-version=2.11.2 与 --app-version 2.11.2 等价', () => {
    const inline = parseFlags(['--app-version=2.11.2'])
    const spaced = parseFlags(['--app-version', '2.11.2'])
    expect(inline.flags.get('app-version')).toBe('2.11.2')
    expect(spaced.flags.get('app-version')).toBe('2.11.2')
    expect(inline._).toEqual([])
    expect(spaced._).toEqual([])
  })

  it('布尔集合外的旗标行为不变：--host H / --user U 仍取值，值不进位置参数', () => {
    const { _, flags } = parseFlags(['bootstrap', '--host', 'H', '--user', 'u'])
    expect(_).toEqual(['bootstrap'])
    expect(flags.get('host')).toBe('H')
    expect(flags.get('user')).toBe('u')
  })

  it('布尔旗标写在末尾（后面没有 token）仍为 true——旧行为不变', () => {
    const { _, flags } = parseFlags(['up', 'inst-1', '--yes'])
    expect(_).toEqual(['up', 'inst-1'])
    expect(flags.get('yes')).toBe(true)
  })

  it('有值旗标后跟另一个旗标：不吞 --token（旧行为不变），后者独立解析', () => {
    const { flags } = parseFlags(['--host', '--yes'])
    expect(flags.get('host')).toBe(true)
    expect(flags.get('yes')).toBe(true)
  })

  it('内联值对布尔旗标不生效：--yes=false 仍恒为 true（布尔旗标没有反义写法）', () => {
    const { _, flags } = parseFlags(['--yes=false', 'inst-1'])
    expect(_).toEqual(['inst-1'])
    expect(flags.get('yes')).toBe(true)
  })

  it('flagAll 两种写法都收；--component 后跟 --token 不吞（旧行为不变）', () => {
    expect(flagAll(['--component', 'a', '--component=b', 'x', '--component', 'b'], 'component')).toEqual(['a', 'b', 'b'])
    expect(flagAll(['--component', '--dry-run'], 'component')).toEqual([])
  })
})

describe('cli remote up — 解析器回归（--yes 不再吃 id）', () => {
  it('up --yes <id>：位置参数解析出实例 id，manager 收到正确的 id 且 opts.yes === true', async () => {
    const id = register()
    capture()
    try {
      const code = await run(['up', '--yes', id, '--no-proxy'])
      expect(code).toBe(0)
      expect(world.upCalls).toHaveLength(1)
      expect(world.upCalls[0]!.id).toBe(id)
      expect(world.upCalls[0]!.opts?.yes).toBe(true)
    } finally { restore() }
  })

  it('up --yes --target demo@192.168.26.101：--target 仍取到值，yes 仍为布尔 true', async () => {
    capture()
    try {
      const code = await run(['up', '--yes', '--target', 'demo@192.168.26.101', '--no-proxy'])
      expect(code).toBe(0)
      expect(world.upCalls).toHaveLength(1)
      expect(world.upCalls[0]!.id).toBe(instanceIdFor({ host: '192.168.26.101', user: 'demo' }))
      expect(world.upCalls[0]!.opts?.yes).toBe(true)
    } finally { restore() }
  })
})

describe('cli remote add/list — --app-version 两种写法等价（纯本地登记，零联网）', () => {
  it('--app-version=2.11.2 与 --app-version 2.11.2 落进档案的值一致，且确实施进（≠其他值）', async () => {
    expect(DEFAULT_APP_VERSION).not.toBe('2.11.2') // 守卫：对比项与默认值不同，断言才有意义
    capture()
    let inlineJson: string
    let spacedJson: string
    let otherJson: string
    try {
      // add 的写盘有 100ms 去抖，list 里的新 store 读的是文件（同 cli-remote-up.test.ts 的注释）——等它落盘再读。
      const settle = () => new Promise((r) => setTimeout(r, 150))
      await run(['add', '--host', 'peer', '--app-version=2.11.2'])
      await settle()
      logs = []; errors = []
      await run(['list', '--json'])
      inlineJson = [...logs, ...errors].join('\n')
      logs = []; errors = []
      await run(['add', '--host', 'peer', '--app-version', '2.11.2'])
      await settle()
      logs = []; errors = []
      await run(['list', '--json'])
      spacedJson = [...logs, ...errors].join('\n')
      logs = []; errors = []
      await run(['add', '--host', 'peer', '--app-version', '2.11.3'])
      await settle()
      logs = []; errors = []
      await run(['list', '--json'])
      otherJson = [...logs, ...errors].join('\n')
    } finally { restore() }
    expect(inlineJson).toBe(spacedJson)
    expect(inlineJson).not.toBe(otherJson)
    expect(inlineJson).toContain('2.11.2')
  })
})
