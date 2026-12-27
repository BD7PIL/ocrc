import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compareSemver } from './remote-common.js'
import { appPackManifestUrl, appPackName, appPackPath, parseAppPackManifest, type AppPackTier } from './remote-instance-push.js'

/**
 * Channel-based discovery of the latest release: the upgrade target is the
 * newest pack **published on our own supply channel**, no longer the build-time
 * constant in code. "Latest" only counts an `ocrc-openchamber-pack-<semver>`
 * release with all seven core assets present — the seven the detect gate in
 * the release workflow defines. An incomplete release is not an installable
 * version and must never be recommended as "latest".
 *
 * Failures must be honest: no network / rate limited / no releases all return
 * `{ok:false, error}`, presented as-is by the caller — never a guessed version.
 */

export interface PublishedPack {
  version: string
  tag: string
}

const PACK_TAG = /^ocrc-openchamber-pack-(\d+\.\d+\.\d+)$/
const TIERS: AppPackTier[] = ['modern', 'legacy-glibc217']
/** The 7 core assets a complete pack release carries (the release workflow's
 *  asset gate). Note the per-tier json is `<stem>.json` (**without** `.tar.gz`)
 *  — that is exactly how the workflow's expected() writes it; never derive the
 *  suffix straight from the tar name. */
export function packReleaseAssets(version: string): string[] {
  const out: string[] = []
  for (const tier of TIERS) {
    const tar = appPackName(version, tier)
    const stem = tar.replace(/\.tar\.gz$/, '')
    out.push(tar, `${tar}.sha512`, `${stem}.json`)
  }
  out.push('ocrc-openchamber-pack-manifest.json')
  return out
}

/** `1.2.3` semver comparison: the real implementation lives in remote-common
 *  (a leaf module); it is re-exported here on the original path so the
 *  remote-instance/index and existing tests keep their import paths. */
export { compareSemver } from './remote-common.js'

/** Pure: GitHub releases API JSON → ascending list of complete packs. */
export function parsePackReleases(raw: unknown): PublishedPack[] {
  if (!Array.isArray(raw)) return []
  const found: PublishedPack[] = []
  for (const rel of raw as Array<{ tag_name?: unknown; assets?: unknown }>) {
    const tag = rel?.tag_name
    if (typeof tag !== 'string') continue
    const m = PACK_TAG.exec(tag)
    if (!m) continue
    const assets = Array.isArray(rel.assets)
      ? (rel.assets as Array<{ name?: unknown }>).map((a) => a?.name).filter((n): n is string => typeof n === 'string')
      : []
    const need = packReleaseAssets(m[1]!)
    if (!need.every((n) => assets.includes(n))) continue
    found.push({ version: m[1]!, tag })
  }
  return found.sort((a, b) => compareSemver(a.version, b.version))
}

export type LatestPackResult = { ok: true; pack: PublishedPack } | { ok: false; error: string }

/** Latest engine (opencode) on the channel: openchamber is probed from the
 *  channel, so is the engine — the pin cannot be hand-edited on every upgrade.
 *  Source = the npm registry's dist-tags.latest, the same package bin-cache
 *  fetches (@opencode/cli-<target>). Failures honestly return an error. */
export type LatestEngineResult = { ok: true; version: string } | { ok: false; error: string }

let engineCache: { at: number; value: LatestEngineResult } | undefined

