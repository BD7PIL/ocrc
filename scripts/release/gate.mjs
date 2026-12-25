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
import { REF_ABSENT, REF_FOUND, REF_UNKNOWN } from './candidate.mjs'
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

// ---------------------------------------------------------------------------
// CI 来源事实：同一实际 main-push ci.yml run，两个检查都由 GitHub Actions App 上报成功
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   checkRuns: Array<{name: string, conclusion: string|null, appId: number|null,
 *                     suiteId: number|null, suiteHeadBranch: string|null, suiteHeadSha: string|null}>,
 *   ciRuns: Array<{id: number, event: string, headBranch: string|null, headSha: string|null,
 *                  path: string|null, conclusion: string|null}>,
 *   ciPath: string,
 *   defaultBranch: string,
 *   appId: number,
 *   checkNames: string[],
 *   s: string|null,
 * }} f
 */
export function judgeCiSource(f) {
  const reasons = []
  if (!f.s) reasons.push('ci: S unknown')
  // ① 存在同一个实际 main-push 的 ci.yml run（event=push、head_branch=默认分支、head_sha=S）
  const pushRuns = f.ciRuns.filter((r) => r.event === 'push' && r.headBranch === f.defaultBranch && r.headSha === f.s)
  if (pushRuns.length === 0) {
    reasons.push(`ci: no push-event ${f.ciPath} run on ${f.defaultBranch} at S (PR runs and same-name checks do not count)`)
  } else if (!pushRuns.some((r) => r.conclusion === 'success')) {
    reasons.push('ci: the main-push ci.yml run at S did not conclude success')
  }
  // ② 两个检查：精确名、GitHub Actions App、成功、且挂在 head_branch=默认分支/head_sha=S 的
  //    同一个 check suite 下（借 check_suite 的归属排除同名 PR 检查）。
  const wanted = f.checkNames.slice()
  const matched = []
  for (const name of wanted) {
    const hits = f.checkRuns.filter((c) => c.name === name && c.appId === f.appId && c.conclusion === 'success')
    const onMainAtS = hits.filter((c) => c.suiteHeadBranch === f.defaultBranch && c.suiteHeadSha === f.s)
    if (onMainAtS.length === 0) {
      if (hits.length > 0) {
        reasons.push(`ci: check ${JSON.stringify(name)} succeeded but not on the default-branch suite at S (same-named PR check or stale suite)`)
      } else {
        reasons.push(`ci: check ${JSON.stringify(name)} not reported success by app ${f.appId} at S`)
      }
      continue
    }
    matched.push({ name, suiteIds: [...new Set(onMainAtS.map((c) => c.suiteId))] })
  }
  // ③ "同一个 run"：两个检查落在同一个 suite
  const suites = matched.map((m) => m.suiteIds)
  if (matched.length === wanted.length && wanted.length > 0) {
    const first = JSON.stringify(suites[0])
    if (!suites.every((s) => JSON.stringify(s) === first)) {
      reasons.push(`ci: checks came from different suites: ${suites.map((s) => JSON.stringify(s)).join(' vs ')}`)
    }
  }
  return { ok: reasons.length === 0, reasons, matched }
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
  for (const key of ['entry', 'refs', 'tagPin', 'dPin', 'downgrade', 'versionSync']) {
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
export async function gatherFacts({ repo, token, runId, expectD, fetchImpl = ghFetch }) {
  const facts = { repo, runId, defaults: null, entry: { known: false, run: null, reasons: [] } }

  // ① 仓库与固化 D
  const repoRes = await fetchImpl(`/repos/${repo}`, { token })
  const repoJson = await jsonOrThrow(repoRes, 'repo')
  facts.defaults = { defaultBranch: repoJson.default_branch ?? null, fullName: repoJson.full_name ?? null }

  const dRes = await fetchImpl(`/repos/${repo}/git/ref/heads/${encodeURIComponent(facts.defaults.defaultBranch ?? '')}`, { token })
  const dJson = await jsonOrThrow(dRes, 'default branch ref')
  facts.liveD = dJson?.object?.sha ?? null
  if (expectD && facts.liveD !== expectD) {
    facts.dDrift = { known: true, expected: expectD, live: facts.liveD }
  } else {
    facts.dDrift = { known: expectD != null, expected: expectD ?? null, live: facts.liveD }
  }

  // ② 入口 run 与入口 workflow id（按路径解析，拒绝路径伪造）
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
  facts.ciRuns = { known: false, runs: [] }
  facts.checkRuns = { known: false, runs: [] }
  return facts
}

/** 补齐 production 模式的重事实（compare / CI / check-runs）。失败记 unknown，不抛。 */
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
  try {
    const page = await jsonOrThrow(await fetchImpl(`/repos/${repo}/actions/runs?head_sha=${s}&per_page=100`, { token }), 'workflow runs at S')
    const runs = (page.workflow_runs ?? []).map((r) => ({
      id: r.id,
      event: r.event,
      headBranch: r.head_branch,
      headSha: r.head_sha,
      path: r.path,
      conclusion: r.conclusion,
    }))
    facts.ciRuns = { known: true, truncated: (page.total_count ?? 0) > runs.length, runs }
  } catch (e) {
    facts.ciRuns = { known: false, truncated: false, runs: [], error: `${e}` }
  }
  try {
    const page = await jsonOrThrow(await fetchImpl(`/repos/${repo}/commits/${s}/check-runs?per_page=100`, { token }), 'check-runs at S')
    const runs = (page.check_runs ?? []).map((c) => ({
      name: c.name,
      conclusion: c.conclusion,
      appId: c.app?.id ?? null,
      suiteId: c.check_suite?.id ?? null,
      suiteHeadBranch: c.check_suite?.head_branch ?? null,
      suiteHeadSha: c.check_suite?.head_sha ?? null,
    }))
    facts.checkRuns = { known: true, truncated: (page.total_count ?? 0) > runs.length, runs }
  } catch (e) {
    facts.checkRuns = { known: false, truncated: false, runs: [], error: `${e}` }
  }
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

/** 镜像分支扩展 manifest 版本（降级参照）。分支不存在 = 无约束；取数失败 = unknown。 */
export async function gatherMirrorVersion({ repo, token, ref, fetchImpl = ghFetch }) {
  try {
    const res = await fetchImpl(`/repos/${repo}/contents/extensions/ocrc/package.json?ref=${encodeURIComponent(ref)}`, { token, raw: true })
    if (res.status === 404) return { known: true, version: null }
    const text = await res.text()
    const pkg = JSON.parse(text)
    return { known: true, version: typeof pkg.version === 'string' ? pkg.version : null }
  } catch (e) {
    return { known: false, version: null, error: `${e}` }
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
  const version = mode === 'production' ? parseStableVersion(candidate) : null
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
  const dPin = judgeDPinned({ expectedD: expectD ?? null, actualD: facts.liveD ?? null })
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
      ci = { ok: false, reasons: ['ci: policy baseline missing'], matched: [] }
    } else if (facts.ciRuns?.known !== true) {
      ci = {
        ok: false,
        reasons: ['ci: workflow-run listing for S is unavailable (API error, permission, or rate limit) — refusing instead of assuming no run'],
        matched: [],
      }
    } else if (facts.checkRuns?.known !== true) {
      ci = {
        ok: false,
        reasons: ['ci: check-run listing for S is unavailable (API error, permission, or rate limit) — refusing instead of assuming no checks'],
        matched: [],
      }
    } else {
      ci = judgeCiSource({
        checkRuns: facts.checkRuns?.runs ?? [],
        ciRuns: facts.ciRuns?.runs ?? [],
        ciPath: '.github/workflows/ci.yml',
        defaultBranch: bp.default_branch,
        appId: bp.ci_app_id,
        checkNames: bp.ci_check_names,
        s: facts.tag?.peeledS ?? null,
      })
      if (facts.ciRuns?.truncated || facts.checkRuns?.truncated) {
        ci.ok = false
        ci.reasons.push('ci: listing truncated at 100 — facts incomplete, refusing')
      }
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
    reachability,
    baseline,
    ci,
    downgrade,
    versionSync,
    policy: policyResult,
  })
  return { verdict, entry, refs, tagPin, dPin, reachability, baseline, ci, downgrade, versionSync, policyResult }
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

    // 不降级：npm latest 与镜像分支扩展版由本命令自己实测（失败=unknown=拒绝）。
    // 仅 production 有公开发布，才有降级语义；冒烟只写隔离分支。
    const bp = policy.policy?.baseline
    const mirrorRef = mode ? mirrorRefFor(mode) : null
    if (!mirrorRef || !MIRROR_REF_ALLOWLIST.includes(mirrorRef)) {
      reasons.push(`reauthorize: mirror target ${JSON.stringify(mirrorRef)} is not in the allowlist`)
    }
    if (mode === 'production') {
      const registry = await gatherRegistryFacts({ packageName: bp?.npm_package ?? '' })
      const extMirror = await gatherMirrorVersion({ repo, token, ref: mirrorRef })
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
    console.error('usage: gate.mjs --event-file <path> [--out <path>] [--expect-d <sha>] [--repo owner/name]')
    process.exit(2)
  }
  const event = JSON.parse(readFileSync(eventFile, 'utf8'))
  const runId = event?.workflow_run?.id
  const repo = argValue('--repo') ?? event?.repository?.full_name
  if (!Number.isInteger(runId) || !repo) {
    console.error('gate: event payload has no workflow_run.id / repository.full_name')
    process.exit(2)
  }

  const facts = await gatherFacts({ repo, token, runId, expectD })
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
    version: judged.entry.run ? (v.mode === 'production' ? parseStableVersion(facts.candidate ?? '') : null) : null,
    s: facts.tag?.peeledS ?? null,
    d: expectD ?? facts.liveD ?? null,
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
  console.log(`ALLOW mode=${v.mode} tag=${facts.candidate} S=${facts.tag?.peeledS} D=${expectD ?? facts.liveD}`)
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
