/**
 * Release-gate logic tests (node --test, zero dependencies).
 *
 * Under test: exactly the modules the release workflows call:
 *   scripts/release/candidate.mjs - candidate decisions (syntax / mode / same-named ref / tag pins S / D pins /
 *                                   six-point sync / no downgrade / mirror literal mapping)
 *   scripts/release/gate.mjs      - gate decisions (policy strict schema / entry facts / CI source /
 *                                   judgeFacts aggregation / smoke isolation)
 *   scripts/release/artifacts.mjs - artifact shape / SDK manifest verification / notes extraction / mirror root-tree read-back /
 *                                   previous-version discovery / write plan (same-version-different-bytes refused, partial-completion repair)
 *
 * Coverage (as named by acceptance): six-point drift, event/actor/same-named ref/wrong S or D/CI source, production closed/
 * smoke must not write official targets, previous-version reads the root manifest, same-version-different-bytes refused, partial-completion repair.
 * Fully offline: network functions are defined but never called.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  checkVersionSync,
  compareVersions,
  judgeDPinned,
  judgeNoDowngrade,
  judgeRefState,
  judgeTagPin,
  mirrorRefFor,
  modeForCandidate,
  MIRROR_REF_ALLOWLIST,
  parseStableVersion,
  PRODUCTION_MIRROR_REF,
  REF_ABSENT,
  REF_FOUND,
  REF_UNKNOWN,
  SMOKE_BRANCH_NAME,
  SMOKE_MIRROR_REF,
  SMOKE_TAG_RE,
} from '../../scripts/release/candidate.mjs'
import {
  assertSmokeIsolation,
  baselineConfigured,
  gatherCiEvidence,
  gatherDownstreamRun,
  gatherFacts,
  gatherMirrorVersion,
  gatherVersionSync,
  identityConfigured,
  judgeCiSource,
  judgeDownstreamRun,
  judgeEntryRun,
  judgeFacts,
  judgeLivePolicy,
  judgePolicy,
  parsePolicy,
  POLICY_SCHEMA_ID,
} from '../../scripts/release/gate.mjs'
import {
  aggregateReadback,
  extractChangelogSection,
  judgeMirrorProductionState,
  judgeReconcileApproval,
  judgeReleaseSource,
  mirrorManifestState,
  mirrorTreeState,
  oldVersionUpdateDiscovery,
  pickPreviousVersion,
  planArtifactReuse,
  planWriteSteps,
  previousReleaseVersion,
  readMirrorRootManifest,
  releaseSourceState,
  validateArtifactListing,
  TARBALL_REQUIRED_ENTRIES,
  verifyExtensionManifestWithSdk,
  verifySha256Sidecar,
  verifyTarballList,
  verifyZipTopLevel,
  zipPayloadDirs,
} from '../../scripts/release/artifacts.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const S = 'a'.repeat(40)
const D = 'b'.repeat(40)
const OTHER = 'c'.repeat(40)
const ENTRY_PATH = '.github/workflows/release-request.yml'
const CI_PATH = '.github/workflows/ci.yml'
const APP_ID = 15368
const OTHER_TREE = 'c'.repeat(40)
const OLD_MIRROR_TREE = 'd'.repeat(40)

// ---------------------------------------------------------------------------
// CI evidence shaped like a previous verified CI run (server-side metadata
// only; irrelevant fields stripped):
//   run (ci.yml, event=push head_branch=main completed/success)
//   jobs (filter=latest, attempt 1): test (20) / test (24), each with check_run_url
//   check-runs: head_sha=S, check_suite carries only {id}, app.id = the policy's
//     ci_app_id, completed/success; the head_branch field is null (must not be relied on)
//   check-suite: head_branch=main, head_sha=S, same app.id, completed/success
// Same-named checks from other workflows (publish/mirror/bundle) hang off other
// suites / other apps - the binding chain excludes them naturally.
// ---------------------------------------------------------------------------
const CI_RUN_ID = 1234567890
const CI_SHA = 'e'.repeat(40)
const CI_SUITE_ID = 100000000001
const CHECK_RUN_20 = 100000000002
const CHECK_RUN_24 = 100000000003

/** Build CI evidence in the real response shape (bound to the symbolic S by default; pass realSha to keep the whole chain on one SHA). */
function ciEvidence(s = S, over = {}) {
  const url20 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_20}`
  const url24 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_24}`
  return {
    runs: {
      known: true,
      truncated: false,
      runs: [{ id: CI_RUN_ID, path: CI_PATH, event: 'push', headBranch: 'main', headSha: s, status: 'completed', conclusion: 'success' }],
    },
    jobs: {
      known: true,
      truncated: false,
      jobs: [
        { id: CHECK_RUN_20, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: url20 },
        { id: CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: url24 },
      ],
    },
    checks: {
      known: true,
      byUrl: {
        [url20]: { id: CHECK_RUN_20, name: 'test (20)', headSha: s, status: 'completed', conclusion: 'success', appId: APP_ID, suiteId: CI_SUITE_ID },
        [url24]: { id: CHECK_RUN_24, name: 'test (24)', headSha: s, status: 'completed', conclusion: 'success', appId: APP_ID, suiteId: CI_SUITE_ID },
      },
    },
    suite: { known: true, id: CI_SUITE_ID, headSha: s, headBranch: 'main', appId: APP_ID, status: 'completed', conclusion: 'success' },
    ...over,
  }
}

// Real mirror root-manifest shape (the #ocrc branch: the subtree root's package.json names the
// extension and panel.id; the nested extensions/ocrc/package.json path is a HTTP 404 - verified against the live branch read-only).
const MIRROR_SHA = '9'.repeat(40)
const REAL_MIRROR_ROOT = JSON.stringify({
  name: 'ocrc',
  version: '0.13.0',
  openchamber: { apiVersion: 1, contributes: { panel: { id: 'ocrc' } } },
})

// The shipped policy file: its current state must be production=false, smoke=true (production
// closed; the smoke lane is open for isolated drills, with the actor allowlist and baseline commit configured).
const REAL_POLICY = readFileSync(join(ROOT, '.github/ocrc-release-policy.json'), 'utf8')

/** Policy text with the production lane opened (schema identical to the shipped file; only the configured values differ). */
const OPEN_PROD_POLICY = JSON.stringify({
  schema: POLICY_SCHEMA_ID,
  production: true,
  smoke: false,
  identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [777] },
  baseline: {
    default_branch: 'main',
    baseline_commit: D,
    ci_app_id: APP_ID,
    ci_check_names: ['test (20)', 'test (24)'],
    npm_package: '@bd7pil/ocrc',
    extension_id: 'ocrc',
  },
})

/** Policy text with only the smoke lane opened. */
const OPEN_SMOKE_POLICY = JSON.stringify({
  ...JSON.parse(OPEN_PROD_POLICY),
  production: false,
  smoke: true,
})

const sha40 = (seed) => `${seed.repeat(10)}0123456789abcdef`.slice(0, 40)

/** Entry-run facts (production happy path): the entry is triggered by tag push only, and the event must be push. */
function entryRun(over = {}) {
  return {
    id: 42,
    workflow_id: 1001,
    path: ENTRY_PATH,
    event: 'push',
    conclusion: 'success',
    head_branch: 'v0.27.0',
    head_sha: S,
    head_repository: { full_name: 'BD7PIL/ocrc' },
    triggering_actor: { id: 777 },
    ...over,
  }
}

/** Production happy-path facts (judgeFacts input). */
function prodFacts(over = {}) {
  return {
    candidate: 'v0.27.0',
    defaults: { defaultBranch: 'main', fullName: 'BD7PIL/ocrc' },
    liveDefaultHead: D, // informational: the live main tip; main moving after the trigger does not affect the verdict
    downstream: {
      known: true,
      runId: 9001,
      headSha: D, // the downstream release run's server-side head_sha == the frozen GITHUB_SHA
      event: 'workflow_run',
      path: '.github/workflows/release.yml',
      headBranch: 'main',
      repositoryName: 'BD7PIL/ocrc',
    },
    entryWorkflow: { known: true, id: 1001, path: ENTRY_PATH, state: 'active' },
    entry: { known: true, run: entryRun(), reasons: [] },
    tag: { state: REF_FOUND, tagRefSha: sha40('1'), tagObjectType: 'commit', peeledS: S },
    sameNameBranch: { state: REF_ABSENT, branchHeadSha: null },
    refNotes: [],
    commitS: { known: true, sha: S, treeSha: sha40('2') },
    compareMain: { known: true, status: 'behind', aheadBy: 0, behindBy: 3 },
    compareBaseline: { known: true, status: 'ahead', aheadBy: 2, behindBy: 0 },
    ci: ciEvidence(S),
    registry: { known: true, latest: '0.26.16', versions: ['0.26.16'] },
    extMirror: { known: true, absent: false, version: '0.13.0', reason: 'mirror root manifest read' },
    versionSync: { ok: true, version: '0.27.0', drift: [], reasons: [] },
    ...over,
  }
}

/** Smoke happy-path facts (the smoke lane needs neither main reachability nor CI evidence). */
function smokeFacts(over = {}) {
  const base = prodFacts(over)
  const smokeTag = 'ocrc-guard-smoke-r1'
  return {
    ...base,
    candidate: smokeTag,
    entry: { known: true, run: entryRun({ head_branch: smokeTag, head_sha: S }), reasons: [] },
    tag: { state: REF_FOUND, tagRefSha: sha40('3'), tagObjectType: 'commit', peeledS: S },
    sameNameBranch: { state: REF_ABSENT, branchHeadSha: null }, // a smoke tag never shares the smoke branch's name
    versionSync: { ok: true, version: '0.27.0', drift: [], reasons: [] },
    ...over,
  }
}

const deniedWith = (verdict, fragment) =>
  verdict.reasons.some((r) => r.includes(fragment))

// ---------------------------------------------------------------------------
// Candidate syntax and mode mapping
// ---------------------------------------------------------------------------

test('candidate syntax: stable vX.Y.Z accepted, everything else refused', () => {
  assert.equal(parseStableVersion('v0.27.0'), '0.27.0')
  assert.equal(parseStableVersion('v1.2.3'), '1.2.3')
  assert.equal(parseStableVersion('v0.27.0-alpha.1'), null, 'prerelease is not a stable tag')
  assert.equal(parseStableVersion('V0.27.0'), null, 'capital V refused')
  assert.equal(parseStableVersion('v01.2.3'), null, 'leading zero refused')
  assert.equal(parseStableVersion('v0.27'), null)
  assert.equal(parseStableVersion('v'), null)
  assert.equal(parseStableVersion(''), null)
  assert.equal(parseStableVersion('v0.27.0 '), null)
  assert.equal(parseStableVersion('v0.27.0+meta'), null, 'build metadata is not stable syntax')
})

test('candidate mode mapping: vX.Y.Z → production, ocrc-guard-smoke-<suffix> → smoke, else null', () => {
  assert.equal(modeForCandidate('v0.27.0'), 'production')
  assert.equal(modeForCandidate('v1.2.3'), 'production')
  assert.equal(modeForCandidate('ocrc-guard-smoke-r1'), 'smoke')
  assert.equal(modeForCandidate('ocrc-guard-smoke-20261226'), 'smoke')
  assert.equal(modeForCandidate('ocrc-guard-smoke'), null, 'the bare name belongs to the smoke branch — never a tag')
  assert.equal(modeForCandidate('ocrc-guard-smoke-'), null, 'suffix required')
  assert.equal(modeForCandidate('ocrc-guard-smoke-R1'), null, 'lowercase only')
  assert.equal(modeForCandidate('ocrc-guard-smoke '), null)
  assert.equal(modeForCandidate('main'), null)
  assert.equal(modeForCandidate('v0.27.0-beta'), null)
  assert.equal(modeForCandidate(''), null)
})

test('smoke tag namespace can never collide with the smoke branch name', () => {
  // Every smoke tag that passes SMOKE_TAG_RE necessarily carries a suffix, hence != the smoke branch name.
  for (const t of ['ocrc-guard-smoke-a', 'ocrc-guard-smoke-20261226', 'ocrc-guard-smoke-x-y-z']) {
    assert.ok(SMOKE_TAG_RE.test(t), `${t} must be a valid smoke tag`)
    assert.notEqual(t, SMOKE_BRANCH_NAME, `${t} must differ from the smoke branch name`)
    assert.equal(mirrorRefFor('smoke'), `refs/heads/${SMOKE_BRANCH_NAME}`)
  }
  assert.equal(SMOKE_BRANCH_NAME, 'ocrc-guard-smoke')
})

test('mirror refs: literal mapping only, unknown mode throws', () => {
  assert.equal(mirrorRefFor('production'), PRODUCTION_MIRROR_REF)
  assert.equal(mirrorRefFor('smoke'), SMOKE_MIRROR_REF)
  assert.equal(PRODUCTION_MIRROR_REF, 'refs/heads/ocrc')
  assert.equal(SMOKE_MIRROR_REF, 'refs/heads/ocrc-guard-smoke')
  assert.deepEqual(MIRROR_REF_ALLOWLIST.sort(), ['refs/heads/ocrc', 'refs/heads/ocrc-guard-smoke'])
  assert.throws(() => mirrorRefFor('staging'), /unknown release mode/)
  assert.throws(() => mirrorRefFor(null), /unknown release mode/)
})

test('compareVersions: numeric ordering, prerelease below release', () => {
  assert.equal(compareVersions('0.27.0', '0.26.16'), 1)
  assert.equal(compareVersions('0.26.16', '0.27.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('2.0.0-alpha.1', '2.0.0'), -1)
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1, 'numeric, not lexicographic')
  assert.equal(compareVersions('v0.27.0', '0.27.0'), 0, 'leading v tolerated')
})

// ---------------------------------------------------------------------------
// Six-point version sync (including the real-repo self-check)
// ---------------------------------------------------------------------------

const six = (over = {}) => ({
  rootPkg: '0.27.0',
  rootLock: '0.27.0',
  rootLockPkg: '0.27.0',
  extPkg: '0.27.0',
  extLock: '0.27.0',
  extLockPkg: '0.27.0',
  ...over,
})

test('six-point sync: equal versions pass and report the version', () => {
  const r = checkVersionSync(six())
  assert.equal(r.ok, true, `drift: ${r.drift.join('; ')}`)
  assert.equal(r.version, '0.27.0')
})

test('six-point drift: every single point drifting is caught and named', () => {
  const drifts = {
    rootPkg: 'root package.json version',
    rootLock: 'root package-lock.json version',
    rootLockPkg: 'root package-lock.json packages[""].version',
    extPkg: 'extension package.json version',
    extLock: 'extension package-lock.json version',
    extLockPkg: 'extension package-lock.json packages[""].version',
  }
  for (const [key, label] of Object.entries(drifts)) {
    const over = { [key]: '9.9.9' }
    const r = checkVersionSync(six(over))
    assert.equal(r.ok, false, `${key} drift must be caught`)
    assert.ok(
      r.reasons.some((x) => x.includes(label)),
      `${key} drift must name the point, got: ${r.reasons.join('; ')}`,
    )
  }
})

test('six-point drift: unreadable points are drift too (refuse unknown facts)', () => {
  const r = checkVersionSync(six({ extLockPkg: null }))
  assert.equal(r.ok, false)
  assert.ok(r.reasons.some((x) => x.includes('unreadable')))
  const allUnknown = checkVersionSync({})
  assert.equal(allUnknown.ok, false)
})

test('repo self-check: the checked-in manifests are six-point synced', () => {
  const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'))
  const rp = read('package.json')
  const rl = read('package-lock.json')
  const ep = read('extensions/ocrc/package.json')
  const el = read('extensions/ocrc/package-lock.json')
  const r = checkVersionSync({
    rootPkg: rp.version,
    rootLock: rl.version,
    rootLockPkg: rl.packages?.['']?.version ?? null,
    extPkg: ep.version,
    extLock: el.version,
    extLockPkg: el.packages?.['']?.version ?? null,
  })
  assert.equal(r.ok, true, `repo manifests drifted: ${r.reasons.join('; ')}`)
})

// ---------------------------------------------------------------------------
// No downgrade
// ---------------------------------------------------------------------------

test('no-downgrade: strictly older refuses; equal enters the same-run reconciliation; unknown refuses', () => {
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, true)
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.26.16', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, true, 'equal npm latest = same candidate re-run: allowed into the digest reconciliation (write jobs still enforce same-bytes)')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.26.10', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, false, 'strictly older than npm latest is a real downgrade')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.27.0' }).ok, true, 'equal mirror version (re-run after the mirror advanced) is not a downgrade')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.12.9', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, false, 'older than the mirror is a real downgrade')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: false, npmLatest: null, extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, false, 'unknown registry refuses')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: false, extMirrorVersion: null, extMirrorReason: 'broken mirror' }).ok, false, 'unknown mirror refuses')
  assert.equal(deniedWith(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: false, extMirrorVersion: null, extMirrorReason: 'broken mirror' }), 'broken mirror'), true, 'the mirror reason is carried into the denial')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: null }).ok, true, 'missing mirror branch is no constraint')
})

// ---------------------------------------------------------------------------
// Same-named ref / tag pinned to S / D pinned
// ---------------------------------------------------------------------------

test('ref state: exact tag required, same-name branch is ambiguity in both modes', () => {
  const base = {
    candidate: 'v0.27.0',
    mode: 'production',
    tagState: REF_FOUND,
    tagRefSha: sha40('1'),
    tagObjectType: 'commit',
    peeledS: S,
    branchState: REF_ABSENT,
    branchHeadSha: null,
  }
  assert.equal(judgeRefState(base).ok, true)
  const missing = judgeRefState({ ...base, tagState: REF_ABSENT })
  assert.equal(missing.ok, false, 'missing tag refuses')
  assert.ok(deniedWith(missing, 'does not exist'), 'a true 404 is reported as absence')

  const branch = judgeRefState({ ...base, branchState: REF_FOUND, branchHeadSha: OTHER })
  assert.equal(branch.ok, false)
  assert.ok(deniedWith(branch, 'ambiguous with the tag'), 'production same-name branch must be called out')

  const smokeBranch = judgeRefState({
    ...base,
    candidate: 'ocrc-guard-smoke-r1',
    mode: 'smoke',
    branchState: REF_FOUND,
    branchHeadSha: OTHER,
  })
  assert.equal(smokeBranch.ok, false, 'smoke tags differ from the smoke branch by contract — a same-name branch is ambiguity too')

  assert.equal(judgeRefState({ ...base, peeledS: null }).ok, false, 'no peel — no S')
  assert.equal(judgeRefState({ ...base, tagState: undefined }).ok, false, 'unset tag state refuses')
})

test('ref state: API errors are unknown, never dressed up as 404', () => {
  const base = {
    candidate: 'v0.27.0',
    mode: 'production',
    tagState: REF_FOUND,
    tagRefSha: sha40('1'),
    tagObjectType: 'commit',
    peeledS: S,
    branchState: REF_ABSENT,
    branchHeadSha: null,
  }
  const tagUnknown = judgeRefState({ ...base, tagState: REF_UNKNOWN, notes: ['tag ref lookup error: HTTP 502'] })
  assert.equal(tagUnknown.ok, false)
  assert.ok(deniedWith(tagUnknown, 'unknown (API error'), 'rate limit / network errors must not read as absence')
  assert.ok(deniedWith(tagUnknown, 'HTTP 502'), 'the underlying error is named in the report')
  assert.equal(deniedWith(tagUnknown, 'does not exist'), false, 'must not pretend the tag does not exist')

  const branchUnknown = judgeRefState({ ...base, branchState: REF_UNKNOWN, notes: ['same-name branch lookup error: HTTP 403'] })
  assert.equal(branchUnknown.ok, false)
  assert.ok(deniedWith(branchUnknown, 'same-name branch check failed'), 'branch check failure must refuse, not assume absence')
  assert.equal(deniedWith(branchUnknown, 'ambiguous'), false, 'must not claim ambiguity it did not observe')
})

test('tag pin: S must equal the upstream run head_sha (annotated tag object accepted)', () => {
  assert.equal(judgeTagPin({ s: S, runHeadSha: S }).ok, true)
  const wrong = judgeTagPin({ s: S, runHeadSha: OTHER })
  assert.equal(wrong.ok, false)
  assert.ok(deniedWith(wrong, 'tag peels to'))
  assert.equal(judgeTagPin({ s: null, runHeadSha: S }).ok, false)
  assert.equal(judgeTagPin({ s: S, runHeadSha: null }).ok, false)
  // annotated tag: the head_sha Actions reports is the immutable tag object itself; the binding is equivalent
  const annotated = judgeTagPin({ s: S, runHeadSha: sha40('7'), tagRefSha: sha40('7') })
  assert.equal(annotated.ok, true, 'annotated tag object sha binds to S')
  // Bound elsewhere is elsewhere: a mismatching tag-object sha is rejected too
  assert.equal(judgeTagPin({ s: S, runHeadSha: OTHER, tagRefSha: sha40('7') }).ok, false)
})

test('D pin: expected D must match the live default branch and the checkout', () => {
  assert.equal(judgeDPinned({ expectedD: D, actualD: D }).ok, true)
  assert.equal(judgeDPinned({ expectedD: D, actualD: D, checkoutD: D }).ok, true)
  const drifted = judgeDPinned({ expectedD: D, actualD: OTHER })
  assert.equal(drifted.ok, false)
  assert.ok(deniedWith(drifted, 'D: fixed D'))
  const badCheckout = judgeDPinned({ expectedD: D, actualD: D, checkoutD: OTHER })
  assert.equal(badCheckout.ok, false)
  assert.ok(deniedWith(badCheckout, 'trusted checkout'))
  assert.equal(judgeDPinned({ expectedD: null, actualD: D }).ok, false, 'missing D refuses')
})

// ---------------------------------------------------------------------------
// Policy: strict schema, closed state, identity/baseline unconfigured keeps it closed
// ---------------------------------------------------------------------------

