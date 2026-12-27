#!/usr/bin/env node
/**
 * ocrc release artifacts: build verification / write plan / public read-back —
 * the trusted scripts shared by the release workflow and the tests.
 *
 * Each part does exactly the named thing:
 *   - tarball/zip shape verification (entry files, single top-level directory)
 *   - extension root manifest verification through the OpenChamber SDK
 *     (panel.id, version, three entries)
 *   - CHANGELOG section extraction for the released version (release notes)
 *   - write plan: an existing published artifact may only be skipped when proven
 *     same-origin same-bytes for the same S; conflicts abort; missing targets are
 *     planned for completion
 *   - mirror root tree read-back + old-version update discovery
 *   - public read-back: npm tarball / fixed zip / latest zip / mirror, one status each
 *
 * Versions always arrive via argv/env (a generic script hardcodes none); GitHub
 * credentials travel through env only.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkVersionSync, compareVersions, mirrorRefFor } from './candidate.mjs'

// ---------------------------------------------------------------------------
// Shape verification
// ---------------------------------------------------------------------------

export const TARBALL_REQUIRED_ENTRIES = [
  'package/dist/index.js',
  'package/dist/index.d.ts',
  'package/dist/cli/index.js',
  'package/NOTICE',
]

/**
 * List of `tar -tzf` lines → verify the npm tarball carries every declared entry.
 * @param {string[]} names
 */
export function verifyTarballList(names) {
  const clean = (names ?? []).map((n) => n.replace(/\/+$/, '')).filter((n) => n.length > 0)
  const missing = TARBALL_REQUIRED_ENTRIES.filter((e) => !clean.includes(e))
  return {
    ok: missing.length === 0,
    missing,
    reasons: missing.map((m) => `tarball: missing ${m}`),
  }
}

/**
 * List of `unzip -Z1` lines → verify the zip holds exactly one top-level directory
 * and the manifest sits at the archive root.
 * @param {string[]} names
 * @param {string} ext extension directory name (the machine identity)
 */
export function verifyZipTopLevel(names, ext) {
  const entries = (names ?? []).map((n) => n.replace(/\/+$/, '')).filter((n) => n.length > 0)
  const tops = [...new Set(entries.map((n) => n.split('/')[0]))]
  const reasons = []
  if (tops.length !== 1) reasons.push(`zip: must hold exactly one top-level directory, got ${JSON.stringify(tops)}`)
  else if (tops[0] !== ext) reasons.push(`zip: top-level directory ${JSON.stringify(tops[0])} != ${JSON.stringify(ext)}`)
  if (!entries.includes(`${ext}/package.json`)) reasons.push(`zip: ${ext}/package.json must be at the archive root`)
  return { ok: reasons.length === 0, reasons, tops }
}

/**
 * Extension manifest → zip payload directories (entry directories named by the
 * manifest, deduplicated, order preserved).
 * @param {{openchamber?: {contributes?: object}}} pkg
 */
export function zipPayloadDirs(pkg) {
  const c = pkg?.openchamber?.contributes ?? {}
  const entries = [c.panel?.entry, c.statusSection?.entry, c.service?.entry].filter((e) => typeof e === 'string')
  return [...new Set(entries.map((p) => p.split('/')[0]))]
}

/**
 * Verify the extension root manifest with the OpenChamber SDK (sdkModule is
 * injected by the caller: the workflow passes the real SDK, tests pass a stub).
 * Checks: parse success, panel.id, version, and all three entry files present in
 * the tree.
 * @param {{
 *   sdkModule: {parseManifestJson: (json: string) => object},
 *   manifestJson: string,
 *   expectVersion: string,
 *   expectId: string,
 *   treeFiles?: string[],   // files present in the tree (omit to skip existence assertions)
 *   treePrefix?: string,    // prefix of entry files in the tree: zip shape is 'ocrc/', mirror/subtree root is ''
 * }} p
 */
export function verifyExtensionManifestWithSdk(p) {
  const treePrefix = p.treePrefix ?? `${p.expectId}/`
  const reasons = []
  let manifest = null
  try {
    const result = p.sdkModule.parseManifestJson(p.manifestJson)
    if (!result || !('manifest' in result) || !result.manifest) {
      reasons.push(`sdk: manifest parse failed: ${JSON.stringify(result?.errors ?? result ?? null).slice(0, 400)}`)
    } else {
      // SDK contract: on success result.manifest is the openchamber manifest document ({ apiVersion, contributes }).
      manifest = result.manifest
    }
  } catch (e) {
    reasons.push(`sdk: manifest parse threw: ${e?.message ?? e}`)
  }
  let pkg = null
  try {
    pkg = JSON.parse(p.manifestJson)
  } catch (e) {
    reasons.push(`sdk: manifest is not JSON: ${e?.message ?? e}`)
  }
  if (pkg) {
    if (pkg.name !== p.expectId) reasons.push(`sdk: package name ${JSON.stringify(pkg.name)} != ${JSON.stringify(p.expectId)}`)
    if (pkg.version !== p.expectVersion) reasons.push(`sdk: version ${JSON.stringify(pkg.version)} != ${JSON.stringify(p.expectVersion)}`)
  }
  const contributes = manifest?.contributes ?? null
  const panelId = contributes?.panel?.id ?? null
  if (panelId !== p.expectId) reasons.push(`sdk: panel.id ${JSON.stringify(panelId)} != ${JSON.stringify(p.expectId)}`)
  const entryFiles = [contributes?.panel?.entry, contributes?.statusSection?.entry, contributes?.service?.entry].filter(
    (e) => typeof e === 'string',
  )
  if (entryFiles.length === 0) reasons.push('sdk: no contribution entries declared')
  if (Array.isArray(p.treeFiles)) {
    for (const f of entryFiles) {
      if (!p.treeFiles.includes(`${treePrefix}${f}`)) reasons.push(`sdk: entry file missing from the tree: ${treePrefix}${f}`)
    }
  }
  return { ok: reasons.length === 0, reasons, manifest, panelId, entryFiles }
}

/** Load the real SDK manifest parser dynamically (release job; readable error when the dependency is missing). */
export async function loadSdk(sdkBase) {
  const sdkPath = pathToFileURL(`${sdkBase.replace(/[\\/]+$/, '')}/node_modules/@openchamber/sdk/dist/schemas.js`)
  try {
    return await import(sdkPath.href)
  } catch (e) {
    throw new Error(`cannot load @openchamber/sdk from ${sdkBase} (${e?.message ?? e}) — run npm ci at S first`)
  }
}

// ---------------------------------------------------------------------------
// CHANGELOG: extract the section for the released version (history preserved, read-only)
// ---------------------------------------------------------------------------

/**
 * Take the `## <version>` section body from the full CHANGELOG (up to the next
 * `## ` heading). Also accepts Keep a Changelog bracket headings
 * `## [<version>] - YYYY-MM-DD`.
 * @param {string} markdown @param {string} version without the v prefix
 * @returns {string|null} non-empty body; missing section or empty body → null
 */
