import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertOfflineSafe, buildAppPushScript, buildListAppSlotsCommand, buildPruneAppSlotsCommand,
  parseAppSlots, pickRollbackTarget, pruneVictims, resolveEnginePinWithSource,
} from '../../src/core/remote-instance-push.js'

/**
 * 计划 §2.4「升级保留旧版 + 回滚命令（解互斥）」。
 *
 * 仿真基建（与 remote-instance-lan.test.ts 同级，不引新依赖、不碰真 ssh）：
 *   · ssh 世界 = vi.mock(remote-instance-push) 的 sshRun —— 按命令形状回罐头，
 *     并维护一个对端世界（版本槽位表、app 探测答案、/health 结果、serve/stop
 *     次数），prune 的 rm 会真的改槽位表，所以"删没删、留没留"是可断言的；
 *   · 渠道 = vi.mock(app-pack-registry) 的三个发现函数（pack 2.11.0 / 引擎 2.6.4）；
 *   · 推送 = provisionOffline 回成功罐头（推包的逐字节行为归
 *     remote-app-pack.test.ts / accept-remote-instance.sh，这里只关心升级编排）；
 *   · 隧道 = 本机 127.0.0.1 上的对端仿真 HTTP（/api/version、/auth/session、
 *     /api/opencode/compatibility）——up 的收尾会在 localPort 上探活，仿真器
 *     直接站在那条隧道该在的位置，forward 层零 spawn。
 *
 * upgrade 的健康检查缝：healthTimeoutMs（真机不传，默认 45s）——健康检查失败
 * 的用例把上限收到 2.6s，waitHealthy 两轮即收口，测试不至于等 45s。
 */

