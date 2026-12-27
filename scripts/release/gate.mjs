#!/usr/bin/env node
/**
 * ocrc release gate (read-only) — called by release.yml's gate job and by the
 * pre-write reauthorization of every write job.
 *
 * Responsibility: use GitHub server-side metadata to decide, as an explicit
 * allow/deny, whether this request may proceed to writes; refuse every unknown
 * fact. Product content always comes from the explicit S; trusted scripts and
 * policy come from the frozen D. The module itself is read-only (GET): no
 * checkout, no remote writes, no artifacts.
 *
 * Fact list (all fetched live via the API; event payloads and run names are not trusted):
 *   entry     workflow id + full path, push event (manual events always refused),
 *             successful final state, this repo vs head repo, raw actor numeric id
 *   candidate exact tag, no same-name branch ambiguity, dereference to a unique S with
 *             S == entry run head_sha (sole exception: an annotated tag's head_sha is
 *             the immutable tag object itself)
 *   baseline  S reachable from the protected main, strictly after the baseline commit,
 *             and both test (20)/(24) checks of the same actual main-push ci.yml run
 *             reported successful by the GitHub Actions App (policy.baseline.ci_app_id;
 *             same-named PR checks do not count)
 *   policy    .github/ocrc-release-policy.json (strict schema; production/smoke refused
 *             when closed, lane stays closed while identity/baseline are unconfigured,
 *             and no upstream input can open it)
 *   downgrade npm latest and the mirror-branch extension version must both be below
 *             the candidate
 *
 * Error semantics: 404 = confirmed absence; other API errors (permissions/network/rate
 * limits) = unknown, refused and named — never passed off as 404, never silently
 * falling back to a manual entry.
 *
 * Usage:
 *   node scripts/release/gate.mjs --event-file "$GITHUB_EVENT_PATH" --out verdict.json
 *       [--expect-d <sha>] [--repo owner/name]
 *   node scripts/release/gate.mjs --reauthorize --mode production --tag vX.Y.Z \
 *       --expect-s <sha> --expect-d <sha> --repo owner/name
 *
 * Credentials: only GITHUB_TOKEN/GH_TOKEN from the environment (passed via env, never
 * spliced into URLs, never printed). npm registry fetches carry no credentials.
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
// Policy parsing: strict schema (key set and types checked one by one; one
// extra key or one wrong type refuses)
// ---------------------------------------------------------------------------

export const POLICY_SCHEMA_ID = 'ocrc-release-policy/1'

/**
 * Parse and strictly validate policy text. Schema mismatch / unknown key / wrong
 * type → throw (fail closed).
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
    ['default_branch', 'baseline_commit', 'ci_app_id', 'ci_check_names', 'npm_package', 'extension_id'],
    'policy.baseline',
  )
  if (typeof raw.baseline.default_branch !== 'string' || raw.baseline.default_branch.length === 0) {
    throw new Error('policy.baseline.default_branch must be a non-empty string')
  }
  // baseline_commit pins the commit the production lane must be strictly ahead of.
  // It is a plain history anchor owned by this file; it is re-pinned only when the
  // repository's published history itself is rebuilt (the new root commit replaces it).
  if (typeof raw.baseline.baseline_commit !== 'string') throw new Error('policy.baseline.baseline_commit must be a string')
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

/** Identity configured = the actor allowlist is non-empty (empty list = unconfigured, lane stays closed). */
export function identityConfigured(policy) {
  return policy.identity.allowed_actor_ids.length > 0 && policy.identity.repository.length > 0
}

/** Baseline configured = the baseline commit is a 40-hex-digit commit. */
export function baselineConfigured(policy) {
  return /^[0-9a-f]{40}$/.test(policy.baseline.baseline_commit)
}

