/**
 * Remote instance lifecycle (dev plan §3 launch/forward, §4 P4) — the half that
 * actually drives ssh.
 *
 * Three things this module is responsible for, each tied to a requirement:
 *   · **Engine gate on every path that can start something** (R12): `plan`,
 *     `apply` and `up` all refuse to proceed when the far side has no opencode
 *     v2 (major 2, ≥ 2.0.20). A pinned `enginePath` must itself satisfy the gate;
 *     we never silently swap the user's pin for another binary.
 *   · **Restart-restore** (R10): the persisted list plus `ensureAll()` is what
 *     re-establishes every tunnel after the control side restarts.
 *   · **Forward supervision** (R10): keepalives are in the ssh args, and an
 *     unexpected exit reconnects with `nextRetryDelay` (2s→60s) — toggled by
 *     `instance.reconnect`.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ocrcHome } from '../utils/paths.js'
import { createLogger } from '../utils/logger.js'
import { parseGlibcVersion, nextRetryDelay } from './remote-common.js'
import { createInstanceProxy, type InstanceProxy } from './remote-instance-proxy.js'
import {
  DEFAULT_ENGINE_CANDIDATES, PROXY_DEFAULTS, buildEngineProbeCommand,
  buildForwardArgs, buildRelayForwardArgs, buildInstanceServeCommand, buildInstanceStopCommand, buildRemotePortProbeCommand, buildSshExecArgs,
  buildPeerPortProbeCommand, parsePortProbe, provisionActions, buildPeerLogCommand, parsePeerLogs, type PeerLogs,
  buildInstanceProxyProbeCommand, parseInstanceProxyProbe, relayProxyUrl,
  buildPairLinkCommand, parsePairLink, describePairLink, buildEgressProbeCommand, parseEgressProbe, resolveEgressPolicy,
  relayHostFor, type BindMode,
  buildFirewallPortCommand, buildFirewallProbeCommand, isLanAddress, parseFirewallProbe,
  type FirewallBackend, type FirewallState,
  EGRESS_DEFAULT, type EgressMode, type EgressProbe, type ProvisionMode,
  decideUpgrade,
  NODE_RUNTIME,
  buildTerminalProbeCommand, errorLineFromLog, instancePaths, parseTerminalProbe,
  engineErrorLine, judgeEngineCompat, judgeInstanceVersion, parseEngineProbe, pickV2Engine, withCompatRetry, type EngineCandidate,
  type EngineCompatPayload, type EnginePick, type ForwardSpec, type InstanceProxyConfig,
  type RemoteInstance, type SshTargetRef,
} from './remote-instance.js'
import { appPackTierForGlibc, buildAppProbeCommand, buildListAppSlotsCommand, buildOfflineGuardExports, buildPruneAppSlotsCommand, buildRuntimeProbeCommand, engineGlibcHintLine, enginePinLine, enginePinSourceNote, parseAppSlots, pickRollbackTarget, pipeTarOverSsh, provisionOffline, pruneVictims, resolveEnginePin, resolveEnginePinWithSource, sshRun, sshRunWithStdin, stdinRunTransport, type AppPackTier, type SshResult } from './remote-instance-push.js'
import { latestPublishedPack, latestEngineVersion, packReleaseAvailable, planUpgradeRun } from './app-pack-registry.js'
import {
  BINDING_REASON_TEXT, buildAuthSyncRunScript, buildConfigApplyScript, buildPeerConfigReadScript,
  buildPeerPullScript, decideAuthSyncV2, enginePushEntries, extractConfigTar, gunzipCapped, isSafeConfigRel,
  judgeInstanceBinding, parseAuthSyncRun, parsePeerConfigRead, parsePullFailures, parsePullSize,
  resolveManagedPaths,
  diffConfig, discardStaging, planConfigSync, readLocalConfig, stageConfigFiles, MAX_PULL_BYTES,
  syncEntryCovering, syncEntrySources,
  type AuthSyncState, type LocalConfigState, type PeerConfigState, type ConfigFileState,
  type AuthSyncRunView, type EngineCredView, type ProviderProbeView,
} from './instance-config.js'
import { compileIgnoreMatcher, DEFAULT_IGNORE_PATHS } from '../utils/ignore-patterns.js'
import { componentIdentity, installPreparedComponent, mergeOptionsDeep, nameOf, pluginEntryFor, registerPeerPlugins, resolveComponentSources } from './components.js'
import type { ComponentSourceResolution } from './components.js'
import type { PeerPluginEntry } from './components.js'
import { renderConfig } from './config-merge.js'
import { askpassEnv } from './ssh-askpass.js'
import { clearForwardMarker, describeHolders, findHolder, writeForwardMarker, type ForwardKind } from './forward-ownership.js'
import type { RemoteInstancesStore } from './remote-instances.js'

const log = createLogger('remote-instance')

/** 配置文档这一面的结论（症状1护栏，2026-12-24）：sync-config 的 detail 除文件
 *  数外必须点名 opencode.json(c) 的去向——「已合并写入」或「无差异未重写」。
 *  本地没有配置层时不猜（那不是无差异，是没得比，planConfigSync 已另有提示）。 */
function configDocNote(plan: { configChanged: boolean; basename: string }, local?: { layers: ConfigFileState[] }): string {
  if (plan.configChanged) return `；配置文档已合并写入 ${plan.basename}`
  if (local && local.layers.length === 0) return ''
  return '；配置文档无差异（provider 等键远程机器已与控制端一致，未重写）'
}

/** How often external mode re-checks the far side it cannot watch. */
const EXTERNAL_MONITOR_MS = 20_000

export type InstanceState =
  | 'unknown' | 'checking' | 'provisioning' | 'starting' | 'online'
  | 'offline' | 'error' | 'disabled'

export interface InstanceStatus {
  id: string
  state: InstanceState
  detail?: string
  since?: number
  /** `http://127.0.0.1:<localPort>` — the URL the user actually opens. */
  url: string
  /** Who owns the UI tunnel: this manager (`self`) or the desktop shell (`external`). */
  tunnelOwner?: 'self' | 'external'
  forwardPid?: number
  forwardAttempts?: number
  /** D7: one line per forward leg that has a holder on disk (ui/relay/pair),
   *  with pid and role — the difference between "nobody holds it" and "someone
   *  else does" used to be invisible, and that is what broke egress once. */
  holders?: string[]
  engine?: { path: string; version: string }
  runtime?: string
  app?: string
  /** 正在跑的实例自报的 openchamber 版本（GET /api/version 实测）。 */
  liveApp?: string
  inspected?: InstanceInspection
  /** P6: 终端能不能用（node-pty 的 GLIBCXX 依赖在 EL7 上是硬伤）；未修就如实标注。 */
  terminal?: { ok: boolean; reason?: string }
  /** R9: where the controlled host's egress comes out, and what it has dialled. */
  proxy?: { enabled: boolean; localPort: number; remotePort: number; listening: boolean; connects: string[] }
  /** auth 漂移结论（plan/sync-auth/CLI status 探测后才有；只含结论与原因，
   *  不含哈希与凭据）。drift = 对端 auth.json 与控制端不一致。 */
  auth?: { sync: AuthSyncState; reason?: string; at: number }
  /** 最近一次凭据同步/复核的六态结论（内存态，跟着 status 走；供 CLI 状态行
   *  点名 staged/partial）。ready 语义以 credentialState 为准（规格 §3）。 */
  cred?: { state: CredentialState; providerState?: ProviderVerifyState; at: number }
  /** D1: the egress **decision** (not just the relay config) with its reason, so
   *  a peer that is direct by design never looks like a missing relay. */
  egress?: { mode: EgressMode; relay: boolean; reason: string; probe?: EgressProbe; cached: boolean }
  logTail: string[]
}

export interface InstanceInspection {
  uname?: string
  glibc?: string
  home?: string
  /** 对端全部地址（hostname -I 全量）——bind=lan 的地址菜单，只展示不决策。 */
  ips?: string[]
}

export interface InstancePlan {
  id: string
  target: string
  reachable: boolean
  sshError?: string
  inspected?: InstanceInspection
  runtime?: string
  app?: string
  engine?: { path: string; version: string }
  engineError?: string
  engineCandidates: EngineCandidate[]
  actions: string[]
  url: string
  /** 正在跑的实例自报的版本（实测，可能与 pin 不同——对端被人手动升级过时就是）。 */
  liveApp?: string
  /** 渠道最新已发布的 pack（升级目标候选）；查不到时是 error，面板如实说。 */
  latestPack?: { version: string } | { error: string }
  /** 凭据漂移结论（本 plan 顺带探测；drift 时面板亮「凭据不一致」）。 */
  auth?: { sync: AuthSyncState; reason?: string; at: number }
  /** A3: the effective egress policy, probed while planning when the mode is
   *  `auto` — "auto" is only a choice, the user still has to see what it picked. */
  egress?: { mode: EgressMode; relay: boolean; reason: string; probe?: EgressProbe }
  /** A3: 推包 or 复用已有 — what the 装机 button will do. */
  provision?: ProvisionMode
  /** 0.11.1：对端绑定面（plan 把它连同暴露面代价一起说出来）。 */
  bind?: BindMode
  /** A3: which app pack this peer gets, decided by its glibc (legacy rebuilds
   *  node-pty). Shown read-only — it is derived, never a user choice. */
  tier?: AppPackTier
  /** A3: is the instance port already taken on the peer? `unknown` when neither
   *  our runtime nor `ss`/`netstat` could answer — never silently "free". */
  peerPort?: 'open' | 'closed' | 'unknown'
}

export interface InstanceOutcome {
  ok: boolean
  detail: string
  /** up 的自动备货要写远程机器但没拿到同意（非交互、无 --yes、无确认门）——
   *  CLI 据此走退出码 2 并打印 actions，面板据此走「安装」引导。 */
  needsConsent?: boolean
  /** 自动备货将做的动作清单（provisionActions 的产物，needsConsent/cancel 时带出）。 */
  actions?: string[]
}

/** C1: what a sync would change, as the panel shows it before anything moves. */
export interface InstanceConfigDiff {
  localDir: string
  add: string[]
  change: string[]
  same: string[]
  peerOnly: string[]
  unknown: string[]
  auth: { local: boolean; peer: boolean }
  /** The ignore table this diff was computed under (same caliber as sync/pull). */
  ignore: { patterns: string[]; filtered: number }
  /** What one sync would do right now (the same plan the apply step uses). */
  plan: {
    basename: string
    configChanged: boolean
    files: string[]
    deletes: string[]
    keyDeletes: { requested: string[]; removed: string[] }
    keyDeleteCandidates: Array<{ collection: string; key: string }>
    /** v2 `plugins` entries the components being installed require. */
    managedPlugins: PeerPluginEntry[]
    droppedManagedKeys: string[]
    secretsReplaced: Array<{ path: string; env: string }>
    baseUrlRewrites: Array<{ provider: string; from?: string; to: string }>
    commentsWillBeLost?: boolean
    /** Keys the peer's own commented layer will keep overriding (see
     *  `findShadowedKeys`): the reason a sync can look like it did nothing. */
    shadowed: string[]
    notes: string[]
  }
  peerError?: string
}

export interface InstanceConfigOutcome { ok: boolean; detail: string }

/** C1 拉回（对端 → 控制端）：peerOnly 零冲突新建；「两边不同」的拉回方向
 *  先快照被覆盖件到 `~/.ocrc/pull-backup-<时间戳>/<id>/` 再写。 */
export interface InstancePullOutcome {
  ok: boolean
  detail: string
  /** Uncompressed bytes the peer reported (preview + real run). */
  bytes?: number
  pulled?: string[]
  backedUp?: string[]
  backupRoot?: string
  skipped?: Array<{ name: string; type: string }>
}

export interface RemoteInstanceManager {
  plan(id: string): Promise<InstancePlan>
  /** P2: push runtime + engine + app (offline path) — the engine gate runs first.
   *  `componentsFromConfig`（§2.1，原 componentsFromPins 语义已变）：组件源读控制端
   *  opencode.json(c) 的 plugins 数组；不新增字段，读取走 manager 级 localConfigDir。 */
  apply(id: string, opts?: { force?: boolean; engineVersion?: string; guard?: boolean; trace?: string; onLog?: (line: string) => void; tier?: AppPackTier; components?: string[]; componentsFromConfig?: boolean }): Promise<InstanceOutcome>
  /** D5 + 裁决 2026-10-24：把这台服务器挪到**渠道最新已发布的 pack**
   *  （`--to`/`payload.to` 可钉死指定版本）。目标没有包就明说，不写任何东西；
   *  升级前在线的实例升级后自动重启装载新版。
   *  计划 §2.4：健康检查（up 的 waitHealthy）通过前旧版槽位不删（现状本就
   *  不删——app 按版本分目录）；重启后健康检查不过时，返回失败并点名 rollback。
   *  `healthTimeoutMs` 是测试缝（真机调用不传，默认 45s）。
   *  升级成功（apply 过 / 重启装载健康检查过）后默认自动执行 prune 清掉旧版本
   *  槽位（用户指令「旧版不保留」）；`keepOld`（CLI --keep-old）显式保留。
   *  健康检查不过时旧槽位仍在，rollback 是回退路——成功路径才清。 */
  upgrade(id: string, opts?: { to?: string; healthTimeoutMs?: number; keepOld?: boolean }): Promise<InstanceOutcome & { from: string; to: string; changed: boolean }>
  /** 计划 §2.4：回退到保留的旧版槽位（`openchamber/<旧版本>`）——pin 翻回去，
   *  升级前在线的实例重启装载并做健康检查。没有可回的旧版（或槽位不完整）
   *  时明确报错、不动任何东西。 */
  rollback(id: string, opts?: { healthTimeoutMs?: number }): Promise<InstanceOutcome & { from: string; to?: string; changed: boolean }>
  /** 计划 §2.4：清掉保留的旧版槽位。只删版本形状的槽位；在跑版本本身与它的
   *  同版修复备份（`<version>.ocrc-bak`）永远不动。`--dry-run` 只报清单。 */
  prune(id: string, opts?: { dryRun?: boolean }): Promise<InstanceOutcome & { removed: string[]; kept: string[]; dryRun?: boolean }>
  /** Ensure the instance is serving on the far side and the tunnel is up.
   *  `guard` starts it under the poisoned-egress env (§5.3 offline proof).
   *  `healthTimeoutMs` 是测试缝（真机调用不传，默认 45s 的 waitHealthy 上限）。
   *  启动前置检查（2026-12-24）：实例没跑且缺备件（目标 OpenChamber 缺失 /
   *  运行时缺失 / 引擎不达标）时自动走与 apply 相同的 provision 路径——
   *  `yes`（CLI --yes / 面板确认后的重试）直接备；`confirm`（bootstrap 同款
   *  确认门）回 false 取消；两者都没有时回 needsConsent（CLI 退出码 2）。
   *  `noProvision`（CLI --no-provision）跳过备货只启动。 */
  up(id: string, opts?: { guard?: boolean; healthTimeoutMs?: number; noProvision?: boolean; yes?: boolean; confirm?: (actions: readonly string[]) => boolean | Promise<boolean> }): Promise<InstanceOutcome>
  /** Stop the instance and tear the tunnel down (records are kept). */
  down(id: string): Promise<InstanceOutcome>
  /** 实测（不是读内存状态）：隧道能不能通 + 实例自己报的版本。
   *  CLI/路由在**另一个进程**里也能据此说真话——内存状态只在拥有隧道的进程里。
   *  `remote` 表示"远端实例在跑，但本地转发不在这个进程/这个端口上"（桌面壳自选端口、
   *  或另一进程持有隧道）——不把它当成 unknown。 */
  probe(id: string): Promise<{ online: boolean; version?: string; detail?: string; remote?: boolean }>
  /** Ask the peer's own openchamber for a single-use pairing link (identity stays
   *  upstream's: the link is redeemed for a per-device, revocable token). We only
   *  hold the `-L` that makes its URL reachable.
   *  `address` 点名 LAN 直连候选（0.11.2）：生成前实测并放行 `地址:实例端口`；
   *  缺 sudo 时回 `needsSudo`，由调用方收密码重试（密码即用即弃）。 */
  pairLink(id: string, opts?: { address?: string; sudoPassword?: string }): Promise<{ ok: boolean; detail: string; link?: string; expiresAt?: string; url?: string; needsSudo?: boolean; backend?: FirewallBackend }>
  /** 0.11.2：配对区的地址菜单——对端全部地址 + 逐地址控制端实测 + 防火墙真相。
   *  展示用：选哪个地址永远是用户的按钮，不是这里。 */
  lanInfo(id: string): Promise<{ ok: boolean; detail?: string; port?: number; bind?: BindMode; addresses?: string[]; reachable?: Record<string, boolean>; firewall?: FirewallState }>
  /** 0.11.3：bind 拨回 loopback 的收尾——收回此前为实例端口开的防火墙规则。
   *  只关我们开的实例端口；缺 sudo 回 `needsSudo`（同 pairlink 握手）。 */
  closeLanPort(id: string, opts?: { sudoPassword?: string }): Promise<{ ok: boolean; detail: string; needsSudo?: boolean; backend?: FirewallBackend; changed?: boolean }>
  status(id: string): InstanceStatus | undefined
  statusAll(): InstanceStatus[]
  /** D1: decide (and cache) where this peer's egress goes. `status` reads the
   *  cache only — it must not cost an ssh round trip — so a caller that wants a
   *  real answer on a cold process asks for it explicitly. */
  egress(id: string): Promise<{ mode: EgressMode; relay: boolean; reason: string; probe?: EgressProbe }>
  /** auth 漂移探测（同 egress 的缓存语义）：sha256 比对控制端与对端 auth.json，
   *  结论进缓存与 store.observed；status 只读缓存。凭据内容与哈希都不外发。 */
  authSyncState(id: string): Promise<{ sync: AuthSyncState; reason?: string; at: number }>
  /** C1: local-vs-peer config diff, both directions. Read-only.
   *  `componentResolution`（§2.1）带来组件源的两步分类结果：A 类组件在对端已有
   *  字节（探对端命中）时把目录条目并进"一次同步会写什么"，其余条目的提示进
   *  plan.notes。未传（面板路径）时按 syncOnly 语义就地推导。 */
  configDiff(id: string, opts?: { componentResolution?: ComponentSourceResolution }): Promise<InstanceConfigDiff>
  /** C1–C4: one explicit push of the whitelisted config (+ explicit deletions).
   *  `dryRun` computes everything and writes nothing. `only` narrows the push to
   *  the named files (the tree's checkboxes); the merged config doc is not a
   *  selectable file and always travels when the merge changed.
   *  `componentResolution` 同 configDiff；未传（面板路径）时按 syncOnly 推导，
   *  提示同时进 detail 与 pushLog。 */
  syncConfig(id: string, opts?: { deletes?: string[]; keyDeletes?: string[]; dryRun?: boolean; preferCommentedTarget?: boolean; componentResolution?: ComponentSourceResolution; only?: string[] }): Promise<InstanceConfigOutcome>
  /** 0.11: pull peer-side paths back into the control tree. peerOnly paths must
   *  not exist locally (zero conflict); 「两边不同」 paths overwrite after a
   *  snapshot. `dryRun` reports the size preview only. */
  pullFiles(id: string, opts?: { paths?: string[]; dryRun?: boolean }): Promise<InstancePullOutcome>
  /** C3: provider credentials (`auth.json`) over ssh stdin, 0600 on the peer.
   *  2026-12-25 契约：白名单合并写 + CAS；返回 SyncAuthOutcome 六态——`ok` 是
   *  命令级语义（staged 也算完成），**ready 判断只看 credentialState**。 */
  syncAuth(id: string): Promise<SyncAuthOutcome>
  /** verify-auth（首连承接）：以 `opts.pushed`（首连冻结的推送载荷指纹，进程
   *  内存传递）为基准读回运行中引擎的凭据；缺失/失败子集做**一次**有界引擎
   *  推送 → 再读回 → 终态。只推引擎面，不写 auth.json，不循环。
   *  `provider` = 运行中引擎的定义面核验（/api/config|provider|model|default
   *  只读端点，仅 verifyAuth 探测）；就绪 = credentialState verified ∧
   *  provider ∈ {verified, n/a}。 */
  verifyAuth(id: string, opts?: { pushed?: Record<string, string> }): Promise<SyncAuthOutcome & { provider: ProviderVerifyOutcome }>
  logs(id: string): string[]
  /** D3: the **peer-side** logs (our serve redirect + the instance's own), in one
   *  round trip. `logs` is the control side's tunnel log — different machine,
   *  different story, and a failure is rarely explained by both at once. */
  peerLogs(id: string, opts?: { lines?: number }): Promise<PeerLogs & { ok: boolean; error?: string }>
  /** Boot restore (R10 `restoreOnStart`): bring up every enabled record. */
  ensureAll(): void
  /** 0.11 冷状态识别：service（重）启动后内存态归零，卡片会停在「未检查」——
   *  哪怕实例一直在线（隧道由桌面 app 持有）。对每个 enabled 实例 fire-and-forget
   *  跑既有 probe()，把实测结论写回状态；每实例 5 分钟冷却。 */
  probeColdAll(): void
  dispose(): void
}

const LOG_CAP = 200

// ── 凭据同步结果契约（2026-12-25，规格三轮评审通过）────────────────────────
// 六态只描述「凭据面」；`ok` 冻结为命令级语义（staged = 命令完成了可陈述的
// 工作，exit 0），**所有 ready 判断只看 credentialState**。持久化的漂移词汇仍是
// observed.auth.sync 的 match|drift|unknown 三值，两者永不混用。

export type CredentialState = 'refused' | 'staged' | 'verified' | 'partial' | 'unknown' | 'failed'

export interface SyncAuthOutcome {
  ok: boolean
  credentialState: CredentialState
  /** 读回指纹匹配的 provider id（verified 的证据面） */
  effective: string[]
  /** 引擎应答 ERR 的条目 */
  failed: Array<{ id: string; reason: string }>
  /** 已写文件、待启动/待复核的条目 */
  pending: string[]
  /** 被排除的 oauth 条目（点名，绝不进任何下行载荷） */
  skippedOauth: string[]
  detail: string
  /** 首连冻结元数据：本次推送载荷每 id 的 key 指纹（sha256 前 12 位）。
   *  进程内存传递——不落盘、不进 store/日志、不存明文；bootstrap 的
   *  verify-auth 以它为读回基准（A6 元数据 == 推送字节哈希）。 */
  pushedFp?: Record<string, string>
}

// ── Provider/默认模型定义核验（2026-12-25 规格 v2，§4）──────────────────────
// 独立于凭据六态：verifyAuth 返回值新增 provider 面；syncAuth 不带 provider
// 字段；provider outcome 不落 store（observed.auth.sync 仍三值）。

export type ProviderVerifyState = 'verified' | 'partial' | 'unknown' | 'refused' | 'n/a'

export interface ProviderVerifyOutcome {
  state: ProviderVerifyState
  checks: Array<{ id: string; ok: boolean; reason?: string }>
  detail: string
}

/** 控制端期望（extractProviderExpectation 产物）。`refused` = 期望不可公式化
 *  （model 形状不支持 / 配置层解析失败）——零副作用，不发起任何引擎请求。
 *  包名以 v2 原生 `providers.<id>.package` 为准（packageById）；旧
 *  `provider.<id>.npm` 只是「来源未核验」的注记面（legacyNpmById），不参与
 *  精确比对。 */
export interface ProviderExpectation {
  state: 'ok' | 'n/a' | 'refused'
  /** 期望 provider 键并集（控制端 `provider` + `providers` 两个形状） */
  providerKeys: string[]
  /** v2 原生 providers.<id>.package（配置了才进表）。 */
  packageById: Record<string, string>
  /** 旧 provider.<id>.npm（仅注记「旧格式包来源未核验」用）。 */
  legacyNpmById: Record<string, string>
  /** 控制端 model：字符串 `p/m[#v]` 或对象 {providerID, model, variant?}，
   *  投影为规范化 (providerID, modelID, variant?)。 */
  model?: { raw: string; providerID: string; modelID: string; variant?: string }
  refusedReason?: string
}

