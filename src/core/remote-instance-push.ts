/**
 * P2 — offline provisioning for remote instances (dev plan §4 P2).
 *
 * The controlled host has **no public egress** (R6), and openchamber's own
 * desktop `managed` install runs `npm install` on the far side — 142 registry
 * calls that can only fail there. So the control side prepares
 * everything and pushes bytes:
 *
 *   prepare (control)  →  npm -g --prefix <cache>/tree --os=linux … @openchamber/web
 *                         tar czf payload → sha512
 *   push (ssh stdin)   →  cat > staging ; sha check ; untar ; atomic rename into place
 *   verify (remote)    →  <runtime node> <prefix>/lib/node_modules/@openchamber/web/bin/cli.js --version
 *
 * Two invariants this module exists to keep:
 *   · **Nothing on the remote touches the network.** Every remote-side script is
 *     asserted against `assertOfflineSafe` before it is sent, so "works offline"
 *     is a property of the bytes, not a hope; the acceptance script then runs the
 *     same path under a poisoned proxy env for a live proof.
 *   · **The landing is atomic and never silent.** Payload unpacks into
 *     `~/.ocrc/remote/.staging/<artifact>` (same filesystem as the target), the
 *     whole prefix is swapped with `mv`, and the old tree is kept as
 *     `<prefix>.ocrc-bak` — the same no-silent-overwrite rule as syncDirectory.
 *
 * The pure half (argv builders, remote scripts, the offline assertion) is
 * unit-tested in `tests/unit/remote-instance-push.test.ts`; the IO half is
 * exercised end-to-end by `scripts/accept-remote-instance.sh`.
 */

import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import {
  copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, win32 as win32Path } from 'node:path'
import { createLogger } from '../utils/logger.js'
import { binCacheRoot, cacheArtifact, extractBinary, npmTargetFor, resolveV2Pin } from './bin-cache.js'
import { compareSemver } from './remote-common.js'
import { askpassEnv } from './ssh-askpass.js'
import {
  APP_CLI_REL, DEFAULT_ENGINE_PIN, NODE_RUNTIME, buildSshExecArgs, hostKeyFailureHint, instancePaths, isSupportedEngineVersion, type SshTargetRef,
} from './remote-instance.js'

const log = createLogger('remote-instance-push')

export const APP_PACKAGE = '@openchamber/web'

// ── cache layout (control side) ───────────────────────────────────────────────

/** `<OCRC_HOME>/bin-cache/remote-app/<version>/` — the prepared tree + payload. */
export function appCacheDir(appVersion: string): string {
  return join(binCacheRoot(), 'remote-app', appVersion)
}
export function appTreeDir(appVersion: string): string {
  return join(appCacheDir(appVersion), 'tree')
}
export function appPayloadPath(appVersion: string): string {
  return join(appCacheDir(appVersion), `app-${appVersion}.tar.gz`)
}

// ── CI compat packs ──────────────────────────────────────────────────────────
// A pack is the whole app tree built once, per openchamber release, by CI:
// the legacy tier also carries node-pty rebuilt against glibc 2.17. The
// control side prefers a verified pack and never runs `npm install --os=linux`
// when one is available.

export type AppPackTier = 'modern' | 'legacy-glibc217'

/** Official node-pty prebuilds need glibc 2.28; hosts below that need the
 *  legacy pack (rebuilt pty + the glibc-217 Node runtime). 2.31 is the cutoff
 *  for the modern runtime; 2.28–2.30 hosts can safely use the legacy pack. */
export function appPackTierForGlibc(glibc?: string): AppPackTier {
  const m = glibc?.match(/(\d+)\.(\d+)/)
  if (!m) return 'modern'
  const major = Number(m[1])
  const minor = Number(m[2])
  return major < 2 || (major === 2 && minor < 31) ? 'legacy-glibc217' : 'modern'
}

/** The peer app pack. Named after what is inside it (openchamber), not after the
 *  extension that pushes it: `ocrc` means the extension and only that.
 *  The version stays in the file name because `OCRC_PACK_DIR` is a flat
 *  directory — an offline mirror holds several versions side by side, so the
 *  release tag cannot be the only version axis here. */
export function appPackName(appVersion: string, tier: AppPackTier): string {
  return `ocrc-openchamber-pack-${appVersion}-linux-x64-${tier}.tar.gz`
}

export function appPackPath(appVersion: string, tier: AppPackTier): string {
  return join(appCacheDir(appVersion), appPackName(appVersion, tier))
}

export function appPackManifestUrl(appVersion: string): string {
  const base = (process.env.OCRC_PACK_BASE
    ?? `https://github.com/BD7PIL/ocrc/releases/download/ocrc-openchamber-pack-${appVersion}`).replace(/\/+$/, '')
  return `${base}/ocrc-openchamber-pack-manifest.json`
}

export interface AppPackManifest {
  openchamberVersion?: string
  tiers?: Record<string, { asset?: string; sha512Base64?: string; sha512Hex?: string; glibcFloor?: string }>
}

export function parseAppPackManifest(raw: unknown, tier: AppPackTier): { asset: string; sha512Base64: string } | undefined {
  const manifest = raw as AppPackManifest | undefined
  const entry = manifest?.tiers?.[tier]
  if (!entry?.asset || !entry.sha512Base64) return undefined
  return { asset: entry.asset, sha512Base64: entry.sha512Base64 }
}

function verifiedPack(file: string, marker: string): { sha: string; shaHex: string } | undefined {
  if (!existsSync(file) || !existsSync(marker)) return undefined
  const sha = readFileSync(marker, 'utf-8').trim()
  if (!sha || sha512Base64(file) !== sha) return undefined
  return { sha, shaHex: sha512Hex(file) }
}

/** Find a verified CI pack for `appVersion` + `tier`, locally or by downloading
 *  the release asset. Returns `undefined` when no pack is available so the
 *  caller can fall back to the control-side cross-install. */
