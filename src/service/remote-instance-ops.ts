/**
 * Remote-instance operations for the extension service.
 *
 * The service is the only long-lived OCRC process on the control side, so it
 * owns the manager directly (no :4099 hop). Long operations (`plan`, `apply`,
 * `up`, `down`, `probe`) return a job id: openchamber's host proxy gives each
 * service request 20 seconds, while provisioning easily takes minutes. The
 * panel polls `{op:'job', jobId}` and gets the final result.
 */
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { basename } from 'node:path'
import {
  DEFAULT_APP_VERSION, DEFAULT_IGNORE_PATHS, DEFAULT_INSTANCE_PORT, DEFAULT_LOCAL_PORT, NODE_RUNTIME,
  enumerateSshIdentities, latestEngineVersion, latestPublishedPack, redactInstance, resolveEnginePin, sanitizeIgnorePaths,
  type InstanceStatus, type RemoteInstance, type RemoteInstanceManager, type RemoteInstancesStore,
  type SshIdentityList,
} from '../../../../src/remote-instance/index.js'
import { ocrcHome } from '../../../../src/utils/paths.js'

/**
 * The first control-side port nothing is listening on, starting at the default.
 * A record whose local port is already taken fails at `up` with an
 * `ExitOnForwardFailure` message; suggesting a free one up front is cheaper than
 * that error. Bounded to a small window so a machine with many busy ports still
 * answers instead of scanning 65k.
 */
export async function firstFreeLocalPort(from = DEFAULT_LOCAL_PORT, window = 40): Promise<number> {
  for (let port = from; port < from + window; port += 1) {
    if (!(await isPortListening(port))) return port
  }
  return from
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    const done = (listening: boolean) => {
      socket.destroy()
      resolve(listening)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(700, () => done(false))
  })
}

export type RemoteInstanceOp =
  | { op: 'list' }
  | { op: 'add'; payload: Partial<RemoteInstance> & { host: string } }
  | { op: 'patch'; id: string; payload: Partial<RemoteInstance> }
  | { op: 'plan'; id: string }
  | { op: 'apply'; id: string; payload?: { confirm?: boolean; force?: boolean } }
  /** 升级到渠道最新（payload.to 钉死指定版本）；写被控端，面板必须先确认。 */
  | { op: 'upgrade'; id: string; payload?: { to?: string; keepOld?: boolean } }
  /** 启动/复用。缺备件时桥端会自动先走 apply 同款推送——那一步要写被控端，
   *  payload.confirm === true 是面板对该写动作的显式同意（同 apply 的握手）；
   *  未确认且缺备件时 job 结果带 needsConsent + actions，由面板引导先「安装」。 */
  | { op: 'up'; id: string; payload?: { confirm?: boolean } }
  | { op: 'down'; id: string }
  | { op: 'probe'; id: string }
  | { op: 'status'; id: string }
  | { op: 'logs'; id: string; tail?: number }
  /** D3: the peer-side logs (our serve redirect + the instance's own). A job: two
   *  ssh round trips on a slow peer. */
  | { op: 'peerlog'; id: string; lines?: number }
  | { op: 'url'; id: string }
  /** Suggest ports for a **new** record: the control-side local port is probed
   *  for real (we can see it), and the peer's instance port gets a default plus
   *  whatever the peer itself says about that port (see `plan`). */
  | { op: 'defaults' }
  /** D4: the instance's UI password, so the panel can show/copy it for the
   *  browser-open path. Same trust domain as `ocrc remote connect`, which has
   *  always printed it. */
  | { op: 'uipassword'; id: string }
  /** C1/C5: local-vs-peer config diff (both directions) + what one sync would do. */
  | { op: 'configdiff'; id: string }
  /** C1–C4: push the whitelisted config. A job: two ssh round trips plus a tar
   *  stream, and the peer may be slow. `deletes` are peer-only files the user
   *  explicitly chose — never implied by the diff. `only` narrows the push to
   *  the tree's checkbox selection (file paths exact, directory paths cover). */
  | { op: 'syncconfig'; id: string; payload?: { deletes?: string[]; keyDeletes?: string[]; only?: string[]; dryRun?: boolean } }
  /** 0.11 pull (peer → control side): peerOnly paths land zero-conflict;
   *  「两边不同」 paths overwrite after a snapshot. A job (ssh + tar stream). */
  | { op: 'pullfiles'; id: string; payload?: { paths?: string[]; dryRun?: boolean } }
  /** 0.11 ignore table: add/remove one pattern for this instance (immediate —
   *  store write, no ssh). The diff/push/pull caliber follows it at once. */
  | { op: 'ignoreadd'; id: string; payload: { pattern: string } }
  | { op: 'ignoreremove'; id: string; payload: { pattern: string } }
  /** C3: copy provider credentials (`auth.json`) — stdin, 0600, never echoed. */
  | { op: 'syncauth'; id: string }
  /** Ask the peer's own openchamber for a pairing link. A job, not a plain
   *  request: it ensures the `-L` for the link's URL, re-establishes the egress
   *  leg and starts monitoring, each of which is an ssh round trip — together
   *  they outlive the host proxy's 20 s budget. `address`（0.11.2）点名的 LAN
   *  直连候选；`sudoPassword` 只在本请求内存里走一遍，绝不落盘。
   *  回 `{ needsSudo: true, backend }` 时面板收密码重试。 */
  | { op: 'pairlink'; id: string; payload?: { address?: string; sudoPassword?: string } }
  /** 0.11.2 配对区地址菜单：对端全部地址 + 逐地址可达实测 + 防火墙真相。
   *  A job（两次 ssh + 逐地址 TCP 探测）。选哪个地址是用户的事，这里只列菜单。 */
  | { op: 'laninfo'; id: string }
  /** 0.11.3：收回此前为实例端口开的防火墙规则（bind 拨回 loopback 的收尾）。
   *  A job（探测 + sudo + 复测）；缺 sudo 回 needsSudo，同 pairlink 握手。 */
  | { op: 'lanclose'; id: string; payload?: { sudoPassword?: string } }
  /** 密钥快选（2026-12-25）：本机 ssh 身份材料元数据（私钥候选 + ~/.ssh/config
   *  别名块）。只读、零密钥内容——返回的是路径/别名/字段名，不是材料本身。 */
  | { op: 'sshidentities' }
  | { op: 'delete'; id: string }
  | { op: 'job'; jobId: string }