const world = vi.hoisted(() => ({
  /** `~/.ocrc/remote/openchamber/` 的槽位表（prune 的 rm 会改它）。 */
  slots: [] as string[],
  /** 版本 → app 探测（`cli.js --version`）的答案；缺省 MISSING。 */
  appVersions: new Map<string, string>(),
  /** buildRemoteHealthCommand 的答案（waitHealthy 轮询的就是它）。 */
  health: '000',
  /** serve 起来之后 health 变成什么（坏实例 = '000'）。 */
  nextServeHealth: '200',
  /** prune 的 rm 脚本回什么退出码（对端故障用例用）。 */
  pruneRmCode: 0,
  /** prune 失败时 stderr 是否为空（走 r.stdout 兜底分支）。 */
  pruneQuietFail: false,
  /** 渠道闸门与推送结果的开关（upgrade/apply 的分支收口用）。 */
  packAvailable: true,
  engineLatestError: false,
  provisionOk: true,
  runtimeMissing: false,
  /** 实例进程 env 里读到的出网代理（up 的出口策略对齐分支用）。 */
  instanceProxy: 'none' as string,
  /** stop 命令杀不掉实例（stopInstance 的"仍在响应"分支用）。 */
  stopIgnored: false,
  /** 对端实例端口探测的答案（up 复用既有隧道时的 relayLive 判定用）。 */
  peerPort: 'open' as 'open' | 'closed',
  serveStarts: 0,
  stops: 0,
  /** provisionOffline 每次被请求安装的引擎版本（pin 优先级的证据在此）。 */
  provisionEngineRequests: [] as (string | undefined)[],
  /** true = 仿真真 provisionOffline 的「装请求的版本」契约（回声）；false = 旧罐头 2.6.4。 */
  provisionEchoEngine: false,
  /** 本轮收到的全部 ssh 命令（"没删过旧槽位"的证据在此）。 */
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
      if (command.includes("path:'/health'")) return ok(`${world.health}\n`) // /health 实测
      if (command.includes("require('net')")) return ok(`${world.peerPort}\n`) // 对端端口探测（up 的 relayLive）
      if (command.includes('bin/cli.js --version')) {
        // app 探测：路径里带着版本槽位（instancePaths 的版本化 prefix）
        const v = /openchamber\/(\d+\.\d+\.\d+)\//.exec(command)?.[1]
        const answer = v && world.appVersions.has(v) ? world.appVersions.get(v) : 'MISSING'
        return ok(`${answer}\n`)
      }
      if (command.includes('for d in /proc/[0-9]*')) {
        return ok(`PROXY=${world.instanceProxy}\n`) // 实例进程 env 的出网代理
      }
      if (command.includes('serve --hostname')) {
        world.serveStarts += 1
        world.health = world.nextServeHealth
        return ok('started\n')
      }
      if (command.includes('stop --port')) {
        world.stops += 1
        if (!world.stopIgnored) world.health = '000' // 停掉之后 /health 就死了（杀不掉的用例除外）
        return ok('stopped\n')
      }
      if (command.includes('runtime/node-')) return ok(`${world.runtimeMissing ? 'MISSING' : 'v24.22.0'}\n`) // 运行时探测
      if (command.startsWith('tail -n ')) return ok('') // 启动失败后取对端日志尾
      if (command.includes('ls -1 "') && command.includes('/openchamber"')) {
        return ok(`${world.slots.join('\n')}${world.slots.length ? '\n' : ''}`)
      }
      if (command.includes('rm -rf -- "')) {
        const victims = [...command.matchAll(/openchamber\/([^"]+)"/g)].map((m) => m[1]!)
        world.slots = world.slots.filter((s) => !victims.includes(s))
        return {
          code: world.pruneRmCode,
          stdout: `${victims.map((v) => `pruned: ${v}`).join('\n')}\nPRUNE_DONE\n`,
          stderr: world.pruneRmCode === 0 || world.pruneQuietFail ? '' : 'rm: cannot remove\n',
        }
      }
      throw new Error(`unexpected ssh: ${command.slice(0, 120)}`)
    },
    sshRunWithStdin: async () => {
      throw new Error('unexpected sshRunWithStdin in §2.4 scenarios')
    },
    provisionOffline: async (_target: unknown, appVersion: string, opts: { engineVersion?: string } = {}) => {
      world.provisionEngineRequests.push(opts.engineVersion)
      const deployed = world.provisionEchoEngine ? opts.engineVersion ?? '2.6.4' : '2.6.4'
      return {
        ok: world.provisionOk,
        runtime: { ok: true, detail: '已推送 v24.22.0（仿真）' },
        engine: { ok: true, detail: `已推送 opencode v${deployed}（仿真）`, version: deployed, path: '$HOME/.ocrc/remote/engine/opencode' },
        app: { ok: world.provisionOk, detail: world.provisionOk ? `已推送 ${appVersion}（仿真）` : `应用推送失败（${appVersion}）` },
      }
    },
  }
})

vi.mock('../../src/core/app-pack-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/app-pack-registry.js')>()
  return {
    ...actual,
    latestPublishedPack: async () => ({ ok: true as const, pack: { version: '2.11.0', tag: 'ocrc-openchamber-pack-2.11.0' } }),
    latestEngineVersion: async () => world.engineLatestError
      ? ({ ok: false as const, error: 'registry HTTP 503' })
      : ({ ok: true as const, version: '2.6.4' }),
    packReleaseAvailable: async () => world.packAvailable,
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

let home = ''
let portSeq = 46401
let simulator: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ocrc-rollback-'))
  world.slots = []
  world.appVersions = new Map()
  world.health = '000'
  world.nextServeHealth = '200'
  world.pruneRmCode = 0
  world.pruneQuietFail = false
  world.packAvailable = true
  world.engineLatestError = false
  world.provisionOk = true
  world.runtimeMissing = false
  world.instanceProxy = 'none'
  world.stopIgnored = false
  world.peerPort = 'open'
  world.serveStarts = 0
  world.stops = 0
  world.provisionEngineRequests = []
  world.provisionEchoEngine = false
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

/** 一台登记好的对端（egress=direct：ensureProxy 走 'off'，不碰真实监听器）。 */
function tempManager(appVersion: string, opts: { provision?: 'reuse'; egress?: 'direct' | 'relay' } = {}) {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({
    host: 'peer', user: 'demo', egress: opts.egress ?? 'direct',
    provision: opts.provision,
    appVersion, instancePort: 26101, localPort: portSeq++,
  })
  const m = createRemoteInstanceManager({ store })
  return { m, store, id: rec.id, localPort: rec.localPort }
}

/** 对端仿真：站在 localPort 上回答 up 收尾的三类探测。version = 实例自报的
 *  openchamber 版本（rollback 重启后应报回滚后的版本）。 */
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

describe('版本槽位纯函数（§2.4）', () => {
  it('parseAppSlots 只认版本形状（裸版本 + .ocrc-bak 修复备份），其余不碰', () => {
    expect(parseAppSlots(['2.3.0', '2.5.1.ocrc-bak', 'bifrost', '', '2.11.0', 'v2.4.0'].join('\n')))
      .toEqual(['2.3.0', '2.5.1.ocrc-bak', '2.11.0'])
  })

  it('pickRollbackTarget 取严格低于当前 pin 的最高版；.ocrc-bak 不算版本；没有就不回', () => {
    expect(pickRollbackTarget(['2.3.0', '2.5.1', '2.11.0'], '2.11.0')).toBe('2.5.1')
    expect(pickRollbackTarget(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'], '2.5.1')).toBe('2.3.0')
    expect(pickRollbackTarget(['2.11.0'], '2.11.0')).toBeUndefined()
    expect(pickRollbackTarget(['2.12.0'], '2.11.0')).toBeUndefined()
    expect(pickRollbackTarget([], '2.11.0')).toBeUndefined()
    expect(pickRollbackTarget(['2.3.0', '2.3.0'], '2.11.0')).toBe('2.3.0')
  })

  it('pruneVictims 删旧槽位；在跑版本与其修复备份、认不出的名字永远不动', () => {
    expect(pruneVictims(['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', 'junk-dir'], '2.11.0'))
      .toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'])
    expect(pruneVictims(['2.11.0', '2.11.0.ocrc-bak'], '2.11.0')).toEqual([])
  })

  it('槽位脚本零联网；app 推送脚本只写目标版本自己的目录，不碰其他版本槽位', () => {
    expect(() => assertOfflineSafe(buildListAppSlotsCommand(), '槽位列表')).not.toThrow()
    expect(() => assertOfflineSafe(buildPruneAppSlotsCommand(['2.3.0', '2.5.1.ocrc-bak']), '清槽位')).not.toThrow()
    const script = buildAppPushScript('2.11.0', 'ZGVhZGJlZWY=')
    expect(script).not.toContain('2.5.1') // 别的版本一个字都不出现
    const rms = script.split('\n').filter((l) => l.includes('rm -rf'))
    // 三处删除 = staging 前后清理两处 + **本版本** .ocrc-bak 修复备份的轮换；
    // 升级路径上不存在"删旧版"这步（健康检查通过与否都不影响其他版本槽位）。
    expect(rms).toHaveLength(3)
    expect(rms.every((l) => l.includes('"$S"') || l.includes('"$P.ocrc-bak"'))).toBe(true)
  })
})

describe('§2.4 ①升级健康检查失败：旧目录仍在，随后 rollback 成功', () => {
  it('升级重启后 /health 一直不就绪 → 升级失败、旧槽位原样在 → rollback 把 pin 翻回去', async () => {
    const { m, store, id } = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.appVersions.set('2.5.1', '2.5.1')
    world.health = '200' // 升级前在线
    world.nextServeHealth = '000' // 新版起不来：serve 之后 /health 依然死
    try {
      const r = await m.upgrade(id, { to: '2.11.0', healthTimeoutMs: 2_600 })
      expect(r.ok, r.detail).toBe(false)
      expect(r.detail).toContain('健康检查未过')
      expect(r.detail).toContain('ocrc remote rollback')
      expect(r.detail).toContain('可回滚到 2.5.1')
      // pin 已指向新版（诚实：装的是哪棵树），但旧版目录没被任何步骤删除
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      expect(world.slots).toContain('2.5.1')
      // 整个升级过程没发过一条 rm（旧槽位删除只可能来自 prune，upgrade 没有）
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])

      // 随后回滚：实例已不在跑（健康检查失败之后），pin 翻回 2.5.1
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.from).toBe('2.11.0')
      expect(rb.to).toBe('2.5.1')
      expect(rb.detail).toContain('未在跑')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      // 槽位还在（rollback 也不删——被回掉的 2.11.0 目录留给 prune）
      expect(world.slots).toContain('2.5.1')
    } finally { m.dispose() }
  })
})

describe('终审R10#2：停用 + 在线 rollback 前置拒绝', () => {
  it('enabled=false 即使远程实例还在跑也拒绝：不 SSH、不改 pin、不停实例', async () => {
    world.slots = ['2.3.3', '2.5.1']
    world.appVersions.set('2.3.3', '2.3.3')
    world.appVersions.set('2.5.1', '2.5.1')
    world.health = '200'
    world.nextServeHealth = '200'
    const { m, store, id, localPort } = tempManager('2.5.1')
    try {
      store.update(id, { enabled: false })
      simulator = await startPeerSimulator(localPort, '2.5.1')
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.changed).toBe(false)
      expect(rb.detail).toContain('实例已停用')
      expect(rb.detail).toContain('ocrc remote set demo@peer --enabled true')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      expect(world.commands).toEqual([])
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
      expect(m.status(id)?.state).toBe('disabled')
    } finally {
      m.dispose()
    }
  })
})

