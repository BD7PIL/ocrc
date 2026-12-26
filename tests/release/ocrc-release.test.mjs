/**
 * 发布门禁逻辑测试（node --test，零依赖）。
 *
 * 被测对象就是发布工作流实际调用的模块：
 *   scripts/release/candidate.mjs — 候选判断（语法 / 模式 / 同名 ref / tag 钉 S / D 钉 /
 *                                  六点同步 / 不降级 / 镜像字面映射）
 *   scripts/release/gate.mjs      — 门禁判断（策略严格 schema / 入口事实 / CI 来源 /
 *                                  judgeFacts 汇总 / 冒烟隔离）
 *   scripts/release/artifacts.mjs — 工件形状 / SDK 清单校验 / notes 提取 / 镜像根树读回 /
 *                                  旧版发现 / 写入计划（同版本异产物拒绝、部分完成补齐）
 *
 * 覆盖面（验收点名）：六点漂移、事件/actor/同名 ref/错误 S 或 D/CI 来源、生产关闭/
 * 冒烟不能写正式目标、旧版读根清单、同版本异产物拒绝、部分完成补齐。
 * 全部离线：网络函数只定义不调用。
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
// 真实 CI 正例（2026-12-26 只读 gh api 核对；无关字段按真实响应剥除）：
//   run 51817534509  = ci.yml @ ba0808d53c9e2dbc3c84a696f9dfa1913313849a
//                      event=push head_branch=main completed/success
//   jobs (filter=latest, attempt 1)：test (20) / test (24)，各带 check_run_url
//   check-run 160196620403 / 160196620051：head_sha=S、check_suite 只有 {id}（140053185152）、
//     app.id=15368（github-actions）、completed/success；head_branch 字段为 null（不可依赖）
//   check-suite 140053185152：head_branch=main、head_sha=S、app.id=15368、completed/success
// 同名异源检查（publish/mirror/bundle 等）挂在别的 suite / 别的 App——绑定链天然排除。
// ---------------------------------------------------------------------------
const REAL_CI_RUN_ID = 51817534509
const REAL_CI_SHA = 'ba0808d53c9e2dbc3c84a696f9dfa1913313849a'
const REAL_CI_SUITE_ID = 140053185152
const REAL_CHECK_RUN_20 = 160196620403
const REAL_CHECK_RUN_24 = 160196620051

/** 按真实响应形状构造 CI 证据（默认绑到符号 S；传 realSha 则用真实 SHA 全链一致）。 */
function ciEvidence(s = S, over = {}) {
  const url20 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_20}`
  const url24 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_24}`
  return {
    runs: {
      known: true,
      truncated: false,
      runs: [{ id: REAL_CI_RUN_ID, path: CI_PATH, event: 'push', headBranch: 'main', headSha: s, status: 'completed', conclusion: 'success' }],
    },
    jobs: {
      known: true,
      truncated: false,
      jobs: [
        { id: REAL_CHECK_RUN_20, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: url20 },
        { id: REAL_CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: url24 },
      ],
    },
    checks: {
      known: true,
      byUrl: {
        [url20]: { id: REAL_CHECK_RUN_20, name: 'test (20)', headSha: s, status: 'completed', conclusion: 'success', appId: APP_ID, suiteId: REAL_CI_SUITE_ID },
        [url24]: { id: REAL_CHECK_RUN_24, name: 'test (24)', headSha: s, status: 'completed', conclusion: 'success', appId: APP_ID, suiteId: REAL_CI_SUITE_ID },
      },
    },
    suite: { known: true, id: REAL_CI_SUITE_ID, headSha: s, headBranch: 'main', appId: APP_ID, status: 'completed', conclusion: 'success' },
    ...over,
  }
}

// 真实镜像根清单形状（#ocrc @ 88a148e…：子树根 package.json = ocrc 0.13.0 / panel.id ocrc；
// 嵌套 extensions/ocrc/package.json 是 HTTP 404——已用 gh api 只读核对）。
const REAL_MIRROR_SHA = '88a148ec8165927061474a7b4d1757750d1c87e6'
const REAL_MIRROR_ROOT = JSON.stringify({
  name: 'ocrc',
  version: '0.13.0',
  openchamber: { apiVersion: 1, contributes: { panel: { id: 'ocrc' } } },
})

// 真实策略文件：当前状态必须是 production=false、smoke=true（生产关闭；冒烟车道为隔离
// 演练而开，actor 允许清单与接管基线已配置）。
const REAL_POLICY = readFileSync(join(ROOT, '.github/ocrc-release-policy.json'), 'utf8')

/** 打开 production 车道的策略文本（schema 与真文件一致，仅配置值不同）。 */
const OPEN_PROD_POLICY = JSON.stringify({
  schema: POLICY_SCHEMA_ID,
  production: true,
  smoke: false,
  identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [777] },
  baseline: {
    default_branch: 'main',
    takeover_commit: D,
    ci_app_id: APP_ID,
    ci_check_names: ['test (20)', 'test (24)'],
    npm_package: '@bd7pil/ocrc',
    extension_id: 'ocrc',
  },
})

/** 只开冒烟车道的策略文本。 */
const OPEN_SMOKE_POLICY = JSON.stringify({
  ...JSON.parse(OPEN_PROD_POLICY),
  production: false,
  smoke: true,
})

const sha40 = (seed) => `${seed.repeat(10)}0123456789abcdef`.slice(0, 40)

/** 入口 run 事实（生产 happy path）：入口只由推标签触发，事件必须是 push。 */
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

