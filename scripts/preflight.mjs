#!/usr/bin/env node
/**
 * Pre-commit self-check: run locally everything CI would reject.
 *
 *   npm run preflight
 *
 * Why it exists: the extension's installed artifacts are committed to the
 * repository (`panel/` `status/` `service/`, for install-without-build), so a
 * `src/` change without a rebuild turns CI's "Extension dist consistency" red
 * (most easily missed when the shared `guest.css` layer is synced into another
 * extension). The steps and their order are fixed here:
 *
 *   0. Disk headroom and a probe write (build/test outputs land on the volume
 *      this repo lives on; once it fills up, every later step dies with ENOSPC —
 *      refuse below 2 GiB free or on a failed probe write)
 *   1. lint (biome, errors only), doc links, rebuild the ocrc extension
 *   2. three typechecks (cli / test tree / ocrc extension)
 *   3. cli tests + coverage floor, ocrc extension tests
 *   4. guest bundle invariants (no process.env / theme bridge / no window.prompt)
 *   5. style token gate
 *   6. OSS hygiene gate: scan findings must equal the checked-in baseline
 *      (scripts/oss-hygiene-baseline.json) exactly
 *   7. rebuild artifacts and stage them (consistency is enforced by CI on a clean checkout)
 */
import { execSync } from 'node:child_process'
import { statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const steps = [
  // Build/test outputs land on the volume the repo lives on; a full disk makes
  // every later step fail with ENOSPC — probe headroom and writability before
  // anything runs.
  ['Disk headroom and writability (build/test landing volume)', () => {
    const { bavail, bsize } = statfsSync(root)
    const freeGiB = (bavail * bsize) / 2 ** 30
    if (freeGiB < 2) throw new Error(`disk headroom ${freeGiB.toFixed(1)} GiB < 2 GiB floor`)
    const probe = join(root, '.preflight-disk-probe.tmp')
    writeFileSync(probe, 'ocrc preflight probe write')
    unlinkSync(probe)
    process.stdout.write(`  headroom ${freeGiB.toFixed(1)} GiB, probe write OK\n`)
  }],
  // Lint first: CI runs it as its own step right after install, so local
  // preflight must mirror that gate — lint errors must not pass here when CI
  // would reject them.
  ['Lint (biome, errors only)', 'npm run lint'],
  ['Doc links', 'npm run check:links'],
  ['Rebuild ocrc extension', 'npm --prefix extensions/ocrc run build'],
  ['Typecheck (cli)', 'npm run typecheck'],
  ['Typecheck (test tree)', 'npm run typecheck:tests'],
  ['Typecheck (ocrc extension)', 'npm --prefix extensions/ocrc run typecheck'],
  ['Tests (cli)', 'npm test'],
  ['Release gate logic (node --test)', 'node --test tests/release/ocrc-release.test.mjs'],
  ['Coverage floor (cli)', 'npm run test:coverage && npm run check:coverage'],
  ['Tests (ocrc extension)', 'npm --prefix extensions/ocrc test'],
  ['Guest bundle invariants', 'node scripts/check-guest-bundles.mjs'],
  ['Style token gate', 'node scripts/check-style-tokens.mjs'],
  [
    'OSS hygiene gate (findings must equal the checked-in baseline exactly)',
    // Hard publication gate: private material and internal process traces are
    // scanned count-only; the only tolerated findings are the entries in the
    // checked-in baseline (generated registry metadata and verified
    // library-level false positives). A new finding fails here, and so does
    // a baseline entry whose finding disappeared — update the baseline file
    // in the same change that made it stale.
    'node scripts/check-oss-hygiene.mjs --baseline scripts/oss-hygiene-baseline.json',
  ],
  [
    'Rebuild artifacts and stage',
    // CI runs `git diff --exit-code` on a clean checkout: that is equivalent to
    // "the committed artifacts == a fresh rebuild". A local run cannot prove that
    // before committing ("forgot to rebuild" and "not yet committed" look the same),
    // so this step only guarantees the build results are staged and lists them;
    // consistency is backed up by CI and by re-running preflight after the commit.
    // Implemented in JS instead of a shell pipe assembling a "to stage:" prefix:
    // execSync uses cmd.exe on Windows, which has neither sed nor true, so the
    // piped form would fail outright.
    () => {
      const dirs = 'extensions/ocrc/panel extensions/ocrc/status extensions/ocrc/service'
      try {
        execSync(`git add -- ${dirs}`, { cwd: root, stdio: 'inherit' })
      } catch {
        return // same semantics as `|| true`: this step does not block (CI's dist-consistency check is the gate)
      }
      try {
        const out = execSync(`git diff --cached --name-only -- ${dirs}`, { cwd: root, encoding: 'utf8' })
        for (const line of out.split('\n')) {
          if (line) process.stdout.write(`  to stage: ${line}\n`)
        }
      } catch { /* a listing failure does not block either */ }
    },
  ],
]

let failed = 0
for (const [label, cmd] of steps) {
  process.stdout.write(`\n▶ ${label}\n`)
  try {
    if (typeof cmd === 'function') cmd()
    else execSync(cmd, { cwd: root, stdio: 'inherit' })
  } catch {
    failed++
    process.stdout.write(`✗ ${label}\n`)
  }
}

process.stdout.write(failed ? `\n${failed} step(s) failed\n` : '\nall steps passed (ready to commit)\n')
process.exit(failed ? 1 : 0)
