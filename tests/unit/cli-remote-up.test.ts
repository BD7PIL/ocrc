import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../../src/cli/remote.js'

/**
 * `ocrc remote up` 的退出码契约（2026-12-24 自动备货线）：
 *   · 非交互、缺备件、无 --yes → manager 回 needsConsent，CLI **退出码 2**
 *     （用法错误档，同 bootstrap 的非交互门），错误信息明确说「将推送 X 到
 *     远端，加 --yes 执行」，并把动作清单摆出来——一个字节都不写；
 *   · --yes 放行（opts.yes === true 传给 manager）；
 *   · --no-provision 原样传（跳过自动备货只启动）。
 *
 * manager 是 vi.mock 的桩：这里只关心 CLI 层的参数传递与退出码映射，
 * manager 内部的备货决策归 remote-instance-up-provision.test.ts。
 */

const world = vi.hoisted(() => ({
  upOutcome: { ok: false, needsConsent: true, actions: ['推送 OpenChamber 2.11.0 到 ~/.ocrc/remote/openchamber/2.11.0'], detail: '启动前置条件不满足（缺 OpenChamber 2.11.0）——将推送 OpenChamber 2.11.0 到远端，加 --yes 执行（或 --dry-run 预演）' } as { ok?: boolean; detail?: string; needsConsent?: boolean; actions?: string[] },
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
  home = mkdtempSync(join(tmpdir(), 'ocrc-cli-up-'))
  world.upOutcome = { ok: false, needsConsent: true, actions: ['推送 OpenChamber 2.11.0 到 ~/.ocrc/remote/openchamber/2.11.0'], detail: '启动前置条件不满足（缺 OpenChamber 2.11.0）——将推送 OpenChamber 2.11.0 到远端，加 --yes 执行（或 --dry-run 预演）' }
  world.upCalls = []
  const saved = process.env.OCRC_HOME
  process.env.OCRC_HOME = home
  return () => { process.env.OCRC_HOME = saved }
})

afterEach(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

/** 登记一台推送档对端（真 store 落在临时 OCRC_HOME，不碰真实 ~/.ocrc）。
 *  store 的写盘有 100ms 去抖，CLI 里新开的 store 读的是文件——先 flush。 */
function register(): string {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({ host: 'peer', user: 'demo', egress: 'direct', appVersion: '2.11.0', instancePort: 26101, localPort: 46411 })
  store.flush()
  return rec.id
}

describe('cli remote up — 自动备货的退出码契约', () => {
  it('非交互缺备件无 --yes → 退出码 2，信息明确说「将推送 …加 --yes 执行」，清单摆出来', async () => {
    const id = register()
    capture()
    try {
      const code = await run(['up', id, '--no-proxy'])
      expect(code).toBe(2)
      const out = [...logs, ...errors].join('\n')
      expect(out).toContain('将推送 OpenChamber 2.11.0 到远端')
      expect(out).toContain('--yes')
      expect(out).toContain('推送 OpenChamber 2.11.0 到 ~/.ocrc/remote/openchamber/2.11.0')
      // 传给 manager 的 opts 里没有任何同意（决策在 manager，CLI 只透传意图）
      expect(world.upCalls).toHaveLength(1)
      expect(world.upCalls[0]!.opts?.yes).toBe(false)
      expect(world.upCalls[0]!.opts?.confirm).toBeUndefined()
    } finally { restore() }
  })

  it('--yes 放行：opts.yes === true，成功走正常收尾（打印打开地址，退出码 0）', async () => {
    const id = register()
    world.upOutcome = { ok: true, detail: '远端实例在线；实例在 :26101 就绪' }
    capture()
    try {
      const code = await run(['up', id, '--no-proxy', '--yes'])
      expect(code).toBe(0)
      expect(world.upCalls[0]!.opts?.yes).toBe(true)
      expect(logs.join('\n')).toContain('打开：http://127.0.0.1:46411')
    } finally { restore() }
  })

  it('--no-provision 原样透传给 manager（跳过自动备货只启动）', async () => {
    const id = register()
    world.upOutcome = { ok: true, detail: '远端实例在线；实例在 :26101 就绪' }
    capture()
    try {
      const code = await run(['up', id, '--no-proxy', '--yes', '--no-provision'])
      expect(code).toBe(0)
      expect(world.upCalls[0]!.opts?.noProvision).toBe(true)
    } finally { restore() }
  })

  it('非交互且给了 --yes：不给 confirm 门（TTY 交互确认只在真终端发生）', async () => {
    const id = register()
    world.upOutcome = { ok: true, detail: '在线' }
    capture()
    try {
      await run(['up', id, '--no-proxy', '--yes'])
      expect(world.upCalls[0]!.opts?.confirm).toBeUndefined()
    } finally { restore() }
  })
})