/**
 * Does the policy allow this mode to write? Beyond the two boolean switches, an
 * unconfigured identity or baseline keeps the lane closed. Upstream inputs (events,
 * tag names, run names) have no switch effect here — the policy only trusts this
 * in-repo file.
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
    reasons.push('policy: baseline not configured (baseline_commit empty) — lane stays closed')
  }
  return { allowed: reasons.length === 0, reasons, policy }
}

// ---------------------------------------------------------------------------
// Entry run facts (the run object fetched server-side)
// ---------------------------------------------------------------------------

/**
 * Entry run facts. Contract: the entry is triggered only by a tag push — manual
 * events (workflow_dispatch etc.) are always refused.
 * @param {object} run  body of GET /repos/{o}/{r}/actions/runs/{id}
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
 * Pre-write check against the current policy: read the policy from the **current**
 * content of the protected default branch (not the stale copy frozen inside D) and
 * confirm the lane is still allowed for the same release identity and mode; a flipped
 * switch, removed authorization, an unreadable policy, or a changed identity stops the
 * writes. D remains the baseline for trusted code and provenance; only the live policy
 * text is fetched here, without rewriting D to a live main SHA.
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
// Downstream run facts: D = the GITHUB_SHA frozen when the release run was
// triggered, reconciled against the server-side head_sha
// ---------------------------------------------------------------------------

/**
 * Verification of the frozen D: the downstream run must be a release workflow_run on
 * this repo's default branch, and its server-side head_sha must be byte-identical to
 * the GITHUB_SHA frozen at trigger time. The live main tip has no standing here —
 * main moving after the trigger does not affect D, and the live main ref may never
 * substitute for the frozen value.
 * @param {object|null} run  result of gatherDownstreamRun
 * @param {{expectedD: string|null, repoFullName: string|null, defaultBranch?: string|null}} expected
 */