describe('§2.4 ②rollback 后版本回到旧 pin', () => {
  it('多槽位时挑严格低于当前 pin 的最高版；未在跑就不重启，只翻 pin', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.to).toBe('2.5.1')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
    } finally { m.dispose() }
  })

  it('没有旧版可回（只剩当前版）→ 明确报错且不动任何东西', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.11.0']
    try {
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('没有可回滚的旧版')
      // 终审R11#10：用户可见文案不再用内部词「槽位」
      expect(rb.detail).toContain('保留的旧版本目录')
      expect(rb.detail).not.toContain('槽位')
      expect(store.get(id)?.appVersion).toBe('2.11.0') // pin 没动
    } finally { m.dispose() }
  })

  it('保留槽位不完整（探测不到 CLI）→ 拒绝当回滚目标，pin 不动', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0') // 2.5.1 故意探测 MISSING
    try {
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('2.5.1')
      expect(rb.detail).toContain('不动任何东西')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })
})

describe('§2.4 ②补：rollback 在线时重启 + 健康检查（对端仿真全链）', () => {
  it('升级前在线 → down + up 用保留槽位重启，健康检查过后报在线、自报旧版', async () => {
    const { m, store, id, localPort } = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // 在线
    simulator = await startPeerSimulator(localPort, '2.5.1') // 重启后自报回滚到的版本
    try {
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.to).toBe('2.5.1')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      expect(rb.detail).toContain('重启装载')
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
      // 健康检查过了（serve 之后 health=200 才可能走到转发探活并报在线）
      expect(world.health).toBe('200')
    } finally { m.dispose() }
  })
})