const PROVIDER_PROBE_ENDPOINTS = ['/api/config', '/api/provider', '/api/model', '/api/model/default'] as const

/** 默认模型声明投影：字符串 `p/m[#v]`（首个 `/` 拆 Provider，模型 ID 其余
 *  `/` 保留，`#` 单独提取变体）或对象 {providerID, model, variant?}。形状
 *  不符/空段 → undefined（调用方 refused）。 */
export function projectModelDeclaration(raw: unknown): { providerID: string; modelID: string; variant?: string } | undefined {
  if (typeof raw === 'string') {
    let s = raw
    let variant: string | undefined
    const hi = s.indexOf('#')
    if (hi !== -1) { variant = s.slice(hi + 1); s = s.slice(0, hi) }
    const si = s.indexOf('/')
    if (si <= 0 || si === s.length - 1) return undefined
    const providerID = s.slice(0, si)
    const modelID = s.slice(si + 1)
    if (!providerID || !modelID || modelID.includes('#')) return undefined
    return variant ? { providerID, modelID, variant } : { providerID, modelID }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>
    const providerID = typeof o.providerID === 'string' ? o.providerID : ''
    const modelRaw = typeof o.model === 'string' ? o.model : ''
    let variant: string | undefined
    if (typeof o.variant === 'string' && o.variant) variant = o.variant
    if (!providerID || !modelRaw) return undefined
    let modelID = modelRaw
    const hi = modelID.indexOf('#')
    if (hi !== -1) {
      if (!variant) variant = modelID.slice(hi + 1) || undefined
      modelID = modelID.slice(0, hi)
    }
    if (!modelID) return undefined
    return { providerID, modelID, variant }
  }
  return undefined
}

/** 期望提取（§4）：来源 = 控制端 opencode.json(c) 的生效值（与 sync-config 同
 *  源）。model 接受 `<p/m>` 字符串与对象形状——两者都投影为规范化三元组。 */
export function extractProviderExpectation(local: {
  layers: unknown[]
  layerErrors: string[]
  effective: Record<string, unknown>
}): ProviderExpectation {
  if (local.layerErrors.length > 0) {
    return { state: 'refused', providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `控制端配置解析失败（${local.layerErrors.join('；')}）——期望不可公式化，定义面零请求拒绝` }
  }
  const providerKeys = new Set<string>()
  const packageById: Record<string, string> = {}
  const legacyNpmById: Record<string, string> = {}
  for (const coll of ['provider', 'providers'] as const) {
    const node = local.effective[coll]
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue
    for (const [id, entry] of Object.entries(node as Record<string, unknown>)) {
      providerKeys.add(id)
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const e = entry as Record<string, unknown>
        if (coll === 'providers' && typeof e.package === 'string' && e.package) packageById[id] = e.package
        if (typeof e.npm === 'string' && e.npm) legacyNpmById[id] = e.npm
      }
    }
  }
  const rawModel = local.effective.model
  if (rawModel === undefined || rawModel === null) {
    if (providerKeys.size === 0) return { state: 'n/a', providerKeys: [], packageById: {}, legacyNpmById: {} }
    // providers-only：定义面有核验对象，但「控制端未指定默认模型」是确定的
    // 缺项——由 classifyProviderVerify 记 partial 并点名。
    return { state: 'ok', providerKeys: [...providerKeys], packageById, legacyNpmById }
  }
  const projected = projectModelDeclaration(rawModel)
  if (!projected) {
    return { state: 'refused', providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `控制端 model 形状不支持（${Array.isArray(rawModel) ? '数组' : typeof rawModel === 'object' ? '对象字段残缺' : JSON.stringify(rawModel)}：须为 <provider>/<model> 或 {providerID, model}，段非空）——期望不可公式化，定义面零请求拒绝` }
  }
  const rawStr = `${projected.providerID}/${projected.modelID}${projected.variant ? `#${projected.variant}` : ''}`
  return { state: 'ok', providerKeys: [...providerKeys], packageById, legacyNpmById, model: { raw: rawStr, ...projected } }
}

/** 六面判定（纯函数，核验修正规格 §3–§4 检查表 + 归并）。`effectiveIds` =
 *  本次读回**生效**凭据 id（唯一活动行指纹一致才算）。
 *
 *  判定值域（§3）：activation 只认 auto/enabled/disabled；行存在于
 *  /api/provider 返回列表（钉版契约：返回列表即过滤后的可用列表，schema 无
 *  available 字段——D-8 前的「available 缺失 → unknown」门已删）∧
 *  auto/enabled → 通过，disabled → partial，'active' 等未知值与 '?' 一律
 *  unknown，真缺失注记；package 用 v2 原生 providers.<id>.package
 *  精确比对（配了而缺失/不可用 unknown；旧 npm 键 → 「旧格式包来源未核验」
 *  维持 unknown 不误报 partial）；`-` 真缺失、`?` 不可用，? 不回退。
 *
 *  配置位置（§3）：只有 TARGET_SYNC 分类行可满足声明证据；两份 TARGET 文档
 *  同键按应答中最后（最高优先级 seq）文档裁决；managed/其它已加载层只参与
 *  覆盖/冲突检查，不可替代；模型声明冲突且优先级不可建立 → unknown。 */
export function classifyProviderVerify(o: {
  expectation: ProviderExpectation
  probe: ProviderProbeView
  effectiveIds: string[]
  credentialIds: string[]
}): ProviderVerifyOutcome {
  const checks: Array<{ id: string; ok: boolean; reason?: string }> = []
  let state: ProviderVerifyState = 'verified'
  const probe = o.probe
  const exp = o.expectation

  const failPartial = (id: string, reason: string): void => {
    checks.push({ id, ok: false, reason })
    if (state !== 'unknown') state = 'partial'
  }
  const unknownBecause = (id: string, reason: string): void => {
    checks.push({ id, ok: false, reason })
    state = 'unknown'
  }
  const note = (id: string, reason: string): void => {
    checks.push({ id, ok: true, reason })
  }
  const finish = (): ProviderVerifyOutcome => {
    const failures = checks.filter((c) => !c.ok)
    const detail = state === 'verified' ? 'Provider/默认模型定义已核验（运行中引擎逐项读回一致）'
      : state === 'n/a' ? '控制端未配置 Provider/默认模型——定义面空集，无可核验'
        : state === 'refused' ? exp.refusedReason ?? '定义面期望不可公式化'
          : state === 'unknown' ? `定义核验证据不可得：${[...failures, ...checks.filter((c) => c.ok && c.reason)].slice(0, 3).map((c) => c.reason ?? c.id).join('；') || '端点应答不可用'}`
            : `定义核验未全过：${failures.map((c) => `${c.id}（${c.reason ?? ''}）`).join('；')}`
    return { state, checks, detail }
  }

  if (exp.state === 'refused') {
    state = 'refused'
    return finish()
  }
  if (exp.state === 'n/a') { state = 'n/a'; return finish() }

  // 证据可得性（端点 404/5xx/解析失败 / location 信封 / 预算 / 协议完整性）
  if (probe.envFail.length > 0) {
    unknownBecause('location', `location 信封缺失或不匹配（${probe.envFail.join('、')}）——工作位置不能确认`)
    return finish()
  }
  if (probe.deadline) {
    unknownBecause('budget', '远端探测预算到期（DEADLINE）——后续请求未完成')
    return finish()
  }
  const badEndpoint = probe.endpoints.find((e) => (PROVIDER_PROBE_ENDPOINTS as readonly string[]).includes(e.endpoint))
  if (badEndpoint) {
    const wording = badEndpoint.code === '404' ? '引擎版本无此自省端点'
      : badEndpoint.code === '503' ? '引擎未就绪（HTTP 503），稍后重跑 verify-auth'
        : `引擎端点 HTTP ${badEndpoint.code}`
    unknownBecause(`endpoint:${badEndpoint.endpoint}`, `${wording}（${badEndpoint.endpoint}）`)
    return finish()
  }
  if (probe.docsBad || probe.docsDone === undefined) { unknownBecause('cfgdoc', '/api/config 证据缺失或不可解析（含段落计数不符）'); return finish() }
  if (probe.provBad || probe.provDone === undefined) { unknownBecause('providers', '/api/provider 证据缺失或不可解析（含段落计数不符/同 id 矛盾）'); return finish() }
  if (probe.modelBad) { unknownBecause('model', '/api/model 证据缺失、不可解析或同模型对矛盾'); return finish() }
  if (probe.def === undefined) { unknownBecause('model', '/api/model/default 读回缺失'); return finish() }

  // ── 配置文档检查（只有 TARGET_SYNC 可满足声明证据）──
  if (probe.truncated !== undefined) {
    unknownBecause('cfgdoc', `配置文档 ${probe.truncated} 条超出 16 条上限，证据被截断（CFGDOC_TRUNC）——不能判定`)
  } else {
    const targetDocs = probe.docs.filter((d) => d.cls === 'TARGET_SYNC')
    // TARGET 声明模型：同键按应答中最后（最高优先级 seq）文档裁决。
    const modelDecls = targetDocs.filter((d) => d.hasModel)
    const adjudicated = modelDecls.length > 0 ? [...modelDecls].sort((a, b) => a.seq - b.seq).at(-1) : undefined
    if (exp.model) {
      if (!targetDocs.length) {
        failPartial('cfgdoc', '配置文档没有 TARGET_SYNC（opencode.json/jsonc）分类行——声明证据缺失，不作证据')
      } else if (!adjudicated) {
        failPartial('cfgdoc', `TARGET 文档未声明 model——期望 ${exp.model.raw} 无声明证据`)
      } else {
        // 协议面：mv 列已是投影 `providerID/modelID`（变体单列 var），直接比对。
        const adjudicatedPair = adjudicated.model
        if (adjudicated.modelUnusable || !adjudicatedPair) {
          unknownBecause('cfgdoc', `TARGET 文档 ${adjudicated.sha8} 的 model 声明不可解析——应答不可解析为 unknown`)
        } else if (adjudicatedPair !== `${exp.model.providerID}/${exp.model.modelID}`) {
          // 不一致：点名两份文档（最后裁决 + 期望），覆盖冲突同样点名。
          const others = modelDecls.filter((d) => d !== adjudicated).map((d) => `doc ${d.sha8} 声明 ${d.model ?? '?'}`)
          failPartial('cfgdoc', `TARGET 声明按最后文档裁决为 ${adjudicatedPair}（doc ${adjudicated.sha8}）≠ 期望 ${exp.model.raw}${others.length ? `；其余声明：${others.join('、')}` : ''}`)
        } else {
          const variantNote = adjudicated.variant !== undefined && adjudicated.variant !== exp.model.variant
            ? `；声明变体 #${adjudicated.variant} ≠ 期望${exp.model.variant ? ` #${exp.model.variant}` : '（无）'}`
            : ''
          if (variantNote) failPartial('cfgdoc', `TARGET 声明 ${adjudicatedPair} 匹配，但变体不符${variantNote}`)
          else note('cfgdoc', `TARGET 声明按最后文档（最高优先级）裁决为 ${adjudicatedPair}（doc ${adjudicated.sha8}），与期望一致（${targetDocs.length} 份 TARGET 文档）`)
        }
        // 覆盖/冲突检查：managed/其它已加载/来源不明层的同键声明只参与冲突
        // 检查——与裁决值不同且优先级不可建立 → unknown。
        const adjPair = adjudicated ? adjudicated.model : undefined
        for (const d of probe.docs) {
          if (d.cls === 'TARGET_SYNC' || d.cls === 'DIR' || !d.hasModel || d.modelUnusable || !d.model) continue
          if (d.model !== adjPair) {
            unknownBecause('cfgdoc', `${d.cls === 'MANAGED_LAYER' ? '受管层' : d.cls === 'ORIGIN_UNKNOWN' ? '来源不明文档' : '其它已加载文档'} ${d.sha8} 声明 ${d.model}，与 TARGET 裁决 ${adjPair ?? '?'} 冲突且优先级不可建立——不能判定`)
          }
        }
      }
    } else {
      // 控制端未指定默认模型：TARGET 若声明了 model 不构成冲突（回退链默认
      // 不构成冲突），但点名叫名；providers-only 本身是确定的缺项。
      if (adjudicated) note('cfgdoc', `控制端未指定默认模型；TARGET 文档 ${adjudicated.sha8} 声明了 ${adjudicated.model ?? '?'}（不构成冲突）`)
    }
    // provider 键：TARGET 文档键并集必须覆盖期望键（Config 合并语义：跨层并集）。
    const union = new Set(targetDocs.flatMap((d) => d.providerKeys))
    if (targetDocs.some((d) => d.providerKeysUnusable)) {
      unknownBecause('cfgdoc', 'TARGET 文档 provider 键投影超过 4096 字节（?）——键清单不可用')
    }
    for (const key of exp.providerKeys) {
      if (!union.has(key)) failPartial('cfgdoc', `配置文档 providers 并集缺少期望键 ${key}`)
    }
    if (!checks.some((c) => c.id === 'cfgdoc')) note('cfgdoc', `配置文档 providers 并集与期望一致（${targetDocs.length} 份 TARGET 文档）`)
  }

  // ── Provider 定义检查（activation / package）──
  for (const key of exp.providerKeys) {
    const row = probe.providers.find((p) => p.id === key)
    if (!row) {
      // D-9 预热缝：延迟重查后仍缺 → provider 语境点名（对应 model 快照未定
      // 型措辞）；无重读标记 → 沿用既有文案。
      const warmup = probe.provDelayedReread ? '（延迟重读后仍缺——引擎 provider 快照可能未定型）' : ''
      failPartial(`provider:${key}`, `provider ${key} 不在引擎 /api/provider${warmup}`)
      continue
    }
    // activation 值域：auto/enabled/disabled；'active' 等未知值与 '?' → unknown；
    // 真缺失（undefined）→ 注记不阻断。
    const act = row.activation
    if (act === undefined) {
      note(`provider:${key}`, `provider ${key} 缺 activation（注记，不阻断）`)
    } else if (act === '?') {
      unknownBecause(`provider:${key}`, `provider ${key} activation 不可读（?）——不能判定`)
    } else if (act === 'disabled') {
      failPartial(`provider:${key}`, `provider ${key} activation=disabled——明确不通过`)
    } else if (act === 'auto' || act === 'enabled') {
      // 上游契约（钉版 2.6.6 packages/core/src/provider.ts：available 就是过滤
      // 后的返回列表本身——disabled 已剔除、auto 由引擎自判可用性；2.6.7
      // handler 直返 providers.available()，schema 无 available 字段；26.101
      // R4 实测行键 id/integrationID/name/activation/package/settings）：
      // 「行存在于返回列表」即可用性证明。available 不再作为判定输入——
      // 钉版引擎恒缺失，旧门会把 enabled provider 压成 unknown、盖掉已累积
      // 的 partial（D-8）。
      note(`provider:${key}`, `provider ${key} activation=${act}，在可用列表（返回列表即可用列表）`)
    } else {
      unknownBecause(`provider:${key}`, `provider ${key} activation=${act} 不是 auto/enabled/disabled——值域外，不能判定`)
    }
    // package：v2 原生 providers.<id>.package 精确比对。
    const wantPkg = exp.packageById[key]
    const legacyNpm = exp.legacyNpmById[key]
    if (wantPkg !== undefined) {
      if (row.package === '?') unknownBecause(`provider:${key}`, `provider ${key} package 不可读（?）——不能判定`)
      else if (row.package === undefined) unknownBecause(`provider:${key}`, `provider ${key} 配置了 package=${wantPkg} 但引擎 package 缺失`)
      else if (row.package !== wantPkg) failPartial(`provider:${key}`, `provider ${key} package=${row.package} ≠ 配置 ${wantPkg}`)
      else note(`provider:${key}`, `provider ${key} package 与配置一致`)
    } else if (legacyNpm !== undefined) {
      unknownBecause(`provider:${key}`, `provider ${key} 配置的是旧格式 npm=${legacyNpm}——旧格式包来源未核验，维持 unknown`)
    } else {
      note(`provider:${key}`, `provider ${key} 未配置包来源——package=${row.package ?? '-'}（注记，不判失败）`)
    }
  }

  // ── 凭据挂接检查（适用范围 = 期望 provider ∩ 控制端 api 凭据 id）──
  for (const key of exp.providerKeys) {
    if (!o.credentialIds.includes(key)) {
      note(`hook:${key}`, `provider ${key} 无对应控制端 api 凭据——挂接不适用（注记）`)
      continue
    }
    const row = probe.providers.find((p) => p.id === key)
    if (row?.integrationID === '?') {
      unknownBecause(`hook:${key}`, `provider ${key} 的 integrationID 不可用（?）——不回退 entry.id`)
      continue
    }
    const hookKey = row?.integrationID ?? key
    if (o.effectiveIds.includes(hookKey)) {
      note(`hook:${key}`, `provider ${key} 挂接凭据 ${hookKey} 在本次生效列表`)
    } else {
      failPartial(`hook:${key}`, `provider ${key} 挂接凭据 ${hookKey} 不在本次生效列表——重跑 sync-auth/verify-auth`)
    }
  }

  // ── 默认模型检查 ──
  if (!exp.model) {
    // providers-only：模型列表/DEF 都不构成证明——确定的缺项，partial 点名。
    failPartial('default-model', '默认模型未比对——控制端未指定默认模型')
  } else {
    const pair = exp.model
    const row = probe.models.find((mo) => mo.providerID === pair.providerID && mo.modelID === pair.modelID)
    const defPairOk = probe.def !== undefined && !('missing' in probe.def) && !('unusable' in probe.def)
      && probe.def.providerID === pair.providerID && probe.def.modelID === pair.modelID
    if (!row) {
      // 模型列表缺失该行：TARGET 声明与 DEF 均匹配时远端已做一次延迟只读重读
      // （DELAYRE）；仍缺维持 partial 并点名快照竞态。
      if (defPairOk && !checks.some((c) => c.id === 'cfgdoc' && !c.ok)) {
        failPartial('default-model', `引擎模型快照可能未定型——稍后重跑 verify-auth（期望对 ${pair.raw} 在 /api/model 仍无行${probe.delayedReread ? '，延迟重读后仍缺' : ''}；TARGET 声明与 DEF 均一致）`)
      } else {
        failPartial('default-model', `期望对 ${pair.raw} 在 /api/model 200 应答中无行`)
      }
    } else if (row.enabled === false) {
      failPartial('default-model', `期望对 ${pair.raw} enabled=false（明确禁用）`)
    } else if (row.enabled === '?') {
      unknownBecause('default-model', `期望对 ${pair.raw} 的 enabled 不可读（?）——不能判定`)
    } else if (row.enabled === undefined) {
      // enabled 缺失一律 unknown（DEF 碰巧命中不算证明）。
      unknownBecause('default-model', `期望对 ${pair.raw} 在模型列表缺 enabled 字段——不能判定（DEF 命中不构成证明）`)
    }
    if (probe.def === undefined) {
      unknownBecause('default-model', '/api/model/default 读回缺失')
    } else if ('missing' in probe.def) {
      failPartial('default-model', `引擎没有默认模型（DEF -）——与期望 ${pair.raw} 不一致`)
    } else if ('unusable' in probe.def) {
      unknownBecause('default-model', 'DEF 字段缺失，实际默认模型不能确认')
    } else if (probe.def.providerID !== pair.providerID || probe.def.modelID !== pair.modelID) {
      failPartial('default-model', `实际默认模型 DEF ${probe.def.providerID}/${probe.def.modelID} ≠ 期望 ${pair.raw}`)
    }
    // 文案边界：DEF 只比较模型对，变体只在文档声明面比较——运行时变体未被验证。
  }

  return finish()
}

/** 指纹化：与对端指纹化器同一形状——sha256 前 12 位。 */
const fp12 = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 12)

/** 读回行按 id 归组——**只数活动行**（active='1'）：唯一性只在活动行上成立，
 *  良性 inactive 历史不计。活动位不可读（'?'）与 integrationID 不可用（'?'）
 *  由调用方先判 unknown。 */
function indexActiveReadback(creds: EngineCredView[]): { byId: Map<string, string[]>; unusable: boolean } {
  const m = new Map<string, string[]>()
  let unusable = false
  for (const c of creds) {
    if (c.id === '?') { unusable = true; continue }
    if (c.active === '?') { unusable = true; continue }
    if (c.active !== '1') continue
    if (!c.fp) continue
    const list = m.get(c.id) ?? []
    list.push(c.fp)
    m.set(c.id, list)
  }
  return { byId: m, unusable }
}

/** 绑定证据交叉核验：远端内嵌判定器（同一份 TS 源）给出的 BIND 行与控制端
 *  用同一判定器对转录直跑的结论必须一致；不一致 = 证据链被污染 → unknown。 */
function judgeBindConsistent(view: AuthSyncRunView, instance: RemoteInstance): { ok: boolean; reason?: string } {
  if (!view.bind) return { ok: false, reason: '远端没有 BIND 裁决行（程序未完成）' }
  if (!view.bind.ok) return { ok: false, reason: BINDING_REASON_TEXT[view.bind.reason ?? ''] ?? `绑定失败（${view.bind.reason ?? '原因未知'}）` }
  if (view.locBad || !view.transcript) return { ok: false, reason: '进程转录缺失或越界——证据链不可用' }
  const managed = resolveManagedPaths({ appVersion: instance.appVersion, home: view.transcript.home, enginePath: instance.enginePath })
  if (!managed) return { ok: false, reason: BINDING_REASON_TEXT['no-managed-paths']! }
  const local = judgeInstanceBinding(view.transcript, managed)
  if (!local.ok) return { ok: false, reason: BINDING_REASON_TEXT[local.reason] ?? `绑定判定未过（${local.reason}）` }
  return { ok: true }
}

/** 六态判定（纯函数）：只认**写后证据**——引擎提交应答 + 写后代际复验 +
 *  写后读回（唯一活动行）。绑定失败在任何变更之前就拒绝（不走本函数）。
 *  回执丢失/代际变化是「结果不能确认」（unknown），绝不声称零写或已回滚。 */