export interface OpsReply {
  status: number
  body: unknown
}

/**
 * The closed-set fields are checked here, not in the store. A typo
 * (`sshAuth: "Password"`, `egress: "directt"`) would otherwise be stored as-is
 * and read back as `undefined` by the arg builders, i.e. silently **key** mode
 * or **auto** policy — the user would see a "Permission denied" or an
 * unexpected detour and have nothing pointing at the cause.
 */
export function validateInstancePayload(payload: Partial<RemoteInstance> | undefined): string | undefined {
  const auth = payload?.sshAuth
  if (auth !== undefined && auth !== null && auth !== 'key' && auth !== 'password') {
    return `登录方式不合法：${String(auth)}（只接受 key / password）`
  }
  const egress = payload?.egress
  if (egress !== undefined && egress !== null && egress !== 'auto' && egress !== 'relay' && egress !== 'direct') {
    return `联网方式不合法：${String(egress)}（只接受 auto / relay / direct）`
  }
  const provision = payload?.provision
  if (provision !== undefined && provision !== null && provision !== 'push' && provision !== 'reuse') {
    return `安装方式不合法：${String(provision)}（只接受 push / reuse）`
  }
  const bind = payload?.bind
  if (bind !== undefined && bind !== null && bind !== 'loopback' && bind !== 'lan') {
    return `访问范围不合法：${String(bind)}（只接受 loopback / lan）`
  }
  // 密钥快选两字段：只核型（字符串或空 = 恢复默认身份）；路径内容/别名存在性
  // 由 ssh/枚举层如实报错，这里不越权杜撰。
  const keyPath = payload?.sshKeyPath
  if (keyPath !== undefined && keyPath !== null && typeof keyPath !== 'string') {
    return '密钥路径不合法：需要字符串（空串 = 恢复默认身份）'
  }
  const alias = payload?.sshAlias
  if (alias !== undefined && alias !== null && typeof alias !== 'string') {
    return 'ssh 别名不合法：需要字符串（空串 = 恢复默认身份）'
  }
  return undefined
}

