import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * up 的自动备货决策（2026-12-24）。
 *
 * 背景（2.11.2 现场实锤）：全新设备 `add` 之后 `up` 必须直接可用——运行时与
 * 引擎都在、目标 OpenChamber 槽位没装时，旧路径照样强起，instance.log 里是
 * `Error: Cannot find module '…/2.11.2/…/cli.js'`，用户看到的是 /health 永远
 * 不就绪。现在 up 在实例没跑时先核对备件，缺了就走与 apply 完全相同的
 * provision 路径（复用 provisionOffline，不另起炉灶），同意门沿用 bootstrap
 * 的三态：--yes 直接干 / confirm 门 / 都没有 = needsConsent（CLI 退出码 2）。
 *
 * 仿真基建（与 remote-instance-rollback.test.ts 同级，不引新依赖、不碰真 ssh）：
 *   · ssh 世界 = vi.mock(remote-instance-push) 的 sshRun —— 按命令形状回罐头；
 *   · 推送 = provisionOffline 回成功罐头（并真的把槽位/app 探测写进对端世界，
 *     所以「先 provision 再启动」是可观察的状态迁移，不是日志口号）；
 *   · 隧道 = 本机 127.0.0.1 上的对端仿真 HTTP（up 收尾的转发探活站在 localPort 上）。
 */

const world = vi.hoisted(() => ({
  /** 版本 → app 探测（`cli.js --version`）的答案；缺省 MISSING。 */
  appVersions: new Map<string, string>(),
  /** `~/.ocrc/remote/openchamber/` 的槽位表（provision 会把目标版本写进来）。 */
  slots: [] as string[],
  health: '000',
  nextServeHealth: '200',
  runtimeMissing: false,
  /** 终端探测（pty.node）的答案。 */
  terminalProbe: 'terminal-ok\n',
  /** 启动失败后 instance.log 的罐头（tailRemoteLog 的原料）。 */
  tailLog: '',
  /** provisionOffline 被调用的次数与收到的 appVersion（“先备货”的证据）。 */
  provisionCalls: [] as string[],
  serveStarts: 0,
  stops: 0,
  peerPort: 'open' as 'open' | 'closed',
  instanceProxy: 'none' as string,
  commands: [] as string[],
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => {
      world.commands.push(command)
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })
      // 匹配顺序有讲究：健康检查/端口探测/应用探测的命令里都带着 runtime 的
      // node 路径，必须排在 `runtime/node-`（运行时探测）之前。
      if (command.includes('UNAME=$(uname')) {
        return ok('UNAME=Linux x86_64\nLDD=ldd (GNU libc) 2.17\nHOME=/home/demo\nIPS=\n')
      }
      if (command.includes('for c in')) {
        return ok('$HOME/.ocrc/remote/engine/opencode\topencode v2.6.4\n')
      }
      if (command.includes("path:'/health'")) return ok(`${world.health}\n`)
      if (command.includes("require('net')")) return ok(`${world.peerPort}\n`)
      if (command.includes('pty.node')) return ok(world.terminalProbe)
      if (command.includes('bin/cli.js --version')) {
        const v = /openchamber\/(\d+\.\d+\.\d+)\//.exec(command)?.[1]
        const answer = v && world.appVersions.has(v) ? world.appVersions.get(v) : 'MISSING'
        return ok(`${answer}\n`)
      }
      if (command.includes('for d in /proc/[0-9]*')) return ok(`PROXY=${world.instanceProxy}\n`)
      if (command.includes('serve --hostname')) {
        world.serveStarts += 1
        world.health = world.nextServeHealth
        return ok('started\n')
      }
      if (command.includes('stop --port')) {
        world.stops += 1
        world.health = '000'
        return ok('stopped\n')
      }
      if (command.includes('runtime/node-')) return ok(`${world.runtimeMissing ? 'MISSING' : 'v24.22.0'}\n`)
      if (command.startsWith('tail -n ')) return ok(world.tailLog)
      throw new Error(`unexpected ssh: ${command.slice(0, 120)}`)
    },
    sshRunWithStdin: async () => {
      throw new Error('unexpected sshRunWithStdin in up-provision scenarios')
    },
    provisionOffline: async (_target: unknown, appVersion: string) => {
      world.provisionCalls.push(appVersion)
      // 与真 provisionOffline 同样的对端效果：应用槽位在位、可自报版本。
      world.slots.push(appVersion)
      world.appVersions.set(appVersion, appVersion)
      return {
        ok: true,
        runtime: { ok: true, detail: '已在位 v24.22.0（仿真）' },
        engine: { ok: true, detail: '已推送 opencode v2.6.4（仿真）', version: '2.6.4', path: '$HOME/.ocrc/remote/engine/opencode' },
        app: { ok: true, detail: `已推送 ${appVersion}（仿真）` },
      }
    },
  }
})