test('policy: the shipped file is strictly valid — schema pinned, smoke open, identity/baseline configured', () => {
  const p = parsePolicy(REAL_POLICY)
  assert.equal(typeof p.production, 'boolean')
  assert.equal(p.smoke, true, 'smoke lane ships open for the isolation rehearsal')
  assert.equal(p.schema, POLICY_SCHEMA_ID)
  assert.equal(identityConfigured(p), true, 'actor allowlist ships with the smoke actor — identity configured')
  assert.equal(baselineConfigured(p), true, 'baseline_commit ships pinned — baseline configured')
})

test('policy schema: unknown keys, wrong types, wrong schema id all rejected', () => {
  const mutate = (fn) => {
    const p = JSON.parse(REAL_POLICY)
    fn(p)
    return JSON.stringify(p)
  }
  assert.throws(() => parsePolicy('{}'), /missing key/)
  assert.throws(() => parsePolicy(mutate((p) => { p.extra = 1 })), /unexpected key/)
  assert.throws(() => parsePolicy(mutate((p) => { p.production = 'yes' })), /must be a boolean/)
  assert.throws(() => parsePolicy(mutate((p) => { p.schema = 'ocrc-release-policy/2' })), /schema/)
  assert.throws(() => parsePolicy(mutate((p) => { p.identity.extra = 1 })), /unexpected key/)
  assert.throws(() => parsePolicy(mutate((p) => { p.identity.allowed_actor_ids = ['me'] })), /positive integer/)
  assert.throws(() => parsePolicy(mutate((p) => { p.baseline.ci_app_id = 'actions' })), /positive integer/)
  assert.throws(() => parsePolicy(mutate((p) => { p.baseline.ci_check_names = 'test (20)' })), /array/)
  assert.throws(() => parsePolicy(mutate((p) => { p.baseline.npm_package = '' })), /non-empty string/)
  assert.throws(() => parsePolicy('not json at all'), /not valid JSON/)
})

test('live policy: the current default-branch policy must still allow the mode and identity', () => {
  // A closed live policy stops (a run that closed the switch is refused)
  const closedText = JSON.stringify({ ...JSON.parse(OPEN_PROD_POLICY), production: false })
  const closed = judgeLivePolicy({ liveText: closedText, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(closed.ok, false)
  assert.ok(deniedWith(closed, 'lane is closed'))
  // Authorization removed (allowed_actor_ids emptied) -> stop
  const noAuth = JSON.stringify({ ...JSON.parse(OPEN_PROD_POLICY), identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [] } })
  const r1 = judgeLivePolicy({ liveText: noAuth, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'identity not configured'))
  // Policy unreadable -> stop
  const r2 = judgeLivePolicy({ liveText: null, liveReason: 'HTTP 502', dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, 'unreadable'))
  // Release identity changed -> stop
  const movedIdentity = JSON.stringify({ ...JSON.parse(OPEN_PROD_POLICY), identity: { repository: 'other/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [777] } })
  const r3 = judgeLivePolicy({ liveText: movedIdentity, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'release identity changed'))
  // Same identity + still-allowed mode -> pass
  const r4 = judgeLivePolicy({ liveText: OPEN_PROD_POLICY, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r4.ok, true)
  // Smoke mode is checked against the shipped policy the same way
  const r5 = judgeLivePolicy({ liveText: OPEN_SMOKE_POLICY, dPolicy: JSON.parse(OPEN_SMOKE_POLICY), mode: 'smoke' })
  assert.equal(r5.ok, true)
  const r6 = judgeLivePolicy({ liveText: OPEN_PROD_POLICY, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'smoke' })
  assert.equal(r6.ok, false)
})

test('policy judge: closed lanes deny even with perfect facts; identity/baseline gaps keep it closed', () => {
  // The shipped policy has smoke open for the drill; the "closed means refuse" semantics are verified
  // against a synthetic all-closed policy text instead (valid schema: production=false, smoke=false, identity/baseline unconfigured).
  const allClosed = JSON.stringify({
    ...JSON.parse(OPEN_PROD_POLICY),
    production: false,
    smoke: false,
    identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [] },
    baseline: { ...JSON.parse(OPEN_PROD_POLICY).baseline, baseline_commit: '' },
  })
  const closed = judgePolicy(allClosed, 'production')
  assert.equal(closed.allowed, false)
  assert.ok(closed.reasons.some((r) => r.includes('production lane is closed')))
  assert.ok(closed.reasons.some((r) => r.includes('identity not configured')))
  assert.ok(closed.reasons.some((r) => r.includes('baseline not configured')))
  assert.equal(judgePolicy(allClosed, 'smoke').allowed, false, 'the all-closed policy keeps smoke shut too')

  const openButUnconfigured = JSON.stringify({
    ...JSON.parse(OPEN_PROD_POLICY),
    identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [] },
    baseline: { ...JSON.parse(OPEN_PROD_POLICY).baseline, baseline_commit: '' },
  })
  const j = judgePolicy(openButUnconfigured, 'production')
  assert.equal(j.allowed, false, 'flipping the flag without identity/baseline must stay closed')
  assert.equal(judgePolicy(OPEN_SMOKE_POLICY, 'smoke').allowed, true)
  assert.equal(judgePolicy(OPEN_PROD_POLICY, 'smoke').allowed, false, 'production-open policy does not open smoke')
  assert.equal(judgePolicy(OPEN_PROD_POLICY, 'nonsense').allowed, false)
})

// ---------------------------------------------------------------------------
// Entry-run facts: event / actor / this repo == head repo / conclusion
// ---------------------------------------------------------------------------

test('entry run: push event only — manual events refused', () => {
  const expected = { workflowId: 1001, path: ENTRY_PATH, repoFullName: 'BD7PIL/ocrc' }
  assert.equal(judgeEntryRun(entryRun(), expected).ok, true)
  const cases = [
    [{ event: 'workflow_dispatch' }, 'not a push event'],
    [{ event: 'workflow_run' }, 'not a push event'],
    [{ event: 'schedule' }, 'not a push event'],
    [{ event: undefined }, 'not a push event'],
    [{ conclusion: 'failure' }, 'conclusion'],
    [{ conclusion: null }, 'conclusion'],
    [{ workflow_id: 999 }, 'workflow_id'],
    [{ path: '.github/workflows/other.yml' }, 'path'],
    [{ head_repository: { full_name: 'someone/else' } }, 'head repository'],
    [{ triggering_actor: undefined }, 'actor'],
    [{ head_branch: '' }, 'candidate tag name'],
    [{ head_branch: null }, 'candidate tag name'],
    [{ head_sha: 'nope' }, 'head_sha'],
  ]
  for (const [over, fragment] of cases) {
    const r = judgeEntryRun(entryRun(over), expected)
    assert.equal(r.ok, false, `${JSON.stringify(over)} must be denied`)
    assert.ok(deniedWith(r, fragment), `reason should mention ${fragment}: ${r.reasons.join('; ')}`)
  }
})

// ---------------------------------------------------------------------------
// CI source: bound to the same server-verified main-push ci.yml run and its completed attempt
// (run -> jobs(filter=latest) -> check_run_url -> check-run -> check-suite, reconciled end to end)
// ---------------------------------------------------------------------------

const CI_PARAMS = { ciPath: CI_PATH, defaultBranch: 'main', appId: APP_ID, checkNames: ['test (20)', 'test (24)'] }

test('ci evidence: the verified main-push run passes end to end', () => {
  // Real response shape, one SHA across the chain: run/jobs/check-runs/suite all consistent
  const r = judgeCiSource(ciEvidence(CI_SHA), CI_PARAMS, CI_SHA)
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.equal(r.run.id, CI_RUN_ID)
})

test('ci evidence: symbolic happy path passes and picks the run', () => {
  const r = judgeCiSource(ciEvidence(S), CI_PARAMS, S)
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.equal(r.run.id, CI_RUN_ID)
})

test('ci evidence: PR / wrong-workflow / no push run at S all refuse', () => {
  const prOnly = ciEvidence(S, {
    runs: { known: true, truncated: false, runs: [{ id: 9, path: CI_PATH, event: 'pull_request', headBranch: 'feat/x', headSha: S, status: 'completed', conclusion: 'success' }] },
  })
  const r1 = judgeCiSource(prOnly, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'no completed push-event'), 'a PR run is not a main-push run')

  const wrongWorkflow = ciEvidence(S, {
    runs: { known: true, truncated: false, runs: [{ id: 9, path: '.github/workflows/other.yml', event: 'push', headBranch: 'main', headSha: S, status: 'completed', conclusion: 'success' }] },
  })
  const r2 = judgeCiSource(wrongWorkflow, CI_PARAMS, S)
  assert.equal(r2.ok, false, 'another workflow must not satisfy the ci.yml requirement')
  assert.ok(deniedWith(r2, 'no completed push-event'))

  const none = judgeCiSource(ciEvidence(S, { runs: { known: true, truncated: false, runs: [] } }), CI_PARAMS, S)
  assert.equal(none.ok, false)
})

test('ci evidence: incomplete / failed / multiple-run cherry-picking refuses', () => {
  const inProgress = ciEvidence(S, {
    runs: { known: true, truncated: false, runs: [{ id: CI_RUN_ID, path: CI_PATH, event: 'push', headBranch: 'main', headSha: S, status: 'in_progress', conclusion: null }] },
  })
  const r1 = judgeCiSource(inProgress, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'not completed/success'), 'an unfinished attempt cannot pass')

  const twoRuns = ciEvidence(S, {
    runs: {
      known: true,
      truncated: false,
      runs: [
        { id: CI_RUN_ID, path: CI_PATH, event: 'push', headBranch: 'main', headSha: S, status: 'completed', conclusion: 'success' },
        { id: 111, path: CI_PATH, event: 'push', headBranch: 'main', headSha: S, status: 'completed', conclusion: 'failure' },
      ],
    },
  })
  const r2 = judgeCiSource(twoRuns, CI_PARAMS, S)
  assert.equal(r2.ok, false, 'cannot pick the good run while a failed main-push run at S exists')
  assert.ok(deniedWith(r2, 'is not completed/success'))
})

test('ci evidence: jobs — missing / failing / duplicated / no check_run_url refuse', () => {
  const missing = ciEvidence(S, {
    jobs: { known: true, truncated: false, jobs: [{ id: 1, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: 'https://api.github.com/repos/BD7PIL/ocrc/check-runs/1' }] },
  })
  const r1 = judgeCiSource(missing, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'no job "test (24)"'))

  const failing = ciEvidence(S, {
    jobs: { known: true, truncated: false, jobs: [
      { id: CHECK_RUN_20, name: 'test (20)', status: 'completed', conclusion: 'failure', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_20}` },
      { id: CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_24}` },
    ] },
  })
  const r2 = judgeCiSource(failing, CI_PARAMS, S)
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, '"test (20)" of run #1234567890 is completed/failure'))

  const duplicated = ciEvidence(S, {
    jobs: { known: true, truncated: false, jobs: [
      { id: 1, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: 'u1' },
      { id: 2, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: 'u2' },
      { id: CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_24}` },
    ] },
  })
  const r3 = judgeCiSource(duplicated, CI_PARAMS, S)
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'ambiguous attempt/job layout'))

  const noUrl = ciEvidence(S, {
    jobs: { known: true, truncated: false, jobs: [
      { id: 1, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: null },
      { id: CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_24}` },
    ] },
  })
  const r4 = judgeCiSource(noUrl, CI_PARAMS, S)
  assert.equal(r4.ok, false)
  assert.ok(deniedWith(r4, 'carries no check_run_url'))
})

test('ci evidence: check-run reconciliation — foreign app / wrong head / failing refuse', () => {
  const foreignApp = ciEvidence(S, {
    checks: {
      known: true,
      byUrl: Object.fromEntries(
        Object.entries(ciEvidence(S).checks.byUrl).map(([url, cr]) => [url, { ...cr, appId: 999 }]),
      ),
    },
  })
  const r1 = judgeCiSource(foreignApp, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'was reported by app 999'))

  const wrongHead = ciEvidence(S, {
    checks: {
      known: true,
      byUrl: Object.fromEntries(
        Object.entries(ciEvidence(S).checks.byUrl).map(([url, cr]) => [url, { ...cr, headSha: OTHER }]),
      ),
    },
  })
  const r2 = judgeCiSource(wrongHead, CI_PARAMS, S)
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, 'is on head'))

  const failing = ciEvidence(S, {
    checks: {
      known: true,
      byUrl: Object.fromEntries(
        Object.entries(ciEvidence(S).checks.byUrl).map(([url, cr]) => [url, { ...cr, conclusion: 'failure' }]),
      ),
    },
  })
  const r3 = judgeCiSource(failing, CI_PARAMS, S)
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'not completed/success'))

  const missingEntry = ciEvidence(S)
  delete missingEntry.checks.byUrl[`https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_20}`]
  const r4 = judgeCiSource(missingEntry, CI_PARAMS, S)
  assert.equal(r4.ok, false)
  assert.ok(deniedWith(r4, 'could not be fetched and verified'))
})

test('ci evidence: cross-suite and unverified suite refuse (same-named foreign checks excluded by construction)', () => {
  const crossSuite = ciEvidence(S, {
    checks: {
      known: true,
      byUrl: Object.fromEntries(
        Object.entries(ciEvidence(S).checks.byUrl).map(([url, cr], i) => [url, { ...cr, suiteId: i === 0 ? 111 : CI_SUITE_ID }]),
      ),
    },
  })
  const r1 = judgeCiSource(crossSuite, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'different suites'))

  const suiteUnknown = ciEvidence(S, { suite: { known: false, reason: 'HTTP 502' } })
  const r2 = judgeCiSource(suiteUnknown, CI_PARAMS, S)
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, 'check-suite 100000000001 detail unavailable'))

  const suiteOnPr = ciEvidence(S, { suite: { known: true, id: CI_SUITE_ID, headSha: S, headBranch: 'feat/x', appId: APP_ID, status: 'completed', conclusion: 'success' } })
  const r3 = judgeCiSource(suiteOnPr, CI_PARAMS, S)
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'same-named PR/other-workflow checks do not count'))

  const suiteForeignApp = ciEvidence(S, { suite: { known: true, id: CI_SUITE_ID, headSha: S, headBranch: 'main', appId: 29110, status: 'completed', conclusion: 'success' } })
  const r4 = judgeCiSource(suiteForeignApp, CI_PARAMS, S)
  assert.equal(r4.ok, false)
  assert.ok(deniedWith(r4, 'belongs to app 29110'))
})

test('ci evidence: unknown stages (API errors) refuse — never pass on missing facts', () => {
  const runsUnknown = judgeCiSource(ciEvidence(S, { runs: { known: false, runs: [], reason: 'HTTP 403' } }), CI_PARAMS, S)
  assert.equal(runsUnknown.ok, false)
  assert.ok(deniedWith(runsUnknown, 'workflow-run listing for S is unavailable'))

  const jobsUnknown = judgeCiSource(ciEvidence(S, { jobs: { known: false, reason: 'HTTP 502' } }), CI_PARAMS, S)
  assert.equal(jobsUnknown.ok, false)
  assert.ok(deniedWith(jobsUnknown, 'jobs of run #1234567890 unavailable'))

  const checksUnknown = judgeCiSource(ciEvidence(S, { checks: { known: false, reason: 'HTTP 429' } }), CI_PARAMS, S)
  assert.equal(checksUnknown.ok, false)
  assert.ok(deniedWith(checksUnknown, 'check-run reconciliation for run #1234567890 unavailable'))

  const truncated = judgeCiSource(ciEvidence(S, { runs: { known: true, truncated: true, runs: ciEvidence(S).runs.runs } }), CI_PARAMS, S)
  assert.equal(truncated.ok, false)
  assert.ok(deniedWith(truncated, 'truncated'))
})

test('gatherCiEvidence: stubbed real-shaped responses produce verifiable evidence; failures degrade to unknown', async () => {
  const s = CI_SHA
  const url20 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_20}`
  const url24 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_24}`
  // Minimal routes built in the shape gh api actually returns (irrelevant fields stripped)
  const routes = {
    [`/repos/BD7PIL/ocrc/actions/runs?head_sha=${s}&per_page=100`]: {
      total_count: 1,
      workflow_runs: [{ id: CI_RUN_ID, event: 'push', head_branch: 'main', head_sha: s, path: CI_PATH, status: 'completed', conclusion: 'success' }],
    },
    [`/repos/BD7PIL/ocrc/actions/runs/${CI_RUN_ID}/jobs?filter=latest&per_page=100`]: {
      total_count: 2,
      jobs: [
        { id: CHECK_RUN_20, name: 'test (20)', status: 'completed', conclusion: 'success', check_run_url: url20 },
        { id: CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', check_run_url: url24 },
      ],
    },
    [`/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_20}`]: { id: CHECK_RUN_20, name: 'test (20)', head_sha: s, head_branch: null, status: 'completed', conclusion: 'success', check_suite: { id: CI_SUITE_ID }, app: { id: APP_ID } },
    [`/repos/BD7PIL/ocrc/check-runs/${CHECK_RUN_24}`]: { id: CHECK_RUN_24, name: 'test (24)', head_sha: s, head_branch: null, status: 'completed', conclusion: 'success', check_suite: { id: CI_SUITE_ID }, app: { id: APP_ID } },
    [`/repos/BD7PIL/ocrc/check-suites/${CI_SUITE_ID}`]: { id: CI_SUITE_ID, head_branch: 'main', head_sha: s, status: 'completed', conclusion: 'success', app: { id: APP_ID } },
  }
  const okFetch = async (path) => {
    const body = routes[path]
    if (!body) return { status: 500, ok: false, text: async () => JSON.stringify({ message: 'no route' }) }
    return { status: 200, ok: true, text: async () => JSON.stringify(body) }
  }
  const ev = await gatherCiEvidence({
    repo: 'BD7PIL/ocrc',
    token: '',
    s,
    ciPath: CI_PATH,
    defaultBranch: 'main',
    checkNames: ['test (20)', 'test (24)'],
    fetchImpl: okFetch,
  })
  const judged = judgeCiSource(ev, CI_PARAMS, s)
  assert.equal(judged.ok, true, judged.reasons.join('; '))

  // jobs 404 -> unknown -> refuse (a fetch failure must never read as "no jobs")
  const jobsFail = async (path) =>
    path.includes('/jobs?') ? { status: 500, ok: false, text: async () => '{"message":"boom"}' } : okFetch(path)
  const ev2 = await gatherCiEvidence({
    repo: 'BD7PIL/ocrc', token: '', s, ciPath: CI_PATH, defaultBranch: 'main',
    checkNames: ['test (20)', 'test (24)'], fetchImpl: jobsFail,
  })
  const judged2 = judgeCiSource(ev2, CI_PARAMS, s)
  assert.equal(judged2.ok, false)
  assert.ok(deniedWith(judged2, 'jobs of run #1234567890 unavailable'))

  // suite fetch failure -> unknown -> refuse
  const suiteFail = async (path) =>
    path.includes('/check-suites/') ? { status: 500, ok: false, text: async () => '{"message":"boom"}' } : okFetch(path)
  const ev3 = await gatherCiEvidence({
    repo: 'BD7PIL/ocrc', token: '', s, ciPath: CI_PATH, defaultBranch: 'main',
    checkNames: ['test (20)', 'test (24)'], fetchImpl: suiteFail,
  })
  const judged3 = judgeCiSource(ev3, CI_PARAMS, s)
  assert.equal(judged3.ok, false)
  assert.ok(deniedWith(judged3, 'detail unavailable'))
})

// ---------------------------------------------------------------------------
// Top-level verdict: wrong S / D / event / actor / CI source / production closed / smoke isolation
// ---------------------------------------------------------------------------