export function extractChangelogSection(markdown, version) {
  if (typeof markdown !== 'string' || markdown.length === 0) return null
  const lines = markdown.split(/\r?\n/)
  const head = new RegExp(`^## (?:\\[)?${version}(?:\\])?(?:[ —-]|$)`)
  const out = []
  let on = false
  for (const line of lines) {
    if (!on && head.test(line)) {
      on = true
      continue
    }
    if (on && /^## /.test(line)) break
    if (on) out.push(line)
  }
  if (!on) return null
  const body = out.join('\n').trim()
  return body.length > 0 ? body : null
}

// ---------------------------------------------------------------------------
// Mirror root tree read-back + old-version update discovery
// ---------------------------------------------------------------------------

export const MIRROR_REQUIRED_ENTRIES = ['panel/index.html', 'status/index.html', 'service/main.js']

/**
 * Read back the mirror branch root tree (file table fetched via git show) → decide
 * whether the guest root manifest holds.
 * @param {Record<string, string>} files path relative to the root → content (at least package.json)
 * @param {{expectId?: string, expectVersion?: string}} p
 */
export function readMirrorRootManifest(files, p = {}) {
  const expectId = p.expectId ?? 'ocrc'
  const reasons = []
  const names = Object.keys(files ?? {})
  const pkgRaw = files?.['package.json']
  if (typeof pkgRaw !== 'string' || pkgRaw.length === 0) {
    return { ok: false, reasons: ['mirror root: package.json missing from the subtree root'], name: null, version: null, panelId: null }
  }
  let pkg
  try {
    pkg = JSON.parse(pkgRaw)
  } catch (e) {
    return { ok: false, reasons: [`mirror root: package.json is not JSON (${e?.message ?? e})`], name: null, version: null, panelId: null }
  }
  if (pkg.name !== expectId) reasons.push(`mirror root: package name ${JSON.stringify(pkg.name)} != ${JSON.stringify(expectId)}`)
  const c = pkg.openchamber?.contributes
  if (!c?.panel?.entry) reasons.push('mirror root: no openchamber.contributes.panel.entry')
  if (c?.panel?.id !== expectId) reasons.push(`mirror root: panel.id ${JSON.stringify(c?.panel?.id)} != ${JSON.stringify(expectId)}`)
  for (const rel of MIRROR_REQUIRED_ENTRIES) {
    if (!names.includes(rel)) reasons.push(`mirror root: missing ${rel} at the subtree root`)
  }
  const version = typeof pkg.version === 'string' ? pkg.version : null
  if (!version) reasons.push('mirror root: version unreadable')
  else if (p.expectVersion && version !== p.expectVersion) {
    reasons.push(`mirror root: version ${version} != expected ${p.expectVersion}`)
  }
  return { ok: reasons.length === 0, reasons, name: pkg.name ?? null, version, panelId: c?.panel?.id ?? null }
}

/**
 * Can an old installation discover the new version (checkGuestUpdate semantics: a
 * git-source install compares by version).
 * @param {{installedVersion: string|null, mirrorName: string, mirrorVersion: string|null, expectId?: string}} p
 */
export function oldVersionUpdateDiscovery(p) {
  const expectId = p.expectId ?? 'ocrc'
  if (p.mirrorName !== expectId) return { available: false, reason: `mirror is ${JSON.stringify(p.mirrorName)}, not ${JSON.stringify(expectId)}` }
  if (typeof p.mirrorVersion !== 'string') return { available: false, reason: 'mirror version unreadable' }
  if (!p.installedVersion) return { available: true, reason: `fresh install would get ${p.mirrorVersion}` }
  const cmp = compareVersions(p.mirrorVersion, p.installedVersion)
  if (cmp > 0) return { available: true, reason: `${p.installedVersion} -> ${p.mirrorVersion}` }
  if (cmp === 0) return { available: false, reason: `already at ${p.mirrorVersion}` }
  return { available: false, reason: `mirror ${p.mirrorVersion} is older than installed ${p.installedVersion}` }
}

// ---------------------------------------------------------------------------
// Write plan: skip only same-version same-bytes; conflicts abort; missing targets are planned
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   npm:    {present: boolean|null, digest: string|null},  // measured at the registry (unknown present/digest = null)
 *   fixedZip: {present: boolean|null, digest: string|null}, // ocrc.zip measured on the vX.Y.Z Release
 *   fixedSidecar: {present: boolean|null, verified: boolean|null}, // ocrc.zip.sha256 measured and reconciled
 *   latestZip: {present: boolean|null, digest: string|null},// ocrc-latest channel measured (a pointer, clobber allowed)
 *   mirror: { state: 'absent'|'published'|'broken'|'unknown', version: string|null,
 *             treeKnown: boolean|null, treeEqual: boolean|null }, // production #ocrc measured (same version different tree = global failure)
 * }} existing
 * @param {{npmDigest: string|null, zipDigest: string|null, candidateVersion: string|null}} ours
 * @returns {{ok: boolean, steps: Array<{target: string, action: string, reason?: string}>, aborts: string[]}}
 *  action ∈ publish | skip | upload | repair-sidecar | repair-zip | refresh | push-mirror | skip-mirror
 *
 * Any public artifact that is same-version-different-bytes/tree, of unknown state, or
 * unverifiable → aborts → plan.ok=false → the real CLI exits non-zero → the public
 * reconciliation goes red → every production write job stops; a completed item is
 * skipped only when proven same-origin same-bytes/same-tree.
 */
export function planWriteSteps(existing, ours) {
  const steps = []
  const aborts = []
  // npm: a fixed artifact — when present, it may only be skipped once measured
  // byte-identical; same version different bytes = global failure (a published
  // tarball is immutable, rebuilt bytes are never republished, and no other target
  // is released either)
  const npm = existing?.npm ?? { present: null, digest: null }
  if (npm.present === null) {
    aborts.push('npm: registry state unknown (cannot prove same-bytes skip)')
  } else if (npm.present === false) {
    steps.push({ target: 'npm', action: 'publish', reason: 'version absent from the registry' })
  } else if (npm.digest == null) {
    aborts.push('npm: version exists but its bytes could not be verified')
  } else if (ours.npmDigest != null && npm.digest === ours.npmDigest) {
    steps.push({ target: 'npm', action: 'skip', reason: 'registry tarball verified byte-identical' })
  } else {
    aborts.push('npm: version exists with different bytes — the published tarball is immutable and rebuilt bytes are never republished; all writes stop')
  }
  // fixed ZIP + sidecar: verify each half, repair whichever half is missing
  const fixed = existing?.fixedZip ?? { present: null, digest: null }
  const sidecar = existing?.fixedSidecar ?? { present: null, verified: null }
  const zipAbsent = fixed.present === false
  const zipSame = fixed.present === true && fixed.digest != null && ours.zipDigest != null && fixed.digest === ours.zipDigest
  const zipConflict = fixed.present === true && fixed.digest != null && ours.zipDigest != null && fixed.digest !== ours.zipDigest
  const sidecarAbsent = sidecar.present === false
  const sidecarVerified = sidecar.present === true && sidecar.verified === true
  const sidecarConflict = sidecar.present === true && sidecar.verified === false
  if (fixed.present === null) {
    aborts.push('fixedZip: release state unknown')
  } else if (zipConflict) {
    aborts.push('fixedZip: same version, different artifact — refusing to overwrite')
  } else if (fixed.present === true && fixed.digest == null) {
    aborts.push('fixedZip: asset exists but its bytes could not be verified')
  }
  if (sidecar.present === null) {
    aborts.push('fixedSidecar: sidecar state unknown')
  } else if (sidecarConflict) {
    aborts.push('fixedSidecar: sidecar exists but does not match the verified candidate (wrong basename or digest) — refusing to overwrite')
  }
  if (aborts.length === 0) {
    if (zipAbsent && sidecarAbsent) {
      steps.push({ target: 'fixedZip', action: 'upload', reason: 'release has neither ocrc.zip nor its sidecar' })
    } else if (zipSame && sidecarAbsent) {
      steps.push({ target: 'fixedZip', action: 'repair-sidecar', reason: 'zip verified byte-identical; only the sidecar is missing' })
    } else if (zipAbsent && sidecarVerified) {
      steps.push({ target: 'fixedZip', action: 'repair-zip', reason: 'sidecar verified against the candidate; only the zip is missing' })
    } else if (zipSame && sidecarVerified) {
      steps.push({ target: 'fixedZip', action: 'skip', reason: 'zip and sidecar both verified against the candidate' })
    } else {
      aborts.push('fixedZip: unreachable combination (state logic error)')
    }
  }
  // latest channel: a pointer, always refreshed to our verified bytes (read-back still requires byte equality)
  steps.push({ target: 'latestZip', action: 'refresh', reason: 'channel pointer follows the release' })
  // mirror: same-version-different-tree / broken tree / newer version on the production
  // #ocrc mirror are global failures; same version same tree skips the write; anything
  // else pushes a tree update
  const mirror = existing?.mirror ?? { state: 'unknown', version: null, treeKnown: null, treeEqual: null }
  const mirrorJudge = judgeMirrorProductionState(
    mirror,
    {
      known: mirror.treeKnown === true,
      equal: mirror.treeEqual,
      reason: mirror.treeKnown === true ? 'tree compared' : 'tree identity unknown',
    },
    ours.candidateVersion ?? null,
  )
  if (!mirrorJudge.ok) {
    aborts.push(...mirrorJudge.reasons)
  }
  steps.push({ target: 'mirror', action: mirrorJudge.action, reason: mirrorJudge.reasons[0] ?? 'subtree split follows S' })
  return { ok: aborts.length === 0, steps, aborts }
}