interface Job {
  state: 'running' | 'done' | 'error'
  result?: unknown
  error?: string
  startedAt: number
  /** Which instance this job operates on — `op:job` uses it to stream that
   *  instance's control-side log tail while the job runs (the operation console). */
  instanceId?: string
}

/**
 * verifyAuth（只读复核，规格 2026-12-25「后续接入」）的载荷形状：凭据六态 +
 * provider 定义面。服务层只透传，不解释、不重试、不补推——verifyAuth 本身
 * 无写路径，refused 时零 SSH、零引擎请求。
 */
type VerifyAuthPayload = Awaited<ReturnType<RemoteInstanceManager['verifyAuth']>>

/**
 * up 健康后只读核验的降级出口（verifyAuth 抛错/超时逃逸到这一层时）：合成
 * `unknown` 六态 + provider unknown。这是**信息性**载荷——up 的成败只归
 * manager.up 自己，核验没跑成绝不把启动变成失败（面板按 unknown 渲染
 * 「证据不可得——稍后重跑 verify-auth」的信息行，不出错误横幅）。
 */
function verifyUnavailable(message: string): VerifyAuthPayload {
  return {
    ok: false,
    credentialState: 'unknown',
    effective: [],
    failed: [],
    pending: [],
    skippedOauth: [],
    detail: `启动后的只读核验未完成：${message}——稍后可重跑 verify-auth`,
    provider: { state: 'unknown', checks: [], detail: '证据不可得——稍后重跑 verify-auth' },
  }
}

export interface RemoteInstanceOps {
  handle(op: RemoteInstanceOp): Promise<OpsReply>
  dispose(): void
}

const withStatus = (manager: RemoteInstanceManager) => (i: RemoteInstance) => ({
  ...redactInstance(i),
  status: manager.status(i.id) ?? null,
})