export async function ensureAppPack(
  appVersion: string,
  tier: AppPackTier,
  opts: { force?: boolean; onLog?: (line: string) => void; fetchImpl?: typeof fetch; packDir?: string } = {},
): Promise<(PrepareResult & { tier: AppPackTier }) | undefined> {
  const file = appPackPath(appVersion, tier)
  const marker = `${file}.sha512`
  if (!opts.force) {
    const cached = verifiedPack(file, marker)
    if (cached) return { file, bytes: statSync(file).size, sha: cached.sha, shaHex: cached.shaHex, prepared: false, tier }
  }
  // A directory of packs: offline testing, a mirrored release, or a manually
  // downloaded asset. The file is copied into the normal cache so later runs
  // take the fast path without the directory.
  for (const dir of [opts.packDir, process.env.OCRC_PACK_DIR].filter((d): d is string => !!d?.trim())) {
    const candidate = join(dir, appPackName(appVersion, tier))
    if (!existsSync(candidate)) continue
    const sha = sha512Base64(candidate)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(candidate, file)
    writeFileSync(marker, `${sha}\n`)
    opts.onLog?.(`app pack in place: ${appPackName(appVersion, tier)} (local directory)`)
    return { file, bytes: statSync(file).size, sha, shaHex: sha512Hex(file), prepared: false, tier }
  }
  try {
    const doFetch = opts.fetchImpl ?? fetch
    const manifestUrl = appPackManifestUrl(appVersion)
    const res = await doFetch(manifestUrl, { signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`)
    const entry = parseAppPackManifest(await res.json(), tier)
    if (!entry) throw new Error(`manifest has no ${tier} tier`)
    const url = new URL(entry.asset, manifestUrl).toString()
    const dl = await doFetch(url, { signal: AbortSignal.timeout(600_000) })
    if (!dl.ok) throw new Error(`pack HTTP ${dl.status}`)
    const bytes = Buffer.from(await dl.arrayBuffer())
    const sha = createHash('sha512').update(bytes).digest('base64')
    if (sha !== entry.sha512Base64) throw new Error('pack sha512 mismatch')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
    writeFileSync(marker, `${sha}\n`)
    opts.onLog?.(`app pack fetched: ${appPackName(appVersion, tier)} (${(bytes.length / 1e6).toFixed(1)}MB)`)
    return { file, bytes: bytes.length, sha, shaHex: sha512Hex(file), prepared: false, tier }
  } catch (err) {
    opts.onLog?.(`app pack unavailable (${(err as Error).message}) — falling back to the control-side cross-install`)
    return undefined
  }
}
/** `<OCRC_HOME>/bin-cache/remote-runtime/<version>/` — the Node runtime bits. */
export function runtimeCacheDir(): string {
  return join(binCacheRoot(), 'remote-runtime', NODE_RUNTIME.version)
}
export function runtimePayloadPath(): string {
  return join(runtimeCacheDir(), NODE_RUNTIME.tarball)
}

// ── control side: build the artifacts ─────────────────────────────────────────

/** Windows ships `npm.cmd`; POSIX ships `npm`. Spawning the bare name on
 *  Windows would need a shell round-trip — and we never want a shell here. */
export function npmBinary(platform: string = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm'
}

/** Windows shell line builder — the one place our args meet cmd.exe, so it is
 *  fail-closed on the three tokens cmd would re-parse unsafely:
 *   · `"` breaks the double-quoting (a path can't legally contain it anyway);
 *   · `%VAR%` expands even inside quotes;
 *   · CR/LF splits the command line.
 *  Everything else — spaces, `&`, `|`, `^`, `<>`, parens — stays INSIDE the
 *  quotes and cmd hands it over as one argument. Legal path/query characters
 *  are never a rejection reason; only the characters that escape quoting are. */
export function buildWindowsCommandLine(cmd: string, args: string[]): string {
  for (const token of [cmd, ...args]) {
    if (/["%\r\n]/.test(token)) {
      const shown = token.length > 80 ? `${token.slice(0, 80)}…` : token
      throw new Error(`Windows command line rejected an unsafe token (quote / % expansion / newline): ${JSON.stringify(shown)}`)
    }
  }
  const quote = (a: string) => (/[\s"&|<>^()%]/.test(a) ? `"${a}"` : a)
  return [cmd, ...args.map(quote)].join(' ')
}

/** Cross-platform install of the app tree: we are on Win/Mac, the target is
 *  linux-x64 glibc, and npm ≥10 lets the install target be selected explicitly
 *  instead of inferred from the running platform. `--ignore-scripts` is implicit
 *  by npm's own allow-scripts gate here, which is what we want: the tree must be
 *  the published bytes, not artifacts built on the control host. */
export function buildCrossInstallInvocation(
  appVersion: string,
  treeDir: string,
  platform: string = process.platform,
): { cmd: string; args: string[]; needsShell: boolean } {
  return {
    cmd: npmBinary(platform),
    // `npm.cmd` needs a shell on Windows; nothing else here does.
    needsShell: platform === 'win32',
    args: [
      'install', '-g', '--prefix', treeDir,
      '--os=linux', '--cpu=x64', '--libc=glibc',
      '--no-audit', '--no-fund', '--loglevel=error',
      `${APP_PACKAGE}@${appVersion}`,
    ],
  }
}

/** `tar czf <out> -C <tree> .` — the payload carries the prefix contents at its
 *  root, so the remote untars straight into the landing dir.
 *
 *  Both names are **relative** and the caller sets `cwd` to the payload dir:
 *  GNU tar reads a `name:path` argument as a remote host, so an absolute Windows
 *  path (`C:\…`) fails with "Cannot connect to C:". Relative names sidestep that
 *  portably (no `--force-local`, which bsdtar lacks). */
export function buildPackInvocation(treeDirName: string, outFileName: string): { cmd: string; args: string[]; needsShell: boolean } {
  return { cmd: 'tar', args: ['-czf', outFileName, '-C', treeDirName, '.'], needsShell: false }
}

/** Where the app package landed — npm's two layouts differ by platform
 *  (`<prefix>/node_modules` on Windows, `<prefix>/lib/node_modules` on POSIX). */
export function findAppPackageDir(treeDir: string): string | undefined {
  for (const rel of ['lib/node_modules', 'node_modules']) {
    const dir = join(treeDir, rel, '@openchamber', 'web')
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return undefined
}

/** Normalize a foreign-platform install to the Linux prefix shape so the remote
 *  path is identical no matter which machine prepared it. The app's own requires
 *  walk up from `bin/cli.js` and hit `<prefix>/lib/node_modules` — dependencies
 *  npm nested inside the package travel with it and keep resolving. */
export function normalizeTreeLayout(treeDir: string): { appPackageDir: string; moved: boolean } {
  const app = findAppPackageDir(treeDir)
  if (!app) throw new Error(`app package not found in tree: ${treeDir} (run the cross install first)`)
  if (app.startsWith(join(treeDir, 'lib'))) return { appPackageDir: app, moved: false }
  const src = join(treeDir, 'node_modules')
  const dest = join(treeDir, 'lib', 'node_modules')
  mkdirSync(join(treeDir, 'lib'), { recursive: true })
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
  renameSync(src, dest)
  // npm's Windows launcher shims (`openchamber`, `.cmd`, `.ps1`) are dead bytes on
  // Linux and we always invoke cli.js by its absolute path.
  for (const shim of ['openchamber', 'openchamber.cmd', 'openchamber.ps1']) {
    rmSync(join(treeDir, shim), { force: true })
  }
  return { appPackageDir: join(dest, '@openchamber', 'web'), moved: true }
}

/** `SHASUMS256.txt` line for `name` → hex digest (undefined when absent). */
export function parseShasumsLine(text: string, name: string): string | undefined {
  for (const line of (text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(trimmed)
    if (m && m[2].trim() === name) return m[1]
  }
  return undefined
}

// ── remote side: scripts (all must stay offline-safe) ─────────────────────────

/** Remote: is the runtime already there? Missing answers `MISSING` (never an
 *  error code) so the caller can decide to push rather than treat it as a fault. */
export function buildRuntimeProbeCommand(): string {
  const p = instancePaths('x')
  return `if [ -x ${p.node} ]; then ${p.node} --version; else echo MISSING; fi`
}

/** Remote: is the app already there, and at which version? */
export function buildAppProbeCommand(appVersion: string): string {
  const p = instancePaths(appVersion)
  return `if [ -f ${p.cli} ]; then ${p.node} ${p.cli} --version; else echo MISSING; fi`
}

/** Remote: receive the runtime tarball on stdin, verify sha256, unpack, rename to
 *  the short path. Idempotent — an existing good runtime is kept (the caller
 *  probes first, so a push here means "install or repair"). */
export function buildRuntimePushScript(sha256Hex: string): string {
  const p = instancePaths('x')
  const short = `node-v${NODE_RUNTIME.version}`
  return [
    'set -e',
    `R="${p.root}"`,
    `S="$R/.staging/runtime-node-${NODE_RUNTIME.version}"`,
    'rm -rf "$S"',
    'mkdir -p "$S"',
    'cat > "$S/payload.tar.xz"',
    `if ! printf '%s  %s\\n' '${sha256Hex}' "$S/payload.tar.xz" | sha256sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha256 mismatch (transfer corrupted or cache tainted)" >&2',
    '  exit 4',
    'fi',
    `mkdir -p "$R/runtime"`,
    `cd "$R/runtime"`,
    `tar xf "$S/payload.tar.xz"`,
    `rm -rf ${short}`,
    `mv ${NODE_RUNTIME.unpackedDir} ${short}`,
    'rm -rf "$S"',
    `${p.node} --version`,
    `echo "runtime: pushed"`,
  ].join('\n')
}

/** Remote: receive the app tree on stdin, verify sha512, unpack into staging,
 *  then land it at the version prefix. The payload shape is asserted before
 *  anything is moved, so a bad payload cannot cost the working install.
 *
 *  "Upgrades keep the old version" is structural here, not an extra step: each
 *  version owns its own directory (`<root>/openchamber/<version>`) and this
 *  script writes **only the target version's own directory**; not a single byte
 *  of any other version slot is touched (`rm -rf` only happens on a same-version
 *  re-push, rotating the `<P>.ocrc-bak` repair backup). An upgrade therefore
 *  cannot delete the old version before a health check passes — the rollback
 *  slot (`openchamber/<old version>`) is there by construction, and the
 *  `rollback`/`prune` commands manage consuming it. */
export function buildAppPushScript(appVersion: string, sha512Base64: string): string {
  const p = instancePaths(appVersion)
  const cliRel = APP_CLI_REL
  return [
    'set -e',
    `R="${p.root}"`,
    `N="${p.node}"`,
    `S="$R/.staging/app-${appVersion}"`,
    `P="${p.appPrefix}"`,
    `if [ ! -x "$N" ]; then echo "runtime missing: $N (push the runtime first)" >&2; exit 6; fi`,
    'rm -rf "$S"',
    'mkdir -p "$S/unpacked"',
    'cat > "$S/payload.tar.gz"',
    `if ! printf '%s  %s\\n' '${sha512Base64}' "$S/payload.tar.gz" | sha512sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha512 mismatch (transfer corrupted or cache tainted)" >&2',
    '  exit 4',
    'fi',
    'tar xzf "$S/payload.tar.gz" -C "$S/unpacked"',
    `if [ ! -f "$S/unpacked/${cliRel}" ]; then`,
    '  echo "payload shape unexpected: ' + cliRel + ' missing from payload" >&2',
    '  exit 5',
    'fi',
    `mkdir -p "$R/openchamber"`,
    `if [ -e "$P" ]; then rm -rf "$P.ocrc-bak"; mv "$P" "$P.ocrc-bak"; echo "backup: openchamber/${appVersion} → .ocrc-bak"; fi`,
    'mv "$S/unpacked" "$P"',
    'rm -rf "$S"',
    `"$N" "$P/${cliRel}" --version`,
    `echo "app: pushed"`,
  ].join('\n')
}

// ── version slots (upgrades keep old versions + rollback/prune) ─────────────
// The slot mechanism IS the status quo, not a new invention: the app occupies
// one directory per version (the versioned prefix in instancePaths,
// `~/.ocrc/remote/openchamber/<version>`), and upgrade never deletes an old
// version directory; a same-version re-push keeps the buildAppPushScript
// `<prefix>.ocrc-bak` repair backup. This section only provides three actions:
// list slots, pick a rollback target, clear kept slots — deletion happens only
// in prune.

/** One entry of `~/.ocrc/remote/openchamber/`: a bare version slot, optionally
 *  the `.ocrc-bak` repair twin of a version. Anything else in there is not ours
 *  to name — and prune never touches it. */
export const APP_SLOT_NAME = /^(\d+\.\d+\.\d+)(\.ocrc-bak)?$/

/** `ls -1` output → our slot names, in listing order. */
export function parseAppSlots(lsOutput: string): string[] {
  return (lsOutput ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => APP_SLOT_NAME.test(l))
}

/** Rollback target = the highest version **strictly below** the current pin,
 *  among bare version slots (a `.ocrc-bak` twin is a repair copy, not a
 *  version). `undefined` = nothing to roll back to — the caller must refuse
 *  instead of guessing. */
export function pickRollbackTarget(slots: readonly string[], current: string): string | undefined {
  const versions = [...new Set(slots)]
    .filter((s) => /^\d+\.\d+\.\d+$/.test(s) && compareSemver(s, current) < 0)
    .sort(compareSemver)
  return versions[versions.length - 1]
}

/** What prune deletes: version-shaped slots except the running version's own
 *  slot and its `.ocrc-bak` repair twin. Unrecognized names are never touched. */
export function pruneVictims(slots: readonly string[], keep: string): string[] {
  return slots.filter((s) => APP_SLOT_NAME.test(s) && s !== keep && s !== `${keep}.ocrc-bak`)
}

/** Remote: list the app version slots (`2>/dev/null || true` — a fresh host with
 *  no `openchamber/` yet answers an empty list, not an error). */
export function buildListAppSlotsCommand(): string {
  return `ls -1 "${instancePaths('x').root}/openchamber" 2>/dev/null || true`
}

/** Remote: delete exactly the named victims, echo one line per removal so the
 *  caller can report what actually went. Never called with a name that failed
 *  APP_SLOT_NAME — the bridge filters through parseAppSlots first. */
export function buildPruneAppSlotsCommand(victims: readonly string[]): string {
  const dir = `${instancePaths('x').root}/openchamber`
  return [
    'set -e',
    ...victims.map((v) => `rm -rf -- "${dir}/${v}"`),
    ...victims.map((v) => `echo "pruned: ${v}"`),
    'echo "PRUNE_DONE"',
  ].join('\n')
}

/** Remote: sweep the whole `.staging` root. A structural closing step of a
 *  fully green install — the success path must leave no bytes behind. Leftovers
 *  can only come from a previous apply that was killed mid-transfer (an engine
 *  push killed halfway left 156MB in `.staging/engine-<version>` once measured).
 *  The failure path is not swept (that transfer's resume semantics are kept),
 *  and every push script clears **its own** staging area at the start, so the
 *  next successful apply sweeps those leftovers away too. */
export function buildStagingCleanupCommand(): string {
  return `rm -rf "${instancePaths('x').staging}" && echo "staging: cleaned"`
}

// ── engine (the opencode v2 we deploy, R12) ───────────────────────────────────

export const ENGINE_TARGET = 'linux-x64'

export type EngineDeployOutcome = DeployOutcome & { version: string; path: string }

/** Control side: the cached engine binary (last hop of the bin-cache contract:
 *  registry tarball → sha512 → extract → **our** namespace on the far side). */
export function engineCacheDir(version: string, target: string = ENGINE_TARGET): string {
  return join(binCacheRoot(), 'remote-engine', `${version}-${target}`)
}
export function engineBinaryPath(version: string, target: string = ENGINE_TARGET): string {
  return join(engineCacheDir(version, target), 'package', 'bin', 'opencode')
}

// ── engine pin derivation (control side) ─────────────────────────────────────
// The tail of this chain used to be just the frozen constant: the control
// machine's own engine (OpenChamber desktop, 2.6.6) drifted ahead of
// DEFAULT_ENGINE_PIN (2.6.4) and a fresh install pushed the stale pin onto a
// wiped controlled host. The chain now follows the control
// machine's own opencode. Order = how much the value deserves trust: a
// declaration a **person** wrote down (CLI flag, OCRC_V2_PIN env) beats
// inference; inference (desktop ≥ PATH) beats the frozen constant; the
// constant stays as last-resort only. A value the **tool itself** wrote down
// (the bin-cache manifest's opencodePin, the instance record's engineVersion)
// never beats inference — those are records of the last resolution, and letting
// a record outrank live probing made it perpetuate itself.

/** Where a resolved engine pin came from — the plan/log must say this out loud. */
export type EnginePinSource = 'explicit' | 'env' | 'control-desktop' | 'control-path' | 'fallback'

export interface EnginePinResolution {
  version: string
  source: EnginePinSource
}

export interface ControlEngineProbeDeps {
  platform: string
  env: Record<string, string | undefined>
  exists(path: string): boolean
  /** File text or undefined on any failure (desktop engine manifest read). */
  readText(path: string): string | undefined
  /** `<bin> --version` stdout; undefined on ANY failure (missing binary, nonzero exit, timeout). */
  versionOut(bin: string, via: 'desktop' | 'path'): string | undefined
}

/** The OpenChamber desktop's embedded-engine manifest — the deterministic
 *  declaration of the engine this very desktop runs. Measured on a real
 *  machine: `resources/opencode-server/assets/manifest.json` carries
 *  `"version": "2.6.6"`. */
export function controlDesktopEngineManifestPath(deps: Pick<ControlEngineProbeDeps, 'platform' | 'env'>): string | undefined {
  if (deps.platform !== 'win32') return undefined
  const localAppData = deps.env.LOCALAPPDATA
  if (!localAppData) return undefined
  // A Windows path is Windows-shaped no matter which host builds it: the host
  // `join` on a Linux CI box would splice it with `/` and the manifest probe
  // (and its test) would depend on where the process runs, not on the target.
  return win32Path.join(localAppData, 'Programs', '@openchamberelectron', 'resources', 'opencode-server', 'assets', 'manifest.json')
}

/** The OpenChamber desktop shell itself. Windows-only well-known path — the
 *  `--version` probe against it is only a *fallback*: the Electron shell is
 *  silent on `--version` (empty stdout, exit 0), the manifest layer is the
 *  authority. */
export function controlDesktopEnginePath(deps: Pick<ControlEngineProbeDeps, 'platform' | 'env'>): string | undefined {
  if (deps.platform !== 'win32') return undefined
  const localAppData = deps.env.LOCALAPPDATA
  if (!localAppData) return undefined
  // Same as above: a win32-shaped path is joined with win32's join (a Linux
  // host's host join would splice it with `/`).
  return win32Path.join(localAppData, 'Programs', '@openchamberelectron', 'OpenCode.exe')
}

/** The desktop engine manifest's `version`. A corrupt manifest is not a guess. */
export function parseDesktopEngineManifestText(text: string | undefined): string | undefined {
  if (!text) return undefined
  try {
    const v = (JSON.parse(text) as { version?: unknown }).version
    return typeof v === 'string' && v ? parseOpenCodeVersionOutput(v) : undefined
  } catch {
    return undefined
  }
}

/** Tolerant `--version` parse: the first x.y.z(-prerelease) token anywhere in
 *  the output — "2.6.6", "opencode 2.6.6", banner lines all parse. */
export function parseOpenCodeVersionOutput(text: string | undefined): string | undefined {
  return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text ?? '')?.[1]
}

/** The PATH probe borrows a shell on Windows to reach npm's .cmd/.ps1 shims.
 *  The command name allowed onto a shell line is **this one compile-time
 *  constant only** (asserted below in versionOut) — it is not user input, so
 *  "single command string + shell" has no injection surface, and it also avoids
 *  Node's DEP0190 warning about "args array + shell" (going back to an array
 *  argument with a shell would invite the warning back). */
const PATH_PROBE_BIN = 'opencode'

const defaultControlEngineDeps: ControlEngineProbeDeps = {
  platform: process.platform,
  env: process.env,
  exists: (p) => existsSync(p),
  readText: (p) => {
    try {
      return readFileSync(p, 'utf8')
    } catch {
      return undefined
    }
  },
  versionOut: (bin, via) => {
    try {
      const stdio: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe']
      if (via === 'path' && process.platform === 'win32') {
        if (bin !== PATH_PROBE_BIN) {
          throw new Error(`the through-shell PATH probe only allows the internal constant ${PATH_PROBE_BIN}, got: ${bin}`)
        }
        return execFileSync(`${bin} --version`, { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio, shell: true })
      }
      return execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio })
    } catch {
      return undefined
    }
  },
}

/** Probe the control machine's own engine, desktop first (it is the engine
 *  this very app runs), then whatever `opencode` is on PATH. **Every layer
 *  passes the same v2 gate** (`isSupportedEngineVersion`) that serve candidates
 *  must pass: PATH may well hold an old v1 (a real machine had 1.18.31), and
 *  following a v1 means pushing v1 onto the managed host. Pure given `deps`;
 *  undefined when no layer answers — the caller falls back to the pin. */
export function probeControlEngineVersion(
  deps: ControlEngineProbeDeps = defaultControlEngineDeps,
): { version: string; via: 'control-desktop' | 'control-path' } | undefined {
  const manifest = controlDesktopEngineManifestPath(deps)
  if (manifest && deps.exists(manifest)) {
    const v = parseDesktopEngineManifestText(deps.readText(manifest))
    if (v && isSupportedEngineVersion(v)) return { version: v, via: 'control-desktop' }
  }
  const desktop = controlDesktopEnginePath(deps)
  if (desktop && deps.exists(desktop)) {
    const v = parseOpenCodeVersionOutput(deps.versionOut(desktop, 'desktop'))
    if (v && isSupportedEngineVersion(v)) return { version: v, via: 'control-desktop' }
  }
  const fromPath = parseOpenCodeVersionOutput(deps.versionOut('opencode', 'path'))
  if (fromPath && isSupportedEngineVersion(fromPath)) return { version: fromPath, via: 'control-path' }
  return undefined
}

let controlEngineMemo: { version: string; via: 'control-desktop' | 'control-path' } | null | undefined
// undefined = not probed yet; null = probed and absent. Both falsy — compare with ===.

export function resetControlEngineProbeCacheForTests(): void {
  controlEngineMemo = undefined
}

function controlEngineMemoized() {
  if (controlEngineMemo === undefined) controlEngineMemo = probeControlEngineVersion() ?? null
  return controlEngineMemo ?? undefined
}

/** The full derivation chain: explicit > OCRC_V2_PIN env > control
 *  desktop > control PATH > DEFAULT_ENGINE_PIN. `deps` (tests) bypasses the
 *  memo so every call probes fresh against the injected world.
 *
 *  The bin-cache manifest's opencodePin is **not on the chain**: it is a
 *  leftover of the previous resolution, not a declaration a person wrote — a
 *  stale pin (2.6.4) would outrank the control machine's live probe (2.6.6),
 *  and provision writing the resolution back into the record would let it
 *  perpetuate itself. The manifest is demoted to metadata about bin-cache
 *  contents (resolveV2Pin no longer reads it). The `OCRC_V2_PIN` env var that
 *  stays on the chain ranks **before** probing: it is an environment
 *  declaration a person explicitly wrote (this tool never writes any resolution
 *  result into the user's environment, so there is no self-perpetuation), and
 *  by the "explicit declaration beats live inference" rule it belongs on the
 *  explicit side; ranking it after probing would make the variable dead
 *  whenever probing succeeds — useless in effect. */
export function resolveEnginePinWithSource(explicit?: string, deps?: ControlEngineProbeDeps): EnginePinResolution {
  const named = explicit?.trim()
  if (named) return { version: named, source: 'explicit' }
  const envPin = resolveV2Pin()
  if (envPin) return { version: envPin, source: 'env' }
  const probe = deps ? probeControlEngineVersion(deps) : controlEngineMemoized()
  if (probe) return { version: probe.version, source: probe.via }
  return { version: DEFAULT_ENGINE_PIN, source: 'fallback' }
}

/** Which engine to deploy: explicit > `OCRC_V2_PIN` env > the
 *  control machine's own opencode > the declared default pin. Never "latest" —
 *  the pin is the contract.
 *  In the upgrade context this whole chain is only the **fallback** — above it
 *  sits a "npm channel discovery" layer (app-pack-registry's
 *  latestEngineVersion, never downgrade). The trailing `DEFAULT_ENGINE_PIN` is
 *  the **fallback for when probing fails, aligned by hand with major versions**:
 *  the follow CI's bump-pin job only writes the GitHub repo variable
 *  `OCRC_V2_PIN`, never changes this constant, and the repo variable and the
 *  same-named runtime env var this function reads are not connected — the
 *  constant does not update itself. */
export function resolveEnginePin(explicit?: string): string {
  return resolveEnginePinWithSource(explicit).version
}

/** The parenthetical that says where a pin came from. */
export function enginePinSourceNote(source: EnginePinSource): string {
  switch (source) {
    case 'explicit': return '--engine-version explicitly given'
    case 'env': return 'pinned by the OCRC_V2_PIN env var'
    case 'control-desktop': return 'following the OpenChamber desktop-embedded engine on the control machine'
    case 'control-path': return 'following the opencode on the control machine\'s PATH'
    case 'fallback': return 'fallback pin (control-machine engine probe failed)'
  }
}

/** "Engine version X (source)" — the one line apply/prepare print so a user can see
 *  what the deploy is about to pin and why that version. */
export function enginePinLine(version: string, source: EnginePinSource): string {
  return `engine version ${version} (${enginePinSourceNote(source)})`
}

/** Shown when the derived version ≠ the verified baseline and the target uses
 *  the legacy-glibc217 tier (glibc 2.17): the new engine has not been verified
 *  on glibc 2.17. The modern tier (glibc ≥2.31) and the baseline itself get no
 *  hint. */
export function engineGlibcHintLine(version: string, tier: AppPackTier): string | undefined {
  if (version === DEFAULT_ENGINE_PIN) return undefined
  if (tier !== 'legacy-glibc217') return undefined
  return `note: engine ${version} on the legacy-glibc217 (glibc 2.17) target needs on-target verification (the verified baseline is ${DEFAULT_ENGINE_PIN})`
}

/** Remote: is our engine in place? */
export function buildDeployedEngineProbeCommand(): string {
  const e = `${instancePaths('x').engineDir}/opencode`
  return `if [ -x ${e} ]; then ${e} --version; else echo MISSING; fi`
}

/** Remote: receive the engine on stdin, verify sha256, **gate the version**,
 *  land in our engine dir. The gate runs on the exact bytes about to be kept,
 *  and it runs before the swap — a truncated transfer cannot cost the engine
 *  that is currently working.
 *
 *  Note this lands in `~/.ocrc/remote/engine/`, never in `~/.local/bin/`: on a
 *  controlled host the user very likely already has an opencode there (our EL7
 *  box has 1.18.32), and overwriting it is not ours to do. */
export function buildEnginePushScript(version: string, sha256Hex: string): string {
  const p = instancePaths('x')
  return [
    'set -e',
    `R="${p.root}"`,
    `E="${p.engineDir}/opencode"`,
    `S="$R/.staging/engine-${version}"`,
    'rm -rf "$S"',
    'mkdir -p "$S" "$(dirname "$E")"',
    'cat > "$S/opencode"',
    `if ! printf '%s  %s\\n' '${sha256Hex}' "$S/opencode" | sha256sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha256 mismatch (transfer corrupted or cache tainted)" >&2',
    '  exit 4',
    'fi',
    'chmod 755 "$S/opencode"',
    'V=$("$S/opencode" --version 2>&1 | head -1)',
    `case "$V" in *'${version}'*) ;; *) echo "engine version gate failed: $V (expected ${version})" >&2; exit 7 ;; esac`,
    `if [ -e "$E" ]; then cp -p "$E" "$E.ocrc-bak"; echo "backup: engine/opencode → .ocrc-bak"; fi`,
    'mv "$S/opencode" "$E"',
    'rm -rf "$S"',
    '"$E" --version',
    'echo "engine: pushed"',
  ].join('\n')
}

// ── the offline guarantee, as an assertion ────────────────────────────────────

/** Commands that would leave the controlled host if they ever appeared in a
 *  remote script. Kept deliberately broad: the scripts we send are ~30 lines of
 *  file plumbing, so a hit is always a bug, not a false positive. */
const EGRESS_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['curl', /\bcurl\b/],
  ['wget', /\bwget\b/],
  ['npm', /\bnpm\b/],
  ['npx', /\bnpx\b/],
  ['yarn', /\byarn\b/],
  ['pnpm', /\bpnpm\b/],
  ['bun', /\bbun\b/],
  ['git', /\bgit\b/],
  ['pip', /\bpip3?\b/],
  ['apt', /\bapt(-get)?\b/],
  ['yum', /\byum\b/],
  ['dnf', /\bdnf\b/],
  ['ssh', /\bssh\b/],
  ['scp/sftp', /\b(?:scp|sftp)\b/],
  ['nc/telnet', /\b(?:nc|ncat|telnet)\b/],
  ['upstream installer', /opencode\.ai\/install/],
]

/** Every egress-capable token found in a remote script (empty = offline-safe). */
export function findEgressCommands(script: string): string[] {
  const hits = new Set<string>()
  for (const [name, re] of EGRESS_PATTERNS) if (re.test(script)) hits.add(name)
  return [...hits]
}

/** Throws with the offenders named — the call site is about to hand this script
 *  to a host that cannot reach the network, so a silent typo would be found only
 *  by a user whose install died halfway. */
export function assertOfflineSafe(script: string, what = 'remote script'): void {
  const hits = findEgressCommands(script)
  if (hits.length > 0) throw new Error(`${what} contains egress commands (${hits.join(', ')}) — forbidden in an offline setup`)
}

/** Env that makes external egress fail immediately instead of hanging, used by
 *  the acceptance script to run the whole path "as if" the host were air-gapped
 *  (a real netfilter block needs root, which we do not ask the user for).
 *
 *  Loopback stays out of the proxy on purpose — same rule as `buildProxyExports`:
 *  the instance talks to its own engine on 127.0.0.1, and a proxy that swallowed
 *  that traffic would break the very thing we are testing. */
export function buildOfflineGuardExports(port = 1): string {
  const dead = `http://127.0.0.1:${port}`
  return `export http_proxy='${dead}' https_proxy='${dead}' HTTP_PROXY='${dead}' HTTPS_PROXY='${dead}' no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost' npm_config_registry='${dead}/'; `
}

/** Trace mode: run the script **from a file** under
 *  `strace -f -e trace=connect`, so the acceptance run can prove zero outbound
 *  connections during an install — evidence that does not depend on proxy
 *  semantics (Node's fetch ignores env proxies unless the app opts in, so the
 *  poisoned-proxy run alone cannot rule out a raw socket call).
 *
 *  The script is base64'd on the way in, so quoting is a non-issue and stdin
 *  still belongs to the payload. */
export function wrapForTrace(script: string, traceFile: string): string {
  const b64 = Buffer.from(script, 'utf-8').toString('base64')
  const p = instancePaths('x')
  return [
    `mkdir -p "${p.staging}"`,
    `printf %s '${b64}' | base64 -d > "${p.staging}/traced.sh"`,
    `strace -f -e trace=connect -o '${traceFile}' sh "${p.staging}/traced.sh"`,
    'rc=$?',
    `rm -f "${p.staging}/traced.sh"`,
    'exit $rc',
  ].join('\n')
}

/** Connect() calls in a trace that are **not** loopback/unix — the offline
 *  assertion over strace output. Empty = the install never left the box.
 *  `AF_FILE` is how strace prints an AF_UNIX socket on Linux (nscd/dbus probes
 *  show up as these and are not egress). */
export function findOutboundConnects(trace: string): string[] {
  return (trace ?? '')
    .split('\n')
    .filter((l) => l.includes('connect('))
    .filter((l) => !/AF_UNIX|AF_LOCAL|AF_FILE|AF_NETLINK/.test(l))
    .filter((l) => !l.includes('127.0.0.1') && !l.includes('"::1"') && !l.includes('inet_addr("0.0.0.0")'))
    .map((l) => l.trim())
}

// ── hashing (control side) ────────────────────────────────────────────────────

export function sha512Base64(file: string): string {
  return createHash('sha512').update(readFileSync(file)).digest('base64')
}
export function sha512Hex(file: string): string {
  return createHash('sha512').update(readFileSync(file)).digest('hex')
}
export function sha256Hex(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// ── ssh transport ─────────────────────────────────────────────────────────────

export interface SshResult { code: number | null; stdout: string; stderr: string }

/** Same transport layer as the win32 argv-limit fix: a remote script of any
 *  size travels whole over ssh stdin (base64), and argv carries only a tiny
 *  launcher — Windows CreateProcess caps a **single argv element** at 32,767
 *  characters, and the variable-length parts of a script (path lists, embedded
 *  program bodies) would blow through it in wide scenarios (the old
 *  sync-auth/verify-auth shape measured 42,089 chars → ENAMETOOLONG, spawn
 *  failing outright).
 *  Launcher: decode stdin into a temp file → run with sh → pass the exit code
 *  through; a transport-layer failure exits 95 (clear of the business exit
 *  codes — the pull face uses 3/4, success is 0). */
export function stdinRunTransport(script: string, opts: { marker?: string } = {}): { command: string; payload: string } {
  const command = [
    ...(opts.marker ? [`# ${opts.marker}`] : []),
    'T=$(mktemp /tmp/.ocrc-pay.XXXXXX 2>/dev/null) || exit 95',
    'base64 -d > "$T" || { rm -f "$T"; exit 95; }',
    'sh "$T"',
    'rc=$?',
    'rm -f "$T"',
    'exit $rc',
  ].join('\n')
  return { command, payload: Buffer.from(script, 'utf8').toString('base64') }
}

export function sshRun(target: SshTargetRef, command: string, opts: { timeoutMs?: number } = {}): Promise<SshResult> {
  return new Promise((resolve) => {
    // Password mode needs the askpass helper in the child's env; key mode gets
    // `undefined` so ssh inherits ours (agent socket, ~/.ssh/config) unchanged.
    const child = spawn('ssh', buildSshExecArgs(target, command), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: askpassEnv(target),
    })
    let stdout = ''
    let stderr = ''
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : undefined
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', (err) => {
      if (timer) clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}\n${err.message}` })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/** Run a remote script with a **small** payload on its stdin (credentials, a
 *  config document). `pushFileOverSsh` streams a file with progress; this is for
 *  the cases where the bytes are already in memory and the remote side reads
 *  them once (`cat > …`, `base64 -d > …`). */
export function sshRunWithStdin(
  target: SshTargetRef,
  command: string,
  input: Buffer | string,
  opts: { timeoutMs?: number } = {},
): Promise<SshResult> {
  return new Promise((resolve) => {
    const child = spawn('ssh', buildSshExecArgs(target, command), {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: askpassEnv(target),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (r: SshResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => { child.kill('SIGKILL'); done({ code: null, stdout, stderr: `${stderr}\ntimeout after ${opts.timeoutMs}ms` }) }, opts.timeoutMs)
      : undefined
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', (err) => done({ code: null, stdout, stderr: `${stderr}\n${err.message}` }))
    child.on('close', (code) => done({ code, stdout, stderr }))
    // EPIPE means the remote script exited early (bad path, no permission); its
    // stderr is the real story, so the write error must not mask it.
    child.stdin?.on('error', () => { /* reported through stderr/exit code */ })
    child.stdin?.end(input)
  })
}

/** Stream a file into the remote script's stdin (`cat > …` reads exactly this).
 *  Progress is byte-counted on the control side — the payload is tens of MB, so
 *  a silent multi-minute push would look like a hang. */
export function pushFileOverSsh(
  target: SshTargetRef,
  file: string,
  script: string,
  opts: { timeoutMs?: number; onProgress?: (sent: number, total: number) => void } = {},
): Promise<SshResult> {
  return new Promise((resolve) => {
    const total = statSync(file).size
    let sent = 0
    const child = spawn('ssh', buildSshExecArgs(target, script), {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: askpassEnv(target),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (r: SshResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    const timer = opts.timeoutMs ? setTimeout(() => { child.kill('SIGKILL'); done({ code: null, stdout, stderr: `${stderr}\ntimeout after ${opts.timeoutMs}ms` }) }, opts.timeoutMs) : undefined
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', (err) => done({ code: null, stdout, stderr: `${stderr}\n${err.message}` }))
    child.on('close', (code) => done({ code, stdout, stderr }))
    const src = createReadStream(file)
    src.on('data', (chunk: string | Buffer) => {
      sent += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      opts.onProgress?.(sent, total)
    })
    src.on('error', (err) => {
      try { child.kill() } catch { /* already gone */ }
      done({ code: null, stdout, stderr: `${stderr}\nread ${file}: ${err.message}` })
    })
    // When the far side exits early (script error, missing strace, full disk) the
    // socket dies mid-write. EPIPE here is the *symptom*; the exit code and
    // stderr are the story — an unhandled 'error' would crash the caller instead.
    child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') stderr += `\nstdin: ${err.message}`
    })
    src.pipe(child.stdin!)
  })
}

/** Pipe a **directory** into the remote script's stdin as a gzipped tar
 *  (`tar -czf - -C dir .` | ssh `tar -xzf -`). System `tar` on purpose, same
 *  posture as system `ssh`: the payload is our own staged tree, the far side is
 *  POSIX sh + coreutils, and a hand-rolled archive writer would be a second
 *  thing to get wrong. The tar process's failure has to reach the caller too —
 *  an empty archive still extracts "successfully", so a tar error would
 *  otherwise look like a clean sync. (Transport for the config-sync apply;
 *  exported so tests can intercept the whole sync face at the ssh seam.)
 *  `onProgress` counts the bytes that entered ssh stdin; the gzipped stream has
 *  no total, so the callback carries sent-only (no denominator is invented). */
export function pipeTarOverSsh(
  target: SshTargetRef,
  dir: string,
  script: string,
  timeoutMs = 120_000,
  opts?: { exclude?: string[]; onProgress?: (sent: number) => void },
): Promise<SshResult> {
  return new Promise((resolve) => {
    const excludes = (opts?.exclude ?? []).map((pattern) => `--exclude=${pattern}`)
    const tar = spawn('tar', ['-czf', '-', ...excludes, '-C', dir, '.'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const remote = spawn('ssh', buildSshExecArgs(target, script), {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: askpassEnv(target),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (r: SshResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => {
      try { remote.kill('SIGKILL') } catch { /* gone */ }
      try { tar.kill('SIGKILL') } catch { /* gone */ }
      done({ code: null, stdout, stderr: `${stderr}\ntimeout after ${timeoutMs}ms` })
    }, timeoutMs)
    remote.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    remote.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    remote.on('error', (err) => done({ code: null, stdout, stderr: `${stderr}\n${err.message}` }))
    remote.on('close', (code) => done({ code, stdout, stderr }))
    remote.stdin?.on('error', () => { /* the remote side's stderr is the story */ })
    tar.on('error', (err) => {
      try { remote.kill() } catch { /* gone */ }
      done({ code: null, stdout, stderr: `${stderr}\ntar: ${err.message}` })
    })
    tar.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    if (opts?.onProgress) {
      let sent = 0
      tar.stdout?.on('data', (d: Buffer) => {
        sent += d.length
        opts.onProgress?.(sent)
      })
    }
    tar.stdout?.pipe(remote.stdin!)
  })
}

// ── preparation (control side) ────────────────────────────────────────────────

export interface PrepareResult {
  file: string
  bytes: number
  /** sha512 **base64** — the bin-cache/npm `dist.integrity` convention (cache marker). */
  sha: string
  /** Same digest in **hex** — what coreutils `sha512sum -c` on the far side expects.
   *  (Feeding it base64 is how a perfectly transferred payload fails its check.) */
  shaHex: string
  prepared: boolean
  /** Which CI pack tier this came from (absent for a locally cross-built tree). */
  tier?: AppPackTier
}

async function runInvocation(inv: { cmd: string; args: string[]; needsShell?: boolean }, cwd: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = inv.needsShell
      ? spawn(buildWindowsCommandLine(inv.cmd, inv.args), { cwd, shell: true, stdio: ['ignore', 'ignore', 'pipe'] })
      : spawn(inv.cmd, inv.args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr?.on('data', (d: Buffer) => { err += d.toString() })
    child.on('error', (e) => reject(new Error(`${inv.cmd}: ${e.message}`)))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${inv.cmd} ${inv.args.join(' ')} exited with code ${code}\n${err.trim().slice(-2000)}`))))
  })
}