// ---------------------------------------------------------------------------
// Artifact reuse decision (the executable logic the workflow artifact-decision step calls)
// ---------------------------------------------------------------------------

/** Strict validation of an artifact listing (per the real API field shapes): exact
 * run/name, unique positive integer ids, an explicit `expired` boolean (missing =
 * unknown = refuse), complete total/pagination; any anomaly refuses instead of
 * falling back to permissive defaults.
 * @param {{total_count?: number, artifacts?: Array<object>|null}} doc  body of GET .../artifacts?name=
 * @param {string} requestedName  the artifact name the decision is scoped to (any other name in the list is an anomaly)
 * @returns {{artifacts: Array<{id: number, expired: boolean, name: string}>, reasons: string[]}}
 */
export function validateArtifactListing(doc, requestedName) {
  const reasons = []
  const total = doc?.total_count
  if (!Number.isInteger(total)) reasons.push('artifact listing incomplete: total_count missing')
  const raw = Array.isArray(doc?.artifacts) ? doc.artifacts : null
  if (!raw) reasons.push('artifact listing incomplete: artifacts array missing')
  if (reasons.length > 0) return { artifacts: [], reasons }
  if (total !== raw.length) {
    reasons.push(`artifact listing truncated: total_count ${total} != returned ${raw.length} — facts incomplete, refusing`)
  }
  if (total >= 100) {
    reasons.push(`artifact listing hit the per-page cap (${total} >= 100) — listing may be incomplete, refusing`)
  }
  const artifacts = []
  for (const a of raw) {
    const name = typeof a?.name === 'string' ? a.name : null
    if (name !== requestedName) {
      reasons.push(`artifact listing contains an unexpected name ${JSON.stringify(name)} (expected ${JSON.stringify(requestedName)})`)
      continue
    }
    if (!Number.isInteger(a?.id) || a.id <= 0) {
      reasons.push(`artifact entry has a malformed id ${JSON.stringify(a?.id ?? null)} — refusing`)
      continue
    }
    if (typeof a?.expired !== 'boolean') {
      reasons.push(`artifact entry ${a.id} has a malformed expired field ${JSON.stringify(a?.expired ?? null)} — missing counts as unknown, refusing`)
      continue
    }
    artifacts.push({ id: a.id, expired: a.expired, name })
  }
  return { artifacts, reasons }
}

/**
 * Decision matrix (the reuse cells plus the error cells):
 *   attempt=1, count=0        → build (the one build that is allowed)
 *   attempt=1, count>0        → fail (ambiguous: no artifact should exist before the build)
 *   attempt≥2, count=0        → fail (original artifact missing/expired/deleted — never falls back to pack/upload)
 *   attempt≥2, all expired    → fail (expired)
 *   attempt≥2, count>1        → fail (duplicate/ambiguous, no selective pick)
 *   attempt≥2, exactly 1 unexpired → reuse (fetch only; every item is re-checked before any write)
 *   API state unknown         → fail
 * @param {{attempt: number, artifacts: Array<{id: number|null, expired: boolean, name?: string|null}>}} p
 * @returns {{action: 'build'|'reuse'|'fail', reuse: boolean, reasons: string[], artifact: object|null}}
 */
export function planArtifactReuse({ attempt, artifacts }) {
  const list = (artifacts ?? []).map((a) => ({ id: a?.id ?? null, expired: a?.expired === true, name: a?.name ?? null }))
  const unexpired = list.filter((a) => !a.expired)
  const attemptNum = Number(attempt)
  if (!Number.isInteger(attemptNum) || attemptNum < 1) {
    return { action: 'fail', reuse: false, reasons: [`attempt ${JSON.stringify(attempt)} is not a positive integer — refusing to build or reuse`], artifact: null }
  }
  if (attemptNum === 1) {
    if (list.length === 0) return { action: 'build', reuse: false, reasons: [], artifact: null }
    return { action: 'fail', reuse: false, reasons: [`attempt 1 already has ${list.length} candidate artifact(s) — ambiguous state, refusing to build or reuse`], artifact: null }
  }
  if (list.length === 0) {
    return { action: 'fail', reuse: false, reasons: [`attempt ${attemptNum} has no original candidate artifact — the original package is missing, expired or deleted; re-packing is not allowed (start a fresh tag run instead)`], artifact: null }
  }
  if (unexpired.length === 0) {
    return { action: 'fail', reuse: false, reasons: [`all ${list.length} original candidate artifact(s) are expired — re-packing is not allowed (start a fresh tag run instead)`], artifact: null }
  }
  if (list.length > 1) {
    return { action: 'fail', reuse: false, reasons: [`${list.length} candidate artifacts share the same name — duplicate/ambiguous, refusing to pick one`], artifact: null }
  }
  return { action: 'reuse', reuse: true, reasons: [], artifact: unexpired[0] }
}

/**
 * Reconciliation approval check: before any public write (npm / fixed / mirror /
 * latest), the read-only reconciliation's approval credential must be bound to
 * **this attempt, the same run, the same approved tag/S/D, and the same candidate
 * digests**. Success records from an older attempt (re-run failed jobs keeps them)
 * are refused here — the minimal supported path is Re-run all jobs (reconcile then
 * reruns and issues a fresh approval for this attempt).
 * @param {{attempt: unknown, runId: unknown, tag: unknown, s: unknown, d: unknown,
 *          npmSha256: unknown, zipSha256: unknown}} approval  approval credential left by the reconcile job
 * @param {{attempt: unknown, runId: unknown, tag: unknown, s: unknown, d: unknown,
 *          npmSha256: unknown, zipSha256: unknown}} expected  expected values for the current attempt
 */
export function judgeReconcileApproval(approval, expected) {
  if (!approval || typeof approval !== 'object') {
    return { ok: false, reasons: ['reconcile approval missing — no read-only reconciliation record for this run'] }
  }
  const reasons = []
  if (String(approval.attempt ?? '') !== String(expected.attempt ?? '')) {
    reasons.push(`stale reconciliation: approval is from attempt ${JSON.stringify(approval.attempt)}, but the current attempt is ${JSON.stringify(expected.attempt)} — re-running only failed jobs keeps the stale approval; use "Re-run all jobs" to refresh`)
  }
  if (String(approval.runId ?? '') !== String(expected.runId ?? '')) {
    reasons.push(`reconcile approval run id ${JSON.stringify(approval.runId)} != this run ${JSON.stringify(expected.runId)} — a different run cannot resume here`)
  }
  if (approval.tag !== expected.tag) reasons.push('reconcile approval tag mismatch')
  if (approval.s !== expected.s) reasons.push('reconcile approval S mismatch')
  if (approval.d !== expected.d) reasons.push('reconcile approval D mismatch')
  if (approval.npmSha256 !== expected.npmSha256 && expected.npmSha256 != null) reasons.push('reconcile approval npm digest mismatch (different candidate than this run)')
  if (approval.zipSha256 !== expected.zipSha256 && expected.zipSha256 != null) reasons.push('reconcile approval zip digest mismatch (different candidate than this run)')
  return { ok: reasons.length === 0, reasons }
}

/**
 * Smoke-isolation mirror-target decision (fixed literal ocrc-guard-smoke ref):
 *   absent / broken → push (the isolation target exists precisely to be replaced/repaired
 *                       with the verified subtree, proving a real update)
 *   published same tree  → skip (the same verified subtree is already there; a rerun only re-verifies read-only)
 *   published different tree/version → push (**two verified subtrees** prove a real non-fast-forward
 *                       update — exactly what smoke demonstrates)
 *   unknown (API error) → refuse (no writes on unknown state)
 * The production mirror version / npm / fixed Release / latest states are **not** smoke
 * clearance conditions.
 * @param {{state: string, version: string|null, reason?: string}} manifestState
 * @param {{known: boolean, equal: boolean|null, reason?: string}} treeState
 * @returns {{ok: boolean, action: 'push-mirror'|'skip-mirror', reasons: string[]}}
 */
