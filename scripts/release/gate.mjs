#!/usr/bin/env node
/**
 * ocrc 发布门禁（只读）——ocrc-release.yml 的 gate 作业与各写入作业的再授权都调它。
 *
 * 职责：用 GitHub 服务端元数据把"这次请求能不能进入写入"判成明确的 allow/deny，
 * 拒绝一切不明事实；产品内容一律取自显式 S，可信脚本/策略取自固化 D。本模块自身
 * 只读（GET），不 checkout、不写远端、不产出工件。
 *
 * 事实清单（全部经 API 实时取回，不信事件载荷与 run-name）：
 *   入口    workflow id + 完整路径、push 事件（手动事件一律拒绝）、成功终态、本仓与头仓、
 *           原始 actor 数字 ID
 *   候选    精确 tag、无同名 branch 歧义、解引用至唯一 S 且 S == 入口 run head_sha
 *           （唯一例外：annotated tag 的 head_sha 是不可变 tag 对象本身）
 *   基线    S 可从受保护 main 达到、在接管基线之后、同一实际 main-push ci.yml run 的
 *           test (20)/(24) 均由 GitHub Actions App 15368 上报成功（不借同名 PR 检查）
 *   策略    .github/ocrc-release-policy.json（严格 schema；production/smoke 关闭即拒绝，
 *           身份/基线未配置即关闭，不能由上游输入打开）
 *   降级    npm latest 与镜像分支扩展版都必须小于候选
 *
 * 错误语义：404 = 确凿不存在；权限/网络/限流等其它 API 错误 = unknown，拒绝并点名，
 * 绝不冒充 404，也绝不悄悄回落到手动入口。
 *
 * 用法：
 *   node scripts/release/gate.mjs --event-file "$GITHUB_EVENT_PATH" --out verdict.json
 *       [--expect-d <sha>] [--repo owner/name]
 *   node scripts/release/gate.mjs --reauthorize --mode production --tag v0.27.0 \
 *       --expect-s <sha> --expect-d <sha> --repo owner/name
 *
 * 凭据：只用环境里的 GITHUB_TOKEN/GH_TOKEN（env 传值，绝不拼进 URL、绝不打印）。
 * npm registry 取数不带任何凭据。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { checkVersionSync, REF_ABSENT, REF_FOUND, REF_UNKNOWN } from './candidate.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  judgeDPinned,
  judgeNoDowngrade,
  judgeRefState,
  judgeTagPin,
  modeForCandidate,
  mirrorRefFor,
  MIRROR_REF_ALLOWLIST,
  parseStableVersion,
} from './candidate.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const POLICY_REL = resolve(HERE, '../../.github/ocrc-release-policy.json')

// ---------------------------------------------------------------------------
// 策略解析：严格 schema（键集合、类型逐一校验；多一个键、错一个类型都不放行）
// ---------------------------------------------------------------------------

export const POLICY_SCHEMA_ID = 'ocrc-release-policy/1'

/**
 * 解析并严格校验策略文本。schema 版本不匹配 / 未知键 / 类型错 → 抛错（fail closed）。
 * @param {string} text
 */
export function parsePolicy(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new Error(`policy: not valid JSON (${e.message})`)
  }
  strictObject(raw, ['schema', 'production', 'smoke', 'identity', 'baseline'], 'policy')
  if (raw.schema !== POLICY_SCHEMA_ID) {
    throw new Error(`policy: schema ${JSON.stringify(raw.schema)} != ${JSON.stringify(POLICY_SCHEMA_ID)}`)
  }
  for (const k of ['production', 'smoke']) {
    if (typeof raw[k] !== 'boolean') throw new Error(`policy.${k} must be a boolean`)
  }
  strictObject(
    raw.identity,
    ['repository', 'entry_workflow_path', 'allowed_actor_ids'],
    'policy.identity',
  )
  if (typeof raw.identity.repository !== 'string') throw new Error('policy.identity.repository must be a string')
  if (typeof raw.identity.entry_workflow_path !== 'string') {
    throw new Error('policy.identity.entry_workflow_path must be a string')
  }
  if (!Array.isArray(raw.identity.allowed_actor_ids) || !raw.identity.allowed_actor_ids.every((n) => Number.isInteger(n) && n > 0)) {
    throw new Error('policy.identity.allowed_actor_ids must be an array of positive integer user ids')
  }
  strictObject(
    raw.baseline,
    ['default_branch', 'takeover_commit', 'ci_app_id', 'ci_check_names', 'npm_package', 'extension_id'],
    'policy.baseline',
  )
  if (typeof raw.baseline.default_branch !== 'string' || raw.baseline.default_branch.length === 0) {
    throw new Error('policy.baseline.default_branch must be a non-empty string')
  }
  if (typeof raw.baseline.takeover_commit !== 'string') throw new Error('policy.baseline.takeover_commit must be a string')
  if (!Number.isInteger(raw.baseline.ci_app_id) || raw.baseline.ci_app_id <= 0) {
    throw new Error('policy.baseline.ci_app_id must be a positive integer')
  }
  if (!Array.isArray(raw.baseline.ci_check_names) || !raw.baseline.ci_check_names.every((s) => typeof s === 'string' && s.length > 0)) {
    throw new Error('policy.baseline.ci_check_names must be an array of non-empty strings')
  }
  for (const k of ['npm_package', 'extension_id']) {
    if (typeof raw.baseline[k] !== 'string' || raw.baseline[k].length === 0) {
      throw new Error(`policy.baseline.${k} must be a non-empty string`)
    }
  }
  return raw
}

