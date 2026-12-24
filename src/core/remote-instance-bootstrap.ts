import { resolveComponentSources } from './components.js'
import type { ComponentSourceResolution } from './components.js'
import { instanceIdFor, type RemoteInstance } from './remote-instance.js'
import type { InstancePlan, RemoteInstanceManager, SyncAuthOutcome } from './remote-instance-bridge.js'
import type { RemoteInstancesStore } from './remote-instances.js'

/**
 * One-command takeover: the seven existing steps, in the order they have to run.
 *
 * This is a **sequencer, not a new capability** — every step is the same manager
 * call the panel and the individual CLI commands make. Its job is the thing a
 * sequence of shell commands gets wrong: the record has to survive later runs
 * (`uiPassword`, pinned engine path, custom ports), and a warning step
 * (`sync-auth` on a machine with no `auth.json`) must not abort a bootstrap that
 * can still finish.
 *
 * It never touches an adopted engine: `apply`/`up` only own the instance under
 * `~/.ocrc`, and `plan` is read-only.
 */

export type BootstrapStepName = 'record' | 'plan' | 'apply' | 'sync-auth' | 'sync-config' | 'up' | 'verify-auth' | 'pairlink'
export type BootstrapStepStatus = 'ok' | 'warn' | 'failed' | 'skipped'

/** 就绪的唯一生产者是 verify-auth/bootstrap（核验修正规格 §4）：verified =
 *  凭据 verified ∧ 定义面 verified；unverified = 定义面 n/a（控制端未配置——
 *  「未比对」不粉饰）/ 部分 / 不能确认；refused = 被拒绝；n/a = 显式
 *  --no-sync-auth 与 dry-run 专属。`up`/pairlink/plan 不得自行计算 readiness。 */
export type BootstrapReady = 'verified' | 'unverified' | 'refused' | 'n/a'

export interface BootstrapStep {
  name: BootstrapStepName
  status: BootstrapStepStatus
  detail: string
  /** Fatal steps decide `ok`; warning steps print and continue. */
  fatal: boolean
}

export interface BootstrapRecordInput extends Partial<Omit<RemoteInstance, 'id'>> {
  /** Existing record to update. Without it the id is derived from host + user. */
  id?: string
  host?: string
}

export interface BootstrapOptions {
  components?: string[]
  /** §2.1（原 componentsFromPins 语义已变）：组件源读控制端 opencode.json(c) 的
   *  plugins 数组。apply 步骤里是致命语义；sync-config 步骤与 --dry-run 只提示。 */
  componentsFromConfig?: boolean
  /** Default true: push the control side's provider credentials. */
  syncAuth?: boolean
  /** Default true: merge the whitelisted config onto the peer. */
  syncConfig?: boolean
  /** Default true: ask the peer for a fresh pairing link. */
  pairlink?: boolean
  force?: boolean
  engineVersion?: string
  /** Only the local record merge + `plan`; nothing is written to the peer. */
  dryRun?: boolean
  /** Called after `plan`. Returning false stops before `apply`. */
  confirm?: (plan: InstancePlan) => boolean | Promise<boolean>
  onStep?: (step: BootstrapStep) => void
  onLog?: (line: string) => void
}

export interface BootstrapResult {
  ok: boolean
  id: string
  /** The merged record as persisted (or as it would be, for `--dry-run`). */
  record?: RemoteInstance
  plan?: InstancePlan
  steps: BootstrapStep[]
  link?: string
  expiresAt?: string
  url?: string
  dryRun: boolean
  /** True when `confirm` said no — a cancellation, not a failure. */
  cancelled?: boolean
  /** 凭据就绪（四值枚举，verify-auth 唯一生产）。`credentialNote` 是完成行的
   *  人读 clause：verified = `凭据已验证 N/N；Provider/默认模型定义已核验`；
   *  n/a（控制端未配置）= unverified + 「Provider/默认模型未比对——控制端未配
   *  置」；其余 = 原因。 */
  ready: BootstrapReady
  credentialNote: string
}

/** Drop `undefined` so a patch can never erase a stored field. */
function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/**
 * Merge the caller's explicit fields into the stored record — **never** a
 * fresh-record overwrite.
 *
 * `store.upsert` assigns its argument over the existing record, so an omitted
 * key passed as `undefined` (or a defaulted CLI flag) silently resets
 * `enginePath`, the ports and `uiPassword`. Bootstrap therefore sends only the
 * fields the user actually named; everything else stays as stored.
 */