export function judgeDownstreamRun(run, expected = {}) {
  const reasons = []
  const RELEASE_PATH = '.github/workflows/release.yml'
  if (!run || typeof run !== 'object' || run.known !== true) {
    return {
      ok: false,
      reasons: [`D: downstream release run not fetched from the server (${run?.reason ?? 'unknown'}) — the frozen D is unverified`],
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

/** Fetch the downstream release run server-side (failure = unknown, refused by judgeDownstreamRun). */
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
// CI source facts: bound to one server-verified concrete ci.yml push/main run and
// its completed attempt.
//
// Real API shapes (verified read-only against the live API on a previous CI run):
//   · GET commits/<S>/check-runs returns c.check_suite as { id } only — head_branch /
//     head_sha are phantom fields and must not be read;
//   · the check-run body has a top-level head_sha, but head_branch is null — equally
//     unreliable;
//   · same-named checks (publish / mirror / bundle…) hang off other suites and other
//     Apps; only fetching each job's check-run via that run's jobs[].check_run_url and
//     reconciling it rules them out.
// Binding chain: run (path=ci.yml, event=push, head_branch=default branch, head_sha=S,
//   completed/success)
//   → jobs of the run's latest completed attempt (filter=latest)
//   → fetch the check-run behind each test (20)/(24) job's check_run_url (reconcile
//      name/head_sha/app.id/status/conclusion)
//   → both checks share one check_suite.id, and the suite details (head_sha=S,
//      head_branch=default branch, app.id) are verified server-side. Any missing,
//      failing, or misplaced link refuses.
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
  // (1) One concrete, unique main-push ci.yml run: exact path, event=push,
  //     head_branch=default branch, head_sha=S; completed and successful — every
  //     match must be successful (no picking the good one across several runs).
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
  // (2) Jobs of the run's latest completed attempt: both exact-named jobs successful
  //     and carrying a check_run_url.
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
    // (3) Fetch the check-run behind each job's check_run_url and reconcile it:
    //     name / head_sha=S / app.id / completed / success, with the url corresponding
    //     exactly to the job's checkRunUrl.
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
      // (4) Both checks share one suite, and the suite details are verified server-side
      //     (head_sha=S, default branch, GitHub Actions App).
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
 * Collect CI evidence server-side (the attempt's jobs, each job's check-run, suite
 * details). Any fetch failure degrades to known:false + reason and is refused by
 * judgeCiSource; it never silently passes.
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
  // Fetch the check-run body behind each wanted job's check_run_url (real shape:
  // check_suite has only id; top-level head_sha present; head_branch is null and
  // unreliable).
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
  // suite details (real shape: head_branch=default branch, head_sha=S, app.id, status/conclusion)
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
// Top-level verdict: merge every judgment's reasons into one allow/deny
// (refusing unknown facts = any unknown denies)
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
  // production-only judgments apply only in production mode; smoke mode explicitly does not need them.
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
    // Each write target's permission comes from mode + overall verdict; the isolated
    // path is kept away from production targets right here.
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
 * Structural smoke-isolation assertion: smoke-mode write targets must not contain any
 * production target. (Shared by the tests and gate-output audits.)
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
// GitHub API fact collection (read-only GET; credentials via env only; failure = unknown fact)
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
 * Collect one complete fact object. Any fetch failure is recorded as { known: false }
 * with reasons and fails closed at the judge layer; no local exemptions here.
 */
export async function gatherFacts({ repo, token, runId, thisRunId = null, fetchImpl = ghFetch }) {
  const facts = { repo, runId, defaults: null, entry: { known: false, run: null, reasons: [] } }

  // (1) repo; the live default-branch head is recorded for information only (it never substitutes for the frozen D)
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

  // (2) the downstream release run itself: the server-side reconciliation basis for the frozen D (no thisRunId = unverified → refuse)
  facts.downstream = thisRunId
    ? await gatherDownstreamRun({ repo, token, runId: thisRunId, fetchImpl })
    : { known: false, headSha: null, event: null, path: null, headBranch: null, repositoryName: null, reason: 'no downstream run id supplied' }

  // (3) entry run and entry workflow id (resolved by path; forged paths refused)
  const runRes = await fetchImpl(`/repos/${repo}/actions/runs/${runId}`, { token })
  const runJson = await jsonOrThrow(runRes, 'entry run')
  facts.entry.run = runJson
  facts.entry.known = true
  const wfRes = await fetchImpl(`/repos/${repo}/actions/workflows`, { token })
  const wfJson = await jsonOrThrow(wfRes, 'workflows list')
  const entryPath = '.github/workflows/release-request.yml'
  const wf = (wfJson.workflows ?? []).find((w) => w.path === entryPath)
  facts.entryWorkflow = wf ? { known: true, id: wf.id, path: wf.path, state: wf.state } : { known: false, id: null, path: entryPath, state: null }

  // (4) the candidate ref trio. 404 is confirmed absence; other errors (permissions/
  //     network/rate limits) are recorded as unknown and never passed off as 404
  //     (better to refuse than to call "not found" "nonexistent").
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
          // lightweight tag: the ref points directly at the commit
          tagObjectType = 'commit'
          peeledS = tagRefSha
        } else {
          const objJson = await jsonOrThrow(objRes, 'tag object')
          tagObjectType = objJson?.object?.type ?? null
          peeledS = objJson?.object?.type === 'commit' ? objJson.object.sha : objJson?.object?.sha ?? null
          if (objJson?.object?.type === 'tag') {
            // nested annotated tag: dereference one more level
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
  // the commit for S exists and is complete (the single complete source tree); when it
  // cannot be fetched, say so instead of pretending it does not exist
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

  // (5) production baseline facts: reachability + strictly after the baseline commit + CI source
  facts.compareMain = { known: false, status: null, aheadBy: null, behindBy: null }
  facts.compareBaseline = { known: false, status: null, aheadBy: null, behindBy: null }
  facts.ci = null
  return facts
}

/** Complete the heavy production-mode facts (compare / CI evidence chain). Failures are recorded as unknown, not thrown. */
export async function gatherProductionFacts(facts, { repo, token, policy, fetchImpl = ghFetch }) {
  const s = facts.tag?.peeledS
  const base = policy?.baseline?.default_branch ?? facts.defaults?.defaultBranch
  try {
    const cmp = await jsonOrThrow(await fetchImpl(`/repos/${repo}/compare/${encodeURIComponent(base ?? '')}...${s}`, { token }), 'compare main...S')
    facts.compareMain = { known: true, status: cmp.status, aheadBy: cmp.ahead_by, behindBy: cmp.behind_by }
  } catch (e) {
    facts.compareMain = { known: false, status: null, aheadBy: null, behindBy: null, error: `${e}` }
  }
  const baselineCommit = policy?.baseline?.baseline_commit
  if (baselineCommit && /^[0-9a-f]{40}$/.test(baselineCommit)) {
    try {
      const cmp = await jsonOrThrow(await fetchImpl(`/repos/${repo}/compare/${baselineCommit}...${s}`, { token }), 'compare baseline...S')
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
 * Fetch the four manifests at ref S for the six-point sync check (double insurance for
 * gate and build; S is a tag and may point at any commit). Unknown / failed fetches =
 * unknown facts → refuse.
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

/** npm registry read-only fetch: no credentials. Failure → unknown. */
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
 * Mirror branch root manifest (downgrade reference). The subtree root is the install
 * root: on the published production mirror branch (refs/heads/ocrc) the root
 * package.json is ocrc <version> / panel.id ocrc; nested paths extensions/ocrc/… 404.
 *
 * Semantics (never treat "broken/unreadable" as "unpublished", never accept a manifest
 * of the wrong identity as a valid release):
 *   · the mirror ref itself 404 → truly unpublished → known:true, absent:true, version:null (no downgrade constraint)
 *   · the ref exists but the root package.json 404s / is bad JSON / has no version / its
 *     name != the extension id (e.g. the whole-repo CLI manifest @bd7pil/ocrc was pushed
 *     by mistake) → known:false (refuse)
 *   · other API errors (permissions/network/rate limits) → known:false (refuse)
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
// Verdict assembly (the middle layer shared by the CLI and the tests)
// ---------------------------------------------------------------------------

/**
 * Derive the full verdict from collected facts + policy text.
 * @returns verdict object (allowed / mode / tag / version / S / D / reasons / writeTargets / facts summary)
 */
export function judgeFacts({ facts, policyText, expectD } = {}) {
  const candidate = facts.candidate
  const mode = modeForCandidate(candidate)
  facts.mode = mode
  // Stable candidate version: production takes it from the vX.Y.Z tag name; smoke tags
  // carry no version, so take it from the **verified S manifest** (the six-point-consistent
  // versionSync, see gatherVersionSync) — so SDK pack verification, build, and mirror
  // read-back all have a concrete candidate version in the smoke lane too; unreadable
  // (manifest inconsistent / not collected) is refused.
  const version =
    mode === 'production'
      ? parseStableVersion(candidate)
      : facts.versionSync?.ok === true
        ? facts.versionSync.version ?? null
        : null
  const policyResult = judgePolicy(policyText, mode)

  const entryExpected = {
    workflowId: facts.entryWorkflow?.known ? facts.entryWorkflow.id : null,
    path: '.github/workflows/release-request.yml',
    repoFullName: facts.defaults?.fullName ?? null,
  }
  const entry = judgeEntryRun(facts.entry.run, entryExpected)
  // actor allowlist: when configured it must match (unconfigured = closed, explained by the policy judgment)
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
  // D = the GITHUB_SHA frozen when the downstream release run was triggered, reconciled
  // against the server-side head_sha; the live main tip (facts.liveDefaultHead) is
  // informational only and never substitutes for D.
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
      : { ok: true, reasons: [] } // the smoke lane has no public releases, so no downgrade semantics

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
    if (facts.compareBaseline?.known !== true) baseline.reasons.push('baseline: compare baseline...S unknown')
    else if (facts.compareBaseline.status !== 'ahead') {
      baseline.reasons.push(`baseline: S is ${facts.compareBaseline.status} of the baseline commit — must be strictly after it`)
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
    // Pre-write re-verification for write jobs (before any public write capability is
    // acquired): the policy still allows + the local trusted checkout == the frozen D
    // + a server-side re-check that the immutable tag still pins S + no downgrade
    // (npm latest and the mirror branch measured).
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

    // the local trusted checkout must be exactly the frozen D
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

    // server-side re-check: the tag still dereferences to S (immutable tag re-verified
    // before writes); the live default-branch head is fetched for the record too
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
            // dereference identical to gatherFacts: commit → object sha; nested tag → one more level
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

    // pre-write check of the **current** policy: read from the protected default
    // branch's current content (not the stale copy frozen inside D). A flipped switch,
    // removed authorization, an unreadable policy, or a changed identity stops the
    // writes; D remains the baseline for trusted code and provenance.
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
    // no downgrade: npm latest and the mirror-branch extension version are measured by
    // this command itself (failure = unknown = refuse). Only production has public
    // releases, so only production has downgrade semantics; smoke writes only the
    // isolation branch.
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