export function classifyAuthSync(o: {
  replies: Array<{ id: string; ok: boolean; reason?: string }>
  post: AuthSyncRunView
  pushedFp: Record<string, string>
  controlFp: Record<string, string>
}): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } {
  const ids = Object.keys(o.pushedFp)
  const { byId, unusable } = indexActiveReadback(o.post.credsPost.length > 0 ? o.post.credsPost : o.post.creds)
  const failedById = new Map(o.replies.filter((r) => !r.ok).map((r) => [r.id, r.reason ?? '引擎应答错误']))
  const effective: string[] = []
  const failed: Array<{ id: string; reason: string }> = []
  const pending: string[] = []
  const notes: string[] = []
  let ambiguous = false

  const finishUnknown = (): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } =>
    ({ credentialState: 'unknown', effective, failed, pending, notes })

  // 提交后代际复验缺失/失败 → 结果不能确认（不宣称零写/已回滚）。
  if (o.post.gen?.post !== true) {
    notes.push('提交后代际复验缺失或失败——结果不能确认')
    return finishUnknown()
  }
  // 提交前代际复验缺失/失败 → 提交未发生（程序已拒），同样不能确认结果。
  if (o.post.gen?.pre !== true) {
    notes.push('提交前代际复验缺失或失败——结果不能确认')
    return finishUnknown()
  }
  if (o.post.engine !== 'running') {
    notes.push('提交后引擎状态不可用，不能确认')
    return finishUnknown()
  }
  if (o.post.credsParseFail) {
    notes.push('引擎 /api/credential 写后读回解析失败')
    return finishUnknown()
  }
  if (unusable) {
    notes.push('读回行 integrationID 或活动位不可用（?）——生效值不能确认，不回退')
    return finishUnknown()
  }

  // 写后读回整体不可用（应答 OK 但一个活动行都没有）→ 结果不能确认（A10）。
  const anyRows = ids.some((id) => (byId.get(id)?.length ?? 0) > 0)
  if (!anyRows && ids.length > 0 && o.replies.some((r) => r.ok)) {
    notes.push('写后读回不可用（无活动行）——结果不能确认')
    return finishUnknown()
  }

  for (const id of ids) {
    const reason = failedById.get(id)
    if (reason !== undefined) { failed.push({ id, reason }); continue }
    if (!o.replies.some((r) => r.ok && r.id === id)) { failed.push({ id, reason: '未出现在引擎应答的提交成功列表' }); continue }
    const fps = byId.get(id)
    if (!fps || fps.length === 0) {
      pending.push(id)
      notes.push(`${id}：提交应答 OK 但写后读回无活动行——引擎侧状态待确认`)
      continue
    }
    if (fps.length > 1) {
      ambiguous = true
      notes.push(`${id}：引擎里有 ${fps.length} 行活动凭据，生效值不能确认`)
      continue
    }
    const a = fps[0] === o.pushedFp[id]
    const b = fps[0] === o.controlFp[id]
    if (a && b) effective.push(id)
    else if (!a && b) {
      // (a)败(b)成：对端已是当前 key（另一写入方生效）——项级 (b) 门计入生效
      //（2026-12-25 评审钉死：判 verified 不判 partial，文案点名「无需重跑」）
      effective.push(id)
      notes.push(`${id}：对端已是当前 key（另一写入方生效），本次推送未核——无需重跑`)
    } else if (a && !b) {
      // 仅 (a)：对端生效的是首连 key，控制端期间已轮换
      pending.push(id)
      notes.push(`${id}：对端已生效首连时的 key，控制端期间已更换（${id}）——重跑 sync-auth`)
    } else {
      ambiguous = true
      notes.push(`${id}：读回指纹与提交载荷、控制端都不一致`)
    }
  }
  if (ambiguous) return finishUnknown()
  if (failed.length > 0 || pending.length > 0) {
    return { credentialState: 'partial', effective, failed, pending, notes }
  }
  return { credentialState: 'verified', effective, failed, pending, notes }
}

/** 只读读回判定（verifyAuth 专用——零写）：以冻结/控制端基准比对活动读回，
 *  并核代际稳定（绑定相位 vs 读后相位）。缺项 = partial（点名重跑 sync-auth），
 *  歧义/不可读/换进程 = unknown，绝不自动补推。 */
export function classifyAuthReadback(o: {
  view: AuthSyncRunView
  bindOk: boolean
  bindReason?: string
  baselineFp: Record<string, string>
  controlFp: Record<string, string>
}): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } {
  const ids = Object.keys(o.baselineFp)
  const notes: string[] = []
  const failed: Array<{ id: string; reason: string }> = []
  const pending: string[] = []
  const effective: string[] = []
  const unknown = (): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } =>
    ({ credentialState: 'unknown', effective, failed, pending, notes })
  if (!o.bindOk) {
    return { credentialState: 'unknown', effective: [], failed, pending, notes: [o.bindReason ?? '目标绑定失败——不能确认'] }
  }
  if (o.view.gen?.bind !== true) {
    notes.push('绑定时点代际复验缺失——证据链不完整')
    return unknown()
  }
  if (o.view.gen?.post !== true) {
    notes.push('取证结束代际复验缺失或失败——进程更换不能排除')
    return unknown()
  }
  if (o.view.engine !== 'running') {
    notes.push(o.view.engine === 'not-running' ? '引擎未运行，读回不可用' : o.view.engine === 'no-password' ? '引擎在跑但取不到它的 API 密码（外部实例）' : '引擎状态不可用，读回不能确认')
    return unknown()
  }
  if (o.view.credsParseFail) {
    notes.push('引擎 /api/credential 读回解析失败')
    return unknown()
  }
  const { byId, unusable } = indexActiveReadback(o.view.creds)
  if (unusable) {
    notes.push('读回行 integrationID 或活动位不可用（?）——不回退，不能确认')
    return unknown()
  }
  let ambiguous = false
  for (const id of ids) {
    const fps = byId.get(id)
    if (!fps || fps.length === 0) {
      pending.push(id)
      notes.push(`${id}：引擎里没有活动凭据行——重跑 sync-auth 补齐`)
      continue
    }
    if (fps.length > 1) {
      ambiguous = true
      notes.push(`${id}：引擎里有 ${fps.length} 行活动凭据，生效值不能确认`)
      continue
    }
    if (fps[0] === o.baselineFp[id]) effective.push(id)
    else {
      pending.push(id)
      notes.push(`${id}：读回指纹与基准不一致——重跑 sync-auth 对齐`)
    }
  }
  if (ambiguous) return unknown()
  if (pending.length > 0 || failed.length > 0) {
    return { credentialState: 'partial', effective, failed, pending, notes }
  }
  return { credentialState: 'verified', effective, failed, pending, notes }
}
/** How long a probe result is trusted before asking the peer again. */
const EGRESS_TTL_MS = 5 * 60_000
/** 冷探测冷却：同一实例 5 分钟内不重发（启动风暴与手动刷新都不会打爆对端）。 */
export const COLD_PROBE_COOLDOWN_MS = 5 * 60_000
const coldProbeAt = new Map<string, number>()

/** 冷探测到期判定（纯函数，单测钉死）：从未探过（undefined）立即到期。 */
export function coldProbeDue(lastAt: number | undefined, now: number): boolean {
  return now - (lastAt ?? 0) >= COLD_PROBE_COOLDOWN_MS
}

/** Effective R9 config for one instance (defaults filled in). */
export function proxyConfig(instance: RemoteInstance): InstanceProxyConfig {
  return {
    enabled: instance.proxy?.enabled ?? PROXY_DEFAULTS.enabled,
    localPort: instance.proxy?.localPort && instance.proxy.localPort > 0 ? instance.proxy.localPort : PROXY_DEFAULTS.localPort,
    remotePort: instance.proxy?.remotePort && instance.proxy.remotePort > 0 ? instance.proxy.remotePort : PROXY_DEFAULTS.remotePort,
    allow: instance.proxy?.allow ?? [],
  }
}

/** Is something already listening on the control-side relay port? (A detached
 *  `ocrc remote proxy-serve` from an earlier `up`, or an unrelated service —
 *  both mean "do not bind here".) */
function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.connect(port, '127.0.0.1')
    const done = (v: boolean) => {
      srv.destroy()
      resolve(v)
    }
    srv.once('connect', () => done(true))
    srv.once('error', () => done(false))
    srv.setTimeout(1_000, () => done(false))
  })
}

/** ssh prints advisory lines that are not our story (post-quantum warning, host
 *  key notices). Kept out of log tails so a real error is readable. */
export function cleanSshNoise(text: string): string {
  return (text ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => !/^\*\* WARNING: connection is not using/.test(l))
    .filter((l) => !/^\*\* This session may be vulnerable/.test(l))
    .filter((l) => !/^\*\* The server may need to be upgraded/.test(l))
    .filter((l) => !/^Warning: Permanently added /.test(l))
    .join('\n')
}

/** Remote: one round of environment facts (uname / glibc / HOME / 全部地址). */
export function buildInstanceEnvProbeCommand(): string {
  return [
    'echo "UNAME=$(uname -s -m 2>/dev/null)"',
    'echo "LDD=$(ldd --version 2>/dev/null | head -1)"',
    'echo "HOME=$HOME"',
    // bind=lan 的地址菜单用：对端全部地址（只展示，永不自动替用户选）。
    'echo "IPS=$(hostname -I 2>/dev/null)"',
  ].join('; ')
}

/** Remote: HTTP health of the instance **on the controlled host** — answered
 *  before any tunnel exists, so `up` can tell "start it" from "just forward it".
 *  Uses the runtime we pushed (a host may have no curl), and always prints one
 *  line: the status code, or `000`. */
export function buildRemoteHealthCommand(appVersion: string, port: number): string {
  const node = instancePaths(appVersion).node
  const js = `const h=require('http');const r=h.get({host:'127.0.0.1',port:${port},path:'/health',timeout:3000},s=>{console.log(s.statusCode);process.exit(0)});r.on('error',()=>{console.log('000');process.exit(0)});r.on('timeout',()=>{console.log('000');r.destroy();process.exit(0)})`
  return `if [ -x ${node} ]; then ${node} -e "${js}"; else echo 000; fi`
}

export function parseEnvProbe(out: string): InstanceInspection {
  const kv = new Map<string, string>()
  for (const line of (out ?? '').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim())
  }
  return {
    uname: kv.get('UNAME') || undefined,
    glibc: parseGlibcVersion(kv.get('LDD')),
    home: kv.get('HOME') || undefined,
    ips: (kv.get('IPS') ?? '').split(/\s+/).map((s) => s.trim()).filter(Boolean),
  }
}

interface InstanceRuntime {
  state: InstanceState
  detail?: string
  since?: number
  logs: string[]
  inspected?: InstanceInspection
  terminal?: { ok: boolean; reason?: string }
  runtimeVersion?: string
  /** 我们 pin 的那棵树的实测版本（plan/apply 探测写入）。 */
  appVersion?: string
  /** **正在跑的实例**自己报的版本（GET /api/version 实测）。与 pin 不一致时
   *  面板必须两个都说，不许拿 pin 冒充实况。 */
  liveApp?: string
  engine?: { path: string; version: string }
  forward?: ChildProcess
  forwardPid?: number
  /** The `-L` we hold for the pairing URL, when the desktop shell is not the one
   *  forwarding. Kept apart from `forward` so the relay bookkeeping is untouched. */
  pairForward?: ChildProcess
  /** Cached egress decision for this peer (see egressFor). */
  egress?: { relay: boolean; reason: string; probe?: EgressProbe; at: number }
  /** Cached auth-drift verdict (see authSyncFor): 只比哈希，凭据内容不落任何缓存。 */
  authSync?: { sync: AuthSyncState; reason?: string; at: number }
  /** 最近一次凭据同步/复核的六态结论（内存态；status 的 cred 字段来源）。 */
  lastCred?: { state: CredentialState; providerState?: ProviderVerifyState; at: number }
  /** An `-R` relay adoption check is in flight (see ensureExternalRelayAsync). */
  relayPending?: boolean
  /** External-mode re-check timer (no child process to watch in that mode). */
  monitorTimer?: ReturnType<typeof setInterval>
  forwardAttempts: number
  forwardTimer?: ReturnType<typeof setTimeout>
  stopping: boolean
}

/** D7: which role is spawning a forward — the marker records it, because the two
 *  owners behave differently when they exit (a CLI tunnel is detached and
 *  outlives the command; a service tunnel dies with the service). */
function ownerRoleFor(detachedForwards: boolean): 'service' | 'cli' {
  return detachedForwards ? 'cli' : 'service'
}

/** Local port of the tunnel URL. */
export function instanceUrl(localPort: number): string {
  return `http://127.0.0.1:${localPort}`
}

/** The ssh fields every forward spec needs, taken from one place so no site can
 *  forget the auth mode — a tunnel that authenticates differently from the probe
 *  that just succeeded shows up as "预演通过，启动失败" and nothing else. */
function sshFields(instance: RemoteInstance): Pick<ForwardSpec, 'host' | 'port' | 'user' | 'sshAuth' | 'sshPassword' | 'sshKeyPath' | 'sshAlias'> {
  return {
    host: instance.host,
    port: instance.port,
    user: instance.user,
    sshAuth: instance.sshAuth,
    sshPassword: instance.sshPassword,
    sshKeyPath: instance.sshKeyPath,
    sshAlias: instance.sshAlias,
  }
}