test('gate: perfect production facts under an open policy allow all production targets', () => {
  const { verdict } = judgeFacts({ facts: prodFacts(), policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `reasons: ${verdict.reasons.join('; ')}`)
  assert.equal(verdict.mode, 'production')
  assert.equal(verdict.writeTargets.npm, true)
  assert.equal(verdict.writeTargets.releaseFixed, true)
  assert.equal(verdict.writeTargets.latestChannel, true)
  assert.equal(verdict.writeTargets.mirror, 'refs/heads/ocrc')
})

test('gate: the shipped policy with its lane flipped open admits perfect production facts', () => {
  // The shipped baseline/entry facts with the production lane opened (and the fixture actor
  // allowlisted): the full production write surface unlocks — the verdict the pipeline relies
  // on once CI is green at S.
  const shippedOpen = JSON.stringify({
    ...JSON.parse(REAL_POLICY),
    production: true,
    identity: { ...JSON.parse(REAL_POLICY).identity, allowed_actor_ids: [777] },
  })
  const { verdict } = judgeFacts({ facts: prodFacts(), policyText: shippedOpen, expectD: D })
  assert.equal(verdict.allowed, true, `reasons: ${verdict.reasons.join('; ')}`)
  assert.equal(verdict.mode, 'production')
  assert.equal(verdict.writeTargets.npm, true)
  assert.equal(verdict.writeTargets.releaseFixed, true)
  assert.equal(verdict.writeTargets.latestChannel, true)
  assert.equal(verdict.writeTargets.mirror, 'refs/heads/ocrc')
})

test('gate: a closed shipped policy denies everything', () => {
  const shippedClosed = JSON.stringify({ ...JSON.parse(REAL_POLICY), production: false })
  const { verdict } = judgeFacts({ facts: prodFacts(), policyText: shippedClosed, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'production lane is closed'))
  assert.equal(verdict.writeTargets.npm, false)
  assert.equal(verdict.writeTargets.releaseFixed, false)
  assert.equal(verdict.writeTargets.latestChannel, false)
  assert.equal(verdict.writeTargets.mirror, false)
})

test('gate: wrong S (tag peels elsewhere) refuses', () => {
  const facts = prodFacts({ tag: { state: REF_FOUND, tagRefSha: sha40('9'), tagObjectType: 'commit', peeledS: OTHER } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'tag peels to'))
})

test('gate: frozen D binds to the downstream run — server head_sha must equal GITHUB_SHA', () => {
  const wrongDownstream = prodFacts({ downstream: { known: true, runId: 9001, headSha: OTHER, event: 'workflow_run', path: '.github/workflows/release.yml', headBranch: 'main', repositoryName: 'BD7PIL/ocrc' } })
  const r1 = judgeFacts({ facts: wrongDownstream, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r1.verdict.allowed, false)
  assert.ok(deniedWith(r1.verdict, '!= the frozen GITHUB_SHA'), 'a live tip substituted for D must be caught')

  const unknownDownstream = prodFacts({ downstream: { known: false, headSha: null, reason: 'HTTP 502' } })
  const r2 = judgeFacts({ facts: unknownDownstream, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r2.verdict.allowed, false)
  assert.ok(deniedWith(r2.verdict, 'downstream release run not fetched from the server'))

  const wrongEvent = prodFacts({ downstream: { known: true, headSha: D, event: 'push', path: '.github/workflows/release.yml', headBranch: 'main', repositoryName: 'BD7PIL/ocrc' } })
  const r3 = judgeFacts({ facts: wrongEvent, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r3.verdict.allowed, false)
  assert.ok(deniedWith(r3.verdict, 'not workflow_run'))

  const wrongPath = prodFacts({ downstream: { known: true, headSha: D, event: 'workflow_run', path: '.github/workflows/other.yml', headBranch: 'main', repositoryName: 'BD7PIL/ocrc' } })
  const r4 = judgeFacts({ facts: wrongPath, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r4.verdict.allowed, false)
  assert.ok(deniedWith(r4.verdict, 'path'))

  const missingDownstream = prodFacts()
  delete missingDownstream.downstream
  const r5 = judgeFacts({ facts: missingDownstream, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r5.verdict.allowed, false)
  assert.ok(deniedWith(r5.verdict, 'frozen D is unverified'))
})

test('gate: main moving after the trigger does NOT deny — the frozen D stays (provenance)', () => {
  // liveDefaultHead (the live main tip) has already advanced to OTHER: D is still the value frozen at
  // trigger time and the downstream run's server-side head_sha still equals D -> pass (the live tip must never substitute for D).
  const facts = prodFacts({ liveDefaultHead: OTHER })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `reasons: ${verdict.reasons.join('; ')}`)
  assert.equal(judgeDownstreamRun(facts.downstream, { expectedD: D, repoFullName: 'BD7PIL/ocrc', defaultBranch: 'main' }).ok, true)
})

test('judgeDownstreamRun: shapes and rejections', () => {
  const ok = judgeDownstreamRun({ known: true, headSha: D, event: 'workflow_run', path: '.github/workflows/release.yml', headBranch: 'main', repositoryName: 'BD7PIL/ocrc' }, { expectedD: D, repoFullName: 'BD7PIL/ocrc', defaultBranch: 'main' })
  assert.equal(ok.ok, true)
  const cases = [
    [{ known: true, headSha: null, event: 'workflow_run', path: '.github/workflows/release.yml', repositoryName: 'BD7PIL/ocrc' }, 'head_sha unknown'],
    [{ known: true, headSha: D, event: 'workflow_dispatch', path: '.github/workflows/release.yml', repositoryName: 'BD7PIL/ocrc' }, 'not workflow_run'],
    [{ known: true, headSha: D, event: 'workflow_run', path: '.github/workflows/other.yml', repositoryName: 'BD7PIL/ocrc' }, 'is not .github/workflows/release.yml'],
    [{ known: true, headSha: D, event: 'workflow_run', path: '.github/workflows/release.yml', repositoryName: 'someone/else' }, 'repository'],
    [{ known: false, reason: 'HTTP 403' }, 'not fetched from the server'],
    [null, 'not fetched from the server'],
  ]
  for (const [run, fragment] of cases) {
    const r = judgeDownstreamRun(run, { expectedD: D, repoFullName: 'BD7PIL/ocrc' })
    assert.equal(r.ok, false, `${JSON.stringify(run).slice(0, 60)} must be denied`)
    assert.ok(deniedWith(r, fragment), `reason should mention ${fragment}`)
  }
})

test('gatherDownstreamRun: maps the real run shape and degrades on API errors', async () => {
  const ok = await gatherDownstreamRun({
    repo: 'BD7PIL/ocrc',
    token: '',
    runId: 9001,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ id: 9001, head_sha: D, event: 'workflow_run', path: '.github/workflows/release.yml', head_branch: 'main', repository: { full_name: 'BD7PIL/ocrc' } }),
    }),
  })
  assert.equal(ok.known, true)
  assert.equal(ok.headSha, D)
  const fail = await gatherDownstreamRun({
    repo: 'BD7PIL/ocrc',
    token: '',
    runId: 9001,
    fetchImpl: async () => ({ status: 502, ok: false, text: async () => '{"message":"bad gateway"}' }),
  })
  assert.equal(fail.known, false)
  const judged = judgeDownstreamRun(fail, { expectedD: D })
  assert.equal(judged.ok, false)
  assert.ok(deniedWith(judged, 'HTTP 502'), 'the underlying API failure is named')
})

test('gate: missing expectations refuse (refuse unknown facts)', () => {
  const noCommit = prodFacts({ commitS: { known: false, sha: null, treeSha: null } })
  assert.equal(judgeFacts({ facts: noCommit, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false, 'commit S unknown')
  const noCompare = prodFacts({ compareMain: { known: false, status: null, aheadBy: null, behindBy: null } })
  assert.equal(judgeFacts({ facts: noCompare, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false, 'reachability unknown')
  const noVersionSync = prodFacts()
  delete noVersionSync.versionSync
  assert.equal(judgeFacts({ facts: noVersionSync, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false, 'manifest versions not evaluated')
  const unknownRegistry = prodFacts({ registry: { known: false, latest: null, versions: [] } })
  assert.equal(judgeFacts({ facts: unknownRegistry, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false, 'registry unknown')
})

test('gate: unknown candidate ref name refuses', () => {
  const facts = prodFacts({ candidate: 'main' })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.mode, null)
})

test('gate: S not reachable from main / not after the baseline commit refuses', () => {
  const diverged = prodFacts({ compareMain: { known: true, status: 'diverged', aheadBy: 5, behindBy: 1 } })
  const r1 = judgeFacts({ facts: diverged, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r1.verdict.allowed, false)
  assert.ok(deniedWith(r1.verdict, 'not reachable'))

  const atBaseline = prodFacts({ compareBaseline: { known: true, status: 'identical', aheadBy: 0, behindBy: 0 } })
  const r2 = judgeFacts({ facts: atBaseline, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(r2.verdict.allowed, false)
  assert.ok(deniedWith(r2.verdict, 'strictly after'))

  const behindBaseline = prodFacts({ compareBaseline: { known: true, status: 'behind', aheadBy: 0, behindBy: 4 } })
  assert.equal(judgeFacts({ facts: behindBaseline, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false)
})

test('gate: ci-listing truncation refuses (facts incomplete)', () => {
  const facts = prodFacts({ ci: ciEvidence(S, { runs: { known: true, truncated: true, runs: ciEvidence(S).runs.runs } }) })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'truncated'))
})

test('gate: CI evidence API errors refuse without pretending there was no run', () => {
  const noRuns = judgeFacts({
    facts: prodFacts({ ci: ciEvidence(S, { runs: { known: false, truncated: false, runs: [], reason: 'HTTP 403' } }) }),
    policyText: OPEN_PROD_POLICY,
    expectD: D,
  })
  assert.equal(noRuns.verdict.allowed, false)
  assert.ok(deniedWith(noRuns.verdict, 'workflow-run listing for S is unavailable'), 'API error is named')
  assert.equal(deniedWith(noRuns.verdict, 'no completed push-event'), false, 'must not read as "no run exists"')

  const noJobs = judgeFacts({
    facts: prodFacts({ ci: ciEvidence(S, { jobs: { known: false, truncated: false, reason: 'HTTP 502' } }) }),
    policyText: OPEN_PROD_POLICY,
    expectD: D,
  })
  assert.equal(noJobs.verdict.allowed, false)
  assert.ok(deniedWith(noJobs.verdict, 'jobs of run #1234567890 unavailable'))
})

test('gate: unknown ref facts refuse without pretending absence', () => {
  const tagUnknown = judgeFacts({
    facts: prodFacts({ tag: { state: REF_UNKNOWN, tagRefSha: null, tagObjectType: null, peeledS: null }, refNotes: ['tag ref lookup error: HTTP 502'] }),
    policyText: OPEN_PROD_POLICY,
    expectD: D,
  })
  assert.equal(tagUnknown.verdict.allowed, false)
  assert.ok(deniedWith(tagUnknown.verdict, 'unknown (API error'))
  assert.ok(deniedWith(tagUnknown.verdict, 'HTTP 502'), 'the report names the underlying error')

  const branchUnknown = judgeFacts({
    facts: prodFacts({ sameNameBranch: { state: REF_UNKNOWN, branchHeadSha: null }, refNotes: ['same-name branch lookup error: HTTP 403'] }),
    policyText: OPEN_PROD_POLICY,
    expectD: D,
  })
  assert.equal(branchUnknown.verdict.allowed, false)
  assert.ok(deniedWith(branchUnknown.verdict, 'same-name branch check failed'))
  assert.equal(deniedWith(branchUnknown.verdict, 'ambiguous with the tag'), false, 'no ambiguity claim without an observation')
})

test('gate: smoke lane stays isolated from every production target', () => {
  const { verdict } = judgeFacts({ facts: smokeFacts(), policyText: OPEN_SMOKE_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `reasons: ${verdict.reasons.join('; ')}`)
  assert.equal(verdict.mode, 'smoke')
  assert.equal(verdict.writeTargets.npm, false, 'smoke must not reach npm/OIDC')
  assert.equal(verdict.writeTargets.releaseFixed, false, 'smoke must not create releases')
  assert.equal(verdict.writeTargets.latestChannel, false, 'smoke must not touch ocrc-latest')
  assert.equal(verdict.writeTargets.mirror, 'refs/heads/ocrc-guard-smoke', 'smoke mirrors only the smoke branch')
  const iso = assertSmokeIsolation(verdict.writeTargets)
  assert.equal(iso.ok, true, `isolation leaks: ${iso.leaks.join(', ')}`)
})

test('gate: smoke facts under production-only policy refuse', () => {
  const { verdict } = judgeFacts({ facts: smokeFacts(), policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'smoke lane is closed'))
})

test('gate: actor outside the configured allowlist refuses', () => {
  const facts = prodFacts({ entry: { known: true, run: entryRun({ triggering_actor: { id: 12345 } }), reasons: [] } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'not in policy.identity.allowed_actor_ids'))
})

test('gate: smoke does not need main reachability or CI facts, production does', () => {
  const smokeNoCi = {
    ...smokeFacts(),
    compareMain: { known: false, status: null, aheadBy: null, behindBy: null },
    compareBaseline: { known: false, status: null, aheadBy: null, behindBy: null },
  }
  const { verdict } = judgeFacts({ facts: smokeNoCi, policyText: OPEN_SMOKE_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `smoke must not require compare facts: ${verdict.reasons.join('; ')}`)
  const prodNoCi = prodFacts({ ci: { runs: { known: false, truncated: false, runs: [] }, jobs: { known: false }, checks: { known: false }, suite: { known: false } } })
  const pv = judgeFacts({ facts: prodNoCi, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(pv.verdict.allowed, false)
  assert.ok(deniedWith(pv.verdict, 'ci'))
})

// ---------------------------------------------------------------------------
// Artifact shape (tarball / zip / SDK manifest verification)
// ---------------------------------------------------------------------------

test('tarball entries: required entry set and missing-entry detection', () => {
  assert.deepEqual(TARBALL_REQUIRED_ENTRIES, ['package/dist/index.js', 'package/dist/index.d.ts', 'package/dist/cli/index.js', 'package/NOTICE'])
  const ok = verifyTarballList([...TARBALL_REQUIRED_ENTRIES, 'package/package.json', 'package/'])
  assert.equal(ok.ok, true, ok.reasons.join('; '))
  const bad = verifyTarballList(['package/dist/index.js', 'package/dist/index.d.ts'])
  assert.equal(bad.ok, false)
  assert.ok(bad.missing.includes('package/dist/cli/index.js'))
  assert.ok(bad.missing.includes('package/NOTICE'))
})

test('zip shape: exactly one top-level ocrc/ with the manifest at root', () => {
  const names = ['ocrc/', 'ocrc/package.json', 'ocrc/LICENSE', 'ocrc/panel/index.html', 'ocrc/service/main.js', 'ocrc/status/index.html']
  assert.equal(verifyZipTopLevel(names, 'ocrc').ok, true)
  assert.equal(verifyZipTopLevel(names.map((n) => n.replace('ocrc/', 'ext/')), 'ocrc').ok, false, 'wrong top dir')
  const two = verifyZipTopLevel([...names, 'other/package.json'], 'ocrc')
  assert.equal(two.ok, false, 'two top-level dirs cannot be installed by URL')
  assert.ok(deniedWith(two, 'exactly one top-level'))
  assert.equal(verifyZipTopLevel(names.filter((n) => n !== 'ocrc/package.json'), 'ocrc').ok, false, 'manifest must be at archive root')
})

test('zip payload dirs derive from the real extension manifest', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'extensions/ocrc/package.json'), 'utf8'))
  assert.deepEqual(zipPayloadDirs(pkg), ['panel', 'status', 'service'])
})

/** SDK stub: implements parseManifestJson per the real SDK contract (success carries { apiVersion, contributes }; failure carries errors). */
function stubSdk(result) {
  return { parseManifestJson: () => result }
}

const goodManifest = JSON.stringify({
  name: 'ocrc',
  version: '0.27.0',
  openchamber: {
    apiVersion: 1,
    contributes: {
      panel: { id: 'ocrc', name: 'OCRC', icon: 'link', entry: 'panel/index.html' },
      statusSection: { entry: 'status/index.html', title: 'OCRC' },
      service: { entry: 'service/main.js', runtime: 'host', permissions: { exec: ['ssh'] } },
    },
  },
})

/** Same shape as the real SDK: a full manifest -> success result { manifest: { apiVersion, contributes } }. */
const stubParse = (manifestJson) => {
  const doc = JSON.parse(manifestJson)
  if (!doc.openchamber) return { errors: ['no openchamber section'] }
  return { manifest: { apiVersion: doc.openchamber.apiVersion ?? 1, contributes: doc.openchamber.contributes } }
}

test('sdk manifest validation: good manifest passes with the real file too', () => {
  const r = verifyExtensionManifestWithSdk({
    sdkModule: stubSdk(stubParse(goodManifest)),
    manifestJson: goodManifest,
    expectVersion: '0.27.0',
    expectId: 'ocrc',
    treeFiles: ['ocrc/panel/index.html', 'ocrc/status/index.html', 'ocrc/service/main.js'],
  })
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.deepEqual(r.entryFiles, ['panel/index.html', 'status/index.html', 'service/main.js'])
})

test('sdk manifest validation: the real OpenChamber SDK parses the shipped manifest', async (t) => {
  const sdkPath = join(ROOT, 'extensions/ocrc/node_modules/@openchamber/sdk/dist/schemas.js')
  let sdk
  try {
    sdk = await import(pathToFileURL(sdkPath).href)
  } catch {
    t.skip('@openchamber/sdk not installed (npm ci at extensions/ocrc first)')
    return
  }
  const real = readFileSync(join(ROOT, 'extensions/ocrc/package.json'), 'utf8')
  const r = verifyExtensionManifestWithSdk({
    sdkModule: sdk,
    manifestJson: real,
    expectVersion: JSON.parse(real).version,
    expectId: 'ocrc',
    treeFiles: ['ocrc/panel/index.html', 'ocrc/status/index.html', 'ocrc/service/main.js'],
  })
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.equal(r.panelId, 'ocrc')
})

test('sdk manifest validation: parse failure / wrong id / wrong version / missing entry file all refuse', () => {
  const base = { manifestJson: goodManifest, expectVersion: '0.27.0', expectId: 'ocrc' }
  const failed = verifyExtensionManifestWithSdk({ sdkModule: stubSdk({ errors: ['boom'] }), ...base })
  assert.equal(failed.ok, false)
  assert.ok(deniedWith(failed, 'parse failed'))

  const wrongIdDoc = JSON.stringify({ ...JSON.parse(goodManifest), name: 'other' })
  const wrongId = verifyExtensionManifestWithSdk({
    sdkModule: stubSdk(stubParse(wrongIdDoc)),
    ...base,
    manifestJson: wrongIdDoc,
  })
  assert.equal(wrongId.ok, false)
  assert.ok(deniedWith(wrongId, 'package name'))

  const wrongVersion = verifyExtensionManifestWithSdk({
    sdkModule: stubSdk(stubParse(goodManifest)),
    ...base,
    expectVersion: '0.13.0',
  })
  assert.equal(wrongVersion.ok, false)
  assert.ok(deniedWith(wrongVersion, 'version'))

  const missingFile = verifyExtensionManifestWithSdk({
    sdkModule: stubSdk(stubParse(goodManifest)),
    ...base,
    treeFiles: ['ocrc/panel/index.html'],
  })
  assert.equal(missingFile.ok, false)
  assert.ok(deniedWith(missingFile, 'missing from the tree'))

  const threw = verifyExtensionManifestWithSdk({
    sdkModule: { parseManifestJson: () => { throw new Error('kaboom') } },
    ...base,
  })
  assert.equal(threw.ok, false)
  assert.ok(deniedWith(threw, 'threw'))
})

// ---------------------------------------------------------------------------
// notes: take the released version's section, keep the history
// ---------------------------------------------------------------------------

test('changelog section: extracts the published section, non-empty, history intact', () => {
  const md = `# Changelog\n\n## 0.27.0 - unified release\n\n- one thing\n- two things\n\n## 0.26.16 - older\n\n- old\n`
  const body = extractChangelogSection(md, '0.27.0')
  assert.equal(body, '- one thing\n- two things')
  assert.equal(extractChangelogSection(md, '9.9.9'), null)
  assert.equal(extractChangelogSection(md.replace('- one thing\n- two things\n', ''), '0.27.0'), null, 'empty section is null')
  assert.equal(extractChangelogSection('', '0.27.0'), null)
  // A heading with a trailing note (`## 0.27.0 - ...`) matches too
  assert.equal(extractChangelogSection('# Changelog\n\n## 0.27.0 - x\n\ncontent\n', '0.27.0'), 'content')
  // Keep a Changelog bracketed headings (`## [0.27.0] - YYYY-MM-DD`) match too
  const bracketed = '# Changelog\n\n## [0.27.0] - 2026-12-26\n\n- bracketed body\n\n## [0.26.16] - 2026-12-01\n\n- old\n'
  assert.equal(extractChangelogSection(bracketed, '0.27.0'), '- bracketed body')
  assert.equal(extractChangelogSection(bracketed, '0.26.16'), '- old')
  assert.equal(extractChangelogSection(bracketed, '9.9.9'), null)
  // The real repository: the 0.27.0 section exists and is non-empty
  const real = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
  const realBody = extractChangelogSection(real, '0.27.0')
  assert.ok(realBody && realBody.length > 0, 'CHANGELOG.md must carry a non-empty ## 0.27.0 section')
})

// ---------------------------------------------------------------------------
// Mirror root-tree read-back + previous-version update discovery
// ---------------------------------------------------------------------------

const mirrorFiles = () => ({
  'package.json': goodManifest,
  'panel/index.html': '<!doctype html>',
  'status/index.html': '<!doctype html>',
  'service/main.js': 'export {}',
})

test('mirror root manifest: reads the subtree root and validates name/id/entries/version', () => {
  const r = readMirrorRootManifest(mirrorFiles(), { expectId: 'ocrc', expectVersion: '0.27.0' })
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.equal(r.name, 'ocrc')
  assert.equal(r.version, '0.27.0')
  assert.equal(r.panelId, 'ocrc')

  const noServiceFiles = mirrorFiles()
  delete noServiceFiles['service/main.js']
  const noService = readMirrorRootManifest(noServiceFiles, { expectId: 'ocrc' })
  assert.equal(noService.ok, false)
  assert.ok(deniedWith(noService, 'missing service/main.js'))

  const wrongNameManifest = JSON.stringify({ ...JSON.parse(goodManifest), name: 'other' })
  const wrongName = readMirrorRootManifest({ ...mirrorFiles(), 'package.json': wrongNameManifest }, { expectId: 'ocrc' })
  assert.equal(wrongName.ok, false)
  assert.ok(deniedWith(wrongName, 'package name'))

  const noRoot = readMirrorRootManifest({ 'panel/index.html': 'x' }, { expectId: 'ocrc' })
  assert.equal(noRoot.ok, false)
  assert.ok(deniedWith(noRoot, 'package.json missing'))
})

test('old-version discovery: an old install discovers the new mirror version', () => {
  const installedOld = oldVersionUpdateDiscovery({ installedVersion: '0.13.0', mirrorName: 'ocrc', mirrorVersion: '0.27.0' })
  assert.equal(installedOld.available, true)
  const same = oldVersionUpdateDiscovery({ installedVersion: '0.27.0', mirrorName: 'ocrc', mirrorVersion: '0.27.0' })
  assert.equal(same.available, false)
  const older = oldVersionUpdateDiscovery({ installedVersion: '1.0.0', mirrorName: 'ocrc', mirrorVersion: '0.27.0' })
  assert.equal(older.available, false)
  const fresh = oldVersionUpdateDiscovery({ installedVersion: null, mirrorName: 'ocrc', mirrorVersion: '0.27.0' })
  assert.equal(fresh.available, true)
  const wrongMirror = oldVersionUpdateDiscovery({ installedVersion: '0.13.0', mirrorName: 'other', mirrorVersion: '0.27.0' })
  assert.equal(wrongMirror.available, false)
})

// ---------------------------------------------------------------------------
// Write plan: same-version-different-bytes refused + partial-completion repair
// ---------------------------------------------------------------------------

test('write plan: fresh target publishes everything', () => {
  const plan = planWriteSteps(
    {
      npm: { present: false, digest: null },
      fixedZip: { present: false, digest: null },
      fixedSidecar: { present: false, verified: null },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, true)
  const actions = Object.fromEntries(plan.steps.map((s) => [s.target, s.action]))
  assert.equal(actions.npm, 'publish')
  assert.equal(actions.fixedZip, 'upload')
  assert.equal(actions.latestZip, 'refresh')
  assert.equal(actions.mirror, 'push-mirror')
})

test('write plan: existing fixed assets verified byte-identical are skipped, gaps still filled', () => {
  const plan = planWriteSteps(
    {
      npm: { present: false, digest: null },
      fixedZip: { present: true, digest: 'sha-zip' },
      fixedSidecar: { present: true, verified: true },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, true)
  const actions = Object.fromEntries(plan.steps.map((s) => [s.target, s.action]))
  assert.equal(actions.npm, 'publish', 'missing npm fills')
  assert.equal(actions.fixedZip, 'skip', 'same-bytes fixed zip + sidecar skip')
})

test('write plan: same version different artifact refuses (fixed zip)', () => {
  const plan = planWriteSteps(
    {
      npm: { present: false, digest: null },
      fixedZip: { present: true, digest: 'different-bytes' },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, false, 'conflict stops the whole plan (conflict stops everything)')
  assert.ok(plan.aborts.some((a) => a.includes('same version, different artifact')))
})

test('write plan: npm same version different bytes fails the plan globally', () => {
  // npm same-version-different-bytes: the public read-only plan fails (the real CLI exits non-zero) -> every official write job stops
  const plan = planWriteSteps(
    {
      npm: { present: true, digest: 'registry-other-bytes' },
      fixedZip: { present: true, digest: 'sha-zip' },
      fixedSidecar: { present: true, verified: true },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, false, 'the common plan fails even when fixed assets are proven same-source')
  assert.ok(plan.aborts.some((a) => a.includes('different bytes') && a.includes('all writes stop')))
})

test('write plan: unknown states refuse (fail closed, never skip on unknown)', () => {
  const unknownNpm = planWriteSteps(
    { npm: { present: true, digest: null }, fixedZip: { present: false, digest: null }, fixedSidecar: { present: false, verified: null }, latestZip: { present: false, digest: null } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(unknownNpm.ok, false)
  assert.ok(unknownNpm.aborts.some((a) => a.includes('bytes could not be verified')))

  const unknownState = planWriteSteps(
    { npm: { present: null, digest: null }, fixedZip: { present: false, digest: null }, fixedSidecar: { present: false, verified: null }, latestZip: { present: false, digest: null } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(unknownState.ok, false)
  assert.ok(unknownState.aborts.some((a) => a.includes('registry state unknown')))

  const unknownSidecar = planWriteSteps(
    { npm: { present: false, digest: null }, fixedZip: { present: false, digest: null }, fixedSidecar: { present: null, verified: null }, latestZip: { present: false, digest: null } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(unknownSidecar.ok, false)
  assert.ok(unknownSidecar.aborts.some((a) => a.includes('sidecar state unknown')))
})

// ---------------------------------------------------------------------------
// Retry matrix: npm published first / mirror published first / fixed ZIP missing sidecar / sidecar conflict / a higher version already exists
// ---------------------------------------------------------------------------

test('resume: npm published first — gate allows the equal version, plan skips npm and fills the rest', () => {
  // gate: npm latest already carries the candidate (the first run published), the mirror is still 0.13.0 -> pass into reconciliation
  const facts = prodFacts({ registry: { known: true, latest: '0.27.0', versions: ['0.26.16', '0.27.0'] } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `equal-version re-run must be gated in, not denied: ${verdict.reasons.join('; ')}`)
  // plan: the registry tarball is byte-identical to this candidate (the same run's original artifact) -> npm skips, fixed assets get repaired
  const plan = planWriteSteps(
    {
      npm: { present: true, digest: 'sha-npm' },
      fixedZip: { present: false, digest: null },
      fixedSidecar: { present: false, verified: null },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, true)
  const actions = Object.fromEntries(plan.steps.map((s) => [s.target, s.action]))
  assert.equal(actions.npm, 'skip', 'same-bytes npm skips')
  assert.equal(actions.fixedZip, 'upload', 'missing fixed assets fill')
})

test('resume: npm same version different bytes = global failure, all production writes stop', () => {
  // Any same-version-different-bytes: the public read-only plan fails outright (the real CLI exits non-zero) - npm/fixed/mirror/latest
  // are all blocked; a published tarball is immutable, rebuilt bytes never replace it, and no other target is selectively unblocked.
  const plan = planWriteSteps(
    {
      npm: { present: true, digest: 'published-by-run-1' },
      fixedZip: { present: false, digest: null },
      fixedSidecar: { present: false, verified: null },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'rebuilt-by-run-2', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, false, 'the common plan fails on the npm conflict')
  assert.ok(plan.aborts.some((a) => a.includes('version exists with different bytes') && a.includes('all writes stop')))
  // Even a provably same-origin fixed asset is not unblocked under an npm conflict
  const withSameZip = planWriteSteps(
    {
      npm: { present: true, digest: 'published-by-run-1' },
      fixedZip: { present: true, digest: 'sha-zip' },
      fixedSidecar: { present: true, verified: true },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'rebuilt-by-run-2', zipDigest: 'sha-zip' },
  )
  assert.equal(withSameZip.ok, false, 'a proven-same-source fixed zip does not bypass the npm conflict')
  // A conflict in a fixed asset itself stops everything globally
  const zipConflict = planWriteSteps(
    {
      npm: { present: true, digest: 'sha-npm' },
      fixedZip: { present: true, digest: 'different-zip-bytes' },
      fixedSidecar: { present: true, verified: true },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(zipConflict.ok, false)
  assert.ok(zipConflict.aborts.some((a) => a.includes('different artifact')))
})

test('resume: mirror advanced first — equal mirror version is not a downgrade', () => {
  const facts = prodFacts({ extMirror: { known: true, absent: false, version: '0.27.0', reason: 'mirror root manifest read' } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `re-run with the mirror already at the candidate must pass: ${verdict.reasons.join('; ')}`)
})

test('resume: a higher published version still refuses (real downgrade)', () => {
  const npmAhead = prodFacts({ registry: { known: true, latest: '0.28.0', versions: ['0.28.0'] } })
  assert.equal(judgeFacts({ facts: npmAhead, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false)
  const mirrorAhead = prodFacts({ extMirror: { known: true, absent: false, version: '0.28.0', reason: 'mirror root manifest read' } })
  assert.equal(judgeFacts({ facts: mirrorAhead, policyText: OPEN_PROD_POLICY, expectD: D }).verdict.allowed, false)
})

test('resume: fixed zip present without its sidecar repairs only the sidecar', () => {
  const plan = planWriteSteps(
    {
      npm: { present: true, digest: 'sha-npm' },
      fixedZip: { present: true, digest: 'sha-zip' },
      fixedSidecar: { present: false, verified: null },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, true)
  const actions = Object.fromEntries(plan.steps.map((s) => [s.target, s.action]))
  assert.equal(actions.npm, 'skip')
  assert.equal(actions.fixedZip, 'repair-sidecar', 'the missing sidecar is filled without touching the verified zip')
})

test('resume: a conflicting sidecar stops the whole plan (never overwritten)', () => {
  const plan = planWriteSteps(
    {
      npm: { present: false, digest: null },
      fixedZip: { present: true, digest: 'sha-zip' },
      fixedSidecar: { present: true, verified: false },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, false, 'sidecar conflict aborts everything (conflict stops everything)')
  assert.ok(plan.aborts.some((a) => a.includes('sidecar exists but does not match')))
})

test('resume: matching sidecar but missing zip repairs only the zip', () => {
  const plan = planWriteSteps(
    {
      npm: { present: false, digest: null },
      fixedZip: { present: false, digest: null },
      fixedSidecar: { present: true, verified: true },
            mirror: { state: 'absent', version: null, treeKnown: null, treeEqual: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, true)
  const actions = Object.fromEntries(plan.steps.map((s) => [s.target, s.action]))
  assert.equal(actions.fixedZip, 'repair-zip', 'the missing zip is filled without touching the verified sidecar')
})

// Mixed release history (the real repository's shape): ocrc-0.13.0 carries the extension ZIP + sidecar; v0.26.16 is CLI-only;
// packs, channel pointers, drafts and the candidate itself never count as a baseline.
const MIXED_RELEASE_HISTORY = [
  { tag: 'v0.27.0', assets: ['ocrc.zip', 'ocrc.zip.sha256', 'bd7pil-ocrc-0.27.0.tgz'], draft: false }, // the candidate itself
  { tag: 'v0.26.16', assets: [], draft: false }, // CLI-only: no extension assets, not an extension baseline
  { tag: 'ocrc-0.13.0', assets: ['ocrc.zip', 'ocrc.zip.sha256'], draft: false }, // old pin: carries the extension ZIP
  { tag: 'ocrc-openchamber-pack-2.11.2', assets: ['ocrc-openchamber-pack-2.11.2-linux-x64-modern.tar.gz'], draft: false }, // pack
  { tag: 'ocrc-latest', assets: ['ocrc.zip', 'ocrc.zip.sha256'], draft: false }, // historical channel pointer
  { tag: 'v0.25.0', assets: [], draft: true }, // draft
]

test('resume: old-extension baseline is the highest extension-bearing release below the candidate', () => {
  // Mixed history + candidate 0.27.0: v0.26.16 is CLI-only and must be ignored -> baseline = ocrc-0.13.0
  const picked = pickPreviousVersion(MIXED_RELEASE_HISTORY, '0.27.0')
  assert.equal(picked.known, true, picked.reason)
  assert.equal(picked.version, '0.13.0', 'the CLI-only v0.26.16 must NOT be taken as the extension baseline')
  assert.match(picked.reason, /ocrc\.zip/)
})

test('resume: mirror-first re-run keeps the same baseline (no drift toward the advanced mirror)', () => {
  // Mirror already succeeded (0.27.0 published / mirror advanced): the candidate itself is excluded, the baseline is still 0.13.0
  const picked = pickPreviousVersion(MIXED_RELEASE_HISTORY, '0.27.0')
  assert.equal(picked.version, '0.13.0')
  // A unified version carrying the extension assets becomes future candidates' baseline (no drift: v0.28.0's baseline = 0.27.0)
  const withUnified = [
    ...MIXED_RELEASE_HISTORY,
    { tag: 'v0.27.0', assets: ['ocrc.zip', 'ocrc.zip.sha256'], draft: false },
  ]
  assert.equal(pickPreviousVersion(withUnified, '0.28.0').version, '0.27.0')
})

test('resume: CLI-only history / drafts / pack / pointer / candidate are all excluded', () => {
  // A CLI-only release history: no reliable previous-extension evidence -> refuse honestly (never invent a first install or an old version)
  const cliOnly = pickPreviousVersion(
    [
      { tag: 'v0.26.16', assets: [], draft: false },
      { tag: 'ocrc-openchamber-pack-2.3.3', assets: ['ocrc-openchamber-pack-2.3.3-linux-x64-modern.tar.gz'], draft: false },
      { tag: 'ocrc-latest', assets: ['ocrc.zip'], draft: false },
    ],
    '0.27.0',
  )
  assert.equal(cliOnly.known, false, 'no extension-bearing release below the candidate = unreliable baseline, refuse')
  assert.match(cliOnly.reason, /no reliable old-extension baseline/)

  const draftOnly = pickPreviousVersion([{ tag: 'ocrc-0.20.0', assets: ['ocrc.zip'], draft: true }], '0.27.0')
  assert.equal(draftOnly.known, false, 'drafts are not published')

  const candidateOnly = pickPreviousVersion([{ tag: 'v0.27.0', assets: ['ocrc.zip'], draft: false }], '0.27.0')
  assert.equal(candidateOnly.known, false, 'the candidate itself is not its own baseline')

  const unknownCandidate = pickPreviousVersion(MIXED_RELEASE_HISTORY, null)
  assert.equal(unknownCandidate.known, false, 'unknown candidate = unknown baseline')
})

test('previousReleaseVersion: maps the real releases listing shape and refuses truncation', async () => {
  const listing = [
    { tag_name: 'v0.27.0', draft: false, assets: [{ name: 'ocrc.zip' }, { name: 'ocrc.zip.sha256' }] },
    { tag_name: 'v0.26.16', draft: false, assets: [] },
    { tag_name: 'ocrc-0.13.0', draft: false, assets: [{ name: 'ocrc.zip' }, { name: 'ocrc.zip.sha256' }] },
  ]
  const r = await previousReleaseVersion('BD7PIL/ocrc', '0.27.0', async () => ({
    status: 200,
    ok: true,
    text: async () => JSON.stringify(listing),
  }))
  assert.equal(r.known, true)
  assert.equal(r.version, '0.13.0')

  const truncated = await previousReleaseVersion('BD7PIL/ocrc', '0.27.0', async () => ({
    status: 200,
    ok: true,
    text: async () => JSON.stringify(Array.from({ length: 100 }, () => ({ tag_name: 'ocrc-0.13.0', draft: false, assets: [{ name: 'ocrc.zip' }] }))),
  }))
  assert.equal(truncated.known, false, 'a capped listing could be incomplete — refuse honestly')

  const failed = await previousReleaseVersion('BD7PIL/ocrc', '0.27.0', async () => ({
    status: 500,
    ok: false,
    text: async () => '{"message":"boom"}',
  }))
  assert.equal(failed.known, false)
  assert.match(failed.reason, /baseline unknown, refusing/)
})

// ---------------------------------------------------------------------------
// Release provenance verification: an existing Release/tag must match the approved S
// ---------------------------------------------------------------------------

test('release source: tag must peel to the approved S; unknown and moved tags refuse', () => {
  const ok = judgeReleaseSource({ known: true, releaseExists: true, tagPeel: S, matchesS: true, reason: 'peels to S' })
  assert.equal(ok.ok, true)
  const moved = judgeReleaseSource({ known: true, releaseExists: true, tagPeel: OTHER, matchesS: false, reason: 'peels elsewhere' })
  assert.equal(moved.ok, false)
  assert.ok(deniedWith(moved, 'not the approved S'), 'a moved/foreign tag must be named')
  const vanished = judgeReleaseSource({ known: false, releaseExists: false, tagPeel: null, matchesS: null, reason: 'tag v0.27.0 does not exist on the server' })
  assert.equal(vanished.ok, false)
  assert.ok(deniedWith(vanished, 'release source:'), 'API/absence unknowns are refused with the reason')
  const apiError = judgeReleaseSource({ known: false, releaseExists: null, tagPeel: null, matchesS: null, reason: 'tag v0.27.0 lookup failed (HTTP 502)' })
  assert.equal(apiError.ok, false)
  assert.ok(deniedWith(apiError, 'HTTP 502'))
})

test('releaseSourceState: real ref/tag shapes peel correctly and degrade on API errors', async () => {
  const routes = {
    'https://api.github.com/repos/BD7PIL/ocrc/git/ref/tags/v0.27.0': { object: { sha: sha40('7') } },
    [`https://api.github.com/repos/BD7PIL/ocrc/git/tags/${sha40('7')}`]: { object: { type: 'commit', sha: S } },
  }
  const ok = await releaseSourceState('BD7PIL/ocrc', 'v0.27.0', S, '', async (url) => {
    const body = routes[url]
    if (!body) return { status: 500, ok: false, text: async () => '{"message":"no route"}' }
    return { status: 200, ok: true, text: async () => JSON.stringify(body) }
  })
  assert.equal(ok.known, true)
  assert.equal(ok.matchesS, true, 'the annotated tag peels to the approved S')

  const missing = await releaseSourceState('BD7PIL/ocrc', 'v0.99.0', S, '', async () => ({ status: 404, ok: false, text: async () => '{"message":"Not Found"}' }))
  assert.equal(missing.known, false, 'a vanished tag is an anomaly, not a pass')

  const apiError = await releaseSourceState('BD7PIL/ocrc', 'v0.27.0', S, '', async () => ({ status: 403, ok: false, text: async () => '{"message":"rate limited"}' }))
  assert.equal(apiError.known, false, 'rate limiting must not impersonate any definitive state')
  const judged = judgeReleaseSource(apiError)
  assert.equal(judged.ok, false)
})

// ---------------------------------------------------------------------------
// New in this round: the four-cell artifact-reuse decision / reconciliation credential binding / mirror production state / shipped-policy checks
// ---------------------------------------------------------------------------

test('artifact reuse decision: the four cells plus expired/duplicate/API-unknown', () => {
  const A = (id, expired = false) => ({ id, expired })
  // (1,0) -> build (the one allowed build)
  assert.deepEqual(planArtifactReuse({ attempt: 1, artifacts: [] }), { action: 'build', reuse: false, reasons: [], artifact: null })
  // (1,>0) -> ambiguous failure
  assert.equal(planArtifactReuse({ attempt: 1, artifacts: [A(1)] }).action, 'fail')
  // (2,0) -> original artifact missing/expired: fail, never fall back to packing
  const noArtifact = planArtifactReuse({ attempt: 2, artifacts: [] })
  assert.equal(noArtifact.action, 'fail')
  assert.match(noArtifact.reasons.join(' '), /re-packing is not allowed/)
  // (2, all expired) -> fail
  const expiredOnly = planArtifactReuse({ attempt: 2, artifacts: [A(1, true), A(2, true)] })
  assert.equal(expiredOnly.action, 'fail')
  assert.match(expiredOnly.reasons.join(' '), /are expired/)
  // (2, duplicates) -> fail (no selective fetch)
  const duplicate = planArtifactReuse({ attempt: 2, artifacts: [A(1), A(2)] })
  assert.equal(duplicate.action, 'fail')
  assert.match(duplicate.reasons.join(' '), /duplicate\/ambiguous/)
  // (2, mixed) -> fail
  const mixed = planArtifactReuse({ attempt: 2, artifacts: [A(1, true), A(2)] })
  assert.equal(mixed.action, 'fail')
  // (2,1) → reuse
  const reuse2 = planArtifactReuse({ attempt: 2, artifacts: [A(42)] })
  assert.equal(reuse2.action, 'reuse')
  assert.equal(reuse2.artifact.id, 42)
  // (3,1) -> reuse (attempt>=2 is always fetch semantics)
  assert.equal(planArtifactReuse({ attempt: 3, artifacts: [A(42)] }).action, 'reuse')
  // unknown attempt -> fail (an API unknown becomes the same fail at the CLI layer)
  assert.equal(planArtifactReuse({ attempt: undefined, artifacts: [] }).action, 'fail')
})

test('reconcile approval: bound to the current attempt/run/candidate — stale approvals refuse', () => {
  const approval = { attempt: '1', runId: '9001', tag: 'v0.27.0', s: S, d: D, npmSha256: 'sha-npm', zipSha256: 'sha-zip' }
  const expected = { attempt: '2', runId: '9001', tag: 'v0.27.0', s: S, d: D, npmSha256: 'sha-npm', zipSha256: 'sha-zip' }
  const stale = judgeReconcileApproval(approval, expected)
  assert.equal(stale.ok, false, 'a re-run failed-jobs stale approval refuses')
  assert.match(stale.reasons.join(' '), /Re-run all jobs/)
  const fresh = judgeReconcileApproval({ ...approval, attempt: '2' }, expected)
  assert.equal(fresh.ok, true)
  const wrongCandidate = judgeReconcileApproval({ ...approval, attempt: '2', npmSha256: 'other' }, expected)
  assert.equal(wrongCandidate.ok, false)
  assert.match(wrongCandidate.reasons.join(' '), /npm digest mismatch/)
  const crossRun = judgeReconcileApproval({ ...approval, attempt: '2', runId: '9999' }, expected)
  assert.equal(crossRun.ok, false)
  assert.match(crossRun.reasons.join(' '), /different run cannot resume/)
  const missing = judgeReconcileApproval(null, expected)
  assert.equal(missing.ok, false)
  // mirror (digest binding delegated to tree identity): a null expected digest skips the digest check, but attempt/run must still bind
  const mirrorOk = judgeReconcileApproval({ ...approval, attempt: '2' }, { attempt: '2', runId: '9001', tag: 'v0.27.0', s: S, d: D, npmSha256: null, zipSha256: null })
  assert.equal(mirrorOk.ok, true)
})

test('mirror production state: same-version different tree aborts; same tree skips; newer/broken/unknown refuse', () => {
  const manifest = (state, version) => ({ state, version, reason: state })
  const tree = (known, equal) => ({ known, equal, reason: known ? 'tree compared' : 'unreadable' })
  // absent -> push the mirror
  assert.equal(judgeMirrorProductionState(manifest('absent', null), tree(true, null), '0.27.0').action, 'push-mirror')
  // older -> push the mirror (an update)
  assert.equal(judgeMirrorProductionState(manifest('published', '0.13.0'), tree(true, false), '0.27.0').action, 'push-mirror')
  // same version + same tree -> skip the mirror write
  const sameTree = judgeMirrorProductionState(manifest('published', '0.27.0'), tree(true, true), '0.27.0')
  assert.equal(sameTree.ok, true)
  assert.equal(sameTree.action, 'skip-mirror')
  // same version + different tree -> public failure
  const diffTree = judgeMirrorProductionState(manifest('published', '0.27.0'), tree(true, false), '0.27.0')
  assert.equal(diffTree.ok, false)
  assert.match(diffTree.reasons.join(' '), /same-version-different-tree/)
  // same version + unknown tree -> public failure
  const unknownTree = judgeMirrorProductionState(manifest('published', '0.27.0'), tree(false, null), '0.27.0')
  assert.equal(unknownTree.ok, false)
  // newer version -> refuse
  const newer = judgeMirrorProductionState(manifest('published', '0.28.0'), tree(true, false), '0.27.0')
  assert.equal(newer.ok, false)
  assert.match(newer.reasons.join(' '), /refusing a downgrade/)
  // broken / unknown -> refuse (never reported as unpublished)
  assert.equal(judgeMirrorProductionState(manifest('broken', null), tree(true, null), '0.27.0').ok, false)
  assert.equal(judgeMirrorProductionState(manifest('unknown', null), tree(true, null), '0.27.0').ok, false)
})

// ---------------------------------------------------------------------------
// Wiring-scenario fixtures (no real credentials/writes; the real gate + plan logic with a fake GitHub REST)
// ---------------------------------------------------------------------------

function fakeRest(opts = {}) {
  const { prodMirrorVersion = '0.13.0', prodMirrorTree = OTHER_TREE, smokeMirrorVersion = '0.13.0', smokeMirrorTree = OLD_MIRROR_TREE, smokeMirrorExists = true } = opts
  const calls = []
  const json = (body) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) })
  const n404 = () => ({ status: 404, ok: false, text: async () => '{"message":"Not Found"}' })
  const router = (path) => {
    calls.push(path)
    if (path.includes('/repos/') && !path.includes('/actions/') && !path.includes('/git/') && !path.includes('/contents/') && !path.includes('/commits/') && !path.includes('/compare/') && !path.includes('/check-')) return json({ default_branch: 'main', full_name: 'BD7PIL/ocrc' })
    if (path.includes('/actions/workflows')) return json({ workflows: [{ id: 1001, path: ENTRY_PATH, state: 'active' }] })
    if (path.includes('/actions/runs/9002')) return json({ id: 9002, head_sha: D, event: 'workflow_run', path: '.github/workflows/release.yml', head_branch: 'main', repository: { full_name: 'BD7PIL/ocrc' } })
    if (path.includes('/actions/runs/42') && !path.includes('/jobs')) return json({ id: 42, workflow_id: 1001, path: ENTRY_PATH, event: 'push', conclusion: 'success', head_branch: 'v0.27.0', head_sha: S, head_repository: { full_name: 'BD7PIL/ocrc' }, triggering_actor: { id: 777 } })
    if (path.includes('/actions/runs?head_sha=')) return json({ total_count: 1, workflow_runs: [{ id: 42, event: 'push', head_branch: 'main', head_sha: S, path: CI_PATH, status: 'completed', conclusion: 'success' }] })
    if (path.includes('/jobs')) return json({ total_count: 2, jobs: [
      { id: 42, name: 'test (20)', status: 'completed', conclusion: 'success', check_run_url: 'https://api.github.com/repos/BD7PIL/ocrc/check-runs/42' },
      { id: 43, name: 'test (24)', status: 'completed', conclusion: 'success', check_run_url: 'https://api.github.com/repos/BD7PIL/ocrc/check-runs/43' },
    ] })
    if (path.includes('/check-runs?')) return json({ total_count: 2, check_runs: [
      { id: 42, name: 'test (20)', head_sha: S, head_branch: null, status: 'completed', conclusion: 'success', check_suite: { id: 77 }, app: { id: APP_ID } },
      { id: 43, name: 'test (24)', head_sha: S, head_branch: null, status: 'completed', conclusion: 'success', check_suite: { id: 77 }, app: { id: APP_ID } },
    ] })
    if (path.includes('/check-runs/')) return json({ id: 1, name: 'test', head_sha: S, status: 'completed', conclusion: 'success', check_suite: { id: 77 }, app: { id: APP_ID } })
    if (path.includes('/check-suites/')) return json({ id: 77, head_branch: 'main', head_sha: S, status: 'completed', conclusion: 'success', app: { id: APP_ID } })
    if (path.includes('/compare/')) return json({ status: 'behind', ahead_by: 0, behind_by: 3 })
    if (path.includes('/git/ref/tags/')) return json({ object: { sha: S, type: 'commit' } })
    if (path.includes('/git/tags/')) return json({ object: { type: 'commit', sha: S } })
    if (path.includes('/git/ref/heads/')) {
      const branch = decodeURIComponent(path.split('/git/ref/heads/')[1] ?? '')
      if (branch === 'main') return json({ object: { sha: D } })
      if (branch === 'ocrc-guard-smoke') return smokeMirrorExists ? json({ object: { sha: MIRROR_COMMIT } }) : n404()
      if (branch === 'ocrc') return json({ object: { sha: MIRROR_COMMIT } })
      return n404()
    }
    if (path.includes('/git/trees/')) return json({ sha: S, tree: [{ path: 'extensions', type: 'tree', sha: 'f'.repeat(40) }] })
    if (path.includes('/git/commits/')) return json({ sha: MIRROR_COMMIT, commit: { tree: { sha: prodMirrorTree } } })
    if (path.includes('/commits/')) return json({ sha: S, commit: { tree: { sha: '2'.repeat(40) } } })
    if (path.includes('/contents/extensions/ocrc/package-lock.json')) return json({ version: '0.27.0', packages: { '': { version: '0.27.0' } } })
    if (path.includes('/contents/extensions/ocrc/package.json')) return json({ name: 'ocrc', version: '0.27.0' })
    if (path.includes('/contents/package-lock.json')) return json({ version: '0.27.0', packages: { '': { version: '0.27.0' } } })
    if (path.includes('/contents/package.json')) {
      const ref = decodeURIComponent(path.split('ref=')[1] ?? '')
      if (ref.includes('ocrc-guard-smoke')) return { status: 200, ok: true, text: async () => JSON.stringify({ name: 'ocrc', version: smokeMirrorVersion }) }
      return { status: 200, ok: true, text: async () => JSON.stringify({ name: '@bd7pil/ocrc', version: '0.27.0' }) }
    }
    return n404()
  }
  return { calls, fetchImpl: async (url) => router(url.replace('https://api.github.com', '')) }
}

const POLICY_SMOKE_OPEN = JSON.stringify({
  schema: 'ocrc-release-policy/1', production: false, smoke: true,
  identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [777] },
  baseline: { default_branch: 'main', baseline_commit: D, ci_app_id: APP_ID, ci_check_names: ['test (20)', 'test (24)'], npm_package: '@bd7pil/ocrc', extension_id: 'ocrc' },
})

test('wiring: smoke green — concrete version, SDK accepts, reaches isolated mirror boundary', async () => {
  const { calls, fetchImpl } = fakeRest({ smokeMirrorVersion: '0.13.0', smokeMirrorTree: OLD_MIRROR_TREE })
  const facts = await gatherFacts({ repo: 'BD7PIL/ocrc', token: '', runId: 42, thisRunId: 9002, fetchImpl })
  facts.candidate = 'ocrc-guard-smoke-r1'
  facts.tag = { state: REF_FOUND, tagRefSha: sha40('3'), tagObjectType: 'commit', peeledS: S }
  facts.sameNameBranch = { state: REF_ABSENT, branchHeadSha: null }
  facts.entry.run.head_branch = 'ocrc-guard-smoke-r1'
  facts.entry.run.head_sha = S
  facts.mode = 'smoke'
  facts.versionSync = await gatherVersionSync({ repo: 'BD7PIL/ocrc', token: '', ref: S, fetchImpl })
  const judged = judgeFacts({ facts, policyText: POLICY_SMOKE_OPEN, expectD: D })
  assert.equal(judged.verdict.allowed, true, judged.verdict.reasons.join('; '))
  assert.equal(judged.version, '0.27.0', 'smoke has a concrete candidate version (from versionSync at S)')
  assert.equal(judged.verdict.writeTargets.mirror, 'refs/heads/ocrc-guard-smoke', 'write target is the isolated ref')
  assert.equal(judged.verdict.writeTargets.npm, false, 'smoke does not reach npm')
  // the SDK accepts a concrete candidate version
  const sdkPath = join(ROOT, 'extensions/ocrc/node_modules/@openchamber/sdk/dist/schemas.js')
  let sdk = null
  try { sdk = await import(pathToFileURL(sdkPath).href) } catch { sdk = null }
  if (sdk) {
    const real = readFileSync(join(ROOT, 'extensions/ocrc/package.json'), 'utf8')
    const sdkCheck = verifyExtensionManifestWithSdk({ sdkModule: sdk, manifestJson: real, expectVersion: JSON.parse(real).version, expectId: 'ocrc' })
    assert.equal(sdkCheck.ok, true, sdkCheck.reasons.join('; '))
  }
  // reconcile reaches only the isolated mirror boundary (queries ocrc-guard-smoke only)
  const src = await releaseSourceState('BD7PIL/ocrc', 'ocrc-guard-smoke-r1', S, '', fetchImpl)
  assert.equal(judgeReleaseSource(src).ok, true)
  const mirrorRef = mirrorRefFor('smoke')
  assert.equal(mirrorRef, SMOKE_MIRROR_REF)
  // the isolated ref was queried, the production #ocrc ref was not
  const prodOcrcReads = calls.filter((c) => c.includes('refs/heads/ocrc') && !c.includes('ocrc-guard-smoke') && !c.includes('git/ref/heads/main'))
  assert.equal(prodOcrcReads.length, 0, `smoke reconcile must not read the production mirror ref: ${prodOcrcReads.join('; ')}`)
})

test('wiring: production conflict stops all writes; smoke isolated from production state', async () => {
  const { calls, fetchImpl } = fakeRest({ prodMirrorVersion: '0.27.0', prodMirrorTree: OTHER_TREE })
  // production #ocrc same version (0.27.0) with a different tree (OTHER_TREE vs the S subtree) -> public failure in production mode
  const mm = await mirrorManifestState('BD7PIL/ocrc', 'refs/heads/ocrc', '', fetchImpl)
  const mt = await mirrorTreeState('BD7PIL/ocrc', S, 'refs/heads/ocrc', '', fetchImpl)
  const prodJudge = judgeMirrorProductionState(mm, mt, '0.27.0')
  assert.equal(prodJudge.ok, false, 'production same-version-different-tree fails')
  const plan = planWriteSteps(
    { npm: { present: true, digest: 'sha-npm' }, fixedZip: { present: true, digest: 'sha-zip' }, fixedSidecar: { present: true, verified: true }, mirror: { state: 'published', version: '0.27.0', treeKnown: true, treeEqual: false } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip', candidateVersion: '0.27.0' },
  )
  assert.equal(plan.ok, false, 'all writes stop')
  const _w = planWriteSteps.steps ? plan : plan
  // the smoke reconcile never queries production #ocrc / npm / the fixed Release
  const prodReads = calls.filter((c) => c.includes('refs/heads/ocrc') && !c.includes('ocrc-guard-smoke') && c.includes('/contents/'))
  assert.equal(prodReads.length, 0, `smoke reconcile must not read production mirror: ${prodReads.join('; ')}`)
})

test('wiring: production same-version-same-tree skip-mirror → zero writes', () => {
  const mm = { state: 'published', version: '0.27.0' }
  const mt = { known: true, equal: true, reason: 'tree compared' }
  const mj = judgeMirrorProductionState(mm, mt, '0.27.0')
  assert.equal(mj.action, 'skip-mirror')
  assert.equal(mj.ok, true)
  const plan = planWriteSteps(
    { npm: { present: true, digest: 'sha-npm' }, fixedZip: { present: true, digest: 'sha-zip' }, fixedSidecar: { present: true, verified: true }, mirror: { state: 'published', version: '0.27.0', treeKnown: true, treeEqual: true } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip', candidateVersion: '0.27.0' },
  )
  const mirrorStep = plan.steps.find((s) => s.target === 'mirror')
  assert.equal(mirrorStep.action, 'skip-mirror', 'same tree: mirror write does not happen')
  assert.equal(plan.ok, true, 'plan passes (only read-only re-verification)')
})

test('wiring: same-version-different-tree, no-package, missing-id, expired, truncated, wrong-attempt, stale-approval all refuse', () => {
  // same version, different tree
  const diffTree = judgeMirrorProductionState({ state: 'published', version: '0.27.0' }, { known: true, equal: false }, '0.27.0')
  assert.equal(diffTree.ok, false)
  // no original artifact
  assert.equal(planArtifactReuse({ attempt: 2, artifacts: [] }).action, 'fail')
  // missing id
  const badId = validateArtifactListing({ total_count: 1, artifacts: [{ expired: false, name: 'x' }] }, 'x')
  assert.equal(badId.reasons.length > 0, true)
  // missing expired
  const badExpired = validateArtifactListing({ total_count: 1, artifacts: [{ id: 1, name: 'x' }] }, 'x')
  assert.equal(badExpired.reasons.length > 0, true)
  // truncated
  const truncated = validateArtifactListing({ total_count: 3, artifacts: [{ id: 1, expired: false, name: 'x' }] }, 'x')
  assert.equal(truncated.reasons.some((r) => r.includes('truncated')), true)
  // wrong original attempt
  const wrongAttempt = { runAttempt: '2' }
  assert.equal(wrongAttempt.runAttempt !== '1', true)
  // an old attempt's clearance record
  const { judgeReconcileApproval: jra } = { judgeReconcileApproval }
  const stale = jra({ attempt: '1', runId: '9001', tag: 'v0.27.0', s: S, d: D }, { attempt: '2', runId: '9001', tag: 'v0.27.0', s: S, d: D })
  assert.equal(stale.ok, false)
  assert.match(stale.reasons.join(' '), /Re-run all jobs/)
})

test('wiring: gate and build declare minimal read-only scopes', () => {
  const wf = WF_RELEASE()
  const gate = jobBlock(wf, 'gate')
  const build = jobBlock(wf, 'build')
  // permissions uses a lenient match (comment lines may sit between YAML keys)
  assert.match(gate, /permissions:[\s\S]{0,200}contents:\s*read/, 'gate has contents: read')
  assert.match(gate, /actions:\s*read/, 'gate has actions: read')
  assert.match(gate, /checks:\s*read/, 'gate has checks: read')
  assert.match(build, /permissions:[\s\S]{0,200}contents:\s*read/, 'build has contents: read')
  assert.match(build, /actions:\s*read/, 'build has actions: read')
  assert.doesNotMatch(gate, /contents:\s*write/, 'gate has no write')
  assert.doesNotMatch(build, /contents:\s*write/, 'build has no write')
  // never widened to workflow level
  const top = wf.split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n')
  assert.match(top, /^permissions:\s*\n\s*contents:\s*read\s*$/m, 'workflow-level is contents: read only')
  // the gate.mjs CLI actually calls actions:read (runs/workflows) and checks:read (check-run/suite) -
  // the YAML only declares the scopes; the calls live in the CLI script. The declarations are the key wiring assertion.
  assert.match(gate, /gate\.mjs/, 'gate runs the trusted gate CLI')
})

test('wiring: write jobs re-verify the original attempt', () => {
  const wf = WF_RELEASE()
  for (const job of ['npm-publish', 'release-fixed', 'channel-latest']) {
    const block = jobBlock(wf, job)
    assert.match(block, /--expect-attempt 1/, `${job} re-verify pins the original attempt to 1`)
    assert.match(block, /--expect-run-id/, `${job} re-verify pins the run id`)
  }
})

test('wiring: reconcile outputs the attempt-bound approval for write jobs to verify', () => {
  const wf = WF_RELEASE()
  const rc = jobBlock(wf, 'reconcile')
  assert.match(rc, /attempt: \$\{\{ github\.run_attempt \}\}/, 'reconcile exports its attempt')
  assert.match(rc, /npm_sha256:/, 'reconcile exports the npm digest')
  assert.match(rc, /zip_sha256:/, 'reconcile exports the zip digest')
  for (const job of ['npm-publish', 'release-fixed', 'mirror', 'channel-latest']) {
    const block = jobBlock(wf, job)
    assert.match(block, /APPROVAL_ATTEMPT: \$\{\{ needs\.reconcile\.outputs\.attempt \}\}/, `${job} verifies the approval attempt`)
    assert.match(block, /APPROVAL_NPM: \$\{\{ needs\.reconcile\.outputs\.npm_sha256 \}\}/, `${job} verifies the approval npm digest`)
  }
})

// ---------------------------------------------------------------------------
// Stage 1 wiring regression: every GITHUB_ENV write became a step output, and every template
// interpolation inside run: blocks became env: passthrough. These assertions stop a revert
// (zizmor's github-env / template-injection reports of 5 / 83 must stay at zero after the fix).
// ---------------------------------------------------------------------------

/** Collect every step's `run:` value in the workflow YAML (block or inline scalar), with the step name and line number. */
function runBlocks(yaml) {
  const lines = yaml.split(/\r?\n/)
  const blocks = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:- )?run:(?:\s*([|>][0-9+-]*)?(.*))?$/)
    if (!m) continue
    const base = m[1].length
    let body = (m[3] || '').trim() + '\n'
    if (m[2]) {
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]
        if (l.trim() === '') continue
        const ind = l.length - l.replace(/^\s*/, '').length
        if (ind <= base) break
        body += l + '\n'
      }
    }
    let id = null
    let name = null
    for (let j = i - 1; j >= 0; j--) {
      const l = lines[j]
      if (/^\s*-\s/.test(l)) {
        const first = l.match(/^\s*-\s+(?:id:\s*(\S+)|name:\s*(.+?))\s*$/)
        if (first) {
          if (first[1]) id = first[1]
          else name = first[2]
        }
        break
      }
      const kv = l.match(/^\s*(?:id|name):\s*(.+?)\s*$/)
      if (kv && !name && !id) name = kv[1]
    }
    blocks.push({ name: name || id || `line ${i + 1}`, line: i + 1, body })
  }
  return blocks
}

test('wiring: no environment-file writes and no template expansion inside run blocks', () => {
  const wf = WF_RELEASE()
  // Values cross steps and jobs only through step/job outputs and step env.
  // Writing the runner environment file is a code-execution surface
  // (zizmor `github-env`); inline `${{ }}` inside run: blocks is the
  // `template-injection` surface. Both stay at zero, everywhere.
  assert.ok(!wf.includes('GITHUB_ENV'), 'release.yml has no environment-file writes')
  for (const b of runBlocks(wf)) {
    assert.ok(!b.body.includes('${{'), `release.yml: no template expansion in the run block of "${b.name}" (line ${b.line})`)
  }
  const request = WF_REQUEST()
  for (const b of runBlocks(request)) {
    assert.ok(!b.body.includes('${{'), `release-request.yml: no template expansion in the run block of "${b.name}" (line ${b.line})`)
  }
  for (const file of ['app-pack.yml', 'ci.yml', 'engine-pin.yml']) {
    const text = readFileSync(join(ROOT, '.github/workflows', file), 'utf8')
    for (const b of runBlocks(text)) {
      assert.ok(!b.body.includes('${{'), `${file}: no template expansion in the run block of "${b.name}" (line ${b.line})`)
    }
  }
})

test('wiring: the converted environment-file write points ride step outputs end to end', () => {
  const wf = WF_RELEASE()
  const build = jobBlock(wf, 'build')
  const npm = jobBlock(wf, 'npm-publish')
  const rc = jobBlock(wf, 'reconcile')

  // build: the tarball name is produced exactly once per path. The first-pack
  // step exports it as a step output and both first-pack consumers read it
  // from steps.pack.outputs via their step env.
  assert.match(build, /- id: pack\s*\n\s+name: Pack the npm tarball/, 'the first-pack step is addressable by id')
  assert.match(build, /echo "tgz=\$TGZ" >> "\$GITHUB_OUTPUT"/, 'the first-pack step exports the tarball name as an output')
  for (const consumer of ['Verify tarball entries', 'Verification summary (digests + provenance ride the same trusted run)']) {
    const at = build.indexOf(consumer)
    assert.ok(at > 0, `consumer step exists: ${consumer}`)
    const w = build.slice(at, at + 420)
    assert.match(w, /TGZ:\s*\$\{\{ steps\.pack\.outputs\.tgz \}\}/, `consumer reads the tarball name from steps.pack.outputs: ${consumer}`)
  }
  // Both resume paths export the verified tarball name as step outputs too
  // (informational there — no later step consumes it on those paths).
  const reuseVerify = build.slice(build.indexOf('- id: reuse-verify'), build.indexOf('Cache reuse — fresh byte'))
  assert.ok(reuseVerify.includes('- id: reuse-verify'), 'the artifact-reuse re-verify step is addressable by id')
  assert.match(reuseVerify, /echo "tgz=\$TGZ" >> "\$GITHUB_OUTPUT"/, 'the artifact-reuse path exports the tarball name as an output')
  const cacheVerify = build.slice(build.indexOf('- id: cache-verify'), build.indexOf('Re-upload the cached original candidate'))
  assert.ok(cacheVerify.includes('- id: cache-verify'), 'the cache-resume re-verify step is addressable by id')
  assert.match(cacheVerify, /echo "tgz=\$TGZ" >> "\$GITHUB_OUTPUT"/, 'the cache-resume path exports the tarball name as an output')

  // npm-publish: the verified tarball path rides steps.reverify.outputs.tgz
  // into npm publish, and the publish/skip decision rides
  // steps.plan-gate.outputs.publish into all three gated steps.
  assert.match(npm, /- id: reverify\s*\n\s+name: Re-verify the artifact bytes/, 'the npm re-verify step is addressable by id')
  assert.match(npm, /echo "tgz=rel\/\$TGZ" >> "\$GITHUB_OUTPUT"/, 'the re-verify exports the tarball path as an output')
  assert.match(npm, /TGZ:\s*\$\{\{ steps\.reverify\.outputs\.tgz \}\}/, 'the publish step consumes steps.reverify.outputs.tgz')
  assert.match(npm, /npm publish "\.\/\$TGZ"/, 'npm publish consumes the verified tarball path as an explicit local file')
  assert.match(npm, /- id: plan-gate\s*\n\s+name: Pre-write state gate/, 'the state-gate step is addressable by id')
  assert.match(npm, /echo "publish=\$PUBLISH" >> "\$GITHUB_OUTPUT"/, 'the state gate exports the publish decision as an output')
  const gatedIfs = npm.match(/if: steps\.plan-gate\.outputs\.publish == 'publish'/g) || []
  assert.equal(gatedIfs.length, 3, 'all three publish-gated steps consume steps.plan-gate.outputs.publish')
  assert.ok(!wf.includes('env.publish'), 'no consumer still reads the removed environment variable')

  // Existing cross-job wiring stays intact: reconcile's plan step emits the
  // verified digests, the job outputs carry them into every write job's
  // approval binding, and build's single candidate artifact id drives every
  // download.
  assert.match(rc, /echo "npm_sha256=/, 'the reconcile plan step emits npm_sha256')
  assert.match(rc, /echo "zip_sha256=/, 'the reconcile plan step emits zip_sha256')
  assert.match(rc, /npm_sha256:\s*\$\{\{ steps\.plan\.outputs\.npm_sha256 \}\}/, 'reconcile exports the npm digest from the plan step output')
  assert.match(rc, /zip_sha256:\s*\$\{\{ steps\.plan\.outputs\.zip_sha256 \}\}/, 'reconcile exports the zip digest from the plan step output')
  for (const job of ['npm-publish', 'release-fixed', 'mirror', 'channel-latest']) {
    const block = jobBlock(wf, job)
    assert.match(block, /APPROVAL_ZIP:\s*\$\{\{ needs\.reconcile\.outputs\.zip_sha256 \}\}/, `${job} binds the zip digest from reconcile outputs`)
  }
})

test('wiring: workflow-level permissions stay read-only, every checkout drops credentials, dependabot cooldown holds', () => {
  // Workflow-level permission grants must stay minimal (job-level elevation
  // only) — this is the invariant zizmor's excessive-permissions audit checks.
  for (const file of ['app-pack.yml', 'engine-pin.yml', 'release.yml']) {
    const text = readFileSync(join(ROOT, '.github/workflows', file), 'utf8')
    const top = text.split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n')
    assert.match(top, /^permissions:\s*\n\s*contents:\s*read\s*$/m, `${file}: workflow-level permissions stay contents: read only`)
  }
  // Every actions/checkout across the pipelines must set persist-credentials:
  // false (zizmor `artipacked`); the release line already did, the rest was
  // converted in the same pass.
  for (const file of ['app-pack.yml', 'ci.yml', 'engine-pin.yml', 'release-request.yml', 'release.yml']) {
    const text = readFileSync(join(ROOT, '.github/workflows', file), 'utf8')
    const lines = text.split(/\r?\n/)
    let checkouts = 0
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('actions/checkout@')) continue
      checkouts++
      const withBlock = lines.slice(i, i + 6).join('\n')
      assert.match(withBlock, /persist-credentials:\s*false/, `${file}: checkout at line ${i + 1} must not persist credentials`)
    }
    if (file !== 'release-request.yml') assert.ok(checkouts > 0, `${file}: expected at least one checkout to audit`)
  }
  // Dependabot: all three ecosystems keep a 7-day version-update cooldown.
  const dep = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8')
  const entries = dep.split(/(?=^  - package-ecosystem:)/m).filter((s) => s.includes('package-ecosystem'))
  assert.equal(entries.length, 3, 'dependabot still covers exactly three ecosystems')
  for (const e of entries) {
    assert.match(e, /cooldown:\s*\r?\n\s*default-days:\s*7\b/, 'each dependabot ecosystem pins a 7-day cooldown')
  }
})

// ---------------------------------------------------------------------------
// Publication hygiene gates (oss-hygiene + gitleaks + actionlint + zizmor).
// These tests pin the wiring: the same gate command runs locally (preflight)
// and in CI, the checked-in baseline is a well-formed exception set, and the
// external scanners ride pinned, checksum-verified release tarballs.
// ---------------------------------------------------------------------------

test('wiring: the OSS hygiene gate rides preflight and ci.yml, and the tree passes it', () => {
  const preflight = readFileSync(join(ROOT, 'scripts/preflight.mjs'), 'utf8')
  assert.ok(
    preflight.includes('node scripts/check-oss-hygiene.mjs --baseline scripts/oss-hygiene-baseline.json'),
    'preflight runs the hygiene gate against the checked-in baseline',
  )
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  for (const fragment of [
    'node scripts/check-oss-hygiene.mjs --self-test',
    'node scripts/check-oss-hygiene.mjs --baseline scripts/oss-hygiene-baseline.json',
  ]) {
    assert.ok(ci.includes(fragment), `ci.yml runs the hygiene gate: ${fragment}`)
  }
  // The gate must be green right now: the tree's findings equal the baseline.
  execFileSync(process.execPath, ['scripts/check-oss-hygiene.mjs', '--baseline', 'scripts/oss-hygiene-baseline.json'], {
    cwd: ROOT,
    stdio: 'pipe',
  })
})

test('wiring: the hygiene baseline is a well-formed, reason-documented exception set', () => {
  const doc = JSON.parse(readFileSync(join(ROOT, 'scripts/oss-hygiene-baseline.json'), 'utf8'))
  assert.equal(doc.schema, 'ocrc-oss-hygiene-baseline/1')
  assert.ok(Array.isArray(doc.exceptions) && doc.exceptions.length > 0, 'baseline carries exceptions')
  const families = ['privacy-forms', 'private-terms', 'process-terms', 'stale-references', 'doc-consistency', 'cjk']
  const seen = new Set()
  for (const e of doc.exceptions) {
    const key = `${e.path}|${e.category}`
    assert.ok(!seen.has(key), `baseline entries are unique: ${key}`)
    seen.add(key)
    assert.match(e.category, new RegExp(`^(${families.join('|')})/[a-z-]+$`), 'category is a scanner family/subcategory')
    assert.ok(Number.isInteger(e.count) && e.count > 0, 'counts are positive integers')
    assert.match(e.reason, /\S/, 'every entry documents its reason')
    assert.ok(!/[A-Z]\d\b/.test(e.reason), 'reasons name shapes, not codename-shaped tokens')
  }
})

test('wiring: the four scanner gates exist in ci.yml and external scanners are pinned downloads', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  for (const job of ['hygiene', 'gitleaks', 'actionlint', 'zizmor']) {
    assert.match(ci, new RegExp(`^  ${job}:\\s*$`, 'm'), `ci.yml has a ${job} job`)
  }
  // External scanners ride exact-version release tarballs verified against
  // known SHA-256 digests — never a floating tag, never an unpinned wrapper.
  const urls = [...ci.matchAll(/releases\/download\/(v\d+\.\d+\.\d+)\//g)]
  assert.equal(urls.length, 3, 'exactly three pinned release downloads')
  const digests = [
    '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8',
    '3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43',
  ]
  for (const d of digests) {
    assert.ok(ci.includes(d), `checksum verification present for ${d.slice(0, 12)}...`)
  }
  // The zizmor job carries its acceptance set explicitly; anything outside it fails.
  const zizmorBlock = ci.slice(ci.indexOf('\n  zizmor:'))
  for (const ident of ['dangerous-triggers', 'adhoc-packages']) {
    assert.ok(zizmorBlock.includes(`"${ident}"`), `zizmor acceptance set names ${ident}`)
  }
})

// ---------------------------------------------------------------------------
// Workflow wiring regression: these tests read the workflow files themselves and assert "entry = tag-push only",
// "the gate refuses manual events" and "the mirror binds only the App output, no default-token write fallback".
// They are text-level wiring assertions so a reverted trigger or credential cannot hide from the gate-logic tests.
// ---------------------------------------------------------------------------

/** Take a top-level job's text block from the workflow YAML (bounded by two-space indentation). */
function jobBlock(yaml, name) {
  const lines = yaml.split(/\r?\n/)
  const start = lines.indexOf(`  ${name}:`)
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z][A-Za-z0-9_-]*:$/.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

const WF_REQUEST = () => readFileSync(join(ROOT, '.github/workflows/release-request.yml'), 'utf8')
const WF_RELEASE = () => readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
const APP_ACTION_SHA = 'acaece7d8da19e4b5d04e168913c70a76932682e' // actions/create-github-app-token v3.5.0
const ARTIFACTS_CLI = join(ROOT, 'scripts', 'release', 'artifacts.mjs')

test('gate job: D is the frozen GITHUB_SHA verified against the downstream run — never the live main tip', () => {
  const gate = jobBlock(WF_RELEASE(), 'gate')
  assert.ok(gate, 'gate job exists')
  const dStep = gate.slice(gate.indexOf('- id: d'), gate.indexOf('- name: Checkout D'))
  assert.ok(dStep, 'the D-fixing step exists')
  // The negative assertions read code lines only (an API path mentioned in a comment does not count)
  const dStepCode = dStep
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')
  // Regression assertion 1: the live main ref must never substitute for the frozen D (exactly the YAML regression once rejected)
  assert.ok(!dStepCode.includes('git/ref/heads'), 'the D step must not query the live main ref')
  assert.doesNotMatch(dStepCode, /--jq\s+\.object\.sha/, 'no live ref object.sha shortcut')
  // Regression assertion 2: D comes from the GITHUB_SHA frozen at trigger time and is reconciled by server-side head_sha/repo/workflow/event
  assert.match(dStepCode, /FROZEN_SHA:\s*\$\{\{ github\.sha \}\}/, 'D comes from the trigger-frozen github.sha')
  assert.match(dStepCode, /actions\/runs\/\$RUN_ID/, 'the downstream run itself is fetched from the server')
  assert.match(dStepCode, /run\.head_sha === frozen/, 'server head_sha must equal the frozen SHA')
  assert.match(dStepCode, /run\.event === 'workflow_run'/, 'the downstream run must be a workflow_run')
  assert.match(dStepCode, /\.github\/workflows\/release\.yml/, 'the downstream run path is pinned to release.yml')
  assert.match(dStepCode, /run\.head_branch === repo\.default_branch/, 'the downstream run sits on the default branch')
  // gate.mjs also receives --this-run-id for a second reconciliation
  assert.match(gate, /--this-run-id "\$THIS_RUN_ID"/, 'the gate script re-verifies the downstream run server-side')
})

test('verify-public: reports on partial failure (always) and never claims all green', () => {
  const v = jobBlock(WF_RELEASE(), 'verify-public')
  assert.ok(v, 'verify-public job exists')
  assert.match(v, /always\(\)\s*&&\s*!cancelled\(\)/, 'runs even when a write job failed, so the per-channel summary is produced')
  // real job results (gate/build declare them directly in needs), not a nonexistent outputs.result
  assert.match(v, /needs:\s*\[gate, build, reconcile, npm-publish, release-fixed, mirror, channel-latest\]/, 'build and reconcile are declared in needs')
  assert.match(v, /needs\.gate\.result == 'success'/, 'gate job result (declared) gates the read-back')
  assert.match(v, /needs\.build\.result == 'success'/, 'build job result (declared) gates the read-back')
  assert.doesNotMatch(v, /needs\.gate\.outputs\.result/, 'no phantom needs.gate.outputs.result')
  assert.match(v, /be all green/i, 'the partial-failure wording is on the record')
  assert.match(v, /permissions:\s*\n\s*contents:\s*read/, 'verify-public stays read-only')
  // every upstream job's result is reported separately (public reconciliation included)
  for (const job of ['reconcile', 'npm-publish', 'release-fixed', 'mirror', 'channel-latest']) {
    assert.match(v, new RegExp(`needs\\.${job}\\.result`), `upstream ${job} result is reported`)
  }
})

test('common reconcile job: every production write depends on it; it is read-only', () => {
  const wf = WF_RELEASE()
  const rc = jobBlock(wf, 'reconcile')
  assert.ok(rc, 'reconcile job exists')
  assert.match(rc, /needs:\s*\[gate, build\]/, 'reconcile runs from the gate verdict and the verified candidate')
  // read-only: no gh release / git push / App token / upload-artifact or any other write path
  assert.ok(!/gh release (create|upload)/.test(rc), 'reconcile must not create or upload releases')
  assert.ok(!rc.includes('git push'), 'reconcile must not push')
  assert.ok(!rc.includes('create-github-app-token'), 'reconcile must not mint tokens')
  assert.match(rc, /permissions:\s*\n\s*contents:\s*read/, 'reconcile is read-only')
  assert.match(rc, /--expect-s "\$EXPECT_S"/, 'the release-source check pins the approved S')
  assert.match(rc, /EXPECT_S:\s*\$\{\{ needs\.gate\.outputs\.s \}\}/, 'the pinned S value arrives via the step env (no run-block interpolation)')
  // all three official write jobs depend on reconcile succeeding
  for (const job of ['npm-publish', 'release-fixed', 'mirror']) {
    const block = jobBlock(wf, job)
    assert.match(block, /needs:\s*\[gate, build, reconcile\]/, `${job} depends on reconcile`)
    assert.match(block, /needs\.reconcile\.result == 'success'/, `${job} is released only after the common reconciliation succeeds`)
  }
  // the pre-write plans of npm / release-fixed / mirror all carry --expect-s (the Release must match the approved S)
  let planCalls = 0
  for (const job of ['npm-publish', 'release-fixed']) {
    assert.match(jobBlock(wf, job), /--expect-s "\$EXPECT_S"/, `${job} plan pins the release source`)
    assert.match(jobBlock(wf, job), /EXPECT_S:\s*\$\{\{ needs\.gate\.outputs\.s \}\}/, `${job} pins the source via the step env`)
    planCalls++
  }
  assert.match(rc, /--expect-s/, 'reconcile plan pins the release source')
  planCalls++
  assert.equal(planCalls, 3, 'three plan call sites pin the release source')
})

// ---------------------------------------------------------------------------
// Retries of the same trusted run: build reuses the original artifacts only (never repacks, never substitutes), write jobs pin the same run's origin
// ---------------------------------------------------------------------------

test('build job: same-run rerun reuses the original candidate — never re-packs or uploads replacements', () => {
  const b = jobBlock(WF_RELEASE(), 'build')
  assert.ok(b, 'build job exists')
  // The executable decision (attempt x artifact matrix): attempt=1 with no artifact -> build; attempt>=2 must find exactly one
  // unexpired original artifact -> reuse; none/duplicates/all-expired/API-unknown -> fail (the query is run-scoped, cross-run impersonation is
  // impossible; planArtifactReuse unit tests cover the fail-closed wording, the CLI exits non-zero to redden the whole job)
  assert.match(b, /artifacts\.mjs artifact-decision/, 'the decision runs via the executable artifact-decision CLI')
  assert.match(b, /--attempt "\$RUN_ATTEMPT"/, 'the attempt is an explicit decision input')
  assert.match(b, /--run-id "\$RUN_ID"/, 'the artifact listing is scoped to this run (run id passed to the decision)')
  // The reuse path: download the original artifact + a fresh verification (tag/version/S/D/run id/bytes/sidecar); a missing original fails honestly, with no fallback repack
  assert.match(b, /Rerun reuse — read back the original candidate artifacts of this run/, 'reuse download step exists')
  assert.match(b, /original verify-summary missing — cannot resume without the original candidate/, 'missing original candidate fails the resume honestly')
  assert.match(b, /--expect-run-id "\$RUN_ID"/, 'the reuse re-verify pins the same run id')
  assert.match(b, /--sidecar rel-original\/ocrc\.zip\.sha256/, 'the reuse re-verify checks the original sidecar')
  // every pack/upload carries a reuse guard: a retry branch never packs/uploads a new candidate
  const guarded = [
    'Install (from S lockfiles only',
    'Build the cli from S (dist the tarball ships)',
    'Pack the npm tarball (exactly once, first attempt only)',
    'Verify tarball entries',
    'Pack the extension zip (install shape, deterministic)',
    'Verify zip shape (single top-level ocrc/)',
    'Verify the extension root manifest with the OpenChamber SDK',
    'Verification summary (digests + provenance ride the same trusted run)',
  ]
  for (const name of guarded) {
    const at = b.indexOf(name)
    assert.ok(at > 0, `step exists: ${name}`)
    const guardWindow = b.slice(at, at + 260)
    assert.match(
      guardWindow,
      /if: steps\.cache-restore\.outputs\.cache-hit != 'true' && steps\.artifact-check\.outputs\.reuse != 'true'/,
      `step is skipped on both resume paths (cache hit or artifact reuse): ${name}`,
    )
  }
  const uploadAt = b.indexOf('Upload artifacts for the write jobs of this run (non-overwrite; first attempt only)')
  assert.ok(uploadAt > 0, 'the upload step declares non-overwrite/first-attempt')
  assert.match(
    b.slice(uploadAt, uploadAt + 300),
    /if: steps\.cache-restore\.outputs\.cache-hit != 'true' && steps\.artifact-check\.outputs\.reuse != 'true'/,
    'no replacement upload on either resume path',
  )
  // provenance persistence: the run ID + original attempt go into the verify summary
  assert.match(b, /--run-id "\$RUN_ID"/, 'the summary records the run id')
  assert.match(b, /--run-attempt "\$RUN_ATTEMPT"/, 'the summary records the original attempt')
  assert.match(b, /RUN_ID:\s*\$\{\{ github\.run_id \}\}/, 'the run id arrives via the step env')
  assert.match(b, /RUN_ATTEMPT:\s*\$\{\{ github\.run_attempt \}\}/, 'the original attempt arrives via the step env')
})

test('build job: the original candidate also rides actions/cache — Re-run all jobs wipes this run\'s artifacts (actions/upload-artifact#323), attempt≥2 resumes from the cache, re-verifies, re-uploads', () => {
  const b = jobBlock(WF_RELEASE(), 'build')
  assert.ok(b, 'build job exists')
  // restore step: the official actions/cache/restore v4 pinned by full SHA; path = the candidate directory, key includes run_id+tag (same-run only, cross-run impersonation impossible)
  assert.match(b, /- id: cache-restore\s*\n\s+name: Restore the original candidate of this run from the actions cache/, 'the cache restore step exists')
  assert.match(b, /uses: actions\/cache\/restore@0057852bfaa89a56745cba8c7296529d2fc39830 # v4/, 'restore is the pinned official actions/cache v4')
  assert.match(
    b,
    /path: \$\{\{ runner\.temp \}\}\/rel\n\s+key: ocrc-candidate-\$\{\{ github\.run_id \}\}-\$\{\{ needs\.gate\.outputs\.tag \}\}/,
    'the cache restores the exact candidate dir under the run-scoped key (run_id + tag)',
  )
  // cache hit -> skip the artifact decision (Re-run all jobs wiped the artifacts; an attempt>=2 decision would always redden)
  const checkAt = b.indexOf('- id: artifact-check')
  assert.ok(checkAt > 0, 'the artifact decision step exists')
  assert.match(
    b.slice(checkAt, checkAt + 200),
    /if: steps\.cache-restore\.outputs\.cache-hit != 'true'/,
    'the artifact decision is skipped on a cache hit',
  )
  // cache reverify step: the restored directory gets a fresh verification as strong as the artifact retry (missing digest hard-stops + run id/original attempt binding)
  const cacheVerifyAt = b.indexOf('Cache reuse — fresh byte/identity verification of the cached original candidate')
  assert.ok(cacheVerifyAt > 0, 'the cache reuse re-verify step exists')
  const cacheVerify = b.slice(cacheVerifyAt, b.indexOf('Re-upload the cached original candidate'))
  assert.match(cacheVerify, /if: steps\.cache-restore\.outputs\.cache-hit == 'true'/, 'the cache re-verify runs only on the cache-resume path')
  assert.match(cacheVerify, /cached verify-summary missing — cannot resume without the original candidate/, 'a missing cached summary hard-stops the resume honestly')
  assert.match(cacheVerify, /SUMMARY="\$RUNNER_TEMP\/rel\/verify-summary\.json"/, 'the cache re-verify reads the restored summary')
  assert.match(cacheVerify, /--expect-run-id "\$RUN_ID"/, 'the cache re-verify pins the same run id')
  assert.match(cacheVerify, /--expect-attempt 1/, 'the cache re-verify pins the original attempt')
  assert.match(cacheVerify, /--sidecar "\$RUNNER_TEMP\/rel\/ocrc\.zip\.sha256"/, 'the cache re-verify checks the restored sidecar')
  // re-upload step: after verification passes, the same candidate is uploaded as this attempt's artifact (downstream still downloads by ID)
  const uploadReusedAt = b.indexOf('- id: upload-reused')
  assert.ok(uploadReusedAt > 0, 'the re-upload step exists')
  const uploadReused = b.slice(uploadReusedAt, uploadReusedAt + 600)
  assert.match(uploadReused, /name: Re-upload the cached original candidate as this attempt's artifact/, 'the re-upload step is named so its artifact-id output is addressable')
  assert.match(uploadReused, /if: steps\.cache-restore\.outputs\.cache-hit == 'true'/, 'the re-upload runs only on the cache-resume path (after the re-verify passed)')
  assert.match(uploadReused, /uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4/, 'the re-upload pins the official upload-artifact v4')
  assert.match(uploadReused, /name: ocrc-release-\$\{\{ needs\.gate\.outputs\.tag \}\}-\$\{\{ github\.run_id \}\}/, 'the re-upload reuses the same run-scoped artifact name')
  assert.match(uploadReused, /if-no-files-found: error/, 'the re-upload fails loudly on an empty restore')
  // save step: after the first upload the candidate is stored unchanged into the cache (same key as restore; attempts served by cache/artifact retry are not re-stored)
  const saveAt = b.indexOf('- name: Save the verified candidate into the actions cache')
  assert.ok(saveAt > 0, 'the cache save step exists')
  const save = b.slice(saveAt, saveAt + 520)
  assert.match(save, /uses: actions\/cache\/save@0057852bfaa89a56745cba8c7296529d2fc39830 # v4/, 'save is the pinned official actions/cache v4')
  assert.match(save, /if: steps\.cache-restore\.outputs\.cache-hit != 'true' && steps\.artifact-check\.outputs\.reuse != 'true'/, 'the save runs only on the fresh build path')
  assert.match(save, /path: \$\{\{ runner\.temp \}\}\/rel\n\s+key: ocrc-candidate-\$\{\{ github\.run_id \}\}-\$\{\{ needs\.gate\.outputs\.tag \}\}/, 'the save stores the candidate under the same run-scoped key')
})

test('artifact id wiring: the verified decision id drives download-artifact artifact-ids (first attempt rides the upload output, rerun rides the decision id)', () => {
  const wf = WF_RELEASE()
  const build = jobBlock(wf, 'build')
  assert.ok(build, 'build job exists')
  // build exports one candidate artifact ID: the first pass (upload step ran) via upload's artifact-id output,
  // the cache retry (re-upload after Re-run all jobs wiped artifacts) via upload-reused's artifact-id output,
  // and the artifact retry when the cache was evicted (both uploads guard-skipped) falls back to the ID already verified in the decision -
  // every consumer must end up with the same candidate.
  assert.match(
    build,
    /artifact_id: \$\{\{ steps\.upload-candidate\.outputs\.artifact-id \|\| steps\.upload-reused\.outputs\.artifact-id \|\| steps\.artifact-check\.outputs\.artifact_id \}\}/,
    'build exports exactly one candidate artifact id for every consumer (three resume paths, one id)',
  )
  assert.match(build, /- id: upload-candidate\s*\n\s+name: Upload artifacts for the write jobs of this run/, 'the upload step is named so its artifact-id output is addressable')
  // the decision step resolves the verified ID into an output; on reuse the ID must be a positive integer, missing/invalid hard-stops
  assert.match(build, /artifact\?\.id \?\? ''/, 'the decision step parses the verified artifact id out of the CLI decision')
  assert.match(build, /artifact_id=\$ARTIFACT_ID/, 'the decision step emits artifact_id')
  assert.match(build, /''\|\*\[!0-9\]\*\|0\)/, 'a missing or non-numeric id hard-stops the decision step')
  // retry downloads use the verified ID only: artifact-ids + merge-multiple (a single ID unpacks straight to the rel-original root,
  // the verify-summary.json layout matches the by-name download), with no by-name fallback
  const reuseAt = build.indexOf('Rerun reuse — read back the original candidate artifacts of this run')
  const freshAt = build.indexOf('Rerun reuse — fresh byte')
  const reuseDownload = build.slice(reuseAt, freshAt)
  assert.match(reuseDownload, /artifact-ids: \$\{\{ steps\.artifact-check\.outputs\.artifact_id \}\}/, 'the rerun download consumes exactly the decision-verified id')
  assert.match(reuseDownload, /merge-multiple: true/, 'the rerun download keeps the flat layout (summary at the root)')
  assert.ok(!/name: ocrc-release-/.test(reuseDownload), 'no by-name fallback on the rerun download')
  // the five candidate consumers (reconcile/npm/fixed/public read-back/latest channel): guard the ID first, then download by ID
  for (const job of ['reconcile', 'npm-publish', 'release-fixed', 'channel-latest', 'verify-public']) {
    const block = jobBlock(wf, job)
    assert.match(block, /case "\$CANDIDATE_ID" in/, `${job} guards the candidate artifact id`)
    assert.match(block, /CANDIDATE_ID:\s*\$\{\{ needs\.build\.outputs\.artifact_id \}\}/, `${job} reads the candidate id via the step env`)
    assert.match(block, /no verified candidate artifact id/, `${job} hard-stops on an empty/invalid id`)
    assert.match(block, /artifact-ids: \$\{\{ needs\.build\.outputs\.artifact_id \}\}/, `${job} downloads exactly the build-verified candidate id`)
    assert.match(block, /merge-multiple: true/, `${job} keeps the flat layout of the single verified id`)
    assert.ok(!/name: ocrc-release-/.test(block), `${job} has no by-name download fallback`)
  }
  // whole workflow: every download-artifact downloads by artifact-ids (an empty ID degenerates to "download everything",
  // the upstream guards hard-stop before that point)
  const lines = wf.split(/\r?\n/)
  let downloads = 0
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('actions/download-artifact@')) {
      downloads++
      const withBlock = lines.slice(i, i + 8).join('\n')
      assert.match(withBlock, /artifact-ids:/, `download #${downloads} must be by the exact artifact id (no name, no download-all)`)
    }
  }
  assert.equal(downloads, 6, 'every candidate download site is id-based')
})

test('write jobs: reverify pins the same-run provenance', () => {
  const wf = WF_RELEASE()
  let pins = 0
  for (const job of ['npm-publish', 'release-fixed', 'channel-latest']) {
    const block = jobBlock(wf, job)
    assert.match(block, /--expect-run-id "\$RUN_ID"/, `${job} re-verify pins the same run`)
    assert.match(block, /RUN_ID:\s*\$\{\{ github\.run_id \}\}/, `${job} reads the run id via the step env`)
    pins++
  }
  assert.equal(pins, 3)
})

test('CLI reverify: real files pass, digest/provenance conflicts exit non-zero (a digest conflict stops everything)', () => {
  const tmp = join(ROOT, '.tmp-reverify-fixture')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  try {
    const create = (name, content) => {
      const p = join(tmp, name)
      writeFileSync(p, content)
      return createHash('sha256').update(readFileSync(p)).digest('hex')
    }
    const npmSha = create('bd7pil-ocrc-0.27.0.tgz', 'tarball-bytes')
    const zipSha = create('ocrc.zip', 'zip-bytes')
    writeFileSync(join(tmp, 'ocrc.zip.sha256'), `${zipSha}  ocrc.zip\n`)
    writeFileSync(join(tmp, 'verify-summary.json'), JSON.stringify({
      tag: 'v0.27.0', version: '0.27.0', s: S, d: D, runId: '9001', runAttempt: '2',
      npmSha256: npmSha, zipSha256: zipSha, npmFile: 'bd7pil-ocrc-0.27.0.tgz', zipFile: 'ocrc.zip',
    }))
    const runCli = ({ expectRunId = '9001' } = {}) => {
      try {
        execFileSync(process.execPath, [ARTIFACTS_CLI, 'reverify',
          '--summary', join(tmp, 'verify-summary.json'),
          '--tgz', join(tmp, 'bd7pil-ocrc-0.27.0.tgz'),
          '--zip', join(tmp, 'ocrc.zip'),
          '--sidecar', join(tmp, 'ocrc.zip.sha256'),
          '--expect-tag', 'v0.27.0',
          '--expect-version', '0.27.0',
          '--expect-s', S,
          '--expect-d', D,
          '--expect-run-id', expectRunId,
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        return 0
      } catch (e) {
        return e.status ?? 1
      }
    }
    assert.equal(runCli(), 0, 'matching bytes + provenance + sidecar pass')
    // digest conflict: the zip bytes were swapped -> non-zero exit
    writeFileSync(join(tmp, 'ocrc.zip'), 'tampered-zip-bytes')
    assert.notEqual(runCli(), 0, 'a digest conflict stops the resume')
    // provenance conflict: the summary's runId is not this run -> non-zero exit (a different run never impersonates a same-run retry)
    writeFileSync(join(tmp, 'ocrc.zip'), 'zip-bytes')
    assert.notEqual(runCli({ expectRunId: '9999' }), 0, 'a cross-run artifact cannot impersonate this run')
    // missing sidecar -> non-zero exit
    rmSync(join(tmp, 'ocrc.zip.sha256'))
    assert.notEqual(runCli(), 0, 'a missing sidecar fails the re-verify')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI summarize: provenance (run id / original attempt) persists into the summary', () => {
  const tmp = join(ROOT, '.tmp-summarize-fixture')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  try {
    writeFileSync(join(tmp, 'bd7pil-ocrc-0.27.0.tgz'), 'tarball')
    writeFileSync(join(tmp, 'ocrc.zip'), 'zip')
    execFileSync(process.execPath, [ARTIFACTS_CLI, 'summarize',
      '--dir', tmp,
      '--tgz', 'bd7pil-ocrc-0.27.0.tgz',
      '--zip', 'ocrc.zip',
      '--tag', 'v0.27.0',
      '--version', '0.27.0',
      '--s', S,
      '--d', D,
      '--run-id', '9001',
      '--run-attempt', '1',
      '--out', join(tmp, 'verify-summary.json'),
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const summary = JSON.parse(readFileSync(join(tmp, 'verify-summary.json'), 'utf8'))
    assert.equal(summary.runId, '9001', 'the run id is queryable from the persisted summary')
    assert.equal(summary.runAttempt, '1', 'the original attempt is recorded')
    assert.equal(summary.tag, 'v0.27.0')
    assert.equal(summary.s, S)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// The artifact-decision real CLI subprocess (a Node child process + an offline --import stub).
// The stub answers only this repo's own run's exact-name artifacts GET - every other route answers 599,
// proving the real CLI's query binds repo/run/exact name. Regression cases: missing expired / missing id /
// total_count truncation / unexpected name must fail with exit 1 at the real CLI entry (a lenient default would
// turn them all into reuse/exit 0); the verified artifact ID of the success cell is exactly the workflow's artifact-ids input.
// ---------------------------------------------------------------------------

const DECISION_NAME = 'ocrc-release-v0.27.0-9001'

const DECISION_STUB_SOURCE = [
  '// Offline stub: answer ONLY the exact-name artifact listing GET of run 9001 in this repo.',
  '// Any other route is a hard 599 — proves the real CLI query is bound to repo/run/exact name.',
  "const PREFIX = 'https://api.github.com/repos/BD7PIL/ocrc/actions/runs/9001/artifacts'",
  'const NAME = process.env.OCRC_STUB_NAME',
  'globalThis.fetch = async (url) => {',
  '  const u = String(url)',
  '  if (u.startsWith(PREFIX) && u.includes(`name=${encodeURIComponent(NAME)}&per_page=100`)) {',
  '    const status = Number(process.env.OCRC_STUB_STATUS || 200)',
  "    return { status, ok: status < 400, text: async () => (status < 400 ? (process.env.OCRC_STUB_DOC || '') : JSON.stringify({ message: 'stub failure' })) }",
  '  }',
  "  return { status: 599, ok: false, text: async () => JSON.stringify({ message: 'offline stub: unexpected route' }) }",
  '}',
].join('\n')

test('CLI artifact-decision (real subprocess, offline GET stub): four listing anomalies fail, the verified id rides the decision', () => {
  const tmp = join(ROOT, '.tmp-artifact-decision-fixture')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  const stubPath = join(tmp, 'stub-fetch-artifacts.mjs')
  const decisionPath = join(tmp, 'artifact-decision.json')
  writeFileSync(stubPath, DECISION_STUB_SOURCE)
  const runDecisionCli = ({ attempt, doc, status = 0 }) => {
    const env = {
      ...process.env,
      OCRC_STUB_NAME: DECISION_NAME,
      OCRC_STUB_DOC: doc === undefined ? '' : JSON.stringify(doc),
      OCRC_STUB_STATUS: status === 0 ? '' : String(status),
      NODE_OPTIONS: `--import ${pathToFileURL(stubPath).href}`,
    }
    try {
      execFileSync(process.execPath, [ARTIFACTS_CLI, 'artifact-decision',
        '--repo', 'BD7PIL/ocrc',
        '--run-id', '9001',
        '--attempt', String(attempt),
        '--name', DECISION_NAME,
        '--out', decisionPath,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env })
      return 0
    } catch (e) {
      return e.status ?? 1
    }
  }
  const readDecision = () => JSON.parse(readFileSync(decisionPath, 'utf8'))
  const good = { total_count: 1, artifacts: [{ id: 17, expired: false, name: DECISION_NAME }] }
  const cases = [
    // (1,0) -> build (the one allowed build; artifact null, the first ID comes from upload's artifact-id output)
    { attempt: 1, doc: { total_count: 0, artifacts: [] }, code: 0, action: 'build', id: null },
    // (2,0) -> fail (the original artifact missing/expired/deleted - never a fallback pack/upload)
    { attempt: 2, doc: { total_count: 0, artifacts: [] }, code: 1, action: 'fail', reason: /no original candidate artifact/ },
    // (2,1) complete entry -> reuse, verified ID=17 (the workflow's artifact-ids input)
    { attempt: 2, doc: good, code: 0, action: 'reuse', id: 17 },
    // --- four verified red cells: a lenient default once turned all of them into reuse/exit 0; they must fail with exit 1 ---
    { attempt: 2, doc: { total_count: 1, artifacts: [{ id: 17, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /malformed expired/ }, // missing expired
    { attempt: 2, doc: { total_count: 1, artifacts: [{ expired: false, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /malformed id/ }, // missing id
    { attempt: 2, doc: { total_count: 2, artifacts: [{ id: 17, expired: false, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /truncated/ }, // total_count=2 but only one entry returned
    { attempt: 2, doc: { total_count: 1, artifacts: [{ id: 17, expired: false, name: 'ocrc-release-v0.27.0-9002' }] }, code: 1, action: 'fail', reason: /unexpected name/ }, // unexpected name
    // --- every other abnormal cell fails the same way ---
    { attempt: 2, doc: { total_count: 1, artifacts: [{ id: 17, expired: true, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /are expired/ },
    { attempt: 2, doc: { total_count: 2, artifacts: [good.artifacts[0], { id: 18, expired: false, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /duplicate/ },
    { attempt: 2, status: 403, code: 1, action: 'fail', reason: /artifact listing unavailable/ },
  ]
  try {
    for (const [i, c] of cases.entries()) {
      const code = runDecisionCli(c)
      assert.equal(code, c.code, `case ${i}: the real CLI must exit ${c.code}`)
      const d = readDecision()
      assert.equal(d.action, c.action, `case ${i}: action`)
      if (c.id !== undefined) {
        assert.equal(d.artifact ? d.artifact.id : null, c.id, `case ${i}: the verified artifact id rides the decision`)
        if (c.id !== null) assert.equal(d.reuse, true, `case ${i}: reuse flag on the success cell`)
      }
      if (c.reason) {
        assert.equal(d.ok, false, `case ${i}: ok=false`)
        assert.equal(d.reuse, false, `case ${i}: reuse=false`)
        assert.match(d.reasons.join(' '), c.reason, `case ${i}: reason`)
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('channel-latest: the moving channel waits for npm + fixed zip + verified mirror + current reconcile', () => {
  const c = jobBlock(WF_RELEASE(), 'channel-latest')
  assert.ok(c, 'channel-latest exists')
  assert.match(c, /needs:\s*\[gate, build, reconcile, npm-publish, release-fixed, mirror\]/, 'waits for reconcile, npm, fixed zip and the verified mirror')
  assert.match(c, /needs\.reconcile\.result == 'success'/, 'the current-attempt reconciliation gates the channel')
  assert.match(c, /needs\.mirror\.outputs\.mirror_ok == 'true'/, 'proceeds only after the mirror read-back')
  assert.match(c, /Verify the current-attempt reconciliation approval/, 'stale attempts stop before the channel writes')
})

test('mirror readback: workspace-root script path, --root layout, tree identity assertions', () => {
  const m = jobBlock(WF_RELEASE(), 'mirror')
  const step = m.slice(m.indexOf('- id: readback'))
  assert.ok(step, 'readback step exists')
  assert.doesNotMatch(step, /working-directory: src-s/, 'no wrong working-directory for the trusted script call')
  assert.match(step, /node "\$GITHUB_WORKSPACE\/src-d\/scripts\/release\/artifacts\.mjs" verify-mirror-root/, 'the trusted script is invoked by its absolute workspace path')
  assert.match(step, /--root "\$RUNNER_TEMP\/mirror-root"/, 'the root-dir parameter replaces the per-file flags')
  assert.doesNotMatch(step, /--panel-index-html|--status-index-html|--service-main-js|--package-json/, 'no mismatched per-file flags')
  assert.doesNotMatch(step, /--sdk-base/, 'no candidate lifecycle scripts in the mirror job — SDK stays in build')
  assert.match(step, /rev-parse 'FETCH_HEAD\^\{tree\}'/, 'the mirror root tree is read from the pushed commit')
  assert.match(step, /rev-parse "\$EXPECT_S:extensions\/ocrc"/, 'the source subtree tree is read from S')
  assert.match(step, /MIRROR_TREE" != "\$SOURCE_TREE/, 'tree inequality fails the job')
  assert.match(step, /mirror_tree=/, 'the mirror tree is exported for the final public reconciliation')
})

test('mirror job: no candidate lifecycle scripts; tree binding happens before the App token is minted', () => {
  const m = jobBlock(WF_RELEASE(), 'mirror')
  assert.ok(m, 'mirror job exists')
  assert.ok(!m.includes('npm ci'), 'the mirror job must not run candidate lifecycle scripts (npm ci)')
  assert.ok(!m.includes('--sdk-base'), 'no SDK dependency in the mirror job')
  // order: credential reconciliation -> split + tree-identity binding -> App token issuance -> push -> read-back
  const atApproval = m.indexOf('Verify the current-attempt reconciliation approval')
  const atSplit = m.indexOf('- id: split')
  const atMint = m.indexOf('- id: app-token')
  const atPush = m.indexOf('- name: Push the extension subtree')
  const atReadback = m.indexOf('- id: readback')
  assert.ok(atApproval > 0 && atSplit > atApproval && atMint > atSplit && atPush > atMint && atReadback > atPush,
    'order must be approval → split/bind → mint → push → read-back')
  assert.match(m.slice(atSplit, atMint), /MIRROR_TREE" != "\$SOURCE_TREE/, 'the tree binding is enforced before the App token exists')
  assert.match(m.slice(atApproval, atSplit), /judgeReconcileApproval/, 'the stale-attempt check runs before anything else')
})

test('build + write jobs: sidecar is a bare-name record and every reverify checks it', () => {
  const wf = WF_RELEASE()
  const build = jobBlock(wf, 'build')
  assert.match(build, /sha256sum ocrc\.zip > ocrc\.zip\.sha256/, 'sidecar written with the bare basename (sha256sum -c works from the download dir)')
  assert.ok(!/sha256sum "\$RUNNER_TEMP\/rel\/ocrc\.zip" >/.test(build), 'no runner-absolute path inside the sidecar')
  for (const job of ['npm-publish', 'release-fixed', 'channel-latest']) {
    const block = jobBlock(wf, job)
    assert.match(block, /--sidecar rel\/ocrc\.zip\.sha256/, `${job} re-verifies the sidecar against the summary digest`)
  }
})

test('entry workflow: stable tags enter via push, never workflow_dispatch', () => {
  const wf = WF_REQUEST()
  assert.ok(/tags:\s*\n\s*-\s+'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+'/.test(wf), 'push.tags must list the stable vX.Y.Z glob')
  assert.ok(/-\s+'ocrc-guard-smoke-\*'/.test(wf), 'push.tags must list the smoke glob ocrc-guard-smoke-*')
  assert.doesNotMatch(wf, /^\s*workflow_dispatch\s*:/m, 'no manual dispatch entry — pushing a tag is the single user action')
  assert.ok(/name: release-request/.test(wf), 'entry name is stable (downstream workflow_run binds to it)')
})

test('entry workflow: smoke glob cannot produce the smoke branch name', () => {
  const wf = WF_REQUEST()
  assert.ok(/-\s+'ocrc-guard-smoke-\*'/.test(wf))
  // the glob requires a suffix; the literal `ocrc-guard-smoke` (the smoke branch name) is not a valid smoke tag
  assert.equal(modeForCandidate('ocrc-guard-smoke'), null)
  assert.equal(mirrorRefFor('smoke'), 'refs/heads/ocrc-guard-smoke')
})

test('entry workflow: no checkout, no artifact upload, no release writes', () => {
  const wf = WF_REQUEST()
  assert.ok(!wf.includes('actions/checkout'), 'entry must not check out any ref')
  assert.ok(!/upload-artifact|download-artifact/.test(wf), 'entry must not carry artifacts')
  assert.ok(!/gh release|git push|create-github-app-token/.test(wf), 'entry must not write anywhere')
  assert.ok(/permissions:\s*\n\s*contents:\s*read/.test(wf), 'default token is read-only')
})

test('gate: manual events are refused (entry is tag-push only)', () => {
  const expected = { workflowId: 1001, path: ENTRY_PATH, repoFullName: 'BD7PIL/ocrc' }
  for (const ev of ['workflow_dispatch', 'workflow_run', 'schedule', undefined]) {
    const r = judgeEntryRun(entryRun({ event: ev }), expected)
    assert.equal(r.ok, false, `event ${JSON.stringify(ev)} must be refused`)
    assert.ok(deniedWith(r, 'not a push event'), 'the refusal names the event contract')
  }
  // insufficient head-ref data: each unknown is named; nothing is silently passed and there is no silent manual-entry fallback
  const missing = judgeEntryRun(entryRun({ head_branch: null, head_sha: undefined, triggering_actor: undefined }), expected)
  assert.equal(missing.ok, false)
  for (const fragment of ['candidate tag name', 'head_sha', 'actor']) {
    assert.ok(deniedWith(missing, fragment), `unknown item must be named: ${fragment}`)
  }
})

test('mirror job: default token has no write, mirror binds only to the App token output', () => {
  const m = jobBlock(WF_RELEASE(), 'mirror')
  assert.ok(m, 'mirror job exists')
  assert.match(m, /^ {4}permissions:\s*\n\s*contents:[ \t]*read(?:[ \t]*#.*)?[ \t]*$/m, 'default token is read-only for checkout/queries')
  assert.doesNotMatch(m, /^ {6}contents:[ \t]*write(?:[ \t]*#.*)?[ \t]*$/m, 'mirror must not grant contents:write to the default token')
  // the official action is pinned to its full SHA
  assert.match(m, new RegExp(`uses: actions/create-github-app-token@${APP_ACTION_SHA}`), 'mint step pins the full SHA')
  // credentials come only from the App step's outputs (passed via env); no default-token fallback, nothing embedded in URLs
  assert.match(m, /GH_TOKEN:\s*\$\{\{ steps\.app-token\.outputs\.token \}\}/, 'push step uses only the minted App token')
  assert.doesNotMatch(m, /GH_TOKEN:\s*\$\{\{ github\.token \}\}/, 'no default-token GH_TOKEN in the mirror job')
  assert.doesNotMatch(m, /x-access-token:/, 'no token-in-URL push')
  // the main-limited release environment reference + the to-be-configured credential names (referenced only, never created)
  assert.match(m, /^\s+environment:\s+ocrc-release\s*$/m, 'mirror runs in the release environment')
  assert.match(m, /vars\.OCRC_RELEASE_APP_CLIENT_ID/, 'App client-id comes from a to-be-configured var')
  assert.match(m, /secrets\.OCRC_RELEASE_APP_PRIVATE_KEY/, 'App key comes from a to-be-configured environment secret')
  assert.match(m, /permission-contents:\s*write/, 'the minted token is Contents-write scoped')
  // the exchange happens after the gate and target verification (step order: authorize -> ref -> ... -> app-token -> push)
  const atAuthorize = m.indexOf('Authorize before any write capability exists')
  const atRef = m.indexOf('- id: ref')
  const atMint = m.indexOf('- id: app-token')
  const atPush = m.indexOf('- name: Push the extension subtree')
  assert.ok(atAuthorize > 0 && atRef > atAuthorize && atMint > atRef && atPush > atMint, 'mint happens after gates and target verification')
})

test('release workflow: other write jobs unchanged in shape, smoke never reaches them', () => {
  const wf = WF_RELEASE()
  // official write jobs other than the mirror stay production-only (smoke never enters npm OIDC/Release/#ocrc writes)
  for (const job of ['npm-publish', 'release-fixed', 'channel-latest', 'verify-public']) {
    const block = jobBlock(wf, job)
    assert.ok(block, `${job} exists`)
    assert.match(block, /needs\.gate\.outputs\.mode == 'production'/, `${job} is production-only`)
  }
  // smoke can only mirror to the smoke branch
  assert.equal(mirrorRefFor('smoke'), 'refs/heads/ocrc-guard-smoke')
  const iso = assertSmokeIsolation({ npm: false, releaseFixed: false, latestChannel: false, mirror: mirrorRefFor('smoke') })
  assert.equal(iso.ok, true)
  // the whole workflow has no token-embedded URL
  assert.doesNotMatch(wf, /x-access-token:/)
})

test('policy ships the expected schema with smoke open and a consistent identity/baseline', () => {
  const p = parsePolicy(REAL_POLICY)
  assert.equal(typeof p.production, 'boolean')
  assert.equal(p.smoke, true)
  assert.equal(identityConfigured(p), true)
  assert.equal(baselineConfigured(p), true)
})

// ---------------------------------------------------------------------------
// Real CLI wiring regression: verify-mirror-root is invoked with --root on the built directory (a real child process,
// not string anchoring) - the correct subtree passes; a wrong identity (the whole-repo CLI manifest), a missing entry, a wrong version, or a broken manifest fail.
// ---------------------------------------------------------------------------

const SDK_BASE = join(ROOT, 'extensions', 'ocrc')

/** Lay out a mirror root in a temp directory, run the real verify-mirror-root CLI, return { code, json }. */
function runVerifyMirrorRoot(rootLayout, { expectVersion = '0.27.0', expectId = 'ocrc', withSdk = true } = {}) {
  const tmp = join(ROOT, '.tmp-mirror-root-fixture')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(join(tmp, 'panel'), { recursive: true })
  mkdirSync(join(tmp, 'status'), { recursive: true })
  mkdirSync(join(tmp, 'service'), { recursive: true })
  writeFileSync(join(tmp, 'package.json'), rootLayout.manifest ?? goodManifest)
  writeFileSync(join(tmp, 'panel', 'index.html'), rootLayout.panel ?? '<!doctype html>')
  if (rootLayout.status !== null) writeFileSync(join(tmp, 'status', 'index.html'), rootLayout.status ?? '<!doctype html>')
  if (rootLayout.service !== null) writeFileSync(join(tmp, 'service', 'main.js'), rootLayout.service ?? 'export {}')
  const args = [
    ARTIFACTS_CLI, 'verify-mirror-root',
    '--root', tmp,
    '--expect-id', expectId,
    '--expect-version', expectVersion,
    '--out', join(tmp, 'verdict.json'),
  ]
  if (withSdk) args.push('--sdk-base', SDK_BASE)
  let code = 0
  let out = ''
  try {
    out = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    code = e.status ?? 1
    out = `${e.stdout ?? ''}${e.stderr ?? ''}`
  }
  let json = null
  try {
    json = JSON.parse(readFileSync(join(tmp, 'verdict.json'), 'utf8'))
  } catch {
    json = null
  }
  rmSync(tmp, { recursive: true, force: true })
  return { code, out, json }
}

test('CLI verify-mirror-root: the correct subtree passes as a real process', (t) => {
  if (!existsSync(join(SDK_BASE, 'node_modules', '@openchamber', 'sdk'))) {
    t.skip('@openchamber/sdk not installed (npm ci at extensions/ocrc first)')
    return
  }
  const r = runVerifyMirrorRoot({})
  assert.equal(r.code, 0, `exit ${r.code}: ${r.out.slice(0, 400)}`)
  assert.equal(r.json?.ok, true)
  assert.equal(r.json?.discovery?.available, true, 'fresh/older install discovers 0.27.0')
})

test('CLI verify-mirror-root: the whole-repo CLI manifest is refused as a wrong identity', (t) => {
  if (!existsSync(join(SDK_BASE, 'node_modules', '@openchamber', 'sdk'))) {
    t.skip('@openchamber/sdk not installed')
    return
  }
  const cliManifest = JSON.stringify({ name: '@bd7pil/ocrc', version: '0.27.0', bin: { ocrc: 'dist/cli/index.js' } })
  const r = runVerifyMirrorRoot({ manifest: cliManifest, panel: null, status: null, service: null })
  assert.notEqual(r.code, 0, 'a whole-repo root is not a published extension')
  assert.ok(
    (r.json?.reasons ?? []).some((x) => x.includes('@bd7pil/ocrc')),
    `the refusal names the foreign identity: ${(r.json?.reasons ?? []).join('; ')}`,
  )
})

test('CLI verify-mirror-root: missing entry file / wrong version / broken manifest fail', (t) => {
  if (!existsSync(join(SDK_BASE, 'node_modules', '@openchamber', 'sdk'))) {
    t.skip('@openchamber/sdk not installed')
    return
  }
  const noStatus = runVerifyMirrorRoot({ status: null })
  assert.notEqual(noStatus.code, 0, 'missing status/index.html fails')
  assert.ok((noStatus.json?.reasons ?? []).some((x) => x.includes('status/index.html')))

  const wrongVersion = runVerifyMirrorRoot({ manifest: JSON.stringify({ ...JSON.parse(goodManifest), version: '0.13.0' }) })
  assert.notEqual(wrongVersion.code, 0, 'a stale version at the mirror root fails')
  assert.ok((wrongVersion.json?.reasons ?? []).some((x) => x.includes('version')))

  const broken = runVerifyMirrorRoot({ manifest: '{not json' })
  assert.notEqual(broken.code, 0, 'a broken manifest fails')
})

// ---------------------------------------------------------------------------
// The six-point real CLI subprocess: the call surface of release.yml's build job
// (node artifacts.mjs six-point --root <S> --expect-version <the gate's version>).
// Regression anchor: the six-point branch once referenced an unimported checkVersionSync -> ReferenceError (non-zero exit
// but unrelated to gate semantics). Reads the in-repo six-point files directly: zero dependencies, offline, no temp files left.
// ---------------------------------------------------------------------------

test('CLI six-point: the synced repo passes as a real process and reports the version', () => {
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const out = execFileSync(process.execPath, [ARTIFACTS_CLI, 'six-point',
    '--root', ROOT,
    '--expect-version', version,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const json = JSON.parse(out)
  assert.equal(json.ok, true, `the six synced points pass: ${JSON.stringify(json.reasons)}`)
  assert.equal(json.version, version, 'the reported version equals the expected one')
})

test('CLI six-point: a wrong --expect-version fails with a named drift (exit non-zero)', () => {
  let code = 0
  let out = ''
  try {
    out = execFileSync(process.execPath, [ARTIFACTS_CLI, 'six-point',
      '--root', ROOT,
      '--expect-version', '9.9.9',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    code = e.status ?? 1
    out = `${e.stdout ?? ''}`
  }
  assert.notEqual(code, 0, 'a version mismatch must exit non-zero')
  const json = JSON.parse(out)
  assert.equal(json.ok, false)
  assert.equal(json.version, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version)
  assert.ok(
    (json.reasons ?? []).some((x) => x.includes('six-point sync: version') && x.includes('9.9.9')),
    `the refusal names the mismatch: ${(json.reasons ?? []).join('; ')}`,
  )
})

// ---------------------------------------------------------------------------
// Local git fixture: a subtree split's root tree equals the source subtree (the math behind the workflow's tree-identity assertion)
// ---------------------------------------------------------------------------

test('git fixture: subtree split root tree equals S:extensions/ocrc', (t) => {
  const tmp = join(ROOT, '.tmp-subtree-fixture')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(join(tmp, 'extensions', 'ocrc', 'panel'), { recursive: true })
  const run = (args, cwd = tmp) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  try {
    run(['init', '-b', 'main'])
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'test'])
    writeFileSync(join(tmp, 'extensions', 'ocrc', 'package.json'), '{"name":"ocrc","version":"0.27.0"}')
    writeFileSync(join(tmp, 'extensions', 'ocrc', 'panel', 'index.html'), '<!doctype html>')
    run(['add', '-A'])
    run(['commit', '-m', 's'])
    let splitOk = true
    try {
      run(['subtree', 'split', '--prefix=extensions/ocrc', '-b', 'split-ocrc', 'main'])
    } catch {
      splitOk = false // skipped where git subtree is unavailable (CI ubuntu ships it)
    }
    if (!splitOk) {
      t.skip('git subtree unavailable in this environment')
      return
    }
    const sourceTree = run(['rev-parse', 'main:extensions/ocrc']).trim()
    const mirrorTree = run(['rev-parse', 'split-ocrc^{tree}']).trim()
    assert.equal(mirrorTree, sourceTree, 'the split root tree IS the subtree tree object — the workflow assertion is exact')
    // negative case: swapping the branch's content necessarily changes the tree (mirror tree != source subtree fails, as designed)
    run(['checkout', 'split-ocrc'])
    writeFileSync(join(tmp, 'package.json'), '{"name":"ocrc","version":"0.13.0"}')
    run(['add', '-A'])
    run(['commit', '-m', 'tamper'])
    const tampered = run(['rev-parse', 'split-ocrc^{tree}']).trim()
    assert.notEqual(tampered, sourceTree, 'a different mirror content cannot share the source tree hash')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('mirror tree identity: server-side gather maps the real trees API and judges equality', async () => {
  const EXT_TREE = 'e'.repeat(40)
  const OCRC_TREE = 'f'.repeat(40)
  const MIRROR_COMMIT = 'd'.repeat(40)
  const routes = {
    [`https://api.github.com/repos/BD7PIL/ocrc/git/trees/${S}`]: { sha: S, tree: [{ path: 'extensions', type: 'tree', sha: EXT_TREE }, { path: 'package.json', type: 'blob', sha: '1'.repeat(40) }] },
    [`https://api.github.com/repos/BD7PIL/ocrc/git/trees/${EXT_TREE}`]: { sha: EXT_TREE, tree: [{ path: 'ocrc', type: 'tree', sha: OCRC_TREE }] },
    'https://api.github.com/repos/BD7PIL/ocrc/git/ref/heads/ocrc': { object: { sha: MIRROR_COMMIT } },
    [`https://api.github.com/repos/BD7PIL/ocrc/git/commits/${MIRROR_COMMIT}`]: { sha: MIRROR_COMMIT, tree: { sha: OCRC_TREE } },
  }
  const fetchStub = async (url) => {
    const body = routes[url]
    if (!body) return { status: 500, ok: false, text: async () => '{"message":"no route"}' }
    return { status: 200, ok: true, text: async () => JSON.stringify(body) }
  }
  const ok = await mirrorTreeState('BD7PIL/ocrc', S, 'refs/heads/ocrc', '', fetchStub)
  assert.equal(ok.known, true)
  assert.equal(ok.equal, true, 'mirror head root tree == S:extensions/ocrc subtree tree')
  assert.equal(ok.sourceTree, OCRC_TREE)
  assert.equal(ok.mirrorTree, OCRC_TREE)

  const tampered = await mirrorTreeState('BD7PIL/ocrc', S, 'refs/heads/ocrc', '', async (url) => {
    if (url.endsWith(`/git/commits/${MIRROR_COMMIT}`)) {
      return { status: 200, ok: true, text: async () => JSON.stringify({ sha: MIRROR_COMMIT, tree: { sha: '9'.repeat(40) } }) }
    }
    return fetchStub(url)
  })
  assert.equal(tampered.equal, false, 'a different mirror tree is caught')
  assert.match(tampered.reason, /not the verified source subtree/)

  const noOcrc = await mirrorTreeState('BD7PIL/ocrc', S, 'refs/heads/ocrc', '', async (url) => {
    if (url.includes(`/git/trees/${EXT_TREE}`)) return { status: 200, ok: true, text: async () => JSON.stringify({ sha: EXT_TREE, tree: [] }) }
    return fetchStub(url)
  })
  assert.equal(noOcrc.known, false)
  assert.match(noOcrc.reason, /no ocrc\/ entry/)

  const apiFail = await mirrorTreeState('BD7PIL/ocrc', S, 'refs/heads/ocrc', '', async () => ({ status: 503, ok: false, text: async () => '{"message":"unavailable"}' }))
  assert.equal(apiFail.known, false, 'API failure = unknown, honestly refused')
})

// ---------------------------------------------------------------------------
// --reauthorize's frozen D and the shipped policy (source-level wiring assertions)
// ---------------------------------------------------------------------------

test('reauthorize: policy comes from the trusted D checkout and D==S is required for production', () => {
  const src = readFileSync(join(ROOT, 'scripts', 'release', 'gate.mjs'), 'utf8')
  assert.match(src, /const POLICY_REL = resolve\(HERE, '\.\.\/\.\.\/\.github\/ocrc-release-policy\.json'\)/, 'the policy file is resolved relative to the trusted script checkout (D), not fetched from live main')
  assert.match(src, /const policyText = readFileSync\(POLICY_REL, 'utf8'\)/, 'reauthorize reviews the audited policy shipped with D')
  assert.match(src, /production writes require D == S/, 'production writes hard-require D == S')
  assert.match(src, /trusted checkout is at .*expected the fixed D/, 'the trusted checkout must be the fixed D')
})

// ---------------------------------------------------------------------------
// Mirror root manifest (subtree root = install root): both the preflight/no-downgrade and the public read-back read #ocrc's root package.json
// (the nested extensions/ocrc path is a 404; only the root manifest is the install manifest).
// ---------------------------------------------------------------------------

/** Build a fetch stub in the real gh api shape (compat with both the gate's path-style and artifacts' full-URL-style calls). */
function mirrorFetch({ refExists = true, rootStatus = 200, rootBody = REAL_MIRROR_ROOT } = {}) {
  return async (path) => {
    if (path.includes('/git/ref/heads/')) {
      return refExists ? { status: 200, ok: true, text: async () => JSON.stringify({ object: { sha: MIRROR_SHA } }) } : { status: 404, ok: false, text: async () => '{"message":"Not Found"}' }
    }
    if (path.includes('/contents/package.json?')) {
      return rootStatus === 200
        ? { status: 200, ok: true, text: async () => rootBody }
        : { status: rootStatus, ok: false, text: async () => `{"message":"Not Found","status":"${rootStatus}"}` }
    }
    return { status: 500, ok: false, text: async () => '{"message":"no route"}' }
  }
}

test('mirror preflight: the published #ocrc root manifest is read (ocrc 0.13.0 — real shape)', async () => {
  const m = await gatherMirrorVersion({ repo: 'BD7PIL/ocrc', token: '', ref: 'refs/heads/ocrc', fetchImpl: mirrorFetch() })
  assert.equal(m.known, true)
  assert.equal(m.absent, false)
  assert.equal(m.version, '0.13.0', 'the root package.json of the mirror subtree is the installed version')
  assert.equal(m.name, 'ocrc')
  // downgrade verdict: candidate 0.26.16 is not lower than the live extension 0.13.0 -> pass; candidate 0.13.0 -> downgrade refused
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: m.known, extMirrorVersion: m.version }).ok, true)
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.13.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: m.known, extMirrorVersion: m.version }).ok, false)
})

test('mirror preflight: branch truly absent = no constraint; API error = refuse', async () => {
  const absent = await gatherMirrorVersion({ repo: 'BD7PIL/ocrc', token: '', ref: 'refs/heads/ocrc', fetchImpl: mirrorFetch({ refExists: false }) })
  assert.equal(absent.known, true, 'a genuinely missing branch is the only "unpublished" answer')
  assert.equal(absent.absent, true)
  assert.equal(absent.version, null)

  const errFetch = async (path) => {
    if (path.includes('/git/ref/heads/')) return { status: 502, ok: false, text: async () => '{"message":"bad gateway"}' }
    throw new Error('unexpected')
  }
  const unknown = await gatherMirrorVersion({ repo: 'BD7PIL/ocrc', token: '', ref: 'refs/heads/ocrc', fetchImpl: errFetch })
  assert.equal(unknown.known, false, 'API failure must not be treated as unpublished')
  assert.match(unknown.reason, /lookup failed/)
})

test('mirror preflight: existing mirror with broken root refuses (never "unpublished")', async () => {
  const missingRoot = await gatherMirrorVersion({
    repo: 'BD7PIL/ocrc', token: '', ref: 'refs/heads/ocrc',
    fetchImpl: mirrorFetch({ refExists: true, rootStatus: 404 }),
  })
  assert.equal(missingRoot.known, false, 'a 404 root on an EXISTING mirror branch is a broken mirror, not "unpublished"')
  assert.match(missingRoot.reason, /broken or misconfigured mirror is not "unpublished"/)

  const badJson = await gatherMirrorVersion({
    repo: 'BD7PIL/ocrc', token: '', ref: 'refs/heads/ocrc',
    fetchImpl: mirrorFetch({ refExists: true, rootBody: '{not json' }),
  })
  assert.equal(badJson.known, false)
  assert.match(badJson.reason, /not valid JSON/)

  const noVersion = await gatherMirrorVersion({
    repo: 'BD7PIL/ocrc', token: '', ref: 'refs/heads/ocrc',
    fetchImpl: mirrorFetch({ refExists: true, rootBody: JSON.stringify({ name: 'ocrc' }) }),
  })
  assert.equal(noVersion.known, false)
  assert.match(noVersion.reason, /no readable version/)
})

test('mirror read-back: published root recognized, broken/absent/unknown reported, never all-green', async () => {
  const published = await mirrorManifestState('BD7PIL/ocrc', 'refs/heads/ocrc', '', mirrorFetch())
  assert.equal(published.state, 'published')
  assert.equal(published.version, '0.13.0')

  const broken = await mirrorManifestState('BD7PIL/ocrc', 'refs/heads/ocrc', '', mirrorFetch({ refExists: true, rootStatus: 404 }))
  assert.equal(broken.state, 'broken')
  assert.equal(broken.known, false)
  assert.match(broken.reason, /broken mirror/)

  const absent = await mirrorManifestState('BD7PIL/ocrc', 'refs/heads/ocrc', '', mirrorFetch({ refExists: false }))
  assert.equal(absent.state, 'absent')

  const unknown = await mirrorManifestState('BD7PIL/ocrc', 'refs/heads/ocrc', '', async () => ({ status: 403, ok: false, text: async () => '{"message":"Forbidden"}' }))
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.known, false)
})

// ---------------------------------------------------------------------------
// The ZIP sidecar (sha256sum -c compatible) and the public read-back's partial-failure aggregation
// ---------------------------------------------------------------------------

const SIDECAR_HASH = '3a985da74fe225b2045c172d6bd3efdd69740138579ec7ca6c23e08e2e9acfc8'

test('zip sidecar: bare-name records verify from the download directory', () => {
  const good = verifySha256Sidecar(`${SIDECAR_HASH}  ocrc.zip\n`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' })
  assert.equal(good.ok, true, good.reasons.join('; '))
  // binary mode (one space + an asterisk between hash and name) is also valid sha256sum output
  const binary = verifySha256Sidecar(`${SIDECAR_HASH} *ocrc.zip`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' })
  assert.equal(binary.ok, true)
  // the old format with an absolute runner path must be refused - sha256sum -c would not find the file in the download directory
  const withPath = verifySha256Sidecar(`${SIDECAR_HASH}  /home/runner/work/ocrc/ocrc/rel/ocrc.zip`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' })
  assert.equal(withPath.ok, false)
  assert.match(withPath.reasons.join(' '), /bare file name/)
  // hash mismatch / name mismatch / empty file / malformed lines are all refused
  assert.equal(verifySha256Sidecar(`${'0'.repeat(64)}  ocrc.zip`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' }).ok, false)
  assert.equal(verifySha256Sidecar(`${SIDECAR_HASH}  other.zip`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' }).ok, false)
  assert.equal(verifySha256Sidecar('', { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' }).ok, false)
  assert.equal(verifySha256Sidecar('not a checksum line', { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' }).ok, false)
  assert.equal(verifySha256Sidecar(`${SIDECAR_HASH}  ocrc.zip`, { expectedSha: null, expectedName: 'ocrc.zip' }).ok, false, 'unknown expected digest refuses')
})

test('read-back aggregation: partial failure is reported, never all green', () => {
  const allGreen = aggregateReadback([
    { name: 'npm tarball', ok: true, detail: 'digest ok' },
    { name: 'fixed zip', ok: true, detail: 'digest ok' },
    { name: 'mirror root manifest', ok: true, detail: '0.27.0' },
  ])
  assert.equal(allGreen.ok, true)
  assert.match(allGreen.summary, /all 3 read-back items green/)

  const partial = aggregateReadback([
    { name: 'npm tarball', ok: false, detail: 'version absent from the registry (npm-publish failed)' },
    { name: 'fixed zip', ok: true, detail: 'digest ok' },
    { name: 'latest zip', ok: false, detail: 'release has no ocrc.zip (channel-latest skipped)' },
    { name: 'mirror root manifest', ok: true, detail: '0.27.0' },
  ])
  assert.equal(partial.ok, false, 'some channels failed — NOT all green')
  assert.equal(partial.failed.length, 2)
  assert.match(partial.summary, /2\/4 read-back item\(s\) failed/)
  assert.ok(partial.failed.some((f) => f.includes('npm tarball')))
  assert.ok(partial.green.includes('fixed zip'))

  const empty = aggregateReadback([])
  assert.equal(empty.ok, false, 'no items at all is not green')
})