function strictObject(obj, keys, where) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where} must be an object`)
  for (const k of Object.keys(obj)) {
    if (!keys.includes(k)) throw new Error(`${where}: unexpected key ${JSON.stringify(k)}`)
  }
  for (const k of keys) {
    if (!(k in obj)) throw new Error(`${where}: missing key ${JSON.stringify(k)}`)
  }
}

/** 身份配置完成 = actor 允许清单非空（空清单 = 未完成，保持关闭）。 */
export function identityConfigured(policy) {
  return policy.identity.allowed_actor_ids.length > 0 && policy.identity.repository.length > 0
}

/** 基线配置完成 = 接管基线是 40 位十六进制 commit。 */
export function baselineConfigured(policy) {
  return /^[0-9a-f]{40}$/.test(policy.baseline.takeover_commit)
}

/**
 * 策略允许该模式写入吗？两个布尔开关之外，身份与基线任一未配置都保持关闭。
 * 上游输入（事件、标签名、run 名）在这里没有任何开关作用——策略只认这份仓内文件。
 * @returns {{allowed: boolean, reasons: string[], policy: object}}
 */
export function judgePolicy(text, mode) {
  let policy
  try {
    policy = parsePolicy(text)
  } catch (e) {
    return { allowed: false, reasons: [`policy: ${e.message}`], policy: null }
  }
  const reasons = []
  const flag = mode === 'smoke' ? policy.smoke : mode === 'production' ? policy.production : null
  if (flag === null) reasons.push(`policy: unknown release mode ${JSON.stringify(mode)}`)
  else if (flag !== true) reasons.push(`policy: ${mode} lane is closed (policy ${mode}=false)`)
  if (!identityConfigured(policy)) {
    reasons.push('policy: identity not configured (allowed_actor_ids empty) — lane stays closed')
  }
  if (!baselineConfigured(policy)) {
    reasons.push('policy: baseline not configured (takeover_commit empty) — lane stays closed')
  }
  return { allowed: reasons.length === 0, reasons, policy }
}

// ---------------------------------------------------------------------------
// 入口 run 事实（服务端取回的 run 对象）
// ---------------------------------------------------------------------------

/**
 * 入口 run 事实。契约：入口只由推标签触发——手动事件（workflow_dispatch 等）一律拒绝。
 * @param {object} run  GET /repos/{o}/{r}/actions/runs/{id} 的返回
 * @param {{workflowId: number|null, path: string, repoFullName: string}} expected
 */
export function judgeEntryRun(run, expected) {
  const reasons = []
  if (!run || typeof run !== 'object') return { ok: false, reasons: ['entry: run unknown'], run: null }
  if (typeof run.id !== 'number') reasons.push('entry: run id unknown')
  if (run.workflow_id !== expected.workflowId) {
    reasons.push(`entry: run workflow_id ${JSON.stringify(run.workflow_id)} != resolved entry id ${JSON.stringify(expected.workflowId)}`)
  }
  if (run.path !== expected.path) {
    reasons.push(`entry: run path ${JSON.stringify(run.path)} != ${JSON.stringify(expected.path)}`)
  }
  if (run.event !== 'push') {
    reasons.push(`entry: run event ${JSON.stringify(run.event)} is not a push event (the entry is tag-push only; manual events are refused)`)
  }
  if (run.conclusion !== 'success') {
    reasons.push(`entry: run conclusion ${JSON.stringify(run.conclusion)} is not success`)
  }
  const thisRepo = expected.repoFullName
  const headRepo = run.head_repository?.full_name
  if (headRepo !== thisRepo) {
    reasons.push(`entry: head repository ${JSON.stringify(headRepo)} != this repository ${JSON.stringify(thisRepo)} (fork or cross-repo run)`)
  }
  const actorId = run.triggering_actor?.id
  if (!Number.isInteger(actorId)) reasons.push('entry: original actor numeric id unknown')
  if (run.head_branch == null || run.head_branch === '') {
    reasons.push('entry: candidate tag name (run head_branch) missing — head ref data insufficient')
  }
  if (typeof run.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(run.head_sha)) {
    reasons.push('entry: upstream run head_sha unknown — head ref data insufficient')
  }
  return { ok: reasons.length === 0, reasons, run }
}

/**
 * 写前对现行策略的核对：从受保护默认分支**当前**内容读取策略（不是冻结 D 里的旧副本），
 * 确认相同发布身份与模式下该车道仍被允许；关开关、移除授权、策略不可读/身份变更即停。
 * D 仍是可信代码与 provenance 基准，这里只取现行策略文本，不改成 live main SHA。
 * @param {{liveText: string|null, liveReason?: string, dPolicy: object|null, mode: string}} p
 * @returns {{ok: boolean, reasons: string[], live: object|null}}
 */
export function judgeLivePolicy({ liveText, liveReason, dPolicy, mode }) {
  if (typeof liveText !== 'string' || liveText.length === 0) {
    return { ok: false, reasons: [`live policy: unreadable from the protected default branch (${liveReason ?? 'unknown'}) — refusing`], live: null }
  }
  let live
  try {
    live = parsePolicy(liveText)
  } catch (e) {
    return { ok: false, reasons: [`live policy: not valid strict-schema policy (${e?.message ?? e}) — refusing`], live: null }
  }
  const reasons = []
  const flag = mode === 'smoke' ? live.smoke : live.production
  if (flag !== true) reasons.push(`live policy: ${JSON.stringify(mode)} lane is closed — writes stopped`)
  if (!identityConfigured(live)) reasons.push('live policy: identity not configured (authorization removed?) — refusing')
  if (!baselineConfigured(live)) reasons.push('live policy: baseline not configured — refusing')
  if (dPolicy) {
    if (live.identity.repository !== dPolicy.identity.repository || live.identity.entry_workflow_path !== dPolicy.identity.entry_workflow_path) {
      reasons.push('live policy: release identity changed vs the frozen-D policy — refusing')
    }
    if (live.baseline.default_branch !== dPolicy.baseline.default_branch) {
      reasons.push('live policy: baseline default branch changed — refusing')
    }
  }
  return { ok: reasons.length === 0, reasons, live }
}

// ---------------------------------------------------------------------------
// 下游 run 事实：D = ocrc-release run 触发时固化的 GITHUB_SHA，以服务端 head_sha 对账
// ---------------------------------------------------------------------------

/**
 * 固化 D 的核对：下游 run 必须是本仓默认分支上的 ocrc-release workflow_run，且其服务端
 * head_sha 逐字节等于触发时固化的 GITHUB_SHA。实时 main tip 在这里没有任何地位——
 * main 在触发之后移动不影响 D，也不允许用实时 main ref 顶替固化值。
 * @param {object|null} run  gatherDownstreamRun 的结果
 * @param {{expectedD: string|null, repoFullName: string|null, defaultBranch?: string|null}} expected
 */
export function judgeDownstreamRun(run, expected = {}) {
  const reasons = []
  const RELEASE_PATH = '.github/workflows/ocrc-release.yml'
  if (!run || typeof run !== 'object' || run.known !== true) {
    return {
      ok: false,
      reasons: [`D: downstream ocrc-release run not fetched from the server (${run?.reason ?? 'unknown'}) — the frozen D is unverified`],
      run: null,
    }
  }
  if (!expected.expectedD) reasons.push('D: the frozen GITHUB_SHA was not supplied')
  if (typeof run.headSha !== 'string' || !/^[0-9a-f]{40}$/.test(run.headSha)) {
    reasons.push('D: downstream run head_sha unknown')
  } else if (expected.expectedD && run.headSha !== expected.expectedD) {
    reasons.push(`D: downstream run head_sha ${run.headSha} != the frozen GITHUB_SHA ${expected.expectedD}`)
  }
  if (run.event !== 'workflow_run') {
    reasons.push(`D: downstream run event is ${JSON.stringify(run.event)}, not workflow_run`)
  }
  if (run.path !== RELEASE_PATH) {
    reasons.push(`D: downstream run path ${JSON.stringify(run.path)} is not ${RELEASE_PATH}`)
  }
  if (expected.repoFullName && run.repositoryName !== expected.repoFullName) {
    reasons.push(`D: downstream run repository ${JSON.stringify(run.repositoryName)} != ${JSON.stringify(expected.repoFullName)}`)
  }
  if (expected.defaultBranch && run.headBranch != null && run.headBranch !== expected.defaultBranch) {
    reasons.push(`D: downstream run head_branch ${JSON.stringify(run.headBranch)} is not the default branch ${JSON.stringify(expected.defaultBranch)}`)
  }
  return { ok: reasons.length === 0, reasons, run }
}

/** 服务端取回下游 ocrc-release run 本体（失败 = unknown，由 judgeDownstreamRun 拒绝）。 */
export async function gatherDownstreamRun({ repo, token, runId, fetchImpl = ghFetch }) {
  try {
    const r = await jsonOrThrow(await fetchImpl(`/repos/${repo}/actions/runs/${runId}`, { token }), 'downstream run')
    return {
      known: true,
      runId: r.id ?? null,
      headSha: r.head_sha ?? null,
      event: r.event ?? null,
      path: r.path ?? null,
      headBranch: r.head_branch ?? null,
      repositoryName: r.repository?.full_name ?? null,
    }
  } catch (e) {
    return { known: false, headSha: null, event: null, path: null, headBranch: null, repositoryName: null, reason: `${e?.message ?? e}` }
  }
}

// ---------------------------------------------------------------------------
// CI 来源事实：绑定到同一个经服务端核实的具体 ci.yml push/main run 及其已完成 attempt。
//
// 真实 API 形状（2026-12-26 只读核对 run 51817534509）：
//   · GET commits/<S>/check-runs 的 c.check_suite 只有 { id }——head_branch/head_sha 是
//     幻影字段，不许读；
//   · check-run 本体有顶层 head_sha，但 head_branch 为 null——同样不可依赖；
//   · 同名检查（publish / mirror / bundle…）挂在其它 suite、其它 App 上，只有"经该 run 的
//     jobs[].check_run_url 逐个取回并对账"才能排除。
// 绑定链：run（path=ci.yml、event=push、head_branch=默认分支、head_sha=S、completed/success）
//   → 该 run 最新已完成 attempt 的 jobs（filter=latest）
//   → 每个 test (20)/(24) job 的 check_run_url 取回 check-run（name/head_sha/app.id/status/
//      conclusion 对账）
//   → 两检查同一 check_suite.id，且 suite 详情（head_sha=S、head_branch=默认分支、app.id）
//      服务端核实。任一环缺失/失败/错位都不能通过。
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   runs: {known: boolean, truncated?: boolean, runs?: Array<{id: number, path: string|null,
 *          event: string|null, headBranch: string|null, headSha: string|null, status: string|null,
 *          conclusion: string|null}>},
 *   jobs: {known: boolean, truncated?: boolean, reason?: string,
 *          jobs?: Array<{id: number, name: string, status: string|null, conclusion: string|null,
 *                        checkRunUrl: string|null}>},
 *   checks: {known: boolean, reason?: string,
 *            byUrl?: Record<string, {id: number|null, name: string|null, headSha: string|null,
 *                                    status: string|null, conclusion: string|null,
 *                                    appId: number|null, suiteId: number|null}>},
 *   suite: {known: boolean, reason?: string,
 *           id?: number|null, headSha?: string|null, headBranch?: string|null,
 *           appId?: number|null, status?: string|null, conclusion?: string|null},
 * }} evidence
 * @param {{ciPath: string, defaultBranch: string, appId: number, checkNames: string[]}} p
 * @param {string|null} s
 */
export function judgeCiSource(evidence, p, s) {
  const reasons = []
  if (!s) reasons.push('ci: S unknown')
  if (!evidence.runs?.known) {
    reasons.push(`ci: workflow-run listing for S is unavailable (API error, permission, or rate limit) — refusing instead of assuming no run`)
    return { ok: false, reasons, run: null, matched: [] }
  }
  if (evidence.runs.truncated) reasons.push('ci: run listing truncated at 100 — facts incomplete, refusing')
  const runs = evidence.runs.runs ?? []
  // ① 具体且唯一的 main-push ci.yml run：path 精确、event=push、head_branch=默认分支、
  //    head_sha=S；已完成且成功——所有匹配都必须成功（不允许在多个 run 里挑好的那个）。
  const matches = runs.filter(
    (r) => r.event === 'push' && r.headBranch === p.defaultBranch && r.headSha === s && r.path === p.ciPath,
  )
  if (matches.length === 0) {
    reasons.push(`ci: no completed push-event ${p.ciPath} run on ${p.defaultBranch} at S (PR runs and same-name checks do not count)`)
    return { ok: false, reasons, run: null, matched: [] }
  }
  const notSuccess = matches.filter((r) => r.status !== 'completed' || r.conclusion !== 'success')
  if (notSuccess.length > 0) {
    reasons.push(`ci: ${notSuccess.length} of ${matches.length} main-push ci.yml run(s) at S is not completed/success (${notSuccess.map((r) => `#${r.id}:${r.status}/${r.conclusion}`).join(', ')})`)
  }
  const run = matches.reduce((a, b) => (a.id > b.id ? a : b))
  // ② 该 run 最新已完成 attempt 的 jobs：两个精确名的 job 都成功且带 check_run_url。
  if (!evidence.jobs?.known) {
    reasons.push(`ci: jobs of run #${run.id} unavailable (API error: ${evidence.jobs?.reason ?? 'unknown'}) — refusing, not treating the attempt as passed`)
  } else {
    if (evidence.jobs.truncated) reasons.push('ci: job listing truncated at 100 — facts incomplete, refusing')
    const jobs = evidence.jobs.jobs ?? []
    const wanted = p.checkNames.slice()
    for (const name of wanted) {
      const hits = jobs.filter((j) => j.name === name)
      if (hits.length === 0) {
        reasons.push(`ci: run #${run.id} has no job ${JSON.stringify(name)} on its latest attempt`)
        continue
      }
      if (hits.length > 1) {
        reasons.push(`ci: run #${run.id} has ${hits.length} jobs named ${JSON.stringify(name)} — ambiguous attempt/job layout, refusing`)
        continue
      }
      const job = hits[0]
      if (job.status !== 'completed' || job.conclusion !== 'success') {
        reasons.push(`ci: job ${JSON.stringify(name)} of run #${run.id} is ${job.status}/${job.conclusion}, not completed/success`)
      }
      if (!job.checkRunUrl) {
        reasons.push(`ci: job ${JSON.stringify(name)} of run #${run.id} carries no check_run_url — cannot reconcile with a check-run`)
      }
    }
    // ③ 逐个 job 的 check_run_url 取回 check-run 对账：name / head_sha=S / app.id=15368 /
    //    completed / success，且 url 与 job 的 checkRunUrl 严格对应。
    if (!evidence.checks?.known) {
      reasons.push(`ci: check-run reconciliation for run #${run.id} unavailable (API error: ${evidence.checks?.reason ?? 'unknown'}) — refusing`)
    } else {
      const byUrl = evidence.checks.byUrl ?? {}
      const suiteIds = []
      for (const name of wanted) {
        const job = jobs.find((j) => j.name === name)
        const cr = job?.checkRunUrl ? byUrl[job.checkRunUrl] : undefined
        if (!cr) {
          reasons.push(`ci: the check-run behind ${JSON.stringify(name)} (${job?.checkRunUrl ?? 'no url'}) could not be fetched and verified`)
          continue
        }
        if (cr.name !== name) reasons.push(`ci: check-run ${cr.id} is named ${JSON.stringify(cr.name)}, expected ${JSON.stringify(name)}`)
        if (cr.headSha !== s) reasons.push(`ci: check-run ${cr.id} is on head ${cr.headSha}, expected S`)
        if (cr.appId !== p.appId) {
          reasons.push(`ci: check-run ${cr.id} was reported by app ${cr.appId}, expected ${p.appId} (GitHub Actions)`)
        }
        if (cr.status !== 'completed' || cr.conclusion !== 'success') {
          reasons.push(`ci: check-run ${cr.id} is ${cr.status}/${cr.conclusion}, not completed/success`)
        }
        if (cr.suiteId == null) reasons.push(`ci: check-run ${cr.id} carries no check_suite id — cannot bind to a suite`)
        else suiteIds.push(cr.suiteId)
      }
      // ④ 两检查同一 suite，且 suite 详情经服务端核实（head_sha=S、默认分支、GitHub Actions App）。
      const distinct = [...new Set(suiteIds.map((x) => JSON.stringify(x)))]
      if (suiteIds.length === wanted.length && distinct.length > 1) {
        reasons.push(`ci: the two checks came from different suites: ${distinct.join(' vs ')}`)
      }
      const suiteId = suiteIds[0] ?? null
      if (suiteId != null) {
        if (!evidence.suite?.known) {
          reasons.push(`ci: check-suite ${suiteId} detail unavailable (API error: ${evidence.suite?.reason ?? 'unknown'}) — the suite itself is unverified`)
        } else {
          const su = evidence.suite
          if (su.id !== suiteId) reasons.push(`ci: fetched suite ${su.id} does not match the checks' suite ${suiteId}`)
          if (su.headSha !== s) reasons.push(`ci: check-suite ${suiteId} is on head ${su.headSha}, expected S`)
          if (su.headBranch !== p.defaultBranch) {
            reasons.push(`ci: check-suite ${suiteId} is on branch ${JSON.stringify(su.headBranch)}, expected ${JSON.stringify(p.defaultBranch)} (same-named PR/other-workflow checks do not count)`)
          }
          if (su.appId !== p.appId) reasons.push(`ci: check-suite ${suiteId} belongs to app ${su.appId}, expected ${p.appId}`)
          if (su.status !== 'completed' || su.conclusion !== 'success') {
            reasons.push(`ci: check-suite ${suiteId} is ${su.status}/${su.conclusion}, not completed/success`)
          }
        }
      }
    }
  }
  return { ok: reasons.length === 0, reasons, run, matched: [] }
}