export function judgeSmokeMirrorState(manifestState, treeState) {
  const state = manifestState?.state
  if (state === 'absent') {
    return { ok: true, action: 'push-mirror', reasons: ['smoke mirror target does not exist yet — fresh isolated install'] }
  }
  if (state === 'broken') {
    return { ok: true, action: 'push-mirror', reasons: ['smoke mirror target exists but is broken — the isolated update repairs it with the verified subtree'] }
  }
  if (state === 'unknown') {
    return { ok: false, action: 'push-mirror', reasons: [`smoke mirror target state unknown (${manifestState?.reason ?? 'API error'}) — refusing`] }
  }
  // published: same tree → skip; different tree/version → push (proof of a real non-fast-forward update)
  if (treeState?.known !== true) {
    return { ok: false, action: 'push-mirror', reasons: [`smoke mirror tree identity unknown (${treeState?.reason ?? 'unreadable'}) — refusing`] }
  }
  if (treeState.equal === true) {
    return { ok: true, action: 'skip-mirror', reasons: ['smoke mirror already holds the verified subtree — read-only re-verification only'] }
  }
  return { ok: true, action: 'push-mirror', reasons: ['smoke mirror holds a different tree — a real non-fast-forward update to the verified subtree'] }
}

/**
 * Public failure judgment for the production #ocrc mirror state: an existing broken
 * tree/identity or unknown state must never be treated as unpublished; a mirror write
 * is skipped only for same version same tree; same version different tree, a newer
 * mirror, and broken/unknown are all global failures.
 * @param {{state: string, version: string|null, reason?: string}} manifestState result of mirrorManifestState
 * @param {{known: boolean, equal: boolean|null, sourceTree: string|null, mirrorTree: string|null, reason?: string}} treeState result of mirrorTreeState
 * @param {string|null} candidateVersion
 * @returns {{ok: boolean, action: 'push-mirror'|'skip-mirror', reasons: string[]}}
 */
export function judgeMirrorProductionState(manifestState, treeState, candidateVersion) {
  const reasons = []
  const push = { ok: true, action: 'push-mirror', reasons }
  if (!manifestState || typeof manifestState !== 'object') {
    return { ok: false, action: 'push-mirror', reasons: ['mirror: state unknown'] }
  }
  if (manifestState.state === 'absent') return push
  if (manifestState.state === 'broken') {
    return { ok: false, action: 'push-mirror', reasons: [`mirror: ${manifestState.reason ?? 'broken mirror root'} — not treated as unpublished`] }
  }
  if (manifestState.state === 'unknown') {
    return { ok: false, action: 'push-mirror', reasons: [`mirror: ${manifestState.reason ?? 'state unknown'} — refusing`] }
  }
  // published: decide on version and tree
  const v = manifestState.version
  if (!v) return { ok: false, action: 'push-mirror', reasons: ['mirror: published root manifest has no readable version'] }
  const cmp = candidateVersion ? compareVersions(v, candidateVersion) : null
  if (cmp === null) return { ok: false, action: 'push-mirror', reasons: ['mirror: candidate version unknown'] }
  if (cmp > 0) {
    return { ok: false, action: 'push-mirror', reasons: [`mirror: published extension ${v} is newer than candidate ${candidateVersion} — refusing a downgrade`] }
  }
  if (cmp === 0) {
    if (!treeState?.known) {
      return { ok: false, action: 'push-mirror', reasons: [`mirror: same version ${v} but the tree identity is unknown (${treeState?.reason ?? 'unreadable'}) — refusing`] }
    }
    if (treeState.equal === true) {
      return { ok: true, action: 'skip-mirror', reasons: [`mirror: same version ${v} and identical tree ${treeState.mirrorTree} — mirror write skipped`] }
    }
    return { ok: false, action: 'push-mirror', reasons: [`mirror: same version ${v} but a different tree (${treeState.reason}) — same-version-different-tree refuses`] }
  }
  return push
}

// ---------------------------------------------------------------------------
// Release source verification: an existing vX.Y.Z Release must match the immutable
// tag, and the tag must pin the approved S
// ---------------------------------------------------------------------------

/**
 * @param {{known: boolean, releaseExists: boolean, tagPeel: string|null, matchesS: boolean|null, reason: string}} f
 * @returns {{ok: boolean, reasons: string[]}}
 */
export function judgeReleaseSource(f) {
  const reasons = []
  if (!f.known) reasons.push(`release source: ${f.reason ?? 'state unknown'}`)
  else {
    if (!f.tagPeel) reasons.push('release source: tag did not dereference to a commit')
    if (f.matchesS === false) {
      reasons.push(`release source: tag peels to ${f.tagPeel}, not the approved S — refusing to write against a moved/foreign tag`)
    }
  }
  return { ok: reasons.length === 0, reasons }
}

// ---------------------------------------------------------------------------
// Network (public read-back / conflict detection): GitHub API uses env credentials;
// npm registry is credential-free
// ---------------------------------------------------------------------------

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function ghHeaders(token, accept) {
  const h = {
    'user-agent': 'ocrc-release-artifacts',
    'x-github-api-version': '2022-11-28',
    accept,
  }
  if (token) h.authorization = `Bearer ${token}`
  return h
}

async function fetchRetry(url, init, attempts = 3) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init)
      if (res.status >= 500 || res.status === 429) {
        last = new Error(`HTTP ${res.status}`)
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
        continue
      }
      return res
    } catch (e) {
      last = e
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
    }
  }
  throw last ?? new Error('request failed')
}

async function fetchJson(url, init, what) {
  const res = await fetchRetry(url, init)
  const text = await res.text()
  if (!res.ok) {
    const err = new Error(`${what}: HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return text.length > 0 ? JSON.parse(text) : null
}

/**
 * npm registry conflict detection: when the version already exists, actually download
 * the tarball and hash it.
 * @returns {{present: boolean|null, digest: string|null, reason: string}}
 */
export async function npmRegistryState(version, packageName) {
  const enc = encodeURIComponent(packageName).replace('%2F', '%2f')
  let doc
  try {
    doc = await fetchJson(`https://registry.npmjs.org/${enc}`, { headers: { accept: 'application/json' } }, 'npm registry')
  } catch (e) {
    return { present: null, digest: null, reason: `registry unreadable: ${e?.message ?? e}` }
  }
  const meta = doc?.versions?.[version]
  if (!meta) return { present: false, digest: null, reason: 'version absent' }
  const url = meta?.dist?.tarball
  if (typeof url !== 'string' || !url.startsWith('https://registry.npmjs.org/')) {
    return { present: true, digest: null, reason: 'tarball url missing or not on the official registry' }
  }
  try {
    const res = await fetchRetry(url, { headers: { accept: 'application/octet-stream' } })
    if (!res.ok) return { present: true, digest: null, reason: `tarball download HTTP ${res.status}` }
    const buf = Buffer.from(await res.arrayBuffer())
    return { present: true, digest: sha256Hex(buf), reason: 'tarball downloaded and hashed' }
  } catch (e) {
    return { present: true, digest: null, reason: `tarball download failed: ${e?.message ?? e}` }
  }
}

/**
 * Release asset state: when present, actually download and hash it (shared by the
 * fixed zip / latest zip paths).
 * @returns {{present: boolean|null, digest: string|null, reason: string}}
 */
export async function releaseAssetState(repo, tag, assetName, token) {
  let doc
  try {
    doc = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers: ghHeaders(token, 'application/vnd.github+json') }, `release ${tag}`)
  } catch (e) {
    if (e?.status === 404) return { present: false, digest: null, reason: `release ${tag} does not exist` }
    return { present: null, digest: null, reason: `release lookup failed: ${e?.message ?? e}` }
  }
  const asset = (doc?.assets ?? []).find((a) => a.name === assetName)
  if (!asset) return { present: false, digest: null, reason: `release ${tag} has no ${assetName}` }
  try {
    const res = await fetchRetry(asset.url, { headers: ghHeaders(token, 'application/octet-stream'), redirect: 'follow' })
    if (!res.ok) return { present: true, digest: null, reason: `asset download HTTP ${res.status}` }
    const buf = Buffer.from(await res.arrayBuffer())
    return { present: true, digest: sha256Hex(buf), reason: 'asset downloaded and hashed' }
  } catch (e) {
    return { present: true, digest: null, reason: `asset download failed: ${e?.message ?? e}` }
  }
}

/**
 * Release sidecar text (small files such as sha256sum records): fetch the text +
 * digest when present.
 * @returns {{present: boolean|null, text: string|null, digest: string|null, reason: string}}
 */