export function createRemoteInstanceOps({
  store,
  manager,
  jobTtlMs = 10 * 60_000,
  latestPack = () => latestPublishedPack(),
  latestEngine = () => latestEngineVersion(),
  sshIdentities = () => enumerateSshIdentities(ocrcHome()),
}: {
  store: RemoteInstancesStore
  manager: RemoteInstanceManager
  jobTtlMs?: number
  /** Injectable so tests never touch the network; production uses the registry. */
  latestPack?: () => Promise<{ ok: true; pack: { version: string; tag: string } } | { ok: false; error: string }>
  latestEngine?: () => Promise<{ ok: true; version: string } | { ok: false; error: string }>
  /** 密钥快选的枚举注入点：默认读本机 HOME（ocrcHome 不改写环境）；测试给假
   *  HOME 夹具或纯桩，绝不碰真 ~/.ssh。 */
  sshIdentities?: () => SshIdentityList
}): RemoteInstanceOps {
  const jobs = new Map<string, Job>()

  const prune = () => {
    const cutoff = Date.now() - jobTtlMs
    for (const [id, job] of jobs) {
      if (job.state !== 'running' && job.startedAt < cutoff) jobs.delete(id)
    }
    // Hard cap: a stuck panel must not grow this map without bound.
    if (jobs.size > 100) {
      for (const id of jobs.keys()) {
        if (jobs.size <= 100) break
        if (jobs.get(id)?.state !== 'running') jobs.delete(id)
      }
    }
  }

  const start = (fn: () => Promise<unknown>, instanceId?: string): OpsReply => {
    prune()
    const jobId = randomUUID()
    const job: Job = { state: 'running', startedAt: Date.now(), instanceId }
    jobs.set(jobId, job)
    void fn()
      .then((result) => {
        job.state = 'done'
        job.result = result
      })
      .catch((err: unknown) => {
        job.state = 'error'
        job.error = (err as Error).message
      })
    return { status: 202, body: { jobId } }
  }

  const statusFor = (id: string): InstanceStatus | undefined => manager.status(id)

  return {
    async handle(op) {
      // 终审R5#16：CLI 写盘的闭集字段（--enabled/--bind/--egress 等）对运行中的
      // service 要可见——每个请求进来先 re-read store（store.reload 自身会保护未落盘
      // 的本地改动：pending 时跳过）。
      try { store.reload() } catch { /* best effort */ }
      switch (op.op) {
        case 'list':
          return { status: 200, body: { instances: store.list().map(withStatus(manager)) } }

        case 'add': {
          const body = op.payload
          if (!body?.host || typeof body.host !== 'string') return { status: 400, body: { error: '需要主机地址' } }
          for (const [key, value] of [['port', body.port], ['instancePort', body.instancePort], ['localPort', body.localPort]] as const) {
            if (value != null && (!Number.isFinite(value) || value < 1 || value > 65535)) {
              return { status: 400, body: { error: `${key} 不是合法端口` } }
            }
          }
          const authError = validateInstancePayload(body)
          if (authError) return { status: 400, body: { error: authError } }
          const saved = store.upsert({ ...body, host: body.host })
          return { status: 200, body: { instance: { ...redactInstance(saved), status: statusFor(saved.id) ?? null } } }
        }

        case 'patch': {
          const authError = validateInstancePayload(op.payload)
          if (authError) return { status: 400, body: { error: authError } }
          const updated = store.update(op.id, op.payload)
          if (!updated) return { status: 404, body: { error: '没有这台服务器' } }
          return { status: 200, body: { instance: { ...redactInstance(updated), status: statusFor(updated.id) ?? null } } }
        }

        case 'delete': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          await manager.down(op.id).catch(() => { /* stop failures must not block deleting the record */ })
          store.remove(op.id)
          return { status: 200, body: { ok: true } }
        }

        case 'plan': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: '没有这台服务器' } }
          if (inst.enabled === false) return { status: 409, body: { error: `实例已停用——先运行 ocrc remote set ${op.id} --enabled true 启用，再检查` } }
          return start(() => manager.plan(op.id), op.id)
        }

        case 'apply': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: '没有这台服务器' } }
          if (inst.enabled === false) return { status: 409, body: { error: `实例已停用——先运行 ocrc remote set ${op.id} --enabled true 启用，再安装` } }
          if (op.payload?.confirm !== true) {
            return { status: 409, body: { error: '写远程机器需要一次显式确认（confirm:true）', dryRun: true } }
          }
          return start(() => manager.apply(op.id, { force: op.payload?.force === true }))
        }

        case 'upgrade': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: '没有这台服务器' } }
          if (inst.enabled === false) return { status: 409, body: { error: `实例已停用——先运行 ocrc remote set ${op.id} --enabled true 启用，再升级` } }
          const to = typeof op.payload?.to === 'string' ? op.payload.to.trim() : ''
          if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
            return { status: 400, body: { error: `to 不合法：${to}（要 x.y.z）` } }
          }
          // Same write-to-the-peer semantics as `apply`, so the same job pattern
          // (and the same "the panel must say it is writing" rule).
          // keepOld：面板侧显式保留旧版本槽位（默认升级成功后自动清尾）。
          return start(() => manager.upgrade(op.id, {
            ...(to ? { to } : {}),
            ...(op.payload?.keepOld === true ? { keepOld: true } : {}),
          }), op.id)
        }

        case 'up': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: '没有这台服务器' } }
          if (inst.enabled === false) return { status: 409, body: { error: `实例已停用——先运行 ocrc remote set ${op.id} --enabled true 启用，再启动` } }
          // confirm === true：面板对「自动备货要写被控端」的显式同意（up 本身
          // 不写；写只发生在桥端的自动 provision 步骤）。未确认时桥端缺备件会
          // 回 needsConsent——job 结果照常落到前端，由面板引导先「安装」。
          return start(async () => {
            const up = await manager.up(op.id, op.payload?.confirm === true ? { yes: true } : {})
            // 没起来（缺备件 needsConsent / 启动失败）就没有可核验的运行目标：
            // verifyAuth 零调用——零 SSH、零引擎请求（不是失败路径，面板按 up
            // 自己的结果渲染）。
            if (up.needsConsent === true || up.ok === false) return up
            // 健康后的只读核验（规格 2026-12-25「后续接入」）：verifyAuth 无写
            // 路径、不重试不补推；它内部已把 SSH 超时归并为 unknown 六态，这里
            // 再兜一层——任何抛错都降级为信息性 `verify` 载荷透传给面板，绝不
            // 反过来把 up 变 fatal。
            try {
              const verify = await manager.verifyAuth(op.id)
              return { ...up, verify }
            } catch (err) {
              return { ...up, verify: verifyUnavailable((err as Error).message) }
            }
          }, op.id)
        }

        case 'down':
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          return start(() => manager.down(op.id), op.id)

        case 'probe':
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          return start(() => manager.probe(op.id), op.id)

        case 'status': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          const status = statusFor(op.id)
          if (!status) return { status: 404, body: { error: '没有这台服务器' } }
          // In-memory state is not enough: the desktop shell owns the UI tunnel
          // in this deployment, so only a live probe can say "online".
          const live = await manager.probe(op.id)
          // 终审R6#2：enabled=false 是配置事实，先于实测——即使 probe 返回 online，
          // 停用实例也保持「已停用」，不把状态改回 online/offline。
          if (status.state === 'disabled') {
            return { status: 200, body: { status: { ...status, detail: live.detail ?? status.detail } } }
          }
          if (live.online) {
            return {
              status: 200,
              body: {
                status: {
                  ...status,
                  state: 'online',
                  detail: live.version ? `OpenChamber ${live.version}（实测）` : (live.detail ?? status.detail),
                },
              },
            }
          }
          return {
            status: 200,
            body: {
              status: {
                ...status,
                state: status.state === 'online' ? 'offline' : status.state,
                detail: live.detail ?? status.detail,
              },
            },
          }
        }

        case 'logs': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          const lines = manager.logs(op.id)
          const tail = Number(op.tail ?? 100)
          return { status: 200, body: { lines: Number.isFinite(tail) && tail > 0 ? lines.slice(-tail) : lines } }
        }

        case 'peerlog': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          return start(() => manager.peerLogs(op.id, { lines: op.lines }), op.id)
        }

        case 'url': {
          const instance = store.get(op.id)
          if (!instance) return { status: 404, body: { error: '没有这台服务器' } }
          return {
            status: 200,
            body: { url: `http://127.0.0.1:${instance.localPort}`, online: manager.status(op.id)?.state === 'online' },
          }
        }

        case 'pairlink': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          for (const field of ['address', 'sudoPassword'] as const) {
            const v = op.payload?.[field]
            if (v !== undefined && typeof v !== 'string') {
              return { status: 400, body: { error: `${field} must be a string` } }
            }
          }
          const address = op.payload?.address?.trim()
          const sudoPassword = op.payload?.sudoPassword
          return start(() => manager.pairLink(op.id, {
            ...(address ? { address } : {}),
            ...(sudoPassword ? { sudoPassword } : {}),
          }), op.id)
        }

        case 'laninfo': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          return start(() => manager.lanInfo(op.id), op.id)
        }

        case 'lanclose': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          const pw = op.payload?.sudoPassword
          if (pw !== undefined && typeof pw !== 'string') {
            return { status: 400, body: { error: 'sudoPassword must be a string' } }
          }
          return start(() => manager.closeLanPort(op.id, pw ? { sudoPassword: pw } : {}), op.id)
        }

        case 'defaults': {
          const localPort = await firstFreeLocalPort()
          // 渠道最新（add 表单的默认 pin 与「可升级」徽章都从这里来）。查不到就
          // 原样带 error，面板写「未知」而不是猜。
          // 两个探测并发：各带 15s 上限，串行最坏 30s 会顶穿宿主代理 20s 的
          // 请求预算（控制端离线时 add 表单的 defaults 就是这么死的）。
          const [latest, engineLatest] = await Promise.all([latestPack(), latestEngine()])
          return {
            status: 200,
            body: {
              localPort,
              instancePort: DEFAULT_INSTANCE_PORT,
              appVersion: DEFAULT_APP_VERSION,
              latestPack: latest.ok ? { version: latest.pack.version } : { error: latest.error },
              // add 表单的默认 pin 走同一条推导链（跟随控制机自己的引擎），
              // 不再是会过期的写死常量——面板与 CLI 的默认值得一致。
              enginePin: resolveEnginePin(),
              engineLatest: engineLatest.ok ? { version: engineLatest.version } : { error: engineLatest.error },
              nodeRuntime: NODE_RUNTIME.version,
              // Two records must not share the control-side forward port, so the
              // suggestion also avoids what the store already claims.
              taken: store.list().map((i) => i.localPort),
            },
          }
        }

        case 'uipassword': {
          const instance = store.get(op.id)
          if (!instance) return { status: 404, body: { error: '没有这台服务器' } }
          if (!instance.uiPassword) return { status: 404, body: { error: '这台服务器没有界面密码' } }
          return { status: 200, body: { uiPassword: instance.uiPassword, url: `http://127.0.0.1:${instance.localPort}` } }
        }

        case 'configdiff': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          return start(() => manager.configDiff(op.id), op.id)
        }

        case 'syncconfig': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          for (const field of ['deletes', 'keyDeletes', 'only'] as const) {
            const value = op.payload?.[field]
            if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))) {
              return { status: 400, body: { error: `${field} must be a string[]` } }
            }
          }
          return start(() => manager.syncConfig(op.id, {
            deletes: op.payload?.deletes,
            keyDeletes: op.payload?.keyDeletes,
            only: op.payload?.only,
            dryRun: op.payload?.dryRun === true,
          }), op.id)
        }

        case 'pullfiles': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          const paths = op.payload?.paths
          if (paths !== undefined && (!Array.isArray(paths) || paths.some((v) => typeof v !== 'string'))) {
            return { status: 400, body: { error: 'paths must be a string[]' } }
          }
          return start(() => manager.pullFiles(op.id, {
            paths,
            dryRun: op.payload?.dryRun === true,
          }), op.id)
        }

        case 'ignoreadd':
        case 'ignoreremove': {
          const instance = store.get(op.id)
          if (!instance) return { status: 404, body: { error: '没有这台服务器' } }
          const pattern = op.payload?.pattern
          if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 256) {
            return { status: 400, body: { error: 'pattern 必须是 1–256 字符' } }
          }
          // sanitize is the single grammar gate: what it drops never enters the table.
          const current = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS]
          const next = op.op === 'ignoreadd'
            ? sanitizeIgnorePaths([...current, pattern.trim()])
            : current.filter((p) => p !== pattern.trim())
          store.update(op.id, { ignorePaths: next })
          return { status: 200, body: { ignorePaths: next } }
        }

        case 'syncauth': {
          if (!store.get(op.id)) return { status: 404, body: { error: '没有这台服务器' } }
          return start(() => manager.syncAuth(op.id), op.id)
        }

        case 'job': {
          const job = jobs.get(op.jobId)
          if (!job) return { status: 404, body: { error: '没有这台服务器' } }
          return {
            status: 200,
            body: {
              job: { state: job.state, result: job.result, error: job.error, startedAt: job.startedAt },
              // The operation console stream: the instance's control-side log while
              // the job runs (and once more on the final poll). This is the same
              // log `op:logs` serves — milestones the manager itself wrote, never
              // raw ssh output.
              logTail: job.instanceId ? manager.logs(job.instanceId).slice(-120) : undefined,
            },
          }
        }

        case 'sshidentities': {
          const list = sshIdentities()
          // 最近使用路径（手输一等公民的辅助记忆）：既有实例档案里的 sshKeyPath
          // 去重后附在候选尾部——从档案读，零新增存储，密钥内容照旧不出进程。
          const recent = [...new Set(store.list().map((i) => (i.sshKeyPath ?? '').trim()).filter(Boolean))]
            .filter((p) => !list.candidates.some((c) => c.value === p))
            .map((p) => ({ kind: 'key' as const, value: p, label: `${basename(p)}（最近使用）` }))
          return { status: 200, body: { ...list, candidates: [...list.candidates, ...recent] } }
        }

        default: {
          // Compile-time exhaustiveness: every union member above has a case, so
          // `op` narrows to `never` here. Without this, a new op would silently
          // answer 400 and the panel would show "unknown op" for a feature that
          // looks implemented. The runtime test walks the same list.
          const exhaustive: never = op
          return { status: 400, body: { error: `unknown op: ${JSON.stringify(exhaustive)}` } }
        }
      }
    },

    dispose() {
      jobs.clear()
    },
  }
}