/**
 * 从服务端收集 CI 证据（对应 attempt 的 jobs、每个 job 的 check-run、suite 详情）。
 * 任何取数失败都降级为 known:false + 原因，由 judgeCiSource 拒绝；绝不静默放行。
 */
export async function gatherCiEvidence({ repo, token, s, ciPath, defaultBranch, checkNames, fetchImpl = ghFetch }) {
  const evidence = {
    runs: { known: false, truncated: false, runs: [] },
    jobs: { known: false, truncated: false, reason: 'not gathered', jobs: [] },
    checks: { known: false, reason: 'not gathered', byUrl: {} },
    suite: { known: false, reason: 'not gathered' },
  }
  if (!s) return evidence
  try {
    const page = await jsonOrThrow(await fetchImpl(`/repos/${repo}/actions/runs?head_sha=${s}&per_page=100`, { token }), 'workflow runs at S')
    const runs = (page.workflow_runs ?? []).map((r) => ({
      id: r.id,
      event: r.event,
      headBranch: r.head_branch,
      headSha: r.head_sha,
      path: r.path,
      status: r.status,
      conclusion: r.conclusion,
    }))
    evidence.runs = { known: true, truncated: (page.total_count ?? 0) > runs.length, runs }
  } catch (e) {
    evidence.runs = { known: false, truncated: false, runs: [], reason: `${e?.message ?? e}` }
    return evidence
  }
  const matches = evidence.runs.runs.filter(
    (r) => r.event === 'push' && r.headBranch === defaultBranch && r.headSha === s && r.path === ciPath,
  )
  if (matches.length === 0) return evidence
  const run = matches.reduce((a, b) => (a.id > b.id ? a : b))
  try {
    const page = await jsonOrThrow(
      await fetchImpl(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, { token }),
      `jobs of run ${run.id}`,
    )
    const jobs = (page.jobs ?? []).map((j) => ({
      id: j.id,
      name: j.name,
      status: j.status,
      conclusion: j.conclusion,
      checkRunUrl: j.check_run_url ?? null,
    }))
    evidence.jobs = { known: true, truncated: (page.total_count ?? 0) > jobs.length, jobs }
  } catch (e) {
    evidence.jobs = { known: false, truncated: false, reason: `${e?.message ?? e}`, jobs: [] }
    return evidence
  }
  // 逐个 wanted job 的 check_run_url 取回 check-run 本体（真实形状：check_suite 只有 id；
  // 顶层有 head_sha；head_branch 为 null 不可依赖）。
  const byUrl = {}
  let checksOk = true
  let checksReason = null
  let firstSuiteId = null
  for (const name of checkNames) {
    const job = evidence.jobs.jobs.find((j) => j.name === name)
    if (!job?.checkRunUrl) continue
    try {
      const res = await fetchImpl(job.checkRunUrl.replace('https://api.github.com', ''), { token })
      const cr = await jsonOrThrow(res, `check-run of ${name}`)
      const suiteId = cr.check_suite?.id ?? null
      if (suiteId != null && firstSuiteId == null) firstSuiteId = suiteId
      byUrl[job.checkRunUrl] = {
        id: cr.id ?? null,
        name: cr.name ?? null,
        headSha: cr.head_sha ?? null,
        status: cr.status ?? null,
        conclusion: cr.conclusion ?? null,
        appId: cr.app?.id ?? null,
        suiteId,
      }
    } catch (e) {
      checksOk = false
      checksReason = `${name}: ${e?.message ?? e}`
    }
  }
  evidence.checks = { known: checksOk, reason: checksReason, byUrl }
  // suite 详情（真实形状：head_branch=main、head_sha=S、app.id、status/conclusion）
  if (firstSuiteId != null) {
    try {
      const res = await fetchImpl(`/repos/${repo}/check-suites/${firstSuiteId}`, { token })
      const su = await jsonOrThrow(res, `check-suite ${firstSuiteId}`)
      evidence.suite = {
        known: true,
        id: su.id ?? null,
        headSha: su.head_sha ?? null,
        headBranch: su.head_branch ?? null,
        appId: su.app?.id ?? null,
        status: su.status ?? null,
        conclusion: su.conclusion ?? null,
      }
    } catch (e) {
      evidence.suite = { known: false, reason: `${e?.message ?? e}` }
    }
  }
  return evidence
}