export async function releaseAssetTextState(repo, tag, assetName, token) {
  let doc
  try {
    doc = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers: ghHeaders(token, 'application/vnd.github+json') }, `release ${tag}`)
  } catch (e) {
    if (e?.status === 404) return { present: false, text: null, digest: null, reason: `release ${tag} does not exist` }
    return { present: null, text: null, digest: null, reason: `release lookup failed: ${e?.message ?? e}` }
  }
  const asset = (doc?.assets ?? []).find((a) => a.name === assetName)
  if (!asset) return { present: false, text: null, digest: null, reason: `release ${tag} has no ${assetName}` }
  try {
    const res = await fetchRetry(asset.url, { headers: ghHeaders(token, 'application/octet-stream'), redirect: 'follow' })
    if (!res.ok) return { present: true, text: null, digest: null, reason: `asset download HTTP ${res.status}` }
    const text = await res.text()
    return { present: true, text, digest: sha256Hex(Buffer.from(text, 'utf8')), reason: 'asset downloaded' }
  } catch (e) {
    return { present: true, text: null, digest: null, reason: `asset download failed: ${e?.message ?? e}` }
  }
}

/**
 * Mirror tree identity (verified server-side): the root tree of the mirror branch head
 * commit must be byte-identical to the subtree tree object of the verified source
 * S:extensions/ocrc (the subtree split shares the same tree object as the source subtree).
 * @returns {{known: boolean, equal: boolean|null, sourceTree: string|null, mirrorTree: string|null, mirrorHead: string|null, reason: string}}
 */
export async function mirrorTreeState(repo, s, ref, token, fetchImpl = fetchRetry) {
  const out = { known: false, equal: null, sourceTree: null, mirrorTree: null, mirrorHead: null, reason: '' }
  const getJson = async (url, what) => {
    const res = await fetchImpl(url, { headers: ghHeaders(token, 'application/vnd.github+json') })
    const text = await res.text()
    if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`)
    return text.length > 0 ? JSON.parse(text) : null
  }
  try {
    const sTree = await getJson(`https://api.github.com/repos/${repo}/git/trees/${s}`, 'tree of S')
    const extEntry = (sTree.tree ?? []).find((e) => e.path === 'extensions' && e.type === 'tree')
    if (!extEntry) {
      return { ...out, reason: `S tree has no extensions/ entry` }
    }
    const extTree = await getJson(`https://api.github.com/repos/${repo}/git/trees/${extEntry.sha}`, 'tree of extensions')
    const ocrcEntry = (extTree.tree ?? []).find((e) => e.path === 'ocrc' && e.type === 'tree')
    if (!ocrcEntry) {
      return { ...out, reason: `extensions tree has no ocrc/ entry at S` }
    }
    out.sourceTree = ocrcEntry.sha
  } catch (e) {
    return { ...out, reason: `S subtree lookup failed (${e?.message ?? e})` }
  }
  try {
    const refJson = await getJson(`https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(String(ref ?? '').replace(/^refs\/heads\//, ''))}`, 'mirror ref')
    out.mirrorHead = refJson?.object?.sha ?? null
    if (!out.mirrorHead) return { ...out, reason: `mirror ref ${ref} carries no head commit` }
    const headCommit = await getJson(`https://api.github.com/repos/${repo}/git/commits/${out.mirrorHead}`, 'mirror head commit')
    out.mirrorTree = headCommit?.tree?.sha ?? null
    if (!out.mirrorTree) return { ...out, reason: `mirror head commit has no root tree` }
  } catch (e) {
    return { ...out, reason: `mirror head lookup failed (${e?.message ?? e})` }
  }
  out.known = true
  out.equal = out.sourceTree === out.mirrorTree
  out.reason = out.equal
    ? `mirror root tree ${out.mirrorTree} equals S:extensions/ocrc`
    : `mirror root tree ${out.mirrorTree} != S:extensions/ocrc ${out.sourceTree} — the mirror is not the verified source subtree`
  return out
}

/**
 * Independently verifiable old-client baseline: only Releases **carrying the extension
 * asset** (`ocrc.zip` — both the old pinned and the unified release lines distribute the
 * extension this way) count as published extension versions — CLI-only, drafts, packs,
 * channel pointers, and the candidate itself never count; take the highest version
 * strictly below the candidate. With no qualifying baseline, refuse honestly (neither
 * present a CLI-only history as a "first install" nor invent an old version).
 * @param {Array<{tag: string, assets?: string[]|{name: string}[], draft?: boolean}>} releases
 * @param {string|null} candidateVersion
 * @returns {{known: boolean, version: string|null, reason: string}}
 */
export function pickPreviousVersion(releases, candidateVersion) {
  if (!candidateVersion) return { known: false, version: null, reason: 'candidate version unknown' }
  const qualifying = []
  for (const r of releases ?? []) {
    const tag = typeof r === 'string' ? r : r?.tag
    const assets = (typeof r === 'object' && r !== null ? r.assets : []) ?? []
    const assetNames = assets.map((a) => (typeof a === 'string' ? a : a?.name ?? ''))
    const m = /^(?:v|ocrc-)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(tag ?? ''))
    if (!m) continue // pack / ocrc-latest channel pointer / other non-version tags
    if (r?.draft === true) continue // drafts are not published
    const version = `${m[1]}.${m[2]}.${m[3]}`
    if (version === candidateVersion) continue // the candidate itself is not a baseline
    if (!assetNames.includes('ocrc.zip')) continue // CLI-only / no extension asset = not a published extension
    if (compareVersions(version, candidateVersion) < 0) qualifying.push(version)
  }
  if (qualifying.length === 0) {
    return {
      known: false,
      version: null,
      reason: `no release below ${candidateVersion} carries extension assets (ocrc.zip) — no reliable old-extension baseline, refusing`,
    }
  }
  const prev = qualifying.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b))
  return { known: true, version: prev, reason: `previous extension release ${prev} (release with ocrc.zip assets)` }
}

export async function previousReleaseVersion(repo, candidateVersion, fetchImpl = fetchRetry) {
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
      headers: { 'user-agent': 'ocrc-release-artifacts', accept: 'application/vnd.github+json' },
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const doc = text.length > 0 ? JSON.parse(text) : []
    const releases = (doc ?? []).map((r) => ({
      tag: r.tag_name,
      assets: (r.assets ?? []).map((a) => a.name),
      draft: r.draft === true,
    }))
    const picked = pickPreviousVersion(releases, candidateVersion)
    if ((doc ?? []).length >= 100) {
      return { known: false, version: null, reason: 'release listing hit the 100 cap — baseline could be incomplete, refusing' }
    }
    return picked
  } catch (e) {
    return { known: false, version: null, reason: `release listing failed (${e?.message ?? e}) — old-client baseline unknown, refusing` }
  }
}

/**
 * Release source state (server-side): whether the candidate tag exists and the commit
 * it dereferences to equals the approved S.
 * A tag 404 = unknown (the entry run guaranteed it existed — a vanished/removed tag is
 * an anomaly); other API errors are equally unknown.
 * @returns {{known: boolean, releaseExists: boolean, tagPeel: string|null, matchesS: boolean|null, reason: string}}
 */
export async function releaseSourceState(repo, tag, expectS, token, fetchImpl = fetchRetry) {
  try {
    const refRes = await fetchImpl(`https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(tag ?? '')}`, {
      headers: ghHeaders(token, 'application/vnd.github+json'),
    })
    if (refRes.status === 404) {
      return { known: false, releaseExists: false, tagPeel: null, matchesS: null, reason: `tag ${tag} does not exist on the server (vanished or removed)` }
    }
    if (!refRes.ok) {
      return { known: false, releaseExists: null, tagPeel: null, matchesS: null, reason: `tag ${tag} lookup failed (HTTP ${refRes.status})` }
    }
    const refJson = JSON.parse(await refRes.text())
    const refSha = refJson?.object?.sha ?? null
    let peel = refSha
    if (refSha) {
      const objRes = await fetchImpl(`https://api.github.com/repos/${repo}/git/tags/${refSha}`, { headers: ghHeaders(token, 'application/vnd.github+json') })
      if (objRes.status === 200) {
        const objJson = JSON.parse(await objRes.text())
        if (objJson?.object?.type === 'commit') peel = objJson.object.sha
      } else if (objRes.status !== 404) {
        return { known: false, releaseExists: null, tagPeel: null, matchesS: null, reason: `tag object ${refSha} lookup failed (HTTP ${objRes.status})` }
      }
    }
    return { known: true, releaseExists: true, tagPeel: peel, matchesS: peel === expectS, reason: `tag ${tag} peels to ${peel}` }
  } catch (e) {
    return { known: false, releaseExists: null, tagPeel: null, matchesS: null, reason: `tag ${tag} lookup failed (${e?.message ?? e})` }
  }
}