/** Install the app tree on the control side (once per version) and normalize its
 *  layout. Reuses an existing tree unless `force` — an existing tree is only
 *  re-normalized (a foreign-platform layout is a fixup, not a reason to refetch
 *  202 packages). */
export async function ensureAppTree(appVersion: string, opts: { force?: boolean; onLog?: (line: string) => void } = {}): Promise<{ treeDir: string; installed: boolean }> {
  const treeDir = appTreeDir(appVersion)
  if (opts.force) rmSync(treeDir, { recursive: true, force: true })
  if (findAppPackageDir(treeDir)) {
    const layout = normalizeTreeLayout(treeDir)
    if (layout.moved) opts.onLog?.(`tree normalized to lib/node_modules: ${layout.appPackageDir}`)
    return { treeDir, installed: false }
  }
  mkdirSync(dirname(treeDir), { recursive: true })
  const inv = buildCrossInstallInvocation(appVersion, treeDir)
  opts.onLog?.(`$ ${inv.cmd} ${inv.args.join(' ')}`)
  await runInvocation(inv, dirname(treeDir))
  const layout = normalizeTreeLayout(treeDir)
  opts.onLog?.(`tree ready: ${layout.appPackageDir}${layout.moved ? ' (normalized to lib/node_modules)' : ''}`)
  return { treeDir, installed: true }
}