vi.mock('../../src/core/app-pack-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/app-pack-registry.js')>()
  return {
    ...actual,
    latestPublishedPack: async () => ({ ok: true as const, pack: { version: '2.11.0', tag: 'ocrc-openchamber-pack-2.11.0' } }),
    latestEngineVersion: async () => ({ ok: true as const, version: '2.6.4' }),
    packReleaseAvailable: async () => true,
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

let home = ''
let portSeq = 46501
let simulator: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ocrc-up-provision-'))
  world.appVersions = new Map()
  world.slots = []
  world.health = '000'
  world.nextServeHealth = '200'
  world.runtimeMissing = false
  world.terminalProbe = 'terminal-ok\n'
  world.tailLog = ''
  world.provisionCalls = []
  world.serveStarts = 0
  world.stops = 0
  world.peerPort = 'open'
  world.instanceProxy = 'none'
  world.commands = []
})

afterEach(async () => {
  const sim = simulator
  simulator = undefined
  if (sim) {
    sim.closeAllConnections()
    await new Promise<void>((resolve) => sim.close(() => resolve()))
  }
  rmSync(home, { recursive: true, force: true })
})

/** 一台登记好的推送档对端（egress=direct：ensureProxy 走 'off'，不碰真实监听器）。 */
function tempManager(appVersion: string, opts: { provision?: 'reuse' } = {}) {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({
    host: 'peer', user: 'demo', egress: 'direct',
    provision: opts.provision,
    appVersion, instancePort: 26101, localPort: portSeq++,
  })
  const m = createRemoteInstanceManager({ store, localAuthPath: join(home, 'auth.json') })
  return { m, store, id: rec.id, localPort: rec.localPort }
}

/** 对端仿真：站在 localPort 上回答 up 收尾的转发探活与兼容性接口。 */
async function startPeerSimulator(port: number, version: string): Promise<Server> {
  const server = createServer((req, res) => {
    const answer = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'POST' && req.url === '/auth/session') {
      res.writeHead(200, { 'set-cookie': 'ocrc-sim=1; Path=/' })
      res.end('{}')
      return
    }
    if (req.url === '/api/version') {
      answer({ status: 'ok', openchamberVersion: version, compatibility: { capabilities: ['api.runtime-url.v1'] }, serverId: 'sim' })
      return
    }
    if (req.url === '/api/opencode/compatibility') {
      answer({ state: 'compatible', version: 'opencode v2.6.4', binary: '/home/demo/.ocrc/remote/engine/opencode' })
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()))
  return server
}