// ---------------------------------------------------------------------------
// 顶层判定：把所有判定的理由汇成一份 allow/deny（拒绝不明事实 = 任一未知即 deny）
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   mode: 'production'|'smoke'|null,
 *   candidateTag: string|null,
 *   version: string|null,
 *   entry: {ok: boolean, reasons: string[], run: object|null},
 *   refs: {ok: boolean, reasons: string[]},
 *   tagPin: {ok: boolean, reasons: string[]},
 *   dPin: {ok: boolean, reasons: string[]},
 *   reachability: {ok: boolean, reasons: string[]},   // production only
 *   baseline: {ok: boolean, reasons: string[]},       // production only
 *   ci: {ok: boolean, reasons: string[]},             // production only
 *   downgrade: {ok: boolean, reasons: string[]},
 *   versionSync: {ok: boolean, reasons: string[]},
 *   policy: {allowed: boolean, reasons: string[], policy: object|null},
 * }} judgments
 * @returns {{allowed: boolean, mode: string|null, reasons: string[], writeTargets: object}}
 */
export function judgeGate(judgments) {
  const reasons = []
  const mode = judgments.mode
  if (mode === null) reasons.push('candidate: not a stable vX.Y.Z tag and not the literal smoke tag')
  for (const key of ['entry', 'refs', 'tagPin', 'dPin', 'downstream', 'downgrade', 'versionSync']) {
    const j = judgments[key]
    if (!j?.ok) reasons.push(...(j?.reasons ?? [`gate: ${key} unknown`]))
  }
  // production-only 判定只对 production 模式生效；smoke 模式明确不需要它们。
  if (mode === 'production') {
    for (const key of ['reachability', 'baseline', 'ci']) {
      const j = judgments[key]
      if (!j?.ok) reasons.push(...(j?.reasons ?? [`gate: ${key} unknown`]))
    }
  }
  const policyAllowed = judgments.policy?.allowed === true
  if (!policyAllowed) reasons.push(...(judgments.policy?.reasons ?? ['gate: policy unknown']))
  const allowed = mode !== null && policyAllowed && reasons.length === 0
  return {
    allowed,
    mode,
    reasons,
    // 各写入目标的许可由模式 + 总判定决定；隔离路径在这里就被挡在正式目标之外。
    writeTargets: writeTargetsFor(mode, allowed),
  }
}

function writeTargetsFor(mode, allowed) {
  return {
    npm: allowed === true && mode === 'production',
    releaseFixed: allowed === true && mode === 'production',
    latestChannel: allowed === true && mode === 'production',
    mirror: allowed === true && (mode === 'production' ? mirrorRefFor('production') : mode === 'smoke' ? mirrorRefFor('smoke') : null),
  }
}

/**
 * 冒烟隔离的结构断言：smoke 模式的写入目标里不允许出现任何正式目标。
 * （tests 与 gate 输出审计共用。）
 */
export function assertSmokeIsolation(writeTargets) {
  const leaks = []
  if (writeTargets.npm) leaks.push('npm')
  if (writeTargets.releaseFixed) leaks.push('release-fixed')
  if (writeTargets.latestChannel) leaks.push('latest-channel')
  if (writeTargets.mirror === mirrorRefFor('production')) leaks.push('production mirror ref')
  return { ok: leaks.length === 0, leaks }
}

