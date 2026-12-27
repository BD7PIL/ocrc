/** Small helpers shared across the remote-instance layer.
 *
 * Kept separate so the instance manager (which is bundled into the
 * openchamber extension service) does not pull in the whole bridge just
 * for a version parser and a backoff curve.
 */

export function parseGlibcVersion(firstLine: string | undefined): string | undefined {
  const m = firstLine?.match(/(\d+\.\d+)/)
  return m?.[1]
}

/** Exponential respawn backoff: 2s → 4s → 8s … capped at 60s. */
export function nextRetryDelay(attempt: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, attempt - 1))
}

/** Semantic comparison of `1.2.3[-prerelease]`: -1/0/1.
 *  Why it lives in this leaf module: app-pack-registry (channel comparison)
 *  and remote-instance-push (version slot comparison) both need it, and the
 *  latter is imported by the former — putting it in registry would make a
 *  cycle.
 *
 *  Major/minor/patch compared position by position (unparseable segments count
 *  as 0 — callers only pass already-validated version strings; what this
 *  defends against is `1.0.0-beta`'s trailing segment producing NaN in Number,
 *  which made the comparison drift with the implementation: the old
 *  implementation always judged prerelease "greater", sorting -beta above the
 *  release). When the numeric segments are all equal, semver rules finish the
 *  job: **the side with a prerelease is smaller**, prerelease identifiers
 *  compared one by one (numeric identifiers numerically, numbers < non-
 *  numbers); build metadata (`+…`) does not participate. */
export function compareSemver(a: string, b: string): number {
  const toSegs = (v: string): { core: number[]; pre: string[] | null } => {
    const noBuild = v.trim().split('+')[0] ?? ''
    const dash = noBuild.indexOf('-')
    const corePart = dash === -1 ? noBuild : noBuild.slice(0, dash)
    const prePart = dash === -1 ? null : noBuild.slice(dash + 1)
    const core = [0, 1, 2].map((i) => {
      const n = Number(corePart.split('.')[i])
      return Number.isFinite(n) ? n : 0
    })
    return { core, pre: prePart === null ? null : prePart.split('.') }
  }
  const pa = toSegs(a)
  const pb = toSegs(b)
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i]! < pb.core[i]! ? -1 : 1
  }
  if (pa.pre === null && pb.pre === null) return 0
  if (pa.pre !== null && pb.pre === null) return -1
  if (pa.pre === null && pb.pre !== null) return 1
  const xa = pa.pre!
  const xb = pb.pre!
  for (let i = 0; i < Math.max(xa.length, xb.length); i += 1) {
    const ia = xa[i]
    const ib = xb[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    const na = /^\d+$/.test(ia)
    const nb = /^\d+$/.test(ib)
    if (na && nb) {
      const va = Number(ia)
      const vb = Number(ib)
      if (va !== vb) return va < vb ? -1 : 1
    } else if (na !== nb) {
      return na ? -1 : 1
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}
