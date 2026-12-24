import { afterEach, describe, expect, it, vi } from 'vitest'
import { openUrlExternally } from '../../src/utils/open-url.js'

/**
 * openUrlExternally — 把链接递给 OS 协议处理器的唯一实现（pairlink --open、
 * bootstrap 默认自动调起、connect --open、open 四处共用）。
 *
 * 契约：
 *   · win32 必须是 `cmd /c start "" <url>`——空标题占位让 URL 保持裸 argv token，
 *     `openchamber://` 深链才能到达注册表处理器（OpenChamber 桌面弹配对确认）；
 *   · darwin = open、其余 = xdg-open，detached + unref（CLI 退出后处理器接着活）；
 *   · 失败不是错误路径：spawn 同步 throw 返回 false，异步 'error'（无头机没有
 *     xdg-open）仍返回 true——两条路都只落一行 stderr，绝不 exit 非零。
 *
 * node:child_process 整个 mock 掉：测试永不真正调起系统打开器。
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

describe('openUrlExternally — 平台分发', () => {
  it('win32：cmd /c start "" <url>——空标题占位保住裸 URL（openchamber:// 深链可调起）', () => {
    capture()
    const ok = withPlatform('win32', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    expect(world.spawns).toEqual([
      { cmd: 'cmd', args: ['/c', 'start', '', LINK], opts: { stdio: 'ignore', detached: true } },
    ])
    expect(errors).toEqual([])
  })

  it('darwin：open <url>', () => {
    capture()
    const ok = withPlatform('darwin', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    expect(world.spawns[0]).toMatchObject({ cmd: 'open', args: [LINK] })
  })

  it('linux：xdg-open <url>', () => {
    capture()
    const ok = withPlatform('linux', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    expect(world.spawns[0]).toMatchObject({ cmd: 'xdg-open', args: [LINK] })
  })
})

describe('openUrlExternally — 失败只一行提示，不是错误路径', () => {
  it('spawn 同步 throw：返回 false + 一行 stderr（不向上抛）', () => {
    capture()
    world.throwOnSpawn = new Error('EACCES')
    const ok = withPlatform('win32', () => openUrlExternally(LINK))
    expect(ok).toBe(false)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('未能自动打开')
    expect(errors[0]).toContain('EACCES')
  })

  it("异步 'error'（无头机没有 xdg-open）：spawn 已出仍返回 true，stderr 一行落地，不 exit", async () => {
    capture()
    world.errorAfterSpawn = new Error('spawn xdg-open ENOENT')
    const ok = withPlatform('linux', () => openUrlExternally(LINK))
    expect(ok).toBe(true)
    await new Promise<void>((resolve) => { queueMicrotask(() => resolve()) })
    expect(errors).toEqual([expect.stringContaining('spawn xdg-open ENOENT')])
    expect(errors[0]).toContain('未能自动打开')
  })
})