// ---------------------------------------------------------------------------
// GitHub API 事实收集（只读 GET；凭据只走 env；失败=不明事实）
// ---------------------------------------------------------------------------

function ghFetch(path, { token, raw = false } = {}) {
  const url = `https://api.github.com${path}`
  const headers = {
    'user-agent': 'ocrc-release-gate',
    'x-github-api-version': '2022-11-28',
    accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
  }
  if (token) headers.authorization = `Bearer ${token}`
  return retry(() => fetch(url, { headers }))
}

async function retry(fn, attempts = 3) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fn()
      if (res.status >= 500 || res.status === 429) {
        last = new Error(`HTTP ${res.status}`)
        await sleep(1000 * (i + 1))
        continue
      }
      return res
    } catch (e) {
      last = e
      await sleep(1000 * (i + 1))
    }
  }
  throw last ?? new Error('request failed')
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function jsonOrThrow(res, what) {
  const text = await res.text()
  let body = null
  try {
    body = text.length > 0 ? JSON.parse(text) : null
  } catch {
    body = { raw: text.slice(0, 200) }
  }
  if (!res.ok) {
    const err = new Error(`${what}: HTTP ${res.status}`)
    err.status = res.status
    err.body = body
    throw err
  }
  return body
}

/**
 * 收集一份完整事实对象。任何取数失败都会记成 { known: false } 并给出 reasons，
 * 由 judge 层 fail closed；这里不做任何本地豁免。
 */
export async function gatherFacts({ repo, token, runId, thisRunId = null, fetchImpl = ghFetch }) {
  const facts = { repo, runId, defaults: null, entry: { known: false, run: null, reasons: [] } }

  // ① 仓库；实时默认分支头只作信息性记录（绝不顶替固化的 D）
  const repoRes = await fetchImpl(`/repos/${repo}`, { token })
  const repoJson = await jsonOrThrow(repoRes, 'repo')
  facts.defaults = { defaultBranch: repoJson.default_branch ?? null, fullName: repoJson.full_name ?? null }

  try {
    const dRes = await fetchImpl(`/repos/${repo}/git/ref/heads/${encodeURIComponent(facts.defaults.defaultBranch ?? '')}`, { token })
    const dJson = await jsonOrThrow(dRes, 'default branch ref')
    facts.liveDefaultHead = dJson?.object?.sha ?? null
  } catch {
    facts.liveDefaultHead = null
  }

  // ② 下游 ocrc-release run 本体：固化 D 的服务端对账依据（无 thisRunId = 未核对 → 拒绝）
  facts.downstream = thisRunId
    ? await gatherDownstreamRun({ repo, token, runId: thisRunId, fetchImpl })
    : { known: false, headSha: null, event: null, path: null, headBranch: null, repositoryName: null, reason: 'no downstream run id supplied' }

  // ③ 入口 run 与入口 workflow id（按路径解析，拒绝路径伪造）
  const runRes = await fetchImpl(`/repos/${repo}/actions/runs/${runId}`, { token })
  const runJson = await jsonOrThrow(runRes, 'entry run')
  facts.entry.run = runJson
  facts.entry.known = true
  const wfRes = await fetchImpl(`/repos/${repo}/actions/workflows`, { token })
  const wfJson = await jsonOrThrow(wfRes, 'workflows list')
  const entryPath = '.github/workflows/ocrc-release-request.yml'
  const wf = (wfJson.workflows ?? []).find((w) => w.path === entryPath)
  facts.entryWorkflow = wf ? { known: true, id: wf.id, path: wf.path, state: wf.state } : { known: false, id: null, path: entryPath, state: null }

  // ③ 候选 ref 三件套。404 是确凿的"不存在"；权限/网络/限流等其它错误一律记 unknown，
  //    绝不冒充 404（宁可拒绝也不把"查不到"说成"不存在"）。
  const candidate = runJson.head_branch ?? null
  facts.candidate = candidate
  let tagState = REF_UNKNOWN
  let tagRefSha = null
  let tagObjectType = null
  let peeledS = null
  const refNotes = []
  try {
    const tagRes = await fetchImpl(`/repos/${repo}/git/ref/tags/${encodeURIComponent(candidate ?? '')}`, { token })
    if (tagRes.status === 404) {
      tagState = REF_ABSENT
    } else {
      const tagJson = await jsonOrThrow(tagRes, 'tag ref')
      tagState = REF_FOUND
      tagRefSha = tagJson?.object?.sha ?? null
      if (tagRefSha) {
        const objRes = await fetchImpl(`/repos/${repo}/git/tags/${tagRefSha}`, { token })
        if (objRes.status === 404) {
          // 轻量 tag：ref 直接指 commit
          tagObjectType = 'commit'
          peeledS = tagRefSha
        } else {
          const objJson = await jsonOrThrow(objRes, 'tag object')
          tagObjectType = objJson?.object?.type ?? null
          peeledS = objJson?.object?.type === 'commit' ? objJson.object.sha : objJson?.object?.sha ?? null
          if (objJson?.object?.type === 'tag') {
            // 嵌套 annotated tag：继续解一层
            const innerRes = await fetchImpl(`/repos/${repo}/git/tags/${objJson.object.sha}`, { token })
            const innerJson = await jsonOrThrow(innerRes, 'nested tag object')
            if (innerJson?.object?.type === 'commit') peeledS = innerJson.object.sha
          }
        }
      }
    }
  } catch (e) {
    tagState = REF_UNKNOWN
    refNotes.push(`tag ref lookup error: ${e?.message ?? e}`)
  }
  facts.tag = { state: tagState, tagRefSha, tagObjectType, peeledS }
  let branchState = REF_UNKNOWN
  let branchHeadSha = null
  try {
    const bRes = await fetchImpl(`/repos/${repo}/git/ref/heads/${encodeURIComponent(candidate ?? '')}`, { token })
    if (bRes.status === 404) {
      branchState = REF_ABSENT
    } else {
      const bJson = await jsonOrThrow(bRes, 'same-name branch ref')
      branchState = REF_FOUND
      branchHeadSha = bJson?.object?.sha ?? null
    }
  } catch (e) {
    branchState = REF_UNKNOWN
    refNotes.push(`same-name branch lookup error: ${e?.message ?? e}`)
  }
  facts.sameNameBranch = { state: branchState, branchHeadSha }
  facts.refNotes = refNotes
  // S 的 commit 本体存在且完整（唯一完整源码）；取不到就如实说取不到，不假装它不存在
  if (facts.tag?.peeledS) {
    try {
      const cRes = await fetchImpl(`/repos/${repo}/commits/${facts.tag.peeledS}`, { token })
      const cJson = await jsonOrThrow(cRes, 'commit S')
      facts.commitS = { known: true, sha: cJson.sha, treeSha: cJson.commit?.tree?.sha ?? null }
    } catch (e) {
      facts.commitS = { known: false, sha: null, treeSha: null, error: `${e?.message ?? e}` }
    }
  } else {
    facts.commitS = { known: false, sha: null, treeSha: null, error: null }
  }

  // ④ production 基线事实：可达性 + 接管基线之后 + CI 来源
  facts.compareMain = { known: false, status: null, aheadBy: null, behindBy: null }
  facts.compareBaseline = { known: false, status: null, aheadBy: null, behindBy: null }
  facts.ci = null
  return facts
}