describe('up 自动备货 — 决策', () => {
  it('应用缺失 → 先走 provision 再启动（yes:true；推送真的把槽位写进对端世界）', async () => {
    const { m, id, localPort } = tempManager('2.11.0')
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id, { yes: true, healthTimeoutMs: 2_600 })
      expect(r.ok, r.detail).toBe(true)
      expect(r.needsConsent).toBeUndefined()
      // 备货恰好一次，且启动发生在备货之后（serve 起来时应用已在位）
      expect(world.provisionCalls).toEqual(['2.11.0'])
      expect(world.serveStarts).toBe(1)
      expect(r.detail).toContain('2.11.0')
    } finally { m.dispose() }
  })

  it('备件齐全 → 不备货直接启动（不需要任何同意）', async () => {
    const { m, id, localPort } = tempManager('2.11.0')
    world.appVersions.set('2.11.0', '2.11.0')
    world.slots = ['2.11.0']
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id, { healthTimeoutMs: 2_600 })
      expect(r.ok, r.detail).toBe(true)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(1)
    } finally { m.dispose() }
  })

  it('非交互无 --yes 无 confirm → needsConsent、不写远程机器、退出判定交给 CLI', async () => {
    const { m, id } = tempManager('2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok).toBe(false)
      expect(r.needsConsent).toBe(true)
      expect(r.detail).toContain('将推送 OpenChamber 2.11.0 到远端')
      expect(r.detail).toContain('--yes')
      expect(r.actions?.some((a) => a.includes('推送 OpenChamber 2.11.0'))).toBe(true)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(0)
    } finally { m.dispose() }
  })

  it('运行时缺失同样触发备货判定（清单里点名运行时）', async () => {
    const { m, id } = tempManager('2.11.0')
    world.runtimeMissing = true
    try {
      const r = await m.up(id)
      expect(r.needsConsent).toBe(true)
      expect(r.detail).toContain('运行时')
      expect(world.provisionCalls).toEqual([])
    } finally { m.dispose() }
  })

  it('confirm 门：回 false 取消（未写远程机器），回 true 走备货并启动', async () => {
    const a = tempManager('2.11.0')
    try {
      const refused = await a.m.up(a.id, { confirm: async () => false })
      expect(refused.ok).toBe(false)
      expect(refused.detail).toContain('已取消')
      expect(refused.actions?.length).toBeGreaterThan(0)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(0)
    } finally { a.m.dispose() }

    world.health = '000'
    const b = tempManager('2.11.0')
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(b.localPort, '2.11.0')
    try {
      const approved = await b.m.up(b.id, { confirm: async (actions) => actions.length > 0 })
      expect(approved.ok, approved.detail).toBe(true)
      expect(world.provisionCalls).toEqual(['2.11.0'])
      expect(world.serveStarts).toBe(1)
    } finally { b.m.dispose() }
  })

  it('--no-provision 跳过备货只启动：缺件时启动自己失败在真实错误上', async () => {
    const { m, id } = tempManager('2.11.0')
    world.nextServeHealth = '000' // 应用没装，serve 起来也是死
    world.tailLog = [
      'node:internal/modules/cjs/loader:1221',
      '  throw err;',
      '  ^',
      "Error: Cannot find module '/home/demo/.ocrc/remote/openchamber/2.11.0/lib/node_modules/@openchamber/web/bin/cli.js'",
      '  requireStack: []',
      '}',
      'Node.js v24.22.0',
    ].join('\n')
    try {
      const r = await m.up(id, { noProvision: true, healthTimeoutMs: 2_600 })
      expect(r.ok).toBe(false)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(1) // 照常尝试启动
      // 日志尾给的是真正的 Error 行，不是 requireStack/Node.js 噪音
      expect(r.detail).toContain('远端日志尾')
      expect(r.detail).toContain("Error: Cannot find module")
      expect(r.detail).not.toContain('requireStack')
      expect(r.detail).not.toContain('Node.js v')
    } finally { m.dispose() }
  })

  it('复用档不自动备货（reuse 不写任何字节；缺件让启动如实失败）', async () => {
    const { m, id } = tempManager('2.11.0', { provision: 'reuse' })
    world.nextServeHealth = '000'
    try {
      const r = await m.up(id, { yes: true, healthTimeoutMs: 2_600 })
      expect(r.ok).toBe(false)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(1)
    } finally { m.dispose() }
  })
})

describe('plan — 终端探测只对在位的应用树做', () => {
  it('应用缺失：不发 pty.node 探测，动作清单里只有「会推送」，没有误导的 Cannot find module', async () => {
    const { m, id } = tempManager('2.11.0')
    try {
      const p = await m.plan(id)
      expect(p.reachable).toBe(true)
      expect(p.app).toBeUndefined()
      expect(world.commands.some((c) => c.includes('pty.node'))).toBe(false)
      expect(p.actions.some((a) => a.includes('终端暂不可用'))).toBe(false)
      expect(p.actions.some((a) => a.includes('推送 OpenChamber 2.11.0'))).toBe(true)
    } finally { m.dispose() }
  })

  it('应用在位：照常探测终端；兼容档坏时如实报「终端暂不可用」', async () => {
    const { m, id } = tempManager('2.11.0')
    world.appVersions.set('2.11.0', '2.11.0')
    world.terminalProbe = 'terminal-unavailable: /lib64/libc.so.6: version `GLIBC_2.28\' not found\n'
    try {
      const p = await m.plan(id)
      expect(p.app).toBe('2.11.0')
      expect(world.commands.some((c) => c.includes('pty.node'))).toBe(true)
      expect(p.actions.some((a) => a.includes('终端暂不可用') && a.includes('GLIBC_2.28'))).toBe(true)
    } finally { m.dispose() }
  })
})