/** Pack the tree into the payload + its digest. Skipped when the payload is
 *  newer than the tree, so repeated deploys do not re-tar 267 MB. */
export async function ensureAppPayload(appVersion: string, opts: { force?: boolean; onLog?: (line: string) => void; tier?: AppPackTier; packDir?: string } = {}): Promise<PrepareResult> {
  // Prefer a CI-built pack: no cross-install on the control side, and the
  // legacy tier already carries the node-pty rebuilt for glibc 2.17.
  if (opts.tier) {
    const pack = await ensureAppPack(appVersion, opts.tier, { force: opts.force, onLog: opts.onLog, packDir: opts.packDir })
    if (pack) return pack
  }
  const { treeDir } = await ensureAppTree(appVersion, opts)
  const payload = appPayloadPath(appVersion)
  const marker = `${payload}.sha512`
  const fresh = existsSync(payload) && existsSync(marker)
    && statSync(payload).mtimeMs >= statSync(treeDir).mtimeMs
  if (fresh && !opts.force) {
    const bytes = statSync(payload).size
    return { file: payload, bytes, sha: readFileSync(marker, 'utf-8').trim(), shaHex: sha512Hex(payload), prepared: false }
  }
  const inv = buildPackInvocation('tree', `app-${appVersion}.tar.gz`)
  opts.onLog?.(`$ tar czf ${payload} -C ${treeDir} .`)
  await runInvocation(inv, appCacheDir(appVersion))
  const sha = sha512Base64(payload)
  writeFileSync(marker, `${sha}\n`)
  return { file: payload, bytes: statSync(payload).size, sha, shaHex: sha512Hex(payload), prepared: true }
}