export function createRemoteInstanceManager(opts: {
  store: RemoteInstancesStore
  /** Extra env prefix for the instance's own serve line (P3 injects the proxy). */
  serveEnvPrefix?: (instance: RemoteInstance) => string
  /**
   * Control-side env var names to forward into the instance's serve line.
   * Defaults to `OCRC_INSTANCE_ENV` (comma-separated). This is a **generic**
   * passthrough: ocrc does not know which var is a credential or what it is
   * for — it only makes `{env:VAR}` in the peer's config resolvable.
   */
  envPassthrough?: readonly string[]
  /**
   * How the tunnel process is owned:
   *   · `supervised` (default; the panel host) — piped stdio so the log tail is
   *     live, and `dispose()` tears it down;
   *   · `detached` (the CLI) — the tunnel must **outlive the command** that
   *     created it: spawned detached with stderr appended to
   *     `<ocrcHome>/remote-forward.log`, `unref()`ed so the CLI can exit, and
   *     `dispose()` leaves it alone. Without this split one of the two is wrong:
   *     a piped child keeps the CLI's event loop alive (so `up` hangs), and
   *     killing it on dispose makes `up` pointless.
   */
  forwards?: 'supervised' | 'detached'
  /**
   * Who owns the UI tunnel:
   *   · `self` (default) — this manager spawns `-L`/`-R` and reconnects;
   *   · `external` — the openchamber desktop shell owns the UI's `-L`. This
   *     manager still runs the local relay listener and owns the reverse `-R`
   *     leg, uses a short-lived verification forward for probes, and never
   *     spawns or kills the user's UI tunnel.
   */
  tunnelOwner?: 'self' | 'external'
  /** Override the control-side home used for the forward log. */
  home?: string
  forwardLogPath?: string
  /** C1: where the control side's opencode config lives (defaults to
   *  `~/.config/opencode`; the CLI/panel pass nothing). Injectable so the config
   *  sync can be exercised without touching the developer's own config. */
  localConfigDir?: string
  /** C3: the control side's `auth.json` (defaults to
   *  `~/.local/share/opencode/auth.json`). */
  localAuthPath?: string
}): RemoteInstanceManager {
  const runtimes = new Map<string, InstanceRuntime>()
  const detachedForwards = opts.forwards === 'detached'
  const externalTunnel = opts.tunnelOwner === 'external'
  const forwardLogPath = opts.forwardLogPath ?? join(opts.home ?? ocrcHome(), 'remote-forward.log')
  const passthroughNames = opts.envPassthrough
    ?? (process.env.OCRC_INSTANCE_ENV ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  /** Values for the names the *control side* chose; absent vars are dropped. */
  const passthroughEnv = (): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const name of passthroughNames) {
      const value = process.env[name]
      if (value !== undefined && value !== '') out[name] = value
    }
    return out
  }

  const rt = (id: string): InstanceRuntime => {
    let r = runtimes.get(id)
    if (!r) {
      r = { state: 'unknown', logs: [], forwardAttempts: 0, stopping: false }
      runtimes.set(id, r)
    }
    return r
  }

  const pushLog = (id: string, line: string) => {
    const clean = cleanSshNoise(line).trim()
    if (!clean) return
    const r = rt(id)
    for (const one of clean.split('\n')) if (one.trim()) r.logs.push(one.trim())
    if (r.logs.length > LOG_CAP) r.logs.splice(0, r.logs.length - LOG_CAP)
  }

  const setState = (id: string, state: InstanceState, detail?: string) => {
    const r = rt(id)
    r.state = state
    r.detail = detail
    r.since = Date.now()
    log.info(`instance ${id}: ${state}${detail ? ` — ${detail}` : ''}`)
  }

  /** 实测到的运行版本写两处：内存表（status 立刻可见）+ store.observed（service
   *  重启后仍可见）。没有实测就什么都不写——"未知"是诚实的，猜一个不是。 */
  const noteLiveApp = (id: string, app?: string) => {
    if (!app) return
    rt(id).liveApp = app
    const prev = opts.store.get(id)
    // 终审R10#1：合并已有 observed（尤其 auth）——整体覆盖会让 plan 写入的
    // 凭据结论在随后的 probe/up 或 service 重启时静默丢失（drift 徽章假阴性）。
    if (prev) opts.store.update(id, { observed: { ...prev.observed, app, at: Date.now() } })
  }

  const need = (id: string): RemoteInstance => {
    const instance = opts.store.get(id)
    if (!instance) throw new Error(`unknown remote instance ${id}`)
    return instance
  }

  /** One caliber for diff/push/pull: the ignore table filters the two file
   *  inventories BEFORE any comparison, so no ignored path can re-enter via a
   *  directory push or a pull. Mutates the fresh state objects in place. */
  function instanceIgnore(instance: RemoteInstance): { patterns: string[]; matcher: (rel: string) => boolean } {
    const patterns = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS]
    return { patterns, matcher: compileIgnoreMatcher(patterns) }
  }

  function applyInstanceIgnore(instance: RemoteInstance, local: LocalConfigState, peer: PeerConfigState): { patterns: string[]; filtered: number } {
    const { patterns, matcher } = instanceIgnore(instance)
    if (patterns.length === 0) return { patterns, filtered: 0 }
    const before = local.files.length + peer.files.length
    local.files = local.files.filter((f) => !matcher(f.rel))
    peer.files = peer.files.filter((f) => !matcher(f.rel))
    return { patterns, filtered: before - local.files.length - peer.files.length }
  }

  const ssh = (instance: SshTargetRef, command: string, timeoutMs = 60_000) => sshRun(instance, command, { timeoutMs })

  // ── D7: forward ownership ───────────────────────────────────────────────────
  // A leg with no owner is what made the egress incident possible: nobody could
  // tell "nobody holds it" from "someone else holds it". Every spawn now writes a
  // marker, and every spawn looks first.

  const ownerRole = ownerRoleFor(detachedForwards)

  /** Look before spawning. A live holder means reuse (a second `-L` on the same
   *  port is a reconnect loop under `ExitOnForwardFailure`; a second `-R` on the
   *  same peer port just fails). A stale marker is cleaned up and ignored. */
  function holderOf(instance: RemoteInstance, kind: ForwardKind) {
    const lookup = findHolder(instance.id, kind, opts.home)
    if (lookup.staleCleared) pushLog(instance.id, `${kind} 的持有者标记是陈旧的（进程已不在），已清理`)
    return lookup.holder
  }

  function markForward(instance: RemoteInstance, kind: ForwardKind, child: ChildProcess, ports: { localPort?: number; remotePort?: number }): void {
    if (!child.pid) return
    writeForwardMarker({
      instanceId: instance.id, kind, pid: child.pid, owner: ownerRole,
      localPort: ports.localPort, remotePort: ports.remotePort, startedAt: Date.now(), host: instance.host,
    }, opts.home)
  }

  /**
   * Pipe a staged directory into one remote script on stdin (`tar -xzf -`).
   *
   * System `tar` on purpose, same posture as system `ssh`: the payload is our
   * own staged tree, the far side is POSIX sh + coreutils, and a hand-rolled
   * archive writer would be a second thing to get wrong. The tar process's
   * failure has to reach the caller too — an empty archive still extracts
   * "successfully", so a tar error would otherwise look like a clean sync.
   */
  /** Config-sync apply 的运载层（实现挪到 remote-instance-push 与 sshRun 同排，
   *  测试可在同一 ssh 缝上拦截）：staged 目录 → gzip tar → 对端脚本 stdin。 */
  function pipeTarToSsh(instance: SshTargetRef, dir: string, script: string, timeoutMs = 120_000): Promise<SshResult> {
    return pipeTarOverSsh(instance, dir, script, timeoutMs)
  }

  /** ssh with **binary** stdout — a pull streams a gzipped tar there, so the
   *  bytes must never round-trip through a string decode.
   *  F1 同款运载：拉取脚本的路径清单可变长（isSafeConfigRel 只限单条 ≤512 字符，
   *  条数无上限），宽选区下单条 argv 可逼近 win32 CreateProcess 的 32,767 上限
   *  ——脚本整体走 stdin（base64 载荷），argv 只剩 ≤2KB 启动器。 */
  function sshCaptureBinary(instance: SshTargetRef, script: string, timeoutMs = 120_000): Promise<{ code: number | null; stdoutBuf: Buffer; stderr: string }> {
    return new Promise((resolve) => {
      const run = stdinRunTransport(script, { marker: 'OCRC-STDIN-RUN' })
      const child = spawn('ssh', buildSshExecArgs(instance, run.command), { stdio: ['pipe', 'pipe', 'pipe'], env: askpassEnv(instance) })
      const chunks: Buffer[] = []
      let stderr = ''
      let settled = false
      const stdoutBuf = () => Buffer.concat(chunks)
      const done = (r: { code: number | null; stdoutBuf: Buffer; stderr: string }) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(r)
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* gone */ }
        done({ code: null, stdoutBuf: stdoutBuf(), stderr: `${stderr}\ntimeout after ${timeoutMs}ms` })
      }, timeoutMs)
      child.stdout?.on('data', (d: Buffer) => chunks.push(d))
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      child.on('error', (err) => done({ code: null, stdoutBuf: stdoutBuf(), stderr: `${stderr}\n${err.message}` }))
      child.on('close', (code) => done({ code, stdoutBuf: stdoutBuf(), stderr }))
      // EPIPE = 远端早退（脚本已消费输入或连接断）；exit code/stderr 才是真话。
      child.stdin?.on('error', () => { /* reported through stderr/exit code */ })
      child.stdin?.end(run.payload)
    })
  }

  // ── probes ──────────────────────────────────────────────────────────────────

  async function probeEnv(instance: RemoteInstance): Promise<InstanceInspection | undefined> {
    const r = await ssh(instance, buildInstanceEnvProbeCommand(), 25_000)
    if (r.code !== 0) return undefined
    return parseEnvProbe(r.stdout)
  }

  /** R12 gate. A pinned path must itself pass; an unpinned host is searched in
   *  preference order and the winner becomes the pin. */
  async function resolveEngine(instance: RemoteInstance): Promise<EnginePick> {
    const candidates = instance.enginePath
      ? [instance.enginePath]
      : DEFAULT_ENGINE_CANDIDATES
    const r = await ssh(instance, buildEngineProbeCommand(candidates), 45_000)
    const parsed = parseEngineProbe(r.stdout)
    const pick = pickV2Engine(parsed)
    if (!pick.ok && instance.enginePath) {
      return {
        ok: false,
        seen: parsed,
        error: `锁定版本的 OpenCode 版本不符合要求（需要 v2）：${parsed.map((c) => `${c.path} → ${c.raw || '（版本未知）'}`).join('；') || instance.enginePath}`,
      }
    }
    return pick
  }

  async function remoteHealth(instance: RemoteInstance): Promise<string> {
    const r = await ssh(instance, buildRemoteHealthCommand(instance.appVersion, instance.instancePort), 20_000)
    return (r.stdout ?? '').trim().split('\n').pop()?.trim() || '000'
  }

  async function waitHealthy(instance: RemoteInstance, timeoutMs = 45_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if ((await remoteHealth(instance)) === '200') return true
      await new Promise((r) => setTimeout(r, 1_500))
    }
    return false
  }

  // ── instance process (remote) ───────────────────────────────────────────────

  /** `healthTimeoutMs` is a test seam (upgrade/rollback pass it through; real
   *  callers keep the 45s default) — the deadline given to `waitHealthy`. */
  async function startInstance(instance: RemoteInstance, enginePath: string, guard = false, healthTimeoutMs = 45_000): Promise<InstanceOutcome> {
    const prefix = guard ? buildOfflineGuardExports() : opts.serveEnvPrefix?.(instance) ?? ''
    // R9: the engine's egress goes to its own loopback, which the reverse
    // forward brings back to the control side's relay. Loopback stays out of it
    // (NO_PROXY) so the instance can still talk to its engine locally. Only when
    // this peer actually needs us — see egressFor().
    // The URL comes from `relayProxyUrl` on both sides (inject here, compare in
    // `up`): two spellings of the same string would look like a permanent
    // mismatch and restart the instance on every `up`.
    const eg = await egressFor(instance)
    const relay = eg.relay
      ? relayProxyUrl(proxyConfig(instance).remotePort)
      : undefined
    const script = `${prefix}${buildInstanceServeCommand({
      appVersion: instance.appVersion,
      port: instance.instancePort,
      uiPassword: instance.uiPassword,
      enginePath,
      bind: instance.bind,
      // 只在「探测确认出不了网且没走 R9」时注入 off（relayHostFor 钉死判据）；
      // 其余对端跟随 app 默认，relay 状态由它自己的配置跨重启存活。
      relayHost: relayHostFor(eg.probe, eg.relay),
      proxy: relay ? { httpProxy: relay, httpsProxy: relay } : undefined,
      extraEnv: passthroughEnv(),
      detached: true,
    })}`
    pushLog(instance.id, `$ instance serve :${instance.instancePort}（engine ${enginePath}）`)
    const r = await ssh(instance, script, 60_000)
    if (r.code !== 0) return { ok: false, detail: `启动实例失败：${cleanSshNoise(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}`}` }
    if (!(await waitHealthy(instance, healthTimeoutMs))) {
      const tail = await tailRemoteLog(instance)
      return { ok: false, detail: `实例启动后健康检查未通过${tail ? `；远端日志尾：${tail}` : ''}` }
    }
    return { ok: true, detail: `实例在 :${instance.instancePort} HTTP 健康（凭据面以 sync-auth/verify-auth 的 credentialState 为准）` }
  }

  /** 对端 instance.log 里挑一行「人能读」的错误（errorLineFromLog）：取**首个
   *  Error/异常行**而不是末 3 行——2.11.2 现场日志的末 3 行恰好全是收尾噪音
   *  （`requireStack: [] | } | Node.js v24.22.0`），真正的
   *  `Error: Cannot find module '…'` 被挤掉了。多取 40 行做原料，输出仍是一行。 */
  async function tailRemoteLog(instance: RemoteInstance): Promise<string> {
    const p = instancePaths(instance.appVersion)
    const r = await ssh(instance, `tail -n 40 ${p.log} 2>/dev/null || true`, 15_000)
    return errorLineFromLog(cleanSshNoise(r.stdout).split('\n'))
  }

  /** Which egress the **running** instance carries (`none` / a URL / `unknown`).
   *  Read from the peer's own process env, because that is the only place the
   *  decision actually lives once the instance is up. */
  async function probeInstanceProxy(instance: RemoteInstance): Promise<'none' | 'unknown' | string> {
    const r = await ssh(instance, buildInstanceProxyProbeCommand(instance.appVersion, instance.instancePort), 25_000)
    if (r.code !== 0 && !r.stdout.trim()) return 'unknown'
    return parseInstanceProxyProbe(r.stdout)
  }

  async function stopInstance(instance: RemoteInstance): Promise<InstanceOutcome> {    const r = await ssh(instance, buildInstanceStopCommand(instance.appVersion, instance.instancePort), 45_000)
    const code = (await remoteHealth(instance)) === '200'
    if (code) return { ok: false, detail: `实例仍在 :${instance.instancePort} 上响应（stop 未生效）` }
    // exit code is 0 even when nothing was running (the `|| true`), so the health
    // probe — not the exit code — is the assertion.
    pushLog(instance.id, `$ instance stop :${instance.instancePort}`)
    return { ok: true, detail: r.stdout.trim().split('\n').pop() || '已停' }
  }

  // ── components (§2.1：源 = 控制端 opencode 配置的 plugins 数组) ──────────────

  /**
   * Install A-class components (provision.json) and register their engine plugin
   * entries — plus the B/URL/pass-through entries the config carries ("只同步
   * 条目"). ocrc knows nothing about what the components do; it only reads their
   * contract. Every step is idempotent, and the extension install is explicitly
   * non-blocking (a missing console must not stop the instance).
   */
  async function installComponents(
    instance: RemoteInstance,
    resolution: ComponentSourceResolution,
    onLog?: (line: string) => void,
  ): Promise<{ ok: boolean; details: string[]; plugins: PeerPluginEntry[] }> {
    const log = (line: string) => { pushLog(instance.id, line); onLog?.(line) }
    for (const note of resolution.notes) log(note)
    const home = (await ssh(instance, 'printf %s "$HOME"', 20_000)).stdout.trim()
    if (!home) return { ok: false, details: ['读不到远程机器的 $HOME'], plugins: [] }
    const running = (await remoteHealth(instance)) === '200'
    const details: string[] = []
    const plugins: PeerPluginEntry[] = []
    let ok = true
    let extensionInstalled = false
    for (const derived of resolution.components) {
      const component = derived.prepared
      log(`组件：安装 ${component.manifest.name} ${component.manifest.version}`)
      const result = await installPreparedComponent(instance, component, {
        log,
        uiPassword: instance.uiPassword,
        instancePort: instance.instancePort,
        remoteHome: home,
        instanceRunning: running,
        entryOptions: derived.options,
      })
      details.push(...result.details)
      plugins.push(...result.plugins)
      extensionInstalled = extensionInstalled || result.extensionInstalled
      if (!result.ok) ok = false
    }
    const entries = [...plugins, ...resolution.syncEntries]
    if (entries.length > 0) {
      const identities = [...new Set(resolution.components.flatMap((c) => componentIdentity(c.prepared.manifest)))]
      const registered = await registerPeerPlugins(instance, entries, {
        readScript: buildPeerConfigReadScript(),
        log,
        identities,
      })
      details.push(registered.detail)
      if (!registered.ok) ok = false
    }
    for (const derived of resolution.components) {
      const component = derived.prepared
      for (const check of component.manifest.verify ?? []) {
        if (check.kind === 'file') {
          if (check.when === 'directory' && component.manifest.enginePlugin?.kind !== 'directory') continue
          const path = check.path.replace(/^~\//, '$HOME/')
          const mode = check.mode ? `stat -c %a "$f"` : 'echo PRESENT'
          const r = await ssh(instance, `f="${path}"; if [ ! -f "$f" ]; then echo MISSING; else ${mode}; fi`, 30_000)
          const out = r.stdout.trim().split('\n').pop() ?? ''
          if (out === 'MISSING') {
            details.push(`验证失败：${check.path} 不存在`)
            ok = false
          } else if (check.mode && out.replace(/^0+/, '') !== check.mode.replace(/^0+/, '')) {
            details.push(`验证失败：${check.path} 模式 ${out} ≠ ${check.mode}`)
            ok = false
          } else {
            details.push(`验证通过：${check.path}`)
          }
        } else if (check.kind === 'engine-plugin-loaded') {
          const dir = `$HOME/.ocrc/components/${component.manifest.name}/package`
          const r = await ssh(instance, `test -f "${dir}/package.json" && { test -e "${dir}/index.js" || test -e "${dir}/server.js"; } && echo ok`, 30_000)
          if (!/ok/.test(r.stdout)) {
            details.push(`验证失败：${component.manifest.name} 的插件树不在 ${dir}`)
            ok = false
          } else {
            details.push(`验证通过：${component.manifest.name} 插件树已就位`)
          }
        } else if (check.kind === 'guest-installed') {
          // Non-blocking by design: the instance keeps running without its console.
          details.push(extensionInstalled
            ? `验证通过：扩展 ${check.id} 已安装`
            : `注意：扩展 ${check.id} 未确认安装（不阻断实例启动）`)
        }
      }
    }
    return { ok, details, plugins }
  }

  async function installComponentsIfRequested(
    instance: RemoteInstance,
    applyOpts: { components?: string[]; componentsFromConfig?: boolean; onLog?: (line: string) => void },
  ): Promise<{ ok: boolean; details: string[]; plugins: PeerPluginEntry[] } | undefined> {
    // strict 解析：配置读不出来/取件失败 → 抛（apply 带 --with-components 时致命）。
    // 显式 --component 源的错误照旧硬失败（resolveComponentSources 内不做包装）。
    const resolution = await resolveComponentSources({
      components: applyOpts.components,
      componentsFromConfig: applyOpts.componentsFromConfig,
      configDir: opts.localConfigDir,
    })
    if (resolution.components.length === 0 && resolution.syncEntries.length === 0 && resolution.notes.length === 0) {
      return undefined
    }
    return installComponents(instance, resolution, applyOpts.onLog)
  }

  /** Plugin entries for a config-only operation (diff/sync) without installing.
   *  §2.1：派生的 A 类组件**先探对端** `<home>/.ocrc/components/<n>/package/package.json`
   *  ——在才写目录条目（字节已在对端）；不在则保留本地 npm 串（对端引擎自装）并提示。
   *  显式 `--component` 源行为不变：无条件写目录条目。names/specNames 只收"目录条目
   *  会写"的组件——planConfigSync 据此剥本地 npm 串。 */
  async function componentPluginsFor(
    instance: RemoteInstance,
    resolution: ComponentSourceResolution,
  ): Promise<{ plugins: PeerPluginEntry[]; names: string[]; specNames: string[]; notes: string[] }> {
    const plugins: PeerPluginEntry[] = []
    const names: string[] = []
    const specNames: string[] = []
    const notes: string[] = [...resolution.notes]
    if (resolution.components.length === 0) return { plugins, names, specNames, notes }
    const home = (await ssh(instance, 'printf %s "$HOME"', 20_000)).stdout.trim()
    if (!home) throw new Error('读不到远程机器的 $HOME')
    const entryFor = (derived: (typeof resolution.components)[number]): PeerPluginEntry | undefined => {
      const entry = pluginEntryFor(derived.prepared.manifest, home, 'directory')
      if (!entry) return undefined
      const finalOptions: Record<string, unknown> | undefined = derived.prepared.manifest.pluginOptions && derived.options
        ? mergeOptionsDeep(derived.prepared.manifest.pluginOptions, derived.options) as Record<string, unknown>
        : (derived.prepared.manifest.pluginOptions ?? derived.options)
      return finalOptions ? { package: entry, options: finalOptions } : entry
    }
    for (const derived of resolution.components.filter((c) => c.explicit)) {
      const entry = entryFor(derived)
      if (entry) plugins.push(entry)
      names.push(derived.prepared.manifest.name)
      const spec = derived.prepared.manifest.enginePlugin ? nameOf(derived.prepared.manifest.enginePlugin.spec) : null
      if (spec) specNames.push(spec)
    }
    const derived = resolution.components.filter((c) => !c.explicit)
    if (derived.length > 0) {
      // 一次 ssh 批量探对端：目录条目写不写以探到的为准。
      const list = [...new Set(derived.map((c) => c.prepared.manifest.name))]
      const probe = await ssh(
        instance,
        `for n in ${list.map((n) => `'${n.replaceAll(`'`, `'\\''`)}'`).join(' ')}; do if [ -f "$HOME/.ocrc/components/$n/package/package.json" ]; then echo "$n"; fi; done`,
        30_000,
      )
      const present = new Set(probe.stdout.trim().split('\n').filter(Boolean))
      for (const item of derived) {
        const name = item.prepared.manifest.name
        if (present.has(name)) {
          const entry = entryFor(item)
          if (entry) plugins.push(entry)
          names.push(name)
          const spec = item.prepared.manifest.enginePlugin ? nameOf(item.prepared.manifest.enginePlugin.spec) : null
          if (spec) specNames.push(spec)
        } else if (item.sourceKind === 'npm') {
          notes.push(`组件 \`${name}\` 未装到远程机器：保留 npm 串 \`${item.raw}\`，由远程机器引擎自装；离线携带请跑 \`apply --with-components\``)
        } else {
          notes.push(`组件 \`${name}\` 未装到远程机器（远程机器没有 ~/.ocrc/components/${name}/package）：本次不写条目；离线携带请跑 \`apply --with-components\``)
        }
      }
    }
    return { plugins, names, specNames, notes }
  }

  // ── egress relay (R9) ───────────────────────────────────────────────────────

  /** One relay per control-side port, owned here when this process is the
   *  long-lived one (the panel host). A detached `ocrc remote proxy-serve` from
   *  an earlier CLI `up` shows up as `external` — both are fine, we just must not
   *  bind the same port twice. */
  const proxies = new Map<number, InstanceProxy>()

  /** Where this peer's egress goes. Cached briefly: a laptop moving between
   *  networks changes the answer, but not between two calls in the same tick. */
  async function egressFor(instance: RemoteInstance): Promise<{ relay: boolean; reason: string; probe?: EgressProbe }> {
    const r = rt(instance.id)
    if (r.egress && Date.now() - r.egress.at < EGRESS_TTL_MS) return r.egress
    const mode = instance.egress
    let probe: EgressProbe | undefined
    // Anything that is not an explicit `relay`/`direct` is decided by the probe,
    // so an unrecognized mode behaves like `auto` rather than silently relaying.
    if (mode !== 'relay' && mode !== 'direct') {
      // 30s: the probe budgets 8s itself, the rest is ssh setup on a slow host.
      const out = await ssh(instance, buildEgressProbeCommand({ appVersion: instance.appVersion }), 30_000)
      probe = parseEgressProbe(out.stdout)
    }
    const decision = resolveEgressPolicy({ mode, relayAllowed: proxyConfig(instance).enabled, probe })
    r.egress = { ...decision, probe, at: Date.now() }
    pushLog(instance.id, `联网方式：${decision.relay ? '经本机转发' : '直连'}（${decision.reason}）`)
    return r.egress
  }

  /** D1: the decision as the panel/CLI should show it. From the cache only — a
   *  status read must not cost an ssh round trip. `cached: false` means "nobody
   *  has decided yet in this process", which is a different statement from
   *  "the peer is offline", so it is said out loud instead of guessed. */
  function egressView(instance: RemoteInstance): InstanceStatus['egress'] {
    const mode = instance.egress ?? EGRESS_DEFAULT
    const cached = rt(instance.id).egress
    if (instance.enabled === false) return { mode, relay: false, reason: '实例已停用——不探测', cached: false }
    if (!cached) return { mode, relay: false, reason: '尚未探测（跑一次检查或启动就会决定）', cached: false }
    return { mode, relay: cached.relay, reason: cached.reason, probe: cached.probe, cached: true }
  }

  /** auth 漂移探测 v2（2026-10-24 深夜取证后）：**引擎真实凭据为准**——opencode
   *  v2 的 key 存在引擎 DB（credential 表），auth.json 只在全新 DB 首次迁移时被
   *  读一次。探测走**同一个绑定运行程序**（mode=creds：绑定 + 凭据读回，零写
   *  零定义面请求）——绝不退回全局首进程。结论双写：rt 缓存（本进程 5 分钟
   *  TTL）+ store.observed（service 重启后徽章仍在）。失败不抛错：引擎没跑/
   *  ssh 不通 = unknown，plan 不因它失败。 */
  async function authSyncFor(instance: RemoteInstance, probeOpts: { bust?: boolean } = {}): Promise<{ sync: AuthSyncState; reason?: string; at: number }> {
    const r = rt(instance.id)
    if (!probeOpts.bust && r.authSync && Date.now() - r.authSync.at < EGRESS_TTL_MS) return r.authSync
    const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
    let localLines: Array<{ id: string; fp: string }> | undefined
    if (local.authPresent) {
      const raw = readFileSync(local.authPath, 'utf8')
      try {
        localLines = enginePushEntries(raw).providers.map((p) => ({ id: p.id, fp: createHash('sha256').update(p.key).digest('hex').slice(0, 12) }))
      } catch { /* 控制端 auth.json 解析失败 → unknown */ }
    }
    let verdict: { sync: AuthSyncState; reason?: string } | undefined
    if (!localLines) {
      verdict = { sync: 'unknown', reason: `本机没有可用的 auth.json（${local.authPath}）——先在本机登录 provider` }
    } else {
      try {
        // F1（win32 结构性）：程序体走 ssh stdin——单条 ssh argv 在 Windows
        // CreateProcess 有 32,767 字符上限，旧的单 argv 形态直接 ENAMETOOLONG。
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: 'creds',
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: false,
        })
        const out = await sshRunWithStdin(instance, run.command, run.payload, { timeoutMs: 45_000 })
        const view = parseAuthSyncRun(out.stdout)
        verdict = decideAuthSyncV2({
          local: localLines,
          probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail },
        })
      } catch (err) {
        verdict = { sync: 'unknown', reason: `探测失败（连接远程机器：${(err as Error).message}）` }
      }
    }
    const value = { ...verdict, at: Date.now() }
    r.authSync = value
    // 终审R7#3：plan 里 noteLiveApp 刚写进 store.observed 的 app/at 不能被 plan
    // 开始时的 instance 快照覆盖回去——读最新记录再合并 auth。
    const live = opts.store.get(instance.id) ?? instance
    opts.store.update(instance.id, {
      observed: { ...live.observed, auth: { sync: value.sync, at: value.at } },
    })
    if (value.sync === 'drift') pushLog(instance.id, `凭据不一致：${value.reason ?? '引擎凭据与控制端不同'}（sync-auth 可对齐）`)
    return value
  }

  /** 结论的只读视图：rt 缓存 → store.observed（重启存活）→ 没有就不带字段
   *  （与 egress 的 cached:false 同一诚实语义：没查过就说没查过，但徽章只在
   *  有结论且为 drift 时出现，所以 unknown/未查都不出字段以外的噪音）。 */
  function authView(instance: RemoteInstance): InstanceStatus['auth'] {
    return rt(instance.id).authSync ?? instance.observed?.auth
  }

  async function ensureProxy(instance: RemoteInstance): Promise<'in-process' | 'external' | 'off'> {
    const cfg = proxyConfig(instance)
    if (!cfg.enabled) return 'off'
    // A peer that can reach the internet itself must not be routed through us:
    // the detour costs latency and makes the control machine a single point of
    // failure for a peer that was never offline to begin with.
    if (!(await egressFor(instance)).relay) return 'off'
    if (proxies.has(cfg.localPort)) return 'in-process'
    if (await isListening(cfg.localPort)) {
      pushLog(instance.id, `出网转发已在 :${cfg.localPort} 上监听（外部进程，复用）`)
      return 'external'
    }
    try {
      const proxy = await createInstanceProxy({
        port: cfg.localPort,
        allow: cfg.allow,
        onLog: (line) => pushLog(instance.id, `relay: ${line}`),
      })
      proxies.set(cfg.localPort, proxy)
      pushLog(instance.id, `出网转发起在 127.0.0.1:${cfg.localPort}（远程机器经 ssh -R 127.0.0.1:${cfg.remotePort} 进来到这）`)
      return 'in-process'
    } catch (err) {
      pushLog(instance.id, `出网转发起不来：${(err as Error).message}`)
      return 'off'
    }
  }

  // ── forward supervision (R10) ───────────────────────────────────────────────

  function stopForward(id: string): void {
    const r = rt(id)
    if (r.forwardTimer) {
      clearTimeout(r.forwardTimer)
      r.forwardTimer = undefined
    }
    const child = r.forward
    r.forward = undefined
    r.forwardPid = undefined
    if (child && child.exitCode === null) {
      try { child.kill() } catch { /* already gone */ }
    }
    // D7: our leg is gone, so the marker must go with it — a marker that
    // outlives its process would look like a holder to the next start.
    clearForwardMarker(id, 'ui', opts.home)
    clearForwardMarker(id, 'relay', opts.home)
  }

  /** Only tears down a `-L` this process spawned — if the desktop shell is the
   *  one forwarding, there is nothing here to kill and the shell's own leg stays. */
  function stopPairForward(id: string): void {
    const child = rt(id).pairForward
    rt(id).pairForward = undefined
    if (child && child.exitCode === null) {
      try { child.kill() } catch { /* already gone */ }
    }
    clearForwardMarker(id, 'pair', opts.home)
  }

  /** External mode has no child process to watch: nobody can tell us the
   *  desktop shell's tunnel or the far-side server went away. So we look
   *  ourselves, on a slow timer — re-start a stopped remote instance and
   *  re-establish the egress leg when it is gone. */
  function startExternalMonitor(id: string): void {
    if (!externalTunnel) return
    const r = rt(id)
    if (r.monitorTimer) return
    const tick = async () => {
      const here = rt(id)
      if (here.stopping) return
      try { opts.store.reload() } catch { /* best effort */ }
      const fresh = opts.store.get(id)
      if (!fresh || fresh.enabled === false) return
      const health = await remoteHealth(fresh)
      if (health !== '200') {
        if (fresh.reconnect === false) {
          setState(id, 'offline', '远程实例没有响应——已关闭「自动重连」，不会自动重启')
          return
        }
        const pick = await resolveEngine(fresh)
        if (!pick.ok) {
          setState(id, 'error', engineErrorLine(pick.error))
          return
        }
        const relay = await ensureProxy(fresh)
        if (relay !== 'off') pushLog(id, `出网转发：${relay}`)
        await ensureExternalRelayAsync(fresh)
        const started = await startInstance(fresh, pick.candidate.path)
        setState(id, started.ok ? 'online' : 'error', started.ok ? `实例已重新拉起（${instanceUrl(fresh.localPort)}）` : started.detail)
        if (started.ok) pushLog(id, started.detail)
        return
      }
      await ensureExternalRelayAsync(fresh)
      // Same rule as probe(): the desktop shell owns its own local port, so
      // "online" here means the far side + the egress leg are healthy.
      if (here.state !== 'online') setState(id, 'online', '远程实例 HTTP 健康（转发由桌面应用持有）')
    }
    const timer = setInterval(() => { void tick().catch(() => { /* next tick */ }) }, EXTERNAL_MONITOR_MS)
    timer.unref?.()
    r.monitorTimer = timer
  }

  function stopExternalMonitor(id: string): void {
    const r = runtimes.get(id)
    if (r?.monitorTimer) {
      clearInterval(r.monitorTimer)
      r.monitorTimer = undefined
    }
  }

  /** Is the remote egress port already served by a tunnel this process did not
   *  spawn? The CLI's detached `up` and the extension service are separate
   *  processes; only one of them can hold a given remote listen port, and the
   *  other must adopt rather than fight (ssh fails the whole forward otherwise). */
  async function remoteRelayPresent(instance: RemoteInstance): Promise<boolean> {
    const cfg = proxyConfig(instance)
    if (!cfg.enabled) return false
    const probe = await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, cfg.remotePort), 20_000)
    return probe.stdout.trim().endsWith('open')
  }

  function ensureForward(instance: RemoteInstance): void {
    void ensureForwardAsync(instance)
  }

  async function ensureForwardAsync(instance: RemoteInstance): Promise<void> {
    if (externalTunnel) return
    const r = rt(instance.id)
    if (r.forward && r.forward.exitCode === null) return
    if (r.relayPending) return
    // D7: someone else already holds the UI leg (the CLI's detached tunnel, or a
    // previous service) — adopting beats fighting over the local port.
    const uiHolder = holderOf(instance, 'ui')
    if (uiHolder) {
      pushLog(instance.id, `本地 :${uiHolder.localPort ?? instance.localPort} 由另一个持有者占着（pid ${uiHolder.pid}，${uiHolder.owner}）——本进程不再起 -L，按 external 方式对待`)
      setState(instance.id, 'online', `转发由另一个持有者（pid ${uiHolder.pid}，${uiHolder.owner}）持有`)
      return
    }
    const cfg = proxyConfig(instance)
    r.relayPending = true
    let adopted = false
    try {
      adopted = await remoteRelayPresent(instance)
    } finally {
      r.relayPending = false
    }
    if (adopted) pushLog(instance.id, `远端 ${cfg.remotePort} 已在监听——主隧道不带 -R（复用既有出网转发）`)
    // R9 rides the same ssh process: `-L` gives us the UI, `-R` gives the
    // controlled host its egress. One tunnel, one reconnect loop.
    const reverse = cfg.enabled && !adopted ? { remotePort: cfg.remotePort, localPort: cfg.localPort } : undefined
    const args = buildForwardArgs({
      ...sshFields(instance),
      localPort: instance.localPort,
      remotePort: instance.instancePort,
      reverse,
    })
    pushLog(instance.id, `$ ssh -N -L 127.0.0.1:${instance.localPort}:127.0.0.1:${instance.instancePort}${reverse ? ` -R 127.0.0.1:${reverse.remotePort}:127.0.0.1:${reverse.localPort}` : ''} ${instance.user ? `${instance.user}@` : ''}${instance.host}`)
    const child = detachedForwards
      ? spawn('ssh', args, { stdio: ['ignore', 'ignore', openSync(forwardLogPath, 'a')], detached: true, env: askpassEnv(instance) })
      : spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: askpassEnv(instance) })
    r.forward = child
    r.forwardPid = child.pid
    markForward(instance, 'ui', child, { localPort: instance.localPort, remotePort: reverse ? reverse.remotePort : undefined })
    if (detachedForwards) {
      // No pipes on purpose: pipes would hold this process's event loop open, so
      // `ocrc remote up` would never return. ssh's own story goes to the log file.
      child.unref()
      pushLog(instance.id, `隧道以 detached 方式起（stderr → ${forwardLogPath}），本进程退出后继续活着`)
      return
    }
    child.stdout?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.stderr?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.on('error', (err) => {
      pushLog(instance.id, `ssh: ${err.message}`)
      setState(instance.id, 'error', `转发进程起不来：${err.message}`)
    })
    child.on('exit', (code) => {
      const current = rt(instance.id)
      if (current.forward === child) {
        current.forward = undefined
        current.forwardPid = undefined
      }
      if (current.stopping) return
      if (code === 0) {
        setState(instance.id, 'offline', '转发已退出')
        return
      }
      // Unexpected exit: reconnect while the record says so (R10 开关 ①).
      // Reload first — the switch may have been flipped by another process
      // (CLI/panel) while this supervisor was running.
      try { opts.store.reload() } catch { /* best effort */ }
      const fresh = opts.store.get(instance.id)
      if (!fresh?.enabled || fresh.reconnect === false) {
        // 终审R7#13：停用与「自动重连」关闭是两件事，不能一律说开关已关。
        const why = fresh?.enabled === false ? '实例已停用' : '「自动重连」已关闭'
        setState(instance.id, 'offline', `本机转发退出（${why}）：exit ${code}`)
        return
      }
      current.forwardAttempts += 1
      const delay = nextRetryDelay(current.forwardAttempts)
      setState(instance.id, 'offline', `转发断开，${Math.round(delay / 1000)}s 后重连（第 ${current.forwardAttempts} 次）`)
      current.forwardTimer = setTimeout(() => {
        current.forwardTimer = undefined
        const again = opts.store.get(instance.id)
        if (!again || again.enabled === false || again.reconnect === false || current.stopping) return
        void resumeForward(again)
      }, delay)
      current.forwardTimer.unref?.()
    })
  }

  /** Re-establish a dropped tunnel: the far-side instance is usually still up,
   *  so this is "forward again and re-verify", not "restart everything". */
  async function resumeForward(instance: RemoteInstance): Promise<void> {
    await ensureForwardAsync(instance)
    await new Promise((r) => setTimeout(r, 800))
    const probe = await probeThroughForward(instance)
    if (probe.ok) {
      setState(instance.id, 'online', `转发已恢复（${probe.version}）`)
      rt(instance.id).forwardAttempts = 0
    } else {
      pushLog(instance.id, `重连后探活失败：${probe.error}`)
    }
  }

  /** `/api/version` through the tunnel: proves forward + instance + capability
   *  in one call (the same judgement openchamber's own host probe makes). */
  async function probeThroughForward(instance: RemoteInstance) {
    try {
      const res = await fetch(`${instanceUrl(instance.localPort)}/api/version`, { signal: AbortSignal.timeout(5_000) })
      if (!res.ok) return { ok: false as const, error: `HTTP ${res.status}` }
      const payload = (await res.json()) as Record<string, unknown>
      return judgeInstanceVersion(payload)
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  }

  /** A free loopback port for a one-shot verification forward. */
  async function freeLocalPort(): Promise<number> {
    return await new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        srv.close(() => (port > 0 ? resolve(port) : reject(new Error('no free loopback port'))))
      })
    })
  }

  /** Run `fn` through a short-lived `-L` forward. External-tunnel mode needs the
   *  instance's HTTP surface for verification, but must not bind the user's
   *  configured localPort — the desktop shell owns that one. */
  async function withTempForward<T>(instance: RemoteInstance, fn: (temp: RemoteInstance) => Promise<T>): Promise<T> {
    const port = await freeLocalPort()
    const temp: RemoteInstance = { ...instance, localPort: port }
    const args = buildForwardArgs({
      ...sshFields(instance),
      localPort: port,
      remotePort: instance.instancePort,
    })
    const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], env: askpassEnv(instance) })
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`临时转发起不来：${cleanSshNoise(stderr).trim() || `exit ${child.exitCode}`}`)
      }
      if (await isListening(port)) break
      await new Promise((r) => setTimeout(r, 150))
    }
    if (!(await isListening(port))) {
      try { child.kill() } catch { /* already gone */ }
      throw new Error('临时转发未在 8s 内监听')
    }
    try {
      return await fn(temp)
    } finally {
      try { child.kill() } catch { /* already gone */ }
    }
  }

  /** Hold a `-L` on the instance's configured localPort so the pairing link's
   *  URL (`http://127.0.0.1:<localPort>`) resolves. Reused when the desktop
   *  shell already forwards there; otherwise we own a detached ssh for it, kept
   *  in `pairForward` so the relay bookkeeping in `forward` stays untouched. */
  async function ensurePairingForwardAsync(instance: RemoteInstance): Promise<boolean> {
    if ((await probeThroughForward(instance)).ok) return true
    const r = rt(instance.id)
    // D7: if a marker says someone holds the pairing leg, wait for their forward
    // to answer rather than binding the same port ourselves.
    const pairHolder = holderOf(instance, 'pair')
    if (pairHolder) pushLog(instance.id, `配对用的 -L 由另一个持有者占着（pid ${pairHolder.pid}，${pairHolder.owner}）——等它通，不抢端口`)
    if (!pairHolder && !(r.pairForward && r.pairForward.exitCode === null)) {
      const args = buildForwardArgs({
        ...sshFields(instance),
        localPort: instance.localPort,
        remotePort: instance.instancePort,
      })
      pushLog(instance.id, `$ ssh -N -L 127.0.0.1:${instance.localPort}:127.0.0.1:${instance.instancePort} ${instance.user ? `${instance.user}@` : ''}${instance.host}`)
      const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', openSync(forwardLogPath, 'a')], detached: true, env: askpassEnv(instance) })
      child.unref()
      r.pairForward = child
      markForward(instance, 'pair', child, { localPort: instance.localPort })
    }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if ((await probeThroughForward(instance)).ok) return true
      if (r.pairForward && r.pairForward.exitCode !== null) return false
      await new Promise((res) => setTimeout(res, 250))
    }
    return (await probeThroughForward(instance)).ok
  }

  /** Control-side reachability probe for `<address>:<port>` — a raw TCP connect
   *  with a short timeout. `open` means some host answered on that port; `error`
   *  is the honest third state (timeout/refused are distinct from "we know it
   *  is closed" which we never claim from the outside). */
  async function lanReachable(address: string, port: number, timeoutMs = 4_000): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ host: address, port, timeout: timeoutMs })
      const done = (ok: boolean) => {
        socket.destroy()
        resolve(ok)
      }
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
  }

  /** The LAN-direct contract, in order: measure → probe the firewall → open our
   *  instance port → re-measure. The sudo password travels stdin-only (ssh -S),
   *  never argv/env/disk/memory. Three outcomes the caller must keep straight:
   *  reachable, needs-sudo (caller shows the password box and retries), and
   *  genuinely unreachable (we do not mint a link that cannot work). */
  async function ensureLanPort(
    instance: RemoteInstance,
    address: string,
    sudoPassword?: string,
  ): Promise<{ state: 'open' | 'needs-sudo' | 'closed'; opened?: boolean; firewall?: FirewallState; reason?: string }> {
    const port = instance.instancePort
    if (await lanReachable(address, port)) return { state: 'open' }
    const fp = await ssh(instance, buildFirewallProbeCommand(port), 30_000)
    const firewall = parseFirewallProbe(fp.stdout)
    if (firewall.backend === 'none') {
      return { state: 'closed', firewall, reason: `${address}:${port} 连不上，远程机器没有识别到 firewalld/ufw——需要手工放行 ${port}/tcp` }
    }
    if (firewall.backend === 'unknown') {
      return { state: 'closed', firewall, reason: `${address}:${port} 连不上，防火墙后端判定不了——需要手工放行 ${port}/tcp` }
    }
    if (firewall.portOpen === 'open') {
      // 放行但连不上 = 实例多半没在 0.0.0.0 上听——这不是防火墙能修的。
      return { state: 'closed', firewall, reason: `${address}:${port} 连不上，但远程机器已放行 ${port}/tcp——检查实例是否以「访问范围=局域网」重启过` }
    }
    // portOpen closed/unknown 都往下走：开端口这条命令本身幂等（已放行再 add 也成功），
    // 而 EL7 的 demo 用户连「查状态」都被 polkit 拒（unknown）——真密码却开得动。
    if (firewall.sudo === 'needed' && !sudoPassword) {
      return { state: 'needs-sudo', firewall, reason: `${firewall.backend === 'firewalld' ? 'firewalld' : 'ufw'} 拦着 ${port}/tcp，且当前用户没有免密 sudo` }
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, true, !!sudoPassword)
    const r = sudoPassword
      ? await sshRunWithStdin(instance, cmd, `${sudoPassword}\n`, { timeoutMs: 60_000 })
      : await ssh(instance, cmd, 60_000)
    if (!r.stdout.includes('FW_DONE')) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, ' ').slice(-200)
      return { state: 'closed', firewall, reason: `放行 ${port}/tcp 的命令没成功：${why}` }
    }
    if (await lanReachable(address, port)) return { state: 'open', opened: true, firewall }
    return { state: 'closed', firewall, reason: `已放行 ${port}/tcp 并重载，但 ${address}:${port} 仍连不上——确认实例监听 0.0.0.0 与路由可达性` }
  }

  /** 0.11.2 配对区的数据源：一次 ssh 拿地址全量，逐地址控制端实测，附一份
   *  防火墙真相。面板据此画「每地址一行：可达徽章 + 生成按钮」。 */
  async function lanInfo(id: string): Promise<{ ok: boolean; detail?: string; port?: number; bind?: BindMode; addresses?: string[]; reachable?: Record<string, boolean>; firewall?: FirewallState }> {
    const instance = opts.store.get(id)
    if (!instance) return { ok: false, detail: `没有这个实例：${id}` }
    const env = await probeEnv(instance)
    if (!env) return { ok: false, detail: '连不上远程机器，拿不到地址列表' }
    const addresses = env.ips ?? []
    if (!addresses.length) return { ok: true, port: instance.instancePort, bind: instance.bind ?? 'loopback', addresses, reachable: {}, detail: '远程机器没报告任何地址（hostname -I 为空）' }
    const reachable: Record<string, boolean> = {}
    for (const a of addresses) reachable[a] = await lanReachable(a, instance.instancePort)
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(instance.instancePort), 30_000)).stdout)
    return { ok: true, port: instance.instancePort, bind: instance.bind ?? 'loopback', addresses, reachable, firewall }
  }

  /** bind 拨回 loopback 的收尾（0.11.3）：把此前为实例端口开的防火墙规则收回。
   *  只关我们的实例端口这一条。关闭后的判定看**防火墙侧**（规则不在了），不看
   *  控制端连不连得上——那可能只是实例没跑。sudo 密码纪律与放行同款：stdin 喂入，
   *  即用即弃。 */
  async function closeLanPort(
    instance: RemoteInstance,
    sudoPassword?: string,
  ): Promise<{ state: 'closed' | 'needs-sudo' | 'failed'; changed?: boolean; firewall?: FirewallState; reason?: string }> {
    const port = instance.instancePort
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 30_000)).stdout)
    if (firewall.backend === 'none') {
      return { state: 'closed', firewall, reason: `远程机器没有识别到 firewalld/ufw——没有我们开的 ${port}/tcp 规则可收` }
    }
    if (firewall.backend === 'unknown') {
      return { state: 'closed', firewall, reason: `防火墙后端判定不了——${port}/tcp 的规则请手工确认` }
    }
    if (firewall.portOpen === 'closed') {
      return { state: 'closed', firewall, reason: `${port}/tcp 本来就没放行——无事可做` }
    }
    if (firewall.sudo === 'needed' && !sudoPassword) {
      return { state: 'needs-sudo', firewall, reason: `收回 ${port}/tcp 规则需要 sudo（${firewall.backend}），且当前用户没有免密 sudo` }
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, false, !!sudoPassword)
    const r = sudoPassword
      ? await sshRunWithStdin(instance, cmd, `${sudoPassword}\n`, { timeoutMs: 60_000 })
      : await ssh(instance, cmd, 60_000)
    if (!r.stdout.includes('FW_DONE')) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, ' ').slice(-200)
      return { state: 'failed', firewall, reason: `收回 ${port}/tcp 的命令没成功：${why}` }
    }
    const after = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 30_000)).stdout)
    if (after.portOpen !== 'closed') {
      return { state: 'failed', firewall: after, reason: `命令报成功，但复测 ${port}/tcp 仍是 ${after.portOpen}——请手工确认` }
    }
    return { state: 'closed', changed: true, firewall: after }
  }

  /** Ask the peer's own CLI for a single-use pairing link and hand it back for
   *  the app to redeem. openchamber owns identity here: the link's secret is
   *  exchanged for a per-device, revocable client token, so nothing of ours
   *  stores a credential.
   *  `address`（0.11.2）：用户**点名**的 LAN 地址——链接的直连候选就是它，绝不
   *  自动挑选。点名之前先把 `该地址:实例端口` 修到真可达；修不动就不造假链接。 */
  async function pairLink(
    id: string,
    linkOpts: { address?: string; sudoPassword?: string } = {},
  ): Promise<{ ok: boolean; detail: string; link?: string; expiresAt?: string; url?: string; needsSudo?: boolean; backend?: FirewallBackend }> {
    const instance = opts.store.get(id)
    if (!instance) return { ok: false, detail: `没有这个实例：${id}` }
    const address = linkOpts.address?.trim()
    let serverUrl: string | undefined
    if (address) {
      if (instance.bind !== 'lan') {
        return { ok: false, detail: '实例不是「访问范围=局域网」——先把 bind 设为 lan 并重启实例，LAN 地址候选才有意义' }
      }
      if (!isLanAddress(address)) {
        return { ok: false, detail: `地址不合法：${address}` }
      }
      const lan = await ensureLanPort(instance, address, linkOpts.sudoPassword)
      if (lan.state === 'needs-sudo') {
        return { ok: false, detail: lan.reason ?? `需要 sudo 才能放行 ${instance.instancePort}/tcp`, needsSudo: true, backend: lan.firewall?.backend }
      }
      if (lan.state !== 'open') {
        return { ok: false, detail: lan.reason ?? `${address}:${instance.instancePort} 连不上——不生成到不了的链接` }
      }
      serverUrl = `http://${address}:${instance.instancePort}`
    }
    const forwarded = await ensurePairingForwardAsync(instance)
    if (!forwarded) {
      return { ok: false, detail: `本地转发 127.0.0.1:${instance.localPort} 起不来或远程机器不可达——先启动实例（配对链接要求它在跑）` }
    }
    // The pairing link replaces the desktop shell's instance entry, and that
    // entry used to carry the reverse leg. Without it the peer's panel and
    // engine fail every outbound call — our serve env points HTTP(S)_PROXY at
    // the peer's own loopback, so whoever holds this leg is the peer's egress.
    await ensureExternalRelayAsync(instance)
    // "Running" is not "monitored": without the monitor nothing re-ensures that
    // leg, so it dies with whatever transient process started it (this is how
    // the peer ended up with 69 ECONNREFUSED 127.0.0.1:2711 in its log). The
    // panel reaches an instance through this call first, so start monitoring here.
    startExternalMonitor(id)
    const url = instanceUrl(instance.localPort)
    // bind=lan：`--server`（链接里的 LAN 候选——上游没有独立的候选 flag，`--lan`
    // 只是「启动时绑 0.0.0.0」）用**调用方点名的地址**；没有点名就保持控制端转发，
    // 永不自动选（0.11.1 的"取第一段"已废弃，多网卡第一段不是契约）。
    const r = await ssh(instance, buildPairLinkCommand({
      appVersion: instance.appVersion,
      instancePort: instance.instancePort,
      serverUrl: serverUrl ?? url,
      label: instance.name?.trim() || instance.id,
      lan: instance.bind === 'lan',
    }), 45_000)
    const link = parsePairLink(r.stdout)
    if (!link) {
      return { ok: false, detail: `远程机器没给出配对链接：${(r.stdout + r.stderr).replace(/\s+/g, ' ').slice(-200)}` }
    }
    const info = describePairLink(link)
    pushLog(id, serverUrl
      ? `配对链接已生成（直连候选 ${serverUrl}）`
      : `配对链接已生成（一次性${info?.expiresAt ? `，${info.expiresAt} 过期` : ''}，${info?.candidates ?? 0} 条路由）`)
    return { ok: true, detail: serverUrl ? `配对链接已生成——直连候选 ${serverUrl}，在桌面版里打开它，或复制到「导入链接」` : '配对链接已生成——在桌面版里打开它，或复制到「导入链接」', link, ...(info?.expiresAt ? { expiresAt: info.expiresAt } : {}), url }
  }

  /** External-tunnel mode: the desktop shell owns the UI's `-L`; this manager
   *  owns the reverse leg that gives the peer engine its egress. Separate ssh
   *  process, so the two never fight over the local port. */
  function ensureExternalRelay(instance: RemoteInstance): void {
    void ensureExternalRelayAsync(instance)
  }
  async function ensureExternalRelayAsync(instance: RemoteInstance): Promise<void> {
    const cfg = proxyConfig(instance)
    if (!cfg.enabled) return
    // Same rule as the proxy env: no relay leg for a peer that gets out itself.
    if (!(await egressFor(instance)).relay) return
    const r = rt(instance.id)
    if (r.forward && r.forward.exitCode === null) return
    // D7: a second `-R` on the same peer port fails outright, and a live holder
    // marker tells us that is what would happen before we try.
    const relayHolder = holderOf(instance, 'relay')
    if (relayHolder) {
      pushLog(instance.id, `出网腿由另一个持有者占着（pid ${relayHolder.pid}，${relayHolder.owner}）——复用，不再起 -R`)
      return
    }
    // The check below costs a round trip; two callers in the same `up()` would
    // otherwise both pass it and spawn two very short-lived ssh processes.
    if (r.relayPending) return
    r.relayPending = true
    try {
      // A CLI `up` (or the desktop shell) may already carry the reverse leg; a
      // second `-R` on the same remote port would fail and drop us into a
      // reconnect loop, so adopt what is there instead.
      if (await remoteRelayPresent(instance)) {
        pushLog(instance.id, `远端 ${cfg.remotePort} 已在监听（出网转发由既有隧道提供，复用）`)
        return
      }
    } finally {
      r.relayPending = false
    }
    const args = buildRelayForwardArgs({
      ...sshFields(instance),
      localPort: cfg.localPort,
      remotePort: instance.instancePort,
      reverse: { remotePort: cfg.remotePort, localPort: cfg.localPort },
    })
    pushLog(instance.id, `$ ssh -N -R 127.0.0.1:${cfg.remotePort}:127.0.0.1:${cfg.localPort} ${instance.user ? `${instance.user}@` : ''}${instance.host}`)
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: askpassEnv(instance) })
    r.forward = child
    r.forwardPid = child.pid
    markForward(instance, 'relay', child, { localPort: cfg.localPort, remotePort: cfg.remotePort })
    child.stdout?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.stderr?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.on('error', (err) => {
      pushLog(instance.id, `ssh -R: ${err.message}`)
      setState(instance.id, 'error', `出网转发起不来：${err.message}`)
    })
    child.on('exit', (code) => {
      const current = rt(instance.id)
      if (current.forward === child) {
        current.forward = undefined
        current.forwardPid = undefined
      }
      if (current.stopping) return
      if (code === 0) {
        setState(instance.id, 'offline', '出网转发已退出')
        return
      }
      try { opts.store.reload() } catch { /* best effort */ }
      const fresh = opts.store.get(instance.id)
      if (!fresh?.enabled || fresh.reconnect === false) {
        const why = fresh?.enabled === false ? '实例已停用' : '「自动重连」已关闭'
        setState(instance.id, 'offline', `出网转发退出（${why}）：exit ${code}`)
        return
      }
      current.forwardAttempts += 1
      const delay = nextRetryDelay(current.forwardAttempts)
      setState(instance.id, 'offline', `出网转发断开，${Math.round(delay / 1000)}s 后重连（第 ${current.forwardAttempts} 次）`)
      current.forwardTimer = setTimeout(() => {
        current.forwardTimer = undefined
        const again = opts.store.get(instance.id)
        if (!again || again.enabled === false || again.reconnect === false || current.stopping) return
        ensureExternalRelay(again)
      }, delay)
      current.forwardTimer.unref?.()
    })
  }

  /** Which engine is really behind the panel (R12 assertion point ③). Needs the
   *  UI session: log in with the stored password, reuse the cookie for the one
   *  authenticated read. */
  async function probeEngineCompat(instance: RemoteInstance): Promise<ReturnType<typeof judgeEngineCompat>> {
    const base = instanceUrl(instance.localPort)
    try {
      const headers: Record<string, string> = {}
      if (instance.uiPassword) {
        const login = await fetch(`${base}/auth/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: instance.uiPassword, trustDevice: true }),
          signal: AbortSignal.timeout(8_000),
        })
        const cookie = login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie') ?? ''
        if (!login.ok || !cookie) return { ok: false as const, error: `登录实例失败：HTTP ${login.status}` }
        headers.cookie = cookie.split(';')[0]!
      }
      const res = await fetch(`${base}/api/opencode/compatibility`, { headers, signal: AbortSignal.timeout(10_000) })
      if (!res.ok) return { ok: false as const, error: `兼容性接口 HTTP ${res.status}` }
      return judgeEngineCompat((await res.json()) as EngineCompatPayload)
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  }

  // ── public surface ──────────────────────────────────────────────────────────

  const manager: RemoteInstanceManager = {
    async plan(id) {
      const instance = need(id)
      const target = `${instance.user ? `${instance.user}@` : ''}${instance.host}:${instance.port}`
      const actions: string[] = []
      const url = instanceUrl(instance.localPort)
      // 终审R7#4：停用实例不探测/不读远程（enabled=false 与可执行动作一致）。
      if (instance.enabled === false) {
        return { id, target, reachable: false, sshError: `实例已停用——先运行 ocrc remote set ${id} --enabled true 启用，再检查`, engineCandidates: [], actions, url }
      }
      setState(id, 'checking')
      const env = await probeEnv(instance)
      if (!env) {
        setState(id, 'error', '连不上远程机器')
        const how = instance.sshAuth === 'password' ? '密码登录' : '密钥登录，不弹提示'
        return { id, target, reachable: false, sshError: `登录 ${target} 失败（${how}）`, engineCandidates: [], actions, url }
      }
      rt(id).inspected = env

      const engineCmd = await ssh(instance, buildEngineProbeCommand(instance.enginePath ? [instance.enginePath] : DEFAULT_ENGINE_CANDIDATES), 45_000)
      const candidates = parseEngineProbe(engineCmd.stdout)
      const pick = await resolveEngine(instance)
      if (pick.ok) rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version }

      const runtimeProbe = await ssh(instance, buildRuntimeProbeCommand(), 25_000)
      const runtimeRaw = runtimeProbe.stdout.trim().split('\n').pop() ?? ''
      const runtime = runtimeRaw && runtimeRaw !== 'MISSING' ? runtimeRaw : undefined
      rt(id).runtimeVersion = runtime

      const appProbe = await ssh(instance, buildAppProbeCommand(instance.appVersion), 45_000)
      const appRaw = appProbe.stdout.trim().split('\n').pop() ?? ''
      const app = appRaw && appRaw !== 'MISSING' ? appRaw : undefined
      rt(id).appVersion = app

      // P6：终端可用性（node-pty 的 GLIBCXX 依赖）——预演里就说清楚，别等用户点终端。
      // 但只对**在位的应用树**探：对没装的版本探测只会得到一句误导性的
      // 「Cannot find module …/<版本>/…/pty.node」（2.11.2 现场：对端只有 2.5.3，
      // 目标 2.11.2 还没推，旧路径照样报终端不可用），装机这件事 provisionActions
      // 已经说了，这句噪音删掉。
      if (app) {
        const termProbe = await ssh(instance, buildTerminalProbeCommand(instance.appVersion), 25_000)
        const terminal = parseTerminalProbe(termProbe.stdout)
        rt(id).terminal = terminal.ok ? { ok: true } : { ok: false, reason: terminal.reason }
      }

      // The "将要做的" list is a pure function of what the peer already has, so
      // 推包 and 复用档 can never describe the same peer differently.
      // 引擎 pin 与来源（2026-12-24）：推导（桌面/PATH/兜底）> record——
      // record 是上次部署的事实，不是意愿 pin，apply 会以推导部署并回写
      // （2026-12-24 缺陷 1 修复）。plan 没有 CLI 旗标，就一级推导；来源写进
      // 行内，让默认值在跟随谁可见，record 偏差也要预告出来。
      const derivedPin = resolveEnginePinWithSource()
      const recordPin = instance.engineVersion?.trim() || undefined
      const enginePinNote = recordPin && recordPin !== derivedPin.version
        ? { pin: derivedPin.version, note: `${enginePinSourceNote(derivedPin.source)}；上次部署记录 ${recordPin} 将被取代并回写` }
        : { pin: derivedPin.version, note: enginePinSourceNote(derivedPin.source) }
      actions.push(...provisionActions({
        provision: instance.provision,
        runtime,
        app,
        targetAppVersion: instance.appVersion,
        engineOk: pick.ok,
        engineError: pick.ok ? undefined : pick.error,
        enginePin: enginePinNote.pin,
        engineSourceNote: enginePinNote.note,
      }))
      if (!pick.ok) {
        // 推导的版本 ≠ 已验证基线时提前说清 legacy 档的兼容性代价（规划阶段就听见，别等 apply）。
        // record 不再豁免：部署用的是推导值，record 旧值管不了这次装什么。
        const hint = engineGlibcHintLine(enginePinNote.pin, appPackTierForGlibc(env.glibc))
        if (hint) actions.push(hint)
      }
      const term = rt(id).terminal
      if (term && term.ok === false) {
        actions.push(`注意：终端暂不可用（${term.reason ?? '原因未知'}）——实例其余功能不受影响`)
      }
      if (pick.ok) {
        actions.push(`启动实例：OpenChamber 监听 ${instance.bind === 'lan' ? '0.0.0.0' : '127.0.0.1'}:${instance.instancePort}（OpenCode ${pick.candidate.path} → ${pick.candidate.version}）`)
      } else if (instance.provision !== 'reuse') {
        // 终审R7#5：复用档不写远程机器，不能再承诺「启动前先装 OpenCode」——
        // 缺失已由 provisionActions 的 FAIL 行说清；这里只给推送安装档补安装步骤。
        actions.push(`启动实例前先装 OpenCode：opencode ${enginePinNote.pin}（${enginePinNote.note}）→ ~/.ocrc/remote/engine/opencode（远程机器现有 v1 一律不动）`)
      }
      actions.push(`建转发：本机 127.0.0.1:${instance.localPort} → 远程机器 127.0.0.1:${instance.instancePort}（打开 ${url}）`)
      // bind=lan 是显式 opt-in 的暴露面：plan 必须把代价连着地址一次说清。
      if (instance.bind === 'lan') {
        const ips = env.ips?.length ? env.ips : []
        const lanHint = ips.length
          ? ips.map((ip) => `http://${ip}:${instance.instancePort}`).join(' / ')
          : `http://<远程机器IP>:${instance.instancePort}`
        actions.push(`注意：实例绑定 0.0.0.0，对局域网暴露在 ${lanHint}——界面密码是唯一门（无 TLS）；点哪个地址生成链接，防火墙就放行哪个（端口 ${instance.instancePort}/tcp）`)
      }
      // A3: `auto` must show what it picked, and the probe costs an ssh round
      // trip we can afford here (this is the "look before you leap" step).
      const egress = await egressFor(instance)
      actions.push(`联网方式：${egress.relay ? '经本机转发' : '直连'}（${egress.reason}）`)
      // A busy instance port is the failure the user can still fix here.
      const portOut = await ssh(instance, buildPeerPortProbeCommand(instance.appVersion, instance.instancePort), 20_000)
      const peerPort = parsePortProbe(portOut.stdout)
      if (peerPort === 'open') actions.push(`注意：实例端口 ${instance.instancePort} 在远程机器已被占用——换个实例端口，或确认那是上一次的实例（启动会复用）`)
      if (peerPort === 'unknown') actions.push(`实例端口 ${instance.instancePort}：远程机器既没有我们的运行时也没有 ss/netstat，占用情况无法判定（启动时才会知道）`)
      // 在跑实例的实况版本：本地转发活着就读一次（只读 HTTP）。pin 与实况不一致
      // 是面板必须两个都说的真相，不是这里该抹平的。
      const live = await probeThroughForward(instance).catch(() => ({ ok: false as const, error: '转发未起' }))
      noteLiveApp(id, live.ok ? live.version : undefined)
      // 凭据漂移与渠道最新都是「检查」该带回的真相：一次 ssh 指纹，结论进缓存
      // 与 store（status/面板徽章随后免 ssh 可读）。终审R4#5：plan 的凭据行在
      // UI 标注「本次检查现测」——这里必须 bust 绕过 5 分钟 TTL，否则 5 分钟内
      // 拿到的是旧缓存，与文案相反。
      const auth = await authSyncFor(instance, { bust: true })
      // 检查完徽章不许再回「未检查」：查过了就说查过的结论（在线态保持，隧道
      // 活着是更强的真相）。
      if (rt(id).state !== 'online') setState(id, 'offline', '已检查（未启动）')
      const latest = await latestPublishedPack()
      return {
        id, target, reachable: true, inspected: env, runtime, app,
        liveApp: live.ok ? live.version : undefined,
        auth,
        latestPack: latest.ok ? { version: latest.pack.version } : { error: latest.error },
        engine: pick.ok ? { path: pick.candidate.path, version: pick.candidate.version } : undefined,
        engineError: pick.ok ? undefined : pick.error,
        engineCandidates: candidates,
        actions,
        url,
        instancePort: instance.instancePort,
        egress: { mode: instance.egress ?? EGRESS_DEFAULT, relay: egress.relay, reason: egress.reason, probe: egress.probe },
        provision: instance.provision ?? 'push',
        bind: instance.bind ?? 'loopback',
        tier: appPackTierForGlibc(env.glibc),
        peerPort,
      }
    },

    /**
     * D5 + 裁决 2026-10-24：升级目标 = 渠道最新已发布的 pack（`ocrc-pack.yml`
     * 七资产齐全的 release），不再跟随构建期常量——常量会烂在旧扩展里，渠道
     * 不会。`to` 可显式钉死。三道诚实闸：查不到渠道说不查到、目标没包说没包、
     * 同版本说同版本；任何一道不过都不写远程机器。
     */
    async upgrade(id, upgradeOpts = {}) {
      const instance = need(id)
      const from = instance.appVersion
      if (instance.enabled === false) return { ok: false, changed: false, from, to: upgradeOpts.to?.trim() ?? '', detail: `实例已停用——先运行 ocrc remote set ${id} --enabled true 启用，再升级` }
      const explicit = upgradeOpts.to?.trim()
      const latest = explicit ? undefined : await latestPublishedPack()
      const decision = decideUpgrade({
        from,
        to: explicit,
        latest: latest ? (latest.ok ? { version: latest.pack.version } : { error: latest.error }) : undefined,
      })
      if (decision.action === 'refuse') {
        return { ok: false, changed: false, from, to: decision.to, detail: decision.detail }
      }
      // 裁决 2026-10-24 之二：引擎同样跟随渠道（不可能每次升级手改 pin）。目标 =
      // max(已装/生效 pin, npm 渠道最新)，**只升不降**；装上后由实例自己的
      // compatibility 接口（up 的 R12 门禁）把关这版引擎配这版 app 行不行。
      // app no-op 不短路引擎跟随：app 已最新但引擎落后时，只补引擎并重启装载。
      const engineLatest = await latestEngineVersion()
      const run = planUpgradeRun({
        decision,
        engineCurrent: instance.engineVersion,
        enginePin: resolveEnginePin(),
        engineLatest: engineLatest.ok ? engineLatest.version : undefined,
      })
      if (run.kind === 'refuse' || run.kind === 'noop') {
        return { ok: run.kind === 'noop', changed: false, from, to: run.to, detail: run.detail }
      }
      const to = run.to
      if (run.kind !== 'engine-only' && !(await packReleaseAvailable(to))) {
        return { ok: false, changed: false, from, to, detail: `${to} 的包还没发布（ocrc-openchamber-pack-${to} 缺失或不完整）——不写任何东西` }
      }
      // 「升级前在线」不能只看本进程内存表：CLI 是一次性进程，rt 恒 unknown；
      // 面板 service 是长进程，但实例也可能是别人起的。ssh 实测远端 health 才算数。
      const wasOnline = rt(id).state === 'online' || (await remoteHealth(instance).catch(() => '000')) === '200'
      if (run.kind === 'engine-only' || run.kind === 'app+engine') {
        pushLog(id, `引擎跟随渠道：${instance.engineVersion ?? '（未定）'} → ${run.engineTo}${engineLatest.ok ? '' : '（渠道探测失败，沿用生效的锁定版本）'}`)
      }
      if (run.kind === 'app' || run.kind === 'app+engine') {
        pushLog(id, `升级：${from} → ${to}（成功后自动清理旧版本槽位；--keep-old 可保留）`)
        opts.store.update(id, { appVersion: to })
      } else {
        pushLog(id, `OpenChamber 已是 ${to}——只补引擎，不重装应用`)
      }
      // engine-only/app+engine 带渠道目标；app（引擎已最新）显式延续已装 pin。
      const engineTo = 'engineTo' in run ? run.engineTo : instance.engineVersion
      const result = await manager.apply(id, { force: false, engineVersion: engineTo })
      if (!result.ok) return { ...result, changed: false, from, to }
      // 清尾只在成功路径跑（用户指令「旧版不保留」）：健康检查过了才允许删旧
      // 版本槽位；失败路径旧槽位还在，rollback 是回退路。清尾失败不推翻升级
      // 结论——手动 `ocrc remote prune <id>` 随时可补。
      const sweep = async (): Promise<string> => {
        if (upgradeOpts.keepOld) {
          pushLog(id, '--keep-old：保留旧版本槽位（可 rollback / prune）')
          return '；按 --keep-old 保留旧版本槽位'
        }
        const clean = await manager.prune(id).catch((err: unknown) => ({ ok: false, detail: (err as Error).message }))
        return clean.ok ? `；清尾：${clean.detail}` : `；清尾失败（${clean.detail}）——可用 ocrc remote prune ${id} 手动清`
      }
      if (wasOnline) {
        // 升级前在线 → 必须重启装载新版；"在线但跑旧版"就是撒谎（PRODUCT 零点四）。
        // 计划 §2.4：up 的 waitHealthy 就是这里的健康检查——它通过之前**没有任何
        // 步骤删除旧版槽位**（app 按版本分目录，推送只写新版的目录），所以检查
        // 不过时旧版还在，明说回滚的路，不悄悄假装升级成功。
        pushLog(id, '实例原先在线——重启装载新版本')
        await manager.down(id).catch(() => { /* 停不下来也得试着起回来 */ })
        const restarted = await manager.up(id, { healthTimeoutMs: upgradeOpts.healthTimeoutMs })
        if (!restarted.ok) {
          const hint = `——健康检查未过，旧版还在：运行 ocrc remote rollback ${id} 可回滚到 ${from}`
          return { ok: false, changed: true, from, to, detail: `${result.detail}；重启装载：${restarted.detail}${hint}` }
        }
        const cleanNote = await sweep()
        return { ok: true, changed: true, from, to, detail: `${result.detail}；重启装载：${restarted.detail}${cleanNote}` }
      }
      const cleanNote = await sweep()
      return { ...result, changed: true, from, to, detail: `${result.detail}${cleanNote}` }
    },

    /**
     * 计划 §2.4「升级保留旧版 + 回滚命令（解互斥）」的回滚半边。槽位机制 =
     * 现状（app 按版本各占 `~/.ocrc/remote/openchamber/<version>` 一个目录，
     * upgrade 从不删旧目录），这里只做消费：列出槽位、挑「严格低于当前 pin 的
     * 最高版」、验证那棵树能自报版本、把 pin 翻回去；升级前在线的实例重启
     * 装载并做健康检查（与 upgrade 的重启同一套 down→up）。没有旧版、或槽位
     * 不完整时明确报错——**不动作**（pin、对端文件都不动）。
     */
    async rollback(id, rbOpts = {}) {
      const instance = need(id)
      const from = instance.appVersion
      // 终审R10#2：停用是配置事实——rollback 同样前置拒绝，不 SSH、不改 pin、
      // 不停正在跑的实例（up 的停用门禁不该把 rollback 的 down→up 打断在半路）。
      if (instance.enabled === false) {
        return { ok: false, changed: false, from, detail: `实例已停用——先运行 ocrc remote set ${id} --enabled true 启用，再回滚` }
      }
      const ls = await ssh(instance, buildListAppSlotsCommand(), 20_000)
      const slots = parseAppSlots(ls.stdout)
      const target = pickRollbackTarget(slots, from)
      if (!target) {
        const detail = `没有可回滚的旧版：远程机器保留的旧版本目录（openchamber/）= ${slots.length ? slots.join('、') : '（空）'}，当前锁定版本 ${from}——不动任何东西`
        pushLog(id, detail)
        return { ok: false, changed: false, from, detail }
      }
      // 槽位必须能自报版本才算数：空目录/半截目录不许当回滚目标。
      // （走本进程的 ssh 缝，不用 push 模块的 probeRemoteApp——那条不走桥端 ssh。）
      const probe = await ssh(instance, buildAppProbeCommand(target), 60_000)
      const probed = (probe.stdout ?? '').trim().split('\n')[0] ?? ''
      if (probed !== target) {
        const detail = `保留的旧版本目录 openchamber/${target} 不完整（探测 ${probed || 'MISSING'}）——不动任何东西；要重装跑 ocrc remote apply <id>`
        pushLog(id, detail)
        return { ok: false, changed: false, from, detail }
      }
      // 「回滚前在线」与 upgrade 同一把尺：内存表 + ssh 实测。
      const wasOnline = rt(id).state === 'online' || (await remoteHealth(instance).catch(() => '000')) === '200'
      opts.store.update(id, { appVersion: target })
      pushLog(id, `回滚：${from} → ${target}（旧版本目录 openchamber/${target}；${from} 的目录原样保留）`)
      if (!wasOnline) {
        setState(id, 'offline', `已回滚到 ${target}（实例未在跑，未重启）`)
        return { ok: true, changed: true, from, to: target, detail: `锁定版本已回到 ${target}（实例未在跑，没有重启；下次 up 装载 ${target}）` }
      }
      // 在线 → 停旧进程、用保留槽位重启 + 健康检查（up 的 waitHealthy）。
      pushLog(id, '实例原先在线——重启装载回滚版本')
      await manager.down(id).catch(() => { /* 停不下来也得试着起回来 */ })
      const restarted = await manager.up(id, { healthTimeoutMs: rbOpts.healthTimeoutMs })
      return {
        ok: restarted.ok,
        changed: true,
        from,
        to: target,
        detail: `回滚 ${from} → ${target}；重启装载：${restarted.detail}`,
      }
    },

    /**
     * 计划 §2.4 的清尾半边（§4.10 的「只剩当前版」由它落地）：升级验收过了
     * 之后清掉保留的旧版槽位。只删版本形状的槽位（`parseAppSlots` 的闭集），
     * 在跑版本本身与它的 `.ocrc-bak` 修复备份永远保留，认不出的名字一律不碰；
     * `--dry-run` 只报清单，一个字节都不删。
     */
    async prune(id, pruneOpts = {}) {
      const instance = need(id)
      const ls = await ssh(instance, buildListAppSlotsCommand(), 20_000)
      const slots = parseAppSlots(ls.stdout)
      const victims = pruneVictims(slots, instance.appVersion)
      const kept = slots.filter((s) => !victims.includes(s))
      if (!victims.length) {
        const detail = `没有要清的旧版本目录（openchamber/ 只有：${kept.join('、') || '空'}）`
        pushLog(id, detail)
        return { ok: true, removed: [], kept, detail }
      }
      if (pruneOpts.dryRun) {
        const detail = `--dry-run：会删 ${victims.join('、')}；保留 ${kept.join('、')}（在跑版本 ${instance.appVersion} 不动）——什么都没删`
        pushLog(id, detail)
        return { ok: true, removed: [], kept, dryRun: true, detail }
      }
      const r = await ssh(instance, buildPruneAppSlotsCommand(victims), 60_000)
      if (r.code !== 0) {
        const detail = `清旧版本目录失败：${cleanSshNoise(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}`}`
        pushLog(id, detail)
        return { ok: false, removed: [], kept, detail }
      }
      const removed = victims.filter((v) => r.stdout.includes(`pruned: ${v}`))
      const detail = `已清 ${removed.join('、')}；保留 ${kept.join('、')}（在跑版本 ${instance.appVersion} 不动）`
      pushLog(id, detail)
      return { ok: true, removed, kept, detail }
    },

    async apply(id, applyOpts = {}) {
      const instance = need(id)
      if (instance.enabled === false) return { ok: false, detail: `实例已停用——先运行 ocrc remote set ${id} --enabled true 启用，再安装` }
      // 复用档：不推字节，只检查并把引擎 pin 下来。用同一套探测命令，所以
      // "检查通过" 与 "推包会做什么" 说的是一件事，不是两套判断。
      if (instance.provision === 'reuse' && !applyOpts.force) {
        setState(id, 'provisioning', '复用已安装：只检查，不写远程机器')
        const runtime = (await ssh(instance, buildRuntimeProbeCommand(), 25_000)).stdout.trim().split('\n').pop() ?? 'MISSING'
        const appRaw = (await ssh(instance, buildAppProbeCommand(instance.appVersion), 45_000)).stdout.trim().split('\n').pop() ?? ''
        const pick = await resolveEngine(instance)
        const detail = `复用已安装：运行时 ${runtime === 'MISSING' ? '缺失' : runtime}；OpenChamber ${appRaw === instance.appVersion ? instance.appVersion : `不符（${appRaw || '缺失'}）`}；OpenCode ${pick.ok ? `${pick.candidate.version} @ ${pick.candidate.path}` : '版本不符合要求（需要 v2）'}`
        pushLog(id, detail)
        if (runtime === 'MISSING' || appRaw !== instance.appVersion || !pick.ok) {
          setState(id, 'error', '复用已安装检查未通过')
          return { ok: false, detail: `${detail} —— 复用已安装不写任何字节；改用「推送安装」或先在远程机器上装好 ${instance.appVersion}` }
        }
        if (pick.ok) {
          opts.store.update(id, { enginePath: pick.candidate.path, engineVersion: pick.candidate.version })
          rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version }
        }
        setState(id, 'offline', '复用已安装检查通过（未启动）')
        const components = await installComponentsIfRequested(instance, applyOpts)
        if (components) {
          const full = `${detail}；组件：${components.details.join('；')}`
          setState(id, components.ok ? 'offline' : 'error', components.ok ? '复用检查 + 组件安装完成（未启动）' : '组件安装未完全通过')
          return { ok: components.ok, detail: full }
        }
        return { ok: true, detail }
      }
      // The pack tier follows the target's glibc, not the control host's:
      // EL7 gets the legacy tier (rebuilt node-pty), modern hosts get the
      // modern tier. An explicit tier wins (tests / forced packs).
      const inspected = await probeEnv(instance)
      const tier: AppPackTier = applyOpts.tier ?? appPackTierForGlibc(inspected?.glibc)
      pushLog(id, `OpenChamber 包兼容档：${tier}${inspected?.glibc ? `（远程机器 glibc ${inspected.glibc}）` : ''}`)
      applyOpts.onLog?.(`OpenChamber 包兼容档：${tier}${inspected?.glibc ? `（远程机器 glibc ${inspected.glibc}）` : ''}`)
      const ourEngine = `${instancePaths('x').engineDir}/opencode`
      // A foreign pin (explicit --engine-path) is asserted, never replaced; the
      // default path deploys **our own** pinned v2 into our namespace, which is
      // what makes a controlled host with only a v1 usable at all (R12).
      const foreignPin = instance.enginePath && instance.enginePath !== ourEngine ? instance.enginePath : undefined
      // 引擎 pin 解析（provision/apply 链，2026-12-24 缺陷 1 修复）：显式点名
      // （--engine-version）最高；无点名时**推导**（控制机跟随链）胜过 record——
      // record 的 engineVersion 是「上次部署的事实记录」，不是意愿 pin。此前
      // record 残留压过推导、provision 又把解析结果回写 record，自我延续：
      // 显式修复（apply --engine-version 2.6.6）会被下一次无 override 的
      // apply/up 静默回滚（实锤）。foreignPin（显式 --engine-path）走断言
      // 门禁，不在这解析。provision 完成后照旧把**实际部署**的版本回写
      // record（下面的 store.update——保留既有行为）。
      const cliPin = applyOpts.engineVersion?.trim() || undefined
      const derived = !cliPin && !foreignPin ? resolveEnginePinWithSource() : undefined
      const recordPin = derived ? instance.engineVersion?.trim() || undefined : undefined
      if (foreignPin) {
        setState(id, 'provisioning', '校验锁定版本的 OpenCode')
        const pick = await resolveEngine(instance)
        if (!pick.ok) {
          setState(id, 'error', 'OpenCode 版本不符合要求（需要 v2）')
          return { ok: false, detail: `${pick.error}（需要 OpenCode v2，不会回落到 v1）` }
        }
        rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version }
      } else {
        setState(id, 'provisioning', '推送运行时 / OpenCode / OpenChamber')
        // 引擎版本来源可见：CLI 点名 / 推导，各说各的来源；推导场景的
        // 「引擎版本 X（跟随…）」明细行由 ensureEngineBinary 打（这里只补
        // CLI 点名 + record 偏差说明 + glibc 提醒，避免同一行打两份）。
        const sayPin = (line: string) => { pushLog(id, line); applyOpts.onLog?.(line) }
        if (cliPin) sayPin(`引擎版本 ${cliPin}（--engine-version 显式指定）`)
        else if (derived) {
          sayPin(enginePinLine(derived.version, derived.source))
          if (recordPin && recordPin !== derived.version) {
            sayPin(`上次部署记录是 ${recordPin}，与本次推导不一致——以推导为准，完成后回写记录`)
          }
        }
        // glibc 提醒只挂在**推导**出来的版本上：显式点名是用户已做的决定。
        const hint = derived ? engineGlibcHintLine(derived.version, tier) : undefined
        if (hint) sayPin(hint)
      }
      const result = await provisionOffline(instance, instance.appVersion, {
        force: applyOpts.force,
        skipEngine: !!foreignPin,
        // 显式点名最高；无点名时用推导（控制机跟随链）——record 旧值不再压过
        // 推导（foreignPin 时 skipEngine，这个值不会被用来安装）。
        engineVersion: cliPin ?? derived?.version ?? instance.engineVersion,
        guard: applyOpts.guard,
        trace: applyOpts.trace,
        tier,
        onLog: (line) => { pushLog(id, line); applyOpts.onLog?.(line) },
      })
      const enginePath = (result.engine as { path?: string }).path ?? ourEngine
      if (result.engine.ok && !foreignPin) {
        // Pin what we deployed: every later start uses this exact path, never PATH.
        opts.store.update(id, { enginePath, engineVersion: result.engine.version })
        rt(id).engine = { path: enginePath, version: result.engine.version ?? '' }
      }
      if (result.runtime.ok) rt(id).runtimeVersion = result.runtime.detail.replace(/^已推送 |^已在位 /, '')
      if (result.app.ok) rt(id).appVersion = instance.appVersion
      const parts = `运行时：${result.runtime.detail}；OpenCode：${result.engine.detail}；OpenChamber：${result.app.detail}`
      if (!result.ok) {
        setState(id, 'error', parts)
        return { ok: false, detail: parts }
      }
      const components = await installComponentsIfRequested(instance, applyOpts)
      const full = components ? `${parts}；组件：${components.details.join('；')}` : parts
      setState(id, components && !components.ok ? 'error' : 'offline', components && !components.ok ? '组件安装未完全通过' : '安装完成（未启动）')
      return { ok: components ? components.ok : true, detail: full }
    },

    async up(id, upOpts: { guard?: boolean; healthTimeoutMs?: number; noProvision?: boolean; yes?: boolean; confirm?: (actions: readonly string[]) => boolean | Promise<boolean> } = {}) {
      const instance = need(id)
      if (instance.enabled === false) return { ok: false, detail: `实例已停用——先运行 ocrc remote set ${id} --enabled true 启用，再启动` }
      setState(id, 'starting')
      if (externalTunnel) startExternalMonitor(id)
      let live = opts.store.get(id) ?? instance
      let pick = await resolveEngine(live)
      if ((await remoteHealth(live)) !== '200') {
        // ── 启动前置备货（2026-12-24）───────────────────────────────────────
        // 全新设备 `add` 之后 `up` 必须直接可用（用户裁定：连接不上/起不来都是
        // ocrc 的问题）。实例没在跑时先核对备件：运行时 / 目标 OpenChamber /
        // 引擎 v2 门禁。2.11.2 现场实锤的失败形态就是运行时与引擎都在、应用
        // 槽位没装，旧路径照样强起 → instance.log 里
        // `Error: Cannot find module '…/2.11.2/…/cli.js'`。
        const runtimeRaw = (await ssh(live, buildRuntimeProbeCommand(), 25_000)).stdout.trim().split('\n').pop() ?? 'MISSING'
        const runtimeMissing = runtimeRaw === 'MISSING'
        const appRaw = runtimeMissing ? '' : (await ssh(live, buildAppProbeCommand(live.appVersion), 45_000)).stdout.trim().split('\n').pop() ?? ''
        const appMissing = appRaw !== live.appVersion
        if ((!pick.ok || runtimeMissing || appMissing) && live.provision !== 'reuse') {
          if (upOpts.noProvision === true) {
            // 只启动：缺件让启动自己失败在真实错误上，不在这挡。
            pushLog(id, '--no-provision：跳过自动备货，直接启动')
          } else {
            // 同意卡里的引擎 pin 与来源也要可见（与 apply 同一套解析：推导 >
            // record，record 是事实不是意愿——2026-12-24 缺陷 1 修复）。
            const upDerived = resolveEnginePinWithSource()
            const upRecord = live.engineVersion?.trim()
            const upPin = upRecord && upRecord !== upDerived.version
              ? { pin: upDerived.version, note: `${enginePinSourceNote(upDerived.source)}；上次部署记录 ${upRecord} 将被取代并回写` }
              : { pin: upDerived.version, note: enginePinSourceNote(upDerived.source) }
            const actions = provisionActions({
              provision: live.provision,
              runtime: runtimeMissing ? undefined : runtimeRaw,
              app: appMissing ? undefined : appRaw,
              targetAppVersion: live.appVersion,
              engineOk: pick.ok,
              engineError: pick.ok ? undefined : pick.error,
              enginePin: upPin.pin,
              engineSourceNote: upPin.note,
            })
            const missing = [
              runtimeMissing ? '运行时' : '',
              appMissing ? `OpenChamber ${live.appVersion}` : '',
              pick.ok ? '' : 'OpenCode 引擎',
            ].filter(Boolean).join(' + ')
            // 同意门沿用 bootstrap 的三态：--yes 直接干；confirm 门交给调用方
            // （交互终端打印动作清单再问）；两者都没有 = 非交互未授权 →
            // needsConsent（CLI 退出码 2，面板引导先「安装」）。
            if (!upOpts.yes && !upOpts.confirm) {
              const detail = `启动前置条件不满足（缺 ${missing}）——将推送 ${missing} 到远端，加 --yes 执行（或 --dry-run 预演）`
              setState(id, 'error', detail)
              return { ok: false, needsConsent: true, actions, detail }
            }
            if (upOpts.confirm) {
              const go = await upOpts.confirm(actions)
              if (!go) {
                const detail = '已取消（未写远程机器）'
                setState(id, 'error', detail)
                return { ok: false, actions, detail }
              }
            }
            pushLog(id, `自动备货：缺 ${missing}——走与 apply 相同的推送路径（远程机器零联网）`)
            const applied = await manager.apply(id, { guard: upOpts.guard, onLog: (line) => pushLog(id, line) })
            if (!applied.ok) {
              const detail = `自动备货失败：${applied.detail}`
              setState(id, 'error', detail)
              return { ok: false, detail }
            }
            // apply 已把部署的引擎 pin 进 store；对刷新后的记录重新过 R12 门禁，
            // 后面的启动用刚拿到的真实路径。
            live = opts.store.get(id) ?? live
            pick = await resolveEngine(live)
          }
        }
        if (!pick.ok) {
          setState(id, 'error', 'OpenCode 版本不符合要求（需要 v2）')
          return { ok: false, detail: `${pick.error}（需要 OpenCode v2，不会回落到 v1）` }
        }
        if (runtimeMissing) {
          setState(id, 'error', '运行时缺失')
          return { ok: false, detail: '远程机器上还没有运行时/应用——先跑 ocrc remote apply <id>' }
        }
        // R9 relay must be up BEFORE the instance starts: the serve line hands the
        // engine a proxy URL, and a dead port there is a broken engine later.
        const relay = await ensureProxy(live)
        if (relay !== 'off') pushLog(live.id, `出网转发：${relay}`)
        if (externalTunnel) ensureExternalRelay(live)
        const started = await startInstance(live, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs)
        if (!started.ok) {
          setState(id, 'error', started.detail)
          return started
        }
        pushLog(id, started.detail)
      } else {
        // 复用路径同样要过 R12 门禁（旧实现在进函数时就拦）：出口策略不一致时
        // 要重启装载，重启需要引擎路径——pick 不 ok 就如实拒绝，不猜路径。
        if (!pick.ok) {
          setState(id, 'error', 'OpenCode 版本不符合要求（需要 v2）')
          return { ok: false, detail: `${pick.error}（需要 OpenCode v2，不会回落到 v1）` }
        }
        // A running instance carries the egress decision it was **started** with.
        // If the peer's connectivity changed since (which is the whole point of
        // probing), "复用，不重启" leaves it online-with-no-egress — measured on EL7
        // when its internet was cut: the policy flipped to relay, the instance
        // still had zero proxy variables, and `up` reported online anyway.
        const wantsRelay = (await egressFor(instance)).relay
        const running = await probeInstanceProxy(instance)
        const expected = wantsRelay ? relayProxyUrl(proxyConfig(instance).remotePort) : 'none'
        if (running === 'unknown') {
          pushLog(id, `实例已在 :${instance.instancePort} 上服务（复用；读不到远程机器进程的 env，联网是否与策略一致未知）`)
        } else if (running === expected) {
          pushLog(id, `实例已在 :${instance.instancePort} 上服务（复用，不重启；出口 ${running === 'none' ? '直连' : running} 与策略一致）`)
        } else {
          const why = wantsRelay ? '策略要求经本机转发（远程机器出不了网），但实例是在直连档起的' : '策略是直连，但实例还挂在我们转发上'
          pushLog(id, `${why}——重启实例让 env 跟上（现在 ${running}，期望 ${expected}）`)
          const stopped = await stopInstance(instance)
          if (!stopped.ok) {
            setState(id, 'error', stopped.detail)
            return stopped
          }
          const relay = await ensureProxy(instance)
          if (relay !== 'off') pushLog(instance.id, `出网转发：${relay}`)
          if (externalTunnel) ensureExternalRelay(instance)
          const restarted = await startInstance(instance, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs)
          if (!restarted.ok) {
            setState(id, 'error', restarted.detail)
            return restarted
          }
          pushLog(id, `${restarted.detail}（因出口策略变化而重启）`)
        }
      }
      // The relay is needed either way: a reused instance may have been started
      // without one and its engine would then have no egress.
      if (proxyConfig(instance).enabled) await ensureProxy(instance)
      if (externalTunnel) {
        ensureExternalRelay(instance)
        // The desktop shell owns the user's -L. Verify through a short-lived
        // forward, then hand off; do not bind the configured localPort here.
        const verified = await withTempForward(instance, async (temp) => {
          let probe = await probeThroughForward(temp)
          const deadline = Date.now() + 20_000
          while (!probe.ok && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1_000))
            probe = await probeThroughForward(temp)
          }
          if (!probe.ok) return { ok: false as const, detail: `实例已起但转发探活失败：${probe.error}` }
          const compat = await withCompatRetry(() => probeEngineCompat(temp))
          if (!compat.ok) return { ok: false as const, detail: `实例在跑，但 OpenCode 版本不符合要求：${compat.error}` }
          return { ok: true as const, version: probe.version, compat }
        }).catch((err: unknown) => ({ ok: false as const, detail: (err as Error).message }))
        if (!verified.ok) {
          setState(id, 'error', verified.detail)
          return { ok: false, detail: verified.detail }
        }
        const r = rt(id)
        r.forwardAttempts = 0
        r.engine = { path: verified.compat.binary, version: verified.compat.version }
        noteLiveApp(id, verified.version)
        setState(id, 'online', `OpenChamber ${verified.version}（OpenCode ${verified.compat.version} @ ${verified.compat.binary}；转发由桌面应用持有）`)
        return { ok: true, detail: `远端实例在线；转发由桌面应用持有（${instanceUrl(instance.localPort)}；OpenChamber ${verified.version}，OpenCode ${verified.compat.version} @ ${verified.compat.binary}）` }
      }
      // A tunnel from an earlier CLI run is invisible to this process. Reuse it
      // only when it carries the -R relay too; otherwise say so instead of
      // letting ssh die on a busy port (or silently stealing the port).
      if (await isListening(instance.localPort)) {
        const relayLive = proxyConfig(instance).enabled
          ? (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 20_000)).stdout.trim().endsWith('open')
          : true
        if (relayLive) {
          pushLog(id, `本地 ${instance.localPort} 已在监听且带 -R 转发——复用这条隧道`)
        } else {
          const detail = `本地 127.0.0.1:${instance.localPort} 已被占用，但它没有 -R 出网转发（多半是旧命令留下的隧道）——先停掉它再 up`
          setState(id, 'error', detail)
          return { ok: false, detail }
        }
      }
      ensureForward(instance)
      // Through-the-tunnel verification: this is the URL the user opens.
      const deadline = Date.now() + 20_000
      let probe = await probeThroughForward(instance)
      while (!probe.ok && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1_000))
        probe = await probeThroughForward(instance)
      }
      if (!probe.ok) {
        setState(id, 'error', `转发探活失败：${probe.error}`)
        return { ok: false, detail: `实例已起但转发探活失败：${probe.error}` }
      }
      // R12 ③：实例自己说它用的是哪个引擎——这才是「引擎是 v2」的证据，
      // 而不是我们「请求它用 v2」。复用到既有实例时这一步尤其重要。
      // 握手未稳的暂态答案由 withCompatRetry 的窗口吸收（真机竞态）。
      const compat = await withCompatRetry(() => probeEngineCompat(instance))
      if (!compat.ok) {
        setState(id, 'error', `OpenCode 版本不符合要求：${compat.error}`)
        return { ok: false, detail: `实例在跑，但 OpenCode 版本不符合要求：${compat.error}` }
      }
      const r = rt(id)
      r.forwardAttempts = 0
      r.engine = { path: compat.binary, version: compat.version }
      noteLiveApp(id, probe.version)
      setState(id, 'online', `OpenChamber ${probe.version}（OpenCode ${compat.version} @ ${compat.binary}）`)
      return { ok: true, detail: `在线 ${instanceUrl(instance.localPort)}（OpenChamber ${probe.version}，OpenCode ${compat.version} @ ${compat.binary}）` }
    },

    async down(id) {
      const instance = need(id)
      const r = rt(id)
      r.stopping = true
      stopExternalMonitor(id)
      try {
        stopForward(id)
        stopPairForward(id)
        const stopped = await stopInstance(instance)
        setState(id, stopped.ok ? 'offline' : 'error', stopped.detail)
        return stopped
      } finally {
        r.stopping = false
      }
    },

async probe(id) {
      const instance = opts.store.get(id)
      if (!instance) return { online: false, detail: 'no such instance' }
      // 终审R6#2：enabled=false 是配置事实，先于一切探测——此前 probe 不设防，
      // CLI/面板 status 仍会探测、甚至经 external 分支 ensureExternalRelayAsync
      // 并把 rt.state 写回 online，与「已停用（不自动探测/恢复）」相反。
      if (instance.enabled === false) {
        const r = rt(id)
        if (r.state !== 'disabled') setState(id, 'disabled')
        return { online: false, detail: `已停用——不自动探测/恢复（ocrc remote set ${id} --enabled true 重新启用）` }
      }
      if (externalTunnel) {
        // The desktop shell picks its own local port, so the configured
        // `localPort` is not a reliable "connected" signal. What this manager
        // can honestly assert is the pair it owns: the far-side instance is
        // serving and the egress leg is up.
        const health = await remoteHealth(instance)
        if (health !== '200') {
          const r = rt(id)
          if (r.state === 'online') setState(id, 'offline', `远程实例未响应（health ${health}）`)
          return { online: false, detail: `远程实例未响应（health ${health}）` }
        }
        await ensureExternalRelayAsync(instance)
        // Only a peer that needs us is required to have the leg up: for one with
        // its own egress a missing relay is the correct state, not a fault.
        const relayUp = !(await egressFor(instance)).relay
          || (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 20_000)).stdout.trim().endsWith('open')
        if (!relayUp) return { online: false, detail: `远程实例在跑，但出网转发 :${proxyConfig(instance).remotePort} 未建立` }
        const r = rt(id)
        // Read the version through a one-shot forward: the desktop shell's own
        // port is not ours to use, and "online" deserves a real version, not a
        // guess.
        const probe = await withTempForward(instance, (temp) => probeThroughForward(temp))
          .catch(() => ({ ok: false as const, error: '临时转发失败' }))
        const version = probe.ok ? probe.version : undefined
        noteLiveApp(id, version)
        const ui = (await isListening(instance.localPort)) ? `；本地转发 :${instance.localPort} 也在听` : '；转发由桌面应用持有'
        if (r.state !== 'online') setState(id, 'online', version ? `OpenChamber ${version}（远端实测）` : `远程机器 HTTP 健康${ui}`)
        return { online: true, version, detail: `远程实例在线${ui}` }
      }
      const probe = await probeThroughForward(instance)
      if (probe.ok) {
        // 顺手把本进程的状态也对齐（拥有隧道的进程里 status 立刻变 online）
        const r = rt(id)
        noteLiveApp(id, probe.version)
        if (r.state !== 'online') setState(id, 'online', `OpenChamber ${probe.version}（实测）`)
        return { online: true, version: probe.version }
      }
      // The local forward is not ours in this process. Say what the far side
      // actually is instead of "unknown": the desktop shell picks its own local
      // port, and a CLI `status` must not call that offline.
      const health = await remoteHealth(instance)
      if (health === '200') {
        return {
          online: false,
          remote: true,
          detail: `远端实例在线（health 200）；本地转发 :${instance.localPort} 未起——隧道可能由桌面版或另一个进程持有`,
        }
      }
      return { online: false, detail: probe.error }
    },

    pairLink(id, linkOpts) {
      return pairLink(id, linkOpts)
    },
    lanInfo(id) {
      return lanInfo(id)
    },
    async closeLanPort(id, closeOpts) {
      const instance = opts.store.get(id)
      if (!instance) return { ok: false, detail: `没有这个实例：${id}` }
      const r = await closeLanPort(instance, closeOpts?.sudoPassword)
      if (r.state === 'needs-sudo') {
        return { ok: false, detail: r.reason ?? `收回 ${instance.instancePort}/tcp 需要 sudo`, needsSudo: true, backend: r.firewall?.backend }
      }
      if (r.state === 'failed') {
        return { ok: false, detail: r.reason ?? `收回 ${instance.instancePort}/tcp 没成功`, backend: r.firewall?.backend }
      }
      if (r.changed) pushLog(id, `防火墙规则已收回：${instance.instancePort}/tcp 不再对局域网放行`)
      return {
        ok: true,
        detail: r.reason ?? (r.changed
          ? `已收回 ${instance.instancePort}/tcp——局域网直连立即断；实例监听要重启（down && up）才回到 127.0.0.1`
          : `${instance.instancePort}/tcp 无事可做`),
        changed: r.changed,
      }
    },

    status(id) {
      const instance = opts.store.get(id)
      const r = runtimes.get(id)
      if (!instance) return undefined
      // 终审R6#1：service 启动时 ensureAll 把 enabled=false 写成 rt.state='disabled'；
      // 之后 CLI `set --enabled true` 只改 store，没有路径清库存量 'disabled'，
      // 重新启用的实例永远停在「已停用」。enabled=true 而存量 state 仍是 disabled
      // 时清回 unknown，下一次 probe/plan 再给实测状态。
      if (r && instance.enabled !== false && r.state === 'disabled') {
        r.state = 'unknown'
        r.detail = undefined
        r.since = Date.now()
      }
      const cfg = proxyConfig(instance)
      const proxy = proxies.get(cfg.localPort)
      return {
        id,
        // 终审R5#16：enabled=false 是配置事实（CLI `set --enabled false` 的落点）——
        // 先于运行时状态判断，否则曾探测过的实例停用后仍显示在线/已停止、disabled 态不可达。
        state: instance.enabled === false ? 'disabled' : (r?.state ?? 'unknown'),
        detail: instance.enabled === false ? `已停用——不自动探测/恢复（ocrc remote set ${instance.id} --enabled true 重新启用）` : r?.detail,
        since: r?.since,
        url: instanceUrl(instance.localPort),
        tunnelOwner: externalTunnel ? 'external' : 'self',
        forwardPid: r?.forwardPid,
        forwardAttempts: r?.forwardAttempts,
        /** D7: who holds each leg, so "端口被占" has a name attached. */
        holders: describeHolders(instance.id, opts.home),
        engine: r?.engine ?? (instance.enginePath ? { path: instance.enginePath, version: instance.engineVersion ?? "" } : undefined),
        runtime: r?.runtimeVersion,
        /** pin 那棵树的实测版本；service 重启后内存表空了回退 store 的 pin。 */
        app: r?.appVersion ?? instance.appVersion,
        /** 正在跑的实例自报的版本（实测持久化在 store.observed，重启可见）。 */
        liveApp: r?.liveApp ?? instance.observed?.app,
        inspected: r?.inspected,
        terminal: r?.terminal,
        proxy: {
          ...cfg,
          listening: !!proxy,
          connects: (proxy?.connects ?? []).slice(-20).map((t) => `${t.host}:${t.port}`),
        },
        egress: egressView(instance),
        auth: authView(instance),
        cred: r?.lastCred,
        logTail: r?.logs.slice(-40) ?? [],
      }
    },

    statusAll() {
      return opts.store.list().map((i) => manager.status(i.id)).filter((s): s is InstanceStatus => !!s)
    },

    async egress(id) {
      const instance = need(id)
      const decision = await egressFor(instance)
      return { mode: instance.egress ?? EGRESS_DEFAULT, ...decision }
    },

    async authSyncState(id) {
      return authSyncFor(need(id))
    },

    // ── C1–C4: config and credentials for the peer's engine ────────────────────

    async configDiff(id, diffOpts = {}) {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      const read = await ssh(instance, buildPeerConfigReadScript(), 45_000)
      const peer = parsePeerConfigRead(read.stdout)
      const ignore = applyInstanceIgnore(instance, local, peer)
      const peerError = read.code === 0 ? undefined : cleanSshNoise(read.stderr || read.stdout).trim().split('\n').pop()
      const diff = diffConfig(local, peer)
      // 面板路径（未传组件）按 §2.1 就地推导（syncOnly：不因配置读不出/取件失败拖垮）。
      const resolution = diffOpts.componentResolution
        ?? await resolveComponentSources({ syncOnly: true, configDir: opts.localConfigDir })
      const component = await componentPluginsFor(instance, resolution)
      const plan = planConfigSync(local, peer, {
        diff,
        providerBaseUrl: instance.providerBaseUrl,
        componentPlugins: component.plugins,
        componentNames: component.names,
        componentSpecNames: component.specNames,
        localPluginDrops: resolution.excludedLocal,
      })
      plan.notes.push(...component.notes)
      // The config files are merged, not copied: leaving them in the file lists
      // would show "opencode.jsonc 会推过去" for a file we never send.
      const notConfig = (rel: string) => rel !== 'opencode.json' && rel !== 'opencode.jsonc'
      return {
        localDir: local.dir,
        add: diff.add.filter(notConfig),
        change: diff.change.filter(notConfig),
        same: diff.same.filter(notConfig),
        peerOnly: diff.peerOnly.filter(notConfig),
        unknown: diff.unknown.filter(notConfig),
        auth: diff.auth,
        ignore,
        plan: {
          basename: plan.basename,
          configChanged: plan.configChanged,
          files: plan.files,
          deletes: plan.deletes,
          keyDeletes: plan.keyDeletes,
          keyDeleteCandidates: plan.keyDeleteCandidates,
          managedPlugins: plan.managedPlugins,
          droppedManagedKeys: plan.droppedManagedKeys,
          secretsReplaced: plan.secretsReplaced,
          baseUrlRewrites: plan.baseUrlRewrites,
          commentsWillBeLost: plan.commentsWillBeLost,
          shadowed: plan.shadowed,
          notes: plan.notes,
        },
        peerError,
      }
    },

    async syncConfig(id, syncOpts = {}) {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      const read = await ssh(instance, buildPeerConfigReadScript(), 45_000)
      if (read.code !== 0) {
        const detail = `读远程机器配置失败：${cleanSshNoise(read.stderr || read.stdout).trim().split('\n').pop() ?? `exit ${read.code}`}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const peer = parsePeerConfigRead(read.stdout)
      applyInstanceIgnore(instance, local, peer)
      const diff = diffConfig(local, peer)
      // 面板路径（未传组件）按 §2.1 就地推导；提示要同时进 detail 与 pushLog。
      const resolution = syncOpts.componentResolution
        ?? await resolveComponentSources({ syncOnly: true, configDir: opts.localConfigDir })
      const component = await componentPluginsFor(instance, resolution)
      const plan = planConfigSync(local, peer, {
        diff,
        deletes: syncOpts.deletes,
        keyDeletes: syncOpts.keyDeletes,
        providerBaseUrl: instance.providerBaseUrl,
        preferCommentedTarget: syncOpts.preferCommentedTarget,
        componentPlugins: component.plugins,
        componentNames: component.names,
        componentSpecNames: component.specNames,
        localPluginDrops: resolution.excludedLocal,
      })
      plan.notes.push(...component.notes)
      // 提示落点（§2.1）：sync-config 只回 detail——提示同时写进 detail 与 pushLog。
      const notes = [...new Set(component.notes)]
      const withNotes = (detail: string): string => (notes.length > 0 ? `${detail}；${notes.join('；')}` : detail)
      // The tree's checkboxes: narrow the push to the named entries — a file
      // path matches exactly, a directory path covers its subtree (the tree's
      // minimal cover sends whole directories when every file under them is
      // checked). The merged config doc is not a selectable file — when the
      // merge changed, it travels. `only` present but empty is a real choice
      // ("push nothing but the merged doc"), distinct from absent.
      if (syncOpts.only !== undefined) {
        const only = syncOpts.only.filter(isSafeConfigRel)
        const covered = (rel: string) => only.some((entry) => rel === entry || rel.startsWith(`${entry}/`))
        plan.files = plan.files.filter((rel) => rel === plan.basename || covered(rel))
      }
      const nothing = plan.files.length === 0 && plan.deletes.length === 0
      if (nothing) {
        pushLog(id, 'sync-config: 无差异，未写远程机器')
        for (const note of notes) pushLog(id, note)
        return { ok: true, detail: withNotes('无差异：远程机器已经和本地一致（未写任何文件）') }
      }
      if (syncOpts.dryRun) {
        return {
          ok: true,
          detail: `试运行：将写 ${plan.files.length} 个文件${plan.deletes.length ? `、删 ${plan.deletes.length} 个` : ''}${configDocNote(plan, local)}；${plan.notes.join('；')}`,
        }
      }
      // Staging, not a copy of the local dir: the peer's config file must receive
      // the MERGED document (peer-only keys preserved), not our bytes. Exactly
      // the files the plan named are staged — the ignore table and the tree's
      // checkboxes can both carve holes a whole-directory copy would fill back in.
      const staging = mkdtempSync(join(tmpdir(), 'ocrc-cfgsync-'))
      try {
        const content = plan.merged && plan.configChanged ? renderConfig(plan.merged) : undefined
        const staged = stageConfigFiles({
          sourceDir: local.dir,
          destDir: staging,
          files: plan.files,
          // 方案 A source map: source-mapped entries (skills) stage from their
          // localSource root, not from the config dir — which keeps zero links
          // and zero shadow copies.
          sources: syncEntrySources(),
          mergedConfig: content ? { basename: plan.basename, content } : undefined,
        })
        if (staged.length === 0 && plan.deletes.length === 0) {
          pushLog(id, 'sync-config: 无差异，未写远程机器')
          return { ok: true, detail: '无差异：远程机器已经和本地一致（未写任何文件）' }
        }
        pushLog(id, `$ sync-config ${staged.join(' ')}${plan.deletes.length ? ` (delete ${plan.deletes.join(' ')})` : ''}`)
        const result = await pipeTarToSsh(instance, staging, buildConfigApplyScript(plan.deletes), 120_000)
        for (const line of result.stdout.split('\n')) if (line.trim()) pushLog(id, line.trim())
        if (result.code !== 0) {
          const detail = `sync-config 失败（exit ${result.code}）：${cleanSshNoise(result.stderr || result.stdout).trim().split('\n').pop() ?? ''}`
          pushLog(id, detail)
          return { ok: false, detail }
        }
        const written = result.stdout.split('\n').filter((l) => l.startsWith('new:') || l.startsWith('backup:')).length
        const backedUp = result.stdout.split('\n').filter((l) => l.startsWith('backup:')).length
        const deleted = result.stdout.split('\n').filter((l) => l.startsWith('deleted:')).length
        // 症状1（2026-12-24 面板）：bootstrap 推齐之后，普通同步的差异常常只剩
        // skills——detail 只说「同步 N 个文件」，用户读到的是「provider/openchamber
        // 都没同步」。配置文档这一面的结论必须点名：已合并写入，或无差异未重写。
        const detail = withNotes(`同步 ${written} 个文件${backedUp ? `（${backedUp} 个旧文件已先备份）` : ''}${deleted ? `，删 ${deleted} 个（删前也已备份）` : ''}${configDocNote(plan, local)}`
          + (plan.droppedManagedKeys.length ? `；跳过 ${plan.droppedManagedKeys.join('/')}（远程机器自己的插件层）` : ''))
        pushLog(id, detail)
        for (const note of notes) pushLog(id, note)
        if (plan.secretsReplaced.length > 0) pushLog(id, `密钥改写为 {env:…}：${plan.secretsReplaced.map((s) => s.env).join(', ')}（值不落远程机器文件）`)
        return { ok: true, detail }
      } finally {
        discardStaging(staging)
      }
    },

    async pullFiles(id, pullOpts = {}) {
      const instance = need(id)
      const paths = [...new Set((pullOpts.paths ?? []).filter(isSafeConfigRel))]
      if (paths.length === 0) return { ok: false, detail: '拉取列表为空（没有可接受的路径）' }
      // 方案 A source map: entries with a localSource (skills → ~/.agents/skills)
      // are control-authoritative — pulling them back would recreate a shadow
      // copy in the config dir and restart the multi-copy drift this map exists
      // to kill. Refuse up front, with the way out: edit the control side, sync.
      const sourceMapped = paths.filter((p) => syncEntryCovering(p)?.localSource !== undefined)
      if (sourceMapped.length > 0) {
        const detail = `技能以控制端为源头，以下条目不拉回：${sourceMapped.join('、')}（控制端实体在 ~/.agents/skills）——改控制端后 sync 下发`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      // The pull list has to come from a live diff: only「只在远程机器」(zero
      // conflict, plain create) and「两边不同」(overwrite, snapshot first) are
      // pullable — anything else is a request to fetch state we cannot vouch for.
      const read = await ssh(instance, buildPeerConfigReadScript(), 45_000)
      if (read.code !== 0) {
        const detail = `读远程机器配置失败：${cleanSshNoise(read.stderr || read.stdout).trim().split('\n').pop() ?? `exit ${read.code}`}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const peer = parsePeerConfigRead(read.stdout)
      applyInstanceIgnore(instance, local, peer)
      const ignore = instanceIgnore(instance)
      const diff = diffConfig(local, peer)
      const known = [...diff.peerOnly, ...diff.change]
      // A tree selection names directories; a directory is pullable when any
      // known file lives under it.
      const pullable = (p: string) => known.some((rel) => rel === p || rel.startsWith(`${p}/`))
      const rejected = paths.filter((p) => !pullable(p))
      if (rejected.length > 0) {
        const detail = `以下路径不在「只在远程机器/两边不同」里，不拉：${rejected.join('、')}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const fmt = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`)
      const res = await sshCaptureBinary(instance, buildPeerPullScript(paths, { dryRun: pullOpts.dryRun }), 180_000)
      if (res.code !== 0) {
        const detail = `拉取失败（exit ${res.code}）：${parsePullFailures(cleanSshNoise(res.stderr || res.stdoutBuf.toString('utf-8')).trim())}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      let preamble: { bytes: number; gzip: Buffer }
      try {
        preamble = parsePullSize(res.stdoutBuf)
      } catch (err) {
        const detail = `拉取失败：${(err as Error).message}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      if (preamble.bytes > MAX_PULL_BYTES) {
        const detail = `待拉取 ${fmt(preamble.bytes)} 超过上限 512MB，已拒绝（一次拉少一点）`
        pushLog(id, detail)
        return { ok: false, detail, bytes: preamble.bytes }
      }
      if (pullOpts.dryRun) {
        return {
          ok: true,
          bytes: preamble.bytes,
          detail: `试运行：将拉 ${paths.length} 条，约 ${fmt(preamble.bytes)}；被覆盖的本机文件先快照到 ~/.ocrc/pull-backup-<时间戳>/`,
        }
      }
      let tarBuf: Buffer
      try {
        tarBuf = gunzipCapped(preamble.gzip)
      } catch (err) {
        const detail = `解包失败（损坏或超过 512MB 上限）：${(err as Error).message}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      let extracted: ReturnType<typeof extractConfigTar>
      try {
        extracted = extractConfigTar(tarBuf, paths)
      } catch (err) {
        const detail = `解析远程机器 tar 失败：${(err as Error).message}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      // A pulled directory arrives whole: the ignore table applies to what lands
      // on the control side too, or `__pycache__` junk would ride back in.
      if (ignore.patterns.length > 0) {
        const kept = extracted.files.filter((f) => !ignore.matcher(f.rel))
        const dropped = extracted.files.length - kept.length
        if (dropped > 0) extracted.skipped.push({ name: `${dropped} 个被忽略表过滤`, type: 'ignored' })
        extracted.files = kept
      }
      if (extracted.files.length === 0) {
        const detail = '远程机器文件包里没有可落地的文件（全部被范围/安全性过滤拒绝）'
        pushLog(id, detail)
        return { ok: false, detail, skipped: extracted.skipped }
      }
      // Overwrites snapshot first: the pulled tree lands in the control side's
      // config dir — since 方案 A a plain directory (zero links, source-mapped
      // skills refused above and never landing here), no longer a git working
      // tree — so the ~/.ocrc/pull-backup snapshot is the only way back.
      const ts = new Date().toISOString().replace(/[:.]/g, '-')
      const backupRoot = join(opts.home ?? ocrcHome(), `pull-backup-${ts}`, instance.id)
      const backedUp: string[] = []
      const pulled: string[] = []
      for (const f of extracted.files) {
        const dest = join(local.dir, f.rel)
        if (existsSync(dest)) {
          const bak = join(backupRoot, f.rel)
          mkdirSync(dirname(bak), { recursive: true })
          copyFileSync(dest, bak)
          backedUp.push(f.rel)
        }
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, f.content)
        pulled.push(f.rel)
      }
      const skippedNote = extracted.skipped.length > 0 ? `；跳过 ${extracted.skipped.length} 个非普通文件/越界条目` : ''
      const backupNote = backedUp.length > 0 ? `，${backedUp.length} 个本机旧件快照在 ${backupRoot}` : ''
      const detail = `拉回 ${pulled.length} 个文件（约 ${fmt(preamble.bytes)}）${backupNote}${skippedNote}——落点在配置目录，commit 后成为正式声明`
      pushLog(id, detail)
      return { ok: true, detail, bytes: preamble.bytes, pulled, backedUp, backupRoot: backedUp.length > 0 ? backupRoot : undefined, skipped: extracted.skipped }
    },

    /** sync-auth（显式同步，核验修正规格 §2）：**一个 ssh 程序内**完成
     *  绑定 → 读凭据 → 代际复验 → 提交 → 写后读回 → 代际再核。绑定失败在
     *  任何变更之前拒绝（远端程序不消费载荷，零 POST）；不重连重发；提交后
     *  回执丢失或提交时发生代际变化 → 「结果不能确认」（unknown），绝不声称
     *  零写或已回滚。auth.json 白名单合并写已退役出本流程（共享文件不作写
     *  目标）；停机实例一律 refused +「启动目标实例后再同步」。 */
    async syncAuth(id: string): Promise<SyncAuthOutcome> {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      if (!local.authPresent) {
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail: `本机没有 ${local.authPath}——先在本机登录 provider（opencode auth login）` }
      }
      // ── 写入前校验（零 SSH 早拒绝）────────────────────────────────────
      // 坏 JSON 不外推原始字节；纯 OAuth/空集合不触发任何 ssh/引擎请求。
      const raw = readFileSync(local.authPath)
      let doc: unknown
      try {
        doc = JSON.parse(raw.toString('utf8'))
      } catch (err) {
        const detail = `控制端 auth.json 不是合法 JSON（${(err as Error).message}）——零写入拒绝；先修好本机文件再同步`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail }
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        const detail = '控制端 auth.json 顶层不是对象——零写入拒绝'
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail }
      }
      const entries = enginePushEntries(JSON.stringify(doc))
      if (entries.providers.length === 0) {
        const named = entries.skippedOauth.length ? `（跳过 oauth 类：${entries.skippedOauth.join('、')}）` : ''
        const detail = `控制端没有可推送的 api 凭据${named}——零写入拒绝（oauth 凭据不在同步面）`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail }
      }
      // 冻结元数据：本次提交载荷每 id 的 key 指纹（内存传递；不落盘不进日志）
      const pushedFp: Record<string, string> = {}
      for (const p of entries.providers) pushedFp[p.id] = fp12(p.key)
      const total = entries.providers.length
      const skippedNote = entries.skippedOauth.length ? `；跳过 oauth 类：${entries.skippedOauth.join('、')}` : ''
      // ── 绑定 + 提交 + 读回：同一远端程序、同一连接（零重连重发）──────
      let reply: SshResult
      try {
        // F1：同一 stdin 载荷里带上提交面——程序体 + 提交载荷都只经 ssh stdin。
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: 'sync',
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: false,
          providersJson: JSON.stringify({ providers: entries.providers }),
        })
        reply = await sshRunWithStdin(
          instance,
          run.command,
          run.payload,
          { timeoutMs: 45_000 },
        )
      } catch (err) {
        const detail = `凭据结果不能确认：连接异常（${(err as Error).message}）——提交结果未知，重跑 sync-auth 收口`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail }
      }
      const view = parseAuthSyncRun(reply.stdout)
      // 回执丢失（ssh 失败 / 程序未走完 / 输出无 RUN_DONE）→ 结果不能确认。
      if (reply.code !== 0 || !view.runDone) {
        const why = reply.code === 0 ? '远端程序未完成（无 RUN_DONE）' : `连接中断（exit ${reply.code ?? '?'}）`
        const detail = `凭据结果不能确认：${why}——提交结果未知，重跑 sync-auth 收口`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail }
      }
      // 绑定裁决：远端内嵌判定器 + 控制端同源判定器交叉核验。
      const bind = judgeBindConsistent(view, instance)
      if (!bind.ok) {
        const detail = `凭据未同步：目标绑定失败（${bind.reason}）——启动目标实例后再同步；本次未提交任何凭据`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail }
      }
      if (view.engine === 'no-password') {
        const detail = '凭据未同步：引擎在跑但取不到它的 API 密码（外部实例）——引擎凭据无法写入，绑定不可证实'
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail }
      }
      // 代际变化发生在提交时（远端 pre 复验拒绝）→ 结果不能确认。
      if (view.gen?.pre === false || view.gen?.pre === undefined) {
        const detail = '凭据结果不能确认：提交前代际复验未通过——提交未发生或结果未知，重跑 sync-auth 收口'
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail }
      }
      // ── 写后证据 → 六态判定 ──────────────────────────────────────────
      // (b) 的基准 = **提交之后**的控制端 auth.json（期间轮换 → (a)∧¬(b) → partial）
      const controlFp: Record<string, string> = {}
      try {
        for (const p of enginePushEntries(readFileSync(local.authPath, 'utf8')).providers) controlFp[p.id] = fp12(p.key)
      } catch { /* 控制端文件此刻读不出：(b) 按不等处理 → partial/unknown，不假 verified */ }
      const c = classifyAuthSync({ replies: view.replies, post: view, pushedFp, controlFp })
      rt(id).lastCred = { state: c.credentialState, at: Date.now() }
      // 持久化漂移词汇（三值，规格 §2：六态与 providerState 不进 store）
      const live = opts.store.get(instance.id) ?? instance
      opts.store.update(instance.id, {
        observed: { ...live.observed, auth: { sync: decideAuthSyncV2({ local: Object.entries(controlFp).map(([pid, fp]) => ({ id: pid, fp })), probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail } }).sync, at: Date.now() } },
      })

      let detail: string
      switch (c.credentialState) {
        case 'verified':
          detail = `凭据已验证 ${c.effective.length}/${total}（绑定同一实例同代际提交）；${c.notes.length ? `${c.notes.join('；')}；` : ''}指纹复核一致${skippedNote}`
          break
        case 'partial':
          detail = `凭据部分生效 ${c.effective.length}/${total}；${[...c.notes].join('；')}${skippedNote}`
          break
        case 'unknown':
          detail = `凭据状态不能确认：${[...c.notes].join('；') || '读回证据不可用'}——重跑 sync-auth 复核${skippedNote}`
          break
        default:
          detail = `凭据未同步：${c.notes.join('；') || '引擎侧未确认'}${skippedNote}`
      }
      pushLog(id, `sync-auth: ${detail}`)
      const ok = c.credentialState === 'verified'
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: entries.skippedOauth, detail, pushedFp }
    },

    /** verify-auth（只读复核，核验修正规格 §2）：**永远只读**——无推送、无
     *  文件写、无自动重试、无补推路径。入口先解析控制端期望：无效源端配置
     *  → refused，零 SSH、零引擎请求、零写。通过后走**同一个绑定运行程序**
     *  （mode=verify：绑定 + 凭据读回 + 定义面只读端点），绑定裁决由远端内嵌
     *  判定器与控制端同源判定器交叉核验；缺项/歧义/解析失败/换进程一律不
     *  触发任何写。 */
    async verifyAuth(id: string, vopts: { pushed?: Record<string, string> } = {}): Promise<SyncAuthOutcome & { provider: ProviderVerifyOutcome }> {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      // ── 控制端期望与基准全部先行解析（refused → 零 SSH / 零请求 / 零写）──
      const expectation = extractProviderExpectation(local)
      const controlFp: Record<string, string> = {}
      let controlProviders: Array<{ id: string; key: string }> = []
      if (local.authPresent) {
        try {
          controlProviders = enginePushEntries(readFileSync(local.authPath, 'utf8')).providers
          for (const p of controlProviders) controlFp[p.id] = fp12(p.key)
        } catch { /* 控制端此刻读不出：基准退化为 pushed */ }
      }
      const pushedFp = vopts.pushed && Object.keys(vopts.pushed).length > 0 ? { ...vopts.pushed } : controlFp
      const total = Object.keys(pushedFp).length
      const providerSkipped = (reason: string): ProviderVerifyOutcome => ({ state: 'unknown', checks: [], detail: reason })
      const refused = (detail: string, provider: ProviderVerifyOutcome): SyncAuthOutcome & { provider: ProviderVerifyOutcome } => ({
        ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail, provider,
      })
      if (expectation.state === 'refused') {
        return refused(`verify-auth：${expectation.refusedReason ?? '控制端期望不可公式化'}——零 SSH、零引擎请求、零写`, { state: 'refused', checks: [], detail: expectation.refusedReason ?? '定义面期望不可公式化' })
      }
      if (total === 0) {
        return refused('verify-auth：没有可核对的凭据基准（首连没有推送、控制端也没有 api 凭据）——零 SSH、零引擎请求、零写', providerSkipped('凭据基准缺失——定义面未核验'))
      }
      const hasProviders = expectation.state === 'ok'
      // ── 同一绑定运行程序（只读模式）：绑定 + 凭据 + 定义面 ───────────
      let reply: SshResult
      try {
        // F1：程序体走 ssh stdin（win32 CreateProcess 单 argv 32,767 上限）。
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: 'verify',
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: hasProviders,
          expected: hasProviders && expectation.model
            ? { pairs: [[expectation.model.providerID, expectation.model.modelID]], providerIds: expectation.providerKeys }
            : { pairs: [], providerIds: hasProviders ? expectation.providerKeys : [] },
        })
        reply = await sshRunWithStdin(instance, run.command, run.payload, { timeoutMs: 45_000 })
      } catch (err) {
        // pushLog 外层已带「verify-auth: 」前缀——detail 不再重复一遍（F2）。
        const detail = `连接远程机器失败（${(err as Error).message}）——读回不能确认`
        pushLog(id, `verify-auth: ${detail}`)
        rt(id).lastCred = { state: 'unknown', at: Date.now() }
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail, provider: providerSkipped('读回中断——定义面未核验') }
      }
      const view = parseAuthSyncRun(reply.stdout)
      if (reply.code !== 0 || !view.runDone) {
        // 同 F2：外层 pushLog 已带前缀，detail 内层不重复。
        const detail = `远端程序未完成（${reply.code === 0 ? '无 RUN_DONE' : `exit ${reply.code ?? '?'}`}）——读回不能确认`
        pushLog(id, `verify-auth: ${detail}`)
        rt(id).lastCred = { state: 'unknown', at: Date.now() }
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail, provider: providerSkipped('读回中断——定义面未核验') }
      }
      const bind = judgeBindConsistent(view, instance)
      const c = classifyAuthReadback({ view, bindOk: bind.ok, bindReason: bind.reason, baselineFp: pushedFp, controlFp })
      // ── 定义面（只在 verifyAuth 探测；n/a 零定义面请求）───────────────
      let provider: ProviderVerifyOutcome
      if (expectation.state === 'n/a') {
        provider = classifyProviderVerify({
          expectation,
          probe: { docs: [], providers: [], models: [], endpoints: [], envFail: [] },
          effectiveIds: c.effective,
          credentialIds: controlProviders.map((p) => p.id),
        })
      } else if (!bind.ok) {
        provider = providerSkipped(`目标绑定失败（${bind.reason}）——定义面未核验`)
      } else if (view.engine !== 'running') {
        provider = providerSkipped(view.engine === 'no-password' ? '引擎在跑但取不到它的 API 密码（外部实例）——定义面未核验' : '引擎状态不可用——定义面未核验')
      } else {
        provider = classifyProviderVerify({
          expectation,
          probe: view.probe,
          effectiveIds: c.effective,
          credentialIds: controlProviders.map((p) => p.id),
        })
      }
      rt(id).lastCred = { state: c.credentialState, providerState: provider.state, at: Date.now() }
      const live = opts.store.get(instance.id) ?? instance
      opts.store.update(instance.id, {
        observed: { ...live.observed, auth: { sync: decideAuthSyncV2({ local: controlProviders.map((p) => ({ id: p.id, fp: controlFp[p.id]! })).filter((x) => x.fp), probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail } }).sync, at: Date.now() } },
      })
      let detail: string
      switch (c.credentialState) {
        case 'verified':
          detail = `凭据已验证 ${c.effective.length}/${total}（绑定同一实例同代际只读复核）${c.notes.length ? `；${c.notes.join('；')}` : ''}`
          break
        case 'partial':
          detail = `凭据部分生效 ${c.effective.length}/${total}；${[...c.notes].join('；')}`
          break
        case 'refused':
          detail = `凭据未同步：${c.notes.join('；') || '绑定失败'}`
          break
        default:
          detail = `凭据状态不能确认：${c.notes.join('；') || '读回证据不可用'}`
      }
      pushLog(id, `verify-auth: ${detail}；定义面 ${provider.state}`)
      const ok = c.credentialState === 'verified'
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: [], detail, pushedFp, provider }
    },

    logs(id) {
      return rt(id).logs.slice(-LOG_CAP)
    },

    async peerLogs(id, logOpts = {}) {
      const instance = need(id)
      const lines = logOpts.lines && logOpts.lines > 0 ? Math.min(logOpts.lines, 400) : 40
      const r = await ssh(instance, buildPeerLogCommand(instance.appVersion, instance.instancePort, lines), 30_000)
      const parsed = parsePeerLogs(r.stdout)
      if (r.code !== 0) {
        return { ...parsed, ok: false, error: cleanSshNoise(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}` }
      }
      return { ...parsed, ok: true }
    },

    ensureAll() {
      for (const instance of opts.store.list()) {
        if (!instance.enabled) {
          setState(instance.id, 'disabled')
          continue
        }
        if (instance.restoreOnStart === false) {
          pushLog(instance.id, 'restoreOnStart 关：不自动拉起（R10 开关 ②）')
          continue
        }
        // Boot restore is background: the host must come up even when a
        // controlled host is unreachable (its own reconnect loop takes over).
        void manager.up(instance.id).catch((err: unknown) => {
          setState(instance.id, 'error', `自恢复失败：${(err as Error).message}`)
        })
      }
    },

    probeColdAll() {
      const now = Date.now()
      for (const instance of opts.store.list()) {
        if (!instance.enabled) continue
        if (!coldProbeDue(coldProbeAt.get(instance.id), now)) continue
        coldProbeAt.set(instance.id, now)
        // Fire-and-forget: the card turns from 未检查 to its measured state on
        // the next status read; a failure here is a state, not an exception.
        void manager.probe(instance.id).catch((err: unknown) => {
          setState(instance.id, 'error', `冷探测失败：${(err as Error).message}`)
        })
      }
    },

    dispose() {
      // Detached forwards belong to the machine, not to this process: `ocrc remote
      // down` is the only thing that stops them (a panel restart must not kill
      // tunnels someone still uses).
      if (!detachedForwards) {
        for (const id of runtimes.keys()) {
          const r = rt(id)
          r.stopping = true
          stopExternalMonitor(id)
          stopForward(id)
        }
      }
      for (const [port, proxy] of proxies) {
        void proxy.close().catch(() => { /* closing */ })
        proxies.delete(port)
      }
    },
  }

  return manager
}