export function mergeBootstrapRecord(store: RemoteInstancesStore, input: BootstrapRecordInput): RemoteInstance {
  const { id: inputId, ...fields } = input
  const explicit = defined(fields)
  const wantedId = inputId?.trim()
  const known = wantedId ? store.get(wantedId) : undefined
  const host = (typeof explicit.host === 'string' ? explicit.host.trim() : '') || known?.host
  if (!host) throw new Error('需要 host：给一个已存在的实例 id，或 --target/--host')
  const id = wantedId || instanceIdFor({ host, user: explicit.user ?? known?.user })
  const existing = known ?? store.get(id)

  // Password mode keeps the stored secret when the caller switched modes but
  // gave no new password; key mode still erases it (normalize does that too).
  if (explicit.sshAuth === 'password' && !explicit.sshPassword) {
    if (existing?.sshAuth !== 'password') {
      throw new Error('--ssh-auth password 需要密码：给 --ssh-password，或从终端/stdin 喂一行')
    }
    delete explicit.sshPassword
  }
  if (explicit.sshAuth === 'key') delete explicit.sshPassword

  return store.upsert({ ...explicit, host, id: existing?.id ?? id })
}

/** §2.1：bootstrap 的组件源解析（syncOnly 语义——不致命，收集提示）。
 *  `--dry-run` 用它出预演提示；真跑时喂给 sync-config 步骤。apply 步骤的致命
 *  语义由 manager.apply 自己的 strict 解析承担（installComponentsIfRequested）。 */
function componentSources(opts: BootstrapOptions): Promise<ComponentSourceResolution> {
  return resolveComponentSources({
    components: opts.components,
    componentsFromConfig: opts.componentsFromConfig,
    syncOnly: true,
  })
}

