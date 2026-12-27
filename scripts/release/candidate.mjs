#!/usr/bin/env node
/**
 * Release candidate judgments (pure logic: no network, no side effects) — the
 * "candidate" half of the release gate.
 *
 * Shared by the generic release line: versions arrive via argv/env/fact objects
 * and the script hardcodes none. Identity and pinned values (App id, check
 * names, package name, extension id) come from `.github/ocrc-release-policy.json`
 * (parsed by gate.mjs); this module only defines the judgment rules themselves.
 *
 * Imported by scripts/release/gate.mjs, the release workflow, and
 * tests/release/ocrc-release.test.mjs. Every export is a pure function that can
 * be unit-tested on its own; apart from the CLI entry it reads no files and
 * issues no requests.
 */
import { pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// Candidate tags: strict vX.Y.Z syntax and a constrained standalone smoke tag
// ---------------------------------------------------------------------------

/** Stable release tag syntax: strict vX.Y.Z — no prerelease, no metadata, no leading zeros. */
export const STABLE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * Smoke-lane tag syntax: its own namespace `ocrc-guard-smoke-<suffix>`,
 * constrained (lowercase alphanumerics and hyphens, suffix required). A smoke
 * tag therefore never equals the smoke branch name `ocrc-guard-smoke` — the
 * same-name ambiguity is disallowed in both modes.
 */
export const SMOKE_TAG_RE = /^ocrc-guard-smoke-[a-z0-9][a-z0-9-]*$/

/** Name of the smoke mirror branch (contractually distinct from smoke tag names). */
export const SMOKE_BRANCH_NAME = 'ocrc-guard-smoke'

/** Mode → literal mirror branch mapping. No free-form targets accepted. */
export const PRODUCTION_MIRROR_REF = 'refs/heads/ocrc'
export const SMOKE_MIRROR_REF = 'refs/heads/ocrc-guard-smoke'

export const MIRROR_REF_ALLOWLIST = [PRODUCTION_MIRROR_REF, SMOKE_MIRROR_REF]

/**
 * Candidate tag name → release mode.
 * production = stable vX.Y.Z; smoke = ocrc-guard-smoke-<suffix>; everything else
 * is null (unknown candidates are refused, including the bare `ocrc-guard-smoke`
 * that collides with the branch name).
 * @param {string} tagName
 * @returns {'production'|'smoke'|null}
 */
export function modeForCandidate(tagName) {
  if (typeof tagName !== 'string' || tagName.length === 0) return null
  if (SMOKE_TAG_RE.test(tagName)) return 'smoke'
  return STABLE_TAG_RE.test(tagName) ? 'production' : null
}

/**
 * Candidate tag → stable version with the v prefix stripped (for manifests);
 * null for non-stable syntax.
 * @param {string} tagName
 */
export function parseStableVersion(tagName) {
  const m = STABLE_TAG_RE.exec(tagName ?? '')
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}

/**
 * Mode → literal mirror branch ref. Unknown modes throw (fail closed).
 * @param {'production'|'smoke'} mode
 */
export function mirrorRefFor(mode) {
  if (mode === 'production') return PRODUCTION_MIRROR_REF
  if (mode === 'smoke') return SMOKE_MIRROR_REF
  throw new Error(`mirrorRefFor: unknown release mode ${JSON.stringify(mode)}`)
}

// ---------------------------------------------------------------------------
// Version comparison (minimal self-contained implementation; numeric stable
// segments; a prerelease sorts below the same release without one)
// ---------------------------------------------------------------------------

function versionKey(v) {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/.exec(v ?? '')
  if (!m) throw new Error(`compareVersions: not a semver-looking version: ${JSON.stringify(v)}`)
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}

/**
 * semver-style compare: a<b → -1, a>b → 1, equal → 0. Supports X.Y.Z[-pre] only.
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
// Judges: each returns { ok, reasons } (non-empty reasons = refusal, every
// reason individually readable)
// ---------------------------------------------------------------------------

function verdict(reasons) {
  return { ok: reasons.length === 0, reasons }
}

/** Ref state: 'found' (hit) / 'absent' (confirmed 404) / 'unknown' (API error: permissions, network, rate limit). */
export const REF_FOUND = 'found'
export const REF_ABSENT = 'absent'
export const REF_UNKNOWN = 'unknown'

/**
 * Same-name ref ambiguity + exact tag + dereference, all decided on
 * server-fetched facts.
 *
 * @param {{
 *   candidate: string,
 *   mode: 'production'|'smoke',
 *   tagState: 'found'|'absent'|'unknown',   // result of GET git/ref/tags/<c>
 *   tagRefSha: string|null,                 // object sha when found
 *   tagObjectType: 'commit'|'tag'|null,
 *   peeledS: string|null,                   // commit the tag peels to (lightweight tag = tagRefSha)
 *   branchState: 'found'|'absent'|'unknown',// result of GET git/ref/heads/<c>
 *   branchHeadSha: string|null,
 *   notes?: string[],                       // raw API errors (surfaced in refusal reasons, never passed off as 404)
 * }} f
 * Both modes refuse a same-name branch ambiguity (smoke tags `ocrc-guard-smoke-<suffix>`
 * and the smoke branch `ocrc-guard-smoke` are contractually distinct names, so they can
 * no longer coexist by design). API permission/network/rate-limit errors are recorded
 * as unknown and must not be treated as 404.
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
 * Binding between the candidate tag and the entry run.
 *
 * Normally the S the tag peels to must equal the entry run's head_sha. One
 * exception: when an annotated tag is pushed, Actions reports head_sha as the
 * tag object itself (known GitHub behavior) — and the server-side S is derived
 * from exactly that immutable object, so the binding still holds
 * (runHeadSha == tag object sha is accepted); any other deviation is refused.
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
 * Consistency of the frozen downstream D at every later point of use (a wrong D
 * or a detected drift is refused).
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
// Six-point version sync: two manifests + two locks, each top-level version and
// packages[""].version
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
 * }} versions version string read at each of the six points (null when unreadable — unknown counts as drift)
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
    // The reference value is the majority: a single drifted point (the most
    // common real drift) gets named instead of becoming the reference.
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
 * No-downgrade (gate-level semantics): a candidate strictly below a published
 * version is a downgrade and is refused; an equal version is not a downgrade —
 * equal versions may only enter reconciliation of the same trusted run/tag/S
 * (the write job's plan decides skip vs abort from measured bytes), never a
 * silent pass on conflicting content based on version numbers alone; unknown
 * state = refuse.
 * @param {{
 *   candidateVersion: string|null,
 *   npmLatest: string|null, npmKnown: boolean,     // npmKnown=false = registry fetch failed
 *   extMirrorVersion: string|null, extMirrorKnown: boolean,
 *   extMirrorReason?: string|null,                 // exact reason on the mirror side (broken manifest / 404 / API error)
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
// CLI: npm >= floor assertion and the literal mirror ref mapping (called by the
// release workflow; the mapping is the same code as above)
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
