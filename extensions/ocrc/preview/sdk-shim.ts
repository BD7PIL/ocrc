/**
 * 预览专用的 SDK 替身：真实包里除 `connectHost` 之外全部原样转发。
 *
 * 面板靠 `connectThemedHost()` 拿宿主，而真正的 `connectHost()` 要走宿主帧的
 * postMessage 握手——在本地预览里没有宿主，所以只换掉这一个函数，其余
 * （`applyHostReady`、kit 的 mount*）都是真的：预览里看到的就是线上那一套。
 *
 * 每个 op 都有固定应答（`scenarios.ts` 的 `opRoutes`），否则面板里那些卡片
 * 根本打不开，"看过每个组件"就无从谈起。
 */
import { makeHost, type FakeHost } from '../src/test/host-mock.js'
import { opRoutes, rows, theme, type PreviewRow } from './scenarios.js'

export * from '../node_modules/@openchamber/sdk/dist/index.js'

const params = new URLSearchParams(location.search)
const scenario = params.get('scenario') ?? 'mixed'
/** `scenario=error` 让 list 直接 502；`slow` 让它永远不答——首屏三张骨架卡
 *  只有把请求卡住才看得到（否则一闪而过，评审时抓不到）。 */
const listRoute = scenario === 'error'
  ? { status: 502, body: { error: '后台服务没有响应（连接被拒绝 127.0.0.1）' } }
  : { body: { instances: rows(scenario) } }
const host: FakeHost = makeHost({
  'POST /remote-instance': listRoute,
  ...opRoutes(),
})

/** `?scenario=upfail`：启动失败，用来验证"动作失败贴在卡片里"这条路径。 */
if (scenario === 'upfail') {
  const client = host.client as unknown as Record<string, unknown>
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    if (typeof request.body === 'string' && request.body.includes('"up"')) {
      return Promise.resolve({ status: 502, body: JSON.stringify({ error: '启动失败：远程机器上没有可用的运行时' }) })
    }
    return original(request)
  }
}

/** 宿主主题：ready 时按 `?theme=` 发给帧（与真宿主同一条路径）。 */
const originalOnReady = host.client.onReady
host.client.onReady = (listener) => originalOnReady((ctx) => listener({ ...ctx, theme: theme(params.get('theme')) }))

// 预览里这两个动作只记一笔：写剪贴板/开浏览器在无宿主环境没有意义。
const client = host.client as unknown as Record<string, unknown>
client.writeClipboard = async () => {}
client.openUrl = async () => {}

/** `?scenario=upgrade`：defaults 注入渠道最新 2.5.0 / 引擎渠道最新 2.1.4 ——
 *  看「可升级 2.5.0」「OpenCode 可升级 2.1.4」两枚徽章、主按钮仍是「启动」、
 *  升级入口在「···」菜单（升级到 2.5.0）与确认块（确认文案含「引擎将跟随渠道到 2.1.4」）。 */
