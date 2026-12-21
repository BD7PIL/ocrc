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

/** `1.2.3` 语义比较：-1/0/1（解析失败按 0，调用方只对已过版本串校验的值用）。
 *  正主在这里（叶子模块）：app-pack-registry（渠道比较）与 remote-instance-push
 *  （计划 §2.4 的版本槽位比较）都要用，而后者被前者 import——放 registry 会成环。 */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1
  }
  return 0
}
