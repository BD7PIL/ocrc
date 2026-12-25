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
import { readFileSync } from 'node:fs'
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
  SMOKE_MIRROR_REF,
  SMOKE_TAG,
} from '../../scripts/release/candidate.mjs'
import {
  assertSmokeIsolation,
  identityConfigured,
  baselineConfigured,
  judgeCiSource,
  judgeEntryRun,
  judgeFacts,
  judgePolicy,
  parsePolicy,
  POLICY_SCHEMA_ID,
} from '../../scripts/release/gate.mjs'
import {
  extractChangelogSection,
  oldVersionUpdateDiscovery,
  planWriteSteps,
  readMirrorRootManifest,
  TARBALL_REQUIRED_ENTRIES,
  verifyExtensionManifestWithSdk,
  verifyTarballList,
  verifyZipTopLevel,
  zipPayloadDirs,
} from '../../scripts/release/artifacts.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const S = 'a'.repeat(40)
const D = 'b'.repeat(40)
const OTHER = 'c'.repeat(40)
const ENTRY_PATH = '.github/workflows/ocrc-release-request.yml'
const CI_PATH = '.github/workflows/ci.yml'
const APP_ID = 15368

// 真实策略文件：当前状态必须是 production=false、smoke=false（生产与冒烟都关闭）。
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

/** 入口 run 事实（生产 happy path）。 */
function entryRun(over = {}) {
  return {
    id: 42,
    workflow_id: 1001,
    path: ENTRY_PATH,
    event: 'workflow_dispatch',
    conclusion: 'success',
    head_branch: 'v0.27.0',
    head_sha: S,
    head_repository: { full_name: 'BD7PIL/ocrc' },
    triggering_actor: { id: 777 },
    ...over,
  }
}

/** CI check-run 事实（默认：默认分支 suite at S、App 15368、success）。 */
function check(name, over = {}) {
  return {
    name,
    conclusion: 'success',
    appId: APP_ID,
    suiteId: 77,
    suiteHeadBranch: 'main',
    suiteHeadSha: S,
    ...over,
  }
}

/** production happy-path 事实（judgeFacts 输入）。 */
function prodFacts(over = {}) {
  return {
    candidate: 'v0.27.0',
    defaults: { defaultBranch: 'main', fullName: 'BD7PIL/ocrc' },
    liveD: D,
    entryWorkflow: { known: true, id: 1001, path: ENTRY_PATH, state: 'active' },
    entry: { known: true, run: entryRun(), reasons: [] },
    tag: { known: true, tagKnown: true, tagRefSha: sha40('1'), tagObjectType: 'commit', peeledS: S },
    sameNameBranch: { known: true, branchKnown: false, branchHeadSha: null },
    commitS: { known: true, sha: S, treeSha: sha40('2') },
    compareMain: { known: true, status: 'behind', aheadBy: 0, behindBy: 3 },
    compareBaseline: { known: true, status: 'ahead', aheadBy: 2, behindBy: 0 },
    ciRuns: {
      known: true,
      truncated: false,
      runs: [{ id: 9, event: 'push', headBranch: 'main', headSha: S, path: CI_PATH, conclusion: 'success' }],
    },
    checkRuns: { known: true, truncated: false, runs: [check('test (20)'), check('test (24)')] },
    registry: { known: true, latest: '0.26.16', versions: ['0.26.16'] },
    extMirror: { known: true, version: '0.13.0' },
    versionSync: { ok: true, version: '0.27.0', drift: [], reasons: [] },
    ...over,
  }

}