if (scenario === 'upgrade') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    if (typeof request.body === 'string' && request.body.includes('"op":"defaults"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          localPort: 4614, instancePort: 2610, appVersion: '2.3.3', latestPack: { version: '2.5.0' },
          engineLatest: { version: '2.1.4' },
          enginePin: '2.0.27', nodeRuntime: '24.22.0', taken: [4610, 4612],
        }),
      })
    }
    // 终审R8#9：upgrade 场景的记录是 STOPPED（ubuntu@100.100.69.3，2612/4612，
    // 已装 OpenCode 2.0.27，复用已安装）——plan 必须与同一记录一致，49 号不再出现
    // 「OpenCode 2.0.27」与「版本不符合要求/候选 1.18.32/4610→2610」同屏矛盾。
    if (typeof request.body === 'string' && request.body.includes('"op":"plan"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          reachable: true,
          inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/home/ubuntu' },
          runtime: 'v24.22.0',
          app: '2.3.3',
          engine: { path: '/home/ubuntu/.ocrc/remote/engine/opencode', version: '2.0.27' },
          engineCandidates: [],
          actions: [
            '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
            '检查通过，可以直接启动',
            '启动实例：OpenChamber 监听 127.0.0.1:2612（OpenCode /home/ubuntu/.ocrc/remote/engine/opencode → 2.0.27）',
            '建转发：本机 127.0.0.1:4612 → 远程机器 127.0.0.1:2612（打开 http://127.0.0.1:4612）',
            '联网方式：直连（远程机器自己能出网）',
          ],
          url: 'http://127.0.0.1:4612',
          egress: { mode: 'auto', relay: false, reason: '远程机器自己能出网', probe: 'direct' },
          provision: 'reuse',
          tier: 'legacy-glibc217',
          peerPort: 'closed',
          latestPack: { version: '2.5.0' },
          auth: { sync: 'match', at: Date.parse('2026-12-22T10:00:00+08:00') },
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=job` / `jobfail`：'up' 走真 job 协议（202 + jobId + op:job 轮询带
 *  logTail 与状态迁移），用来看操作台——运行中的阶段轨道、日志流、成功收起 /
 *  失败保持。轮询第 3 次收尾。
 *  终审R6#13：按钮是「启动」→ 日志/状态迁移必须是启动 job（starting → online/error，
 *  2.3.3 保持不动），不再拿升级 job 的日志/checking/provisioning 冒充。 */
if (scenario === 'job' || scenario === 'jobfail') {
  let ticks = 0
  const fail = scenario === 'jobfail'
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"up"')) {
      return Promise.resolve({ status: 200, body: JSON.stringify({ jobId: 'job-preview' }) })
    }
    if (body.includes('"op":"job"')) {
      ticks += 1
      // 终审R10#6：失败分支绝不出现「实例在 :2612 就绪」——core 只在健康检查通过后
      // 产出就绪；失败分支只有健康检查未通过。
      const logTail = fail
        ? ['启动：检查 OpenCode v2 与运行时（都在位）']
        : ['启动：检查 OpenCode v2 与运行时（都在位）', '实例在 :2612 就绪'].slice(0, ticks)
      if (fail && ticks >= 3) {
        return Promise.resolve({ status: 200, body: JSON.stringify({ job: { state: 'error', error: '实例启动后健康检查未通过（日志：OpenCode 未响应）' }, logTail }) })
      }
      if (ticks >= 3) {
        return Promise.resolve({ status: 200, body: JSON.stringify({ job: { state: 'done', result: { ok: true, detail: '在线 http://127.0.0.1:4612（OpenChamber 2.3.3，OpenCode 2.0.27 @ /home/ubuntu/.ocrc/remote/engine/opencode）' } }, logTail }) })
      }
      return Promise.resolve({ status: 200, body: JSON.stringify({ job: { state: 'running' }, logTail }) })
    }
    // 阶段轨道的原料：启动 job 的状态跟着 tick 走（offline → starting → online/error）。
    // 终审R7#8：detail 随状态走，不沿用 STOPPED 的「已关闭自动重连」离线提示。
    if (body.includes('"op":"list"')) {
      const state = ticks === 0 ? 'offline' : ticks <= 2 ? 'starting' : (fail ? 'error' : 'online')
      const detail = state === 'starting' ? '正在启动实例（检查 OpenCode v2 与运行时）'
        : state === 'error' ? '启动失败——健康检查未通过'
          : state === 'online' ? '远程实例已就绪（转发由桌面应用持有）'
            : '远程实例没有响应——已关闭「自动重连」，不会自动重启'
      const withState = rows('upgrade').map((r) => ({ ...r, status: { ...(r.status as object), state, detail, app: '2.3.3' } }))
      return Promise.resolve({ status: 200, body: JSON.stringify({ instances: withState }) })
    }
    return original(request)
  }
}

/** `?scenario=jobdone`：一次轮询就 done（audit 的「结果 chip」截图用，避免时序竞态）。 */
if (scenario === 'jobdone') {
  let ticked = false
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"up"')) {
      return Promise.resolve({ status: 200, body: JSON.stringify({ jobId: 'job-done-preview' }) })
    }
    if (body.includes('"op":"job"')) {
      const logTail = ['启动：检查 OpenCode v2 与运行时（都在位）', '实例在 :2612 就绪']
      if (ticked) {
        return Promise.resolve({ status: 200, body: JSON.stringify({ job: { state: 'done', result: { ok: true, detail: '在线 http://127.0.0.1:4612（OpenChamber 2.3.3，OpenCode 2.0.27 @ /home/ubuntu/.ocrc/remote/engine/opencode）' } }, logTail }) })
      }
      ticked = true
      return Promise.resolve({ status: 200, body: JSON.stringify({ job: { state: 'running' }, logTail: logTail.slice(0, 1) }) })
    }
    if (body.includes('"op":"list"')) {
      const withState = rows('upgrade').map((r) => ({
        ...r,
        status: {
          ...(r.status as object),
          state: ticked ? 'online' : 'offline',
          detail: ticked ? '远程实例已就绪（转发由桌面应用持有）' : '远程实例没有响应——已关闭「自动重连」，不会自动重启',
          app: '2.3.3',
        },
      }))
      return Promise.resolve({ status: 200, body: JSON.stringify({ instances: withState }) })
    }
    return original(request)
  }
}

if (scenario === 'slow') client.serviceRequest = () => new Promise(() => { /* 永远不答 */ })

/** `?scenario=lanclose`（audit 38/39，H5§6.2#1）：bind=lan 记录改回 loopback 保存
 *  → 0.11.3 的「LAN 端口收尾」卡；lanclose 先回 needsSudo（ufw）→ 「没收回」横幅
 *  + sudo 密码框 +「收回端口规则」。patch 路由补上（opRoutes 没有它，编辑保存会
 *  404——收尾卡根本到不了）。 */
if (scenario === 'lanclose') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"patch"')) {
      return Promise.resolve({ status: 200, body: JSON.stringify({ ok: true, detail: '已保存' }) })
    }
    if (body.includes('"op":"lanclose"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          ok: false, changed: false, needsSudo: true, backend: 'ufw',
          detail: 'ufw 收回 2610/tcp 需要 sudo 密码（当前用户没有免密 sudo）',
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=lanufw`（audit 40，H5§6.2#3）：ufw + 已放行 + 免密——防火墙真相行
 *  的第二档文案（35 号只有 firewalld+closed+needed）。 */
if (scenario === 'lanufw') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"laninfo"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          ok: true, port: 2610, bind: 'lan', addresses: ['192.168.26.101', '192.168.22.202'],
          reachable: { '192.168.26.101': true, '192.168.22.202': true },
          firewall: { backend: 'ufw', portOpen: 'open', sudo: 'nopasswd' },
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=lannone`（audit 41，H5§6.2#3）：backend none（未识别到 firewalld/ufw）
 *  + 端口状态未知 + 免密——对端没有可识别防火墙时的文案。 */
if (scenario === 'lannone') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"laninfo"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          ok: true, port: 2610, bind: 'lan', addresses: ['192.168.26.101', '192.168.22.202'],
          reachable: { '192.168.26.101': true, '192.168.22.202': false },
          firewall: { backend: 'none', portOpen: 'unknown', sudo: 'nopasswd' },
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=pairfail`（audit 42，H5§6.2#2）：pairlink ok:false（非 needsSudo）
 *  → 「没拿到链接」warning 横幅——此前唯一没入镜的配对卡落点。 */
if (scenario === 'pairfail') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"pairlink"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          ok: false,
          detail: '本地转发 127.0.0.1:4612 起不来或远程机器不可达——先启动实例（配对链接要求它在跑）',
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=plandegraded`（audit 43，H5§6.2#5）：plan 的不可达分支——连不上
 *  远程机器（reachable:false + sshError + 空 actions）；没有 provision/latestPack/
 *  auth 字段（终审R6#11：注释与 core `!env` 早退同形，不再说渠道最新/凭据未定）。 */
if (scenario === 'plandegraded') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"plan"')) {
      // 不可达档与 core 契约（bridge plan 的 !env 早退）同形：reachable:false +
      // sshError + 空 engineCandidates + **空 actions**——FAIL 行只在 reuse 档出现，
      // 不可达档连 provision/latestPack/auth 都没有（终审R2#5 去掉产线不可能态）。
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          reachable: false,
          sshError: '登录 root@10.0.0.5:22 失败（密钥登录，不弹提示）',
          engineCandidates: [],
          actions: [],
          url: '',
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=planok`（评审二轮，audit 13）：plan 干净档——无 FAIL 行，安装键
 *  可点，13 号才能拍到「安装到远程机器 → 确认安装」的确认态（opRoutes 默认 plan
 *  带 FAIL 行，13 的第二步曾点在禁用键上，与 12 拍成同一张图）。 */
if (scenario === 'planok') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"plan"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          reachable: true,
          inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/root' },
          runtime: 'v24.22.0',
          app: '2.3.3',
          engine: { path: '/root/.ocrc/remote/engine/opencode', version: '2.0.27' },
          engineCandidates: [],
          // 与 core 的 push 档可达 plan 同形（bridge plan 的 provisionActions + 启动/建转发/
          // 联网行 + auth；FRESH_PUSH 记录 root@10.0.0.5，端口 2614/4614）：
          actions: [
            '运行时与 OpenChamber 都在位，推送会跳过',
            '启动实例：OpenChamber 监听 127.0.0.1:2614（OpenCode /root/.ocrc/remote/engine/opencode → 2.0.27）',
            '建转发：本机 127.0.0.1:4614 → 远程机器 127.0.0.1:2614（打开 http://127.0.0.1:4614）',
            '联网方式：经本机转发（远程机器出不了网）',
          ],
          url: 'http://127.0.0.1:4614',
          egress: { mode: 'auto', relay: true, reason: '远程机器出不了网', probe: 'none' },
          provision: 'push',
          tier: 'legacy-glibc217',
          peerPort: 'closed',
          // 终审R7#9：STOPPED 记录未在跑，core 不会返回 liveApp。
          latestPack: { version: '2.5.0' },
          auth: { sync: 'match', at: Date.parse('2026-12-22T10:00:00+08:00') },
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=reuseok`（终审R7#6，audit 55）：复用档干净 plan——不写远程机器，
 *  确认行是「确认检查」而不是写盘确认。 */
if (scenario === 'reuseok') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"plan"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          reachable: true,
          inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/root' },
          runtime: 'v24.22.0',
          app: '2.3.3',
          engine: { path: '/root/.ocrc/remote/engine/opencode', version: '2.0.27' },
          engineCandidates: [],
          actions: [
            '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
            '检查通过，可以直接启动',
            '启动实例：OpenChamber 监听 127.0.0.1:2614（OpenCode /root/.ocrc/remote/engine/opencode → 2.0.27）',
            '建转发：本机 127.0.0.1:4614 → 远程机器 127.0.0.1:2614（打开 http://127.0.0.1:4614）',
            '联网方式：经本机转发（远程机器出不了网）',
          ],
          url: 'http://127.0.0.1:4614',
          egress: { mode: 'auto', relay: true, reason: '远程机器出不了网', probe: 'none' },
          provision: 'reuse',
          tier: 'legacy-glibc217',
          peerPort: 'closed',
          latestPack: { version: '2.5.0' },
          auth: { sync: 'match', at: Date.parse('2026-12-22T10:00:00+08:00') },
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=upconsent`（audit 56，0ec0540c 面板补齐）：up 缺备件回 needsConsent——
 *  job 协议一轮就 done（result 带 needsConsent + actions 清单，桥端零写入），拍
 *  操作台结果 +「将推送的组件」清单 +「先备货再启动」同意卡。actions 与 detail
 *  和 core `provisionActions` / needsConsent 出口同形（缺 OpenChamber + 引擎）。 */
if (scenario === 'upconsent') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"up"')) {
      return Promise.resolve({ status: 202, body: JSON.stringify({ jobId: 'job-upconsent' }) })
    }
    if (body.includes('"op":"job"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          job: {
            state: 'done',
            result: {
              ok: false,
              needsConsent: true,
              actions: [
                '推送 OpenChamber 2.3.3 到 ~/.ocrc/remote/openchamber/2.3.3（按版本分目录；升级成功后自动清理旧版本槽位，--keep-old 可保留）',
                '安装锁定版本的 OpenCode 2.0.27 到 ~/.ocrc/remote/engine/opencode（远程机器现有 v1 一律不动）',
              ],
              detail: '启动前置条件不满足（缺 OpenChamber 2.3.3 + OpenCode 引擎）——将推送缺失组件到远端，加 --yes 执行（或 --dry-run 预演）',
            },
          },
          logTail: ['启动：核对备件——缺 OpenChamber 2.3.3 + OpenCode 引擎（未写远程机器）'],
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=logpeerfail`（audit 44，H5§6.2#4）：远程机器日志读失败 + 控制端日志空
 *  → 失败横幅与「（空）」占位（17 号只有三段全满的日志卡）。 */
if (scenario === 'logpeerfail') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"logs"')) return Promise.resolve({ status: 200, body: JSON.stringify({ lines: [] }) })
    if (body.includes('"op":"peerlog"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          ok: false, error: '连不上远程机器上的 OpenChamber 服务（127.0.0.1:4610 连接被拒绝）',
          instance: [], app: [], paths: { instance: '', app: '' },
        }),
      })
    }
    return original(request)
  }
}

/** `?scenario=refresh`（audit 46，H5§6.2#12）：第二次 list 起 1.5s 慢应答——
 *  头部「刷新」点击的 loading 态才拍得到（默认应答太快，busy 一闪而过）。 */
if (scenario === 'refresh') {
  let listed = false
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = async (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"list"')) {
      const slow = listed
      listed = true
      if (slow) await new Promise((r) => setTimeout(r, 1500))
    }
    return original(request)
  }
}

/** `?scenario=lanpair`：bind=lan 的配对卡（0.11.2）——laninfo 地址菜单（两地址，
 *  一真一假）+ needsSudo 密码框。点任一「生成此地址的配对链接」先回 needsSudo；
 *  带密码的重试回链接。 */
if (scenario === 'lanpair') {
  const original = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  client.serviceRequest = (request: { body?: string }) => {
    const body = typeof request.body === 'string' ? request.body : ''
    if (body.includes('"op":"laninfo"')) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          ok: true, port: 2610, bind: 'lan', addresses: ['192.168.26.101', '192.168.22.202'],
          reachable: { '192.168.26.101': true, '192.168.22.202': false },
          firewall: { backend: 'firewalld', portOpen: 'closed', sudo: 'needed' },
        }),
      })
    }
    if (body.includes('"op":"pairlink"')) {
      if (body.includes('"sudoPassword"')) {
        return Promise.resolve({
          status: 200,
          body: JSON.stringify({
            ok: true, detail: '配对链接已生成——直连候选 http://192.168.22.202:2610（防火墙已放行 2610/tcp）',
            link: 'openchamber://connect?v=2&p=eyJ2IjoyLCJzZXJ2ZXIiOiJodHRwOi8vMTkyLjE2OC4yMi4yMDI6MjYxMCJ9',
            url: 'http://127.0.0.1:4610',
          }),
        })
      }
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({ ok: false, detail: 'firewalld 拦着 2610/tcp，且当前用户没有免密 sudo', needsSudo: true, backend: 'firewalld' }),
      })
    }
    return original(request)
  }
}

/** 终审R9#4：plan 后真实 refresh 会把实测写回 status（state/detail/app/runtime/engine/
 *  inspected/egress）——预览 list 路由必须跟着改，否则同屏「未检查 + 未探测」
 *  与已完成的检查结果并存（按真实桥端 status 形状对齐）。 */
const applyPlanToRow = (row: PreviewRow, plan: Record<string, unknown>): PreviewRow => {
  const prev = (row.status ?? {}) as Record<string, unknown>
  if (plan.reachable === false) {
    const status: Record<string, unknown> = {
      ...prev,
      state: 'error',
      detail: '连不上远程机器',
      app: prev.app ?? row.appVersion,
    }
    delete status.engine
    return { ...row, status }
  }
  const wasOnline = prev.state === 'online'
  const status: Record<string, unknown> = {
    ...prev,
    state: wasOnline ? 'online' : 'offline',
    detail: wasOnline ? prev.detail : '已检查（未启动）',
  }
  if (typeof plan.app === 'string') status.app = plan.app
  if (typeof plan.runtime === 'string') status.runtime = plan.runtime
  if (plan.inspected && typeof plan.inspected === 'object') status.inspected = plan.inspected
  if (plan.engine && typeof plan.engine === 'object') status.engine = plan.engine
  else delete status.engine
  if (plan.egress && typeof plan.egress === 'object') status.egress = { ...(plan.egress as Record<string, unknown>), cached: true }
  if (typeof plan.url === 'string' && plan.url) status.url = plan.url
  if (plan.auth && typeof plan.auth === 'object') status.auth = { ...(plan.auth as Record<string, unknown>) }
  return { ...row, status }
}
{
  const current = client.serviceRequest as (r: { body?: string }) => Promise<unknown>
  const planOverrides = new Map<string, (row: PreviewRow) => PreviewRow>()
  client.serviceRequest = async (request: { body?: string }) => {
    const rawBody = typeof request.body === 'string' ? request.body : ''
    let parsed: { op?: string; id?: string } | undefined
    try { parsed = rawBody ? JSON.parse(rawBody) as { op?: string; id?: string } : undefined } catch { parsed = undefined }
    const res = await current(request) as { status?: number; body?: string } | undefined
    if (!res || typeof res !== 'object' || typeof res.body !== 'string') return res
    if (parsed?.op === 'plan' && parsed.id) {
      try {
        const plan = JSON.parse(res.body) as Record<string, unknown>
        if (plan && typeof plan === 'object') {
          const id = parsed.id
          planOverrides.set(id, (row) => applyPlanToRow(row, plan))
        }
      } catch { /* 非 JSON 应答原样返回 */ }
      return res
    }
    if (parsed?.op === 'list' && planOverrides.size > 0) {
      try {
        const payload = JSON.parse(res.body) as { instances?: PreviewRow[] }
        if (payload && Array.isArray(payload.instances)) {
          payload.instances = payload.instances.map((row) => {
            const override = planOverrides.get(row.id)
            return override ? override(row) : row
          })
          return { ...res, body: JSON.stringify(payload) }
        }
      } catch { /* 原样返回 */ }
    }
    return res
  }
}

export function connectHost(): typeof host.client {
  return host.client
}

;(globalThis as unknown as { __previewHost: FakeHost }).__previewHost = host