/** Fetch (once, verified) the Node runtime tarball the controlled host needs.
 *  The checksum comes from the same host as the artifact — official
 *  `SHASUMS256.txt`, the same contract as the bin-cache path. */
export async function ensureRuntimePayload(opts: { force?: boolean; onLog?: (line: string) => void } = {}): Promise<PrepareResult> {
  const file = runtimePayloadPath()
  const sums = join(runtimeCacheDir(), 'SHASUMS256.txt')
  const marker = `${file}.sha256`
  if (existsSync(file) && existsSync(marker) && !opts.force) {
    const sha = readFileSync(marker, 'utf-8').trim()
    if (sha256Hex(file) === sha) return { file, bytes: statSync(file).size, sha, shaHex: sha, prepared: false }
    opts.onLog?.(`cache checksum mismatch, refetching: ${file}`)
    rmSync(file, { force: true })
  }
  mkdirSync(runtimeCacheDir(), { recursive: true })
  const fetchTo = async (url: string, dest: string) => {
    opts.onLog?.(`$ curl -fsSL ${url}`)
    const res = await fetch(url, { signal: AbortSignal.timeout(600_000) })
    if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`)
    writeFileSync(dest, Buffer.from(await res.arrayBuffer()))
  }
  await fetchTo(`${NODE_RUNTIME.base}/SHASUMS256.txt`, sums)
  await fetchTo(`${NODE_RUNTIME.base}/${NODE_RUNTIME.tarball}`, file)
  const expected = parseShasumsLine(readFileSync(sums, 'utf-8'), NODE_RUNTIME.tarball)
  if (!expected) throw new Error(`SHASUMS256.txt has no entry for ${NODE_RUNTIME.tarball}`)
  const sha = sha256Hex(file)
  if (sha !== expected) {
    rmSync(file, { force: true })
    throw new Error(`runtime tarball sha256 mismatch: expected ${expected.slice(0, 16)}…, got ${sha.slice(0, 16)}…`)
  }
  writeFileSync(marker, `${sha}\n`)
  return { file, bytes: statSync(file).size, sha, shaHex: sha, prepared: true }
}

// ── deploy (control side → remote) ────────────────────────────────────────────

export interface DeployOutcome { ok: boolean; detail: string }

/** §Diagnostics that must not drift from the production path: a poisoned
 *  proxy env inside the script, and a strace of the same run. */
export interface DeployDiagOptions {
  /** Prepend `buildOfflineGuardExports()` — "as if" the host had no egress. */
  guard?: boolean
  /** Wrap each push script in `strace -f -e trace=connect` writing `<trace>.<what>`. */
  trace?: string
}

/** The exact bytes to send for one remote script: assert offline-safety on the
 *  script itself FIRST (the guard prefix contains the word `npm` and would trip
 *  the assertion), then decorate for the diagnostics of the day. */
function decorate(script: string, what: string, diag: DeployDiagOptions | undefined, label: string): string {
  assertOfflineSafe(script, `${label} remote script`)
  let out = diag?.guard ? `${buildOfflineGuardExports()}${script}` : script
  if (diag?.trace) out = wrapForTrace(out, `${diag.trace}.${what}`)
  return out
}

function tailLine(r: SshResult, host?: string): string {
  const text = `${r.stdout}\n${r.stderr}`.split('\n').map((l) => l.trim()).filter(Boolean)
  const line = text[text.length - 1] ?? `exit ${r.code}`
  // A host-key change (container rebuild / re-imaged peer) is the most common
  // "new hardware, same workflow" failure: the failure text must carry the fix
  // command itself, never a bare exit code.
  const hint = host ? hostKeyFailureHint(host, r.stderr) : ''
  return hint ? `${line}\n${hint}` : line
}

/** Remote runtime version, or undefined when absent. */
export async function probeRemoteRuntime(target: SshTargetRef): Promise<string | undefined> {
  const r = await sshRun(target, buildRuntimeProbeCommand(), { timeoutMs: 30_000 })
  const v = r.stdout.trim().split('\n')[0] ?? ''
  return v && v !== 'MISSING' ? v : undefined
}

/** Remote app version, or undefined when absent. */
export async function probeRemoteApp(target: SshTargetRef, appVersion: string): Promise<string | undefined> {
  const r = await sshRun(target, buildAppProbeCommand(appVersion), { timeoutMs: 60_000 })
  const v = r.stdout.trim().split('\n')[0] ?? ''
  return v && v !== 'MISSING' ? v : undefined
}

export async function deployRuntimeToRemote(
  target: SshTargetRef,
  opts: DeployDiagOptions & { onLog?: (line: string) => void; onProgress?: (sent: number, total: number) => void; force?: boolean } = {},
): Promise<DeployOutcome> {
  const existing = await probeRemoteRuntime(target)
  if (existing === `v${NODE_RUNTIME.version}` && !opts.force) {
    opts.onLog?.(`runtime already in place: ${existing} (skipping push)`)
    return { ok: true, detail: `already in place ${existing}` }
  }
  const payload = await ensureRuntimePayload(opts)
  const script = decorate(buildRuntimePushScript(payload.shaHex), 'runtime', opts, 'runtime push')
  opts.onLog?.(`pushing runtime ${(payload.bytes / 1e6).toFixed(1)}MB (sha256 ${payload.shaHex.slice(0, 12)}…)`)
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 900_000, onProgress: opts.onProgress })
  if (r.code !== 0) return { ok: false, detail: `runtime push failed: ${tailLine(r, target.host)}` }
  const version = r.stdout.trim().split('\n').filter((l) => /^v\d/.test(l)).pop() ?? ''
  if (version !== `v${NODE_RUNTIME.version}`) return { ok: false, detail: `runtime version mismatch: ${version || '(no output)'}` }
  return { ok: true, detail: `pushed ${version}` }
}

export async function deployAppToRemote(
  target: SshTargetRef,
  appVersion: string,
  opts: DeployDiagOptions & { onLog?: (line: string) => void; onProgress?: (sent: number, total: number) => void; force?: boolean; tier?: AppPackTier } = {},
): Promise<DeployOutcome> {
  const existing = await probeRemoteApp(target, appVersion)
  if (existing === appVersion && !opts.force) {
    opts.onLog?.(`app already in place: ${existing} (skipping push)`)
    return { ok: true, detail: `already in place ${existing}` }
  }
  const payload = await ensureAppPayload(appVersion, opts)
  const script = decorate(buildAppPushScript(appVersion, payload.shaHex), 'app', opts, 'app push')
  opts.onLog?.(`pushing app ${(payload.bytes / 1e6).toFixed(1)}MB (sha512 ${payload.shaHex.slice(0, 12)}…)`)
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 1_800_000, onProgress: opts.onProgress })
  if (r.code !== 0) return { ok: false, detail: `app push failed: ${tailLine(r, target.host)}` }
  const version = r.stdout.trim().split('\n').filter((l) => /^\d+\.\d+\.\d+/.test(l)).pop() ?? ''
  if (version !== appVersion) return { ok: false, detail: `app version mismatch: ${version || '(no output)'}` }
  return { ok: true, detail: `pushed ${version}` }
}

/** Control side: the v2 engine binary, from the bin-cache contract (registry
 *  tarball → sha512 verified → extracted, chmod 755). Cached per version+target,
 *  re-verified by sha256 on every reuse. */
export async function ensureEngineBinary(opts: { version?: string; target?: string; force?: boolean; onLog?: (line: string) => void } = {}): Promise<PrepareResult & { version: string; target: string }> {
  const resolution = resolveEnginePinWithSource(opts.version)
  // Where the version came from must be visible. An explicit name (CLI/store
  // pin) is annotated by the caller; this speaks only for **self-derived**
  // results (OCRC_V2_PIN pin / following the control machine / fallback pin).
  if (!opts.version?.trim()) opts.onLog?.(enginePinLine(resolution.version, resolution.source))
  const version = resolution.version
  const target = opts.target ?? npmTargetFor('linux', 'x64')
  const bin = engineBinaryPath(version, target)
  const marker = `${bin}.sha256`
  if (existsSync(bin) && existsSync(marker) && !opts.force) {
    const sha = sha256Hex(bin)
    if (sha === readFileSync(marker, 'utf-8').trim()) {
      // sha256Hex is already hex, so `sha` and `shaHex` coincide here; both
      // fields exist so every caller sees one shape.
      return { file: bin, bytes: statSync(bin).size, sha, shaHex: sha, prepared: false, version, target }
    }
    opts.onLog?.(`engine cache checksum mismatch, refetching: ${bin}`)
    rmSync(bin, { force: true })
  }
  opts.onLog?.(`$ bin-cache: @opencode/cli-${target}@${version}`)
  const tgz = await cacheArtifact(version, target)
  const extracted = await extractBinary(tgz, engineCacheDir(version, target))
  const sha = sha256Hex(extracted)
  writeFileSync(`${extracted}.sha256`, `${sha}\n`)
  return { file: extracted, bytes: statSync(extracted).size, sha, shaHex: sha, prepared: true, version, target }
}

/** Remote: the engine version we deployed (undefined when absent). */
export async function probeRemoteEngine(target: SshTargetRef): Promise<string | undefined> {
  const r = await sshRun(target, buildDeployedEngineProbeCommand(), { timeoutMs: 30_000 })
  const v = r.stdout.trim().split('\n')[0] ?? ''
  return v && v !== 'MISSING' ? v : undefined
}

export async function deployEngineToRemote(
  target: SshTargetRef,
  opts: DeployDiagOptions & { version?: string; target?: string; onLog?: (line: string) => void; onProgress?: (sent: number, total: number) => void; force?: boolean } = {},
): Promise<EngineDeployOutcome> {
  const payload = await ensureEngineBinary(opts)
  const expected = `opencode v${payload.version}`
  const existing = await probeRemoteEngine(target)
  const path = `${instancePaths('x').engineDir}/opencode`
  if (existing === expected && !opts.force) {
    opts.onLog?.(`engine already in place: ${existing} (skipping push)`)
    return { ok: true, detail: `already in place ${expected}`, version: payload.version, path }
  }
  const script = decorate(buildEnginePushScript(payload.version, payload.shaHex), 'engine', opts, 'engine push')
  opts.onLog?.(`pushing engine ${payload.version} ${(payload.bytes / 1e6).toFixed(0)}MB (sha256 ${payload.shaHex.slice(0, 12)}…)`)
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 900_000, onProgress: opts.onProgress })
  if (r.code !== 0) return { ok: false, detail: `engine push failed: ${tailLine(r, target.host)}`, version: payload.version, path }
  const printed = r.stdout.trim().split('\n').filter((l) => /opencode v/.test(l)).pop() ?? ''
  if (printed !== expected) return { ok: false, detail: `engine version mismatch: ${printed || '(no output)'} (expected ${expected})`, version: payload.version, path }
  return { ok: true, detail: `pushed ${printed}`, version: payload.version, path }
}

/** The whole offline install path: runtime → engine → app. Order matters — the
 *  app script refuses to land without our runtime, and the engine version gate
 *  belongs *before* anything starts. */
export async function provisionOffline(
  target: SshTargetRef,
  appVersion: string,
  opts: DeployDiagOptions & { onLog?: (line: string) => void; onProgress?: (sent: number, total: number) => void; force?: boolean; engineVersion?: string; skipEngine?: boolean; tier?: AppPackTier; onStep?: (key: 'runtime' | 'engine' | 'app', phase: 'start' | 'done' | 'failed') => void } = {},
): Promise<{ ok: boolean; runtime: DeployOutcome; engine: EngineDeployOutcome; app: DeployOutcome }> {
  // Step events fire at real deploy boundaries only — start = the transfer is
  // beginning, done/failed = this deploy's own verdict. With skipEngine the
  // engine deploy never runs here, so it never fires here (the foreign-pin
  // verify branch in the bridge owns that step's events).
  opts.onStep?.('runtime', 'start')
  const runtime = await deployRuntimeToRemote(target, opts)
  if (!runtime.ok) {
    opts.onStep?.('runtime', 'failed')
    const why = { version: resolveEnginePin(opts.engineVersion), path: `${instancePaths('x').engineDir}/opencode` }
    return {
      ok: false,
      runtime,
      engine: { ok: false, detail: 'runtime not ready, skipping engine', ...why },
      app: { ok: false, detail: 'runtime not ready, skipping app' },
    }
  }
  opts.onStep?.('runtime', 'done')
  let engine: EngineDeployOutcome
  if (opts.skipEngine) {
    engine = { ok: true, detail: 'skipped by explicit pin (using the remote machine\'s existing engine)', version: opts.engineVersion ?? '', path: '' }
  } else {
    opts.onStep?.('engine', 'start')
    engine = await deployEngineToRemote(target, { ...opts, version: opts.engineVersion })
    opts.onStep?.('engine', engine.ok ? 'done' : 'failed')
  }
  opts.onStep?.('app', 'start')
  const app = await deployAppToRemote(target, appVersion, opts)
  opts.onStep?.('app', app.ok ? 'done' : 'failed')
  const ok = runtime.ok && engine.ok && app.ok
  if (ok) {
    // The success path must leave zero leftovers (including half a payload from
    // a previously killed apply); if the sweep fails it does not block the
    // install verdict — the next successful install sweeps again (each script's
    // own rm only covers its own main transfer).
    const r = await sshRun(target, buildStagingCleanupCommand(), { timeoutMs: 30_000 })
    if (r.code !== 0) opts.onLog?.('staging cleanup did not succeed (non-blocking; the next successful install sweeps again)')
  }
  return { ok, runtime, engine, app }
}

/** The exact scripts that would run on the far side — exported so the acceptance
 *  script can assert offline-safety from the outside instead of trusting us. */
export function offlineScriptInventory(appVersion: string, engineVersion: string = resolveEnginePin()): Array<{ what: string; script: string }> {
  return [
    { what: 'runtime-probe', script: buildRuntimeProbeCommand() },
    { what: 'app-probe', script: buildAppProbeCommand(appVersion) },
    { what: 'engine-probe', script: buildDeployedEngineProbeCommand() },
    { what: 'runtime-push', script: buildRuntimePushScript('0'.repeat(64)) },
    { what: 'engine-push', script: buildEnginePushScript(engineVersion, '0'.repeat(64)) },
    { what: 'app-push', script: buildAppPushScript(appVersion, 'ZGVhZGJlZWY=') },
    { what: 'app-slots-list', script: buildListAppSlotsCommand() },
    { what: 'app-slots-prune', script: buildPruneAppSlotsCommand([appVersion, '1.0.0.ocrc-bak']) },
    { what: 'staging-cleanup', script: buildStagingCleanupCommand() },
  ]
}

export { log }
