import { describe, it, expect, vi } from 'vitest'
import type { RemoteInstance, RemoteInstanceManager, RemoteInstancesStore } from '../../../../src/remote-instance/index.js'
import { createRemoteInstanceOps, type RemoteInstanceOp } from './remote-instance-ops.js'

function makeStore(initial: RemoteInstance[] = []): RemoteInstancesStore {
  let items = initial.map((i) => ({ ...i }))
  return {
    list: () => items.map((i) => ({ ...i })),
    get: (id) => {
      const i = items.find((x) => x.id === id)
      return i ? { ...i } : undefined
    },
    upsert: (input) => {
      const id = input.id?.trim() || `${input.user ? `${input.user}@` : ''}${input.host}`
      const rec = {
        port: 22, instancePort: 2610, localPort: 4610, appVersion: '2.3.3',
        enabled: true, uiPassword: 'pw-test', ...input, id,
      } as RemoteInstance
      const existing = items.find((x) => x.id === id)
      if (existing) Object.assign(existing, rec)
      else items.push(rec)
      return { ...rec }
    },
    update: (id, patch) => {
      const i = items.find((x) => x.id === id)
      if (!i) return undefined
      Object.assign(i, patch)
      return { ...i }
    },
    remove: (id) => {
      const before = items.length
      items = items.filter((x) => x.id !== id)
      return items.length < before
    },
    reload: () => {},
    flush: () => {},
  }
}

function makeManager(): RemoteInstanceManager {
  return {
    plan: vi.fn(async (id: string) => ({ id, target: 'h:22', reachable: true, engineCandidates: [], actions: ['装机'], url: 'http://127.0.0.1:4610' })),
    apply: vi.fn(async () => ({ ok: true, detail: '装机完成' })),
    upgrade: vi.fn(async () => ({ ok: true, changed: true, from: '2.2.0', to: '2.3.3', detail: '升级完成' })),
    up: vi.fn(async () => ({ ok: true, detail: 'online' })),
    down: vi.fn(async () => ({ ok: true, detail: '已停' })),
    probe: vi.fn(async () => ({ online: true, version: '2.3.3' })),
    pairLink: vi.fn(async () => ({
      ok: true, detail: '配对链接已生成', link: 'openchamber://connect?v=2&p=abc', expiresAt: '2026-10-17T12:00:00Z',
    })),
    lanInfo: vi.fn(async () => ({
      ok: true, port: 2610, bind: 'lan', addresses: ['192.168.26.101', '192.168.22.202'],
      reachable: { '192.168.26.101': true, '192.168.22.202': false },
      firewall: { backend: 'firewalld', portOpen: 'closed', sudo: 'needed' },
    })),
    closeLanPort: vi.fn(async () => ({ ok: true, detail: '已收回 2610/tcp——局域网直连立即断', changed: true })),
    configDiff: vi.fn(async () => ({
      localDir: '/home/u/.config/opencode', add: ['skill/a.md'], change: [], same: [], peerOnly: ['agent/old.md'],
      unknown: [], auth: { local: true, peer: false }, ignore: { patterns: ['**/__pycache__/'], filtered: 0 },
      plan: { basename: 'opencode.json', configChanged: true, files: ['opencode.json', 'skill/a.md'], deletes: [], droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], notes: [] },
    })),
    syncConfig: vi.fn(async () => ({ ok: true, detail: '同步 2 个文件' })),
    pullFiles: vi.fn(async () => ({ ok: true, detail: '拉回 1 个文件', pulled: ['agent/old.md'] })),
    syncAuth: vi.fn(async () => ({ ok: true, detail: '凭据已同步（512 字节 → 对端 0600）' })),
    // 只读复核（规格 2026-12-25「后续接入」）：up 健康后的挂接点。默认全绿——
    // 各用例按需覆盖成 refused/抛错；断言「零调用」的用例见 up 核验挂接组。
    verifyAuth: vi.fn(async () => ({
      ok: true, credentialState: 'verified', effective: ['synth-a'], failed: [], pending: [], skippedOauth: [],
      detail: '凭据已验证 1/1（绑定同一实例同代际只读复核）',
      provider: { state: 'verified' as const, checks: [{ id: 'synth-a', ok: true }], detail: '定义面已核验' },
    })),
    status: (id: string) => ({ id, state: 'online' as const, url: 'http://127.0.0.1:4610', tunnelOwner: 'external' as const, logTail: [] }),
    statusAll: () => [],
    logs: () => ['line 1', 'line 2'],
    peerLogs: vi.fn(async () => ({ ok: true, instance: ['serve ready'], app: ['http 200'], paths: { instance: '/home/user/.ocrc/remote/instance.log', app: '/home/user/.config/openchamber/logs/openchamber-2610.log' } })),
    ensureAll: vi.fn(),
    dispose: vi.fn(),
  } as unknown as RemoteInstanceManager
}