/** smoke happy-path 事实（冒烟车道不需要 main 可达性 / CI 事实）。 */
function smokeFacts(over = {}) {
  const base = prodFacts(over)
  return {
    ...base,
    candidate: SMOKE_TAG,
    entry: { known: true, run: entryRun({ head_branch: SMOKE_TAG, head_sha: S }), reasons: [] },
    tag: { known: true, tagKnown: true, tagRefSha: sha40('3'), tagObjectType: 'commit', peeledS: S },
    sameNameBranch: { known: true, branchKnown: true, branchHeadSha: sha40('4') }, // 镜像分支按设计共存
    ciRuns: { known: true, truncated: false, runs: [] },
    checkRuns: { known: true, truncated: false, runs: [] },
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

test('candidate mode mapping: vX.Y.Z → production, literal smoke tag → smoke, else null', () => {
  assert.equal(modeForCandidate('v0.27.0'), 'production')
  assert.equal(modeForCandidate('v1.2.3'), 'production')
  assert.equal(modeForCandidate(SMOKE_TAG), 'smoke')
  assert.equal(modeForCandidate('ocrc-guard-smoke '), null)
  assert.equal(modeForCandidate('main'), null)
  assert.equal(modeForCandidate('v0.27.0-beta'), null)
  assert.equal(modeForCandidate(''), null)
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

test('no-downgrade: candidate must be newer than npm latest and the mirror version', () => {
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, true)
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.26.16', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, false, 'equal to npm latest is a downgrade')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.13.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, false, 'equal to mirror is a downgrade')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: false, npmLatest: null, extMirrorKnown: true, extMirrorVersion: '0.13.0' }).ok, false, 'unknown registry refuses')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: false, extMirrorVersion: null }).ok, false, 'unknown mirror refuses')
  assert.equal(judgeNoDowngrade({ candidateVersion: '0.27.0', npmKnown: true, npmLatest: '0.26.16', extMirrorKnown: true, extMirrorVersion: null }).ok, true, 'missing mirror branch is no constraint')
})

// ---------------------------------------------------------------------------
// 同名 ref / tag 钉 S / D 钉
// ---------------------------------------------------------------------------

test('ref state: exact tag required, same-name branch is ambiguity in production', () => {
  const base = {
    candidate: 'v0.27.0',
    mode: 'production',
    tagKnown: true,
    tagRefSha: sha40('1'),
    tagObjectType: 'commit',
    peeledS: S,
    sameNameBranchKnown: false,
    branchHeadSha: null,
  }
  assert.equal(judgeRefState(base).ok, true)
  assert.equal(
    judgeRefState({ ...base, tagKnown: false }).ok,
    false,
    'missing tag refuses',
  )
  const branch = judgeRefState({ ...base, sameNameBranchKnown: true, branchHeadSha: OTHER })
  assert.equal(branch.ok, false)
  assert.ok(deniedWith(branch, 'ambiguous with the tag'), 'production same-name branch must be called out')
  assert.equal(judgeRefState({ ...base, peeledS: null }).ok, false, 'no peel — no S')
})

test('ref state: smoke tag may coexist with its own mirror branch, nothing else', () => {
  const base = {
    candidate: SMOKE_TAG,
    mode: 'smoke',
    tagKnown: true,
    tagRefSha: sha40('3'),
    tagObjectType: 'commit',
    peeledS: S,
    sameNameBranchKnown: true,
    branchHeadSha: OTHER,
  }
  assert.equal(judgeRefState(base).ok, true, 'smoke mirror branch is designed to exist alongside the tag')
  assert.equal(judgeRefState({ ...base, tagKnown: false }).ok, false)
})

test('tag pin: S must equal the upstream run head_sha', () => {
  assert.equal(judgeTagPin({ s: S, runHeadSha: S }).ok, true)
  const wrong = judgeTagPin({ s: S, runHeadSha: OTHER })
  assert.equal(wrong.ok, false)
  assert.ok(deniedWith(wrong, 'tag peels to'))
  assert.equal(judgeTagPin({ s: null, runHeadSha: S }).ok, false)
  assert.equal(judgeTagPin({ s: S, runHeadSha: null }).ok, false)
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

test('policy: the shipped file is strictly valid and both lanes closed', () => {
  const p = parsePolicy(REAL_POLICY)
  assert.equal(p.production, false, 'production must ship closed')
  assert.equal(p.smoke, false, 'smoke must ship closed')
  assert.equal(p.schema, POLICY_SCHEMA_ID)
  assert.equal(identityConfigured(p), false, 'actor allowlist ships empty — identity not configured')
  assert.equal(baselineConfigured(p), false, 'takeover_commit ships empty — baseline not configured')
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

test('policy judge: closed lanes deny even with perfect facts; identity/baseline gaps keep it closed', () => {
  const closed = judgePolicy(REAL_POLICY, 'production')
  assert.equal(closed.allowed, false)
  assert.ok(closed.reasons.some((r) => r.includes('production lane is closed')))
  assert.ok(closed.reasons.some((r) => r.includes('identity not configured')))
  assert.ok(closed.reasons.some((r) => r.includes('baseline not configured')))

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

test('entry run: dispatch event, success conclusion, same repo, known actor', () => {
  const expected = { workflowId: 1001, path: ENTRY_PATH, repoFullName: 'BD7PIL/ocrc' }
  assert.equal(judgeEntryRun(entryRun(), expected).ok, true)
  const cases = [
    [{ event: 'push' }, 'event'],
    [{ event: 'workflow_run' }, 'event'],
    [{ conclusion: 'failure' }, 'conclusion'],
    [{ conclusion: null }, 'conclusion'],
    [{ workflow_id: 999 }, 'workflow_id'],
    [{ path: '.github/workflows/other.yml' }, 'path'],
    [{ head_repository: { full_name: 'someone/else' } }, 'head repository'],
    [{ triggering_actor: undefined }, 'actor'],
  ]
  for (const [over, fragment] of cases) {
    const r = judgeEntryRun(entryRun(over), expected)
    assert.equal(r.ok, false, `${JSON.stringify(over)} must be denied`)
    assert.ok(deniedWith(r, fragment), `reason should mention ${fragment}: ${r.reasons.join('; ')}`)
  }
})

// ---------------------------------------------------------------------------
// CI 来源：实际 main-push run + App 15368 的 test (20)/(24)，不借同名 PR 检查
// ---------------------------------------------------------------------------

test('ci source: happy path — one push run, both checks from one default-branch suite at S', () => {
  const r = judgeCiSource({
    checkRuns: [check('test (20)'), check('test (24)')],
    ciRuns: [{ id: 9, event: 'push', headBranch: 'main', headSha: S, path: CI_PATH, conclusion: 'success' }],
    ciPath: CI_PATH,
    defaultBranch: 'main',
    appId: APP_ID,
    checkNames: ['test (20)', 'test (24)'],
    s: S,
  })
  assert.equal(r.ok, true, r.reasons.join('; '))
})

test('ci source: same-named PR checks do not count', () => {
  const r = judgeCiSource({
    checkRuns: [check('test (20)', { suiteHeadBranch: 'feat/x' }), check('test (24)', { suiteHeadBranch: 'feat/x' })],
    ciRuns: [{ id: 9, event: 'push', headBranch: 'main', headSha: S, path: CI_PATH, conclusion: 'success' }],
    ciPath: CI_PATH,
    defaultBranch: 'main',
    appId: APP_ID,
    checkNames: ['test (20)', 'test (24)'],
    s: S,
  })
  assert.equal(r.ok, false)
  assert.ok(deniedWith(r, 'not on the default-branch suite'))
})

test('ci source: wrong app id / wrong conclusion / missing check all refuse', () => {
  const run = { id: 9, event: 'push', headBranch: 'main', headSha: S, path: CI_PATH, conclusion: 'success' }
  const args = (checkRuns, ciRuns) => ({
    checkRuns,
    ciRuns,
    ciPath: CI_PATH,
    defaultBranch: 'main',
    appId: APP_ID,
    checkNames: ['test (20)', 'test (24)'],
    s: S,
  })
  assert.equal(judgeCiSource(args([check('test (20)', { appId: 999 }), check('test (24)')], [run])).ok, false, 'foreign app id')
  assert.equal(judgeCiSource(args([check('test (20)'), check('test (24)', { conclusion: 'failure' })], [run])).ok, false, 'failing check')
  assert.equal(judgeCiSource(args([check('test (20)')], [run])).ok, false, 'missing test (24)')
  assert.equal(judgeCiSource(args([check('test (20)'), check('test (24)')], [])).ok, false, 'no push run at all')
  assert.equal(
    judgeCiSource(args([check('test (20)'), check('test (24)')], [{ id: 9, event: 'pull_request', headBranch: 'feat/x', headSha: S, path: CI_PATH, conclusion: 'success' }])).ok,
    false,
    'a PR run is not a main-push run',
  )
})

test('ci source: checks from different suites refuse (must be the same run)', () => {
  const r = judgeCiSource({
    checkRuns: [check('test (20)', { suiteId: 77 }), check('test (24)', { suiteId: 88 })],
    ciRuns: [{ id: 9, event: 'push', headBranch: 'main', headSha: S, path: CI_PATH, conclusion: 'success' }],
    ciPath: CI_PATH,
    defaultBranch: 'main',
    appId: APP_ID,
    checkNames: ['test (20)', 'test (24)'],
    s: S,
  })
  assert.equal(r.ok, false)
  assert.ok(deniedWith(r, 'different suites'))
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
  const facts = prodFacts({ tag: { known: true, tagKnown: true, tagRefSha: sha40('9'), tagObjectType: 'commit', peeledS: OTHER } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'tag peels to'))
})

test('gate: wrong D (live default branch moved off the fixed D) refuses', () => {
  const facts = prodFacts({ liveD: OTHER })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'D: fixed D'))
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
  const facts = prodFacts({ ciRuns: { known: true, truncated: true, runs: [] } })
  const { verdict } = judgeFacts({ facts, policyText: OPEN_PROD_POLICY, expectD: D })
  assert.equal(verdict.allowed, false)
  assert.ok(deniedWith(verdict, 'truncated'))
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
  const prodNoCi = prodFacts({ ciRuns: { known: false, truncated: false, runs: [] }, checkRuns: { known: false, truncated: false, runs: [] } })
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
  assert.ok(deniedWith(missingFile, 'missing from the subtree'))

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
      latestZip: { present: false, digest: null },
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
      latestZip: { present: true, digest: 'sha-zip' },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, true)
  const actions = Object.fromEntries(plan.steps.map((s) => [s.target, s.action]))
  assert.equal(actions.npm, 'publish', 'missing npm fills')
  assert.equal(actions.fixedZip, 'skip', 'same-bytes fixed zip skips')
})

test('write plan: same version different artifact refuses (fixed zip)', () => {
  const plan = planWriteSteps(
    {
      npm: { present: false, digest: null },
      fixedZip: { present: true, digest: 'different-bytes' },
      latestZip: { present: false, digest: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, false, 'conflict stops the whole plan (冲突即停)')
  assert.ok(plan.aborts.some((a) => a.includes('same version, different artifact')))
})

test('write plan: same version different artifact refuses (npm)', () => {
  const plan = planWriteSteps(
    {
      npm: { present: true, digest: 'registry-other-bytes' },
      fixedZip: { present: false, digest: null },
      latestZip: { present: false, digest: null },
    },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(plan.ok, false)
  assert.ok(plan.aborts.some((a) => a.includes('npm')))
})

test('write plan: unknown states refuse (fail closed, never skip on unknown)', () => {
  const unknownNpm = planWriteSteps(
    { npm: { present: true, digest: null }, fixedZip: { present: false, digest: null }, latestZip: { present: false, digest: null } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(unknownNpm.ok, false)
  assert.ok(unknownNpm.aborts.some((a) => a.includes('bytes could not be verified')))

  const unknownState = planWriteSteps(
    { npm: { present: null, digest: null }, fixedZip: { present: false, digest: null }, latestZip: { present: false, digest: null } },
    { npmDigest: 'sha-npm', zipDigest: 'sha-zip' },
  )
  assert.equal(unknownState.ok, false)
  assert.ok(unknownState.aborts.some((a) => a.includes('registry state unknown')))
})