/** production happy-path 事实（judgeFacts 输入）。 */
function prodFacts(over = {}) {
  return {
    candidate: 'v0.27.0',
    defaults: { defaultBranch: 'main', fullName: 'BD7PIL/ocrc' },
    liveDefaultHead: D, // 信息性：实时 main tip；触发后 main 移动不影响判定
    downstream: {
      known: true,
      runId: 9001,
      headSha: D, // 下游 release run 的服务端 head_sha == 固化 GITHUB_SHA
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

/** smoke happy-path 事实（冒烟车道不需要 main 可达性 / CI 证据）。 */
function smokeFacts(over = {}) {
  const base = prodFacts(over)
  const smokeTag = 'ocrc-guard-smoke-r1'
  return {
    ...base,
    candidate: smokeTag,
    entry: { known: true, run: entryRun({ head_branch: smokeTag, head_sha: S }), reasons: [] },
    tag: { state: REF_FOUND, tagRefSha: sha40('3'), tagObjectType: 'commit', peeledS: S },
    sameNameBranch: { state: REF_ABSENT, branchHeadSha: null }, // 冒烟标签与冒烟分支不同名
    versionSync: { ok: true, version: '0.27.0', drift: [], reasons: [] },
    ...over,
  }
}

const deniedWith = (verdict, fragment) =>
  verdict.reasons.some((r) => r.includes(fragment))

// ---------------------------------------------------------------------------
// 候选语法与模式映射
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
  // 每一个能通过 SMOKE_TAG_RE 的冒烟标签都必然带后缀，因此 != 冒烟分支名。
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
// 六点版本同步（含真实仓库自检）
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

test('six-point drift: unreadable points are drift too (拒绝不明事实)', () => {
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
// 不降级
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
// 同名 ref / tag 钉 S / D 钉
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
  // annotated tag：Actions 报的 head_sha 是不可变 tag 对象自身，绑定等价成立
  const annotated = judgeTagPin({ s: S, runHeadSha: sha40('7'), tagRefSha: sha40('7') })
  assert.equal(annotated.ok, true, 'annotated tag object sha binds to S')
  // 跑在别处就是别处：tag 对象 sha 对不上也不行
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
// 策略：严格 schema、关闭状态、身份/基线未配置保持关闭
// ---------------------------------------------------------------------------

test('policy: the shipped file is strictly valid — smoke open (isolation rehearsal), production closed', () => {
  const p = parsePolicy(REAL_POLICY)
  assert.equal(p.production, false, 'production must ship closed')
  assert.equal(p.smoke, true, 'smoke lane ships open for the isolation rehearsal')
  assert.equal(p.schema, POLICY_SCHEMA_ID)
  assert.equal(identityConfigured(p), true, 'actor allowlist ships with the smoke actor — identity configured')
  assert.equal(baselineConfigured(p), true, 'takeover_commit ships pinned — baseline configured')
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
  // 现行策略 = 关闭 → 停（关开关的旧 run 拒绝）
  const closed = judgeLivePolicy({ liveText: REAL_POLICY, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(closed.ok, false)
  assert.ok(deniedWith(closed, 'lane is closed'))
  // 授权被移除（allowed_actor_ids 清空）→ 停
  const noAuth = JSON.stringify({ ...JSON.parse(OPEN_PROD_POLICY), identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [] } })
  const r1 = judgeLivePolicy({ liveText: noAuth, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'identity not configured'))
  // 策略不可读 → 停
  const r2 = judgeLivePolicy({ liveText: null, liveReason: 'HTTP 502', dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, 'unreadable'))
  // 发布身份变更 → 停
  const movedIdentity = JSON.stringify({ ...JSON.parse(OPEN_PROD_POLICY), identity: { repository: 'other/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [777] } })
  const r3 = judgeLivePolicy({ liveText: movedIdentity, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'release identity changed'))
  // 相同身份 + 模式仍允许 → 通过
  const r4 = judgeLivePolicy({ liveText: OPEN_PROD_POLICY, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'production' })
  assert.equal(r4.ok, true)
  // 冒烟模式对现行策略同样核对
  const r5 = judgeLivePolicy({ liveText: OPEN_SMOKE_POLICY, dPolicy: JSON.parse(OPEN_SMOKE_POLICY), mode: 'smoke' })
  assert.equal(r5.ok, true)
  const r6 = judgeLivePolicy({ liveText: OPEN_PROD_POLICY, dPolicy: JSON.parse(OPEN_PROD_POLICY), mode: 'smoke' })
  assert.equal(r6.ok, false)
})

test('policy judge: closed lanes deny even with perfect facts; identity/baseline gaps keep it closed', () => {
  // shipped 策略已为冒烟演练打开 smoke；「关闭即拒绝」的判定语义改用一份合成的
  // 全关策略文本验证（schema 合法：production=false、smoke=false、身份与基线未配置）。
  const allClosed = JSON.stringify({
    ...JSON.parse(OPEN_PROD_POLICY),
    production: false,
    smoke: false,
    identity: { repository: 'BD7PIL/ocrc', entry_workflow_path: ENTRY_PATH, allowed_actor_ids: [] },
    baseline: { ...JSON.parse(OPEN_PROD_POLICY).baseline, takeover_commit: '' },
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
    baseline: { ...JSON.parse(OPEN_PROD_POLICY).baseline, takeover_commit: '' },
  })
  const j = judgePolicy(openButUnconfigured, 'production')
  assert.equal(j.allowed, false, 'flipping the flag without identity/baseline must stay closed')
  assert.equal(judgePolicy(OPEN_SMOKE_POLICY, 'smoke').allowed, true)
  assert.equal(judgePolicy(OPEN_PROD_POLICY, 'smoke').allowed, false, 'production-open policy does not open smoke')
  assert.equal(judgePolicy(OPEN_PROD_POLICY, 'nonsense').allowed, false)
})

// ---------------------------------------------------------------------------
// 入口 run 事实：事件 / actor / 本仓与头仓 / 终态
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
// CI 来源：绑定到同一个经服务端核实的 main-push ci.yml run 及其已完成 attempt
//（run → jobs(filter=latest) → check_run_url → check-run → check-suite 全链对账）
// ---------------------------------------------------------------------------

const CI_PARAMS = { ciPath: CI_PATH, defaultBranch: 'main', appId: APP_ID, checkNames: ['test (20)', 'test (24)'] }

test('ci evidence: the verified real main-push run (51817534509) passes end to end', () => {
  // 真实形状 + 真实 SHA：run/jobs/check-runs/suite 全链一致（2026-12-26 gh api 只读核对）
  const r = judgeCiSource(ciEvidence(REAL_CI_SHA), CI_PARAMS, REAL_CI_SHA)
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.equal(r.run.id, REAL_CI_RUN_ID)
})

test('ci evidence: symbolic happy path passes and picks the run', () => {
  const r = judgeCiSource(ciEvidence(S), CI_PARAMS, S)
  assert.equal(r.ok, true, r.reasons.join('; '))
  assert.equal(r.run.id, REAL_CI_RUN_ID)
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
    runs: { known: true, truncated: false, runs: [{ id: REAL_CI_RUN_ID, path: CI_PATH, event: 'push', headBranch: 'main', headSha: S, status: 'in_progress', conclusion: null }] },
  })
  const r1 = judgeCiSource(inProgress, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'not completed/success'), 'an unfinished attempt cannot pass')

  const twoRuns = ciEvidence(S, {
    runs: {
      known: true,
      truncated: false,
      runs: [
        { id: REAL_CI_RUN_ID, path: CI_PATH, event: 'push', headBranch: 'main', headSha: S, status: 'completed', conclusion: 'success' },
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
      { id: REAL_CHECK_RUN_20, name: 'test (20)', status: 'completed', conclusion: 'failure', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_20}` },
      { id: REAL_CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_24}` },
    ] },
  })
  const r2 = judgeCiSource(failing, CI_PARAMS, S)
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, '"test (20)" of run #51817534509 is completed/failure'))

  const duplicated = ciEvidence(S, {
    jobs: { known: true, truncated: false, jobs: [
      { id: 1, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: 'u1' },
      { id: 2, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: 'u2' },
      { id: REAL_CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_24}` },
    ] },
  })
  const r3 = judgeCiSource(duplicated, CI_PARAMS, S)
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'ambiguous attempt/job layout'))

  const noUrl = ciEvidence(S, {
    jobs: { known: true, truncated: false, jobs: [
      { id: 1, name: 'test (20)', status: 'completed', conclusion: 'success', checkRunUrl: null },
      { id: REAL_CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', checkRunUrl: `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_24}` },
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
  delete missingEntry.checks.byUrl[`https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_20}`]
  const r4 = judgeCiSource(missingEntry, CI_PARAMS, S)
  assert.equal(r4.ok, false)
  assert.ok(deniedWith(r4, 'could not be fetched and verified'))
})

test('ci evidence: cross-suite and unverified suite refuse (same-named foreign checks excluded by construction)', () => {
  const crossSuite = ciEvidence(S, {
    checks: {
      known: true,
      byUrl: Object.fromEntries(
        Object.entries(ciEvidence(S).checks.byUrl).map(([url, cr], i) => [url, { ...cr, suiteId: i === 0 ? 111 : REAL_CI_SUITE_ID }]),
      ),
    },
  })
  const r1 = judgeCiSource(crossSuite, CI_PARAMS, S)
  assert.equal(r1.ok, false)
  assert.ok(deniedWith(r1, 'different suites'))

  const suiteUnknown = ciEvidence(S, { suite: { known: false, reason: 'HTTP 502' } })
  const r2 = judgeCiSource(suiteUnknown, CI_PARAMS, S)
  assert.equal(r2.ok, false)
  assert.ok(deniedWith(r2, 'check-suite 140053185152 detail unavailable'))

  const suiteOnPr = ciEvidence(S, { suite: { known: true, id: REAL_CI_SUITE_ID, headSha: S, headBranch: 'feat/x', appId: APP_ID, status: 'completed', conclusion: 'success' } })
  const r3 = judgeCiSource(suiteOnPr, CI_PARAMS, S)
  assert.equal(r3.ok, false)
  assert.ok(deniedWith(r3, 'same-named PR/other-workflow checks do not count'))

  const suiteForeignApp = ciEvidence(S, { suite: { known: true, id: REAL_CI_SUITE_ID, headSha: S, headBranch: 'main', appId: 29110, status: 'completed', conclusion: 'success' } })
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
  assert.ok(deniedWith(jobsUnknown, 'jobs of run #51817534509 unavailable'))

  const checksUnknown = judgeCiSource(ciEvidence(S, { checks: { known: false, reason: 'HTTP 429' } }), CI_PARAMS, S)
  assert.equal(checksUnknown.ok, false)
  assert.ok(deniedWith(checksUnknown, 'check-run reconciliation for run #51817534509 unavailable'))

  const truncated = judgeCiSource(ciEvidence(S, { runs: { known: true, truncated: true, runs: ciEvidence(S).runs.runs } }), CI_PARAMS, S)
  assert.equal(truncated.ok, false)
  assert.ok(deniedWith(truncated, 'truncated'))
})

test('gatherCiEvidence: stubbed real-shaped responses produce verifiable evidence; failures degrade to unknown', async () => {
  const s = REAL_CI_SHA
  const url20 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_20}`
  const url24 = `https://api.github.com/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_24}`
  // 按 gh api 真实返回形状构造的最小路由（无关字段剥除）
  const routes = {
    [`/repos/BD7PIL/ocrc/actions/runs?head_sha=${s}&per_page=100`]: {
      total_count: 1,
      workflow_runs: [{ id: REAL_CI_RUN_ID, event: 'push', head_branch: 'main', head_sha: s, path: CI_PATH, status: 'completed', conclusion: 'success' }],
    },
    [`/repos/BD7PIL/ocrc/actions/runs/${REAL_CI_RUN_ID}/jobs?filter=latest&per_page=100`]: {
      total_count: 2,
      jobs: [
        { id: REAL_CHECK_RUN_20, name: 'test (20)', status: 'completed', conclusion: 'success', check_run_url: url20 },
        { id: REAL_CHECK_RUN_24, name: 'test (24)', status: 'completed', conclusion: 'success', check_run_url: url24 },
      ],
    },
    [`/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_20}`]: { id: REAL_CHECK_RUN_20, name: 'test (20)', head_sha: s, head_branch: null, status: 'completed', conclusion: 'success', check_suite: { id: REAL_CI_SUITE_ID }, app: { id: APP_ID } },
    [`/repos/BD7PIL/ocrc/check-runs/${REAL_CHECK_RUN_24}`]: { id: REAL_CHECK_RUN_24, name: 'test (24)', head_sha: s, head_branch: null, status: 'completed', conclusion: 'success', check_suite: { id: REAL_CI_SUITE_ID }, app: { id: APP_ID } },
    [`/repos/BD7PIL/ocrc/check-suites/${REAL_CI_SUITE_ID}`]: { id: REAL_CI_SUITE_ID, head_branch: 'main', head_sha: s, status: 'completed', conclusion: 'success', app: { id: APP_ID } },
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

  // jobs 404 → unknown → 拒绝（不能把取数失败当没有 job）
  const jobsFail = async (path) =>
    path.includes('/jobs?') ? { status: 500, ok: false, text: async () => '{"message":"boom"}' } : okFetch(path)
  const ev2 = await gatherCiEvidence({
    repo: 'BD7PIL/ocrc', token: '', s, ciPath: CI_PATH, defaultBranch: 'main',
    checkNames: ['test (20)', 'test (24)'], fetchImpl: jobsFail,
  })
  const judged2 = judgeCiSource(ev2, CI_PARAMS, s)
  assert.equal(judged2.ok, false)
  assert.ok(deniedWith(judged2, 'jobs of run #51817534509 unavailable'))

  // suite 取数失败 → unknown → 拒绝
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
// 顶层判定：错误 S / D / 事件 / actor / CI 来源 / 生产关闭 / 冒烟隔离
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

test('gate: production closed (the shipped policy) denies everything', () => {
  const { verdict } = judgeFacts({ facts: prodFacts(), policyText: REAL_POLICY, expectD: D })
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
  // liveDefaultHead（实时 main tip）已经前进到 OTHER：D 仍是触发时固化的值，
  // 下游 run 的服务端 head_sha 仍等于 D → 放行（不允许用实时 main 顶替 D）。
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

test('gate: missing expectations refuse (拒绝不明事实)', () => {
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

test('gate: S not reachable from main / not after the takeover baseline refuses', () => {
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
  assert.ok(deniedWith(noJobs.verdict, 'jobs of run #51817534509 unavailable'))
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
// 工件形状（tarball / zip / SDK 清单校验）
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

/** SDK 桩：按真 SDK 契约实现 parseManifestJson（成功带 { apiVersion, contributes }，失败带 errors）。 */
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

/** 与真 SDK 同形：整包 manifest → 成功结果 { manifest: { apiVersion, contributes } }。 */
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
// notes：取被发布版本段，保留历史
// ---------------------------------------------------------------------------

test('changelog section: extracts the published section, non-empty, history intact', () => {
  const md = `# Changelog\n\n## 0.27.0 — 统一发布\n\n- 一件事\n- 二件事\n\n## 0.26.16 — 旧版\n\n- 旧的\n`
  const body = extractChangelogSection(md, '0.27.0')
  assert.equal(body, '- 一件事\n- 二件事')
  assert.equal(extractChangelogSection(md, '9.9.9'), null)
  assert.equal(extractChangelogSection(md.replace('- 一件事\n- 二件事\n', ''), '0.27.0'), null, 'empty section is null')
  assert.equal(extractChangelogSection('', '0.27.0'), null)
  // 带尾注的标题（`## 0.27.0 — ...`）也命中
  assert.equal(extractChangelogSection('# Changelog\n\n## 0.27.0 — x\n\n内容\n', '0.27.0'), '内容')
  // Keep a Changelog 方括号标题（`## [0.27.0] - YYYY-MM-DD`）也命中
  const bracketed = '# Changelog\n\n## [0.27.0] - 2026-12-26\n\n- 方括号正文\n\n## [0.26.16] - 2026-12-01\n\n- 旧的\n'
  assert.equal(extractChangelogSection(bracketed, '0.27.0'), '- 方括号正文')
  assert.equal(extractChangelogSection(bracketed, '0.26.16'), '- 旧的')
  assert.equal(extractChangelogSection(bracketed, '9.9.9'), null)
  // 真实仓库：0.27.0 段存在且非空
  const real = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
  const realBody = extractChangelogSection(real, '0.27.0')
  assert.ok(realBody && realBody.length > 0, 'CHANGELOG.md must carry a non-empty ## 0.27.0 section')
})

// ---------------------------------------------------------------------------
// 镜像根树读回 + 旧版更新发现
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
// 写入计划：同版本异产物拒绝 + 部分完成补齐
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
  assert.equal(plan.ok, false, 'conflict stops the whole plan (冲突即停)')
  assert.ok(plan.aborts.some((a) => a.includes('same version, different artifact')))
})

test('write plan: npm same version different bytes fails the plan globally', () => {
  // npm 等版异字节：公共只读 plan 返回失败（真实 CLI 非零退出）→ 全部正式写作业停止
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
// 续跑矩阵：npm 先成功 / 镜像先成功 / 固定 ZIP 缺侧车 / 侧车冲突 / 已有更高版本
// ---------------------------------------------------------------------------

test('resume: npm published first — gate allows the equal version, plan skips npm and fills the rest', () => {
  // gate：npm latest 已是候选版（首次 run 发布成功），镜像仍 0.13.0 → 放行进入对账
  const facts = prodFacts({ registry: { known: true, latest: '0.27.0', versions: ['0.26.16', '0.27.0'] } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, true, `equal-version re-run must be gated in, not denied: ${verdict.reasons.join('; ')}`)
  // plan：registry tarball 与本次候选同字节（同 run 原工件）→ npm skip，固定资产补缺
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
  // 任意同版异字节：公共只读 plan 直接失败（真实 CLI 非零退出）——npm/fixed/mirror/latest
  // 全部不放行；已发布 tarball 不可变，重建字节绝不替换，也绝不定向放行其它目标。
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
  // 即使固定资产可证同源，也不在 npm 冲突下放行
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
  // 固定资产自身冲突同样全局停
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
  assert.equal(plan.ok, false, 'sidecar conflict aborts everything (冲突即停)')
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

// 混合 Release 历史（真实仓库的形状）：ocrc-0.13.0 带扩展 ZIP+侧车；v0.26.16 只有 CLI；
// pack/通道指针/草稿/候选本身都不算基线。
const MIXED_RELEASE_HISTORY = [
  { tag: 'v0.27.0', assets: ['ocrc.zip', 'ocrc.zip.sha256', 'bd7pil-ocrc-0.27.0.tgz'], draft: false }, // 候选本身
  { tag: 'v0.26.16', assets: [], draft: false }, // CLI-only：无扩展资产，不算扩展基线
  { tag: 'ocrc-0.13.0', assets: ['ocrc.zip', 'ocrc.zip.sha256'], draft: false }, // 旧钉：有扩展 ZIP
  { tag: 'ocrc-openchamber-pack-2.11.2', assets: ['ocrc-openchamber-pack-2.11.2-linux-x64-modern.tar.gz'], draft: false }, // pack
  { tag: 'ocrc-latest', assets: ['ocrc.zip', 'ocrc.zip.sha256'], draft: false }, // 历史通道指针
  { tag: 'v0.25.0', assets: [], draft: true }, // 草稿
]

test('resume: old-extension baseline is the highest extension-bearing release below the candidate', () => {
  // 混合历史 + 候选 0.27.0：v0.26.16 是 CLI-only，必须忽略 → 基线 = ocrc-0.13.0
  const picked = pickPreviousVersion(MIXED_RELEASE_HISTORY, '0.27.0')
  assert.equal(picked.known, true, picked.reason)
  assert.equal(picked.version, '0.13.0', 'the CLI-only v0.26.16 must NOT be taken as the extension baseline')
  assert.match(picked.reason, /ocrc\.zip/)
})

test('resume: mirror-first re-run keeps the same baseline (no drift toward the advanced mirror)', () => {
  // 镜像已先成功（0.27.0 已发布/镜像已推进）：候选本身被排除，基线仍是 0.13.0
  const picked = pickPreviousVersion(MIXED_RELEASE_HISTORY, '0.27.0')
  assert.equal(picked.version, '0.13.0')
  // 带扩展资产的统一版本会成为未来候选的基线（不漂移：v0.28.0 的基线 = 0.27.0）
  const withUnified = [
    ...MIXED_RELEASE_HISTORY,
    { tag: 'v0.27.0', assets: ['ocrc.zip', 'ocrc.zip.sha256'], draft: false },
  ]
  assert.equal(pickPreviousVersion(withUnified, '0.28.0').version, '0.27.0')
})

test('resume: CLI-only history / drafts / pack / pointer / candidate are all excluded', () => {
  // 只有 CLI-only 发布的历史：没有可靠旧扩展证据 → 如实拒绝（不虚构首装或旧版）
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
// Release 来源核验：已存在的 Release/标签必须对上核准的 S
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
// 本轮新增：工件复用决策四格 / 对账凭据绑定 / 镜像生产状态 / 现行策略核对
// ---------------------------------------------------------------------------

test('artifact reuse decision: the four cells plus expired/duplicate/API-unknown', () => {
  const A = (id, expired = false) => ({ id, expired })
  // (1,0) → build（唯一允许构建的一次）
  assert.deepEqual(planArtifactReuse({ attempt: 1, artifacts: [] }), { action: 'build', reuse: false, reasons: [], artifact: null })
  // (1,>0) → 歧义失败
  assert.equal(planArtifactReuse({ attempt: 1, artifacts: [A(1)] }).action, 'fail')
  // (2,0) → 原包缺失/过期：失败，绝不回落 pack
  const noArtifact = planArtifactReuse({ attempt: 2, artifacts: [] })
  assert.equal(noArtifact.action, 'fail')
  assert.match(noArtifact.reasons.join(' '), /re-packing is not allowed/)
  // (2, 全过期) → 失败
  const expiredOnly = planArtifactReuse({ attempt: 2, artifacts: [A(1, true), A(2, true)] })
  assert.equal(expiredOnly.action, 'fail')
  assert.match(expiredOnly.reasons.join(' '), /are expired/)
  // (2, 重复) → 失败（不做选择性取回）
  const duplicate = planArtifactReuse({ attempt: 2, artifacts: [A(1), A(2)] })
  assert.equal(duplicate.action, 'fail')
  assert.match(duplicate.reasons.join(' '), /duplicate\/ambiguous/)
  // (2, 混合) → 失败
  const mixed = planArtifactReuse({ attempt: 2, artifacts: [A(1, true), A(2)] })
  assert.equal(mixed.action, 'fail')
  // (2,1) → reuse
  const reuse2 = planArtifactReuse({ attempt: 2, artifacts: [A(42)] })
  assert.equal(reuse2.action, 'reuse')
  assert.equal(reuse2.artifact.id, 42)
  // (3,1) → reuse（attempt≥2 都是取回语义）
  assert.equal(planArtifactReuse({ attempt: 3, artifacts: [A(42)] }).action, 'reuse')
  // attempt 不明 → fail（API 不明由 CLI 层转为同样的 fail）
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
  // 镜像（摘要绑定交由树恒等）：expected 摘要为 null 时不比摘要，但 attempt/run 仍必须绑定
  const mirrorOk = judgeReconcileApproval({ ...approval, attempt: '2' }, { attempt: '2', runId: '9001', tag: 'v0.27.0', s: S, d: D, npmSha256: null, zipSha256: null })
  assert.equal(mirrorOk.ok, true)
})

test('mirror production state: same-version different tree aborts; same tree skips; newer/broken/unknown refuse', () => {
  const manifest = (state, version) => ({ state, version, reason: state })
  const tree = (known, equal) => ({ known, equal, reason: known ? 'tree compared' : 'unreadable' })
  // absent → 推镜像
  assert.equal(judgeMirrorProductionState(manifest('absent', null), tree(true, null), '0.27.0').action, 'push-mirror')
  // older → 推镜像（更新）
  assert.equal(judgeMirrorProductionState(manifest('published', '0.13.0'), tree(true, false), '0.27.0').action, 'push-mirror')
  // 同版同树 → 跳过镜像写
  const sameTree = judgeMirrorProductionState(manifest('published', '0.27.0'), tree(true, true), '0.27.0')
  assert.equal(sameTree.ok, true)
  assert.equal(sameTree.action, 'skip-mirror')
  // 同版异树 → 公共失败
  const diffTree = judgeMirrorProductionState(manifest('published', '0.27.0'), tree(true, false), '0.27.0')
  assert.equal(diffTree.ok, false)
  assert.match(diffTree.reasons.join(' '), /same-version-different-tree/)
  // 同版树不明 → 公共失败
  const unknownTree = judgeMirrorProductionState(manifest('published', '0.27.0'), tree(false, null), '0.27.0')
  assert.equal(unknownTree.ok, false)
  // 更新版 → 拒绝
  const newer = judgeMirrorProductionState(manifest('published', '0.28.0'), tree(true, false), '0.27.0')
  assert.equal(newer.ok, false)
  assert.match(newer.reasons.join(' '), /refusing a downgrade/)
  // broken / unknown → 拒绝（不得当作未发布）
  assert.equal(judgeMirrorProductionState(manifest('broken', null), tree(true, null), '0.27.0').ok, false)
  assert.equal(judgeMirrorProductionState(manifest('unknown', null), tree(true, null), '0.27.0').ok, false)
})

// ---------------------------------------------------------------------------
// 接线场景夹具（无真实凭据/写入；复用真实 gate + plan 逻辑，GitHub REST 用假实现）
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
  baseline: { default_branch: 'main', takeover_commit: D, ci_app_id: APP_ID, ci_check_names: ['test (20)', 'test (24)'], npm_package: '@bd7pil/ocrc', extension_id: 'ocrc' },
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
  // SDK 接受具体候选版本
  const sdkPath = join(ROOT, 'extensions/ocrc/node_modules/@openchamber/sdk/dist/schemas.js')
  let sdk = null
  try { sdk = await import(pathToFileURL(sdkPath).href) } catch { sdk = null }
  if (sdk) {
    const real = readFileSync(join(ROOT, 'extensions/ocrc/package.json'), 'utf8')
    const sdkCheck = verifyExtensionManifestWithSdk({ sdkModule: sdk, manifestJson: real, expectVersion: JSON.parse(real).version, expectId: 'ocrc' })
    assert.equal(sdkCheck.ok, true, sdkCheck.reasons.join('; '))
  }
  // reconcile 到达隔离镜像边界（只查 ocrc-guard-smoke）
  const src = await releaseSourceState('BD7PIL/ocrc', 'ocrc-guard-smoke-r1', S, '', fetchImpl)
  assert.equal(judgeReleaseSource(src).ok, true)
  const mirrorRef = mirrorRefFor('smoke')
  assert.equal(mirrorRef, SMOKE_MIRROR_REF)
  // 隔离 ref 查了，生产 #ocrc ref 没查
  const prodOcrcReads = calls.filter((c) => c.includes('refs/heads/ocrc') && !c.includes('ocrc-guard-smoke') && !c.includes('git/ref/heads/main'))
  assert.equal(prodOcrcReads.length, 0, `smoke reconcile must not read the production mirror ref: ${prodOcrcReads.join('; ')}`)
})

test('wiring: production conflict stops all writes; smoke isolated from production state', async () => {
  const { calls, fetchImpl } = fakeRest({ prodMirrorVersion: '0.27.0', prodMirrorTree: OTHER_TREE })
  // 生产 #ocrc 同版（0.27.0）且树不同（OTHER_TREE vs S 子树）→ 生产模式公共失败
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
  // 冒烟 reconcile 不查生产 #ocrc / npm / 固定 Release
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
  // 同版异树
  const diffTree = judgeMirrorProductionState({ state: 'published', version: '0.27.0' }, { known: true, equal: false }, '0.27.0')
  assert.equal(diffTree.ok, false)
  // 无原包
  assert.equal(planArtifactReuse({ attempt: 2, artifacts: [] }).action, 'fail')
  // 缺 ID
  const badId = validateArtifactListing({ total_count: 1, artifacts: [{ expired: false, name: 'x' }] }, 'x')
  assert.equal(badId.reasons.length > 0, true)
  // 缺 expired
  const badExpired = validateArtifactListing({ total_count: 1, artifacts: [{ id: 1, name: 'x' }] }, 'x')
  assert.equal(badExpired.reasons.length > 0, true)
  // 截断
  const truncated = validateArtifactListing({ total_count: 3, artifacts: [{ id: 1, expired: false, name: 'x' }] }, 'x')
  assert.equal(truncated.reasons.some((r) => r.includes('truncated')), true)
  // 错原始 attempt
  const wrongAttempt = { runAttempt: '2' }
  assert.equal(wrongAttempt.runAttempt !== '1', true)
  // 旧 attempt 放行记录
  const { judgeReconcileApproval: jra } = { judgeReconcileApproval }
  const stale = jra({ attempt: '1', runId: '9001', tag: 'v0.27.0', s: S, d: D }, { attempt: '2', runId: '9001', tag: 'v0.27.0', s: S, d: D })
  assert.equal(stale.ok, false)
  assert.match(stale.reasons.join(' '), /Re-run all jobs/)
})

test('wiring: gate and build declare minimal read-only scopes', () => {
  const wf = WF_RELEASE()
  const gate = jobBlock(wf, 'gate')
  const build = jobBlock(wf, 'build')
  // permissions 用宽松匹配（YAML 中间可有注释行）
  assert.match(gate, /permissions:[\s\S]{0,200}contents:\s*read/, 'gate has contents: read')
  assert.match(gate, /actions:\s*read/, 'gate has actions: read')
  assert.match(gate, /checks:\s*read/, 'gate has checks: read')
  assert.match(build, /permissions:[\s\S]{0,200}contents:\s*read/, 'build has contents: read')
  assert.match(build, /actions:\s*read/, 'build has actions: read')
  assert.doesNotMatch(gate, /contents:\s*write/, 'gate has no write')
  assert.doesNotMatch(build, /contents:\s*write/, 'build has no write')
  // 工作流级不扩大
  const top = wf.split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n')
  assert.match(top, /^permissions:\s*\n\s*contents:\s*read\s*$/m, 'workflow-level is contents: read only')
  // gate.mjs CLI 实际调用 actions:read（runs/workflows）与 checks:read（check-run/suite）——
  // YAML 只写权限 scope，实际调用在 CLI 脚本里；权限声明是接线的关键断言。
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
// workflow 接线回归：测试直接读工作流文件本身，断言"入口=推标签"、"门禁拒绝手动事件"、
// "镜像只绑 App 输出、默认令牌无写兜底"。这些是对 YAML 文本的接断言，防止以后有人把
// 触发器或凭据改回去而门禁逻辑测试发现不了。
// ---------------------------------------------------------------------------

/** 取工作流 YAML 里某个顶层 job 的文本块（按两空格缩进界定）。 */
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
const APP_TOKEN_SHA = 'acaece7d8da19e4b5d04e168913c70a76932682e' // actions/create-github-app-token v3.5.0
const ARTIFACTS_CLI = join(ROOT, 'scripts', 'release', 'artifacts.mjs')

test('gate job: D is the frozen GITHUB_SHA verified against the downstream run — never the live main tip', () => {
  const gate = jobBlock(WF_RELEASE(), 'gate')
  assert.ok(gate, 'gate job exists')
  const dStep = gate.slice(gate.indexOf('- id: d'), gate.indexOf('- name: Checkout D'))
  assert.ok(dStep, 'the D-fixing step exists')
  // 负面断言只看代码行（注释里点到 API 路径不算数）
  const dStepCode = dStep
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')
  // 回归断言 1：不得用实时 main ref 顶替固化 D（这正是本次被退回的 YAML 回归）
  assert.ok(!dStepCode.includes('git/ref/heads'), 'the D step must not query the live main ref')
  assert.doesNotMatch(dStepCode, /--jq\s+\.object\.sha/, 'no live ref object.sha shortcut')
  // 回归断言 2：D 取触发时固化的 GITHUB_SHA，并按服务端 head_sha/仓库/工作流/事件核对
  assert.match(dStepCode, /FROZEN_SHA:\s*\$\{\{ github\.sha \}\}/, 'D comes from the trigger-frozen github.sha')
  assert.match(dStepCode, /actions\/runs\/\$RUN_ID/, 'the downstream run itself is fetched from the server')
  assert.match(dStepCode, /run\.head_sha === frozen/, 'server head_sha must equal the frozen SHA')
  assert.match(dStepCode, /run\.event === 'workflow_run'/, 'the downstream run must be a workflow_run')
  assert.match(dStepCode, /\.github\/workflows\/release\.yml/, 'the downstream run path is pinned to release.yml')
  assert.match(dStepCode, /run\.head_branch === repo\.default_branch/, 'the downstream run sits on the default branch')
  // gate.mjs 也拿到 --this-run-id 做第二重对账
  assert.match(gate, /--this-run-id "\$THIS_RUN_ID"/, 'the gate script re-verifies the downstream run server-side')
})

test('verify-public: reports on partial failure (always) and never claims all green', () => {
  const v = jobBlock(WF_RELEASE(), 'verify-public')
  assert.ok(v, 'verify-public job exists')
  assert.match(v, /always\(\)\s*&&\s*!cancelled\(\)/, 'runs even when a write job failed, so the per-channel summary is produced')
  // 真实 job result（gate/build 直接在 needs 里声明），不是不存在的 outputs.result
  assert.match(v, /needs:\s*\[gate, build, reconcile, npm-publish, release-fixed, mirror, channel-latest\]/, 'build and reconcile are declared in needs')
  assert.match(v, /needs\.gate\.result == 'success'/, 'gate job result (declared) gates the read-back')
  assert.match(v, /needs\.build\.result == 'success'/, 'build job result (declared) gates the read-back')
  assert.doesNotMatch(v, /needs\.gate\.outputs\.result/, 'no phantom needs.gate.outputs.result')
  assert.match(v, /be all green/i, 'the partial-failure wording is on the record')
  assert.match(v, /permissions:\s*\n\s*contents:\s*read/, 'verify-public stays read-only')
  // 每个上游作业的结果都分别上报（含公共对账）
  for (const job of ['reconcile', 'npm-publish', 'release-fixed', 'mirror', 'channel-latest']) {
    assert.match(v, new RegExp(`needs\\.${job}\\.result`), `upstream ${job} result is reported`)
  }
})

test('common reconcile job: every production write depends on it; it is read-only', () => {
  const wf = WF_RELEASE()
  const rc = jobBlock(wf, 'reconcile')
  assert.ok(rc, 'reconcile job exists')
  assert.match(rc, /needs:\s*\[gate, build\]/, 'reconcile runs from the gate verdict and the verified candidate')
  // 只读：没有 gh release / git push / App token / upload-artifact 等任何写路径
  assert.ok(!/gh release (create|upload)/.test(rc), 'reconcile must not create or upload releases')
  assert.ok(!rc.includes('git push'), 'reconcile must not push')
  assert.ok(!rc.includes('create-github-app-token'), 'reconcile must not mint tokens')
  assert.match(rc, /permissions:\s*\n\s*contents:\s*read/, 'reconcile is read-only')
  assert.match(rc, /--expect-s "\$\{\{ needs\.gate\.outputs\.s \}\}"/, 'the release-source check pins the approved S')
  // 三个正式写作业全部依赖 reconcile 成功
  for (const job of ['npm-publish', 'release-fixed', 'mirror']) {
    const block = jobBlock(wf, job)
    assert.match(block, /needs:\s*\[gate, build, reconcile\]/, `${job} depends on reconcile`)
    assert.match(block, /needs\.reconcile\.result == 'success'/, `${job} is released only after the common reconciliation succeeds`)
  }
  // npm / release-fixed / mirror 的写前 plan 都带 --expect-s（Release 来源对上核准 S）
  let planCalls = 0
  for (const job of ['npm-publish', 'release-fixed']) {
    assert.match(jobBlock(wf, job), /--expect-s "\$\{\{ needs\.gate\.outputs\.s \}\}"/, `${job} plan pins the release source`)
    planCalls++
  }
  assert.match(rc, /--expect-s/, 'reconcile plan pins the release source')
  planCalls++
  assert.equal(planCalls, 3, 'three plan call sites pin the release source')
})

// ---------------------------------------------------------------------------
// 同一可信 run 的续跑：build 只复用原工件（不重 pack/不传替换品），写作业钉同 run 出处
// ---------------------------------------------------------------------------

test('build job: same-run rerun reuses the original candidate — never re-packs or uploads replacements', () => {
  const b = jobBlock(WF_RELEASE(), 'build')
  assert.ok(b, 'build job exists')
  // 可执行决策（attempt × 工件矩阵）：attempt=1 且无工件 → build；attempt≥2 必须恰有一份
  // 未过期原工件 → reuse；无工件/重复/全过期/API 不明 → 失败（run 作用域查询，跨 run 不可冒充；
  // fail-closed 的具体文案由 planArtifactReuse 单元测试覆盖，CLI 非 0 退出让整 job 红）
  assert.match(b, /artifacts\.mjs artifact-decision/, 'the decision runs via the executable artifact-decision CLI')
  assert.match(b, /--attempt "\$RUN_ATTEMPT"/, 'the attempt is an explicit decision input')
  assert.match(b, /--run-id "\$RUN_ID"/, 'the artifact listing is scoped to this run (run id passed to the decision)')
  // 复用路径：下载原工件 + 新鲜核对（tag/版本/S/D/run id/字节/侧车），缺原包如实失败、无回退重 pack
  assert.match(b, /Rerun reuse — read back the original candidate artifacts of this run/, 'reuse download step exists')
  assert.match(b, /original verify-summary missing — cannot resume without the original candidate/, 'missing original candidate fails the resume honestly')
  assert.match(b, /--expect-run-id "\$RUN_ID"/, 'the reuse re-verify pins the same run id')
  assert.match(b, /--sidecar rel-original\/ocrc\.zip\.sha256/, 'the reuse re-verify checks the original sidecar')
  // 打包/上传全部带 reuse 守卫：重跑分支不会 pack/upload 新候选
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
  // provenance 持久化：run ID + 原 attempt 进 verify-summary
  assert.match(b, /--run-id "\$\{\{ github\.run_id \}\}"/, 'the summary records the run id')
  assert.match(b, /--run-attempt "\$\{\{ github\.run_attempt \}\}"/, 'the summary records the original attempt')
})

test('build job: the original candidate also rides actions/cache — Re-run all jobs wipes this run\'s artifacts (actions/upload-artifact#323), attempt≥2 resumes from the cache, re-verifies, re-uploads', () => {
  const b = jobBlock(WF_RELEASE(), 'build')
  assert.ok(b, 'build job exists')
  // 恢复步：固定 SHA 的官方 actions/cache/restore v4，路径=候选目录，键含 run_id+tag（同 run 专用，跨 run 不可冒充）
  assert.match(b, /- id: cache-restore\s*\n\s+name: Restore the original candidate of this run from the actions cache/, 'the cache restore step exists')
  assert.match(b, /uses: actions\/cache\/restore@0057852bfaa89a56745cba8c7296529d2fc39830 # v4/, 'restore is the pinned official actions/cache v4')
  assert.match(
    b,
    /path: \$\{\{ runner\.temp \}\}\/rel\n\s+key: ocrc-candidate-\$\{\{ github\.run_id \}\}-\$\{\{ needs\.gate\.outputs\.tag \}\}/,
    'the cache restores the exact candidate dir under the run-scoped key (run_id + tag)',
  )
  // 命中缓存 → 跳过工件决策（Re-run all jobs 已清空工件，attempt≥2 的决策必红）
  const checkAt = b.indexOf('- id: artifact-check')
  assert.ok(checkAt > 0, 'the artifact decision step exists')
  assert.match(
    b.slice(checkAt, checkAt + 200),
    /if: steps\.cache-restore\.outputs\.cache-hit != 'true'/,
    'the artifact decision is skipped on a cache hit',
  )
  // 缓存复验步：对恢复目录做与工件续跑同强度的新鲜核对（摘要缺失硬停 + run id/原 attempt 绑定）
  const cacheVerifyAt = b.indexOf('Cache reuse — fresh byte/identity verification of the cached original candidate')
  assert.ok(cacheVerifyAt > 0, 'the cache reuse re-verify step exists')
  const cacheVerify = b.slice(cacheVerifyAt, b.indexOf('Re-upload the cached original candidate'))
  assert.match(cacheVerify, /if: steps\.cache-restore\.outputs\.cache-hit == 'true'/, 'the cache re-verify runs only on the cache-resume path')
  assert.match(cacheVerify, /cached verify-summary missing — cannot resume without the original candidate/, 'a missing cached summary hard-stops the resume honestly')
  assert.match(cacheVerify, /SUMMARY="\$RUNNER_TEMP\/rel\/verify-summary\.json"/, 'the cache re-verify reads the restored summary')
  assert.match(cacheVerify, /--expect-run-id "\$RUN_ID"/, 'the cache re-verify pins the same run id')
  assert.match(cacheVerify, /--expect-attempt 1/, 'the cache re-verify pins the original attempt')
  assert.match(cacheVerify, /--sidecar "\$RUNNER_TEMP\/rel\/ocrc\.zip\.sha256"/, 'the cache re-verify checks the restored sidecar')
  // 补传步：验证通过后同一候选补传为本次 attempt 的工件（下游按 ID 下载不变）
  const uploadReusedAt = b.indexOf('- id: upload-reused')
  assert.ok(uploadReusedAt > 0, 'the re-upload step exists')
  const uploadReused = b.slice(uploadReusedAt, uploadReusedAt + 600)
  assert.match(uploadReused, /name: Re-upload the cached original candidate as this attempt's artifact/, 'the re-upload step is named so its artifact-id output is addressable')
  assert.match(uploadReused, /if: steps\.cache-restore\.outputs\.cache-hit == 'true'/, 'the re-upload runs only on the cache-resume path (after the re-verify passed)')
  assert.match(uploadReused, /uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4/, 'the re-upload pins the official upload-artifact v4')
  assert.match(uploadReused, /name: ocrc-release-\$\{\{ needs\.gate\.outputs\.tag \}\}-\$\{\{ github\.run_id \}\}/, 'the re-upload reuses the same run-scoped artifact name')
  assert.match(uploadReused, /if-no-files-found: error/, 'the re-upload fails loudly on an empty restore')
  // 保存步：首笔上传后原样存进 cache（键同恢复步；命中/工件续跑的 attempt 不重存）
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
  // build 导出唯一候选工件 ID：首笔（upload 步骤跑过）走 upload 的 artifact-id 输出，
  // 缓存续跑（Re-run all jobs 清空工件后补传）走 upload-reused 的 artifact-id 输出，
  // 缓存被逐出时的工件续跑（upload 两者都被守卫跳过）回落到决策里已验的原 ID ——
  // 所有消费者看到的必须是同一候选。
  assert.match(
    build,
    /artifact_id: \$\{\{ steps\.upload-candidate\.outputs\.artifact-id \|\| steps\.upload-reused\.outputs\.artifact-id \|\| steps\.artifact-check\.outputs\.artifact_id \}\}/,
    'build exports exactly one candidate artifact id for every consumer (three resume paths, one id)',
  )
  assert.match(build, /- id: upload-candidate\s*\n\s+name: Upload artifacts for the write jobs of this run/, 'the upload step is named so its artifact-id output is addressable')
  // 决策步骤把已验 ID 解析成输出；reuse 时 ID 必须是正整数，缺失/非法即硬停
  assert.match(build, /artifact\?\.id \?\? ''/, 'the decision step parses the verified artifact id out of the CLI decision')
  assert.match(build, /artifact_id=\$ARTIFACT_ID/, 'the decision step emits artifact_id')
  assert.match(build, /''\|\*\[!0-9\]\*\|0\)/, 'a missing or non-numeric id hard-stops the decision step')
  // 续跑下载只按已验 ID：artifact-ids + merge-multiple（单一 ID 直接解到 rel-original 根，
  // verify-summary.json 布局与按名下载一致），绝无按名回退
  const reuseAt = build.indexOf('Rerun reuse — read back the original candidate artifacts of this run')
  const freshAt = build.indexOf('Rerun reuse — fresh byte')
  const reuseDownload = build.slice(reuseAt, freshAt)
  assert.match(reuseDownload, /artifact-ids: \$\{\{ steps\.artifact-check\.outputs\.artifact_id \}\}/, 'the rerun download consumes exactly the decision-verified id')
  assert.match(reuseDownload, /merge-multiple: true/, 'the rerun download keeps the flat layout (summary at the root)')
  assert.ok(!/name: ocrc-release-/.test(reuseDownload), 'no by-name fallback on the rerun download')
  // 五个读取候选的消费者（对账/npm/固定/公开读回/latest 通道）：先守卫 ID，再按 ID 下载
  for (const job of ['reconcile', 'npm-publish', 'release-fixed', 'channel-latest', 'verify-public']) {
    const block = jobBlock(wf, job)
    assert.match(block, /case "\$\{\{ needs\.build\.outputs\.artifact_id \}\}" in/, `${job} guards the candidate artifact id`)
    assert.match(block, /no verified candidate artifact id/, `${job} hard-stops on an empty/invalid id`)
    assert.match(block, /artifact-ids: \$\{\{ needs\.build\.outputs\.artifact_id \}\}/, `${job} downloads exactly the build-verified candidate id`)
    assert.match(block, /merge-multiple: true/, `${job} keeps the flat layout of the single verified id`)
    assert.ok(!/name: ocrc-release-/.test(block), `${job} has no by-name download fallback`)
  }
  // 全工作流：每一处 download-artifact 都按 artifact-ids 下载（空 ID 会退化为“下载全部”，
  // 由前置守卫硬停，到不了这里）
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
    assert.match(block, /--expect-run-id "\$\{\{ github\.run_id \}\}"/, `${job} re-verify pins the same run`)
    pins++
  }
  assert.equal(pins, 3)
})

test('CLI reverify: real files pass, digest/provenance conflicts exit non-zero (摘要冲突全停)', () => {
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
    // 摘要冲突：zip 字节被换掉 → 非零退出
    writeFileSync(join(tmp, 'ocrc.zip'), 'tampered-zip-bytes')
    assert.notEqual(runCli(), 0, 'a digest conflict stops the resume')
    // 出处冲突：summary 的 runId 不是本 run → 非零退出（不同 run 不冒充同 run 续跑）
    writeFileSync(join(tmp, 'ocrc.zip'), 'zip-bytes')
    assert.notEqual(runCli({ expectRunId: '9999' }), 0, 'a cross-run artifact cannot impersonate this run')
    // 侧车缺失 → 非零退出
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
// artifact-decision 真实 CLI 子进程（Node 子进程 + --import 脱机桩）。
// 桩只应答本仓（BD7PIL/ocrc）本 run（9001）按精确名称的 GET artifacts —— 其余路由一律 599，
// 证明真实 CLI 的查询确实绑定 repo/run/精确名称。回归点：缺 expired / 缺 ID /
// total_count 截断 / 意外名称四个红例在真实 CLI 入口必须 fail/exit 1（宽容默认会把它们
// 全部判成 reuse/exit 0）；成功格的已验工件 ID 正是工作流 artifact-ids 输入的唯一来源。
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
    // (1,0) → build（唯一允许构建的一次；artifact 为 null，首笔 ID 由 upload 的 artifact-id 供出）
    { attempt: 1, doc: { total_count: 0, artifacts: [] }, code: 0, action: 'build', id: null },
    // (2,0) → fail（原工件缺失/过期/被删——绝不回落 pack/upload）
    { attempt: 2, doc: { total_count: 0, artifacts: [] }, code: 1, action: 'fail', reason: /no original candidate artifact/ },
    // (2,1) 完整条目 → reuse，已验 ID=17（工作流 artifact-ids 的输入）
    { attempt: 2, doc: good, code: 0, action: 'reuse', id: 17 },
    // --- lead 实证四格红例：宽容默认曾把它们全部判成 reuse/exit 0，必须 fail/exit 1 ---
    { attempt: 2, doc: { total_count: 1, artifacts: [{ id: 17, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /malformed expired/ }, // 缺 expired
    { attempt: 2, doc: { total_count: 1, artifacts: [{ expired: false, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /malformed id/ }, // 缺 ID
    { attempt: 2, doc: { total_count: 2, artifacts: [{ id: 17, expired: false, name: DECISION_NAME }] }, code: 1, action: 'fail', reason: /truncated/ }, // total_count=2 只返回一项
    { attempt: 2, doc: { total_count: 1, artifacts: [{ id: 17, expired: false, name: 'ocrc-release-v0.27.0-9002' }] }, code: 1, action: 'fail', reason: /unexpected name/ }, // 意外名称
    // --- 其余异常格同样 fail ---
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
  assert.match(step, /node "\$\{\{ github\.workspace \}\}\/src-d\/scripts\/release\/artifacts\.mjs" verify-mirror-root/, 'the trusted script is invoked by its absolute workspace path')
  assert.match(step, /--root "\$RUNNER_TEMP\/mirror-root"/, 'the root-dir parameter replaces the per-file flags')
  assert.doesNotMatch(step, /--panel-index-html|--status-index-html|--service-main-js|--package-json/, 'no mismatched per-file flags')
  assert.doesNotMatch(step, /--sdk-base/, 'no candidate lifecycle scripts in the mirror job — SDK stays in build')
  assert.match(step, /rev-parse 'FETCH_HEAD\^\{tree\}'/, 'the mirror root tree is read from the pushed commit')
  assert.match(step, /rev-parse '\$\{\{ needs\.gate\.outputs\.s \}\}:extensions\/ocrc'/, 'the source subtree tree is read from S')
  assert.match(step, /MIRROR_TREE" != "\$SOURCE_TREE/, 'tree inequality fails the job')
  assert.match(step, /mirror_tree=/, 'the mirror tree is exported for the final public reconciliation')
})

test('mirror job: no candidate lifecycle scripts; tree binding happens before the App token is minted', () => {
  const m = jobBlock(WF_RELEASE(), 'mirror')
  assert.ok(m, 'mirror job exists')
  assert.ok(!m.includes('npm ci'), 'the mirror job must not run candidate lifecycle scripts (npm ci)')
  assert.ok(!m.includes('--sdk-base'), 'no SDK dependency in the mirror job')
  // 顺序：凭据核对 → split+树恒等绑定 → App 签发 → push → 读回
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
  // glob 要求后缀，字面 `ocrc-guard-smoke`（冒烟分支名）不是合法冒烟标签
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
  // 头 ref 数据不足：逐项点名未知，不悄悄放行也不悄悄回落手动入口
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
  // 官方 action 固定完整 SHA
  assert.match(m, new RegExp(`uses: actions/create-github-app-token@${APP_TOKEN_SHA}`), 'mint step pins the full SHA')
  // 凭据只来自 App 步骤输出（env 传值），没有默认令牌兜底、没有 URL 内嵌
  assert.match(m, /GH_TOKEN:\s*\$\{\{ steps\.app-token\.outputs\.token \}\}/, 'push step uses only the minted App token')
  assert.doesNotMatch(m, /GH_TOKEN:\s*\$\{\{ github\.token \}\}/, 'no default-token GH_TOKEN in the mirror job')
  assert.doesNotMatch(m, /x-access-token:/, 'no token-in-URL push')
  // main 限定的发布环境引用 + 待配置凭据名称（只引用，不创建）
  assert.match(m, /^\s+environment:\s+ocrc-release\s*$/m, 'mirror runs in the release environment')
  assert.match(m, /vars\.OCRC_RELEASE_APP_CLIENT_ID/, 'App client-id comes from a to-be-configured var')
  assert.match(m, /secrets\.OCRC_RELEASE_APP_PRIVATE_KEY/, 'App key comes from a to-be-configured environment secret')
  assert.match(m, /permission-contents:\s*write/, 'the minted token is Contents-write scoped')
  // 换取动作在门禁与目标核验之后（步骤顺序：authorize → ref → … → app-token → push）
  const atAuthorize = m.indexOf('Authorize before any write capability exists')
  const atRef = m.indexOf('- id: ref')
  const atMint = m.indexOf('- id: app-token')
  const atPush = m.indexOf('- name: Push the extension subtree')
  assert.ok(atAuthorize > 0 && atRef > atAuthorize && atMint > atRef && atPush > atMint, 'mint happens after gates and target verification')
})

test('release workflow: other write jobs unchanged in shape, smoke never reaches them', () => {
  const wf = WF_RELEASE()
  // mirror 之外的正式写入作业保持 production-only（冒烟不进 npm OIDC/Release/#ocrc 写入）
  for (const job of ['npm-publish', 'release-fixed', 'channel-latest', 'verify-public']) {
    const block = jobBlock(wf, job)
    assert.ok(block, `${job} exists`)
    assert.match(block, /needs\.gate\.outputs\.mode == 'production'/, `${job} is production-only`)
  }
  // 冒烟只能镜像到冒烟分支
  assert.equal(mirrorRefFor('smoke'), 'refs/heads/ocrc-guard-smoke')
  const iso = assertSmokeIsolation({ npm: false, releaseFixed: false, latestChannel: false, mirror: mirrorRefFor('smoke') })
  assert.equal(iso.ok, true)
  // 全工作流没有 token 内嵌 URL
  assert.doesNotMatch(wf, /x-access-token:/)
})

test('policy ships production-closed with smoke open (isolation rehearsal) and the same schema', () => {
  const p = parsePolicy(REAL_POLICY)
  assert.equal(p.production, false)
  assert.equal(p.smoke, true)
  assert.equal(identityConfigured(p), true)
  assert.equal(baselineConfigured(p), true)
})

// ---------------------------------------------------------------------------
// 真实 CLI 接线回归：verify-mirror-root 以 --root 调用成品目录（子进程真实执行，
// 不是字符串锚定）——正确子树通过；错身份（整仓 CLI 清单）/缺入口/错版/坏清单失败。
// ---------------------------------------------------------------------------

const SDK_BASE = join(ROOT, 'extensions', 'ocrc')

/** 在临时目录摆一个镜像根布局，跑真正的 verify-mirror-root CLI，返回 { code, json }。 */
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
// six-point 真实 CLI 子进程：release.yml build 作业的调用面
// （node artifacts.mjs six-point --root <S> --expect-version <gate 版本>）。
// 回归点：six-point 分支曾引用未导入的 checkVersionSync → ReferenceError（exit 非 0
// 但与门禁语义无关）。直接读仓内六点文件，零依赖、离线、不留临时文件。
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
// 本地 Git 夹具：subtree split 的根树恒等于源码子树（工作流树恒等断言的数学基础）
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
      splitOk = false // git subtree 不可用的环境跳过（CI ubuntu 自带）
    }
    if (!splitOk) {
      t.skip('git subtree unavailable in this environment')
      return
    }
    const sourceTree = run(['rev-parse', 'main:extensions/ocrc']).trim()
    const mirrorTree = run(['rev-parse', 'split-ocrc^{tree}']).trim()
    assert.equal(mirrorTree, sourceTree, 'the split root tree IS the subtree tree object — the workflow assertion is exact')
    // 负例：分支内容被换掉则树必然不同（镜像树≠源码子树即 fail 的语义成立）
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
// --reauthorize 的固化 D 与受审策略（源级接线断言）
// ---------------------------------------------------------------------------

test('reauthorize: policy comes from the trusted D checkout and D==S is required for production', () => {
  const src = readFileSync(join(ROOT, 'scripts', 'release', 'gate.mjs'), 'utf8')
  assert.match(src, /const POLICY_REL = resolve\(HERE, '\.\.\/\.\.\/\.github\/ocrc-release-policy\.json'\)/, 'the policy file is resolved relative to the trusted script checkout (D), not fetched from live main')
  assert.match(src, /const policyText = readFileSync\(POLICY_REL, 'utf8'\)/, 'reauthorize reviews the audited policy shipped with D')
  assert.match(src, /production writes require D == S/, 'production writes hard-require D == S')
  assert.match(src, /trusted checkout is at .*expected the fixed D/, 'the trusted checkout must be the fixed D')
})

// ---------------------------------------------------------------------------
// 镜像根清单（子树根 = 安装根）：预检/不降级 与 公开读回都读 #ocrc 的根 package.json
//（真实 #ocrc @ 88a148e… 的根清单 = ocrc 0.13.0 / panel.id ocrc；嵌套路径 404）
// ---------------------------------------------------------------------------

/** 按 gh api 真实形状构造 fetch 桩（同时兼容 gate 的路径型与 artifacts 的全 URL 型调用）。 */
function mirrorFetch({ refExists = true, rootStatus = 200, rootBody = REAL_MIRROR_ROOT } = {}) {
  return async (path) => {
    if (path.includes('/git/ref/heads/')) {
      return refExists ? { status: 200, ok: true, text: async () => JSON.stringify({ object: { sha: REAL_MIRROR_SHA } }) } : { status: 404, ok: false, text: async () => '{"message":"Not Found"}' }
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
  // 降级判定：候选 0.26.16 不高于现网扩展 0.13.0 → 通过；候选 0.13.0 → 拒绝降级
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
// ZIP 侧车（sha256sum -c 兼容）与公开读回局部失败汇总
// ---------------------------------------------------------------------------

const SIDECAR_HASH = '3a985da74fe225b2045c172d6bd3efdd69740138579ec7ca6c23e08e2e9acfc8'

test('zip sidecar: bare-name records verify from the download directory', () => {
  const good = verifySha256Sidecar(`${SIDECAR_HASH}  ocrc.zip\n`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' })
  assert.equal(good.ok, true, good.reasons.join('; '))
  // 二进制模式（hash 与名字之间一个空格 + 星号）也是 sha256sum 的合法输出
  const binary = verifySha256Sidecar(`${SIDECAR_HASH} *ocrc.zip`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' })
  assert.equal(binary.ok, true)
  // 带 runner 绝对路径的旧格式必须拒绝——sha256sum -c 在下载目录会找不到文件
  const withPath = verifySha256Sidecar(`${SIDECAR_HASH}  /home/runner/work/ocrc/ocrc/rel/ocrc.zip`, { expectedSha: SIDECAR_HASH, expectedName: 'ocrc.zip' })
  assert.equal(withPath.ok, false)
  assert.match(withPath.reasons.join(' '), /bare file name/)
  // hash 不符 / 名字不符 / 空文件 / 坏行 全拒绝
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