const instance = (over: Partial<RemoteInstance> = {}): RemoteInstance => ({
  id: 'user@h', host: 'h', port: 22, instancePort: 2610, localPort: 4610,
  appVersion: '2.3.3', enabled: true, uiPassword: 'pw-secret', ...over,
} as RemoteInstance)

async function waitJob(ops: ReturnType<typeof createRemoteInstanceOps>, jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const reply = await ops.handle({ op: 'job', jobId })
    const job = (reply.body as { job: { state: string; result?: unknown; error?: string } }).job
    if (job.state !== 'running') return job as unknown as Record<string, unknown>
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('job did not settle')
}

describe('remote-instance ops', () => {
  it('list redacts the instance password and merges status', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager: makeManager() })
    const reply = await ops.handle({ op: 'list' })
    expect(reply.status).toBe(200)
    const body = reply.body as { instances: Array<Record<string, unknown>> }
    expect(body.instances).toHaveLength(1)
    expect(body.instances[0].hasUiPassword).toBe(true)
    expect(JSON.stringify(body)).not.toMatch(/pw-secret|"uiPassword"/)
    expect(body.instances[0].status).toMatchObject({ state: 'online' })
  })

  it('add validates host and ports', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore(), manager: makeManager() })
    expect((await ops.handle({ op: 'add', payload: { host: '' } })).status).toBe(400)
    expect((await ops.handle({ op: 'add', payload: { host: 'h', port: 0 } })).status).toBe(400)
    const ok = await ops.handle({ op: 'add', payload: { host: 'h' } })
    expect(ok.status).toBe(200)
    expect((ok.body as { instance: { hasUiPassword: boolean } }).instance.hasUiPassword).toBe(true)
  })

  it('rejects an auth mode outside the closed set (a typo must not read as key mode)', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager: makeManager() })
    expect((await ops.handle({ op: 'add', payload: { host: 'h', sshAuth: 'Password' as never } })).status).toBe(400)
    expect((await ops.handle({ op: 'patch', id: 'user@h', payload: { sshAuth: 'passwd' as never } })).status).toBe(400)
    // The two real modes go through, and the password never comes back.
    const ok = await ops.handle({ op: 'add', payload: { host: 'h', sshAuth: 'password', sshPassword: 'peer-secret' } })
    expect(ok.status).toBe(200)
    const body = ok.body as { instance: Record<string, unknown> }
    expect(body.instance.hasSshPassword).toBe(true)
    expect(JSON.stringify(body)).not.toContain('peer-secret')
  })

  it('long ops return a job and expose the result through polling', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'plan', id: 'user@h' })
    expect(started.status).toBe(202)
    const jobId = (started.body as { jobId: string }).jobId
    const job = await waitJob(ops, jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ reachable: true })
    expect(manager.plan).toHaveBeenCalledWith('user@h')
  })

  it('apply without confirm is a dry run; with confirm it runs as a job', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const gate = await ops.handle({ op: 'apply', id: 'user@h', payload: {} })
    expect(gate.status).toBe(409)
    expect(gate.body).toMatchObject({ dryRun: true })
    expect(manager.apply).not.toHaveBeenCalled()

    const started = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true, force: true } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(manager.apply).toHaveBeenCalledWith('user@h', { force: true })
  })

  it('up/down/probe are jobs; delete stops and removes', async () => {
    const manager = makeManager()
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager })
    for (const op of ['up', 'down', 'probe'] as const) {
      const started = await ops.handle({ op, id: 'user@h' })
      expect(started.status).toBe(202)
      await waitJob(ops, (started.body as { jobId: string }).jobId)
    }
    expect(manager.up).toHaveBeenCalled()
    expect(manager.down).toHaveBeenCalled()

    const del = await ops.handle({ op: 'delete', id: 'user@h' })
    expect(del.status).toBe(200)
    expect(store.get('user@h')).toBeUndefined()
    expect(manager.down).toHaveBeenCalledWith('user@h')
  })

  it('status merges a live probe so a stale in-memory "online" never lies', async () => {
    const manager = makeManager()
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager })
    manager.status = () => ({ id: 'user@h', state: 'online' as const, url: 'http://127.0.0.1:4610', logTail: [] })
    manager.probe = vi.fn(async () => ({ online: false, detail: '对端实例在跑，但桌面版隧道未连接' }))
    const reply = await ops.handle({ op: 'status', id: 'user@h' })
    expect(reply.status).toBe(200)
    const status = (reply.body as { status: { state: string; detail?: string } }).status
    expect(status.state).toBe('offline')
    expect(status.detail).toContain('桌面版隧道未连接')
  })

  it('每次请求先 store.reload：CLI 写盘的 enabled 对运行中的 service 下一次请求即见（终审R6#3）', async () => {
    let diskEnabled = true
    const store = makeStore([instance()])
    store.reload = () => { store.update('user@h', { enabled: diskEnabled }) }
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store, manager })
    const first = await ops.handle({ op: 'list' })
    expect((first.body as { instances: Array<{ enabled?: boolean }> }).instances[0].enabled).toBe(true)
    diskEnabled = false
    const second = await ops.handle({ op: 'list' })
    expect((second.body as { instances: Array<{ enabled?: boolean }> }).instances[0].enabled).toBe(false)
  })

  it('status 对已停用（disabled）保持配置事实，即使 probe 返回 online 也不改回（终审R6#2/#3）', async () => {
    const manager = makeManager()
    const store = makeStore([instance({ enabled: false })])
    const ops = createRemoteInstanceOps({ store, manager })
    manager.status = () => ({ id: 'user@h', state: 'disabled' as const, detail: '已停用', url: 'http://127.0.0.1:4610', logTail: [] })
    manager.probe = vi.fn(async () => ({ online: true, version: '2.3.3' }))
    const reply = await ops.handle({ op: 'status', id: 'user@h' })
    expect(reply.status).toBe(200)
    const status = (reply.body as { status: { state: string; detail?: string } }).status
    expect(status.state).toBe('disabled')
  })

  it('停用实例的 up/apply/upgrade/plan 直接 409，不启动 job（终审R7#4）', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance({ enabled: false })]), manager })
    const calls: Array<Record<string, unknown>> = [
      { op: 'plan', id: 'user@h' },
      { op: 'apply', id: 'user@h', payload: { confirm: true } },
      { op: 'upgrade', id: 'user@h' },
      { op: 'up', id: 'user@h' },
    ]
    for (const c of calls) {
      const r = await ops.handle(c as RemoteInstanceOp)
      expect(r.status).toBe(409)
      expect((r.body as { error: string }).error).toContain('已停用')
    }
    expect(manager.plan).not.toHaveBeenCalled()
    expect(manager.apply).not.toHaveBeenCalled()
    expect(manager.upgrade).not.toHaveBeenCalled()
    expect(manager.up).not.toHaveBeenCalled()
  })

  it('upgrade is a job and reports whether anything changed', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'upgrade', id: 'missing' })).status).toBe(404)
    const started = await ops.handle({ op: 'upgrade', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, changed: true, from: '2.2.0', to: '2.3.3' })
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', {})
  })

  it('upgrade takes an explicit target and refuses a malformed one', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'upgrade', id: 'user@h', payload: { to: 'latest' } })).status).toBe(400)
    expect(manager.upgrade).not.toHaveBeenCalled()
    const started = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { to: '2.5.0' } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', { to: '2.5.0' })
  })

  it('upgrade keepOld reaches the manager only when the panel switch is on (0ec0540c)', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { to: '2.5.0', keepOld: true } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    // 开关关着时 payload 不带 keepOld（上一用例已证 {}）——manager 自己走「升级
    // 成功后自动清理旧版本槽位」；开着时透传，回退路（rollback）归用户管。
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', { to: '2.5.0', keepOld: true })
  })

  it('up passes the panel write-consent as yes (0ec0540c handshake)', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    // 不带 confirm 的 up 照旧 {}——缺备件时桥端回 needsConsent，面板摆同意卡。
    const bare = await ops.handle({ op: 'up', id: 'user@h' })
    expect(bare.status).toBe(202)
    await waitJob(ops, (bare.body as { jobId: string }).jobId)
    expect(manager.up).toHaveBeenCalledWith('user@h', {})
    // 同意卡确认后的重发：confirm:true → yes:true，桥端直接备货不再问。
    const ok = await ops.handle({ op: 'up', id: 'user@h', payload: { confirm: true } })
    expect(ok.status).toBe(202)
    await waitJob(ops, (ok.body as { jobId: string }).jobId)
    expect(manager.up).toHaveBeenCalledWith('user@h', { yes: true })
  })

  // ── up 健康后的只读 verifyAuth 挂接（规格 2026-12-25「后续接入」）──────────
  // 注入方式与既有 remote-instance-ops 套件一致：ssh/引擎都住在 manager 背后，
  // 这里 mock manager（verifyAuth 即被挂接的接缝），不触网、零真实 SSH。

  it('up 健康后恰好一次只读 verifyAuth，六态 + provider 结果透传进 job result', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'up', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    // 恰一次：up 的核验挂接不重试、不补推。
    expect(manager.verifyAuth).toHaveBeenCalledTimes(1)
    expect(manager.verifyAuth).toHaveBeenCalledWith('user@h')
    const result = job.result as {
      ok?: boolean; detail?: string
      verify?: { ok?: boolean; credentialState?: string; detail?: string; provider?: { state?: string; detail?: string } }
    }
    // up 自己的结果原样保留；verify 载荷整体挂在 result 上。
    expect(result.ok).toBe(true)
    expect(result.detail).toBe('online')
    expect(result.verify).toMatchObject({
      ok: true,
      credentialState: 'verified',
      provider: { state: 'verified' },
    })
  })

  it('verifyAuth 抛错时 up 照常成功收尾，verify 降级为信息性 unknown（不 fatal）', async () => {
    const manager = makeManager()
    manager.verifyAuth = vi.fn(async () => { throw new Error('ssh 45s 超时（合成）') })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'up', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    // job 是 done 不是 error：核验失败不改变 up 的成败。
    expect(job.state).toBe('done')
    expect((job.error as string | undefined) ?? null).toBeNull()
    const result = job.result as {
      ok?: boolean
      verify?: { ok?: boolean; credentialState?: string; detail?: string; provider?: { state?: string; detail?: string } }
    }
    expect(result.ok).toBe(true)
    expect(result.verify?.credentialState).toBe('unknown')
    expect(result.verify?.provider?.state).toBe('unknown')
    // 信息性文案，不含「失败/错误」定性，指路重跑。
    expect(result.verify?.detail).toContain('ssh 45s 超时（合成）')
    expect(result.verify?.detail).toContain('稍后可重跑 verify-auth')
    expect(result.verify?.provider?.detail).toContain('证据不可得')
  })

  it('up 没起来（needsConsent / ok:false）时零 verifyAuth——没有可核验的运行目标', async () => {
    // needsConsent：缺备件零写入，实例没起，核验不该发起。
    const consentManager = makeManager()
    consentManager.up = vi.fn(async () => ({ ok: false, needsConsent: true, actions: ['推送 OpenCode 2'], detail: '缺启动备件' }))
    const ops1 = createRemoteInstanceOps({ store: makeStore([instance()]), manager: consentManager })
    const s1 = await ops1.handle({ op: 'up', id: 'user@h' })
    await waitJob(ops1, (s1.body as { jobId: string }).jobId)
    expect(consentManager.verifyAuth).not.toHaveBeenCalled()
    // 启动失败：同样零核验。
    const failManager = makeManager()
    failManager.up = vi.fn(async () => ({ ok: false, detail: '隧道端口被占' }))
    const ops2 = createRemoteInstanceOps({ store: makeStore([instance()]), manager: failManager })
    const s2 = await ops2.handle({ op: 'up', id: 'user@h' })
    const job2 = await waitJob(ops2, (s2.body as { jobId: string }).jobId)
    expect(failManager.verifyAuth).not.toHaveBeenCalled()
    // 失败路径不带 verify 字段——面板按 up 自己的 ok:false 渲染。
    expect((job2.result as { verify?: unknown }).verify).toBeUndefined()
  })

  it('op:job streams the instance log tail (the operation console feed)', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'up', id: 'user@h' })
    const jobId = (started.body as { jobId: string }).jobId
    // up 现在带健康后的只读核验挂接（≥两个 await），job 不再在同 tick 落地——
    // 等 settle 后再取最后一次轮询的 logTail（终态那次也带 logTail）。
    const job = await waitJob(ops, jobId)
    expect(job.state).toBe('done')
    const reply = await ops.handle({ op: 'job', jobId })
    const body = reply.body as { job: { state: string }; logTail?: string[] }
    expect(body.logTail).toEqual(['line 1', 'line 2'])
  })

  it('defaults exposes the channel-latest pack (or its honest error)', async () => {
    const ok = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: async () => ({ ok: true, pack: { version: '2.5.0', tag: 'ocrc-openchamber-pack-2.5.0' } }),
      latestEngine: async () => ({ ok: false, error: 'not under test here' }),
    })
    const body = (await ok.handle({ op: 'defaults' })).body as { latestPack: { version?: string; error?: string } }
    expect(body.latestPack).toEqual({ version: '2.5.0' })

    const down = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: async () => ({ ok: false, error: 'HTTP 403' }),
      latestEngine: async () => ({ ok: false, error: 'not under test here' }),
    })
    const body2 = (await down.handle({ op: 'defaults' })).body as { latestPack: { version?: string; error?: string } }
    expect(body2.latestPack).toEqual({ error: 'HTTP 403' })
  })

  it('defaults 的两个渠道探测并发起（串行最坏 2×15s 会顶穿宿主代理 20s 请求预算）', async () => {
    const events: string[] = []
    const slow = (name: string) => async () => {
      events.push(`start:${name}`)
      await new Promise((r) => setTimeout(r, 30))
      events.push(`end:${name}`)
      return { ok: false, error: name } as const
    }
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: slow('pack'),
      latestEngine: slow('engine'),
    })
    const body = (await ops.handle({ op: 'defaults' })).body as { latestPack: { error: string } }
    expect(body.latestPack.error).toBe('pack')
    // 两个 start 都在任何 end 之前 = 并发（串行实现会得到 pack 完整跑完再起 engine）
    expect(events.indexOf('end:pack')).toBeGreaterThan(events.indexOf('start:engine'))
    expect(events[0]).toBe('start:pack')
    expect(events[1]).toBe('start:engine')
  })

  it('defaults also exposes the engine channel-latest (裁决之二：面板要能说"OpenCode 可升级")', async () => {
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestEngine: async () => ({ ok: true, version: '2.1.4' }),
    })
    const body = (await ops.handle({ op: 'defaults' })).body as { engineLatest?: { version?: string; error?: string } }
    expect(body.engineLatest).toEqual({ version: '2.1.4' })

    const down = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestEngine: async () => ({ ok: false, error: 'registry unreachable' }),
    })
    const body2 = (await down.handle({ op: 'defaults' })).body as { engineLatest?: { version?: string; error?: string } }
    expect(body2.engineLatest).toEqual({ error: 'registry unreachable' })
  })

  it('config sync ops are jobs and never imply deletions', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })

    const diff = await ops.handle({ op: 'configdiff', id: 'user@h' })
    expect(diff.status).toBe(202)
    const diffJob = await waitJob(ops, (diff.body as { jobId: string }).jobId)
    expect(diffJob.state).toBe('done')
    expect((diffJob.result as { plan: { files: string[] } }).plan.files).toContain('skill/a.md')

    // No `deletes` in the payload must reach the manager as "delete nothing",
    // not as "delete everything the diff found".
    const started = await ops.handle({ op: 'syncconfig', id: 'user@h' })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.syncConfig).toHaveBeenCalledWith('user@h', { deletes: undefined, keyDeletes: undefined, only: undefined, dryRun: false })

    const explicit = await ops.handle({ op: 'syncconfig', id: 'user@h', payload: { deletes: ['agent/old.md'], only: ['skills/a'], dryRun: true } })
    await waitJob(ops, (explicit.body as { jobId: string }).jobId)
    expect(manager.syncConfig).toHaveBeenLastCalledWith('user@h', { deletes: ['agent/old.md'], keyDeletes: undefined, only: ['skills/a'], dryRun: true })

    expect((await ops.handle({ op: 'syncconfig', id: 'user@h', payload: { deletes: [1] as never } })).status).toBe(400)
    expect((await ops.handle({ op: 'syncauth', id: 'missing' })).status).toBe(404)
  })

  it('pullfiles is a job that forwards paths and dryRun', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'pullfiles', id: 'missing', payload: { paths: ['AGENTS.md'] } })).status).toBe(404)
    expect((await ops.handle({ op: 'pullfiles', id: 'user@h', payload: { paths: [42] as never } })).status).toBe(400)
    const started = await ops.handle({ op: 'pullfiles', id: 'user@h', payload: { paths: ['command/tokenscope.md'], dryRun: true } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(manager.pullFiles).toHaveBeenCalledWith('user@h', { paths: ['command/tokenscope.md'], dryRun: true })
  })

  it('ignoreadd/ignoreremove edit the per-instance table through sanitize', async () => {
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager: makeManager() })
    expect((await ops.handle({ op: 'ignoreadd', id: 'missing', payload: { pattern: 'x' } })).status).toBe(404)
    expect((await ops.handle({ op: 'ignoreadd', id: 'user@h', payload: { pattern: '  ' } })).status).toBe(400)

    const added = await ops.handle({ op: 'ignoreadd', id: 'user@h', payload: { pattern: 'skills/big/**' } })
    expect(added.status).toBe(200)
    // `foo/**` folds to the directory rule — the panel never sees the raw form back.
    expect((added.body as { ignorePaths: string[] }).ignorePaths).toContain('skills/big/')

    const removed = await ops.handle({ op: 'ignoreremove', id: 'user@h', payload: { pattern: 'skills/big/' } })
    expect((removed.body as { ignorePaths: string[] }).ignorePaths).not.toContain('skills/big/')
    // removing the last pattern leaves an explicit empty table (not the seed back)
    for (const seed of [...(store.get('user@h')?.ignorePaths ?? [])]) {
      await ops.handle({ op: 'ignoreremove', id: 'user@h', payload: { pattern: seed } })
    }
    expect(store.get('user@h')?.ignorePaths).toEqual([])
  })

  it('unknown op and unknown ids are explicit', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore(), manager: makeManager() })
    expect((await ops.handle({ op: 'nope' } as never)).status).toBe(400)
    expect((await ops.handle({ op: 'status', id: 'missing' })).status).toBe(404)
    expect((await ops.handle({ op: 'job', jobId: 'missing' })).status).toBe(404)
  })

  it('pairlink is a job that hands the link back', async () => {    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'pairlink', id: 'missing' })).status).toBe(404)
    const started = await ops.handle({ op: 'pairlink', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, link: expect.stringContaining('openchamber://connect') })
    expect(manager.pairLink).toHaveBeenCalledWith('user@h', {})
  })

  it('pairlink passes the named LAN address + sudo password through, type-checks both', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const bad = await ops.handle({ op: 'pairlink', id: 'user@h', payload: { address: 42 } } as never)
    expect(bad.status).toBe(400)
    const started = await ops.handle({ op: 'pairlink', id: 'user@h', payload: { address: ' 192.168.26.101 ', sudoPassword: 'pw' } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.pairLink).toHaveBeenCalledWith('user@h', { address: '192.168.26.101', sudoPassword: 'pw' })
  })

  it('laninfo is a job that returns the address menu', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'laninfo', id: 'missing' })).status).toBe(404)
    const started = await ops.handle({ op: 'laninfo', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, addresses: ['192.168.26.101', '192.168.22.202'] })
    expect(manager.lanInfo).toHaveBeenCalledWith('user@h')
  })

  it('sshidentities（密钥快选）：返回注入的枚举候选 + 合并档案里的最近使用路径（密钥内容零过境）', async () => {
    const store = makeStore([
      instance({ id: 'demo@26', host: '192.168.26.101', user: 'demo', sshKeyPath: 'D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519' }),
      instance({ id: 'demo@26-old', host: '192.168.26.101', user: 'demo', sshKeyPath: 'D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519' }),
    ])
    const ops = createRemoteInstanceOps({
      store, manager: makeManager(),
      sshIdentities: () => ({
        candidates: [
          { kind: 'key', value: 'C:/keys/demo_key', label: 'demo_key（有 .pub）', hasPub: true },
          { kind: 'alias', value: 'V93000VM', label: 'V93000VM（别名·自带 IdentityFile）', hostName: '192.168.26.101', user: 'demo', identityFile: 'D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519', identitiesOnly: true },
        ],
      }),
    })
    const reply = await ops.handle({ op: 'sshidentities' })
    expect(reply.status).toBe(200)
    const body = reply.body as { candidates: Array<{ kind: string; value: string; label: string }> }
    expect(body.candidates.some((c) => c.kind === 'alias' && c.value === 'V93000VM')).toBe(true)
    // 最近使用：两条档案同路径去重成一条；与枚举候选不重复
    const recent = body.candidates.filter((c) => c.label.includes('最近使用'))
    expect(recent).toHaveLength(1)
    expect(recent[0].value).toBe('D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519')
    expect(body.candidates.filter((c) => c.value === recent[0].value)).toHaveLength(1)
  })

  it('sshidentities 枚举失败降级如实透传（error 字段原样给面板的手输提示）', async () => {
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      sshIdentities: () => ({ candidates: [], error: '读不了 <home>/.ssh（不存在或不可读）' }),
    })
    const reply = await ops.handle({ op: 'sshidentities' })
    expect(reply.status).toBe(200)
    expect((reply.body as { error?: string }).error).toContain('读不了')
  })

  it('lanclose passes the sudo password through and rejects non-strings', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'lanclose', id: 'missing' })).status).toBe(404)
    const bad = await ops.handle({ op: 'lanclose', id: 'user@h', payload: { sudoPassword: 42 } } as never)
    expect(bad.status).toBe(400)
    const started = await ops.handle({ op: 'lanclose', id: 'user@h', payload: { sudoPassword: 'pw' } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, changed: true })
    expect(manager.closeLanPort).toHaveBeenCalledWith('user@h', { sudoPassword: 'pw' })
  })

  /**
   * The switch used to fall through to a bare 400, so an op added to the union
   * but never to the switch answered "unknown op" — a feature that looks shipped
   * and does nothing. The `never` assignment in the handler catches that at
   * compile time; this catches a case that exists but is unreachable, and keeps
   * the op list honest for the next person adding one.
   */
  it('every op in the union has a live case', async () => {
    const everyOp: Record<RemoteInstanceOp['op'], true> = {
      list: true, add: true, patch: true, plan: true, apply: true, upgrade: true, up: true, down: true, probe: true,
      status: true, logs: true, peerlog: true, url: true, defaults: true, uipassword: true,
      configdiff: true, syncconfig: true, pullfiles: true, ignoreadd: true, ignoreremove: true, syncauth: true, pairlink: true,
      laninfo: true, lanclose: true, sshidentities: true,
      delete: true, job: true,
    }
    const ops = createRemoteInstanceOps({
      store: makeStore([instance()]), manager: makeManager(),
      latestPack: async () => ({ ok: false, error: 'tests do not touch the network' }),
      latestEngine: async () => ({ ok: false, error: 'tests do not touch the network' }),
      // 密钥快选枚举注入桩：这条遍历会真调每个 op——默认实现会读本机真 ~/.ssh，
      // 测试绝不碰（与 latestPack/latestEngine 同一注入纪律）。
      sshIdentities: () => ({ candidates: [] }),
    })
    for (const name of Object.keys(everyOp) as Array<RemoteInstanceOp['op']>) {
      const reply = await ops.handle({ op: name } as never)
      const body = JSON.stringify(reply.body ?? {})
      expect(`${name}: ${body}`).not.toContain('unknown op')
    }
  })
})
