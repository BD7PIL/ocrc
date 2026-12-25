#!/usr/bin/env node
/**
 * 发布候选判断（纯逻辑，无网络、无副作用）——ocrc-release 门的"候选"一半。
 *
 * 通用发布线共用：版本从 argv/env/事实对象传入，脚本不写死任何版本号。
 * 身份与钉死值（App ID、检查名、包名、扩展 id）由 `.github/ocrc-release-policy.json`
 * 提供（gate.mjs 解析），本模块只定义判断规则本身。
 *
 * 被 scripts/release/gate.mjs、发布工作流与 tests/release/ocrc-release.test.mjs 导入。
 * 全部导出为可单测的纯函数；除 CLI 入口外不读文件、不发请求。
 */
import { pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// 候选标签：稳定语法 vX.Y.Z 与受约束的独立冒烟标签
// ---------------------------------------------------------------------------

/** 稳定版标签语法：严格 vX.Y.Z，不允许 prerelease / metadata / 前导零。 */
export const STABLE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * 冒烟车道标签语法：独立命名空间 `ocrc-guard-smoke-<后缀>`，受约束（小写字母数字与连字符，
 * 必须带后缀）。因此冒烟标签**永远不等于**冒烟分支名 `ocrc-guard-smoke`——同名歧义在两种
 * 模式下都不允许。
 */
export const SMOKE_TAG_RE = /^ocrc-guard-smoke-[a-z0-9][a-z0-9-]*$/

/** 冒烟镜像分支的名字（与冒烟标签不同名，这是契约）。 */
export const SMOKE_BRANCH_NAME = 'ocrc-guard-smoke'

/** 模式 → 镜像分支的字面映射。不收自由目标。 */
export const PRODUCTION_MIRROR_REF = 'refs/heads/ocrc'
export const SMOKE_MIRROR_REF = 'refs/heads/ocrc-guard-smoke'

export const MIRROR_REF_ALLOWLIST = [PRODUCTION_MIRROR_REF, SMOKE_MIRROR_REF]

/**
 * 候选标签名 → 发布模式。
 * production = 稳定 vX.Y.Z；smoke = ocrc-guard-smoke-<后缀>；其余一律 null（拒绝不明候选，
 * 包括与分支同名的裸 `ocrc-guard-smoke`）。
 * @param {string} tagName
 * @returns {'production'|'smoke'|null}
 */
export function modeForCandidate(tagName) {
  if (typeof tagName !== 'string' || tagName.length === 0) return null
  if (SMOKE_TAG_RE.test(tagName)) return 'smoke'
  return STABLE_TAG_RE.test(tagName) ? 'production' : null
}

/**
 * 候选标签 → 去掉 v 前缀的稳定版本号（manifest 用）；非稳定语法返回 null。
 * @param {string} tagName
 */
export function parseStableVersion(tagName) {
  const m = STABLE_TAG_RE.exec(tagName ?? '')
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}

/**
 * 模式 → 镜像分支的字面 ref。未知模式直接抛错（fail closed）。
 * @param {'production'|'smoke'} mode
 */
export function mirrorRefFor(mode) {
  if (mode === 'production') return PRODUCTION_MIRROR_REF
  if (mode === 'smoke') return SMOKE_MIRROR_REF
  throw new Error(`mirrorRefFor: unknown release mode ${JSON.stringify(mode)}`)
}

// ---------------------------------------------------------------------------
// 版本比较（自带的最小实现，稳定段数字比较；有 prerelease 的小于无 prerelease 的）
// ---------------------------------------------------------------------------

function versionKey(v) {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/.exec(v ?? '')
  if (!m) throw new Error(`compareVersions: not a semver-looking version: ${JSON.stringify(v)}`)
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}

/**
 * semver 式比较：a<b → -1，a>b → 1，相等 → 0。只支持 X.Y.Z[-pre]。
 * @param {string} a @param {string} b
 */
export function compareVersions(a, b) {
  const ka = versionKey(a)
  const kb = versionKey(b)
  for (let i = 0; i < 3; i++) {
    if (ka.parts[i] !== kb.parts[i]) return ka.parts[i] < kb.parts[i] ? -1 : 1
  }
  if (ka.pre === kb.pre) return 0
  if (ka.pre === null) return 1 // release > prerelease
  if (kb.pre === null) return -1
  return ka.pre < kb.pre ? -1 : 1
}

// ---------------------------------------------------------------------------
// 判定器：每个返回 { ok, reasons }（reasons 非空 = 拒绝，理由逐条可读）
// ---------------------------------------------------------------------------

function verdict(reasons) {
  return { ok: reasons.length === 0, reasons }
}

/** ref 状态：'found'（命中）/ 'absent'（确凿 404）/ 'unknown'（权限、网络、限流等 API 错误）。 */
export const REF_FOUND = 'found'
export const REF_ABSENT = 'absent'
export const REF_UNKNOWN = 'unknown'

/**
 * 同名 ref 歧义 + 精确 tag + 解引用，全部基于服务端取回的事实。
 *
 * @param {{
 *   candidate: string,
 *   mode: 'production'|'smoke',
 *   tagState: 'found'|'absent'|'unknown',   // GET git/ref/tags/<c> 的结果
 *   tagRefSha: string|null,                 // 命中时的 object sha
 *   tagObjectType: 'commit'|'tag'|null,
 *   peeledS: string|null,                   // tag 解出的 commit（轻量 tag = tagRefSha）
 *   branchState: 'found'|'absent'|'unknown',// GET git/ref/heads/<c> 的结果
 *   branchHeadSha: string|null,
 *   notes?: string[],                       // API 错误原文（进拒绝理由，不冒充 404）
 * }} f
 * 两种模式都拒绝同名 branch 歧义（冒烟标签 `ocrc-guard-smoke-<后缀>` 与冒烟分支
 * `ocrc-guard-smoke` 按契约不同名，因此不再有任何设计内共存）。API 权限/网络/限流错误记为
 * unknown，不得当 404 处理。
 */
export function judgeRefState(f) {
  const reasons = []
  if (!f.candidate) reasons.push('ref: candidate tag name missing')
  if (f.tagState === REF_UNKNOWN) {
    reasons.push('ref: tag existence is unknown (API error — permission, network, or rate limit); refusing instead of treating it as absent')
    for (const n of f.notes ?? []) reasons.push(`ref: ${n}`)
  } else if (f.tagState === REF_ABSENT) {
    reasons.push(`ref: exact tag ${JSON.stringify(f.candidate)} does not exist`)
  } else if (f.tagState !== REF_FOUND) {
    reasons.push('ref: tag state not established')
  }
  if (f.tagState === REF_FOUND && !f.peeledS) reasons.push('ref: tag did not dereference to a commit (unknown S)')
  if (f.tagObjectType === 'tag' && !f.peeledS) reasons.push('ref: annotated tag object unreadable')
  if (f.branchState === REF_UNKNOWN) {
    reasons.push('ref: same-name branch check failed with an API error (permission, network, or rate limit); refusing instead of assuming absence')
    for (const n of f.notes ?? []) reasons.push(`ref: ${n}`)
  } else if (f.branchState === REF_FOUND) {
    reasons.push(`ref: a branch named ${JSON.stringify(f.candidate)} exists — ambiguous with the tag`)
  }
  return verdict(reasons)
}

/**
 * 候选标签与入口 run 的身份绑定。
 *
 * 常规：tag 解出的 S 必须等于入口 run 的 head_sha。唯一例外：push 一枚 annotated tag 时
 * Actions 报的 head_sha 是 tag 对象自身（GitHub 已知行为）——服务端解出的 S 恰来自这个
 * 不可变对象，绑定仍然成立（runHeadSha == tag 对象 sha 即认可）；其余任何偏差一律拒绝。
 * @param {{s: string|null, runHeadSha: string|null, tagRefSha?: string|null, tagObjectType?: string|null}} f
 */
export function judgeTagPin(f) {
  const reasons = []
  if (!f.s) reasons.push('pin: S unknown')
  if (!f.runHeadSha) reasons.push('pin: upstream run head_sha unknown')
  if (f.s && f.runHeadSha && f.s !== f.runHeadSha) {
    const viaTagObject = f.tagRefSha != null && f.runHeadSha === f.tagRefSha
    if (!viaTagObject) {
      reasons.push(`pin: tag peels to ${f.s} but the upstream run ran at ${f.runHeadSha}`)
    }
  }
  return verdict(reasons)
}

/**
 * 固化的下游 D 与后续使用点的一致性（错误 D / 漂移检出即拒绝）。
 * @param {{expectedD: string|null, actualD: string|null, checkoutD?: string|null}} f
 */
export function judgeDPinned(f) {
  const reasons = []
  if (!f.expectedD) reasons.push('D: the default-branch SHA was not captured')
  if (!f.actualD) reasons.push('D: live default-branch SHA unknown')
  if (f.expectedD && f.actualD && f.expectedD !== f.actualD) {
    reasons.push(`D: fixed D ${f.expectedD} != live default branch ${f.actualD}`)
  }
  if (f.checkoutD != null && f.expectedD && f.checkoutD !== f.expectedD) {
    reasons.push(`D: trusted checkout is at ${f.checkoutD}, expected the fixed D ${f.expectedD}`)
  }
  return verdict(reasons)
}

// ---------------------------------------------------------------------------
// 六点版本同步：两清单 + 两锁，各自的顶层与 packages[""].version
// ---------------------------------------------------------------------------

export const SIX_POINTS = [
  'root package.json version',
  'root package-lock.json version',
  'root package-lock.json packages[""].version',
  'extension package.json version',
  'extension package-lock.json version',
  'extension package-lock.json packages[""].version',
]

/**
 * @param {{
 *   rootPkg: string|null, rootLock: string|null, rootLockPkg: string|null,
 *   extPkg: string|null, extLock: string|null, extLockPkg: string|null,
 * }} versions 六点各自读到的版本字符串（读不到传 null —— 不明即漂移）
 * @returns {{ ok: boolean, version: string|null, drift: string[], reasons: string[] }}
 */
export function checkVersionSync(versions) {
  const KEYS = ['rootPkg', 'rootLock', 'rootLockPkg', 'extPkg', 'extLock', 'extLockPkg']
  const seen = SIX_POINTS.map((label, i) => ({ label, v: versions[KEYS[i]] ?? null }))
  const known = seen.filter((p) => typeof p.v === 'string' && p.v.length > 0)
  const drift = []
  let version = null
  if (known.length === 0) {
    drift.push('all six points unknown')
  } else {
    // 参照值取多数派：单个漂移点（最常见的真实漂移）会被点名，而不是被当参照。
    const counts = new Map()
    for (const p of known) counts.set(p.v, (counts.get(p.v) ?? 0) + 1)
    let best = 0
    for (const [v, c] of counts) {
      if (c > best) {
        best = c
        version = v
      }
    }
    for (const p of known) {
      if (p.v !== version) drift.push(`${p.label}: ${p.v} != ${version}`)
    }
    for (const p of seen.filter((p) => typeof p.v !== 'string' || p.v.length === 0)) {
      drift.push(`${p.label}: unreadable`)
    }
  }
  return { ok: drift.length === 0, version, drift, reasons: drift.map((d) => `six-point sync: ${d}`) }
}

/**
 * 不降级（gate 级语义）：候选**严格低于**已发布版本 = 降级，拒绝；**等版**不算降级——
 * 等版只允许进入同一可信 run/tag/S 的对账（由写入作业的 plan 用实测字节决定 skip 或
 * abort），绝不在此处凭版本号悄悄放行内容冲突；状态未知 = 拒绝。
 * @param {{
 *   candidateVersion: string|null,
 *   npmLatest: string|null, npmKnown: boolean,     // npmKnown=false = registry 取数失败
 *   extMirrorVersion: string|null, extMirrorKnown: boolean,
 *   extMirrorReason?: string|null,                 // 镜像侧精确原因（坏清单/404/API 错误）
 * }} f
 */
export function judgeNoDowngrade(f) {
  const reasons = []
  const c = f.candidateVersion
  if (!c) reasons.push('downgrade: candidate version unknown')
  if (!f.npmKnown) reasons.push('downgrade: npm registry state unknown (cannot prove non-downgrade)')
  else if (f.npmLatest && c && compareVersions(c, f.npmLatest) < 0) {
    reasons.push(`downgrade: candidate ${c} is older than npm latest ${f.npmLatest}`)
  }
  if (!f.extMirrorKnown) {
    reasons.push(`downgrade: mirror state unknown or unusable — cannot prove non-downgrade${f.extMirrorReason ? ` (${f.extMirrorReason})` : ''}`)
  } else if (f.extMirrorVersion && c && compareVersions(c, f.extMirrorVersion) < 0) {
    reasons.push(`downgrade: candidate ${c} is older than the published extension ${f.extMirrorVersion}`)
  }
  return verdict(reasons)
}

// ---------------------------------------------------------------------------
// CLI：npm >= 下限断言 与 镜像 ref 字面映射（发布工作流调用；映射与上面同一份代码）
// ---------------------------------------------------------------------------

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv[2] === '--print-mirror-ref') {
    try {
      process.stdout.write(`${mirrorRefFor(process.argv[3])}\n`)
    } catch (e) {
      console.error(e?.message ?? e)
      process.exit(1)
    }
  } else {
    const want = process.argv[2]
    const have = process.argv[3]
    if (!want || !have) {
      console.error('usage: node candidate.mjs <min-version> <actual-version> | --print-mirror-ref <mode>')
      process.exit(2)
    }
    if (compareVersions(have, want) < 0) {
      console.error(`npm ${have} is older than the required ${want}`)
      process.exit(1)
    }
    console.log(`npm ${have} >= ${want}`)
  }
}
