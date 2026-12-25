import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { HostClient } from '@openchamber/sdk'
import type { MenuItem } from '@openchamber/sdk/ui'
import { egressModeLabel, networkLabel, phaseLabel, stateLabel, tierLabel } from '../shared/instance-labels.js'
import { buildFileTree, checkState, leafPaths, minCover, setSubtree, type TreeNode } from '../shared/file-tree.js'
import { KitBadge, KitBanner, KitButton, KitCheck, KitEmpty, KitIcon, KitField, KitMenu, KitSegmented, KitSeparator, KitSpinner, KitSwitch, KitTabs, SubCard } from '../shared/kit.js'
import { post, type RequestFn } from '../shared/service-client.js'

/**
 * 远程服务器列表（0.10.0 重做卡片：视觉全走宿主令牌，交互时序参考 zcode）。
 *
 * 这一页只做一件事：**把 OpenChamber 装到远程机器上，然后把 app 连过去**。动线只有
 * 一条——添加服务器 → 检查并安装 → 启动 → 创建配对链接（在桌面 app 里确认后，这台
 * 机器出现在「其他 OpenChamber 服务器」）。
 *
 * 卡片按**固定字段顺序**画，缺的字段写「未知」。卡头 = 名称 + 状态徽章 + 至多
 * 1 枚行动徽章（D2 收敛，≤2 徽章）；卡身开头是结构化字段区（地址/版本/网络/
 * 状态/下一步，D3：一行一事实的 Row，不再有 60–100 字符的 prose 行）；标题用
 * 令牌字阶（calc(16rem/14)≈16px/600，D4 升档；类名 `.oc-card-title` 不动）。
 * 动作行（H7 U3b⑤）：每卡**至多 3 枚实按钮**——主动作随状态
 * 推进（未安装 → 检查并安装；已停止 → 启动；在线 → 打开界面）+ 创建配对链接 +
 * 日志（高频核心操作，保持直显不进菜单）；「停止」（产线安全向）与「升级到 X」
 * （产线机风险不对称，H6-20）收进「···」菜单；kebab 收 界面密码/配置差异/编辑/
 * 移除 这四个低频项 + 状态推进项（停止/升级到 X）+「检查更新」（只读对账出口）。
 * 写远程机器的动作里，安装/升级/移除要一次显式确认；同步配置/
 * 同步凭据**没有二次确认弹步**——开口即「这次同步将执行」的常显预览块（推什么、
 * 拉回什么、凭据去哪，开门见山；拉回另有「拉回所选 → 确认拉回」的武装两段）。
 * 启动的确认走**结果侧**（0ec0540c 握手）：up 缺备件回 needsConsent（零写入），
 * 卡片摆「将推送的组件」清单 +「先备货再启动」确认钮，确认才带 confirm:true
 * 重发；升级确认块里「保留旧版本槽位」开关 = CLI --keep-old 等价物（默认关 =
 * 升级成功后自动清理旧版本槽位）。
 *
 * 操作台（0.10.0）：plan/apply/upgrade/up/down 这类 job 运行时，卡片里自动展开
 * 实时控制台——阶段轨道（轮询里实测到的状态迁移，不是编的）+ 默认折叠的等宽
 * 日志流（失败自动展开；用户贴底阅读时才自动跟随）；成功 3 秒后收起成结果
 * chip，失败保持展开。检查结果与升级入口并进操作台收尾块。
 */

interface InstanceStatus {
  state: string
  detail?: string
  url: string
  forwardPid?: number
  forwardAttempts?: number
  engine?: { path: string; version: string }
  runtime?: string
  app?: string
  /** 正在跑的实例自报的 openchamber 版本（实测；与 pin 不一致时两个都说）。 */
  liveApp?: string
  proxy?: { enabled: boolean; localPort: number; remotePort: number }
  egress?: { mode: string; relay: boolean; reason: string; probe?: string; cached: boolean }
  /** 凭据漂移结论（检查/sync-auth 后才有；只含结论+原因+时间，无哈希无凭据）。 */
  auth?: { sync: 'match' | 'drift' | 'unknown'; reason?: string; at: number }
  /** D7: who holds each forward leg (pid + role), from the manager's markers. */
  holders?: string[]
  inspected?: { uname?: string; glibc?: string }
}

interface InstanceRow {
  id: string
  host: string
  user?: string
  port: number
  instancePort: number
  localPort: number
  appVersion: string
  name?: string
  enginePath?: string
  engineVersion?: string
  reconnect?: boolean
  restoreOnStart?: boolean
  sshAuth?: 'key' | 'password'
  /** 密钥快选（2026-12-25）：key 档显式身份。sshAlias 优先（拨号走别名）；
   *  编辑表单据此回显快选。 */
  sshKeyPath?: string
  sshAlias?: string
  provision?: 'push' | 'reuse'
  egress?: 'auto' | 'relay' | 'direct'
  bind?: 'loopback' | 'lan'
  /** 终审R4#6（H5§3.7#11）：enabled / hasSshPassword / hasUiPassword 三个死字段
   *  （面板渲染零引用）已从行类型清掉；enabled 的服务端生产者见 CLI `remote set --enabled`。 */
  /** 最近一次实测到的运行版本与时间——「此前在线」提示（冷状态识别）用它。 */
  observed?: { app?: string; at?: number; auth?: { sync: 'match' | 'drift' | 'unknown'; at: number } }
  status: InstanceStatus | null
}

interface PlanDetail {
  reachable: boolean
  sshError?: string
  inspected?: { uname?: string; glibc?: string; home?: string; ips?: string[] }
  instancePort?: number
  runtime?: string
  app?: string
  engine?: { path: string; version: string }
  engineError?: string
  engineCandidates: Array<{ path: string; raw: string }>
  actions: string[]
  url: string
  egress?: { mode: string; relay: boolean; reason: string; probe?: string }
  provision?: 'push' | 'reuse'
  bind?: 'loopback' | 'lan'
  tier?: string
  peerPort?: 'open' | 'closed' | 'unknown'
  /** 正在跑的实例自报版本（plan 顺带实测）。 */
  liveApp?: string
  /** 渠道最新已发布的 pack（升级目标候选）；查不到时如实说。 */
  latestPack?: { version: string } | { error: string }
  /** 凭据漂移结论（plan 顺带探测；drift 时亮「凭据不一致」徽章）。 */
  auth?: { sync: 'match' | 'drift' | 'unknown'; reason?: string; at: number }
}

interface Defaults {
  localPort: number
  instancePort: number
  appVersion: string
  latestPack?: { version?: string; error?: string }
  /** 引擎渠道最新（npm dist-tags.latest，裁决之二）；error 时如实说查不到。 */
  engineLatest?: { version?: string; error?: string }
  enginePin: string
  nodeRuntime: string
  taken: number[]
}

/** 密钥快选候选（service `sshidentities` op 的元数据行；密钥内容绝不过面板）。 */
interface SshIdentityCandidate {
  kind: 'key' | 'alias'
  value: string
  label: string
  hasPub?: boolean
  hostName?: string
  user?: string
  identityFile?: string
  identitiesOnly?: boolean
}

interface SshIdentityList {
  candidates: SshIdentityCandidate[]
  error?: string
}

interface PairLink {
  ok: boolean
  detail: string
  link?: string
  expiresAt?: string
  url?: string
  /** 点名 LAN 地址生成时可能缺 sudo：true = 面板要收一次密码重试（不存）。 */
  needsSudo?: boolean
  backend?: 'firewalld' | 'ufw' | 'none' | 'unknown'
}

/** 0.11.2 配对区的地址菜单数据：对端全部地址 + 逐地址控制端实测 + 防火墙真相。
 *  只做菜单——选哪个地址是用户的按钮，不是这里的自动决策。 */
interface LanInfo {
  ok: boolean
  detail?: string
  port?: number
  bind?: 'loopback' | 'lan'
  addresses?: string[]
  reachable?: Record<string, boolean>
  firewall?: { backend: 'firewalld' | 'ufw' | 'none' | 'unknown'; portOpen: 'open' | 'closed' | 'unknown'; sudo: 'nopasswd' | 'needed' }
}

/** 0.11.3 关闭 LAN 端口的应答：needsSudo 握手与配对链接同款（密码即用即弃）。 */
interface LanCloseReply {
  ok: boolean
  detail: string
  needsSudo?: boolean
  backend?: 'firewalld' | 'ufw' | 'none' | 'unknown'
  changed?: boolean
}

/** C5：控制端 vs 远程机器的配置差异 + 一次同步会做什么（同一个 plan 就是 apply 用的那份）。 */
interface ConfigDiff {
  localDir: string
  add: string[]
  change: string[]
  same: string[]
  peerOnly: string[]
  unknown: string[]
  auth: { local: boolean; peer: boolean }
  /** 本次 diff 用的忽略表（push/pull/CLI 同一口径）。 */
  ignore: { patterns: string[]; filtered: number }
  plan: {
    basename: string
    configChanged: boolean
    files: string[]
    deletes: string[]
    keyDeletes: { requested: string[]; removed: string[] }
    keyDeleteCandidates: Array<{ collection: string; key: string }>
    droppedManagedKeys: string[]
    secretsReplaced: Array<{ path: string; env: string }>
    baseUrlRewrites: Array<{ provider: string; from?: string; to: string }>
    commentsWillBeLost?: boolean
    shadowed: string[]
    notes: string[]
  }
  peerError?: string
}

/** 表单就是装机输入；其余值都是派生的，不进这里。 */
interface FormState {
  id?: string
  name: string
  host: string
  user: string
  port: string
  sshAuth: 'key' | 'password'
  sshPassword: string
  /** 密钥快选（2026-12-25）：key 档显式身份。sshAlias = ~/.ssh/config 别名
   *  （拨号走别名，主机字段保持原样）；sshKeyPath = 本机私钥路径。两者互斥，
   *  同空 = 现状默认身份。 */
  sshKeyPath: string
  sshAlias: string
  provision: 'push' | 'reuse'
  egress: 'auto' | 'relay' | 'direct'
  bind: 'loopback' | 'lan'
  instancePort: string
  localPort: string
  reconnect: boolean
  restoreOnStart: boolean
}

const EMPTY_FORM: FormState = {
  name: '', host: '', user: '', port: '22',
  sshAuth: 'key', sshPassword: '',
  sshKeyPath: '', sshAlias: '',
  provision: 'push', egress: 'auto', bind: 'loopback',
  instancePort: '2610', localPort: '4610',
  reconnect: true, restoreOnStart: true,
}

/** D3：远程机器两份日志（我们的 serve 重定向 + 实例自己的）。 */
interface PeerLogs {
  ok: boolean
  error?: string
  instance: string[]
  app: string[]
  paths: { instance: string; app: string }
}

/** 操作台状态：全部实测（job 轮询的 logTail + 轮询间隙读到的状态迁移）。 */
interface ConsoleState {
  id: string
  label: string
  jobId: string
  startedAt: number
  lines: string[]
  /** 观察到的状态迁移（检查中 → 安装中 → …），each { at } 是观察到的时间。 */
  phases: Array<{ text: string; at: number }>
  phase: 'running' | 'done' | 'error'
  ok?: boolean
  summary?: string
  /** 成功 3 秒后收起成结果 chip；点 chip 回看全程。 */
  chip: boolean
}

const clockOf = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false })