export async function bootstrapRemoteInstance(args: {
  store: RemoteInstancesStore
  manager: RemoteInstanceManager
  input: BootstrapRecordInput
  opts?: BootstrapOptions
}): Promise<BootstrapResult> {
  const { store, manager, input } = args
  const opts = args.opts ?? {}
  const dryRun = opts.dryRun === true
  const steps: BootstrapStep[] = []
  // 就绪出口单一化（规格 §6）：只有 verify-auth 能把它升到 verified；
  // 失败/取消路径如实停在 unverified，dry-run 与 --no-sync-auth 是 n/a。
  let ready: BootstrapReady = 'unverified'
  let credentialNote = 'bootstrap 未完成凭据承接'
  const record = (step: BootstrapStep): void => {
    steps.push(step)
    opts.onStep?.(step)
  }
  const skipped = (name: BootstrapStepName, fatal: boolean, detail: string): void => {
    record({ name, status: 'skipped', fatal, detail })
  }

  let merged: RemoteInstance
  try {
    merged = mergeBootstrapRecord(store, input)
    record({ name: 'record', status: 'ok', fatal: true, detail: `已登记 ${merged.id} → ${merged.host}:${merged.port}` })
  } catch (err) {
    record({ name: 'record', status: 'failed', fatal: true, detail: (err as Error).message })
    return { ok: false, id: input.id ?? '', steps, dryRun, ready, credentialNote }
  }
  const id = merged.id

  const skipRest = (from: BootstrapStepName, detail: string): void => {
    // 顺序（核验修正规格 §2）：apply → sync-config → up → sync-auth → verify-auth → pairlink——
    // sync-auth 只在 up 健康后的同一运行实例上执行（不预置、不复活 staged 写入口）。
    const order: BootstrapStepName[] = ['apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink']
    for (const name of order.slice(order.indexOf(from))) skipped(name, name === 'apply' || name === 'up', detail)
  }

  // ── plan ───────────────────────────────────────────────────────────────────
  let plan: InstancePlan
  try {
    plan = await manager.plan(id)
  } catch (err) {
    record({ name: 'plan', status: 'failed', fatal: true, detail: (err as Error).message })
    skipRest('apply', 'plan 失败，未执行')
    return { ok: false, id, record: merged, steps, dryRun, ready, credentialNote }
  }
  if (!plan.reachable) {
    record({ name: 'plan', status: 'failed', fatal: true, detail: plan.sshError?.trim() || '远程机器不可达' })
    skipRest('apply', '远程机器不可达，未执行')
    return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
  }
  record({ name: 'plan', status: 'ok', fatal: true, detail: `可达：${plan.target}（${plan.actions.length} 项动作）` })
  if (dryRun) {
    // §2.1 提示落点：bootstrap --dry-run 也把组件源分类的提示摆出来（不致命；
    // 取件失败在真跑的 apply 步骤会硬失败）。显式 --component 源在这里只准备不写对端。
    if (opts.componentsFromConfig || (opts.components?.length ?? 0) > 0) {
      try {
        const sources = await componentSources(opts)
        for (const note of sources.notes) opts.onLog?.(note)
        for (const f of sources.failures) opts.onLog?.(`第 ${f.index} 条 \`${f.raw}\` 取件失败：${f.message}（真跑 apply 时会硬失败）`)
      } catch (err) {
        opts.onLog?.(`组件源解析失败：${(err as Error).message}`)
      }
    }
    skipRest('apply', '--dry-run：试运行，未写远程机器')
    return { ok: true, id, record: merged, plan, steps, dryRun: true, ready: 'n/a', credentialNote: '试运行不承接凭据' }
  }

  if (opts.confirm) {
    // A confirm that throws (tty vanished mid-prompt) is a failed terminal, not
    // a cancellation — and never an exception escaping to the CLI, which would
    // read it as a usage mistake.
    let yes: boolean
    try {
      yes = await opts.confirm(plan)
    } catch (err) {
      record({ name: 'apply', status: 'failed', fatal: true, detail: `确认失败：${(err as Error).message}` })
      skipRest('sync-config', '确认失败')
      return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
    }
    if (!yes) {
      record({ name: 'apply', status: 'skipped', fatal: true, detail: '已取消（未写远程机器）' })
      skipRest('sync-config', '已取消')
      return { ok: false, id, record: merged, plan, steps, dryRun, cancelled: true, ready, credentialNote }
    }
  }

  // ── apply ──────────────────────────────────────────────────────────────────
  let applied: { ok: boolean; detail: string }
  try {
    applied = await manager.apply(id, {
      components: opts.components,
      componentsFromConfig: opts.componentsFromConfig,
      force: opts.force,
      engineVersion: opts.engineVersion,
      onLog: opts.onLog,
    })
  } catch (err) {
    applied = { ok: false, detail: (err as Error).message }
  }
  record({ name: 'apply', status: applied.ok ? 'ok' : 'failed', fatal: true, detail: applied.detail })
  if (!applied.ok) {
    skipRest('sync-config', 'apply 失败，未执行')
    return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
  }

  // ── sync-config（先落配置，再启动——引擎首启即装载同步后的配置）──────────
  if (opts.syncConfig === false) {
    skipped('sync-config', false, '按 --no-sync-config 跳过')
  } else {
    try {
      // §2.1：组件源在这里解析一次（syncOnly），连同显式 --component 一起喂给
      // sync-config——桥端就不再重复推导。
      const sources = await componentSources(opts)
      const config = await manager.syncConfig(id, { componentResolution: sources })
      record({ name: 'sync-config', status: config.ok ? 'ok' : 'warn', fatal: false, detail: config.detail })
    } catch (err) {
      record({ name: 'sync-config', status: 'warn', fatal: false, detail: (err as Error).message })
    }
  }

  // ── up ─────────────────────────────────────────────────────────────────────
  let up: { ok: boolean; detail: string }
  try {
    up = await manager.up(id)
  } catch (err) {
    up = { ok: false, detail: (err as Error).message }
  }
  record({ name: 'up', status: up.ok ? 'ok' : 'failed', fatal: true, detail: up.detail })
  if (!up.ok) {
    // 停机/新库不预置账号共享的 auth.json：sync-auth 直接 refused（非致命告警），
    // 保留 HTTP 健康状态与明确告警，pairlink 也不做。
    skipped('sync-auth', false, '实例没起来——同步凭据被拒绝（不预置共享 auth.json）')
    skipped('verify-auth', false, '实例没起来，无法承接凭据')
    skipped('pairlink', false, '实例没起来，配对链接未生成')
    return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
  }

  // ── sync-auth（up 健康后的显式同步；绑定成功才写，非致命）─────────────────
  /** 首连冻结的提交载荷指纹（内存传递给 verify-auth；不落盘）。 */
  let frozenFps: Record<string, string> | undefined
  if (opts.syncAuth === false) {
    skipped('sync-auth', false, '按 --no-sync-auth 跳过')
  } else {
    try {
      const auth: SyncAuthOutcome = await manager.syncAuth(id)
      // 步骤 mark 按 credentialState 分支——refused/unknown/partial/failed 都不是 ok。
      record({
        name: 'sync-auth',
        status: auth.credentialState === 'verified' ? 'ok' : 'warn',
        fatal: false,
        detail: auth.detail,
      })
      frozenFps = auth.pushedFp
    } catch (err) {
      record({ name: 'sync-auth', status: 'warn', fatal: false, detail: (err as Error).message })
    }
  }

  // ── verify-auth（只读复核）：非致命，ready 的唯一生产者 ──────────────────
  if (opts.syncAuth === false) {
    skipped('verify-auth', false, '按 --no-sync-auth 跳过')
    ready = 'n/a'
    credentialNote = '按 --no-sync-auth 跳过'
  } else {
    try {
      const v = await manager.verifyAuth(id, { pushed: frozenFps })
      // 就绪口径（核验修正规格 §4）：verified ⇔ 凭据 verified ∧ 定义面
      // verified——providerState n/a **必映射 unverified**（控制端什么都没配
      // 也是「未比对」，不粉饰）；refused 传染；其余 unverified。
      // 步骤 mark 与 ready **同源**（I4）。
      const providerState = v.provider?.state ?? 'unknown'
      if (v.credentialState === 'refused' || providerState === 'refused') {
        ready = 'refused'
        credentialNote = providerState === 'refused' && v.provider ? v.provider.detail : v.detail
      } else if (v.credentialState === 'verified' && providerState === 'verified') {
        ready = 'verified'
        credentialNote = `凭据已验证 ${v.effective.length}/${totalPushed(v, frozenFps)}；Provider/默认模型定义已核验`
      } else {
        ready = 'unverified'
        if (providerState === 'n/a') {
          credentialNote = `凭据已验证；Provider/默认模型未比对——控制端未配置`
        } else if (v.credentialState === 'verified' && providerState === 'partial') {
          const failedNamed = (v.provider?.checks ?? []).filter((c2) => !c2.ok).map((c2) => `${c2.id}（${c2.reason ?? ''}）`).slice(0, 3).join('、')
          credentialNote = `凭据已验证；Provider/默认模型：partial——${failedNamed || '定义面未通过'}`
        } else {
          credentialNote = v.credentialState === 'verified'
            ? `凭据已验证；Provider/默认模型：${providerState}——定义面证据不可得`
            : v.detail
        }
      }
      record({
        name: 'verify-auth',
        status: ready === 'verified' ? 'ok' : 'warn',
        fatal: false,
        detail: v.detail,
      })
    } catch (err) {
      record({ name: 'verify-auth', status: 'warn', fatal: false, detail: (err as Error).message })
      ready = 'unverified'
      credentialNote = (err as Error).message
    }
  }

  // ── pairlink ───────────────────────────────────────────────────────────────
  let link: string | undefined
  let expiresAt: string | undefined
  let url: string | undefined
  if (opts.pairlink === false) {
    skipped('pairlink', false, '按 --no-pairlink 跳过')
  } else {
    try {
      const pair = await manager.pairLink(id)
      if (pair.ok && pair.link) {
        link = pair.link
        expiresAt = pair.expiresAt
        record({ name: 'pairlink', status: 'ok', fatal: false, detail: pair.detail })
      } else {
        record({ name: 'pairlink', status: 'warn', fatal: false, detail: pair.detail })
      }
      url = pair.url
    } catch (err) {
      record({ name: 'pairlink', status: 'warn', fatal: false, detail: (err as Error).message })
    }
  }

  return { ok: true, id, record: store.get(id) ?? merged, plan, steps, link, expiresAt, url, dryRun, ready, credentialNote }
}

/** verified 完成行的 N/N 分母：首连推送的条目数（优先冻结基准，退回核对结果）。 */
function totalPushed(v: SyncAuthOutcome, frozen: Record<string, string> | undefined): number {
  return frozen ? Object.keys(frozen).length : v.effective.length
}