/** 补齐 production 模式的重事实（compare / CI 证据链）。失败记 unknown，不抛。 */
export async function gatherProductionFacts(facts, { repo, token, policy, fetchImpl = ghFetch }) {
  const s = facts.tag?.peeledS
  const base = policy?.baseline?.default_branch ?? facts.defaults?.defaultBranch
  try {
    const cmp = await jsonOrThrow(await fetchImpl(`/repos/${repo}/compare/${encodeURIComponent(base ?? '')}...${s}`, { token }), 'compare main...S')
    facts.compareMain = { known: true, status: cmp.status, aheadBy: cmp.ahead_by, behindBy: cmp.behind_by }
  } catch (e) {
    facts.compareMain = { known: false, status: null, aheadBy: null, behindBy: null, error: `${e}` }
  }
  const takeover = policy?.baseline?.takeover_commit
  if (takeover && /^[0-9a-f]{40}$/.test(takeover)) {
    try {
      const cmp = await jsonOrThrow(await fetchImpl(`/repos/${repo}/compare/${takeover}...${s}`, { token }), 'compare takeover...S')
      facts.compareBaseline = { known: true, status: cmp.status, aheadBy: cmp.ahead_by, behindBy: cmp.behind_by }
    } catch (e) {
      facts.compareBaseline = { known: false, status: null, aheadBy: null, behindBy: null, error: `${e}` }
    }
  } else {
    facts.compareBaseline = { known: false, status: null, aheadBy: null, behindBy: null }
  }
  facts.ci = await gatherCiEvidence({
    repo,
    token,
    s,
    ciPath: '.github/workflows/ci.yml',
    defaultBranch: base ?? 'main',
    checkNames: policy?.baseline?.ci_check_names ?? ['test (20)', 'test (24)'],
    fetchImpl,
  })
}

/**
 * 从 ref S 取回四份清单做六点同步校验（gate 与 build 双重保险；S 是 tag，可指任何 commit）。
 * 未知/取数失败 = 不明事实 → 拒绝。
 */
export async function gatherVersionSync({ repo, token, ref, fetchImpl = ghFetch }) {
  async function readPkg(path) {
    const res = await fetchImpl(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, { token, raw: true })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return JSON.parse(await res.text())
  }
  const versions = { rootPkg: null, rootLock: null, rootLockPkg: null, extPkg: null, extLock: null, extLockPkg: null }
  const why = []
  try {
    const pkg = await readPkg('package.json')
    versions.rootPkg = typeof pkg.version === 'string' ? pkg.version : null
  } catch (e) {
    why.push(`could not read package.json at S (${e?.message ?? e})`)
  }
  try {
    const lock = await readPkg('package-lock.json')
    versions.rootLock = typeof lock.version === 'string' ? lock.version : null
    versions.rootLockPkg = typeof lock.packages?.['']?.version === 'string' ? lock.packages[''].version : null
  } catch (e) {
    why.push(`could not read package-lock.json at S (${e?.message ?? e})`)
  }
  try {
    const pkg = await readPkg('extensions/ocrc/package.json')
    versions.extPkg = typeof pkg.version === 'string' ? pkg.version : null
  } catch (e) {
    why.push(`could not read extensions/ocrc/package.json at S (${e?.message ?? e})`)
  }
  try {
    const lock = await readPkg('extensions/ocrc/package-lock.json')
    versions.extLock = typeof lock.version === 'string' ? lock.version : null
    versions.extLockPkg = typeof lock.packages?.['']?.version === 'string' ? lock.packages[''].version : null
  } catch (e) {
    why.push(`could not read extensions/ocrc/package-lock.json at S (${e?.message ?? e})`)
  }
  const sync = checkVersionSync(versions)
  return why.length > 0 ? { ...sync, ok: false, reasons: [...sync.reasons, ...why.map((w) => `six-point sync: ${w}`)] } : sync
}

/** npm registry 只读取数：不带凭据。失败 → unknown。 */
export async function registryFetch(path) {
  return retry(() => fetch(`https://registry.npmjs.org${path}`, { headers: { accept: 'application/json' } }))
}

export async function gatherRegistryFacts({ packageName, registryFetchImpl = registryFetch }) {
  try {
    const res = await registryFetchImpl(`/${encodeURIComponent(packageName).replace('%2F', '%2f')}`)
    if (res.status === 404) return { known: true, latest: null, versions: [] }
    const doc = await jsonOrThrow(res, 'npm registry')
    const latest = doc?.['dist-tags']?.latest ?? null
    return { known: true, latest, versions: Object.keys(doc?.versions ?? {}) }
  } catch (e) {
    return { known: false, latest: null, versions: [], error: `${e}` }
  }
}

/**
 * 镜像分支根清单（降级参照）。子树根 = 安装根：现网 #ocrc 分支（如 88a148e…）的根
 * package.json 就是 ocrc <version> / panel.id ocrc，嵌套路径 extensions/ocrc/… 是 404。
 *
 * 语义（绝不把"坏/查不到"当"未发布"，也绝不把错误身份的清单当有效发布）：
 *   · 镜像 ref 本体 404 → 真未发布 → known:true, absent:true, version:null（无降级约束）
 *   · ref 存在但根 package.json 404 / 坏 JSON / 无版本 / name != 扩展 id（比如误推了整仓
 *     的 CLI 清单 @bd7pil/ocrc）→ known:false（拒绝）
 *   · 其它 API 错误（权限/网络/限流）→ known:false（拒绝）
 */