/** 「运行中·N 秒」的秒表——操作台与收起后的最小进度行（H7 U1④）共用一个口径。 */
function elapsedLabel(from: number): string {
  const s = Math.max(0, Math.round((Date.now() - from) / 1000))
  return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`
}

/** H7 U3a①（H6-14）：时间戳本地化——ISO UTC 原文没人读得懂，统一换本机时区。
 *  解析不了就原样亮出（不编一个「未知」盖掉真实值）。 */
function dateTimeOf(iso: string): string {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? iso : new Date(at).toLocaleString([], { hour12: false })
}

/** 配对链接/界面密码的遮罩（H7 U3a④，H6-14/16：明文常驻 = 截屏即泄露）。默认
 *  保留 scheme（能看出这是什么链接）+ 一句「显示」指引；`{ scheme: false }` =
 *  纯点串、无后缀句（D8：后缀句与密码卡既有的「显示」切换钮功能重复）。 */
function maskSecret(value: string, opts?: { scheme?: boolean }): string {
  if (opts?.scheme === false) return '••••••••••••••••'
  const scheme = /^openchamber:\/\/[a-z]+/.exec(value)?.[0]
  return `${scheme ?? '••••••••'}（已遮罩——「显示」查看全量）`
}

/**
 * H7 U3a①（H6-09/12、H4§5.9）：一行一事实的键值行——宿主的 `.oc-sdk-row` 行语法
 * （lead = 64px 定宽弱化标签 / main = 值+次行 / meta = 右侧 tabular 读数），样式
 * 全部来自 kit 注入的 UI_CSS，这里只负责结构。`tone` 给行首一枚状态图标
 * （✓ / ✗ / ⚠，Remixicon 同款 path），无 tone 就不放图标。
 */
function Row(props: {
  lead: string
  title: ReactNode
  sub?: ReactNode
  meta?: ReactNode
  /** `info` = 信息性提示行（如详情区的「可升级到 X」，D2）——无状态图标，不与
   *  ok/warn/err 的判定语气混同。 */
  tone?: 'ok' | 'warn' | 'err' | 'info'
  mono?: boolean
  titleAttr?: string
}) {
  const tone = props.tone
  const icon = tone === 'ok' ? <KitIcon name="check" size={12} />
    : tone === 'warn' ? <KitIcon name="warn" size={12} />
      : tone === 'err' ? <KitIcon name="close" size={12} /> : null
  const toneClass = tone === 'ok' ? 'oc-ok' : tone === 'warn' ? 'oc-warn' : tone === 'err' ? 'oc-err' : 'oc-info'
  return (
    <div className="oc-sdk-row oc-row-wrap">
      {icon ? <span className={`oc-icon ${toneClass}`}>{icon}</span> : null}
      <span className="oc-sdk-row-lead" title={props.lead}>{props.lead}</span>
      <span className="oc-sdk-row-main">
        <span className="oc-sdk-row-title" title={props.titleAttr ?? (typeof props.title === 'string' ? props.title : undefined)}>
          {props.mono ? <span className="oc-sdk-mono">{props.title}</span> : props.title}
        </span>
        {props.sub ? <span className="oc-sdk-row-sub" title={typeof props.sub === 'string' ? props.sub : undefined}>{props.sub}</span> : null}
      </span>
      {props.meta ? <span className="oc-sdk-row-meta">{props.meta}</span> : null}
    </div>
  )
}

/**
 * 同卡写互斥的原因文案（H7 U1⑥「禁用一律带原因 title」）。busy 值 = run 的
 * label（`op:${id}`），剥掉 id 后按前缀给一句人话；不认识的 op 原样亮出，不编。
 */
const WRITE_BUSY_TEXT: Record<string, string> = {
  up: '启动', down: '停止', upgrade: '升级', apply: '安装', delete: '移除',
  syncconfig: '同步配置', dryrun: '同步试运行', pullfiles: '拉回所选', pulldry: '试运行拉取',
  syncauth: '同步凭据', lanclose: '收回 LAN 端口规则', pairlink: '生成配对链接',
  // 终审①：paircard（openPairing）对 loopback 直接发 pairlink 写 job——它自己
  // 也必须进写互斥，否则在跑期间同卡其余写按钮不被禁，且重入会以 scope=row.id
  // 覆写 busy 槽把在跑 job 的锁提前放掉。
  paircard: '创建配对链接',
  // 终审R3#5：ignoreadd/ignoreremove 是写操作（service 侧 store.update 持久化
  // ignorePaths + configdiff 复读）——入口按钮随之按写锁禁用，别的写 job 在跑
  // 时不许重入覆写 busy 槽、收尾把错误抹掉。
  ignore: '添加忽略规则', unignore: '移除忽略规则',
  patch: '改实例设置', save: '保存表单',
}
function busyReason(key: string | undefined): string {
  if (!key) return ''
  const head = key.includes(':') ? key.slice(0, key.indexOf(':')) : key
  return WRITE_BUSY_TEXT[head] ?? head
}

/**
 * 一台服务器的**全部附属卡状态**（0.11.4 归属模型）：键 = 服务器 id，跨机互不影响。
 * 此前这 15 个状态各是一个全局单例（`xxxFor: { id } | null`），只靠渲染 gate 归属到行——
 * 三个真毛刺：同类卡跨机静默搬家；移除服务器不清卡（重加同 id 复活旧数据）；收起不清
 * 子状态（树勾选/pullArmed/sudoPw 滞留）。归属模型一次治三个：键随服务器生灭。
 */
interface ServerCards {
  /** 检查结果（只读）——`gen` = 动作代际（D1）：动作再拉起时 SubCard 以 key 重挂，
   *  折叠态不会吞掉重新进入的锚文本；内容刷新（configdiff 复读/日志轮询）沿用旧 gen，
   *  不重挂、不重置折叠态。 */
  plan?: { reply: PlanDetail; gen: number }
  /** 安装/升级/移除二次确认（原 string-id 单例 → 本机 boolean）。 */
  confirmInstall?: boolean
  confirmUpgrade?: boolean
  remove?: boolean
  pair?: { reply: PairLink; gen: number }
  lan?: { info: LanInfo }
  lanClose?: { reply?: LanCloseReply; gen: number }
  secret?: { url: string; uiPassword: string; gen: number }
  /** 遮罩默认态（H7 U3a④）：界面密码/配对链接默认遮罩，点「显示」才亮全量。
   *  D1 后「收起 = 折叠留摘要」不再清卡——遮罩复位改由 SubCard onOpenChange(false)
   *  承接（见各 SubCard 的回调），动作重开（gen 重挂）时照旧复位。 */
  secretShown?: boolean
  linkShown?: boolean
  config?: { diff: ConfigDiff; gen: number }
  syncResult?: string
  /** 日志卡 tabs 的活跃页（D6）：归属在卡名下，收起随卡消亡（重开回默认页）。 */
  logsTab?: string
  /** H7 U1②: 本卡最近一次「启动」失败（直败或 job 失败）。C6 提示与主动作的
   *  禁用原因读这同一份事实，失败后不再滞留旧的 observed 口径。成功的启动/
   *  停止/检查/安装/升级都会清掉它。 */
  lastFail?: { op: 'up'; label: string; message: string }
  /** 启动前置备货的同意卡（0ec0540c 握手）：up 缺备件时桥端回 needsConsent +
   *  actions 清单（零写入），面板摆清单等显式确认——确认才带 confirm:true 重发
   *  up，取消即清卡；绝不自动重试。不是 lastFail：没写任何东西，启动键不该被
   *  锁成「上次启动失败」。 */
  upConsent?: { actions: string[]; detail?: string }
  /** 升级确认块里的「保留旧版本槽位」开关（CLI --keep-old 等价物）。默认关 =
   *  升级成功后自动清理旧版本槽位（口径同 CLI 默认）；开确认块时重置回默认。 */
  upgradeKeepOld?: boolean
  /** 配置差异树的交互状态：住在 config 卡的名下，收起随卡消亡（下次打开重置）。 */
  tree: {
    checkedDeletes: Record<string, boolean>
    checkedPush: Record<string, boolean>
    directions: Record<string, boolean>
    checkedPull: Record<string, boolean>
    cfgExpanded: Record<string, boolean>
    pullArmed: boolean
  }
  /** 日志卡：`open` = SubCard 展开态（D1 折叠不清卡）。5 秒 peerlog 轮询是对端
   *  真实 ssh——只在展开时跑（保留「折叠即停」的既有经济性）。 */
  logs?: { lines: string[]; peer?: PeerLogs; gen: number; open: boolean }
  /** sudo 密码只活在内存（本机键下），请求即用即弃。 */
  sudoPw?: string
  sudoRetryAddr?: string
  /** 操作台（原全局单例）——并行操作各看各的台，互不顶掉。键即归属，不再存 id。 */
  console?: Omit<ConsoleState, 'id'>
}

const EMPTY_TREE = { checkedDeletes: {}, checkedPush: {}, directions: {}, checkedPull: {}, cfgExpanded: {}, pullArmed: false }
const EMPTY_CARDS: ServerCards = { tree: EMPTY_TREE }

/**
 * 差异树的一区（方向 A 表格式，官方对齐批，0.11 树语义不变）：每节点一行，列 =
 * ☑+路径 | 类型 | 处理。排字对齐官方 ChangesTreeRows.tsx（Git 跟踪树行）：行文字
 * meta 档 12.5 sans（typography-meta）、目录名弱化不加粗（官方目录行 muted）、
 * 树行不用等宽（官方 mono 只进代码块）；☑ 与路径合为可点击单元（KitCheck 的
 * label 即路径——无障碍名与既有测试按名找 checkbox 的断言都靠它）；目录行 =
 * 折叠 caret + 「N 个文件」灰注（micro/tabular）；勾选级联（目录勾 = 整棵子树）。
 * 「两边不同」区：处理列 = 分段开关「推过去 | 拉回来」（原推/拉 ghost 钮换装，
 * 语义/级联不变）；「只在远程机器」区：处理列 = 分段开关「仅拉回 | 删除」（原
 * 拉回勾 + 删勾两个独立勾选收编为 ☑+段选——☑=按当前段纳入操作，段选即改写
 * 对应标志，两标志互斥；下游 minCover/checkedDeletes 消费不变）。忽略钮 =
 * 官方 ActionLane 位形（行尾、muted、hover/focus 显形）。
 * 展开默认：<50 个文件展开一层，否则全折叠。缩进走 rem（1rem = guest 根字号，
 * 随宿主界面字号缩放——内联裸 px 会被门禁禁用），写在 .oc-diff-path 上让
 * 类型/处理两列跨行对齐。
 * 纯展示 + 回调——树语义在 shared/file-tree.ts，那里有单测。
 */
/**
 * 密钥快选（2026-12-25）：候选 = 本机私钥候选 + ~/.ssh/config 别名 + 最近使用
 * 路径（op 合并自既有实例档案）。控件形态按全局选项原则：**≤5 个候选**用按钮
 * 组（可见控件），**>5** 用紧凑滚动列表；**路径手输是一等公民**——输入框常驻，
 * 候选只是往里填值的加速器，密钥完全可以住在 ~/.ssh 之外的任意路径（真实案例：
 * D:/develop/OCWF/ops/）。别名候选标注「别名·自带 IdentityFile」，选中后拨号
 * 整体走 config（service 侧决定），主机字段保持原样。
 */
function SshKeyPick(props: {
  list: SshIdentityList | null
  valuePath: string
  valueAlias: string
  onPick: (pick: { keyPath?: string; alias?: string }) => void
}) {
  const candidates = props.list?.candidates ?? []
  const asList = candidates.length > 5
  const pick = (c: SshIdentityCandidate) =>
    c.kind === 'alias' ? props.onPick({ keyPath: '', alias: c.value }) : props.onPick({ keyPath: c.value, alias: '' })
  const isOn = (c: SshIdentityCandidate) =>
    c.kind === 'alias' ? props.valueAlias === c.value : !props.valueAlias && props.valuePath === c.value
  const detail = (c: SshIdentityCandidate): string =>
    c.kind === 'alias'
      ? [c.hostName, c.user, c.identityFile, c.identitiesOnly ? 'IdentitiesOnly' : undefined].filter(Boolean).join(' · ')
      : c.value
  return (
    <div className="oc-keypick">
      {props.list === null ? <div className="oc-xs oc-muted">正在读取本机 ssh 身份…</div> : null}
      {props.list?.error ? <div className="oc-xs oc-muted">{props.list.error}</div> : null}
      {props.list !== null && !props.list.error && candidates.length === 0 ? (
        <div className="oc-xs oc-muted">本机 ~/.ssh 没有发现密钥或别名——直接在下方填密钥路径。</div>
      ) : null}
      {candidates.length > 0 && candidates.length <= 5 ? (
        <div className="oc-row oc-chip-row oc-keychips">
          {candidates.map((c) => (
            <button
              key={`${c.kind}:${c.value}`}
              type="button"
              className="oc-keychip"
              data-on={isOn(c) ? 'true' : 'false'}
              aria-pressed={isOn(c)}
              title={detail(c) || c.value}
              onClick={() => pick(c)}
            >
              {c.label}
            </button>
          ))}
        </div>
      ) : null}
      {asList ? (
        <div className="oc-keylist" role="listbox" aria-label="密钥身份候选">
          {candidates.map((c) => (
            <button
              key={`${c.kind}:${c.value}`}
              type="button"
              className="oc-keyitem"
              data-on={isOn(c) ? 'true' : 'false'}
              role="option"
              aria-selected={isOn(c)}
              title={detail(c) || c.value}
              onClick={() => pick(c)}
            >
              <span className="oc-truncate">{c.label}</span>
              <span className="oc-xs oc-muted oc-truncate">{detail(c) || c.value}</span>
            </button>
          ))}
        </div>
      ) : null}
      {/* 路径手输（一等公民，常驻）：选中候选时这里同步显示完整路径；直接编辑
          = 手动指定任意路径（~/.ssh 之外照用），别名选中时输入框让位置空。 */}
      <div className="oc-keypath">
        <KitField
          label="密钥路径"
          value={props.valueAlias ? '' : props.valuePath}
          mono
          onChange={(v) => props.onPick({ keyPath: v, alias: '' })}
          placeholder="~/.ssh/id_ed25519 或任意绝对路径"
          helper="选了别名时这里留空——连接整体走 ~/.ssh/config 的该别名（HostName/User/IdentityFile 由它自带）。"
        />
      </div>
    </div>
  )
}

/** 行内分段开关（xs 档）：两段互斥（真实 radio，同 name 原生分组），on=第二段
 *  选中。name 由 DiffTree 用 useId 逐区隔名——跨卡互不顶掉选中态。 */function rowSegmented(props: {
  label: string
  name: string
  on: boolean
  labels: [string, string]
  onFlip: (second: boolean) => void
}) {
  return (
    <span className="oc-seg-track oc-seg-xs" role="radiogroup" aria-label={props.label}>
      <label className="oc-seg-btn" data-on={!props.on ? 'true' : 'false'}>
        <input
          type="radio"
          className="oc-seg-input"
          name={props.name}
          checked={!props.on}
          onChange={() => props.onFlip(false)}
          aria-label={props.labels[0]}
        />
        {props.labels[0]}
      </label>
      <label className="oc-seg-btn" data-on={props.on ? 'true' : 'false'}>
        <input
          type="radio"
          className="oc-seg-input"
          name={props.name}
          checked={props.on}
          onChange={() => props.onFlip(true)}
          aria-label={props.labels[1]}
        />
        {props.labels[1]}
      </label>
    </span>
  )
}

function DiffTree(props: {
  tree: TreeNode
  region: string
  depth: number
  /** 文件总数 < 50 时根下默认展开一层。 */
  defaultOpen: boolean
  expanded: Record<string, boolean>
  toggleExpanded: (path: string) => void
  overrides: Record<string, boolean>
  defaultOn: boolean
  onCheck: (node: TreeNode, value: boolean) => void
  /** 「两边不同」区专用：方向（false=推 默认 / true=拉），叶子粒度。 */
  directions?: Record<string, boolean>
  onDirection?: (node: TreeNode, pull: boolean) => void
  /** 「只在远程机器」区专用：处理方式分段（true=仅拉回 / false=删除）。 */
  segOf?: (node: TreeNode) => boolean
  onSegment?: (node: TreeNode, pull: boolean) => void
  onIgnore?: (dirPath: string) => void
  /** 终审R3#5：写锁在位时「忽略」入口禁用并带原因（ignoreadd 是写操作）。 */
  ignoreDisabled?: boolean
  ignoreTitle?: string
}) {
  const { tree, depth } = props
  // 行内分段的 radio 分组名（useId 逐 DiffTree 实例隔离——无 form 时同名 radio
  // 在文档级分组，两台卡的表格会互相顶掉选中态）。
  const segName = `${useId()}-${props.region}`
  if (!tree.dir) {
    const pull = props.directions ? props.directions[tree.path] === true : false
    const segPull = props.segOf ? props.segOf(tree) : undefined
    return (
      <div
        className={`oc-diff-row oc-diff-cols-${props.region}`}
        data-danger={segPull === false ? 'true' : undefined}
      >
        <span className="oc-diff-path" style={{ paddingLeft: `${depth}rem` }}>
          {/* 差异树的选择用 checkbox（KitCheck）不是开关（宿主明文原则：选中保持中性，H7 U1⑦）。 */}
          <KitCheck
            label={tree.name}
            checked={props.overrides[tree.path] ?? props.defaultOn}
            onChange={(v) => props.onCheck(tree, v)}
          />
        </span>
        <span className="oc-diff-type">文件</span>
        <span className="oc-diff-ctl">
          {props.onDirection ? rowSegmented({ label: `以哪边为准：${tree.name}`, name: `${segName}-dir`, on: pull, labels: ['推过去', '拉回来'], onFlip: (p) => props.onDirection!(tree, p) }) : null}
          {props.onSegment ? rowSegmented({ label: `处理方式：${tree.name}`, name: `${segName}-seg`, on: segPull === false, labels: ['仅拉回', '删除'], onFlip: (del) => props.onSegment!(tree, !del) }) : null}
        </span>
      </div>
    )
  }
  // 根（''）永远展开；其余按记忆，没有记忆就用 defaultOpen（只展开第一层）。
  const open = tree.path === '' ? true : props.expanded[`${props.region}:${tree.path}`] ?? (depth < 1 && props.defaultOpen)
  const state = checkState(tree, props.overrides, props.defaultOn)
  const dirPull = props.directions ? checkState(tree, props.directions, false) === 'on' : false
  const dirSeg = props.segOf ? props.segOf(tree) : undefined
  return (
    <div className="oc-col">
      {tree.path !== '' ? (
        <div
          className={`oc-diff-row oc-diff-cols-${props.region}`}
          data-dir="true"
          data-danger={dirSeg === false ? 'true' : undefined}
        >
          <span className="oc-diff-path" style={{ paddingLeft: `${depth - 1}rem` }}>
            <button
              type="button"
              className="oc-tree-caret"
              aria-expanded={open}
              onClick={() => props.toggleExpanded(tree.path)}
            >
              <KitIcon name="chevron" size={12} />
            </button>
            <KitCheck
              label={tree.name}
              checked={state !== 'off'}
              onChange={(v) => props.onCheck(tree, v)}
            />
            <span className="oc-group-count">{`${tree.count} 个文件`}</span>
          </span>
          <span className="oc-diff-type">目录</span>
          <span className="oc-diff-ctl">
            {props.onDirection ? rowSegmented({ label: `以哪边为准：${tree.name}`, name: `${segName}-dir`, on: dirPull, labels: ['推过去', '拉回来'], onFlip: (p) => props.onDirection!(tree, p) }) : null}
            {props.onSegment ? rowSegmented({ label: `处理方式：${tree.name}`, name: `${segName}-seg`, on: dirSeg === false, labels: ['仅拉回', '删除'], onFlip: (del) => props.onSegment!(tree, !del) }) : null}
            {props.onIgnore ? (
              /* 官方 ActionLane 惯例：动作钮 muted 幽灵化，hover/focus 显形（150ms ease-out）。 */
              <span className="oc-diff-ignore">
                <KitButton
                  size="xs"
                  variant="ghost"
                  label="忽略"
                  disabled={props.ignoreDisabled}
                  title={props.ignoreDisabled ? props.ignoreTitle : undefined}
                  onClick={() => props.onIgnore!(tree.path)}
                />
              </span>
            ) : null}
          </span>
        </div>
      ) : null}
      {open ? (
        <div className="oc-col">
          {tree.children.map((c) => (
            <DiffTree key={c.path} {...props} tree={c} depth={tree.path === '' ? 0 : depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 操作台。纯展示 + 三个交互（收起 / 展开日志 / 复制日志）。
 *
 * H7 U4②（motion-design v2 规则 5）：操作台 ↔ 结果 chip 的换装发生在**持久根**
 * 里——组件在整个 console 生命周期内只挂载一次，chip 化只是根内内容切换，
 * 不再"卸掉操作台 + 挂上 chip"的进出场对；chip 挂载播 150ms fade+rise（.oc-in）。
 * 根上的 data-phase / data-chip 是给 audit 的状态等待用的（H5§6.2#17：失败态
 * 截图必须等 phase==='error' 落地，不能盲等毫秒数）。
 */
function OperationConsole(props: {
  state: ConsoleState
  onCollapse: () => void
  onExpand: () => void
  onCopyLogs: () => void
}) {
  const { state } = props
  const [logsOpen, setLogsOpen] = useState(state.phase === 'error')
  // 失败自动展开：console 挂触时多半还是 running，phase 变 error 的那一刻才翻。
  useEffect(() => { if (state.phase === 'error') setLogsOpen(true) }, [state.phase])
  const [pinned, setPinned] = useState(true)
  const preRef = useRef<HTMLPreElement | null>(null)
  const lastLines = useRef(0)
  // 贴底跟随：只有用户本来就在底部（≤2px）才自动滚——上翻看历史不被打扰。
  useLayoutEffect(() => {
    const pre = preRef.current
    if (!pre || !logsOpen) return
    if (pinned && lastLines.current !== state.lines.length) {
      pre.scrollTop = pre.scrollHeight
    }
    lastLines.current = state.lines.length
  }, [state.lines, logsOpen, pinned])

  const elapsed = elapsedLabel(state.startedAt)
  if (state.chip) {
    // 收起态：chip 是持久根内的一行换装，挂载播 150ms fade+rise（仅新挂载）。
    return (
      <div className="oc-col" data-testid={`console-${state.id}`} data-phase={state.phase} data-chip="true">
        {state.phase === 'running' ? (
          // H7 U1④（H5§3.7#4）：收起运行中的操作台不再让进度整体消失——保留
          // 「运行中·N 秒」细行，点它回操作台。job 轮询每秒 patch console，
          // 秒表跟着走。
          <button
            type="button"
            className="oc-result-chip oc-in"
            data-ok="running"
            title="操作还在跑——点开看实时进度"
            onClick={props.onExpand}
          >
            <KitSpinner />
            <span className="oc-truncate">{`${state.label} · 运行中 ${elapsed}`}</span>
          </button>
        ) : (
          <button
            type="button"
            className="oc-result-chip oc-in"
            data-ok={state.ok === true ? 'true' : 'false'}
            onClick={props.onExpand}
          >
            {state.ok === false ? <KitIcon name="close" size={10} /> : <KitIcon name="check" size={10} />}
            <span className="oc-truncate">{`${state.label}：${state.summary ?? (state.ok === false ? '失败' : '完成')}`}</span>
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="oc-col" data-testid={`console-${state.id}`} data-phase={state.phase} data-chip="false">
      <div className="oc-row oc-row-nowrap">
        {state.phase === 'done' ? <span className="oc-ok oc-icon"><KitIcon name="check" size={12} /></span> : null}
        {state.phase === 'error' ? <span className="oc-err oc-icon"><KitIcon name="close" size={12} /></span> : null}
        <span className="oc-card-title">{state.label}</span>
        {/* 标题居左、秒表+收起居右：这里只有 .oc-stage-time 自己的 margin-left:auto
            一条 auto——此前再叠一枚 .oc-push 形成双 auto，free space 被均分，
            秒表悬在行中（audit 台账 P3「22 号两处居中」之一）。 */}
        <span className="oc-stage-time">{elapsed}</span>
        <KitButton size="xs" variant="ghost" label="收起" onClick={props.onCollapse} />
      </div>
      {state.phases.length > 0 ? (
        <div className="oc-stage-track">
          {state.phases.map((p, i) => {
            const isLast = i === state.phases.length - 1
            const kind = state.phase === 'error' && isLast ? 'failed'
              : state.phase !== 'running' || !isLast ? 'done'
                : 'active'
            return (
              <div key={`${p.text}-${p.at}`} className="oc-stage-row" data-kind={kind}>
                {/* 三态三脸常驻（H7 U4②）：kind 翻转只翻 opacity（120ms crossfade，
                    guest.css .oc-stage-face），不卸旧挂新。非活动脸不可点不占布局。 */}
                <span className="oc-stage-icon">
                  <span className="oc-stage-face" data-on={kind === 'active'}><KitSpinner /></span>
                  <span className="oc-stage-face" data-on={kind === 'done'}><KitIcon name="check" size={9} /></span>
                  <span className="oc-stage-face" data-on={kind === 'failed'}><KitIcon name="close" size={9} /></span>
                </span>
                <span className="oc-truncate">{p.text}</span>
                <span className="oc-stage-time">{clockOf(p.at)}</span>
              </div>
            )
          })}
        </div>
      ) : null}
      {state.phase === 'error' && state.summary ? (
        <div className="oc-in"><KitBanner tone="error" title={`${state.label}失败`} body={state.summary} /></div>
      ) : null}
      {/* 日志开合钮包一层 .oc-row：KitButton 外的 .oc-kit 是 display:contents，
          裸按钮作 .oc-col（column flex）的直接 flex 项会被 align-items:stretch
          拉成整行宽、SDK 按钮内部 justify-content:center 把文字顶到行中——
          行首对齐必须给它一个真行盒（同下方「复制日志」的既有习语；
          audit 台账 P3「22 号两处居中」之二）。 */}
      <div className="oc-row">
        <KitButton
          size="xs"
          variant="ghost"
          label={logsOpen ? `收起日志（${state.lines.length}）` : `连接日志（${state.lines.length}）`}
          onClick={() => setLogsOpen((v) => !v)}
        />
      </div>
      {/* 日志块常驻（H7 U4②）：开合走 .oc-log-wrap 的 0.2s 高度过渡（grid 0fr↔1fr），
          不再条件卸载。收起态焦点挡住（inert），打开即恢复。 */}
      <div className="oc-log-wrap" data-open={logsOpen ? 'true' : 'false'}>
        <div className="oc-log-clip" inert={logsOpen ? undefined : true}>
          <div className="oc-col">
            <pre
              ref={preRef}
              className="oc-pre"
              onScroll={(e) => {
                const el = e.currentTarget
                setPinned(el.scrollHeight - el.scrollTop - el.clientHeight <= 2)
              }}
            >{state.lines.length ? state.lines.join('\n') : '（还没有日志——刚开始的操作可能要等第一秒轮询）'}</pre>
            <div className="oc-row">
              <KitButton
                size="xs"
                variant="ghost"
                label="复制日志"
                onClick={props.onCopyLogs}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 渠道版比已装版新吗（x.y.z 三段比较；不合法输入一律 false——面板只做
 *  「OpenCode 可升级」的提示，真决策在 core 的 decideEngineTarget）。 */
function isNewerEngine(channel: string | undefined, installed: string | undefined): boolean {
  const a = /^(\d+)\.(\d+)\.(\d+)$/.exec(channel ?? '')
  const b = /^(\d+)\.(\d+)\.(\d+)$/.exec(installed ?? '')
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i])
    if (d !== 0) return d > 0
  }
  return false
}

/** up 结果里 service 追加的只读核验载荷（verifyAuth：凭据六态 + provider 定义
 *  面）。面板只消费状态做文案；providerState 不落 store（2026-12-25「后续接入」：
 *  只走运行时 lastCred / job result——store 里 providerState 不入持久化的断言
 *  必须保持）。 */
interface UpVerify {
  ok?: boolean
  credentialState?: string
  detail?: string
  provider?: { state?: string; detail?: string; checks?: Array<{ id: string; ok: boolean; reason?: string }> }
}

/** 凭据六态 → 状态行用词。verified 之外一律信息性基调——unknown 是「不能确认」
 *  （证据不可得，不是坏消息），不上「失败/错误」字样。 */
function credStatePhrase(state: string | undefined): string {
  switch (state) {
    case 'verified': return '凭据已验证'
    case 'staged': return '凭据预置待验证'
    case 'partial': return '凭据部分生效'
    case 'failed': return '凭据同步失败'
    case 'refused': return '凭据未同步'
    default: return '凭据不能确认'
  }
}

/**
 * up 健康后的核验回显行（落既有 syncResult 展示位——配置卡动作区）。文案口径
 * （规格 §4 硬约束）：只有「凭据 verified ∧ 定义面 verified」才说「定义已核验」；
 * HTTP 可达只说「HTTP 健康」，不与定义核验混同；providerState n/a 是「未比对——
 * 控制端未配置」、unknown 是「证据不可得——稍后重跑 verify-auth」，一律信息性，
 * 不渲染成错误；全行不出现无限定的「就绪」。verify 不在场（老 service /
 * needsConsent 路径）返回 undefined——不渲染。
 */
function upVerifyLine(verify: UpVerify | undefined): string | undefined {
  if (!verify) return undefined
  const defState = verify.provider?.state
  const def = defState === 'n/a' ? 'Provider/默认模型未比对——控制端未配置'
    : defState === 'partial' ? 'Provider/默认模型定义未全过——重跑 verify-auth'
      : defState === 'refused' ? 'Provider/默认模型期望不可公式化——修配置后重跑'
        : defState === 'verified' && verify.credentialState === 'verified' ? 'Provider/默认模型定义已核验'
          : defState === 'verified' ? 'Provider/默认模型定义面通过——凭据面未全过'
            : 'Provider/默认模型证据不可得——稍后重跑 verify-auth'
  return `HTTP 健康；${credStatePhrase(verify.credentialState)}；${def}`
}

export function RemoteInstance(props: { request: RequestFn; host: HostClient | null }) {
  const { request, host } = props
  const [rows, setRows] = useState<InstanceRow[]>([])
  /** per-scope busy：一台服务器的操作不再抹掉另一台的按钮状态（单字符串时代的病）。
   *  终审R7#2：同一 scope 写 job 与豁免只读动作可以并发——busy 必须是 label 集合，
   *  不能单槽覆写/收尾 delete（启动中点日志会把 up 的 loading/提示状态抹掉）。 */
  const [busy, setBusy] = useState<Record<string, string[]>>({})
  const busyHas = (scope: string, label: string) => (busy[scope] ?? []).includes(label)
  /** 同卡写互斥的锁（H7 U1⑥）：只记**写操作**（label 前缀在 WRITE_BUSY_TEXT 里的）。
   *  与 busy 的展示集合刻意分离，但两者都按 label 集合管理（终审R7#2）：豁免动作
   *  （日志/详情/打开界面/检查更新，scope 同为 row.id）与在跑写 job 可并存，各自
   *  收尾只移除自己的 label，不会把写 job 的锁提前放掉。写锁只由写动作自己加减，
   *  豁免动作碰不到它。 */
  const [writeLocks, setWriteLocks] = useState<Record<string, string>>({})
  /** 错误带**作用域**：`page`（读列表失败）贴顶部；某台服务器的 id 则贴**那张卡**里——
   *  列表长了以后，用户在卡片中部操作失败，顶部横幅在屏幕外，等于没报错。 */
  /** 页/卡两级错误。`kind:'load'` 只给**读列表失败**——它是唯一「service 不可达」
   *  的横幅（标题 + 怎么拉起 + 重试，H7 U3a③）；表单校验等动作错误同样落 page
   *  scope，但不是 service 问题，横幅保持中性标题（别张冠李戴）。 */
  const [error, setError] = useState<{ scope: string; message: string; kind?: 'load' } | null>(null)
  /** 首屏是否还在读列表。没有它，服务慢的时候会先闪一下「还没有服务器」。 */
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState<FormState | null>(null)
  /** H7 U3b⑥：「高级（可选）」折叠的展开态。字段全住在 form 状态对象里，折叠
   *  只是不渲染——保存始终携带全部字段。每次打开表单回到第一屏（收起）。 */
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [defaults, setDefaults] = useState<Defaults | null>(null)
  /** 密钥快选候选（打开表单时枚举一次）；null = 还没回来。 */
  const [sshIdList, setSshIdList] = useState<SshIdentityList | null>(null)
  /** 归属模型（0.11.4）：每台服务器自己的全部附属卡状态。写一律走 patchCard（函数式
   *  更新），读一律走 card(id)（缺省 EMPTY）——不再有 `xxxFor?.id === row.id` 的门牌。 */
  const [cards, setCards] = useState<Record<string, ServerCards>>({})
  /** 卸载旗标（preflight 第 1 轮评审修复）：job 轮询协程是组件里唯一不挂在 effect
   *  上的后台活动——裸 async 循环（1 秒一 tick，job 最长 10 分钟），测试清理/真实
   *  宿主把面板卸载后它还活着。卸载后它对 React 的任何一次 dispatch（setCards/
   *  setRows/setWriteLocks…）在 jsdom 环境拆掉后都会摸到已消失的 window（react-dom
   *  requestUpdateLane），以 unhandled rejection 打红整轮测试。卸载 = 轮询协程在
   *  下一次 tick 顶部永久挂起：job 由 service 继续跑，回到面板靠 refresh 对账。 */
  const disposedRef = useRef(false)
  useEffect(() => () => { disposedRef.current = true }, [])
  /** 终审R11#3：列表响应序号——先发后至的旧 list 不许覆盖较新状态。 */
  const rowsSeqRef = useRef(0)
  /** 终审R11#4：卸载后把协程永久挂起（所有 await 之后统一走这里，绝不 dispatch）。 */
  const suspendIfDisposed = useCallback(async () => {
    if (disposedRef.current) await new Promise<never>(() => {})
  }, [])

  const patchCard = useCallback((id: string, patch: Partial<ServerCards> | ((c: ServerCards) => Partial<ServerCards>)) => {
    setCards((prev) => {
      const cur = prev[id] ?? EMPTY_CARDS
      const next = { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) }
      if (!next.tree) next.tree = EMPTY_TREE
      return { ...prev, [id]: next }
    })
  }, [])
  const dropCard = useCallback((id: string) => {
    setCards((prev) => {
      if (!(id in prev)) return prev
      const { [id]: _gone, ...rest } = prev
      return rest
    })
  }, [])
  /** 配置树的一组小写手（读写都落到本机 tree 里）。 */
  const patchTree = useCallback((id: string, patch: Partial<ServerCards['tree']>) => {
    setCards((prev) => {
      const cur = prev[id] ?? EMPTY_CARDS
      return { ...prev, [id]: { ...cur, tree: { ...cur.tree, ...patch } } }
    })
  }, [])
  /** 读某台服务器的卡状态；没有就是 EMPTY（稳定引用，渲染 gate 用 `c.pair` 即可）。 */
  const card = (id: string): ServerCards => cards[id] ?? EMPTY_CARDS
  /** D1 动作代际：动作（开卡/重开卡）各自取新一代号，SubCard 以它为 key——动作再
   *  拉起时子卡重挂、`defaultOpen` 重新生效（折叠态不会吞掉重新进入的锚文本）；
   *  内容刷新（diff 复读/日志轮询）沿用旧代号，不重挂、不重置用户折叠态。 */
  const cardGen = useRef(0)
  const nextGen = () => ++cardGen.current

  const fetchRows = useCallback(async (): Promise<InstanceRow[]> => {
    const reply = await post<{ instances: InstanceRow[] }>(request, '/remote-instance', { op: 'list' })
    return reply.instances ?? []
  }, [request])

  const op = useCallback(
    /** `actx`（H7 U1① 回归修复）：动作上下文，op 启动 job 轮询时把**这次动作自己的
     *  jobId** 回填进去——run 的收尾刷新据此判定"轮询已把列表带到最新"。只在 ctx
     *  在场（轮询真的带每秒 fetchRows）时回填：日志卡 5 秒 peerlog 轮询、configdiff
     *  复读这类无 ctx 的 job 调用不回填，永远影响不到任何动作的收尾刷新判定。
     *  `pollFresh`（终审R1#1）：**本 tick 的 fetchRows 是否已经跑过**——每 tick 开头
     *  置 false、fetchRows 成功后置 true。轮询请求本身失败的那条出口（catch）停在
     *  false：失败那一 tick 的 fetchRows 没跑，「列表已被带到最新」的前提不成立，
     *  run 的收尾刷新据此补跑（done/error/超时出口都是 true，#19 的跳过口径不变）。 */
    async <T,>(body: Record<string, unknown>, ctx?: { id: string; label: string }, actx?: { jobId?: string; pollFresh?: boolean }): Promise<T> => {
      const first = await post<{ jobId?: string } & T>(request, '/remote-instance', body)
      await suspendIfDisposed()
      if (first && typeof (first as { jobId?: string }).jobId === 'string') {
        const jobId = (first as { jobId: string }).jobId
        if (ctx && actx) actx.jobId = jobId
        // 操作台：job 启动即展开（本机键下）；已在跑的操作不被顶掉。写操作由写锁
        // 串行；只读动作（检查更新/日志）豁免写锁，仍可能与写 job 并发——并发时
        // 第二个 job 不占操作台（下面 phase==='running' 守卫保留第一个），结果各按
        // 自己的出口落回（H5§3.7#6 显式放弃队列化，现状记录于此——终审R4#6）。
        // 终审R4#3：首次 await 后同样要复核 disposedRef——卸载窗口里不 dispatch。
        if (ctx && !disposedRef.current) {
          patchCard(ctx.id, (c) => (c.console && c.console.phase === 'running' ? {} : {
            console: { label: ctx.label, jobId, startedAt: Date.now(), lines: [], phases: [], phase: 'running', chip: false },
          }))
        }
        const deadline = Date.now() + 10 * 60_000
        let lastState: string | undefined
        let pollFailures = 0
        while (Date.now() < deadline) {
          // 卸载 = 在 tick 顶部永久挂起（见 disposedRef 注）。挂起而非 break/throw：
          // 这条协程的任何下游（run 的 catch/finally）都会写 React 状态，挂起让它
          // 冻结在最无害的位置，绝不产生卸载后的 dispatch。
          if (disposedRef.current) await new Promise<never>(() => {})
          await new Promise((r) => setTimeout(r, 1_000))
          await suspendIfDisposed()
          // 本 tick 开场先记「列表还没被带到最新」——轮询请求失败抛错时它停在 false。
          if (actx) actx.pollFresh = false
          let reply: { job: { state: string; result?: T; error?: string }; logTail?: string[] }
          try {
            reply = await post<{ job: { state: string; result?: T; error?: string }; logTail?: string[] }>(
              request, '/remote-instance', { op: 'job', jobId })
          } catch (err) {
            // 终审R5#3：一次网络抖动不算 job 失败——轮询请求连续失败 3 次才判
            // error；并把错误标成 pollLost（结果未知：job 可能仍在对端跑完，
            // 调用方不许把它当业务失败记账）。
            pollFailures += 1
            if (pollFailures < 3) continue
            const lost = new Error((err as Error).message) as Error & { pollLost?: boolean }
            lost.pollLost = true
            // H7 U1⑤: 轮询请求失败 ≠ job 还在跑——操作台迁移 error 态，不再永驻
            // running（H5§3.7#5）；错误继续上抛，由 run 落卡级横幅。
            if (!disposedRef.current) patchCard(ctx?.id ?? '', (c) => (c.console && c.console.jobId === jobId && c.console.phase === 'running'
              ? { console: { ...c.console, phase: 'error', ok: false, summary: `轮询失败：${lost.message}` } } : {}))
            throw lost
          }
          pollFailures = 0
          await suspendIfDisposed()
          // 卸载落在 tick 中途（微任务窗口）时，本 tick 剩余的 dispatch 一并跳过。
          if (ctx && !disposedRef.current) {
            patchCard(ctx.id, (c) => (c.console && c.console.jobId === jobId
              ? { console: { ...c.console, lines: reply.logTail ?? c.console.lines } } : {}))
            try {
              const seq = ++rowsSeqRef.current
              const rowsNow = await fetchRows()
              await suspendIfDisposed()
              const rowsCurrent = seq === rowsSeqRef.current
              if (rowsCurrent) setRows(rowsNow)
              // 本 tick 的对账已发生——此后本轮的 done/error 出口都算「已带到最新」。
              if (actx) actx.pollFresh = true
              const st = rowsCurrent ? rowsNow.find((r) => r.id === ctx.id)?.status?.state : undefined
              if (st && !disposedRef.current) {
                // D5①：观察到的状态词 → 语义化阶段标签（检查中/安装中/启动中/完成/失败）。
                // 观察法的丢步局限见 instance-labels.phaseLabel 的注释——如实陈述，不假装完整。
                const label = phaseLabel(st)
                if (label !== lastState) {
                  lastState = label
                  const at = Date.now()
                  patchCard(ctx.id, (c) => (c.console && c.console.jobId === jobId && c.console.phase === 'running'
                    ? { console: { ...c.console, phases: [...c.console.phases, { text: label, at }] } } : {}))
                }
              }
            } catch { /* 列表读失败不影响 job 轮询本身 */ }
          }
          if (reply.job.state === 'done') {
            const result = reply.job.result as ({ ok?: boolean; detail?: string } | undefined)
            if (!disposedRef.current) patchCard(ctx?.id ?? '', (c) => (c.console && c.console.jobId === jobId
              ? { console: { ...c.console, phase: 'done', ok: result?.ok !== false, summary: result?.detail } } : {}))
            return reply.job.result as T
          }
          if (reply.job.state === 'error') {
            if (!disposedRef.current) patchCard(ctx?.id ?? '', (c) => (c.console && c.console.jobId === jobId
              ? { console: { ...c.console, phase: 'error', ok: false, summary: reply.job.error ?? '操作失败' } } : {}))
            throw new Error(reply.job.error ?? '操作失败')
          }
        }
        throw new Error('操作超时（10 分钟）')
      }
      return first as T
    },
    [request, fetchRows, patchCard, suspendIfDisposed],
  )

  /** 拉列表落行。`silent`（H7 U1①，终审R5#15 注释对齐实现）：不置页级错误、不清
   *  卡级错误（动作失败落的 scope=row.id 横幅）；但 silent 成功时**会**清掉已过期
   *  的 kind:'load'「连不上后台服务」页错（成功读到列表就证明它过期了）。run
   *  失败后的收尾刷新与面板轻轮询都用它。卸载后直接早退：孤儿协程的收尾刷新也
   *  绝不 dispatch。 */
  const refresh = useCallback(async (opts?: { silent?: boolean }) => {
    if (disposedRef.current) return
    const seq = ++rowsSeqRef.current
    try {
      const next = await fetchRows()
      // 终审R4#3 + R11#3：卸载发生在 await 期间、或更晚发出的 list 已先回来时，
      // 旧响应不许再 dispatch（否则旧状态会覆盖新状态）。
      if (disposedRef.current || seq !== rowsSeqRef.current) return
      setRows(next)
      // 归属清理（0.11.4）：服务器从列表消失（本机删/别处删/宿主删），它的全部卡
      // 与子状态一并消亡——重加同 id 不再复活旧日志/旧差异/旧操作台。
      setCards((prev) => {
        const alive = new Set(next.map((r) => r.id))
        const stale = Object.keys(prev).filter((id) => !alive.has(id))
        if (!stale.length) return prev
        const out = { ...prev }
        for (const id of stale) delete out[id]
        return out
      })
      if (!opts?.silent) setError(null)
      // 终审R1#2：silent 成功也要清过期的「后台服务不可达」页错——kind:'load' 声称
      // 读不到列表，而这次成功的 list 已经证明它过期了；不清的话屏幕上会同时挂着
      // 「连不上后台服务」横幅和一张正常读数的活列表。只清 load 页错：动作失败
      // 落的卡级错误（scope=row.id）与此无关，silent 模式照旧不碰。
      else setError((e) => (e && e.kind === 'load' ? null : e))
    } catch (err) {
      if (!disposedRef.current && seq === rowsSeqRef.current && !opts?.silent) setError({ scope: 'page', kind: 'load', message: (err as Error).message })
    } finally {
      if (!disposedRef.current && seq === rowsSeqRef.current) setLoading(false)
    }
  }, [fetchRows])

  // 宿主桥要先就绪：Panel 第一遍渲染时 host 还是 null，这时发请求只会拿到
  // 「宿主桥未就绪」——正常情况下它被紧接着的成功应答盖掉，服务慢时却会留在屏幕上。
  useEffect(() => { if (host) void refresh() }, [host, refresh])

  // H7 U1⑪（H5§3.7#13）：状态区每 15 秒重读同一份 list，面板此前只在挂载/动作后
  // 刷新——两个表面会各说各话。面板跟成同节奏的轻量轮询，silent 模式（失败不置
  // 页错、成功只清已过期的 kind:'load'「连不上后台服务」页错、不碰卡级错误、不闪
  // loading）；job 轮询的每秒 fetchRows 照旧在它前面。
  useEffect(() => {
    if (!host) return
    const t = setInterval(() => {
      void (async () => {
        try { await refresh({ silent: true }) } catch { /* 轻轮询失败不打扰 */ }
      })()
    }, 15_000)
    return () => clearInterval(t)
  }, [host, refresh])

  // The pins and the free local port are needed outside the form too (the plan
  // card names the app version), so they are fetched once on mount. 失败不再
  // 全静默：表单里的 pin 行会写「未知（原因）」。
  useEffect(() => {
    if (!host) return
    void op<Defaults>({ op: 'defaults' }).then(setDefaults).catch((err: Error) => {
      // 终审R4#6（H5§3.7#12）：兜底对象只留 Defaults 接口内字段（此前多带了接口外 bind）。
      setDefaults((d) => d ?? ({ localPort: 4610, instancePort: 2610, appVersion: '…', enginePin: '…', nodeRuntime: '…', taken: [], latestPack: { error: err.message }, engineLatest: { error: err.message } }))
    })
  }, [host, op])

  // 成功 → 3 秒后收起成结果 chip；失败保持展开。按机器签名依赖：哪台的台到了
  // done，哪台的收 chip，别的卡不动。
  const consoleSig = Object.values(cards).map((c) => (c.console ? `${c.console.phase}:${c.console.chip ? 1 : 0}` : '-')).join('|')
  // biome-ignore lint/correctness/useExhaustiveDependencies: 按 consoleSig 签名触发——cards 每帧都是新引用，依赖它会让 3 秒定时器每帧重建；due 的判定在 effect 内取一次快照
  useEffect(() => {
    const due = Object.entries(cards).filter(([, c]) => c.console?.phase === 'done' && !c.console.chip).map(([id]) => id)
    if (!due.length) return
    const t = setTimeout(() => {
      for (const id of due) patchCard(id, (c) => (c.console && c.console.phase === 'done' ? { console: { ...c.console, chip: true } } : {}))
    }, 3_000)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleSig, patchCard])

  // 「日志」打开期间 5 秒一轮询（实时快照）；折叠即停（open 标志，归属模型下
  // 多台可同时开着日志卡——逐台拉，互不干扰）。
  const logSig = Object.entries(cards).filter(([, c]) => c.logs?.open === true).map(([id]) => id).join('|')
  useEffect(() => {
    const ids = logSig ? logSig.split('|') : []
    if (!ids.length) return
    const timer = setInterval(() => {
      void (async () => {
        for (const id of ids) {
          try {
            const lines = await op<{ lines: string[] }>({ op: 'logs', id, tail: 80 })
            const peer = await op<PeerLogs>({ op: 'peerlog', id, lines: 60 })
            patchCard(id, (cur) => (cur.logs ? { logs: { lines: lines.lines ?? [], peer, gen: cur.logs.gen, open: cur.logs.open } } : {}))
          } catch { /* 一次轮询失败保持上次内容，下一轮再试 */ }
        }
      })()
    }, 5_000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logSig, op, patchCard])

  const run = async (label: string, fn: (actx: { jobId?: string; pollFresh?: boolean }) => Promise<unknown>, scope = 'page') => {
    setBusy((b) => ({ ...b, [scope]: [...(b[scope] ?? []), label] }))
    // 只清本 scope 的旧错误：别的卡的横幅不该被这张卡的新动作顺手抹掉。
    setError((e) => (e && e.scope === scope ? null : e))
    // 写操作按 label 前缀自分类（WRITE_BUSY_TEXT 恰好只收写 op），上写锁；
    // 豁免动作不参与锁，也就无法经由 busy 槽覆写把锁提前放掉。
    const head = label.includes(':') ? label.slice(0, label.indexOf(':')) : label
    const isWrite = WRITE_BUSY_TEXT[head] !== undefined
    if (isWrite) setWriteLocks((m) => ({ ...m, [scope]: label }))
    // 动作上下文：fn 里的 op 启动带轮询的 job 时回填 jobId（见 op 注）。
    const actx: { jobId?: string; pollFresh?: boolean } = {}
    let failed = false
    try {
      await fn(actx)
    } catch (err) {
      failed = true
      // 卸载后的落败不写状态（见 disposedRef 注）——job 型 fn 会在轮询协程里等，
      // 卸载后它挂起，本分支只可能由微任务级的失败在卸载窗口里触发。
      if (!disposedRef.current) setError({ scope, message: (err as Error).message })
    } finally {
      // 卸载后锁/busy 随组件状态一起消亡，收尾刷新也不做——一概不再 dispatch。
      if (!disposedRef.current) {
        // H7 U1①: 失败也要把列表对回真实状态（此前只在 fn 成功后刷新，失败后提示
        // 与主动作一直滞留旧的 observed 态，H5§3.7#19）。但不是简单挪进 finally——
        //   · refresh 成功会清错误、失败会置 page 级错误：失败路径用 silent 模式，
        //     别把刚落的卡级错误顶掉/抹掉；
        //   · finally 里再抛错会逃出 catch 成未处理拒绝：独立 try/catch 包住；
        //   · job 型动作轮询期间已每秒 fetchRows，收尾刷新跳过防重复——判定不再用
        //     全局轮询计数（日志卡 5 秒 peerlog 轮询也推它，会误跳 patch/save/
        //     delete/ignoreadd/ignoreremove 的收尾刷新），改认**本次动作对应 job**：
        //     op 回填 jobId + pollFresh（本 tick 的 fetchRows 是否真跑过，终审R1#1）；
        //     轮询请求本身失败的出口停在 pollFresh=false——那一 tick 没对账、job 还
        //     可能在对端跑完，前提不成立 → 照旧补一次 silent 刷新（U1① 自述）；
        //     done/error/超时出口 pollFresh=true，#19 的跳过口径不变；
        //   · label==='refresh' 的 fn 本身就是 refresh，再来一次是双倍读列表。
        const polled = actx.jobId !== undefined && actx.pollFresh === true
        if (!polled && label !== 'refresh') {
          try {
            await refresh({ silent: failed })
          } catch { /* 收尾刷新不许影响原动作的成败结论 */ }
        }
        // 终审R4#3：收尾刷新 await 之后也要复核 disposedRef 再 dispatch 清理。
        if (!disposedRef.current) {
          // 终审R5#2：写锁与 busy 要等收尾刷新落完才释放——否则刷新在途时按钮
          // 已可点，同卡下一发写能插入，旧 finally 再清 busy/清错会抹掉新动作。
          if (isWrite) {
            setWriteLocks((m) => {
              // 只放自己上的锁：若槽已被同卡的另一个写覆写（理论上锁着点不进），别误放。
              if (m[scope] !== label) return m
              const { [scope]: _released, ...rest } = m
              return rest
            })
          }
          setBusy((b) => {
            const cur = b[scope]
            if (!cur || !cur.includes(label)) return b
            const next = { ...b }
            const rest = cur.filter((x) => x !== label)
            if (rest.length > 0) next[scope] = rest
            else delete next[scope]
            return next
          })
        }
      }
    }
  }

  /** 打开表单：默认值来自 service（本机端口是**实测**空闲的，不是猜的）。
   *  H7 U3b⑥：折叠回第一屏；H7 U3b⑥/#18：表单开着时列表互斥隐藏（下方渲染 gate）。 */
  const openForm = (row?: InstanceRow) => {
    setAdvancedOpen(false)
    setSshIdList(null)
    // 密钥快选候选：打开表单即枚举本机 ssh 身份材料（只读元数据；失败如实降级
    // 成「无候选 + 手输」，不打断表单）。
    void op<SshIdentityList>({ op: 'sshidentities' })
      .then((list) => setSshIdList(list?.candidates ? list : { candidates: [] }))
      .catch(() => setSshIdList({ candidates: [], error: '本机 ssh 身份枚举失败——可直接填密钥路径' }))
    void run('defaults', async () => {
      const d = await op<Defaults>({ op: 'defaults' })
      setDefaults(d)
      setForm(row
        ? {
            id: row.id,
            name: row.name ?? '',
            host: row.host,
            user: row.user ?? '',
            port: String(row.port),
            sshAuth: row.sshAuth === 'password' ? 'password' : 'key',
            // 密码永不回显：留空表示"不改"，填了才覆盖。
            sshPassword: '',
            sshKeyPath: row.sshKeyPath ?? '',
            sshAlias: row.sshAlias ?? '',
            provision: row.provision === 'reuse' ? 'reuse' : 'push',
            egress: row.egress ?? 'auto',
            bind: row.bind === 'lan' ? 'lan' : 'loopback',
            instancePort: String(row.instancePort),
            localPort: String(row.localPort),
            reconnect: row.reconnect !== false,
            restoreOnStart: row.restoreOnStart !== false,
          }
        : { ...EMPTY_FORM, instancePort: String(d.instancePort), localPort: String(d.localPort) })
    })
  }

  const save = () => run('save', async () => {
    if (!form) return
    const host0 = form.host.trim()
    if (!host0) throw new Error('需要主机地址')
    const port = Number(form.port)
    if (!Number.isFinite(port) || port < 1 || port > 65535) throw new Error('SSH 端口不合法')
    const payload: Record<string, unknown> = {
      host: host0,
      name: form.name.trim() || undefined,
      user: form.user.trim() || undefined,
      port,
      sshAuth: form.sshAuth,
      // 密钥快选落地：别名优先、互斥写入；不选 = 双空串（store 里 '' = 默认身份，
      // patch 语义下空串是显式「清除」，undefined 会被 JSON 丢掉清不掉旧值）。
      sshKeyPath: form.sshAlias.trim() ? '' : form.sshKeyPath.trim(),
      sshAlias: form.sshAlias.trim(),
      provision: form.provision,
      egress: form.egress,
      bind: form.bind,
      instancePort: Number(form.instancePort),
      localPort: Number(form.localPort),
      reconnect: form.reconnect,
      restoreOnStart: form.restoreOnStart,
    }
    // 新增的缺省 pin = 渠道最新（裁决 2026-10-24）；查不到时留给后端常量兜底。
    if (!form.id && defaults?.latestPack?.version) payload.appVersion = defaults.latestPack.version
    // 密码只在填了的时候进 payload：空 = 保留原值（后端也不会回显）。
    if (form.sshAuth === 'password' && form.sshPassword) payload.sshPassword = form.sshPassword
    if (form.sshAuth === 'key') payload.sshPassword = undefined
    if (form.id) await op({ op: 'patch', id: form.id, payload })
    else await op({ op: 'add', payload })
    // 0.11.3：lan → loopback 时防火墙规则不会自己消失——摆出收尾卡（含关闭按钮）。
    const prev = form.id ? rows.find((r) => r.id === form.id) : undefined
    if (form.id && prev?.bind === 'lan' && form.bind !== 'lan') patchCard(form.id, { lanClose: { gen: nextGen() } })
    setForm(null)
  }, form?.id ?? 'page')

  /** 收回此前为实例端口开的防火墙规则（needsSudo 时带一次密码重试，即用即弃）。 */
  const closeLanPort = (id: string, sudoPassword?: string) => run(`lanclose:${id}`, async (actx) => {
    const reply = await op<LanCloseReply>({ op: 'lanclose', id, payload: sudoPassword ? { sudoPassword } : undefined }, { id, label: '关闭 LAN 端口' }, actx)
    patchCard(id, { sudoPw: '', lanClose: { reply, gen: card(id).lanClose?.gen ?? nextGen() } })
  }, id)

  const plan = (id: string) => run(`plan:${id}`, async (actx) => {
    const reply = await op<PlanDetail>({ op: 'plan', id }, { id, label: '检查更新' }, actx)
    // H7 U1②: 「检查更新」是失败态指定的出口之一——重新对账**成功**，旧失败记录让位。
    // 终审R3#6：ssh 不可达的 plan 也会正常 resolve（bridge 返回 reachable:false）——
    // 那不是"弄清原因"，启动失败闸不许被一次没达成的对账放掉；只有可达的对账才清。
    patchCard(id, {
      plan: { reply, gen: nextGen() }, confirmInstall: false, confirmUpgrade: false,
      // 检查是对账出口：可达的对账让「上次启动失败」与缺备件同意卡一并向最新
      // 事实让位（同意卡的清单来自上一次 up 的实测，检查后可能已过期）。
      ...(reply.reachable ? { lastFail: undefined, upConsent: undefined } : {}),
    })
  }, id)

  const applyNow = (row: InstanceRow, reuse = false) => run(`apply:${row.id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string }>({ op: 'apply', id: row.id, payload: { confirm: true } }, { id: row.id, label: reuse ? '复用检查' : '安装' }, actx)
    // ok:false 过去被静默丢弃（只有徽章小字）——现在就是这张卡该喊出来的错误。
    if (r && r.ok === false) throw new Error(r.detail || (reuse ? '复用检查未通过' : '安装未通过'))
    patchCard(row.id, { confirmInstall: false, plan: undefined, lastFail: undefined, upConsent: undefined })
  }, row.id)

  const upgradeNow = (row: InstanceRow, to: string, keepOld = false) => run(`upgrade:${row.id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string } & { from?: string; to?: string }>(
      // keepOld 仅在打开「保留旧版本槽位」开关时携带（service 同款条件透传：
      // 默认路径保持 {}，manager 走「升级成功后自动清理旧版本槽位」）。
      { op: 'upgrade', id: row.id, payload: { to, ...(keepOld ? { keepOld: true } : {}) } }, { id: row.id, label: `升级到 ${to}` }, actx)
    if (r && r.ok === false) throw new Error(r.detail || '升级未通过')
    patchCard(row.id, { confirmUpgrade: false, plan: undefined, lastFail: undefined })
  }, row.id)

  const upNow = (id: string, confirm = false) => run(`up:${id}`, async (actx) => {
    let r: { ok?: boolean; detail?: string; needsConsent?: boolean; actions?: string[]; verify?: UpVerify }
    // 终审R8#1：停用是配置事实，不是「启动失败」——409 不写 lastFail，避免把启动键
    // 锁成面板内没有出口的「上次启动失败」（检查更新对停用同样 409）。
    const disabledReply = (msg?: string) => Boolean(msg && msg.includes('实例已停用'))
    try {
      // confirm === true 是同意卡（下方 upConsent 块）确认后的重发——service 把它
      // 变成 yes:true，桥端缺备件时直接备货（不再回 needsConsent，无自动循环）。
      r = await op<{ ok: boolean; detail: string; needsConsent?: boolean; actions?: string[]; verify?: UpVerify }>(
        { op: 'up', id, ...(confirm ? { payload: { confirm: true } } : {}) },
        { id, label: confirm ? '启动（先备货）' : '启动' }, actx)
    } catch (err) {
      // 终审R5#3：轮询丢失 ≠ 启动失败（job 可能仍在对端跑完）——不写 lastFail
      // （不把启动键锁死成「上次启动失败」），只报结果未知。
      if ((err as { pollLost?: boolean }).pollLost) {
        throw new Error(`与后台的连接中断：启动结果未知（${(err as Error).message}）——先点「检查更新」看状态`)
      }
      if (disabledReply((err as Error).message)) throw err
      // H7 U1②: 失败对账的取材——「上次启动失败」记在本卡名下，C6 提示与主动作
      // 禁用原因都读它（直败型没有 job 横幅兜着，更不能静默）。
      patchCard(id, { lastFail: { op: 'up', label: '启动', message: (err as Error).message } })
      throw err
    }
    if (r && r.needsConsent === true) {
      // needsConsent ≠ 失败（0ec0540c 握手）：缺备件、一个字节都没写。不写
      // lastFail（启动键不被锁成「上次启动失败」），摆出清单 + 确认控件等用户
      // 点头；取消即清卡。绝不在这里自动重发——写远程机器必须过人手。
      // 操作台摘要换面板口径：桥端 detail 是「加 --yes 执行」的 CLI 话术，面板
      // 有自己的确认控件，不让 CLI 旗子上屏。
      patchCard(id, (c) => ({
        upConsent: { actions: r.actions ?? [], detail: r.detail },
        lastFail: undefined,
        ...(c.console && c.console.phase !== 'running' ? { console: { ...c.console, summary: '缺启动备件——先备货再启动（等确认）' } } : {}),
      }))
      return
    }
    if (r && r.ok === false) {
      if (disabledReply(r.detail)) throw new Error(r.detail || '启动未通过')
      patchCard(id, { lastFail: { op: 'up', label: '启动', message: r.detail || '启动未通过' }, upConsent: undefined })
      throw new Error(r.detail || '启动未通过')
    }
    // 只读核验回显（2026-12-25「后续接入」）：service 在 up 健康后追加的
    // verifyAuth 载荷按文案映射区渲染成一行状态文字，落既有 syncResult 展示位
    // （配置卡动作区——终审R3#11 的唯一渲染点；配置卡未开时不写，syncauth 同
    // 口径）。unknown/refused 一律信息性：这行永远不触发错误横幅，up 的成败
    // 只归 manager.up 自己。
    const verifyLine = upVerifyLine(r.verify)
    patchCard(id, (c) => ({
      lastFail: undefined,
      upConsent: undefined,
      ...(verifyLine && c.config ? { syncResult: verifyLine } : {}),
    }))
  }, id)

  const downNow = (id: string) => run(`down:${id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string }>({ op: 'down', id }, { id, label: '停止' }, actx)
    if (r && r.ok === false) throw new Error(r.detail || '停止未通过')
    // 用户显式停止后，「上次启动失败」不再代表当前局面——清。
    patchCard(id, { lastFail: undefined })
  }, id)

  const openUi = (row: InstanceRow) => run(`url:${row.id}`, async () => {
    const reply = await op<{ url: string }>({ op: 'url', id: row.id })
    // The guest sandbox has no allow-popups, so window.open is blocked.
    // host.openUrl is the sanctioned "open externally".
    if (!host) throw new Error('OpenChamber 桌面端未连接，无法打开界面')
    await host.openUrl(reply.url)
  }, row.id)

  /** 打开配对卡：bind=lan 先取地址菜单（每地址一行），loopback 直接生成控制端
   *  转发链接——那是它唯一的正确候选。开卡顺手清本机的 sudo 残留与旧地址菜单。
   *  整个开卡动作共用一个 gen：占位与终态两次落卡不重挂（占位时 SubCard 已按
   *  defaultOpen 展开）。 */
  const openPairing = (row: InstanceRow) => run(`paircard:${row.id}`, async (actx) => {
    // 终审R3#4/#7：每次开卡/重新生成都把「已显示」复位——新 token 默认遮罩，
    // 不许沿用上一会话点过「显示」的状态（截屏泄露面）。
    const gen = nextGen()
    patchCard(row.id, { sudoPw: '', sudoRetryAddr: '', lan: undefined, linkShown: false, pair: { reply: { ok: true, detail: '正在读地址与防火墙状态…' }, gen } })
    if (row.bind !== 'lan') {
      const reply = await op<PairLink>({ op: 'pairlink', id: row.id }, { id: row.id, label: '创建配对链接' }, actx)
      patchCard(row.id, { pair: { reply, gen }, linkShown: false })
      return
    }
    const info = await op<LanInfo>({ op: 'laninfo', id: row.id }, { id: row.id, label: '读地址' }, actx)
    patchCard(row.id, {
      lan: { info },
      linkShown: false,
      pair: { reply: { ok: true, detail: info.ok && (info.addresses?.length ?? 0) > 0 ? '点哪个地址，链接的直连候选就是哪个；生成前会先实测并放行该地址的端口。' : (info.detail ?? '没拿到地址列表——仍可用控制端转发。') }, gen },
    })
  }, row.id)

  /** address 点名 LAN 直连候选（sudoPassword 需要时才带——即用即弃）。卡已开
   *  时沿用旧 gen（不重挂、不重置用户折叠态）。 */
  const makePairLink = (id: string, opts?: { address?: string; sudoPassword?: string }) => run(
    opts?.address ? `pairlink:${id}:${opts.address}` : `pairlink:${id}`,
    async (actx) => {
      const reply = await op<PairLink>({ op: 'pairlink', id, payload: opts }, { id, label: '创建配对链接' }, actx)
      patchCard(id, { sudoPw: '', sudoRetryAddr: reply.needsSudo && opts?.address ? opts.address : '', pair: { reply, gen: card(id).pair?.gen ?? nextGen() }, linkShown: false })
      if (reply.needsSudo || reply.link) {
        // 徽章要跟上刚发生的事（端口放行了/还差密码）。
        void op<LanInfo>({ op: 'laninfo', id }).then((info) => patchCard(id, { lan: { info } })).catch(() => { /* 菜单留着旧数据也能用 */ })
      }
    },
    id,
  )

  const showLogs = (id: string) => run(`logs:${id}`, async () => {
    // 控制端转发日志是**本进程**的（同步取）；远程机器两份要一次 ssh（job 型）。
    // peerlog 故意不带 ctx/actx：它的 job 轮询不做每秒 fetchRows，也不许把本动作
    // 记成「列表已被轮询带到最新」（H7 U1①）——收尾刷新照跑。
    const reply = await op<{ lines: string[] }>({ op: 'logs', id, tail: 80 })
    const peer = await op<PeerLogs>({ op: 'peerlog', id, lines: 60 })
    patchCard(id, { logs: { lines: reply.lines ?? [], peer, gen: nextGen(), open: false } })
  }, id)

  const showSecret = (id: string) => run(`secret:${id}`, async () => {
    const reply = await op<{ uiPassword: string; url: string }>({ op: 'uipassword', id })
    // 终审R3#4/#7：每次打开界面密码卡都回到遮罩态（不沿用上次的「显示」）。
    patchCard(id, { secret: { url: reply.url, uiPassword: reply.uiPassword, gen: nextGen() }, secretShown: false })
  }, id)

  const showConfigDiff = (id: string) => run(`configdiff:${id}`, async () => {
    const diff = await op<ConfigDiff>({ op: 'configdiff', id })
    // 打开即重置本机树状态（勾选/方向/折叠/拉回武装）——收起时它们已经随卡清掉了，
    // 这里是「同一张卡重开」的兜底。新 gen = 动作重开，SubCard 重挂重新展开。
    patchCard(id, { config: { diff, gen: nextGen() }, syncResult: '', tree: { ...EMPTY_TREE } })
  }, id)

  /** 三棵区域树 + 推/拉最小覆盖 + 覆盖数：全部从**本机**的 config 卡状态派生。
   *  纯函数（模块级），渲染时每行算自己的——不再有全局 memo。 */
  function cfgViews(c: ServerCards) {
    if (!c.config) return null
    const t = c.tree
    const trees = {
      add: buildFileTree(c.config.diff.add),
      change: buildFileTree(c.config.diff.change),
      peer: buildFileTree(c.config.diff.peerOnly),
      changePush: buildFileTree(c.config.diff.change.filter((rel) => t.directions[rel] !== true)),
      changePull: buildFileTree(c.config.diff.change.filter((rel) => t.directions[rel] === true)),
    }
    // 终审R4#6（H5§3.7#7）：「同一勾选表双语义」拆开——推读 checkedPush、
    // 拉读 checkedPull（change 区按每个叶子的方向选对应的表；peer 区照旧
    // checkedPull）。改勾选只改当前方向那张表，不再同时改推/拉两路计数。
    const changeChecked: Record<string, boolean> = {}
    for (const rel of c.config.diff.change) {
      changeChecked[rel] = t.directions[rel] === true ? (t.checkedPull[rel] ?? true) : (t.checkedPush[rel] ?? true)
    }
    return {
      trees,
      changeChecked,
      defaultOpen: c.config.diff.add.length + c.config.diff.change.length + c.config.diff.peerOnly.length < 50,
      push: [...minCover(trees.add, t.checkedPush, true), ...minCover(trees.changePush, t.checkedPush, true)],
      pull: [...minCover(trees.changePull, t.checkedPull, true), ...minCover(trees.peer, t.checkedPull, false)],
      overwrite: leafPaths(trees.changePull).filter((rel) => t.checkedPull[rel] ?? true).length,
      // 差异区头徽章用（配置差异卡视觉返工批）：change 区按方向计数的推/拉；
      // peer 区「删」的显式勾选数（0 不出徽章）。候选计数直接用 diff 数组长度。
      pushCount: c.config.diff.change.filter((rel) => t.directions[rel] !== true).length,
      pullCount: c.config.diff.change.filter((rel) => t.directions[rel] === true).length,
      deleteCount: leafPaths(trees.peer).filter((rel) => t.checkedDeletes[rel] ?? false).length,
      // 方向 A 表格：peer 区 ☑ = 按「仅拉回/删除」段选纳入操作——合并视图
      // （拉回 ∨ 删任一为真即视为已勾选），段选互斥由 onSegment/onCheck 维护。
      peerMerged: Object.fromEntries(
        c.config.diff.peerOnly.map((rel) => [rel, (t.checkedPull[rel] ?? false) || (t.checkedDeletes[rel] ?? false)]),
      ) as Record<string, boolean>,
    }
  }

  const clearSyncResult = (id: string) => patchCard(id, (c) => ({
    ...(c.config ? { syncResult: '' } : {}),
    ...(c.console && c.console.phase !== 'running' ? { console: undefined } : {}),
  }))

  const syncConfigNow = (id: string, dryRun: boolean) => run(`${dryRun ? 'dryrun' : 'syncconfig'}:${id}`, async (actx) => {
    const c0 = card(id)
    // 键格式契约：checkedDeletes 的文件键 = 相对对端配置目录的裸 posix 路径（写入侧
    // 段选/级联回调存叶子路径），服务端按 peerOnly 白名单精确匹配（syncconfig →
    // planConfigSync，不匹配静默丢弃）；`key:` 前缀是配置项键族（collection:key）。
    // 历史缺陷修复（2026-12-25）：此处曾要求 `file:` 前缀，而写入侧从未写过该前缀
    // ——deletes 恒为空，勾选的文件删除从未进过载荷。
    const deletes = Object.entries(c0.tree.checkedDeletes).filter(([k, v]) => v && !k.startsWith('key:')).map(([k]) => k)
    const keyDeletes = Object.entries(c0.tree.checkedDeletes).filter(([k, v]) => v && k.startsWith('key:')).map(([k]) => k.slice(4))
    // 树勾选的终端形态：`only` 用最小覆盖（目录整勾发目录，桥端按前缀展开）。
    // 空数组也是有效选择（只推合并后的配置文档）。
    const views = cfgViews(c0)
    const only = views ? views.push : []
    // 终审R7#1：op 抛错（job error/初始 POST 失败/轮询中断）时清掉配置卡里上一条
    // syncResult（可能是旧 OK 或另一个动作的 OK）——否则旧 OK 与卡级错误横幅同屏。
    try {
      const r = await op<{ ok: boolean; detail: string }>({ op: 'syncconfig', id, payload: { deletes, keyDeletes, only, dryRun } }, { id, label: dryRun ? '同步配置（试运行）' : '同步配置' }, actx)
      const diff = await op<ConfigDiff>({ op: 'configdiff', id })
      patchCard(id, { syncResult: `${r.ok ? '成功' : '失败'}：${r.detail}`, config: { diff, gen: card(id).config?.gen ?? nextGen() } })
    } catch (err) {
      clearSyncResult(id)
      throw err
    }
  }, id)

  const pullNow = (id: string, dryRun: boolean) => run(`${dryRun ? 'pulldry' : 'pullfiles'}:${id}`, async (actx) => {
    const paths = cfgViews(card(id))?.pull ?? []
    if (paths.length === 0) return
    try {
      const r = await op<{ ok: boolean; detail: string }>({ op: 'pullfiles', id, payload: { paths, dryRun } }, { id, label: dryRun ? '拉回（试运行）' : '拉回所选' }, actx)
      const diff = await op<ConfigDiff>({ op: 'configdiff', id })
      patchCard(id, { syncResult: `${r.ok ? '成功' : '失败'}：${r.detail}`, config: { diff, gen: card(id).config?.gen ?? nextGen() }, tree: { ...card(id).tree, pullArmed: false } })
    } catch (err) {
      clearSyncResult(id)
      throw err
    }
  }, id)

  const ignorePattern = (id: string, pattern: string) => run(`ignore:${id}`, async () => {
    // 后面的 configdiff 复读故意不带 ctx/actx（job 轮询不 fetchRows）——本动作的
    // 收尾刷新不许被记成已由轮询代劳（H7 U1① 回归修复的判定口径）。
    await op({ op: 'ignoreadd', id, payload: { pattern } })
    const diff = await op<ConfigDiff>({ op: 'configdiff', id })
    patchCard(id, { config: { diff, gen: card(id).config?.gen ?? nextGen() } })
  }, id)

  const unignorePattern = (id: string, pattern: string) => run(`unignore:${id}`, async () => {
    await op({ op: 'ignoreremove', id, payload: { pattern } })
    const diff = await op<ConfigDiff>({ op: 'configdiff', id })
    patchCard(id, { config: { diff, gen: card(id).config?.gen ?? nextGen() } })
  }, id)

  const syncAuthNow = (id: string) => run(`syncauth:${id}`, async (actx) => {
    // 终审R4#1 + R5#1：失败（含 op 抛错：job error/轮询中断/初始 POST 失败）时
    // 都把配置卡里上一条成功回显清掉——否则旧「OK …」行与卡级错误横幅同屏
    // 自相矛盾。终审②：ok:false 交给 run 落卡级横幅。
    let r: { ok: boolean; detail: string }
    try {
      r = await op<{ ok: boolean; detail: string }>({ op: 'syncauth', id }, { id, label: '同步凭据' }, actx)
    } catch (err) {
      clearSyncResult(id)
      throw err
    }
    // 终审R3#11：syncResult 的唯一渲染点在配置卡动作区；配置卡未开时不写
    // （凭据漂移行直达按钮路径的成功反馈是下一轮刷新后漂移徽章消失）。
    if (!r.ok) {
      clearSyncResult(id)
      throw new Error(r.detail || '同步凭据失败——远程机器没有返回原因')
    }
    // 文案映射（规格 §6.5，零 UI 改版）：staged/partial/unknown 不是「成功」，
    // 前缀词如实降级；verified 才是成功。
    const word = (r as { credentialState?: string }).credentialState === 'staged' ? '预置待验证'
      : (r as { credentialState?: string }).credentialState === 'partial' ? '部分生效'
        : (r as { credentialState?: string }).credentialState === 'unknown' ? '不能确认'
          : '成功'
    patchCard(id, (c) => (c.config ? { syncResult: `${word}：${r.detail}` } : {}))
  }, id)

  const copy = async (label: string, text: string, scope = 'page') => {
    if (!host) throw new Error('OpenChamber 桌面端未连接，无法写剪贴板')
    await run(label, async () => { await host.writeClipboard(text) }, scope)
  }

  const channelLatest = defaults?.latestPack?.version
  /** 引擎渠道最新（npm dist-tags.latest，裁决之二）；查不到就是 undefined，徽章不出现。 */
  const channelEngineLatest = defaults?.engineLatest?.version

  return (
    <div className="oc-stack">
      {/* 页面级错误（读列表失败）＝**唯一**来源（H7 U3a③，H6-03：此前横幅 + 组头
          「列表读取失败」同一件事说两遍）。kind='load' 才是 service 不可达：带
          「重试」+ 一句怎么拉起 service——错误没有下一步就只是噪音。其他 page 级
          错误（表单校验等）保持中性标题，不冒充 service 故障。它出现时**不显示
          空态**——请求失败了，我们并不知道有没有服务器，不能断言"还没有"。 */}
      {error?.scope === 'page' ? (
        error.kind === 'load' ? (
          <KitBanner
            tone="error"
            title="连不上 OCRC 的后台服务"
            body={`${error.message}。这个后台服务随 OpenChamber 桌面端启动：重启 OpenChamber 桌面端（或在扩展设置里重新启用 OCRC）就能把它拉起来。`}
            action={{ label: '重试', onClick: () => void run('refresh', async () => refresh()) }}
          />
        ) : (
          <KitBanner tone="error" title="出错了" body={error.message} />
        )
      ) : null}

      <span className="oc-muted oc-sm">把 OpenChamber 装到远程机器，然后用配对链接把它加进 app。</span>
      <div className="oc-row oc-row-between">
        <span className="oc-group-head">
          服务器
          <span className="oc-group-count">
            {/* H7 U3b⑥（H6-07）：填表时组头不计数也不说「还没有添加」——表单是
                当前的唯一事实，计数等回到列表再给。 */}
            {form ? undefined
              : error?.scope === 'page'
                ? undefined
                : loading && rows.length === 0
                  ? '正在读取…'
                  : rows.length > 0 ? `${rows.length} 台` : '还没有添加'}
          </span>
        </span>
        <div className="oc-row">
          {/* H7 U3b⑥（H6-07）：「取消」只在表单底部一枚——组头的添加/取消切换钮
              随表单撤下；「刷新」在填表时也是噪音（列表此刻被表单互斥隐藏），一并
              收掉。列表非空时才出「添加服务器」：空态自带同名主按钮，不摆两个。 */}
          {!form && rows.length > 0 ? (
            <KitButton size="sm" label="添加服务器" variant="default" loading={busyHas('page', 'defaults')} onClick={() => openForm()} />
          ) : null}
          {!form ? <KitButton size="sm" label="刷新" variant="ghost" loading={busyHas('page', 'refresh')} onClick={() => void run('refresh', async () => refresh())} /> : null}
        </div>
      </div>

      {/* 首屏骨架（H7 U3a③，H6-02）：首读不再是一行「正在读取…」——三张与真卡
          同构的骨架（标题/徽章/两行信息/分隔线/动作位），shimmer 左→右慢扫；
          列表到达整块替换，版面不再从「一行字」跳到「三张卡」。
          H7 U3b⑥/#18：表单开着时列表侧（骨架/空态/卡片）整体互斥隐藏——「表单+
          列表+某卡 job 运行」三态并存是 H5§3.7#18 的病灶（H6-08：编辑中还能对
          同一台机器点「启动」）。job 在 service 侧继续跑，console/chip 状态按卡
          保留，15 秒轮询照常对账，关表单即见最新。 */}
      {!form && loading && rows.length === 0 ? (
        <div className="oc-col">
          {[0, 1, 2].map((i) => (
            <div className="oc-card" aria-hidden="true" data-testid="oc-skeleton-card" key={i}>
              <div className="oc-row oc-row-between">
                <span className="oc-skel oc-skel-title" />
                <span className="oc-skel oc-skel-badge" />
              </div>
              <span className="oc-skel oc-skel-line oc-skel-line-60" />
              <span className="oc-skel oc-skel-line oc-skel-line-40" />
              <div className="oc-card-rule" />
              <div className="oc-row">
                <span className="oc-skel oc-skel-btn" />
                <span className="oc-skel oc-skel-btn" />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {form ? (
        <div className="oc-card">
          <span className="oc-card-title">{form.id ? `编辑 ${form.name || form.id}` : '添加服务器'}</span>
          {/* 终审R3#1：编辑档保存失败的错误 scope = form.id（save 的 run scope），而
              渲染 error?.scope === row.id 的行卡被表单互斥（下方 !form 门）整体隐藏——
              不在这里落横幅的话，清空主机点「保存」/patch 返回 400 点完毫无提示，
              只有点「取消」后才看见。新增档 scope='page' 走顶部横幅，不在此重复。 */}
          {form.id && error?.scope === form.id ? (
            <div className="oc-in"><KitBanner tone="error" title="出错了" body={error.message} /></div>
          ) : null}
          {/* H7 U3b⑥：第一屏 = 必填 3 字段（H6-07 口径：名称/主机/用户）+ 登录方式；
              其余 6 个有可用默认值的字段与 2 个连接开关收在「高级（可选）」。字段全住在
              form 状态对象里，第一屏只是渲染子集：保存始终携带全部字段。
              D7 三段式：第一屏分「连接」（名称/主机/用户）与「登录」（登录方式/SSH
              密码）两节；SSH 密码不再用空 cell 占位（H6-08 的旧口径）——登录节自己
              两列，密码档出现只填本节右列，上方「连接」节与下方布局零位移。 */}
          <KitSeparator label="连接" />
          <div className="oc-form">
            <div className="oc-form-cell">
              <KitField label="服务器名称" value={form.name} onChange={(v) => setForm({ ...form, name: v })} placeholder="EL7 box（留空则用 用户@主机）" />
            </div>
            <div className="oc-form-cell">
              <KitField label="主机" value={form.host} mono onChange={(v) => setForm({ ...form, host: v })} placeholder="192.0.2.10 或主机名" />
            </div>
            <div className="oc-form-cell">
              <KitField label="登录用户" value={form.user} mono onChange={(v) => setForm({ ...form, user: v })} placeholder="demo（留空=本机当前用户）" />
            </div>
          </div>
          <KitSeparator label="登录" />
          <div className="oc-form">
            <div className="oc-form-cell">
              {/* 选项原则：2 个互斥选项用分段开关（可见控件），不下拉；选中项的
                  hint 平移到分段下方，一句不丢。 */}
              <KitSegmented
                label="登录方式"
                value={form.sshAuth}
                options={[
                  { id: 'key', label: '密钥', hint: '用本机 ~/.ssh 与 ssh-agent（不弹密码提示）' },
                  { id: 'password', label: '密码', hint: '密码只存在控制端本机记录 ~/.ocrc/remote-instances.json（0600），登录时自动填入；不写到远程机器，接口不回显' },
                ]}
                onChange={(id) => setForm({ ...form, sshAuth: id === 'password' ? 'password' : 'key' })}
              />
            </div>
            {form.sshAuth === 'password' ? (
              <div className="oc-form-cell">
                <KitField
                  label="SSH 密码"
                  value={form.sshPassword}
                  password
                  onChange={(v) => setForm({ ...form, sshPassword: v })}
                  placeholder={form.id ? '留空 = 不改' : '远程账户密码'}
                  helper="密码档会禁用公钥：否则带口令的私钥会先被试，报的错与密码无关。"
                />
              </div>
            ) : null}
            {form.sshAuth === 'key' ? (
              <div className="oc-form-cell-wide">
                {/* 密钥快选（2026-12-25）：打开表单时枚举本机身份材料；不选 = 现状
                    默认身份 + agent（零回归）。手输路径是一等公民——密钥完全可能
                    住在 ~/.ssh 之外的任意路径。oc-form-cell-wide 不带 oc-form-cell
                    类：既有「登录节 1 cell（密钥档无密码格）」的守卫断言不因快选
                    失真。 */}
                <SshKeyPick
                  list={sshIdList}
                  valuePath={form.sshKeyPath}
                  valueAlias={form.sshAlias}
                  onPick={(p) => setForm({ ...form, sshKeyPath: p.keyPath ?? '', sshAlias: p.alias ?? '' })}
                />
              </div>
            ) : null}
          </div>

          {/* H7 U3b⑥：其余 6 个有可用默认值的字段 + 2 个连接行为开关 + 自动决定说明，收进
              「高级（可选）」折叠——只有这一层折叠（≤2 层）。SDK 没有折叠原语，
              用本地 disclosure（.oc-tree-caret 同款裸按钮 + aria-expanded 驱动
              chevron）。LAN 暴露面警示（U3a④）随「访问范围」住在同一格里：它是
              后果显示不是字段，不参与网格换列。 */}
          <button
            type="button"
            className="oc-form-advanced"
            aria-expanded={advancedOpen}
            data-testid="form-advanced-toggle"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <KitIcon name="chevron" size={12} />
            <span>高级（可选）</span>
          </button>
          {advancedOpen ? (
            <div className="oc-col">
              <div className="oc-form">
                <div className="oc-form-cell">
                  <KitField label="SSH 端口" value={form.port} mono onChange={(v) => setForm({ ...form, port: v })} />
                </div>
                <div className="oc-form-cell">
                  <KitSegmented
                    label="安装方式"
                    value={form.provision}
                    options={[
                      { id: 'push', label: '推送安装', hint: '控制端把运行时 + 锁定版本的 OpenCode + OpenChamber 推过去，远程机器不用联网' },
                      { id: 'reuse', label: '复用已安装', hint: '一个字节都不推：只检查运行时/应用/OpenCode，并把 OpenCode 锁定到已装的那版' },
                    ]}
                    onChange={(id) => setForm({ ...form, provision: id === 'reuse' ? 'reuse' : 'push' })}
                  />
                </div>
                <div className="oc-form-cell">
                  <KitSegmented
                    label="联网方式"
                    value={form.egress}
                    options={[
                      { id: 'auto', label: '自动（探测远程机器）', hint: '推荐：远程机器能自己出网就直连' },
                      { id: 'relay', label: '经本机转发', hint: '远程机器完全出不了网时用' },
                      { id: 'direct', label: '直连', hint: '远程机器有外网；本机转发不参与' },
                    ]}
                    onChange={(id) => setForm({ ...form, egress: id === 'relay' ? 'relay' : id === 'direct' ? 'direct' : 'auto' })}
                  />
                </div>
                <div className="oc-form-cell">
                  <KitSegmented
                    label="访问范围"
                    value={form.bind}
                    options={[
                      { id: 'loopback', label: '仅本机转发（默认）', hint: '实例只听远程机器的 127.0.0.1：走端口转发与官方 relay，不对外暴露' },
                      { id: 'lan', label: '局域网直连', hint: '实例听 0.0.0.0：同一局域网的设备可直连 http://远程IP:端口' },
                    ]}
                    onChange={(id) => setForm({ ...form, bind: id === 'lan' ? 'lan' : 'loopback' })}
                  />
                  {/* H7 U3a④（H6-34）：选了「局域网直连」就给一行独立的暴露面警示——
                      后果不能只藏在选中项 hint 里。 */}
                  {form.bind === 'lan' ? (
                    <div className="oc-row">
                      <span className="oc-icon oc-warn"><KitIcon name="warn" size={14} /></span>
                      <span className="oc-xs oc-warn">
                        这会把远程界面暴露给同一局域网的所有设备：没有 TLS，界面密码是唯一的门；防火墙会为此加一条永久放行规则（之后可用「关闭 LAN 端口」撤销）。只在可信内网用；下次启动生效。
                      </span>
                    </div>
                  ) : null}
                </div>
                <div className="oc-form-cell">
                  <KitField
                    label="远程端口"
                    value={form.instancePort}
                    mono
                    onChange={(v) => setForm({ ...form, instancePort: v })}
                    helper={defaults ? `OpenChamber 在远程机器上用的端口，默认 ${defaults.instancePort}；占用情况在检查里说（看得到就说，看不到就说看不到）` : undefined}
                  />
                </div>
                <div className="oc-form-cell">
                  <KitField
                    label="本机端口"
                    value={form.localPort}
                    mono
                    onChange={(v) => setForm({ ...form, localPort: v })}
                    helper={defaults
                      ? `这台电脑上通往它的端口，实测空闲 ${defaults.localPort}；已占用：${defaults.taken.length ? defaults.taken.join(', ') : '无'}`
                      : undefined}
                  />
                </div>
              </div>

              <KitSeparator label="连接行为" />
              <div className="oc-row">
                <KitSwitch label="自动重连" checked={form.reconnect} onChange={(v) => setForm({ ...form, reconnect: v })} />
                <KitSwitch label="服务重启后恢复" checked={form.restoreOnStart} onChange={(v) => setForm({ ...form, restoreOnStart: v })} />
              </div>

              <KitSeparator label="自动决定（不是选项）" />
          <div className="oc-xs oc-muted">
            {`兼容档：按远程机器 glibc 判定${defaults ? '（glibc < 2.31 → 旧系统兼容版，终端组件专门重建）' : ''}　·　运行时：node v${defaults?.nodeRuntime ?? '…'}`}
          </div>
          <div className="oc-xs oc-muted">
            {defaults?.latestPack?.version
              ? `OpenChamber 锁定版本：渠道最新 ${defaults.latestPack.version}（新增时装这版；升级随时可到渠道最新）　·　OpenCode：新增装 ${defaults.enginePin}${channelEngineLatest ? `，升级时跟随渠道（当前最新 ${channelEngineLatest}，只升不降）` : '，升级时跟随渠道（只升不降）'}`
              : defaults?.latestPack?.error
                ? `OpenChamber 锁定版本：渠道最新未知（${defaults.latestPack.error}）——新增将用 ${defaults.appVersion} 兜底　·　OpenCode：新增装 ${defaults.enginePin}`
                : `OpenChamber 锁定版本：${defaults?.appVersion ?? '…'}　·　OpenCode：新增装 ${defaults?.enginePin ?? '…'}`}
          </div>
          <div className="oc-xs oc-muted">界面密码：添加时自动生成，只存在控制端；卡片里「界面密码」可看可复制（在浏览器里打开远程界面时要）。</div>
            </div>
          ) : null}

          {/* 「取消」全页只此一枚（H7 U3b⑥，H6-07：此前组头与表单底各一枚）。 */}
          <div className="oc-row">
            {/* H7 U1⑥（H5§3.7#14）：save 的 busy 键就是本卡 id（不是 `${op}:${id}`），
                这正是它此前逃出同卡互斥的原因——这里显式并锁（锁源 writeLocks）：
                该卡有写操作在跑时保存禁用。 */}
            <KitButton
              size="sm"
              label={form.id ? '保存' : '添加'}
              disabled={form.id ? writeLocks[form.id] !== undefined : false}
              title={form.id && writeLocks[form.id] ? `正在执行「${busyReason(writeLocks[form.id])}」——完成前这台机器的写操作先锁定，稍后再保存` : undefined}
              loading={busyHas(form.id ?? 'page', 'save')}
              onClick={() => void save()}
            />
            <KitButton size="sm" variant="ghost" label="取消" disabled={busyHas(form.id ?? 'page', 'save')} onClick={() => setForm(null)} />
          </div>
        </div>
      ) : null}

      {/* 空态居中（H7 U3a③，H6-01）：KitEmpty 本体已居中排版，外层让它吃满剩余
          高度——不再卡在画面上三分之一。 */}
      {!loading && !form && !error && rows.length === 0 ? (
        <div className="oc-empty-center">
          <KitEmpty
            title="还没有服务器"
            body="一台远程机器一条记录。装好之后用配对链接把它加进 app，它就会出现在「其他 OpenChamber 服务器」。"
            action={{ label: '添加服务器', onClick: () => openForm() }}
          />
        </div>
      ) : null}

      {/* H7 U3b⑥/#18（销账「表单+列表并存」）：互斥策略 = 表单开着列表整体隐藏，
          被编辑的机器不再在表单下方照常摆整套动作（H6-08：编辑中还能点「启动」）。 */}
      {!form && rows.map((row) => {
        const st = row.status
        const state = stateLabel(st?.state)
        const isUp = st?.state === 'online'
        // 终审R8#1：enabled=false 是配置事实——面板不再给可点的启动/检查更新，
        // 否则 service 409 会把启动键锁成「上次启动失败」且面板内无法解除。
        const isDisabled = st?.state === 'disabled'
        // 「装过没有」只看一件事：有没有探测到 OpenCode。在线本身就是证据。
        const provisioned = Boolean(st?.engine) || isUp
        const address = `${row.user ? `${row.user}@` : ''}${row.host}:${row.port}`
        const c = card(row.id)
        const cfg = cfgViews(c)
        /** 检查结果里的渠道最新优先（更新鲜），否则用挂载时取的那份。 */
        const planLatest = c.plan && c.plan.reply.latestPack && 'version' in c.plan.reply.latestPack ? c.plan.reply.latestPack.version : channelLatest
        const upgradeTo = !isDisabled && provisioned && planLatest && planLatest !== row.appVersion ? planLatest : undefined
        /** 裁决之二：引擎也跟渠道——已装 OpenCode 比 npm 渠道最新旧时提示（真决策在 upgrade 里，只升不降）。 */
        const engineUpgradeTo = !isDisabled && provisioned && isNewerEngine(channelEngineLatest, st?.engine?.version) ? channelEngineLatest : undefined
        /** 凭据漂移（2026-10-24：key 轮换后对端用旧 key 不可见）。只在有结论且
         *  drift 时出徽章；match 是好事不吵，unknown 是没查不是坏消息。 */
        const authDrift = st?.auth?.sync === 'drift' ? st.auth : undefined
        const showVersion = st?.liveApp ?? st?.app
        /** H7 U1②: 启动失败的「同一份事实」。提示与主动作禁用原因都从这取，失败后
         *  不再各说各话；新一轮启动进行中不算失败（那是 loading）。 */
        const startFail = c.lastFail?.op === 'up' && !isUp && !isDisabled && !busyHas(row.id, `up:${row.id}`) ? c.lastFail : undefined
        // 终审R7#15：错误原文可能自带「启动失败：」前缀，拼「上次启动失败——」时去掉，
        // 避免同屏出现「上次启动失败——启动失败：…」重复前缀。
        const startFailMessage = startFail ? startFail.message.replace(/^启动失败[：:]\s*/, '').replace(/^启动实例失败[：:]\s*/, '') : ''
        /** H7 U1⑥: 同卡写互斥——写操作进行中，其余写按钮禁用（带原因 title）。
         *  日志/详情/打开界面/检查更新（只读）豁免：job 最长 10 分钟，故障期恰需要
         *  它们。锁源是 writeLocks（只由写动作加减）；终审R7#2：busy 是同一 scope
         *  的 label 集合，豁免动作与在跑写 job 并存、各自收尾只移除自己的 label。 */
        const writeBusy = writeLocks[row.id]
        const writeLockTitle = writeBusy ? `正在执行「${busyReason(writeBusy)}」——完成前这台机器的写操作先锁定` : undefined
        const startLockTitle = startFail
          ? `上次启动失败——${startFailMessage}；先看「日志」或在「更多」菜单里「检查更新」弄清原因，别急着再点启动`
          : writeLockTitle
        /** D2 行动徽章（卡头至多 1 枚，tone=warning）：聚合 lastFail / 凭据漂移 /
         *  FAIL 闸 / 待确认——「需要处理」类事实从 prose 行与按钮 title 收敛到
         *  一处（官方「顶部状态徽章」形态）。passive 徽章，title 说第一因。 */
        const planFails = c.plan ? c.plan.reply.actions.filter((a) => a.startsWith('FAIL')) : []
        const consentWaiting = Boolean(c.upConsent) && !isUp && !isDisabled
        const needsAttention = Boolean(startFail) || consentWaiting || Boolean(authDrift) || planFails.length > 0
        const attentionTitle = startFail
          ? '上次启动失败——先查原因再启动'
          : consentWaiting
            ? '启动缺备件——等待确认'
            : authDrift
              ? '凭据与控制端不一致——卡内「同步凭据」可对齐'
              : `检查有 ${planFails.length} 项未通过——见检查结果`
        /** H7 U3b⑤：kebab 只收 界面密码/配置差异/编辑/移除 四个低频项 + 两个状态
         *  推进项——「停止」（产线安全向：误触即停机的动作加一道菜单摩擦）与
         *  「升级到 X」（H6-20：产线机风险不对称，撤出主按钮位；入口合并为一处，
         *  H5§3.7#2 的双入口两块 JSX 在这里销账）。「检查更新」是只读的对账出口
         *  （U1⑥豁免，仍可点）。写操作项（停止/升级）在写锁内禁用；MenuItem 没有
         *  title 槽——禁用原因经 KitMenu 的 title prop 写到 SDK 触发按钮本体
         *  （.oc-sdk-btn，唯一生成盒的元素；.oc-kit/.oc-menu-more 两层包裹都是
         *  display:contents），hover 可见（H3 规则 21；与下方触发器实现一致）。 */
        const menuItems: MenuItem[] = [
          ...(upgradeTo ? [{ id: 'upgrade', label: `升级到 ${upgradeTo}`, disabled: writeBusy !== undefined }] : []),
          ...(isUp ? [{ id: 'stop', label: '停止', disabled: writeBusy !== undefined }] : []),
          ...(provisioned && !isUp && !isDisabled ? [{ id: 'plan', label: '检查更新' }] : []),
          { separator: true },
          { id: 'configdiff', label: '配置差异与同步' },
          { id: 'secret', label: '界面密码' },
          { id: 'edit', label: '编辑' },
          { separator: true },
          { id: 'remove', label: '移除服务器', destructive: true },
        ]
        return (
          <div className="oc-card" key={row.id}>
            {/* ① 卡头（D2）：名称 + 状态徽章 + 至多 1 枚行动徽章（「需要处理」）。
                「可升级 X / OpenCode 可升级 X / 凭据不一致」不再占徽章层——
                升级事实进详情区的结构化 Row（tone=info），凭据漂移由卡内凭据行
                （直达按钮）与行动徽章表达。 */}
            <div className="oc-card-head">
              <span className="oc-card-title oc-truncate">{row.name ?? row.id}</span>
              <KitBadge label={state.label} tone={state.tone} />
              {needsAttention ? <KitBadge label="需要处理" tone="warning" title={attentionTitle} /> : null}
            </div>
            {/* ② 结构化字段区（D3）：地址 / 版本 / 网络 / 状态 / 下一步——一行一事实
                的 Row 语法，缺的字段写「未知」，不再是 60–100 字符的 prose 行。
                RM 间距密度档：行住 .oc-rows 零间隙栈（RM .list 同构），行距只由
                行自身垂直 padding 提供（CDP 实测单行 36.8→24.8px）。 */}
            <div className="oc-rows">
              <Row lead="地址" title={address} sub={row.sshAuth === 'password' ? '密码登录' : '密钥登录'} />
              {/* 实测版与 pin 不一致时两个都说（sub 带锁定版本）。 */}
              <Row
                lead="OpenChamber"
                title={showVersion ?? '未知'}
                sub={st?.liveApp && st.liveApp !== row.appVersion ? `锁定版本 ${row.appVersion}` : undefined}
              />
              <Row lead="OpenCode" title={st?.engine?.version ?? '未知'} />
              <Row lead="网络" title={networkLabel(st?.egress)} />
              {/* 这台卡自己产生的错误贴在这里：长列表下用户看不到页面顶部的横幅。
                  新挂载播 150ms fade+rise（H7 U4②；下同，只标一处）。 */}
              {error?.scope === row.id ? (
                <div className="oc-in"><KitBanner tone="error" title="出错了" body={error.message} /></div>
              ) : null}
              {/* 需要人管的状态才解释；在线不需要解释（它的解释在详情里）。 */}
              {st && st.state !== 'online' && st.detail ? <Row lead="状态" title={st.detail} /> : null}
              {/* 首跑动线：装完但没启动时，把下一步说出来——「创建配对链接」在装完前是隐藏的。
                  有新版时主推升级，但启动当前版永远是一条路。实测过在线的（observed 有版本）
                  不说「下一步」——启动会复用不重启，别吓人。
                  H7 U1②: 提示取材加入失败——上次启动失败时改说失败与出口（日志/检查更新），
                  不再滞留「下一步：启动」的旧口径。prose 压缩为 ≤40 字符摘要（D3）。 */}
              {provisioned && !isUp && !isDisabled && !busyHas(row.id, `up:${row.id}`) ? (
                startFail ? (
                  <Row
                    tone="warn"
                    lead="下一步"
                    title="先看「日志」或「检查更新」弄清原因"
                    sub={`上次启动失败${startFailMessage ? `——${startFailMessage}` : ''}`}
                  />
                ) : row.observed?.app ? (
                  <Row
                    lead="下一步"
                    title="启动会复用不重启"
                    sub={`此前在线（${row.observed.app}）${upgradeTo ? ` · 可升级到 ${upgradeTo}` : ''}`}
                  />
                ) : upgradeTo ? (
                  <Row lead="下一步" title={`启动当前版，或升级到 ${upgradeTo}`} sub={`已装好（${row.appVersion}）`} />
                ) : (
                  <Row lead="下一步" title="启动 → 创建配对链接" sub={`已装好（${row.appVersion}）`} />
                )
              ) : null}
              {/* 凭据漂移（H7 U3a①，H6-31）：行语法 + 状态图标 + **直达修法按钮**——
                  知道怎么修就给按钮，不再让用户自己绕「更多 → 配置差异 → 同步凭据」。
                  点完的结果不看 syncResult（那住在配置卡里）：成功 = 下一轮刷新后徽章
                  消失；失败 = 本卡错误横幅。机制说明（100+ 字符）已移入详情区对应
                  Row 的 sub（D3），本行 sub 压缩为一句修法摘要。 */}
              {authDrift ? (
                <div className="oc-sdk-row oc-row-wrap">
                  <span className="oc-icon oc-warn"><KitIcon name="warn" size={12} /></span>
                  <span className="oc-sdk-row-lead">凭据</span>
                  <span className="oc-sdk-row-main">
                    <span className="oc-sdk-row-title" title={`与控制端不一致${authDrift.reason ? `——${authDrift.reason}` : ''}`}>与控制端不一致{authDrift.reason ? `——${authDrift.reason}` : ''}</span>
                    <span className="oc-sdk-row-sub" title="「同步凭据」拷贝本机 auth.json 到远程（仅属主可读 0600），OpenCode 运行时立即生效。">「同步凭据」拷贝本机 auth.json 到远程（仅属主可读 0600），OpenCode 运行时立即生效。</span>
                  </span>
                  <KitButton
                    size="xs"
                    variant="outline"
                    label="同步凭据"
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `syncauth:${row.id}`)}
                    onClick={() => void syncAuthNow(row.id)}
                  />
                </div>
              ) : null}
            </div>

            {/* ④ 操作台（job 运行时自动展开；成功收起成 chip）——本机自己的。
                H7 U4②：挂载点只有这一个——操作台 ↔ chip 的换装发生在
                OperationConsole 的持久根内（容器不再卸载重挂），chip 侧的
                fade+rise 在组件里。 */}
            {c.console ? (
              <OperationConsole
                state={{ ...c.console, id: row.id }}
                onCollapse={() => patchCard(row.id, (cur) => (cur.console ? { console: { ...cur.console, chip: true } } : {}))}
                onExpand={() => patchCard(row.id, (cur) => (cur.console ? { console: { ...cur.console, chip: false } } : {}))}
                onCopyLogs={() => {
                  void copy(`copylog:${row.id}`, c.console!.lines.join('\n'), row.id)
                }}
              />
            ) : null}

            {/* 启动缺备件的同意卡（0ec0540c 握手的面板半边）：up 回 needsConsent
                （零写入）时摆出「将推送什么」的清单与一枚确认钮——确认带 confirm:true
                重发 up，取消即清卡；实例一旦在线或已停用，卡随事实消失。写互斥照常
                生效（up 在 WRITE_BUSY_TEXT 键表里，确认钮与启动键同一把锁）。 */}
            {c.upConsent && !isUp && !isDisabled ? (
              <div className="oc-col oc-in" data-testid={`up-consent-${row.id}`}>
                <KitBanner
                  tone="warning"
                  title="启动缺备件——先备货再启动？"
                  body="远程机器缺启动备件，刚才没有写入任何东西。确认后先把下面这些组件推送过去（与「安装」相同的写盘路径，已有文件先备份），随后自动启动；取消则什么也不做。"
                />
                <div className="oc-preview">
                  <div className="oc-preview-head">将推送的组件</div>
                  <div className="oc-rows">
                    {c.upConsent.actions.map((a, i) => <Row key={String(i)} lead="步骤" title={a} />)}
                  </div>
                </div>
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    label="先备货再启动"
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `up:${row.id}`)}
                    onClick={() => void upNow(row.id, true)}
                  />
                  <KitButton size="sm" variant="ghost" label="取消" onClick={() => patchCard(row.id, { upConsent: undefined })} />
                </div>
              </div>
            ) : null}

            <div className="oc-card-rule" />

            {/* ⑤ 动作行（H7 U3b⑤）：每卡至多 3 枚实按钮——主动作按状态推进
                （未安装 → 检查并安装 / 已停止 → 启动 / 在线 → 打开界面，同一枚
                primary 的 JSX 只有一份：H5§3.7#1 的「启动」双位并存在此销账——
                旧实现 upgradeTo 出现瞬间主按钮从「启动」换成「升级到 X」并重绘）+
                创建配对链接 + 日志（H3 规则 15 点名的高频核心操作，保持直显）。
                「停止」「升级到 X」「检查更新」在「···」菜单里。 */}
            <div className="oc-row">
              {isDisabled ? (
                <KitButton
                  size="sm"
                  label="已停用"
                  disabled
                  onClick={() => {}}
                  title={`实例已停用——先运行 ocrc remote set ${row.id} --enabled true 启用，再启动或检查`}
                />
              ) : !provisioned ? (
                <KitButton
                  size="sm"
                  label="检查并安装"
                  loading={busyHas(row.id, `plan:${row.id}`)}
                  onClick={() => void plan(row.id)}
                />
              ) : isUp ? (
                <KitButton size="sm" label="打开界面" loading={busyHas(row.id, `url:${row.id}`)} onClick={() => void openUi(row)} />
              ) : (
                <KitButton
                  size="sm"
                  label="启动"
                  disabled={Boolean(startFail) || writeBusy !== undefined}
                  title={startLockTitle}
                  loading={busyHas(row.id, `up:${row.id}`)}
                  onClick={() => void upNow(row.id)}
                />
              )}
              {/* 配对链接要求实例在跑，所以没装过就不摆出来（免得点了才发现不行）。
                  H7 U1⑥（评审阻塞项① + 终审①）：loopback 的 openPairing 直接发
                  pairlink 写操作，写锁键 = paircard（在 WRITE_BUSY_TEXT 键表里）——
                  在跑期间同卡其余写按钮禁用；反向（其他写在跑时本按钮禁用）由
                  writeBusy 判定承担。 */}
              {provisioned ? (
                <KitButton
                  size="sm"
                  variant="outline"
                  label="创建配对链接"
                  disabled={writeBusy !== undefined}
                  title={writeLockTitle}
                  loading={busyHas(row.id, `paircard:${row.id}`) || busyHas(row.id, `pairlink:${row.id}`)}
                  onClick={() => void openPairing(row)}
                />
              ) : null}
              {provisioned ? (
                <KitButton
                  size="sm"
                  variant="ghost"
                  label="日志"
                  loading={busyHas(row.id, `logs:${row.id}`)}
                  onClick={() => void showLogs(row.id)}
                />
              ) : null}
              <span className="oc-push" />
              {/* 菜单触发器（H7 U3b⑤）：「···」图标 + 展开态高亮（aria-expanded 由
                  SDK open/close 写在触发按钮上，样式见 guest.css .oc-menu-more）。
                  触发器不 loading 不禁用——job 期间菜单里的低频项（界面密码/配置
                  差异/编辑）仍要可达（U1⑥豁免精神），进度反馈由操作台承担。
                  禁用原因 title（评审⑪二轮）：KitMenu 把它写到 SDK 触发按钮本体
                  （.oc-sdk-btn，唯一确定生成盒子的元素）——.oc-menu-more 与
                  .oc-kit 两层包裹在 guest.css 里都是 display:contents，无盒。 */}
              <span className="oc-menu-more">
                <KitMenu
                  label="更多"
                  title={writeLockTitle}
                  variant="ghost"
                  size="sm"
                  items={menuItems}
                  onSelect={(id) => {
                    if (id === 'upgrade') patchCard(row.id, { confirmUpgrade: !c.confirmUpgrade, confirmInstall: false, upgradeKeepOld: false })
                    else if (id === 'stop') void downNow(row.id)
                    else if (id === 'plan') void plan(row.id)
                    else if (id === 'configdiff') void showConfigDiff(row.id)
                    else if (id === 'secret') void showSecret(row.id)
                    else if (id === 'edit') openForm(row)
                    else if (id === 'remove') patchCard(row.id, { remove: true })
                  }}
                />
              </span>
            </div>

            {/* 升级确认（写盘 + 重启实例，PRODUCT 零点四的一次显式确认）。
                「保留旧版本槽位」开关 = CLI upgrade --keep-old 的面板等价物：默认关
                （升级成功后自动清理旧版本槽位——CLI/面板既有口径），打开则保留、
                出问题可走 rollback 回退；横幅文案随开关联动，不摆静态一句话。 */}
            {c.confirmUpgrade && upgradeTo ? (
              <div className="oc-col oc-in">
                <KitBanner
                  tone="warning"
                  title={`升级到 ${upgradeTo}？`}
                  body={`会在远程机器写盘（升级成功后${c.upgradeKeepOld ? '保留旧版本槽位——出问题可回退到旧版' : '自动清理旧版本槽位'}），升级前在线的实例升级后自动重启装载新版。这台现在的锁定版本：${row.appVersion}。${engineUpgradeTo ? `OpenCode 将跟随渠道到 ${engineUpgradeTo}（只升不降）。` : 'OpenCode 跟随渠道（已是最新时不动）。'}`}
                />
                <div className="oc-row">
                  <KitSwitch
                    label="保留旧版本槽位"
                    checked={c.upgradeKeepOld === true}
                    title={c.upgradeKeepOld
                      ? '升级成功后保留旧版本槽位——出问题可回退到旧版'
                      : '默认关闭：升级成功后自动清理旧版本槽位；打开则保留（CLI upgrade --keep-old 等价）'}
                    onChange={(v) => patchCard(row.id, { upgradeKeepOld: v })}
                  />
                </div>
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    label={`确认升级到 ${upgradeTo}`}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `upgrade:${row.id}`)}
                    onClick={() => void upgradeNow(row, upgradeTo, c.upgradeKeepOld === true)}
                  />
                  <KitButton size="sm" variant="ghost" label="取消" onClick={() => patchCard(row.id, { confirmUpgrade: false })} />
                </div>
              </div>
            ) : null}

            {/* 移除是破坏性动作：先问一次（菜单里点出来，这里确认）。 */}
            {c.remove ? (
              <div className="oc-col oc-in">
                <KitBanner
                  tone="warning"
                  title="移除这台服务器？"
                  body="只删控制端的这条记录；远程机器上的实例会先被停掉（~/.ocrc/remote 不动）。"
                />
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    variant="destructive"
                    label="确认移除"
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `delete:${row.id}`)}
                    onClick={() => void run(`delete:${row.id}`, async () => {
                      await op({ op: 'delete', id: row.id })
                      // 归属清理：这条服务器的全部卡与子状态（含 console 残留）即刻消亡。
                      dropCard(row.id)
                    }, row.id)}
                  />
                  <KitButton size="sm" variant="ghost" label="取消" onClick={() => patchCard(row.id, { remove: false })} />
                </div>
              </div>
            ) : null}

            {/* ⑥ 详情（D1 SubCard）：事实 + 两个开关（配置项，不是动作）。行语法 =
                .oc-sdk-row（H7 U3a①，H6-09：值不再随标签长短漂移，全部对齐在同一
                条线上）。D2：升级事实从卡头徽章移到这里（tone=info 的结构化 Row）；
                凭据机制说明从凭据行 sub 移到这里（D3）。默认折叠，标题行即开合。 */}
            <SubCard
              title="详情"
              summary="端口 · OpenCode · 运行时 · 联网 · 上次结果（含两个连接开关）"
            >
                {/* RM 间距密度档：行段住 .oc-rows 零间隙栈（开关行留在外面，与行段
                    之间保持 SubCard body 的 section gap 6 = RM .section）。 */}
                <div className="oc-rows">
                  {upgradeTo ? (
                    <Row tone="info" lead="OpenChamber" title={`可升级到 ${upgradeTo}`} sub="渠道最新——入口在「···」菜单的「升级到」" />
                  ) : null}
                  {/* H7 U1⑨（H5§3.7#9）：UI 拿渠道最新比**对端实测引擎版**，服务端升级决策
                      比 store pin——基准不同就明说，不装成同一个结论。 */}
                  {engineUpgradeTo ? (
                    <Row
                      tone="info"
                      lead="OpenCode"
                      title={`可升级到 ${engineUpgradeTo}`}
                      sub="按远程机器实测版本判断，只升不降"
                      titleAttr={`按远程机器实测 OpenCode 版本（${st?.engine?.version ?? '未知'}）判断可升级；控制端升级只升不降，不会自动降级`}
                    />
                  ) : null}
                  {/* H7 U1⑧（H5§3.7#8）+ 终审R4#5：凭据结论读**最近一次探测**（rt
                      缓存 / store.observed；列表不重新 ssh，可能已过时）；检查结果里
                      的凭据行由 manager.plan 以 bust 强制现测。 */}
                  {authDrift ? (
                    <Row
                      lead="凭据"
                      title="结论的取材与时效"
                      sub="凭据行读最近一次探测的结论（列表不重新连远程机器，可能已过时；停着时在菜单「检查更新」里现测）；「同步凭据」把本机 auth.json 拷到远程（写成仅属主可读的 0600 文件），OpenCode 运行时立即生效。"
                    />
                  ) : null}
                  <Row
                    lead="端口"
                    title={`远程 ${row.instancePort} → 本机 ${row.localPort}`}
                    sub={row.bind === 'lan' ? '绑定 0.0.0.0，对局域网暴露' : '仅绑定远程 127.0.0.1'}
                  />
                  {st?.engine ? <Row lead="OpenCode" title={st.engine.path} /> : null}
                  {st?.runtime ? <Row lead="运行时" title={`node ${st.runtime}`} /> : null}
                  {st?.proxy?.enabled && st?.egress?.relay ? <Row lead="本机转发" title={`:${st.proxy.localPort} → :${st.proxy.remotePort}`} /> : null}
                  {st?.egress ? (
                    <Row
                      lead="联网方式"
                      title={egressModeLabel(st.egress.mode)}
                      sub={st.egress.reason}
                    />
                  ) : null}
                  {st?.inspected ? <Row lead="远程机器" title={st.inspected.uname ?? '?'} sub={st.inspected.glibc ? `glibc ${st.inspected.glibc}` : undefined} /> : null}
                  {st?.forwardAttempts ? <Row lead="转发重连" title={`${st.forwardAttempts} 次`} /> : null}
                  {(st?.holders ?? []).map((line) => <Row key={line} lead="转发持有者" title={line} />)}
                  {st?.detail ? <Row lead="上次结果" title={st.detail} /> : null}
                </div>
                <div className="oc-row">
                  <KitSwitch
                    label="自动重连"
                    checked={row.reconnect !== false}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    onChange={(v) => void run(`patch:${row.id}`, async () => {
                      await op({ op: 'patch', id: row.id, payload: { reconnect: v } })
                    }, row.id)}
                  />
                  <KitSwitch
                    label="服务重启后恢复"
                    checked={row.restoreOnStart !== false}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    onChange={(v) => void run(`patch:${row.id}`, async () => {
                      await op({ op: 'patch', id: row.id, payload: { restoreOnStart: v } })
                    }, row.id)}
                  />
                </div>
            </SubCard>

            {/* H7 U1⑧（H5§3.7#15）：syncResult 只落在配置卡的动作区一处——此前卡下
                与卡内各一份，同一句话说两遍。配置卡折叠时结果随内容不可见（D1：
                折叠留摘要不清卡；showConfigDiff 重开时也会置空）；配置卡**未开**
                时（凭据漂移行直达「同步凭据」）不写 syncResult——成功以刷新后凭据行
                消失为准，失败走本卡错误横幅。 */}

            {/* 0.11.3 bind 拨回 loopback 的端口收尾：规则不会自己消失，摆出关闭通道。
                D1 SubCard：动作（保存）拉起 → defaultOpen 展开；折叠留摘要不清卡。 */}
            {c.lanClose ? (
              <SubCard
                key={c.lanClose.gen}
                title="LAN 端口收尾"
                summary={c.lanClose.reply
                  ? (c.lanClose.reply.ok ? (c.lanClose.reply.changed ? '端口规则已收回' : '无事可做') : '未收回——需要 sudo 或另查明原因')
                  : '防火墙放行规则待收回'}
                defaultOpen
              >
                {!c.lanClose.reply ? (
                  <>
                    <div className="oc-muted oc-sm">
                      {`访问范围已改回「仅本机转发」，但远程机器防火墙里为实例端口 ${row.instancePort}/tcp 开的规则还在——点下面收回（只动这一条规则，不碰别的；实例监听要重启才回到 127.0.0.1）。`}
                    </div>
                    <div className="oc-row">
                      <KitButton
                        size="sm"
                        variant="outline"
                        label="关闭 LAN 端口"
                        disabled={writeBusy !== undefined}
                        title={writeLockTitle}
                        loading={busyHas(row.id, `lanclose:${row.id}`)}
                        onClick={() => void closeLanPort(row.id)}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <KitBanner
                      tone={c.lanClose.reply.ok ? 'success' : 'warning'}
                      title={c.lanClose.reply.ok ? (c.lanClose.reply.changed ? '端口规则已收回' : '无事可做') : '没收回'}
                      body={c.lanClose.reply.detail}
                    />
                    {c.lanClose.reply.needsSudo ? (
                      <>
                        <KitField label={`sudo 密码（${c.lanClose.reply.backend === 'ufw' ? 'ufw' : 'firewalld'} 收回规则用，用完即弃）`} value={c.sudoPw ?? ''} password placeholder="远程机器登录用户的 sudo 密码" onChange={(v) => patchCard(row.id, { sudoPw: v })} />
                        <div className="oc-row">
                          <KitButton
                            size="sm"
                            label="收回端口规则"
                            disabled={writeBusy !== undefined}
                            title={writeLockTitle}
                            loading={busyHas(row.id, `lanclose:${row.id}`)}
                            onClick={() => void closeLanPort(row.id, c.sudoPw)}
                          />
                        </div>
                      </>
                    ) : null}
                  </>
                )}
              </SubCard>
            ) : null}

            {/* 配对链接（D1 SubCard）：动作拉起 → defaultOpen 展开；折叠留摘要，
                遮罩态复位由 onOpenChange(false) 承接（折叠不清卡了，R3#4/#7 纪律
                改挂在收起回调上）。gen = 动作代际：重新点「创建配对链接」重挂重开。 */}
            {c.pair ? (
              <SubCard
                key={c.pair.gen}
                title="配对链接"
                summary={c.pair.reply.link
                  ? '链接已生成（默认遮罩）'
                  : c.pair.reply.needsSudo
                    ? '需要 sudo 放行端口'
                    : '选地址或用控制端转发'}
                defaultOpen
                onOpenChange={(open) => { if (!open) patchCard(row.id, { linkShown: false, sudoPw: '', sudoRetryAddr: '' }) }}
              >
                {/* 0.11.2 LAN 地址菜单：有多少个地址就给多少行，可达徽章是控制端实测。
                    选哪个地址永远是用户的按钮——0.11.1 的“取 hostname -I 第一段”已废弃。 */}
                {row.bind === 'lan' && !c.pair.reply.link ? (
                  c.lan && c.lan.info.ok && (c.lan.info.addresses?.length ?? 0) > 0 ? (
                    <>
                      <KitSeparator label="LAN 直连（点哪个地址，链接的直连候选就是哪个）" />
                      {/* H7 U3a①（H6-35）：✓/✗ 不再用文字字形——KitIcon 同一套
                          Remixicon path；地址列截断，状态词不再挤在同一格。 */}
                      {c.lan.info.addresses!.map((addr) => {
                        const reachable = c.lan!.info.reachable?.[addr] === true
                        return (
                          <div key={addr} className="oc-row oc-row-nowrap">
                            <span className={`oc-icon ${reachable ? 'oc-ok' : 'oc-err'}`}>
                              <KitIcon name={reachable ? 'check' : 'close'} size={12} />
                            </span>
                            <span className="oc-sm oc-grow oc-truncate" title={`http://${addr}:${c.lan!.info.port ?? row.instancePort}`}>
                              {`http://${addr}:${c.lan!.info.port ?? row.instancePort}`}
                            </span>
                            <span className={`oc-xs ${reachable ? 'oc-ok' : 'oc-muted'}`}>
                              {reachable ? '端口可达' : '连不上——生成时会先放行端口'}
                            </span>
                            <KitButton
                              size="xs"
                              variant="outline"
                              label="生成此地址的配对链接"
                              disabled={writeBusy !== undefined}
                              title={writeLockTitle}
                              loading={busyHas(row.id, `pairlink:${row.id}:${addr}`)}
                              onClick={() => void makePairLink(row.id, { address: addr, ...(c.sudoPw ? { sudoPassword: c.sudoPw } : {}) })}
                            />
                          </div>
                        )
                      })}
                      {c.lan.info.firewall ? (
                        <div className="oc-xs oc-muted">
                          {`防火墙：${c.lan.info.firewall.backend === 'none' ? '未识别到 firewalld/ufw' : c.lan.info.firewall.backend}　·　端口 ${c.lan.info.port ?? row.instancePort} ${c.lan.info.firewall.portOpen === 'open' ? '已放行' : c.lan.info.firewall.portOpen === 'closed' ? '未放行' : '状态未知'}　·　sudo ${c.lan.info.firewall.sudo === 'nopasswd' ? '免密' : '需要密码'}`}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <KitSeparator label="LAN 直连" />
                  )
                ) : null}
                {/* needsSudo：桥端探测到防火墙拦着且无免密 sudo——收一次密码重试，
                    即用即弃（不落盘、不记住）。点上面的地址按钮即带密码重发。
                    H7 U3a④（H6-35）：执行前先给确认块，**逐条列出将写入远程机器的规则**
                    （展示的是 core buildFirewallPortCommand 的规则意图摘要；真正执行会
                    按免密/密码档加 sudo 前缀并带完成标记）；远程机器可能是产线机，改它的
                    防火墙必须先看见改什么。 */}
                {c.pair.reply.needsSudo ? (
                  <>
                    <div className="oc-preview oc-in">
                      <Row
                        tone="warn"
                        lead="将写入"
                        title={`放行 ${c.sudoRetryAddr || '远程机器'} 的 ${c.lan?.info.port ?? row.instancePort}/tcp`}
                        sub={c.pair.reply.backend === 'ufw'
                          ? `ufw allow ${c.lan?.info.port ?? row.instancePort}/tcp（永久生效）`
                          : `firewall-cmd --permanent --add-port=${c.lan?.info.port ?? row.instancePort}/tcp && firewall-cmd --reload（永久生效）`}
                      />
                      <Row
                        lead="影响"
                        title="同一局域网内任何设备都能直连这个端口"
                        sub="实例重启后规则仍在；可用「关闭 LAN 端口」撤销"
                      />
                    </div>
                    <KitField label={`sudo 密码（${c.pair.reply.backend === 'ufw' ? 'ufw' : 'firewalld'} 放行用，用完即弃）`} value={c.sudoPw ?? ''} password placeholder="远程机器登录用户的 sudo 密码" onChange={(v) => patchCard(row.id, { sudoPw: v })} />
                    <div className="oc-row">
                      {/* H7 U1③（H5§3.7#3）：needsSudo 来自不带 address 的 pairlink 时
                          sudoRetryAddr 为空——此前按钮活着但点了什么也不做；现在禁用并
                          自我解释（H3 规则 21）。 */}
                      <KitButton
                        size="sm"
                        label="放行并生成链接"
                        disabled={!c.sudoRetryAddr || writeBusy !== undefined}
                        title={!c.sudoRetryAddr
                          ? '没有点名要放行的地址——回到上面的地址行点「生成此地址的配对链接」'
                          : writeLockTitle}
                        loading={(busy[row.id] ?? []).some((v) => v.startsWith(`pairlink:${row.id}:`))}
                        onClick={() => {
                          if (c.sudoRetryAddr) void makePairLink(row.id, { address: c.sudoRetryAddr, sudoPassword: c.sudoPw })
                        }}
                      />
                    </div>
                  </>
                ) : null}
                {/* 终审④：ok:false 且非 needsSudo 的 detail 由下方「没拿到链接」横幅
                    说一遍（H6-03 同一件事不说两遍）——这里的说明行只给进行中/成功/
                    needsSudo 三种落点。 */}
                {c.pair.reply.ok || c.pair.reply.needsSudo ? <div className="oc-muted">{c.pair.reply.detail}</div> : null}
                {c.pair.reply.link ? (
                  <>
                    {/* H7 U3a④（H6-14）：链接含配对 token，默认遮罩——截屏/投屏不再
                        直接泄露全量密文；「显示」才亮全量。 */}
                    <pre className="oc-pre" data-testid={`pair-link-${row.id}`}>{c.linkShown ? c.pair.reply.link : maskSecret(c.pair.reply.link)}</pre>
                    {/* 这里**不能**用「在 app 里打开」：宿主对 open-url 的载荷做 http(s)
                        校验（`case"open-url": … : ks(id, "URL must be http or https.")`，
                        attach / start-session 共用同一个校验），`openchamber://` 深链永远
                        被拒。上游给的路径就是"复制链接 → 到 app 的服务器列表里导入链接粘贴"。 */}
                    {/* H7 U3a①（H6-14）：「无过期」与「有效期至」不是矛盾句——不过期的
                        是 token（可撤销的设备凭据），有期限的是这条链接的导入窗口；
                        原句把两个主语挤在一起读起来自相矛盾。分句说清，时间戳本地化。 */}
                    <div className="oc-muted oc-xs">
                      复制这条链接，到桌面 app 的服务器列表里点「导入链接」粘贴并确认——确认后这台机器出现在「其他 OpenChamber 服务器」。每台设备一个配对 token：token 本身不过期、可在远程机器撤销，我们不存任何凭据。
                      {c.pair.reply.expiresAt ? `这条链接的导入窗口到 ${dateTimeOf(c.pair.reply.expiresAt)}（本机时区）为止。` : ''}
                    </div>
                    <div className="oc-row">
                      <KitButton size="sm" variant="outline" label={c.linkShown ? '隐藏' : '显示'} onClick={() => patchCard(row.id, { linkShown: !c.linkShown })} />
                      <KitButton
                        size="sm"
                        label="复制链接"
                        loading={busyHas(row.id, `copy:${row.id}`)}
                        onClick={() => void run(`copy:${row.id}`, async () => {
                          const link = c.pair!.reply.link as string
                          await copy(`copy:${row.id}`, link, row.id)
                          // toast 自己带一个 Copy（宿主的 `copy` 字段）：剪贴板写入失败时
                          // 用户还有第二次机会，而且"去哪儿粘"这句话在这一刻出现在眼前。
                          await host?.toast({
                            kind: 'success',
                            message: '配对链接已复制——去 app 的服务器列表点「导入链接」粘贴',
                            copy: { text: link },
                            dismiss: true,
                          }).catch(() => { /* 老宿主没有 toast，不影响复制本身 */ })
                        }, row.id)}
                      />
                      {/* H7 U1⑫（H5§3.7#16）：链接在而实例停着 = 死端口 URL。开卡时
                          实测的 isUp 是唯一的门，禁用要自我解释。 */}
                      <KitButton
                        size="sm"
                        variant="outline"
                        label="打开界面"
                        disabled={!isUp}
                        title={isUp ? undefined : '实例没有在运行——链接对应的端口现在打不开；先启动再开'}
                        loading={busyHas(row.id, `url:${row.id}`)}
                        onClick={() => void openUi(row)}
                      />
                      {/* 与「创建配对链接」同一条 openPairing 路径（loopback 直接发
                          pairlink 写），同锁（H7 U1⑥）。 */}
                      <KitButton
                        size="sm"
                        variant="ghost"
                        label="重新创建"
                        disabled={writeBusy !== undefined}
                        title={writeLockTitle}
                        loading={busyHas(row.id, `paircard:${row.id}`)}
                        onClick={() => void openPairing(row)}
                      />
                    </div>
                  </>
                ) : !c.pair.reply.ok && !c.pair.reply.needsSudo ? (
                  <div className="oc-in"><KitBanner tone="warning" title="没拿到链接" body={c.pair.reply.detail} /></div>
                ) : null}
              </SubCard>
            ) : null}

            {/* 界面密码（D1 SubCard）：默认折叠 + 默认遮罩（H7 U3a④，H6-16）——
                明文常驻等于截屏即泄露。遮罩态复位由 onOpenChange(false) 承接；
                gen = 动作代际，菜单里再点「界面密码」即重开回遮罩。 */}
            {c.secret ? (
              <SubCard
                key={c.secret.gen}
                title="界面密码（只在控制端本地）"
                summary="遮罩态——展开后「显示」亮全量"
                defaultOpen={false}
                onOpenChange={(open) => { if (!open) patchCard(row.id, { secretShown: false }) }}
              >
                {/* 行语法与全卡一致；复制仍是「地址+密码」两行（浏览器里粘的就是它）。
                    D8：遮罩统一走 maskSecret（{ scheme: false } = 纯点串、无后缀句
                    ——后缀句与「显示」切换钮功能重复）。 */}
                <Row lead="地址" title={c.secret.url} />
                <div className="oc-sdk-row">
                  <span className="oc-sdk-row-lead">密码</span>
                  <span className="oc-sdk-row-main">
                    {/* 密码值 = 凭据/代码语境（官方 --text-code 档）：保留等宽；地址等路径行 sans。 */}
                    <span className="oc-sdk-row-title oc-sdk-mono" data-testid={`secret-value-${row.id}`}>
                      {c.secretShown ? c.secret.uiPassword : maskSecret(c.secret.uiPassword, { scheme: false })}
                    </span>
                  </span>
                  <KitButton
                    size="xs"
                    variant="ghost"
                    label={c.secretShown ? '隐藏' : '显示'}
                    onClick={() => patchCard(row.id, { secretShown: !c.secretShown })}
                  />
                </div>
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    variant="outline"
                    label="复制"
                    onClick={() => void copy(`copysecret:${row.id}`, `${c.secret!.url}\n${c.secret!.uiPassword}`, row.id)}
                  />
                  <span className="oc-xs oc-muted">在浏览器里打开远程界面时用；复制 = 地址 + 密码两行。</span>
                </div>
              </SubCard>
            ) : null}

            {/* 配置差异（D1 SubCard）：动作拉起 → defaultOpen 展开；折叠留摘要行
                （推送/拉回/凭据三计数），gen = 动作代际（菜单重开重挂重展开），
                diff 复读沿用旧 gen 不重挂。 */}
            {c.config && cfg ? (
              <SubCard
                key={c.config.gen}
                title="配置差异（控制端 ↔ 远程机器的 ~/.config/opencode）"
                summary={`推送 ${cfg.push.length}${c.config.diff.plan.configChanged ? ' + 配置文档' : ''} · 拉回 ${cfg.pull.length} · 凭据 ${c.config.diff.auth.local && c.config.diff.auth.peer ? '两边都有（以控制端为准）' : c.config.diff.auth.local ? '仅控制端有' : c.config.diff.auth.peer ? '仅远程机器有' : '两边都没有'}`}
                defaultOpen
              >
                {/* 汇总条（方向 A）：卡头下第一排状态胶囊，计数实时随勾选/方向切换
                    更新——与动作区按钮同一口径（cfg.* 派生）。删除/不生效仅在发生
                    时出现；两边相同补旧计数串的信息位。 */}
                <div className="oc-row oc-chip-row">
                  <span className="oc-diff-pill oc-ok">{`↑ 推送 ${cfg.push.length}`}</span>
                  <span className="oc-diff-pill oc-info">{`↓ 拉回 ${cfg.pull.length}`}</span>
                  {cfg.deleteCount > 0 ? (
                    <span className="oc-diff-pill oc-warn"><KitIcon name="close" size={10} />{`删除 ${cfg.deleteCount}`}</span>
                  ) : null}
                  {c.config.diff.plan.shadowed.length > 0 ? (
                    <span className="oc-diff-pill oc-warn"><KitIcon name="warn" size={10} />{`${c.config.diff.plan.shadowed.length} 个键推过去不生效`}</span>
                  ) : null}
                  <span className="oc-diff-pill">{`两边相同 ${c.config.diff.same.length}`}</span>
                  <span className="oc-diff-pill">{`凭据 ${c.config.diff.auth.local && c.config.diff.auth.peer ? '两边都有' : c.config.diff.auth.local ? '仅控制端' : c.config.diff.auth.peer ? '仅远程机器' : '两边都没有'}`}</span>
                </div>
                {c.config.diff.peerError ? <KitBanner tone="error" title="读远程机器失败" body={c.config.diff.peerError} /> : null}
                {/* 同步预览块（H7 U3a②，H6-15）：「同步会做什么」从一条分隔线 + 散行
                    收进一个嵌套层盒子，开门见山给三行事实（推送/拉回/凭据）；机制话
                    （深合并/流式 tar/git clean）在这里翻成人话。 */}
                <div className="oc-preview">
                  <div className="oc-preview-head">这次同步将执行</div>
                  {/* RM 间距密度档：预览行段零间隙栈（行距只由行 padding 提供）。 */}
                  <div className="oc-rows">
                    <Row
                      lead="推送"
                      title={`${cfg.push.length} 个勾选文件${c.config.diff.plan.configChanged ? ` + 配置文档 ${c.config.diff.plan.basename}` : ''}`}
                      sub={cfg.push.length === 0 && !c.config.diff.plan.configChanged
                        ? '没有要推的（可以只同步凭据，或先在上面勾选差异）'
                        : c.config.diff.plan.configChanged
                          ? `合并进远程的 ${c.config.diff.plan.basename}——远程独有的键保留；被替换的文件会先备份`
                          : `远程的 ${c.config.diff.plan.basename} 已与控制端一致——这次只推勾选的文件，不重写配置文档（provider 等键无差异）`}
                    />
                    <Row
                      lead="拉回"
                      title={cfg.pull.length === 0 ? '不拉回' : `${cfg.pull.length} 个`}
                      sub={cfg.pull.length === 0
                        ? undefined
                        : cfg.overwrite > 0
                          ? `${cfg.overwrite} 个会覆盖本机现值——覆盖前先备份到 ~/.ocrc/pull-backup-<时间>（这是唯一的退路）`
                          : '全部是远程独有的新文件，不覆盖任何本机文件'}
                    />
                    <Row
                      lead="凭据"
                      title={`控制端${c.config.diff.auth.local ? '有' : '无'} auth.json，远程${c.config.diff.auth.peer ? '有' : '无'}`}
                      sub={`「同步凭据」把控制端的 auth.json 拷到远程（在远程机器写成仅属主可读的 0600 文件，不回显）${c.config.diff.auth.local && c.config.diff.auth.peer ? '；两边都有时以控制端为准覆盖' : ''}`}
                    />
                    {c.config.diff.plan.shadowed.length > 0 ? (
                      <Row
                        tone="warn"
                        lead="不生效"
                        title={`${c.config.diff.plan.shadowed.join('、')} 这几个键推过去也不生效`}
                        sub={`远程的 jsonc 配置（opencode.jsonc 一层）优先级更高，同步后仍按它的现值跑；要改就改远程那个文件`}
                      />
                    ) : null}
                  </div>
                </div>

                <KitSeparator label="差异" />
                {/* 路径按官方 Git 行口径用正文 sans（mono 只进代码/键名/凭据值）。
                    （旧「只在控制端N · 两边不同N · …」散文计数串已撤——汇总条胶囊
                    接管总数，各区头徽章接管分区计数，两边相同进胶囊。） */}
                <div className="oc-xs oc-muted">控制端配置目录：{c.config.diff.localDir}</div>

                {c.config.diff.ignore.patterns.length > 0 ? (
                  <div className="oc-row oc-chip-row">
                    <span className="oc-xs oc-muted">忽略表（已滤 {c.config.diff.ignore.filtered} 个）：</span>
                    {c.config.diff.ignore.patterns.map((p) => (
                      <span key={p} className="oc-row oc-row-nowrap">
                        <span className="oc-xs oc-sdk-mono">{p}</span>
                        <button type="button" className="oc-tree-caret" disabled={writeBusy !== undefined} title={writeBusy ? writeLockTitle : `移除忽略规则 ${p}`} onClick={() => void unignorePattern(row.id, p)}>
                          <KitIcon name="close" size={10} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                {c.config.diff.add.length > 0 ? (
                  <>
                    {/* 区头（方向 A + 官方对齐）：区名 ui-header/600 + kit 计数徽章
                        （官方 ChangesGroupHeader 同构：ui-header/600 + meta 计数）。
                        add 区勾选即推送（唯一动作，无处理列控件——选项 ≤5 原则：
                        1 个选项不需要控件），忽略入口保留（ignoreadd 的唯一 UI
                        通道，官方 ActionLane 幽灵化位形）。 */}
                    <div className="oc-region-head">
                      <span className="oc-truncate">只在控制端</span>
                      <KitBadge label={`推 ${c.config.diff.add.length}`} tone="info" />
                    </div>
                    <DiffTree
                      tree={cfg.trees.add}
                      region="add"
                      depth={0}
                      defaultOpen={cfg.defaultOpen}
                      expanded={c.tree.cfgExpanded}
                      toggleExpanded={(p) => patchTree(row.id, { cfgExpanded: { ...c.tree.cfgExpanded, [`add:${p}`]: !(c.tree.cfgExpanded[`add:${p}`] ?? true) } })}
                      overrides={c.tree.checkedPush}
                      defaultOn
                      onCheck={(node, v) => patchTree(row.id, { checkedPush: setSubtree(node, { ...c.tree.checkedPush }, v) })}
                      onIgnore={(dir) => void ignorePattern(row.id, `${dir}/`)}
                      ignoreDisabled={writeBusy !== undefined}
                      ignoreTitle={writeLockTitle}
                    />
                    {/* 官方惯例：操作说明是表下脚注（settings-description 档），不进
                        表头区——"表头下紧跟两行说明"的层级噪音即出自此前排布。 */}
                    <div className="oc-diff-note">勾选 = 推过去（勾目录 = 整个目录都推）</div>
                  </>
                ) : null}

                {c.config.diff.change.length > 0 ? (
                  <>
                    <div className="oc-region-head">
                      <span className="oc-truncate">两边不同</span>
                      <KitBadge label={`推 ${cfg.pushCount}`} tone="info" />
                      <KitBadge label={`拉 ${cfg.pullCount}`} tone="info" />
                    </div>
                    <DiffTree
                      tree={cfg.trees.change}
                      region="change"
                      depth={0}
                      defaultOpen={cfg.defaultOpen}
                      expanded={c.tree.cfgExpanded}
                      toggleExpanded={(p) => patchTree(row.id, { cfgExpanded: { ...c.tree.cfgExpanded, [`change:${p}`]: !(c.tree.cfgExpanded[`change:${p}`] ?? true) } })}
                      overrides={cfg.changeChecked}
                      defaultOn
                      onCheck={(node, v) => {
                        // 方向感知：拉向叶子写 checkedPull，推向叶子写 checkedPush（H5§3.7#7）
                        const nextPush = { ...c.tree.checkedPush }
                        const nextPull = { ...c.tree.checkedPull }
                        for (const leaf of leafPaths(node)) {
                          if (c.tree.directions[leaf] === true) nextPull[leaf] = v
                          else nextPush[leaf] = v
                        }
                        patchTree(row.id, { checkedPush: nextPush, checkedPull: nextPull })
                      }}
                      directions={c.tree.directions}
                      onDirection={(node, pull) => {
                        const nextPush = { ...c.tree.checkedPush }
                        const nextPull = { ...c.tree.checkedPull }
                        for (const leaf of leafPaths(node)) {
                          const wasPull = c.tree.directions[leaf] === true
                          const checked = wasPull ? (c.tree.checkedPull[leaf] ?? true) : (c.tree.checkedPush[leaf] ?? true)
                          if (pull) nextPull[leaf] = checked
                          else nextPush[leaf] = checked
                        }
                        patchTree(row.id, {
                          directions: setSubtree(node, { ...c.tree.directions }, pull),
                          checkedPush: nextPush,
                          checkedPull: nextPull,
                        })
                      }}
                      onIgnore={(dir) => void ignorePattern(row.id, `${dir}/`)}
                      ignoreDisabled={writeBusy !== undefined}
                      ignoreTitle={writeLockTitle}
                    />
                    <div className="oc-diff-note">勾选 = 纳入本次同步；「推过去」以本机为准写过去，「拉回来」以远程为准拉回来</div>
                  </>
                ) : null}

                {c.config.diff.peerOnly.length > 0 ? (
                  <>
                    <div className="oc-region-head">
                      <span className="oc-truncate">只在远程机器</span>
                      <KitBadge label={`拉 ${c.config.diff.peerOnly.length}`} tone="info" />
                      {cfg.deleteCount > 0 ? <KitBadge label={`删 ${cfg.deleteCount}`} tone="warning" /> : null}
                    </div>
                    <DiffTree
                      tree={cfg.trees.peer}
                      region="peer"
                      depth={0}
                      defaultOpen={cfg.defaultOpen}
                      expanded={c.tree.cfgExpanded}
                      toggleExpanded={(p) => patchTree(row.id, { cfgExpanded: { ...c.tree.cfgExpanded, [`peer:${p}`]: !(c.tree.cfgExpanded[`peer:${p}`] ?? true) } })}
                      overrides={cfg.peerMerged}
                      defaultOn={false}
                      onCheck={(node, v) => {
                        // ☑ = 按「仅拉回」段（默认段）纳入；取消 = 拉/删双标志清空。
                        const paths = leafPaths(node)
                        const nextPull = { ...c.tree.checkedPull }
                        const nextDel = { ...c.tree.checkedDeletes }
                        for (const p of paths) {
                          if (v) nextPull[p] = true
                          else { delete nextPull[p]; delete nextDel[p] }
                        }
                        patchTree(row.id, { checkedPull: nextPull, checkedDeletes: nextDel })
                      }}
                      segOf={(node) => !leafPaths(node).some((p) => c.tree.checkedDeletes[p] ?? false)}
                      onSegment={(node, pull) => {
                        // 段选 = 改写该子树的处理方式（互斥：选拉清删、选删清拉）。
                        const paths = leafPaths(node)
                        const nextPull = { ...c.tree.checkedPull }
                        const nextDel = { ...c.tree.checkedDeletes }
                        for (const p of paths) {
                          if (pull) { nextPull[p] = true; delete nextDel[p] }
                          else { nextDel[p] = true; delete nextPull[p] }
                        }
                        patchTree(row.id, { checkedPull: nextPull, checkedDeletes: nextDel })
                      }}
                      onIgnore={(dir) => void ignorePattern(row.id, `${dir}/`)}
                      ignoreDisabled={writeBusy !== undefined}
                      ignoreTitle={writeLockTitle}
                    />
                    <div className="oc-diff-note">勾选 = 纳入本次操作；「仅拉回」拷贝回本机（远程独有的新文件，不会覆盖本机任何东西），「删除」= 同步时删掉远程这份（删前会先备份，行会警示着色）</div>
                  </>
                ) : null}

                {c.config.diff.unknown.length > 0 ? (
                  <>
                    <div className="oc-region-head">
                      <span className="oc-truncate">读不了内容</span>
                      <KitBadge label={`${c.config.diff.unknown.length}`} />
                    </div>
                    <pre className="oc-pre">{c.config.diff.unknown.map((f) => `? ${f}`).join('\n')}</pre>
                    <div className="oc-diff-note">同步不会动它们；远程机器缺文件指纹工具（sha256sum），装好后重试</div>
                  </>
                ) : null}

                {/* 「同步会做什么」段落已收进卡顶的同步预览块（H7 U3a②）；shadowed
                    警告也随之进了预览块——此处不再重复同一件事。 */}

                {/* 配置项删除必须显式勾选：diff 只负责提出候选。键名 = 官方代码档
                    --text-code 12px mono（代码/键名语境才用等宽）；「配置项」上下文
                    由区块标题承载，标签只留 collection:key 本名。 */}
                {c.config.diff.plan.keyDeleteCandidates.length > 0 ? (
                  <>
                    <KitSeparator label="配置项删除（勾选才会删）" />
                    <div className="oc-col">
                      {c.config.diff.plan.keyDeleteCandidates.map((kc) => (
                        <div key={`key:${kc.collection}:${kc.key}`} className="oc-diff-row oc-diff-cols-add" data-code="true">
                          <span className="oc-diff-path">
                            <KitCheck
                              label={`${kc.collection}:${kc.key}`}
                              checked={c.tree.checkedDeletes[`key:${kc.collection}:${kc.key}`] === true}
                              onChange={(v) => patchTree(row.id, { checkedDeletes: { ...c.tree.checkedDeletes, [`key:${kc.collection}:${kc.key}`]: v } })}
                            />
                          </span>
                          <span className="oc-diff-type" />
                          <span className="oc-diff-ctl" />
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}

                {c.config.diff.plan.notes.length > 0 ? (
                  <>
                    <KitSeparator label="说明" />
                    <div className="oc-col">
                      {c.config.diff.plan.notes.map((n, i) => (
                        <div key={String(i)} className="oc-xs oc-muted">{`· ${n}`}</div>
                      ))}
                    </div>
                  </>
                ) : null}
                <KitSeparator label="动作" />
                {/* 结果行走正文 sans（视觉返工批）：syncResult 是中文句子（含 verify
                    回显行），此前 oc-sdk-mono 把 CJK 推进等宽回退（Consolas→系统逐字
                    回退）造成混排基线漂移——等宽只保留给路径/键名/代码。 */}
                {c.syncResult ? <div className="oc-sm">{c.syncResult}</div> : null}
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    variant="outline"
                    label="试运行（不写远程机器）"
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `dryrun:${row.id}`)}
                    onClick={() => void syncConfigNow(row.id, true)}
                  />
                  <KitButton
                    size="sm"
                    label={`同步配置（推 ${cfg.push.length}）`}
                    disabled={(cfg.push.length === 0 && !c.config.diff.plan.configChanged) || writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `syncconfig:${row.id}`)}
                    onClick={() => void syncConfigNow(row.id, false)}
                  />
                  <KitButton
                    size="sm"
                    variant="outline"
                    label="同步凭据（auth.json）"
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `syncauth:${row.id}`)}
                    onClick={() => void syncAuthNow(row.id)}
                  />
                </div>
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    variant="outline"
                    label="试运行拉取"
                    disabled={cfg.pull.length === 0 || writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `pulldry:${row.id}`)}
                    onClick={() => void pullNow(row.id, true)}
                  />
                  {c.tree.pullArmed && cfg.pull.length > 0 ? (
                    <>
                      <KitButton
                        size="sm"
                        label={`确认拉回 ${cfg.pull.length} 个${cfg.overwrite > 0 ? `（覆盖本机 ${cfg.overwrite} 个，先快照）` : ''}`}
                        disabled={writeBusy !== undefined}
                        title={writeLockTitle}
                        loading={busyHas(row.id, `pullfiles:${row.id}`)}
                        onClick={() => void pullNow(row.id, false)}
                      />
                      <KitButton size="sm" variant="ghost" label="取消" onClick={() => patchTree(row.id, { pullArmed: false })} />
                    </>
                  ) : (
                    <KitButton
                      size="sm"
                      variant="outline"
                      label={`拉回所选（${cfg.pull.length}）`}
                      disabled={cfg.pull.length === 0 || writeBusy !== undefined}
                      title={writeLockTitle}
                      onClick={() => (cfg.overwrite > 0 ? patchTree(row.id, { pullArmed: true }) : void pullNow(row.id, false))}
                    />
                  )}
                </div>
                {/* 机制话（深合并/流式 tar/git clean/0600 权限）已翻成人话收进预览块
                    （H7 U3a②；0600 的统一口径 = 「仅属主可读（0600）」，与本批文案
                    对齐）——其中「commit 后才是正式声明、git clean 前先 commit」
                    是方案 A 之前的旧语义（本机配置目录已不是 git 工作树，退路是
                    ~/.ocrc/pull-backup-<时间> 快照），顺手修正。 */}
              </SubCard>
            ) : null}

            {/* 日志（D1 SubCard + D6 tabs）：默认折叠，折叠态摘要行带三组各自的最新
                一行（截断）。gen = 动作代际（再点「日志」重挂，回到控制端转发页），
                5 秒轮询只在展开时跑（open 标志喂 logSig，折叠即停）。tabs 只渲染
                tablist 轨道，内容 React 侧按 activeId 条件渲染；onChange 走函数式
                patchCard（KitTabs 浅比较守卫的闭包稳定性契约）。 */}
            {c.logs ? (
              <SubCard
                key={c.logs.gen}
                title="日志（三处）"
                summary={[
                  `控制端：${c.logs.lines[c.logs.lines.length - 1] ?? '（空）'}`,
                  `实例：${c.logs.peer?.instance[c.logs.peer.instance.length - 1] ?? '（空）'}`,
                  `OpenChamber：${c.logs.peer?.app[c.logs.peer.app.length - 1] ?? '（空）'}`,
                ].join(' · ')}
                defaultOpen={false}
                onOpenChange={(open) => patchCard(row.id, (cur) => (cur.logs ? { logs: { ...cur.logs, open } } : {}))}
              >
                <div className="oc-xs oc-muted">实时刷新中 · 每 5 秒自动重取；折叠即停。</div>
                {c.logs.peer && !c.logs.peer.ok ? (
                  <div className="oc-in"><KitBanner tone="warning" title="取远程日志失败" body={c.logs.peer.error ?? '原因未知'} /></div>
                ) : null}
                <KitTabs
                  items={[
                    { id: 'forward', label: '控制端转发', count: c.logs.lines.length },
                    ...(c.logs.peer ? [
                      { id: 'instance', label: '远程实例', count: c.logs.peer.instance.length },
                      { id: 'app', label: '远程 OpenChamber', count: c.logs.peer.app.length },
                    ] : []),
                  ]}
                  activeId={c.logsTab ?? 'forward'}
                  onChange={(id) => patchCard(row.id, () => ({ logsTab: id }))}
                />
                {(c.logsTab ?? 'forward') === 'forward' ? (
                  <pre className="oc-pre">{c.logs.lines.length ? c.logs.lines.join('\n') : '（空）'}</pre>
                ) : c.logs.peer && (c.logsTab ?? 'forward') === 'instance' ? (
                  <pre className="oc-pre">{c.logs.peer.instance.length ? c.logs.peer.instance.join('\n') : '（空——实例可能没起过）'}</pre>
                ) : c.logs.peer ? (
                  <pre className="oc-pre">{c.logs.peer.app.length ? c.logs.peer.app.join('\n') : '（空）'}</pre>
                ) : null}
              </SubCard>
            ) : null}

            {/* ⑦ 检查结果：plan 只读检查的结论 + 安装/升级入口（确认门槛在下面）。
                行语法 = .oc-sdk-row + ✓/✗/⚠ 状态图标（H7 U3a①，H6-12：此前是混用
                「·/!」项目符的一堵字，且 FAIL 了安装键照样可点）。 */}
            {c.plan ? (() => {
              if (!c.plan) return null
              const plan = c.plan.reply
              /** H7 U3a①（H6-12）：FAIL 行存在 → 写盘主按钮禁用并自我解释（H3 规则 21）。
               *  FAIL 只在「复用已安装」档出现（provisionActions），说的是装不成的硬原因。 */
              const planFails = plan.actions.filter((a) => a.startsWith('FAIL'))
              const isReusePlan = plan.provision === 'reuse'
              const failGate = planFails.length > 0
                ? isReusePlan
                  ? `检查有 ${planFails.length} 条未通过（见上面带 ✗ 的行）——解决后重新检查一遍；复用已安装不写远程机器（远程机器装好后重查，或改用「推送安装」）`
                  : `检查有 ${planFails.length} 条未通过（见上面带 ✗ 的行）——解决后重新检查一遍（「检查并安装」/「检查更新」），通过了再安装`
                : undefined
              /** 终审R3#6：engineError 同一条长文案只许出现一次（H6-03）——
               *  reuse 档的 FAIL 行（`FAIL OpenCode 版本不符合要求（需要 v2）：${engineError}`）已经
               *  带了它，就不再叠 KitBanner；push 档没有 FAIL 行，由横幅说这一遍。
               *  OpenCode 行本身只留短结论「版本不符合要求（需要 v2）」。 */
              const engineError = plan.engineError
              const engineErrorInFail = Boolean(engineError) && planFails.some((a) => a.includes(engineError ?? ''))
              const pushWillWrite = plan.provision !== 'reuse' && plan.actions.some((a) => a.startsWith('推送 ') || a.startsWith('安装锁定版本的 OpenCode '))
              return (
                <SubCard
                  key={c.plan.gen}
                  title="检查结果（只读，不写远程机器）"
                  summary={!plan.reachable
                    ? '连不上远程机器——没探测到它'
                    : planFails.length > 0
                      ? `${planFails.length} 项未通过——安装键已锁`
                      : '检查通过'}
                  defaultOpen
                >
                {/* RM 间距密度档：检查结果行段住 .oc-rows 零间隙栈（用户点名的重灾区：
                    两行行距 CDP 实测 50.2→40.2px）；「将要做的」预览行同口径。 */}
                <div className="oc-rows">
                  {plan.reachable ? (
                    <Row
                      tone="ok"
                      lead="系统"
                      title={plan.inspected?.uname ?? '?'}
                      sub={plan.inspected?.home ? `HOME=${plan.inspected.home}` : undefined}
                      meta={plan.inspected?.glibc ? `glibc ${plan.inspected.glibc}` : undefined}
                    />
                  ) : (
                    <Row tone="err" lead="系统" title={`连不上远程机器：${plan.sshError ?? '未知原因'}`} />
                  )}
                {/* 终审R5#6：ssh 不可达时 core 只回 reachable/sshError/空 actions——
                    没探测到对端，不许把 undefined 渲染成「缺失/版本不符合/推送安装」等
                    事实断言（43 号实拍曾一边说 ssh 不可达、一边定对端版本）。 */}
                {plan.reachable ? (
                  <>
                    {plan.runtime
                      ? <Row tone="ok" lead="运行时" title={`node ${plan.runtime}`} />
                      : <Row tone="warn" lead="运行时" title={plan.provision === 'reuse' ? '缺失——复用已安装不推送，要装请改回「推送安装」' : '缺失——安装时随包推送'} />}
                    {plan.app
                      ? <Row tone="ok" lead="OpenChamber" title={plan.app} sub={plan.liveApp && plan.liveApp !== plan.app ? `正在跑的实例自报 ${plan.liveApp}` : undefined} />
                      : <Row tone="warn" lead="OpenChamber" title={plan.provision === 'reuse' ? '缺失——复用已安装不推送，要装请改回「推送安装」' : '缺失——安装时推送'} />}
                    {plan.engine
                      ? <Row tone="ok" lead="OpenCode" title={`${plan.engine.path} → ${plan.engine.version}`} />
                      : <Row tone="err" lead="OpenCode" title="版本不符合要求（需要 v2）" />}
                    <Row
                      lead="兼容档"
                      title={tierLabel(plan.tier)}
                      sub={`按 glibc ${plan.inspected?.glibc ?? '?'} 判定　·　${plan.provision === 'reuse' ? '复用已安装（不推字节）' : '推送安装'}`}
                    />
                    {plan.bind === 'lan' ? (
                      <Row
                        tone="warn"
                        lead="访问范围"
                        title={`局域网直连（绑定 0.0.0.0${plan.inspected?.ips?.length ? `：${plan.inspected.ips.map((ip) => `http://${ip}:${plan.instancePort ?? ''}`).join(' / ')}` : ''}）`}
                        sub="界面密码是唯一的门（无 TLS）——只在可信内网用"
                      />
                    ) : null}
                    {plan.egress ? (
                      <Row
                        lead="网络"
                        title={plan.egress.relay ? '经本机转发' : '直连'}
                        sub={`联网策略：${egressModeLabel(plan.egress.mode)}——${plan.egress.reason}`}
                      />
                    ) : null}
                    {plan.latestPack && 'error' in plan.latestPack ? (
                      <Row tone="warn" lead="渠道最新" title={`查不到（${plan.latestPack.error}）`} />
                    ) : null}
                    {plan.auth ? (
                      <Row
                        tone={plan.auth.sync === 'match' ? 'ok' : plan.auth.sync === 'drift' ? 'warn' : undefined}
                        lead="凭据"
                        title={plan.auth.sync === 'match'
                          ? '与控制端一致'
                          : plan.auth.sync === 'drift'
                            ? `不一致——${plan.auth.reason ?? 'OpenCode 里是旧凭据'}，「同步凭据」可对齐（OpenCode 运行时立即生效）`
                            : `未定（${plan.auth.reason ?? '探测失败'}）`}
                        sub="本次检查现测（列表徽章读的是最近一次探测，可能已过时）"
                      />
                    ) : null}
                    {plan.engineCandidates.length > 0 ? (
                      plan.engineCandidates.map((ec) => (
                        <Row key={ec.path} lead="候选" title={ec.raw || '（版本未知）'} sub={ec.path} />
                      ))
                    ) : null}
                    {engineError && !engineErrorInFail ? <KitBanner tone="warning" title="OpenCode 版本要求" body={engineError} /> : null}
                  </>
                ) : null}
                </div>
                {plan.reachable ? (
                  <div className="oc-preview">
                    <div className="oc-preview-head">将要做的</div>
                    <div className="oc-rows">
                      {plan.actions.map((a, i) => {
                        const fail = a.startsWith('FAIL')
                        const pass = a.startsWith('检查通过')
                        return fail ? (
                          <Row key={String(i)} tone="err" lead="未通过" title={a.replace(/^FAIL\s*/, '')} />
                        ) : pass ? (
                          <Row key={String(i)} tone="ok" lead="通过" title={a} />
                        ) : (
                          <Row key={String(i)} lead="步骤" title={a} />
                        )
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="oc-xs oc-muted">连不上远程机器——没探测到它，这一步没有可执行的检查步骤。</div>
                )}
                <KitSeparator />
                {c.confirmInstall ? (
                  <div className="oc-row oc-in">
                    <span className="oc-muted">{isReusePlan
                      ? '复用已安装不写远程机器——只检查运行时/应用/OpenCode，并把本机记录更新为检查结果。确认继续？'
                      : pushWillWrite
                        ? '会在远程机器写盘（旧文件会先备份）——确认继续？'
                        : '运行时、OpenChamber、OpenCode 都在位，不会写远程机器（只更新本机记录）——确认继续？'}</span>
                    {/* H7 U1⑥（评审阻塞项②）：applyNow 以 scope=row.id 并入 busy 集合并
                        进写锁——同步/启停进行中不许确认安装。 */}
                    <KitButton
                      size="sm"
                      label={isReusePlan ? '确认检查' : '确认安装'}
                      disabled={writeBusy !== undefined || Boolean(failGate)}
                      title={failGate ?? writeLockTitle}
                      loading={busyHas(row.id, `apply:${row.id}`)}
                      onClick={() => void applyNow(row, isReusePlan)}
                    />
                    <KitButton size="sm" variant="ghost" label="取消" onClick={() => patchCard(row.id, { confirmInstall: false })} />
                  </div>
                ) : (
                  <div className="oc-row">
                    <KitButton
                      size="sm"
                      variant={upgradeTo ? 'outline' : 'default'}
                      label={isReusePlan ? '检查（复用已安装：不写远程机器）' : `安装到远程机器（OpenChamber ${row.appVersion}）`}
                      disabled={!plan.reachable || writeBusy !== undefined || Boolean(failGate)}
                      title={!plan.reachable ? '连不上远程机器——先解决连接再检查' : (failGate ?? writeLockTitle)}
                      onClick={() => patchCard(row.id, { confirmInstall: true, confirmUpgrade: false })}
                    />
                  </div>
                )}
                </SubCard>
              )
            })() : null}
          </div>
        )
      })}
    </div>
  )
}