describe('§2.4 ③prune 清保留槽位且不影响在跑版本', () => {
  it('--dry-run 只报清单，一个字节都不删', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', 'junk-dir']
    try {
      const r = await m.prune(id, { dryRun: true })
      expect(r.ok).toBe(true)
      expect(r.dryRun).toBe(true)
      expect(r.removed).toEqual([])
      expect(r.detail).toContain('2.3.0')
      expect(r.detail).toContain('什么都没删')
      expect(world.slots).toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', 'junk-dir'])
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })

  it('真删：旧槽位与修复备份清掉；在跑版本、其备份、认不出的名字全保留', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', '2.11.0.ocrc-bak', 'junk-dir']
    try {
      const r = await m.prune(id)
      expect(r.ok, r.detail).toBe(true)
      expect(r.removed).toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'])
      // 对端世界里真的只剩在跑版本与其修复备份（外加非版本形状的杂物）
      expect(world.slots).toEqual(['2.11.0', '2.11.0.ocrc-bak', 'junk-dir'])
      // kept 报的是**槽位**清单（junk-dir 不是槽位，parseAppSlots 根本不认，
      // 这正是"认不出的名字一律不碰"的实现方式）
      expect(r.kept).toEqual(['2.11.0', '2.11.0.ocrc-bak'])
      expect(r.detail).toContain('2.11.0 不动')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      // 发给对端的 rm 只点名删掉的三个
      const rmCmd = world.commands.find((c) => c.includes('rm -rf'))
      expect(rmCmd).toBeDefined()
      for (const v of r.removed) expect(rmCmd).toContain(`openchamber/${v}"`)
      expect(rmCmd).not.toContain('openchamber/2.11.0"')
    } finally { m.dispose() }
  })

  it('没有旧版时如实说，不发删除命令', async () => {
    const { m, id } = tempManager('2.11.0')
    world.slots = ['2.11.0']
    try {
      const r = await m.prune(id)
      expect(r.ok).toBe(true)
      expect(r.removed).toEqual([])
      expect(r.detail).toContain('没有要清的旧版本目录')
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
    } finally { m.dispose() }
  })

  it('对端 rm 失败 → 如实报失败、已删清单按对端回执算', async () => {
    const { m, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.11.0']
    world.pruneRmCode = 1 // 对端 rm -rf 出错
    try {
      const r = await m.prune(id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('清旧版本目录失败')
      expect(r.removed).toEqual([]) // 对端没回 pruned 行，一个都不记
    } finally { m.dispose() }
  })
})

describe('§2.4 补：upgrade 成功路径与 rollback 重启失败（分支收口）', () => {
  it('升级在线重启且健康检查过 → ok、无 rollback 提示、pin 指向新版、旧槽位自动清掉', async () => {
    const { m, store, id, localPort } = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // 升级前在线
    world.nextServeHealth = '200' // 新版起得来
    simulator = await startPeerSimulator(localPort, '2.11.0') // 重启后自报新版
    try {
      const r = await m.upgrade(id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(r.detail).not.toContain('可回滚')
      expect(r.detail).toContain('清尾')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
      // 用户指令「旧版不保留」：健康检查过后自动 prune，旧槽位当场清掉
      expect(world.slots).toEqual([])
    } finally { m.dispose() }
  })

  it('--keep-old 显式保留旧版本槽位（自动清尾的例外）', async () => {
    const { m, store, id, localPort } = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200'
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.upgrade(id, { to: '2.11.0', keepOld: true })
      expect(r.ok, r.detail).toBe(true)
      expect(r.detail).toContain('--keep-old')
      expect(world.slots).toEqual(['2.5.1']) // 一个 rm 都没发
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })

  it('rollback 在线重启但健康检查不过 → 如实报失败，pin 停在回滚版', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // 回滚前在线
    world.nextServeHealth = '000' // 回滚版本也起不来（少见但要诚实）
    try {
      const rb = await m.rollback(id, { healthTimeoutMs: 2_600 })
      expect(rb.ok, rb.detail).toBe(false)
      expect(rb.detail).toContain('重启装载')
      expect(store.get(id)?.appVersion).toBe('2.5.1') // pin 停在回滚目标（跑的就是它）
    } finally { m.dispose() }
  })
})

describe('§2.4 邻接分支收口（upgrade 的三道闸 / apply 复用档 / probe）', () => {
  it('upgrade 的诚实闸：目标不合法、已是目标、目标没包，都不写远程机器', async () => {
    const { m, store, id } = tempManager('2.5.1')
    store.update(id, { engineVersion: '2.6.4' }) // 引擎已跟平 → 纯 noop（不短路的话会走 engine-only）
    world.slots = ['2.5.1']
    try {
      const bad = await m.upgrade(id, { to: 'latest' })
      expect(bad.ok).toBe(false)
      expect(bad.detail).toContain('目标版本不合法')
      const same = await m.upgrade(id, { to: '2.5.1' })
      expect(same.ok).toBe(true)
      expect(same.changed).toBe(false)
      expect(same.detail).toContain('已经是这一版')
      world.packAvailable = false
      const noPack = await m.upgrade(id, { to: '2.11.0' })
      expect(noPack.ok).toBe(false)
      expect(noPack.detail).toContain('还没发布')
      expect(store.get(id)?.appVersion).toBe('2.5.1') // 闸门都没写 pin
    } finally { m.dispose() }
  })

  it('upgrade 缺省取渠道最新（kind=app，引擎已跟平）；engine-only 只补引擎', async () => {
    const a = tempManager('2.3.3')
    world.slots = ['2.3.3']
    try {
      const r = await a.m.upgrade(a.id) // 不带 --to：渠道最新
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(a.store.get(a.id)?.appVersion).toBe('2.11.0')
    } finally { a.m.dispose() }

    const b = tempManager('2.11.0')
    b.store.update(b.id, { engineVersion: '2.0.32' }) // app 已最新、引擎落后
    world.slots = ['2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const r = await b.m.upgrade(b.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(b.store.get(b.id)?.engineVersion).toBe('2.6.4') // 只补了引擎
    } finally { b.m.dispose() }
  })

  it('apply 推送失败 → upgrade 如实报失败且 changed=false', async () => {
    const { m, store, id } = tempManager('2.5.1')
    world.provisionOk = false
    try {
      const r = await m.upgrade(id, { to: '2.11.0' })
      expect(r.ok).toBe(false)
      expect(r.changed).toBe(false)
      expect(r.detail).toContain('应用推送失败')
      expect(store.get(id)?.appVersion).toBe('2.11.0') // pin 已翻（重跑 apply 即可修）
    } finally { m.dispose() }
  })

  it('apply 复用档：检查通过不写字节；运行时缺失明确失败', async () => {
    const a = tempManager('2.11.0', { provision: 'reuse' })
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const r = await a.m.apply(a.id)
      expect(r.ok, r.detail).toBe(true)
      expect(r.detail).toContain('复用已安装')
      expect(a.store.get(a.id)?.engineVersion).toBe('2.6.4') // 引擎 pin 落盘
    } finally { a.m.dispose() }

    const b = tempManager('2.11.0', { provision: 'reuse' })
    world.runtimeMissing = true
    try {
      const r = await b.m.apply(b.id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('不写任何字节')
    } finally { b.m.dispose() }
  })

  it('probe：对端 /health 决定结论——转发不在本进程时远端在线要如实说（remote:true）', async () => {
    const a = tempManager('2.11.0')
    world.health = '000'
    try {
      const off = await a.m.probe(a.id)
      expect(off.online).toBe(false)
      expect(off.remote).toBeUndefined()
    } finally { a.m.dispose() }
    const b = tempManager('2.11.0')
    world.health = '200'
    try {
      const on = await b.m.probe(b.id)
      expect(on.online).toBe(false)
      expect(on.remote).toBe(true) // 远端在跑，只是隧道不归本进程
      expect(on.detail).toContain('远端实例在线')
    } finally { b.m.dispose() }
  })

  it('up 的出口策略对齐：实例跑直连档而策略是 relay → 重启让 env 跟上', async () => {
    const { m, store, id, localPort } = tempManager('2.11.0', { egress: 'relay' })
    store.update(id, { proxy: { enabled: true, localPort: 47531, remotePort: 27531, allow: [] } })
    world.slots = ['2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // 已在跑
    world.instanceProxy = 'none' // 但实例没带代理 env
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok, r.detail).toBe(true)
      expect(world.stops).toBe(1) // 因出口策略变化而重启
      expect(world.serveStarts).toBe(1)
      expect(world.health).toBe('200')
    } finally { m.dispose() }
  })

  it('rollback/prune 的空槽位与静默失败分支', async () => {
    const a = tempManager('2.11.0')
    world.slots = [] // openchamber/ 还没有目录
    try {
      const rb = await a.m.rollback(a.id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('（空）')
      const pr = await a.m.prune(a.id)
      expect(pr.ok).toBe(true)
      expect(pr.detail).toContain('只有：空')
    } finally { a.m.dispose() }

    const b = tempManager('2.11.0')
    world.slots = ['2.9.9', '2.11.0']
    world.appVersions.set('2.9.9', '') // 探测输出为空 → 如实报 MISSING
    try {
      const rb = await b.m.rollback(b.id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('MISSING')
    } finally { b.m.dispose() }

    const c = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.pruneRmCode = 1
    world.pruneQuietFail = true // stderr 为空 → 从 stdout 兜底取原因
    try {
      const pr = await c.m.prune(c.id)
      expect(pr.ok).toBe(false)
      expect(pr.detail).toContain('清旧版本目录失败')
    } finally { c.m.dispose() }
  })
})

describe('§2.4 邻接分支收口之二（up 复用对齐 / apply 强推 / stop 拒不停）', () => {
  it('up：出口一致就复用不重启（relay 与 direct 两向）', async () => {
    // 策略 relay、实例也带代理 env → 复用，不重启
    const a = tempManager('2.11.0', { egress: 'relay' })
    a.store.update(a.id, { proxy: { enabled: true, localPort: 47541, remotePort: 27541, allow: [] } })
    world.slots = ['2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200'
    world.instanceProxy = 'http://127.0.0.1:27541' // 与期望一致
    simulator = await startPeerSimulator(a.localPort, '2.11.0')
    try {
      const r = await a.m.up(a.id)
      expect(r.ok, r.detail).toBe(true)
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
    } finally { a.m.dispose() }

    // 策略 direct、实例挂在转发上 → 反向不一致也重启
    const b = tempManager('2.11.0', { egress: 'direct' })
    world.instanceProxy = 'http://127.0.0.1:2711'
    simulator = await startPeerSimulator(b.localPort, '2.11.0')
    try {
      const r = await b.m.up(b.id)
      expect(r.ok, r.detail).toBe(true)
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
    } finally { b.m.dispose() }
  })

  it('up：出口不一致且 stop 杀不掉 → 如实报失败', async () => {
    const { m, id, localPort } = tempManager('2.11.0', { egress: 'relay' })
    world.health = '200'
    world.instanceProxy = 'none' // 与 relay 策略不一致
    world.stopIgnored = true // stop 之后 /health 还活着
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('仍在')
    } finally { m.dispose() }
  })

  it('up：本地端口被无 -R 的占用者占着 → 拒绝并说明', async () => {
    const { m, id, localPort } = tempManager('2.11.0', { egress: 'direct' })
    world.health = '200' // 已在跑（走复用判定，不重启）
    world.instanceProxy = 'none' // 与 direct 策略一致 → 不重启
    world.peerPort = 'closed' // 占着本地端口的监听者不带 -R（对端端口探测为 closed）
    // 本地端口上站一个监听者（对端仿真器恰好就是这样的监听者）
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('没有 -R 出网转发')
    } finally { m.dispose() }
  })

  it('apply：复用档 + force 走推送路径；外部 pin 被断言不被换', async () => {
    const { m, store, id } = tempManager('2.11.0', { provision: 'reuse' })
    store.update(id, { enginePath: '/usr/local/bin/opencode', engineVersion: '2.6.4' }) // 外部 pin
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const r = await m.apply(id, { force: true })
      expect(r.ok, r.detail).toBe(true) // force → 不走复用检查，走推送（mock 成功）
      // 外部 pin 断言过门禁后原样保留（引擎探测回的是我们自己的路径，也不写回 store）
      expect(store.get(id)?.enginePath).toBe('/usr/local/bin/opencode')
    } finally { m.dispose() }
  })

  it('apply：record pin 与推导不一致 → 推导胜出，按推导安装并回写 record（缺陷 1）', async () => {
    const { m, store, id } = tempManager('2.11.0')
    store.update(id, { engineVersion: '2.0.0' }) // 上次部署留下的陈旧事实（≠ 任何可能的推导值）
    world.provisionEchoEngine = true // 仿真「装的就是请求的版本」
    const logs: string[] = []
    try {
      const r = await m.apply(id, { onLog: (l) => logs.push(l) })
      expect(r.ok, r.detail).toBe(true)
      const derived = resolveEnginePinWithSource().version // 与 apply 同一条链（同一 memo）
      expect(derived).not.toBe('2.0.0') // 前置：record 与推导确实不一致
      expect(world.provisionEngineRequests.at(-1)).toBe(derived) // provision 拿到的是推导值，不是 record
      expect(store.get(id)?.engineVersion).toBe(derived) // 完成后 record 回写为实际部署（推导）值
      expect(logs.some((l) => l.includes('上次部署记录是 2.0.0') && l.includes('以推导为准'))).toBe(true) // 偏差要说出声
    } finally { m.dispose() }
  })

  it('apply：显式 --engine-version 仍最高——点名 2.0.30 就装 2.0.30（缺陷 1 之 ②）', async () => {
    const { m, store, id } = tempManager('2.11.0')
    store.update(id, { engineVersion: '2.6.6' }) // 既有 record；显式点名压过推导与 record
    world.provisionEchoEngine = true
    const logs: string[] = []
    try {
      const r = await m.apply(id, { engineVersion: '2.0.30', onLog: (l) => logs.push(l) })
      expect(r.ok, r.detail).toBe(true)
      expect(world.provisionEngineRequests.at(-1)).toBe('2.0.30')
      expect(store.get(id)?.engineVersion).toBe('2.0.30') // record 跟随实际部署（点名值）
      expect(logs.some((l) => l.includes('2.0.30（--engine-version 显式指定）'))).toBe(true)
      expect(logs.some((l) => l.includes('以推导为准'))).toBe(false) // 点名场景没有 record 偏差行
    } finally { m.dispose() }
  })

  it('upgrade：引擎渠道探测失败时沿用已装 pin（app+engine 照常推进）；引擎已跟平时只升 app', async () => {
    const a = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.engineLatestError = true
    try {
      const r = await a.m.upgrade(a.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(a.store.get(a.id)?.engineVersion).toBe('2.6.4') // 兜底 pin 顶上
    } finally { a.m.dispose() }

    const b = tempManager('2.5.1')
    b.store.update(b.id, { engineVersion: '2.6.4' })
    world.slots = ['2.5.1']
    try {
      const r = await b.m.upgrade(b.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true) // kind=app：只升 app，引擎不动
      expect(b.store.get(b.id)?.appVersion).toBe('2.11.0')
    } finally { b.m.dispose() }
  })

  it('probe/closeLanPort：未知 id 如实拒绝；probe 走本进程隧道时给实测版本', async () => {
    const { m, id, localPort } = tempManager('2.11.0')
    world.health = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const ghost = await m.probe('nobody@nowhere')
      expect(ghost.online).toBe(false)
      expect(ghost.detail).toContain('no such instance')
      const cl = await m.closeLanPort('nobody@nowhere')
      expect(cl.ok).toBe(false)
      expect(cl.detail).toContain('没有这个实例')
      const live = await m.probe(id) // 隧道在本进程（仿真器）→ 实测版本
      expect(live.online).toBe(true)
      expect(live.version).toBe('2.11.0')
    } finally { m.dispose() }
  })
})