export async function gatherMirrorVersion({ repo, token, ref, expectId = 'ocrc', fetchImpl = ghFetch }) {
  const branchName = String(ref ?? '').replace(/^refs\/heads\//, '')
  let refExists = null
  try {
    const r = await fetchImpl(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branchName)}`, { token })
    if (r.status === 404) {
      refExists = false
    } else {
      await jsonOrThrow(r, `mirror ref ${ref}`)
      refExists = true
    }
  } catch (e) {
    return { known: false, absent: false, version: null, name: null, reason: `mirror ref ${ref} lookup failed (${e?.message ?? e})` }
  }
  if (!refExists) return { known: true, absent: true, version: null, name: null, reason: `mirror branch ${ref} does not exist yet` }
  try {
    const res = await fetchImpl(`/repos/${repo}/contents/package.json?ref=${encodeURIComponent(ref)}`, { token, raw: true })
    if (res.status === 404) {
      return { known: false, absent: false, version: null, name: null, reason: `mirror branch ${ref} exists but has no root package.json — a broken or misconfigured mirror is not "unpublished"` }
    }
    if (!res.ok) {
      return { known: false, absent: false, version: null, name: null, reason: `mirror root package.json read failed (HTTP ${res.status})` }
    }
    let pkg
    try {
      pkg = JSON.parse(await res.text())
    } catch (e) {
      return { known: false, absent: false, version: null, name: null, reason: `mirror root package.json is not valid JSON (${e?.message ?? e})` }
    }
    const version = typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : null
    if (!version) {
      return { known: false, absent: false, version: null, name: null, reason: `mirror root package.json has no readable version` }
    }
    const name = typeof pkg.name === 'string' ? pkg.name : null
    if (name !== expectId) {
      return { known: false, absent: false, version: null, name, reason: `mirror root manifest is ${JSON.stringify(name)}, not the ${JSON.stringify(expectId)} extension — a whole-repo or foreign root is not a published extension` }
    }
    return { known: true, absent: false, version, name, reason: 'mirror root manifest read' }
  } catch (e) {
    return { known: false, absent: false, version: null, name: null, reason: `mirror root package.json read failed (${e?.message ?? e})` }
  }
}

// ---------------------------------------------------------------------------
// 组装判定（给 CLI 与测试共用的中间层）
// ---------------------------------------------------------------------------

/**
 * 从已收集的事实 + 策略文本得出完整判定。
 * @returns 判定对象（allowed / mode / tag / version / S / D / reasons / writeTargets / facts 摘要）
 */
export function judgeFacts({ facts, policyText, expectD } = {}) {
  const candidate = facts.candidate
  const mode = modeForCandidate(candidate)
  facts.mode = mode
  // 稳定候选版本：production 来自 vX.Y.Z 标签名；smoke 标签不带版本，从**已验 S 清单**
  // （六点一致的 versionSync，见 gatherVersionSync）取——使 SDK 验包、构建与镜像读回在
  // 冒烟车道也有具体候选版本可校验；取不到（清单不一致/未收集）即拒绝。
  const version =
    mode === 'production'
      ? parseStableVersion(candidate)
      : facts.versionSync?.ok === true
        ? facts.versionSync.version ?? null
        : null
  const policyResult = judgePolicy(policyText, mode)

  const entryExpected = {
    workflowId: facts.entryWorkflow?.known ? facts.entryWorkflow.id : null,
    path: '.github/workflows/ocrc-release-request.yml',
    repoFullName: facts.defaults?.fullName ?? null,
  }
  const entry = judgeEntryRun(facts.entry.run, entryExpected)
  // actor 允许清单：配置了就必须命中（未配置 = 关闭，由 policy 判定说明）
  if (policyResult.policy && identityConfigured(policyResult.policy) && entry.run?.triggering_actor?.id) {
    const allow = policyResult.policy.identity.allowed_actor_ids
    if (!allow.includes(entry.run.triggering_actor.id)) {
      entry.ok = false
      entry.reasons.push(`entry: actor ${entry.run.triggering_actor.id} is not in policy.identity.allowed_actor_ids`)
    }
  }

  const refs = judgeRefState({
    candidate,
    mode,
    tagState: facts.tag?.state ?? REF_UNKNOWN,
    tagRefSha: facts.tag?.tagRefSha ?? null,
    tagObjectType: facts.tag?.tagObjectType ?? null,
    peeledS: facts.tag?.peeledS ?? null,
    branchState: facts.sameNameBranch?.state ?? REF_UNKNOWN,
    branchHeadSha: facts.sameNameBranch?.branchHeadSha ?? null,
    notes: facts.refNotes ?? [],
  })
  const tagPin = judgeTagPin({
    s: facts.tag?.peeledS ?? null,
    runHeadSha: facts.entry.run?.head_sha ?? null,
    tagRefSha: facts.tag?.tagRefSha ?? null,
    tagObjectType: facts.tag?.tagObjectType ?? null,
  })
  // D = 下游 ocrc-release run 触发时固化的 GITHUB_SHA，以服务端 head_sha 对账；
  // 实时 main tip（facts.liveDefaultHead）只是信息性记录，绝不顶替 D。
  const downstream = judgeDownstreamRun(facts.downstream, {
    expectedD: expectD ?? null,
    repoFullName: facts.defaults?.fullName ?? null,
  })
  const dPin = judgeDPinned({ expectedD: expectD ?? null, actualD: facts.downstream?.headSha ?? null })
  if (facts.commitS?.known !== true) {
    refs.ok = false
    refs.reasons.push(
      facts.commitS?.error
        ? `ref: commit S could not be fetched as a complete source tree (API error: ${facts.commitS.error})`
        : 'ref: commit S could not be fetched as a complete source tree',
    )
  }

  const downgrade =
    mode === 'production'
      ? judgeNoDowngrade({
          candidateVersion: version,
          npmKnown: facts.registry?.known === true,
          npmLatest: facts.registry?.latest ?? null,
          extMirrorKnown: facts.extMirror?.known === true,
          extMirrorVersion: facts.extMirror?.version ?? null,
          extMirrorReason: facts.extMirror?.reason ?? null,
        })
      : { ok: true, reasons: [] } // 冒烟车道没有公开发布，无降级语义

  let reachability = { ok: true, reasons: [] }
  let baseline = { ok: true, reasons: [] }
  let ci = { ok: true, reasons: [] }
  if (mode === 'production') {
    reachability = { ok: false, reasons: [] }
    if (facts.compareMain?.known !== true) reachability.reasons.push('baseline: compare main...S unknown')
    else if (facts.compareMain.status !== 'behind' && facts.compareMain.status !== 'identical') {
      reachability.reasons.push(`baseline: S is ${facts.compareMain.status} of the protected default branch — not reachable from it`)
    }
    baseline = { ok: false, reasons: [] }
    if (facts.compareBaseline?.known !== true) baseline.reasons.push('baseline: compare takeover...S unknown')
    else if (facts.compareBaseline.status !== 'ahead') {
      baseline.reasons.push(`baseline: S is ${facts.compareBaseline.status} of the takeover baseline — must be strictly after it`)
    }
    const bp = policyResult.policy?.baseline
    if (!bp) {
      ci = { ok: false, reasons: ['ci: policy baseline missing'], run: null, matched: [] }
    } else {
      ci = judgeCiSource(facts.ci ?? { runs: { known: false }, jobs: { known: false }, checks: { known: false }, suite: { known: false } }, {
        ciPath: '.github/workflows/ci.yml',
        defaultBranch: bp.default_branch,
        appId: bp.ci_app_id,
        checkNames: bp.ci_check_names,
      }, facts.tag?.peeledS ?? null)
    }
  }

  const versionSync = { ok: false, reasons: ['gate: manifest versions not evaluated (checked at S by the build job)'] }
  if (facts.versionSync) Object.assign(versionSync, facts.versionSync)

  const verdict = judgeGate({
    mode,
    candidateTag: candidate,
    version,
    entry,
    refs,
    tagPin,
    dPin,
    downstream,
    reachability,
    baseline,
    ci,
    downgrade,
    versionSync,
    policy: policyResult,
  })
  return { verdict, version, entry, refs, tagPin, dPin, downstream, reachability, baseline, ci, downgrade, versionSync, policyResult }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : null
}

async function main() {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''
  const eventFile = argValue('--event-file')
  const outPath = argValue('--out')
  const expectD = argValue('--expect-d')
  const reauthorize = process.argv.includes('--reauthorize')

  const policyText = readFileSync(POLICY_REL, 'utf8')

  if (reauthorize) {
    // 写入作业的写前再验（在取得任何公开写能力之前）：策略仍允许 + 本地可信检出 ==
    // 固化 D + 服务端复核不可变 tag 仍钉 S + 不降级（npm latest 与镜像分支实测）。
    const mode = argValue('--mode')
    const tag = argValue('--tag')
    const s = argValue('--expect-s')
    const d = argValue('--expect-d')
    const checkoutDir = argValue('--checkout-dir')
    const repo = argValue('--repo')
    const reasons = []
    const policy = judgePolicy(policyText, mode)
    if (!policy.allowed) reasons.push(...policy.reasons)
    if (!repo) reasons.push('reauthorize: repo unknown')

    // 本地可信检出必须正是固化 D
    if (checkoutDir) {
      const { execFileSync } = await import('node:child_process')
      let head = null
      try {
        head = execFileSync('git', ['-C', checkoutDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      } catch (e) {
        reasons.push(`reauthorize: trusted checkout unreadable (${e?.message ?? e})`)
      }
      if (head && head !== d) reasons.push(`reauthorize: trusted checkout is at ${head}, expected the fixed D ${d}`)
    } else {
      reasons.push('reauthorize: --checkout-dir missing (cannot prove the trusted scripts are the fixed D)')
    }

    // 服务端复核：tag 仍解引用到 S（不可变 tag 在写前再验一次）；live 默认分支头也取回记录
    let serverS = null
    let serverTagRefSha = null
    let serverTagObjectType = null
    let liveD = null
    if (repo) {
      try {
        const ref = await jsonOrThrow(await ghFetch(`/repos/${repo}/git/ref/tags/${encodeURIComponent(tag ?? '')}`, { token }), 'tag ref')
        const tagSha = ref?.object?.sha ?? null
        serverTagRefSha = tagSha
        serverS = tagSha
        if (tagSha) {
          const obj = await ghFetch(`/repos/${repo}/git/tags/${tagSha}`, { token })
          if (obj.status === 404) {
            serverTagObjectType = 'commit'
          } else {
            const objJson = await jsonOrThrow(obj, 'tag object')
            serverTagObjectType = objJson?.object?.type ?? null
            // 与 gatherFacts 完全一致的解引用：commit → 对象 sha；嵌套 tag → 再解一层
            serverS = objJson?.object?.type === 'commit' ? objJson.object.sha : objJson?.object?.sha ?? null
            if (objJson?.object?.type === 'tag') {
              const inner = await ghFetch(`/repos/${repo}/git/tags/${objJson.object.sha}`, { token })
              if (inner.status === 200) {
                const innerJson = await jsonOrThrow(inner, 'nested tag object')
                if (innerJson?.object?.type === 'commit') serverS = innerJson.object.sha
              }
            }
          }
        }
      } catch (e) {
        reasons.push(`reauthorize: tag ${JSON.stringify(tag)} unreadable on the server (${e?.message ?? e})`)
      }
      try {
        const bRef = await jsonOrThrow(
          await ghFetch(`/repos/${repo}/git/ref/heads/${encodeURIComponent(policy.policy?.baseline?.default_branch ?? 'main')}`, { token }),
          'default branch ref',
        )
        liveD = bRef?.object?.sha ?? null
      } catch (e) {
        reasons.push(`reauthorize: default branch head unreadable (${e?.message ?? e})`)
      }
    }
    const tagPin = judgeTagPin({ s, runHeadSha: serverS, tagRefSha: serverTagRefSha, tagObjectType: serverTagObjectType })
    if (!tagPin.ok) reasons.push(...tagPin.reasons.map((r) => `reauthorize: ${r}`))
    const modeOfTag = modeForCandidate(tag ?? '')
    if (modeOfTag !== mode) reasons.push(`reauthorize: tag ${JSON.stringify(tag)} does not match mode ${JSON.stringify(mode)}`)
    if (mode === 'production' && s !== d) reasons.push(`reauthorize: production writes require D == S (D=${d}, S=${s})`)

    // 写前核对**现行**策略：从受保护默认分支当前内容读取（非冻结 D 的旧副本）。
    // 关开关、移除授权、策略不可读/身份变更即停；D 仍是可信代码与 provenance 基准。
    const liveBranch = argValue('--live-default-branch')
    if (!liveBranch) {
      reasons.push('reauthorize: --live-default-branch missing — the CURRENT policy on the protected default branch was not verified')
    } else if (repo) {
      try {
        const liveRes = await ghFetch(
          `/repos/${repo}/contents/.github/ocrc-release-policy.json?ref=${encodeURIComponent(liveBranch)}`,
          { token, raw: true },
        )
        if (!liveRes.ok) {
          reasons.push(`reauthorize: live policy unreadable from ${liveBranch} (HTTP ${liveRes.status}) — refusing`)
        } else {
          const liveText = await liveRes.text()
          const lj = judgeLivePolicy({ liveText, dPolicy: policy.policy, mode })
          if (!lj.ok) reasons.push(...lj.reasons.map((r) => `reauthorize: ${r}`))
        }
      } catch (e) {
        reasons.push(`reauthorize: live policy fetch failed (${e?.message ?? e}) — refusing`)
      }
    }
    // 不降级：npm latest 与镜像分支扩展版由本命令自己实测（失败=unknown=拒绝）。
    // 仅 production 有公开发布，才有降级语义；冒烟只写隔离分支。
    const bp = policy.policy?.baseline
    const mirrorRef = mode ? mirrorRefFor(mode) : null
    if (!mirrorRef || !MIRROR_REF_ALLOWLIST.includes(mirrorRef)) {
      reasons.push(`reauthorize: mirror target ${JSON.stringify(mirrorRef)} is not in the allowlist`)
    }
    if (mode === 'production') {
      const registry = await gatherRegistryFacts({ packageName: bp?.npm_package ?? '' })
      const extMirror = await gatherMirrorVersion({ repo, token, ref: mirrorRef, expectId: bp?.extension_id ?? 'ocrc' })
      const downgrade = judgeNoDowngrade({
        candidateVersion: parseStableVersion(tag ?? ''),
        npmKnown: registry.known,
        npmLatest: registry.latest,
        extMirrorKnown: extMirror.known,
        extMirrorVersion: extMirror.version,
      })
      if (!downgrade.ok) reasons.push(...downgrade.reasons)
    }

    writeVerdict(outPath, { allowed: reasons.length === 0, reasons, mode, tag, s, d, serverS, liveD, mirrorRef })
    if (reasons.length > 0) {
      for (const r of reasons) console.error(`DENY: ${r}`)
      process.exit(1)
    }
    console.log(`ALLOW reauthorize mode=${mode} tag=${tag} S=${serverS} D=${d}`)
    return
  }

  if (!eventFile) {
    console.error('usage: gate.mjs --event-file <path> [--out <path>] [--expect-d <sha>] [--this-run-id <id>] [--repo owner/name]')
    process.exit(2)
  }
  const event = JSON.parse(readFileSync(eventFile, 'utf8'))
  const runId = event?.workflow_run?.id
  const repo = argValue('--repo') ?? event?.repository?.full_name
  const thisRunId = Number(argValue('--this-run-id') ?? process.env.GITHUB_RUN_ID ?? '')
  if (!Number.isInteger(runId) || !repo) {
    console.error('gate: event payload has no workflow_run.id / repository.full_name')
    process.exit(2)
  }

  const facts = await gatherFacts({ repo, token, runId, thisRunId: Number.isInteger(thisRunId) ? thisRunId : null })
  facts.mode = modeForCandidate(facts.candidate)
  if (facts.mode === 'production') {
    const policyParsed = parsePolicy(policyText)
    await gatherProductionFacts(facts, { repo, token, policy: policyParsed })
  }
  facts.registry = await gatherRegistryFacts({ packageName: parsePolicy(policyText).baseline.npm_package })
  facts.extMirror = await gatherMirrorVersion({
    repo,
    token,
    ref: mirrorRefFor(facts.mode ?? 'production'),
    expectId: parsePolicy(policyText).baseline.extension_id,
  })
  if (facts.tag?.peeledS) {
    facts.versionSync = await gatherVersionSync({ repo, token, ref: facts.tag.peeledS })
  }

  const judged = judgeFacts({ facts, policyText, expectD })
  const v = judged.verdict
  writeVerdict(outPath, {
    allowed: v.allowed,
    mode: v.mode,
    tag: facts.candidate,
    version: judged.version ?? null,
    s: facts.tag?.peeledS ?? null,
    d: expectD ?? null,
    defaultBranchHead: facts.liveDefaultHead ?? null,
    actorId: judged.entry.run?.triggering_actor?.id ?? null,
    entryWorkflowId: facts.entryWorkflow?.known ? facts.entryWorkflow.id : null,
    reasons: v.reasons,
    writeTargets: v.writeTargets,
    ci: judged.ci,
    downgrade: judged.downgrade,
  })
  if (!v.allowed) {
    for (const r of v.reasons) console.error(`DENY: ${r}`)
    process.exit(1)
  }
  console.log(`ALLOW mode=${v.mode} tag=${facts.candidate} S=${facts.tag?.peeledS} D=${expectD}`)
}

function writeVerdict(outPath, verdict) {
  const line = JSON.stringify(verdict, null, 2)
  if (outPath) writeFileSync(outPath, `${line}\n`)
  process.stdout.write(`${line}\n`)
}

const invokedAsMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedAsMain) {
  main().catch((e) => {
    console.error(`gate: ${e?.stack ?? e}`)
    process.exit(2)
  })
}