/**
 * Mirror branch root manifest (for public read-back). The subtree root is the install
 * root: the root package.json on the #ocrc branch is ocrc <version> / panel.id ocrc;
 * nested paths 404.
 * A missing branch = absent (confirmed); a ref that exists with a missing root manifest /
 * bad JSON / no version = broken (never treated as "unpublished" or "nonexistent");
 * other HTTP errors = unknown.
 */
export async function mirrorManifestState(repo, ref, token, fetchImpl = fetchRetry) {
  const branchName = String(ref ?? '').replace(/^refs\/heads\//, '')
  try {
    const refRes = await fetchImpl(
      `https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(branchName)}`,
      { headers: ghHeaders(token, 'application/vnd.github+json') },
    )
    if (refRes.status === 404) {
      return { state: 'absent', known: true, absent: true, version: null, name: null, raw: null, reason: `mirror branch ${ref} does not exist` }
    }
    if (!refRes.ok) {
      return { state: 'unknown', known: false, absent: false, version: null, name: null, raw: null, reason: `mirror branch lookup failed (HTTP ${refRes.status})` }
    }
  } catch (e) {
    return { state: 'unknown', known: false, absent: false, version: null, name: null, raw: null, reason: `mirror branch lookup failed (${e?.message ?? e})` }
  }
  try {
    const res = await fetchImpl(
      `https://api.github.com/repos/${repo}/contents/package.json?ref=${encodeURIComponent(ref)}`,
      { headers: ghHeaders(token, 'application/vnd.github.raw') },
    )
    if (res.status === 404) {
      return { state: 'broken', known: false, absent: false, version: null, name: null, raw: null, reason: `mirror branch ${ref} exists but has no root package.json (broken mirror — not "unpublished")` }
    }
    if (!res.ok) {
      return { state: 'unknown', known: false, absent: false, version: null, name: null, raw: null, reason: `mirror root manifest read failed (HTTP ${res.status})` }
    }
    const raw = await res.text()
    let pkg
    try {
      pkg = JSON.parse(raw)
    } catch (e) {
      return { state: 'broken', known: false, absent: false, version: null, name: null, raw, reason: `mirror root package.json is not valid JSON (${e?.message ?? e})` }
    }
    const version = typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : null
    if (!version) {
      return { state: 'broken', known: false, absent: false, version: null, name: null, raw, reason: 'mirror root package.json has no readable version' }
    }
    return { state: 'published', known: true, absent: false, version, name: typeof pkg.name === 'string' ? pkg.name : null, raw, reason: 'mirror root manifest read' }
  } catch (e) {
    return { state: 'unknown', known: false, absent: false, version: null, name: null, raw: null, reason: `mirror root manifest read failed (${e?.message ?? e})` }
  }
}

// ---------------------------------------------------------------------------
// Sidecar and public read-back aggregation
// ---------------------------------------------------------------------------

/**
 * Verify a sha256sum sidecar (`<hash>  <name>`): the name must be the expected bare
 * basename without any path, and the hash must be byte-identical to the expectation.
 * A wrong directory, an embedded path, or a hash mismatch are all refused.
 * @param {string} text
 * @param {{expectedSha: string, expectedName: string}} p
 */
export function verifySha256Sidecar(text, p) {
  const reasons = []
  const expectedSha = String(p.expectedSha ?? '').toLowerCase()
  if (!expectedSha) reasons.push('sidecar: expected digest unknown')
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  if (lines.length === 0) {
    reasons.push('sidecar: empty file')
    return { ok: false, reasons, parsed: null }
  }
  if (lines.length > 1) reasons.push(`sidecar: expected exactly one checksum line, got ${lines.length}`)
  const m = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/.exec(lines[0])
  if (!m) {
    reasons.push(`sidecar: line does not parse as a sha256 checksum record: ${JSON.stringify(lines[0]).slice(0, 120)}`)
    return { ok: reasons.length === 0, reasons, parsed: null }
  }
  const hash = m[1].toLowerCase()
  const name = m[2]
  if (name !== p.expectedName) {
    reasons.push(`sidecar: checksum names ${JSON.stringify(name)}, expected the bare file name ${JSON.stringify(p.expectedName)} (paths break sha256sum -c from the download directory)`)
  }
  if (expectedSha && hash !== expectedSha) {
    reasons.push(`sidecar: checksum ${hash} != expected ${expectedSha}`)
  }
  return { ok: reasons.length === 0, reasons, parsed: { hash, name } }
}

/**
 * Aggregation of the public read-back items: one failed item means not all green.
 * @param {Array<{name: string, ok: boolean, detail: string}>} items
 * @returns {{ok: boolean, green: string[], failed: string[], summary: string}}
 */
export function aggregateReadback(items) {
  const list = Array.isArray(items) ? items : []
  const green = list.filter((i) => i.ok).map((i) => i.name)
  const failed = list.filter((i) => !i.ok)
  const ok = list.length > 0 && failed.length === 0
  return {
    ok,
    green,
    failed: failed.map((i) => `${i.name}: ${i.detail}`),
    summary: ok
      ? `all ${list.length} read-back items green`
      : `${failed.length}/${list.length} read-back item(s) failed — NOT all green`,
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : null
}

function argList(name) {
  const v = argValue(name)
  return v ? v.split(',').filter((s) => s.length > 0) : []
}

function printAndExit(result, { failExit = 1 } = {}) {
  const line = JSON.stringify(result, null, 2)
  process.stdout.write(`${line}\n`)
  if (outPath()) writeFileSync(outPath(), `${line}\n`)
  if (!result.ok) process.exit(failExit)
}

function outPath() {
  return argValue('--out')
}

async function main() {
  const cmd = process.argv[2]
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''

  switch (cmd) {
    case 'verify-tarball': {
      const names = argValue('--names')
        ? argList('--names')
        : readFileSync(0, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0)
      printAndExit(verifyTarballList(names))
      break
    }
    case 'verify-zip': {
      const names = argValue('--names') ? argList('--names') : readFileSync(0, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0)
      printAndExit(verifyZipTopLevel(names, argValue('--ext') ?? 'ocrc'))
      break
    }
    case 'zip-payload-dirs': {
      const pkg = JSON.parse(readFileSync(argValue('--manifest'), 'utf8'))
      process.stdout.write(`${zipPayloadDirs(pkg).join('\n')}\n`)
      break
    }
    case 'verify-manifest-sdk': {
      const sdkBase = argValue('--sdk-base')
      const manifestJson = readFileSync(argValue('--manifest'), 'utf8')
      const treeFiles = argList('--tree-files')
      const sdk = await loadSdk(sdkBase)
      const r = verifyExtensionManifestWithSdk({
        sdkModule: sdk,
        manifestJson,
        expectVersion: argValue('--expect-version'),
        expectId: argValue('--expect-id') ?? 'ocrc',
        treeFiles: treeFiles.length > 0 ? treeFiles : undefined,
      })
      printAndExit(r)
      break
    }
    case 'notes': {
      const md = readFileSync(argValue('--changelog'), 'utf8')
      const body = extractChangelogSection(md, argValue('--version'))
      if (!body) {
        console.error(`notes: CHANGELOG.md has no non-empty '## ${argValue('--version')}' section`)
        process.exit(1)
      }
      writeFileSync(argValue('--out'), `${body}\n`)
      process.stdout.write(`notes: extracted ${body.length} chars for ${argValue('--version')}\n`)
      break
    }
    case 'plan': {
      const version = argValue('--version')
      const packageName = argValue('--package')
      const repo = argValue('--repo')
      const tag = argValue('--tag')
      const expectS = argValue('--expect-s')
      const mode = argValue('--mode') ?? 'production'
      if (mode !== 'production' && mode !== 'smoke') {
        console.error(`plan: unknown mode ${JSON.stringify(mode)}`)
        process.exit(2)
      }
      const ours = { npmDigest: argValue('--npm-digest'), zipDigest: argValue('--zip-digest'), candidateVersion: version }
      // the mirror ref is mapped to a literal in code per the verified mode (no free refs): production → #ocrc, smoke → ocrc-guard-smoke
      const mirrorRef = mirrorRefFor(mode)
      const npm = mode === 'production' ? await npmRegistryState(version, packageName) : { present: null, digest: null, reason: 'not an isolation condition' }
      const fixed = mode === 'production' ? await releaseAssetState(repo, tag, 'ocrc.zip', token) : { present: null, digest: null, reason: 'not an isolation condition' }
      // the sidecar is reconciled separately: when present it must name the bare ocrc.zip and record the hash of our verified candidate
      const sidecarAsset = mode === 'production' ? await releaseAssetTextState(repo, tag, 'ocrc.zip.sha256', token) : { present: null, text: null, digest: null, reason: 'not an isolation condition' }
      const sidecar = { present: sidecarAsset.present, verified: null }
      if (sidecarAsset.text != null && ours.zipDigest != null) {
        sidecar.verified = verifySha256Sidecar(sidecarAsset.text, { expectedSha: ours.zipDigest, expectedName: 'ocrc.zip' }).ok
      }
      // release source verification: the candidate tag must exist and dereference to the approved S (an existing Release matched against tag/S)
      const source = await releaseSourceState(repo, tag, expectS, token)
      const sourceJudge = judgeReleaseSource(source)
      // mirror state: production checks the production #ocrc mirror (same-version-different-
      // tree / broken tree / newer version are public failures; only same version same tree
      // skips the mirror write); smoke checks the isolation target (absent/broken/different
      // tree or version → push proving a real non-fast-forward update; same tree → skip,
      // read-only re-verification; unknown → refuse). The production mirror version / npm /
      // fixed Release / latest are not smoke clearance conditions.
      const mirrorManifest = await mirrorManifestState(repo, mirrorRef, token)
      const mirrorTree = await mirrorTreeState(repo, expectS, mirrorRef, token)
      const mirror = {
        state: mirrorManifest.state,
        version: mirrorManifest.version,
        treeKnown: mirrorTree.known === true,
        treeEqual: mirrorTree.equal ?? null,
      }
      let plan
      if (mode === 'smoke') {
        const smokeJudge = judgeSmokeMirrorState(mirrorManifest, mirrorTree)
        const smokeReasons = [...sourceJudge.reasons, ...smokeJudge.reasons]
        plan = { ok: sourceJudge.ok && smokeJudge.ok, steps: [{ target: 'mirror', action: smokeJudge.action, reason: smokeJudge.reasons[0] ?? 'isolated mirror' }], aborts: smokeReasons, npmBlocked: false }
        printAndExit({
          ok: plan.ok,
          mode,
          steps: plan.steps,
          aborts: plan.aborts,
          releaseSource: source,
          mirror: { ref: mirrorRef, ...mirror, tree: mirrorTree, manifestReason: mirrorManifest.reason },
        })
        break
      }
      plan = planWriteSteps(
        {
          npm: { present: npm.present, digest: npm.digest },
          fixedZip: { present: fixed.present, digest: fixed.digest },
          fixedSidecar: sidecar,
          mirror,
        },
        ours,
      )
      const reasons = [...plan.aborts, ...sourceJudge.reasons]
      printAndExit({
        ok: plan.ok && sourceJudge.ok,
        mode,
        steps: plan.steps,
        aborts: reasons,
        npm,
        fixedZip: fixed,
        fixedSidecar: { ...sidecar, asset: sidecarAsset },
        releaseSource: source,
        mirror: { ...mirror, tree: mirrorTree, manifestReason: mirrorManifest.reason },
      })
      break
    }
    case 'artifact-decision': {
      const repo = argValue('--repo')
      const runId = argValue('--run-id')
      const attempt = argValue('--attempt')
      const name = argValue('--name')
      if (typeof name !== 'string' || name.length === 0) {
        printAndExit({ ok: false, reuse: false, action: 'fail', reasons: ['--name is required: the decision must be scoped to one exact artifact name'], artifact: null })
      }
      try {
        const doc = await fetchJson(
          `https://api.github.com/repos/${repo}/actions/runs/${runId}/artifacts?name=${encodeURIComponent(name)}&per_page=100`,
          { headers: ghHeaders(token, 'application/vnd.github+json') },
          'run artifacts',
        )
        // validate strictly before any default or normalization (validateArtifactListing):
        // exact name, unique positive integer ids, explicit expired (missing = unknown =
        // refuse), complete total/pagination. Invalid responses, truncation, and unexpected
        // names all stop here — never entering a permissive reuse path; the remaining cells
        // (missing / all-expired / duplicate) are then decided by the matrix, also without
        // falling back to pack.
        const { artifacts, reasons } = validateArtifactListing(doc, name)
        if (reasons.length > 0) {
          printAndExit({ ok: false, reuse: false, action: 'fail', reasons, artifact: null })
        }
        const decision = planArtifactReuse({ attempt: Number(attempt), artifacts })
        printAndExit({ ok: decision.action !== 'fail', reuse: decision.reuse, action: decision.action, reasons: decision.reasons, artifact: decision.artifact })
      } catch (e) {
        printAndExit({
          ok: false,
          reuse: false,
          action: 'fail',
          reasons: [`artifact listing unavailable (API error: ${e?.message ?? e}) — refusing to build or reuse`],
          artifact: null,
        })
      }
      break
    }
    case 'verify-mirror-root': {
      // --root points at a directory laid out as a mirror root (package.json + panel/ +
      // status/ + service/); the trusted script path is given absolutely by the caller;
      // when the SDK is available, parse-level verification runs (panel.id/version/three entries).
      const root = argValue('--root')
      const files = {}
      const manifestPath = join(root, 'package.json')
      if (!existsSync(manifestPath)) {
        printAndExit({ ok: false, reasons: [`mirror root: package.json missing under ${root}`] })
        break
      }
      files['package.json'] = readFileSync(manifestPath, 'utf8')
      for (const rel of MIRROR_REQUIRED_ENTRIES) {
        const p = join(root, rel)
        if (existsSync(p)) files[rel] = readFileSync(p, 'utf8')
      }
      const expectId = argValue('--expect-id') ?? 'ocrc'
      const expectVersion = argValue('--expect-version')
      const r = readMirrorRootManifest(files, { expectVersion, expectId })
      // SDK parse (with --sdk-base): the same verifier as the build job; entries carry no prefix on the mirror root tree
      let sdk = null
      const sdkBase = argValue('--sdk-base')
      if (sdkBase) {
        try {
          sdk = await loadSdk(sdkBase)
        } catch (e) {
          r.ok = false
          r.reasons.push(`sdk: unavailable (${e?.message ?? e})`)
        }
      }
      if (sdk) {
        const sdkCheck = verifyExtensionManifestWithSdk({
          sdkModule: sdk,
          manifestJson: files['package.json'],
          expectVersion,
          expectId,
          treeFiles: Object.keys(files),
          treePrefix: '',
        })
        if (!sdkCheck.ok) {
          r.ok = false
          r.reasons.push(...sdkCheck.reasons)
        }
      }
      const discovery = oldVersionUpdateDiscovery({
        installedVersion: argValue('--installed-version'),
        mirrorName: r.name ?? '',
        mirrorVersion: r.version,
        expectId,
      })
      printAndExit({ ...r, discovery })
      break
    }
    case 'six-point': {
      const root = argValue('--root')
      const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
      const rp = read(`${root}/package.json`)
      const rl = read(`${root}/package-lock.json`)
      const ep = read(`${root}/extensions/ocrc/package.json`)
      const el = read(`${root}/extensions/ocrc/package-lock.json`)
      const r = checkVersionSync({
        rootPkg: rp.version ?? null,
        rootLock: rl.version ?? null,
        rootLockPkg: rl.packages?.['']?.version ?? null,
        extPkg: ep.version ?? null,
        extLock: el.version ?? null,
        extLockPkg: el.packages?.['']?.version ?? null,
      })
      const want = argValue('--expect-version')
      if (r.ok && want && r.version !== want) {
        r.ok = false
        r.reasons.push(`six-point sync: version ${r.version} != expected ${want}`)
      }
      printAndExit(r)
      break
    }
    case 'summarize': {
      const dir = argValue('--dir')
      const tgz = argValue('--tgz')
      const zip = argValue('--zip')
      const digest = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
      const summary = {
        tag: argValue('--tag'),
        version: argValue('--version'),
        s: argValue('--s'),
        d: argValue('--d'),
        runId: argValue('--run-id'),
        runAttempt: argValue('--run-attempt'),
        npmSha256: digest(`${dir}/${tgz}`),
        zipSha256: digest(`${dir}/${zip}`),
        npmFile: tgz,
        zipFile: zip,
      }
      const out = outPath()
      if (!out) {
        console.error('summarize: --out required')
        process.exit(2)
      }
      writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`)
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
      break
    }
    case 'reverify': {
      const summary = JSON.parse(readFileSync(argValue('--summary'), 'utf8'))
      const digest = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
      const reasons = []
      const npmSha = digest(argValue('--tgz'))
      const zipSha = digest(argValue('--zip'))
      if (npmSha !== summary.npmSha256) reasons.push(`reverify: tarball sha256 ${npmSha} != summary ${summary.npmSha256}`)
      if (zipSha !== summary.zipSha256) reasons.push(`reverify: zip sha256 ${zipSha} != summary ${summary.zipSha256}`)
      for (const [argKey, sumKey, label] of [
        ['--expect-tag', 'tag', 'tag'],
        ['--expect-version', 'version', 'version'],
        ['--expect-s', 's', 'S'],
        ['--expect-d', 'd', 'D'],
        ['--expect-run-id', 'runId', 'run id'],
        ['--expect-attempt', 'runAttempt', 'original attempt'],
      ]) {
        const want = argValue(argKey)
        if (want && summary[sumKey] !== want) reasons.push(`reverify: summary ${label} ${JSON.stringify(summary[sumKey])} != expected ${JSON.stringify(want)}`)
      }
      // sidecar: a supplied path must exist and pass (bare file name + hash matching the
      // zip); missing is a failure with no silent skip — on a resumed run, a missing
      // sidecar means the original record is unverifiable.
      const sidecarPath = argValue('--sidecar')
      let sidecar = null
      if (sidecarPath) {
        if (!existsSync(sidecarPath)) {
          sidecar = { ok: false, reasons: ['sidecar missing — the original checksum record cannot be verified'] }
          reasons.push('reverify: sidecar missing — the original checksum record cannot be verified')
        } else {
          const zipName = String(summary.zipFile ?? 'ocrc.zip').split('/').pop()
          sidecar = verifySha256Sidecar(readFileSync(sidecarPath, 'utf8'), { expectedSha: summary.zipSha256, expectedName: zipName })
          if (!sidecar.ok) reasons.push(...sidecar.reasons.map((r) => `reverify: ${r}`))
        }
      }
      printAndExit({ ok: reasons.length === 0, reasons, npmSha, zipSha, sidecar })
      break
    }
    case 'readback': {
      const repo = argValue('--repo')
      const tag = argValue('--tag')
      const version = argValue('--version')
      const wantNpm = argValue('--npm-sha')
      const wantZip = argValue('--zip-sha')
      const packageName = argValue('--package')
      const statuses = []
      const item = (name, ok, detail) => {
        statuses.push({ name, ok, detail })
      }
      const npm = await npmRegistryState(version, packageName)
      item(
        'npm tarball',
        npm.present === true && npm.digest != null && npm.digest === wantNpm,
        `registry digest ${npm.digest ?? 'unknown'} want ${wantNpm} (${npm.reason})`,
      )
      const fixed = await releaseAssetState(repo, tag, 'ocrc.zip', token)
      item(
        'fixed zip',
        fixed.present === true && fixed.digest != null && fixed.digest === wantZip,
        `release ${tag} digest ${fixed.digest ?? 'unknown'} want ${wantZip} (${fixed.reason})`,
      )
      const fixedSidecar = await releaseAssetTextState(repo, tag, 'ocrc.zip.sha256', token)
      const fixedSidecarCheck = fixedSidecar.text != null
        ? verifySha256Sidecar(fixedSidecar.text, { expectedSha: wantZip, expectedName: 'ocrc.zip' })
        : { ok: false, reasons: [`sidecar asset state: ${fixedSidecar.reason}`] }
      item(
        'fixed zip sidecar',
        fixedSidecar.present === true && fixedSidecarCheck.ok,
        `release ${tag} ocrc.zip.sha256 ${fixedSidecarCheck.ok ? 'verified' : `FAIL (${(fixedSidecarCheck.reasons ?? []).join('; ') || fixedSidecar.reason})`}`,
      )
      const latest = await releaseAssetState(repo, 'ocrc-latest', 'ocrc.zip', token)
      item(
        'latest zip',
        latest.present === true && latest.digest != null && latest.digest === wantZip,
        `ocrc-latest digest ${latest.digest ?? 'unknown'} want ${wantZip} (${latest.reason})`,
      )
      const latestSidecar = await releaseAssetTextState(repo, 'ocrc-latest', 'ocrc.zip.sha256', token)
      const latestSidecarCheck = latestSidecar.text != null
        ? verifySha256Sidecar(latestSidecar.text, { expectedSha: wantZip, expectedName: 'ocrc.zip' })
        : { ok: false, reasons: [`sidecar asset state: ${latestSidecar.reason}`] }
      item(
        'latest zip sidecar',
        latestSidecar.present === true && latestSidecarCheck.ok,
        `ocrc-latest ocrc.zip.sha256 ${latestSidecarCheck.ok ? 'verified' : `FAIL (${(latestSidecarCheck.reasons ?? []).join('; ') || latestSidecar.reason})`}`,
      )
      const mirror = await mirrorManifestState(repo, 'refs/heads/ocrc', token)
      item(
        'mirror root manifest',
        mirror.state === 'published' && mirror.version === version && mirror.name === (argValue('--expect-id') ?? 'ocrc'),
        `refs/heads/ocrc root version ${mirror.version ?? 'unknown'} want ${version} (${mirror.reason})`,
      )
      // mirror tree identity: the root tree of the mirror branch head commit must equal the subtree tree object of S:extensions/ocrc
      const treeState = await mirrorTreeState(repo, argValue('--s'), 'refs/heads/ocrc', token)
      const expectTree = argValue('--expect-tree')
      let treeOk = treeState.known === true && treeState.equal === true
      const treeDetailParts = [`known=${treeState.known}`, `source=${treeState.sourceTree ?? 'unknown'}`, `mirror=${treeState.mirrorTree ?? 'unknown'} (${treeState.reason})`]
      if (expectTree) {
        const matchesClaim = treeState.sourceTree === expectTree
        treeOk = treeOk && matchesClaim
        treeDetailParts.push(`claimed=${expectTree} ${matchesClaim ? 'matches' : 'MISMATCH'}`)
      }
      item('mirror tree identity (S:extensions/ocrc)', treeOk, treeDetailParts.join(' '))
      // old-client baseline: parsed independently from Release tags (candidate excluded); an advanced mirror never impersonates an old version
      const baseline = await previousReleaseVersion(repo, version)
      const discovery = oldVersionUpdateDiscovery({
        installedVersion: baseline.known ? baseline.version : null,
        mirrorName: mirror.name ?? '',
        mirrorVersion: mirror.version,
        expectId: argValue('--expect-id') ?? 'ocrc',
      })
      const discoveryOk = baseline.known && discovery.available
      item(
        'old-version discovery',
        discoveryOk,
        baseline.known
          ? `baseline ${baseline.version ?? '(no previous release)'} → ${discovery.reason}`
          : `old-client baseline unknown — refusing honestly (${baseline.reason})`,
      )
      const agg = aggregateReadback(statuses)
      const summary = { ok: agg.ok, summary: agg.summary, statuses }
      const out = outPath()
      if (out) writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`)
      for (const s of statuses) process.stdout.write(`${s.ok ? 'PASS' : 'FAIL'} ${s.name}: ${s.detail}\n`)
      process.stdout.write(`PUBLIC READBACK: ${agg.summary}\n`)
      if (!agg.ok) process.exit(1)
      break
    }
    default:
      console.error(`unknown subcommand ${JSON.stringify(cmd)}`)
      console.error('subcommands: verify-tarball verify-zip zip-payload-dirs verify-manifest-sdk notes six-point summarize reverify plan verify-mirror-root readback')
      process.exit(2)
  }
}

const invokedAsMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedAsMain) {
  main().catch((e) => {
    console.error(`artifacts: ${e?.stack ?? e}`)
    process.exit(2)
  })
}