describe('§2.4 CLI 子命令（同一 ssh 世界，offline 路径）', () => {
  let cliHome = ''
  let savedOcrcHome: string | undefined
  let logs: string[] = []
  let errors: string[] = []
  let origLog: typeof console.log
  let origError: typeof console.error

  beforeEach(() => {
    cliHome = mkdtempSync(join(tmpdir(), 'ocrc-rollback-cli-'))
    savedOcrcHome = process.env.OCRC_HOME
    process.env.OCRC_HOME = cliHome
    origLog = console.log
    origError = console.error
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }
  })

  afterEach(() => {
    console.log = origLog
    console.error = origError
    process.env.OCRC_HOME = savedOcrcHome
    process.exitCode = 0
    rmSync(cliHome, { recursive: true, force: true })
  })

  /** 在 CLI 读的 OCRC_HOME 里登记一台对端（与仿真世界同一份 ssh mock）。 */
  async function registerPeer(appVersion: string) {
    const { createRemoteInstancesStore, remoteInstancesPath } = await import('../../src/core/remote-instances.js')
    const { ocrcHome } = await import('../../src/utils/paths.js')
    const s = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    const rec = s.upsert({ host: 'peer', user: 'demo', egress: 'direct', appVersion, instancePort: 26201, localPort: 46501 })
    s.flush()
    return rec.id
  }

  it('prune：--dry-run 只预演；真跑报 OK；对端失败报 FAIL 且 exitCode=1', async () => {
    const { main } = await import('../../src/cli/remote.js')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    const id = await registerPeer('2.11.0')
    await main(['prune', id, '--dry-run'])
    expect(logs.join('\n')).toContain('试运行 prune')
    expect(logs.join('\n')).toContain('会删 2.5.1')
    expect(world.slots).toEqual(['2.5.1', '2.11.0'])
    logs = []
    await main(['prune', id])
    expect(logs.join('\n')).toContain('OK')
    expect(world.slots).toEqual(['2.11.0'])
    // 对端 rm 失败：CLI 如实报 FAIL（失败码用 exitCode，进程自然退出）
    logs = []
    world.slots = ['2.3.0', '2.11.0']
    world.pruneRmCode = 1
    await main(['prune', id])
    expect(logs.join('\n')).toContain('FAIL')
    expect(process.exitCode).toBe(1)
  })

  it('rollback：offline 回滚报 OK（成功不置失败码）', async () => {
    const { main } = await import('../../src/cli/remote.js')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.health = '000' // 不在跑
    const id = await registerPeer('2.11.0')
    await main(['rollback', id])
    expect(logs.join('\n')).toContain('OK')
    expect(logs.join('\n')).toContain('未在跑')
    expect(process.exitCode).not.toBe(1) // 成功不置失败码
  })

  it('rollback：无旧版报 FAIL 且 exitCode=1（进程自然退出，不 process.exit）', async () => {
    const { main } = await import('../../src/cli/remote.js')
    world.slots = ['2.5.1'] // 只剩当前版
    const id = await registerPeer('2.5.1')
    await main(['rollback', id])
    expect(logs.join('\n')).toContain('FAIL')
    expect(logs.join('\n')).toContain('没有可回滚的旧版')
    expect(logs.join('\n')).toContain('旧版本目录')
    expect(logs.join('\n')).not.toContain('槽位')
    expect(process.exitCode).toBe(1)
  })
})
