import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { ocrcHome } from '../../../../src/utils/paths.js'

/**
 * Park the process CWD off the package root, before anything else runs.
 *
 * The panel host spawns this service with `cwd: packageRoot` (its
 * `guests/service.ts`), and an update swaps a fresh checkout in by RENAMING
 * the installed checkout directory aside and renaming the new one into place
 * (its `guests/checkout-swap.ts`). On Windows a directory that any process
 * holds as its CWD cannot be renamed, so a service running across an update
 * made the swap fail with "cannot replace the installed files" — and the
 * update flow's stop-then-swap window races the panel's status polls, which
 * re-spawn the service mid-update and re-take the lock.
 *
 * Parking the CWD elsewhere makes the rename succeed even under a running
 * service: the in-memory code keeps serving until its next spawn picks up
 * the new checkout.
 *
 * Preferred target: the ocrc data root (`~/.ocrc`, created when missing);
 * last-resort fallback: the user's home directory. Never throws — the CWD is
 * a robustness concern, never worth failing service startup over.
 */
export function parkProcessCwd(): void {
  const preferred = ocrcHome()
  const candidates = [preferred, homedir()]
  for (const dir of candidates) {
    try {
      if (dir === preferred) mkdirSync(dir, { recursive: true })
      process.chdir(dir)
      return
    } catch {
      // Unusable target — fall through to the next candidate. Staying on the
      // spawned CWD is the pre-fix behavior and still works; updates just
      // keep racing the service's lock.
    }
  }
}