export async function latestEngineVersion(
  opts: { fetchImpl?: typeof fetch; now?: () => number; bust?: boolean; ttlMs?: number; npmTarget?: string } = {},
): Promise<LatestEngineResult> {
  const now = opts.now?.() ?? Date.now()
  if (!opts.bust && !opts.fetchImpl && engineCache && now - engineCache.at < (opts.ttlMs ?? CACHE_TTL_MS)) return engineCache.value
  const target = opts.npmTarget ?? 'linux-x64'
  const registry = (process.env.OCRC_NPM_REGISTRY ?? 'https://registry.npmjs.org').replace(/\/+$/, '')
  let value: LatestEngineResult
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${registry}/${encodeURIComponent(`@opencode/cli-${target}`)}`, {
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/vnd.npm.install-v1+json, application/json' },
    })
    if (!res.ok) throw new Error(`registry HTTP ${res.status}`)
    const meta = (await res.json()) as { 'dist-tags'?: Record<string, string> }
    const latest = meta['dist-tags']?.latest
    if (!latest || !/^\d+\.\d+\.\d+/.test(latest)) throw new Error('registry metadata has no usable latest engine')
    value = { ok: true, version: latest.split('-')[0]! }
  } catch (err) {
    value = { ok: false, error: (err as Error).message }
  }
  if (!opts.fetchImpl) engineCache = { at: now, value }
  return value
}

/** The engine target for an upgrade = max(candidates), **never downgrade**:
 *  when the channel cannot be reached or is older than installed, keep the
 *  status quo. Candidates come from the caller (installed pin, effective pin,
 *  channel latest). */
export function decideEngineTarget(o: { current?: string; latest?: string }): string | undefined {
  const valid = [o.current, o.latest].filter((v): v is string => !!v && /^\d+\.\d+\.\d+$/.test(v))
  if (!valid.length) return undefined
  return valid.sort(compareSemver)[valid.length - 1]
}

/** The orchestration skeleton of an upgrade: merges the app decision and the
 *  engine follow-up into "what this run will do". Key constraint: **an app
 *  no-op must not short-circuit the engine follow-up** — it was observed live
 *  that an app already at the channel's latest got an early "already on this
 *  version" return while its engine was behind (an engine version the app
 *  version's own gate refuses), so noop with a behind engine produces
 *  engine-only. The decision is consumed as a structural shape (compatible with
 *  remote-instance's UpgradeDecision, no type dependency — that module is a
 *  leaf and a reverse import would be a cycle). */
export type UpgradeRun =
  | { kind: 'refuse'; to: string; detail: string }
  | { kind: 'noop'; to: string; detail: string }
  /** The app is already at the target version but the engine is behind the
   *  channel → engine only (with apply force:false, a same-version app reports
   *  "already in place"). */
  | { kind: 'engine-only'; to: string; engineTo: string }
  | { kind: 'app'; to: string }
  | { kind: 'app+engine'; to: string; engineTo: string }

export function planUpgradeRun(o: {
  decision: { action: 'upgrade' | 'noop' | 'refuse'; to: string; detail?: string }
  /** The engine pin installed per the store (undefined = this host never had an engine). */
  engineCurrent?: string
  /** The effective fallback pin (OCRC_V2_PIN / control-machine follow / the
   *  constant — resolveEnginePin's product). */
  enginePin: string
  /** npm channel latest; omitted when the probe failed (decideEngineTarget
   *  keeps current). */
  engineLatest?: string
}): UpgradeRun {
  const d = o.decision
  if (d.action === 'refuse') return { kind: 'refuse', to: d.to, detail: d.detail ?? 'upgrade refused' }
  const engineTo = decideEngineTarget({ current: o.engineCurrent ?? o.enginePin, latest: o.engineLatest })
  const engineBehind = !!engineTo && engineTo !== o.engineCurrent
  if (d.action === 'noop') {
    if (!engineBehind) return { kind: 'noop', to: d.to, detail: d.detail ?? `already on this version: ${d.to}` }
    return { kind: 'engine-only', to: d.to, engineTo: engineTo! }
  }
  return engineBehind ? { kind: 'app+engine', to: d.to, engineTo: engineTo! } : { kind: 'app', to: d.to }
}

let cache: { at: number; value: LatestPackResult } | undefined
const CACHE_TTL_MS = 60_000

/**
 * The newest complete (all-assets-present) pack on the channel. 60s in-process
 * cache; injecting `fetchImpl` (tests) or `bust: true` bypasses it. Never
 * throws — failure is `{ok:false, error}`.
 */
export async function latestPublishedPack(
  opts: { fetchImpl?: typeof fetch; now?: () => number; bust?: boolean; ttlMs?: number } = {},
): Promise<LatestPackResult> {
  const now = opts.now?.() ?? Date.now()
  if (!opts.bust && !opts.fetchImpl && cache && now - cache.at < (opts.ttlMs ?? CACHE_TTL_MS)) return cache.value
  const api = (process.env.OCRC_PACK_API_BASE ?? 'https://api.github.com/repos/BD7PIL/ocrc').replace(/\/+$/, '')
  let value: LatestPackResult
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${api}/releases?per_page=100`, {
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/vnd.github+json' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const packs = parsePackReleases(await res.json())
    if (!packs.length) throw new Error('no complete ocrc-openchamber-pack release on the channel')
    value = { ok: true, pack: packs[packs.length - 1]! }
  } catch (err) {
    value = { ok: false, error: (err as Error).message }
  }
  if (!opts.fetchImpl) cache = { at: now, value }
  return value
}

/**
 * Can `<version>`'s pack be installed right now: the local cache has a verified
 * copy / the `OCRC_PACK_DIR` mirror directory has it / the release manifest is
 * fetchable and contains either tier. An honest gate before an upgrade — with
 * no package it says so, it never silently degrades to a control-side
 * cross-install (upgrade is a "upgrade to X" user action, so what it delivers
 * must be X's pack).
 */
export async function packReleaseAvailable(
  version: string,
  opts: { fetchImpl?: typeof fetch; packDir?: string } = {},
): Promise<boolean> {
  for (const dir of [opts.packDir, process.env.OCRC_PACK_DIR].filter((d): d is string => !!d?.trim())) {
    for (const tier of TIERS) {
      if (existsSync(join(dir, appPackName(version, tier)))) return true
    }
  }
  for (const tier of TIERS) {
    const file = appPackPath(version, tier)
    if (existsSync(file) && existsSync(`${file}.sha512`)) return true
  }
  try {
    const url = appPackManifestUrl(version)
    const res = await (opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return false
    const raw: unknown = await res.json()
    for (const tier of TIERS) {
      if (parseAppPackManifest(raw, tier)) return true
    }
    return false
  } catch {
    return false
  }
}
