/**
 * Generic component assembly — the only surface shared with the components.
 *
 * ocrc no longer knows what reeve or deep-memory *are*. Each component ships a
 * `provision.json` that declares how it is installed (engine plugin, pinned
 * artifacts, openchamber extension, post-install checks); this module reads that
 * declaration, fetches the bytes, and places them. Adding a component is adding
 * a manifest, not editing ocrc.
 *
 * Air-gap rule: every remote step is a pure file operation (tar, sha256sum,
 * chmod, curl to the peer's own loopback). Nothing here makes the controlled
 * host reach the internet; downloads happen on the control side.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { proxyAwareFetch } from './bin-cache.js'
import { readLocalEffectiveConfig } from './instance-config.js'
import { sshRun, sshRunWithStdin, pushFileOverSsh } from './remote-instance-push.js'
import type { SshTargetRef } from './remote-instance.js'

export const COMPONENT_SCHEMA = 1

export type ComponentPluginKind = 'package' | 'directory'

export interface ComponentEnginePlugin {
  spec: string
  kind: ComponentPluginKind
  /** Directory fallback used when the peer cannot resolve a package name. */
  entry?: string
  requiresPeer?: string[]
}

export interface ComponentArtifact {
  id: string
  version: string
  url: string
  sha256: string
  size?: number
  dest: string
  mode?: string
}

export interface ComponentExtension {
  apiVersion: number
  id: string
  zip: string
  tag?: string
  capabilities?: string[]
  filesystem?: string[]
}

export type ComponentVerify =
  | { kind: 'file'; path: string; mode?: string; when?: 'directory' }
  | { kind: 'engine-plugin-loaded'; spec: string }
  | { kind: 'guest-installed'; id: string }

export interface ComponentManifest {
  schema: number
  name: string
  version: string
  license?: string
  host?: { node?: string; os?: string[]; arch?: string[] }
  enginePlugin?: ComponentEnginePlugin
  artifacts?: ComponentArtifact[]
  extension?: ComponentExtension
  configSync?: string[]
  verify?: ComponentVerify[]
  /** Component-declared options written into the peer's plugins array entry
   *  (object-entry form). A component uses it to ship e.g. `agents.hideBuiltins`
   *  to the peer — options travel with the component contract; ocrc does not
   *  hard-code component details. */
  pluginOptions?: Record<string, unknown>
}

/** One entry of the peer's plugins array: a bare path string, or an object form with options. */
export type PeerPluginEntry = string | { package: string; options: Record<string, unknown> }

export interface PreparedComponent {
  manifest: ComponentManifest
  /** Always present after preparation: directories are packed into a tarball. */
  tarball: string
  sha256: string
  /** Set when the source was a directory (kept for diagnostics). */
  directory?: string
}

// ── manifest parsing ────────────────────────────────────────────────────────

function fail(source: string, message: string): never {
  throw new Error(`${source}: ${message}`)
}

function requireString(source: string, value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(source, `${field} must be a non-empty string`)
  return value
}

/** Parse and validate a `provision.json`. Unknown keys are ignored on purpose:
 *  a newer component may add fields the current ocrc does not act on. */
export function parseComponentManifest(raw: unknown, source = 'provision.json'): ComponentManifest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail(source, 'must be a JSON object')
  const doc = raw as Record<string, unknown>
  if (doc.schema !== COMPONENT_SCHEMA) fail(source, `schema must be ${COMPONENT_SCHEMA} (got ${String(doc.schema)})`)
  const manifest: ComponentManifest = {
    schema: COMPONENT_SCHEMA,
    name: requireString(source, doc.name, 'name'),
    version: requireString(source, doc.version, 'version'),
  }
  if (doc.license !== undefined) manifest.license = requireString(source, doc.license, 'license')
  if (doc.host !== undefined) {
    if (typeof doc.host !== 'object' || doc.host === null) fail(source, 'host must be an object')
    const host = doc.host as Record<string, unknown>
    manifest.host = {
      node: host.node === undefined ? undefined : requireString(source, host.node, 'host.node'),
      os: Array.isArray(host.os) ? host.os.map((v) => requireString(source, v, 'host.os[]')) : undefined,
      arch: Array.isArray(host.arch) ? host.arch.map((v) => requireString(source, v, 'host.arch[]')) : undefined,
    }
  }
  if (doc.enginePlugin !== undefined) {
    if (typeof doc.enginePlugin !== 'object' || doc.enginePlugin === null) fail(source, 'enginePlugin must be an object')
    const plugin = doc.enginePlugin as Record<string, unknown>
    const kind = plugin.kind
    if (kind !== 'package' && kind !== 'directory') fail(source, 'enginePlugin.kind accepts only package | directory')
    manifest.enginePlugin = {
      spec: requireString(source, plugin.spec, 'enginePlugin.spec'),
      kind,
      entry: plugin.entry === undefined ? undefined : requireString(source, plugin.entry, 'enginePlugin.entry'),
      requiresPeer: Array.isArray(plugin.requiresPeer)
        ? plugin.requiresPeer.map((v) => requireString(source, v, 'enginePlugin.requiresPeer[]'))
        : undefined,
    }
  }
  if (doc.artifacts !== undefined) {
    if (!Array.isArray(doc.artifacts)) fail(source, 'artifacts must be an array')
    manifest.artifacts = doc.artifacts.map((entry, i) => {
      if (typeof entry !== 'object' || entry === null) fail(source, `artifacts[${i}] must be an object`)
      const a = entry as Record<string, unknown>
      const sha256 = requireString(source, a.sha256, `artifacts[${i}].sha256`).toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(sha256)) fail(source, `artifacts[${i}].sha256 must be 64 hex chars`)
      const dest = requireString(source, a.dest, `artifacts[${i}].dest`)
      if (!dest.startsWith('~/') && !dest.startsWith('/')) fail(source, `artifacts[${i}].dest must start with ~/ or be an absolute path`)
      return {
        id: requireString(source, a.id, `artifacts[${i}].id`),
        version: requireString(source, a.version, `artifacts[${i}].version`),
        url: requireString(source, a.url, `artifacts[${i}].url`),
        sha256,
        size: typeof a.size === 'number' ? a.size : undefined,
        dest,
        mode: a.mode === undefined ? undefined : requireString(source, a.mode, `artifacts[${i}].mode`),
      }
    })
  }
  if (doc.extension !== undefined) {
    if (typeof doc.extension !== 'object' || doc.extension === null) fail(source, 'extension must be an object')
    const e = doc.extension as Record<string, unknown>
    const zip = requireString(source, e.zip, 'extension.zip')
    if (!/^https:\/\//.test(zip) || !zip.endsWith('.zip')) fail(source, 'extension.zip must be an https .zip URL')
    manifest.extension = {
      apiVersion: typeof e.apiVersion === 'number' ? e.apiVersion : fail(source, 'extension.apiVersion must be a number'),
      id: requireString(source, e.id, 'extension.id'),
      zip,
      tag: e.tag === undefined ? undefined : requireString(source, e.tag, 'extension.tag'),
      capabilities: Array.isArray(e.capabilities)
        ? e.capabilities.map((v) => requireString(source, v, 'extension.capabilities[]'))
        : undefined,
      filesystem: Array.isArray(e.filesystem)
        ? e.filesystem.map((v) => requireString(source, v, 'extension.filesystem[]'))
        : undefined,
    }
  }
  if (doc.configSync !== undefined) {
    if (!Array.isArray(doc.configSync)) fail(source, 'configSync must be an array')
    manifest.configSync = doc.configSync.map((v) => requireString(source, v, 'configSync[]'))
  }
  if (doc.pluginOptions !== undefined) {
    if (typeof doc.pluginOptions !== 'object' || doc.pluginOptions === null || Array.isArray(doc.pluginOptions)) {
      fail(source, 'pluginOptions must be an object')
    }
    manifest.pluginOptions = doc.pluginOptions as Record<string, unknown>
  }
  if (doc.verify !== undefined) {
    if (!Array.isArray(doc.verify)) fail(source, 'verify must be an array')
    manifest.verify = doc.verify.map((entry, i) => {
      if (typeof entry !== 'object' || entry === null) fail(source, `verify[${i}] must be an object`)
      const v = entry as Record<string, unknown>
      if (v.kind === 'file') {
        const when = v.when === 'directory' ? 'directory' : undefined
        return {
          kind: 'file' as const,
          path: requireString(source, v.path, `verify[${i}].path`),
          mode: v.mode === undefined ? undefined : requireString(source, v.mode, `verify[${i}].mode`),
          when,
        }
      }
      if (v.kind === 'engine-plugin-loaded') {
        return { kind: 'engine-plugin-loaded' as const, spec: requireString(source, v.spec, `verify[${i}].spec`) }
      }
      if (v.kind === 'guest-installed') {
        return { kind: 'guest-installed' as const, id: requireString(source, v.id, `verify[${i}].id`) }
      }
      return fail(source, `verify[${i}].kind unrecognized (${String(v.kind)})`)
    })
  }
  return manifest
}

// ── reading manifests ───────────────────────────────────────────────────────

function tarBinary(): string {
  // Git-for-Windows ships GNU tar, which reads "C:" as a remote host.
  return process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
}

/** `tar -xOf` single-member read, for "is it there" probes only: a missing
 *  member is the **expected branch** (B-class artifacts such as engines have no
 *  provision.json), and letting tar's stderr through to the parent process
 *  would print a "Not found in archive" line of noise on every apply — silence
 *  it; the caller's catch branch owns the failure semantics. */
function tarReadMember(tarball: string, member: string): string {
  return execFileSync(tarBinary(), ['-xOf', tarball, member], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

/** npm's version authority is `package.json`; `provision.json` is only an
 *  install contract and its version drifts. Truth lives in package.json here —
 *  otherwise what gets installed, what the logs say and what the cache is named
 *  disagree, and operators reinstall over and over. */
function reconcileVersion(manifest: ComponentManifest, packageJsonText: string | null): ComponentManifest {
  if (!packageJsonText) return manifest
  try {
    const v = (JSON.parse(packageJsonText) as { version?: unknown }).version
    if (typeof v === 'string' && v.length > 0 && v !== manifest.version) return { ...manifest, version: v }
  } catch {
    /* a broken package.json keeps the contract's version; it must not block install */
  }
  return manifest
}

export function readManifestFromDir(dir: string): ComponentManifest {
  const file = join(dir, 'provision.json')
  if (!existsSync(file)) throw new Error(`${dir}: no provision.json (a component must ship its own install contract)`)
  const manifest = parseComponentManifest(JSON.parse(readFileSync(file, 'utf8')), file)
  const pkgFile = join(dir, 'package.json')
  return reconcileVersion(manifest, existsSync(pkgFile) ? readFileSync(pkgFile, 'utf8') : null)
}

export function readManifestFromTarball(tarball: string): ComponentManifest {
  let text: string
  try {
    text = tarReadMember(tarball, 'package/provision.json')
  } catch {
    throw new Error(`${tarball}: no package/provision.json in the package`)
  }
  const manifest = parseComponentManifest(JSON.parse(text), `${tarball}:package/provision.json`)
  let pkgText: string | null = null
  try {
    pkgText = tarReadMember(tarball, 'package/package.json')
  } catch {
    /* no package.json: keep the contract version */
  }
  return reconcileVersion(manifest, pkgText)
}

// ── preparation (control side) ──────────────────────────────────────────────

export function componentCacheDir(): string {
  const home = process.env.OCRC_HOME ?? join(homedir(), '.ocrc')
  return join(home, 'component-cache')
}

export function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Pack a directory as `package/…` so the same remote unpack step works for a
 *  repo checkout and for an npm tarball. */
function packDirectory(dir: string): string {
  const staging = join(tmpdir(), `ocrc-component-${process.pid}-${Date.now()}`)
  const target = join(staging, 'package')
  mkdirSync(target, { recursive: true })
  cpSync(dir, target, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return name !== 'node_modules' && name !== '.git' && name !== '.zcode'
    },
  })
  const out = `${staging}.tgz`
  execFileSync(tarBinary(), ['-czf', out, '-C', staging, 'package'])
  rmSync(staging, { recursive: true, force: true })
  return out
}

/** Locate `npm-cli.js` so `npm pack` can run as `node <npm-cli.js>` — argv
 *  straight to node, no shell. Covers the layouts we actually meet: npm's own
 *  `npm_execpath` (running under npm scripts), the Windows/macOS installer
 *  layout (`<node dir>/node_modules/npm`) and the POSIX prefix layout
 *  (`<node dir>/../lib/node_modules/npm`). */
function findNpmCliJs(): string | undefined {
  const candidates: string[] = []
  const viaEnv = process.env.npm_execpath
  if (viaEnv && /npm-cli\.js$/.test(viaEnv.replaceAll('\\', '/')) && existsSync(viaEnv)) candidates.push(viaEnv)
  const nodeDir = dirname(process.execPath)
  candidates.push(
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  )
  return candidates.find((c) => existsSync(c))
}

/** The shell-free `npm pack` invocation shape (pure; tests lock the injection
 *  surface). Throws on:
 *   · a spec an npm parser could read as its own flag (empty / leading `-`) —
 *     argument injection;
 *   · win32 with no locatable npm-cli.js — fail-closed. The old route was
 *     `spawn('npm.cmd', …, { shell: true })`: Node 24 refuses to spawn `.cmd`
 *     without a shell, and `shell: true` put the spec straight onto a cmd.exe
 *     line. `node <npm-cli.js> pack <spec>` needs no shell anywhere. */
export function npmPackInvocation(
  spec: string,
  platform: string,
  execPath: string,
  npmCli?: string,
): { command: string; args: string[] } {
  const trimmed = spec.trim()
  if (trimmed === '' || trimmed.startsWith('-')) {
    throw new Error(`invalid component npm spec (empty or leading - would be parsed as an npm flag): ${JSON.stringify(spec)}`)
  }
  if (platform === 'win32') {
    if (!npmCli) {
      throw new Error('cannot find npm-cli.js on Windows (<node dir>/node_modules/npm/bin/npm-cli.js) — npm pack refuses to run through a shell; fix the Node install layout or set npm_execpath')
    }
    return { command: execPath, args: [npmCli, 'pack', spec] }
  }
  return { command: 'npm', args: ['pack', spec] }
}

function packNpmSpec(spec: string): string {
  const dir = join(tmpdir(), `ocrc-npm-${process.pid}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const inv = npmPackInvocation(spec, process.platform, process.execPath, findNpmCliJs())
  try {
    execFileSync(inv.command, [...inv.args, '--silent', '--pack-destination', dir], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
  const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'))
  if (!tgz) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`npm pack ${spec}: produced no tgz`)
  }
  return join(dir, tgz)
}

/** Tarball classification probe: provision.json present → component; only
 *  package.json → plain (class B); neither extractable → corrupt (broken tgz,
 *  class D). A provision.json that exists but fails to parse also reports
 *  corrupt — an invalid provision.json counts as a fetch failure (D), not B. */
export type TarballProbe =
  | { kind: 'component'; manifest: ComponentManifest }
  | { kind: 'plain' }
  | { kind: 'corrupt'; message: string }

export function probeTarball(tarball: string): TarballProbe {
  let provision: string | null = null
  try {
    provision = tarReadMember(tarball, 'package/provision.json')
  } catch {
    /* no package/provision.json, or not a tarball at all */
  }
  if (provision !== null) {
    try {
      return { kind: 'component', manifest: readManifestFromTarball(tarball) }
    } catch (err) {
      return { kind: 'corrupt', message: `invalid provision.json: ${(err as Error).message}` }
    }
  }
  try {
    execFileSync(tarBinary(), ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return { kind: 'corrupt', message: 'broken tgz or not an npm package layout (a package/ prefix is expected)' }
  }
  return { kind: 'plain' }
}

/** Exact-version npm spec → `name (scope stripped)-version`, the cache
 *  short-circuit key. Range/`latest` forms return null (no short-circuit — the
 *  content is not unique, a cache key would lie). */
function exactNpmVersion(spec: string): { scopeless: string; version: string } | null {
  const m = /^(?:(@[^/@]+)\/)?([^/@]+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(spec.trim())
  if (!m) return null
  return { scopeless: m[2]!, version: m[3]! }
}

/** npm spec fetch (cache short-circuit): an exact version first checks
 *  `<component-cache>/<scopeless name>-<version>.tgz` and reuses it when
 *  present (the panel's "config diff" tab fetches on open — without the
 *  short-circuit every open runs npm pack, and the tab hard-fails when the
 *  control side is offline). After packing, the cache is keyed by the
 *  manifest's name-version (same naming as the existing cache); a package
 *  without provision.json comes back as plain (class B) and is still cached
 *  (name from the package's own package.json) so the next classification works
 *  offline too. */
export function fetchNpmSpec(
  spec: string,
): { kind: 'component'; manifest: ComponentManifest; tarball: string; sha256: string } | { kind: 'plain'; tarball?: string } {
  const cache = componentCacheDir()
  const exact = exactNpmVersion(spec)
  if (exact) {
    const cached = join(cache, `${exact.scopeless}-${exact.version}.tgz`)
    if (existsSync(cached)) {
      const probe = probeTarball(cached)
      if (probe.kind === 'component') return { kind: 'component', manifest: probe.manifest, tarball: cached, sha256: sha256File(cached) }
      if (probe.kind === 'plain') return { kind: 'plain', tarball: cached }
      // Cache file corrupt: fall through and re-pack (a successful pack overwrites the cache below).
    }
  }
  const packed = packNpmSpec(spec)
  try {
    const probe = probeTarball(packed)
    if (probe.kind === 'corrupt') throw new Error(`${spec}: ${probe.message}`)
    mkdirSync(cache, { recursive: true })
    if (probe.kind === 'component') {
      const cached = join(cache, `${probe.manifest.name}-${probe.manifest.version}.tgz`)
      if (!existsSync(cached) || sha256File(cached) !== sha256File(packed)) {
        writeFileSync(cached, readFileSync(packed), { mode: 0o644 })
      }
      return { kind: 'component', manifest: probe.manifest, tarball: cached, sha256: sha256File(cached) }
    }
    try {
      const pkg = JSON.parse(tarReadMember(packed, 'package/package.json')) as { name?: unknown; version?: unknown }
      const name = typeof pkg.name === 'string' && pkg.name ? (pkg.name.includes('/') ? pkg.name.split('/').pop()! : pkg.name) : undefined
      if (name && typeof pkg.version === 'string' && pkg.version) {
        const cached = join(cache, `${name}-${pkg.version}.tgz`)
        if (!existsSync(cached) || sha256File(cached) !== sha256File(packed)) {
          writeFileSync(cached, readFileSync(packed), { mode: 0o644 })
        }
        return { kind: 'plain', tarball: cached }
      }
    } catch {
      /* unreadable package name/version → do not cache; classification still returns plain */
    }
    return { kind: 'plain' }
  } finally {
    // The pack temp directory (hosting the tgz) is cleaned on every exit: the
    // bytes are already stored by name in the component-cache, and `ocrc-npm-*`
    // directories must not pile up in the system temp forever.
    rmSync(dirname(packed), { recursive: true, force: true })
  }
}

/** Resolve a `--component` argument: a directory, a local `.tgz`, or an npm spec.
 *  Explicit-source behavior is unchanged: any error (no provision.json, broken
 *  tgz, npm pack failure) throws. */
export async function prepareComponent(source: string): Promise<PreparedComponent> {
  let tarball: string
  let temporary: string | undefined
  let directory: string | undefined
  let manifest: ComponentManifest
  if (existsSync(source) && statSync(source).isDirectory()) {
    directory = source
    manifest = readManifestFromDir(source)
    tarball = packDirectory(source)
    temporary = tarball
  } else if (existsSync(source)) {
    // The caller's own tarball: never delete it after caching.
    manifest = readManifestFromTarball(source)
    tarball = source
  } else {
    const fetched = fetchNpmSpec(source)
    if (fetched.kind === 'plain') throw new Error(`${source}: no provision.json in the package (a component must ship its own install contract)`)
    manifest = fetched.manifest
    tarball = fetched.tarball
  }
  const cache = componentCacheDir()
  mkdirSync(cache, { recursive: true })
  const cached = join(cache, `${manifest.name}-${manifest.version}.tgz`)
  if (!existsSync(cached) || sha256File(cached) !== sha256File(tarball)) {
    writeFileSync(cached, readFileSync(tarball), { mode: 0o644 })
  }
  if (temporary) rmSync(temporary, { force: true })
  return { manifest, tarball: cached, sha256: sha256File(cached), directory }
}

// ── component source resolution (step 2 · decided at fetch time) ─────────────

/** One resolved component source: class A (has provision.json, goes through the
 *  install/directory-entry channel). */
export interface DerivedComponent {
  prepared: PreparedComponent
  /** Explicit `--component` source (behavior unchanged: the sync path also
   *  unconditionally writes a directory entry, and errors hard-fail). */
  explicit: boolean
  /** The entry's index in the plugins array (1-based; explicit sources number
   *  by appearance). */
  index: number
  raw: string
  /** The options that came with an object entry (deep-merged with
   *  manifest.pluginOptions, the entry value wins). */
  options?: Record<string, unknown>
  sourceKind: 'directory' | 'tarball' | 'npm'
}

/** One fetch failure (class D): collected with a note on the sync-only path;
 *  apply/prepare/bootstrap throw directly. */
export interface ComponentSourceFailure {
  index: number
  raw: string
  message: string
}

export interface ComponentSourceResolution {
  /** Class A: has provision.json (explicit --component + config-derived
   *  directory/tgz/npm). */
  components: DerivedComponent[]
  /** Entry-only sync: (1) pass-through, (3) git/URL, (4) npm strings without
   *  provision.json (class B). */
  syncEntries: PeerPluginEntry[]
  /** Local-only entries not written to the remote: (2) missing path / directory
   *  without provision.json, local tgz without provision.json, broken object,
   *  fetch failure (sync-only path: that package's entry is left untouched, no
   *  npm string written). */
  excludedLocal: PeerPluginEntry[]
  /** Class-A component names (apply writes the directory entry once installed;
   *  the sync path decides after probing the peer). */
  names: string[]
  notes: string[]
  failures: ComponentSourceFailure[]
}

export interface ResolveComponentSourcesOptions {
  /** Explicit `--component` sources: behavior unchanged, any error still
   *  hard-fails (rethrows the original error). */
  components?: readonly string[]
  /** `--with-components`: fetch sources = the plugins array of the control
   *  side's opencode.json(c). */
  componentsFromConfig?: boolean
  /** Control-side config directory (default `~/.config/opencode`; the bridge
   *  passes its manager-level localConfigDir). */
  configDir?: string
  /** Sync-only paths (config-diff / sync-config / panel): a unreadable config
   *  or a failed fetch must not sink the whole operation — collected as
   *  notes/failures/excluded, never thrown. */
  syncOnly?: boolean
}

/** The single entry point for component source resolution: explicit sources +
 *  control-side config-derived sources, a two-step classification producing
 *  A/B/D results and every note. The CLI's five call sites and the bridge's
 *  panel path all go through here. */
export async function resolveComponentSources(opts: ResolveComponentSourcesOptions = {}): Promise<ComponentSourceResolution> {
  const out: ComponentSourceResolution = { components: [], syncEntries: [], excludedLocal: [], names: [], notes: [], failures: [] }

  // Explicit --component sources: behavior unchanged. Any error still
  // hard-fails — the error is prepareComponent's original error (no "entry N"
  // wrapping, so scripts matching the old text keep working).
  for (const source of opts.components ?? []) {
    const prepared = await prepareComponent(source)
    const isDir = existsSync(source) && statSync(source).isDirectory()
    out.components.push({
      prepared,
      explicit: true,
      index: out.components.length + 1,
      raw: source,
      sourceKind: isDir ? 'directory' : existsSync(source) ? 'tarball' : 'npm',
    })
    out.names.push(prepared.manifest.name)
  }

  if (!opts.componentsFromConfig) return out

  // A module cycle exists with instance-config (it statically imports nameOf
  // and friends from this module): the mutual references only happen at call
  // time, never during module evaluation, so the ESM cycle is safe.
  const cfg = readLocalEffectiveConfig({ dir: opts.configDir })
  if (cfg.layers.length === 0) {
    if (opts.syncOnly) {
      out.notes.push(`no opencode.json/jsonc on the control side (${cfg.dir}); no component sources carried`)
      return out
    }
    throw new Error(`cannot read the control side's config: no opencode.json/jsonc under ${cfg.dir} — --with-components has no readable component source`)
  }
  if (cfg.layerErrors.length > 0) {
    const detail = cfg.layerErrors.join('; ')
    if (opts.syncOnly) {
      out.notes.push(`the control side's config has parse errors (${detail}); no component sources carried`)
      return out
    }
    throw new Error(`failed to parse the control side's config: ${detail} — no component sources carried`)
  }
  const plugins = cfg.effective.plugins
  if (plugins === undefined) return out
  if (!Array.isArray(plugins)) {
    out.notes.push('the control side\'s config plugins is not an array — no component sources carried')
    return out
  }
  // Both layers carry plugins: say so explicitly — the array is a leaf, and the
  // jsonc (later layer) overrides the json wholesale.
  const layersWithPlugins = cfg.layers.filter((l) => l.parsed && Array.isArray((l.parsed as Record<string, unknown>).plugins))
  if (layersWithPlugins.length > 1) {
    out.notes.push(`both opencode.json and opencode.jsonc on the control side declare plugins: ${cfg.layers[cfg.layers.length - 1]?.basename ?? 'opencode.jsonc'} wins`)
  }

  const classified = sourcesFromPlugins(plugins, { configDir: cfg.dir })
  out.notes.push(...classified.notes)
  out.excludedLocal.push(...classified.excluded)
  out.syncEntries.push(...classified.keep)

  for (const fetch of classified.fetches) {
    try {
      if (fetch.sourceKind === 'npm') {
        const fetched = fetchNpmSpec(fetch.spec)
        if (fetched.kind === 'plain') {
          // Class B: fetched (pack succeeded) but no provision.json — sync the
          // entry only, no package.
          out.syncEntries.push(fetch.entry)
          out.notes.push(`entry ${fetch.index} \`${fetch.raw}\` is not an ocrc component: synced the entry only, no package (when the remote machine has internet, or reaches the control side through the relay, the engine installs it itself; if neither holds, this plugin never appears)`)
          continue
        }
        out.components.push({
          prepared: { manifest: fetched.manifest, tarball: fetched.tarball, sha256: fetched.sha256 },
          explicit: false,
          index: fetch.index,
          raw: fetch.raw,
          options: fetch.options,
          sourceKind: 'npm',
        })
        out.names.push(fetched.manifest.name)
        continue
      }
      if (fetch.sourceKind === 'tarball') {
        const probe = probeTarball(fetch.spec)
        if (probe.kind === 'plain') {
          // A local tgz without provision.json: the remote machine has no such
          // file, so writing the local path there is meaningless.
          out.excludedLocal.push(fetch.entry)
          out.notes.push(`entry ${fetch.index} \`${fetch.raw}\`: local control-side plugin package (no provision.json); the remote machine has no such file — not written to the remote machine`)
          continue
        }
        if (probe.kind === 'corrupt') throw new Error(probe.message)
      }
      const prepared = await prepareComponent(fetch.spec)
      out.components.push({
        prepared,
        explicit: false,
        index: fetch.index,
        raw: fetch.raw,
        options: fetch.options,
        sourceKind: fetch.sourceKind,
      })
      out.names.push(prepared.manifest.name)
    } catch (err) {
      const message = (err as Error).message
      if (opts.syncOnly) {
        // Class D is not fatal on the sync-only path: that package's entry is
        // left untouched (no npm string written, the peer's directory entry
        // untouched) and a note is collected.
        out.failures.push({ index: fetch.index, raw: fetch.raw, message })
        out.excludedLocal.push(fetch.entry)
        out.notes.push(`entry ${fetch.index} \`${fetch.raw}\` failed to fetch, skipped: the entry is left untouched as-is (${message})`)
      } else {
        throw new Error(`entry ${fetch.index} \`${fetch.raw}\` of the control side's plugins failed to fetch: ${message} — fallback: use an explicit source (e.g. apply <id> --component <dir>) without --with-components`)
      }
    }
  }
  return out
}

/** Thin wrapper over component source resolution: reads the plugins array from
 *  both control-side config layers and classifies syntactically, returning the
 *  sources to fetch. An unreadable config (no layer at all / parse failure)
 *  throws with the layer named, matching the CLI `--with-components` fatal
 *  semantics; the full A/B/D classification and notes go through
 *  resolveComponentSources. */
export function defaultComponentSources(opts: { dir?: string } = {}): string[] {
  const cfg = readLocalEffectiveConfig({ dir: opts.dir })
  if (cfg.layers.length === 0) {
    throw new Error(`cannot read the control side's config: no opencode.json/jsonc under ${cfg.dir}`)
  }
  if (cfg.layerErrors.length > 0) {
    throw new Error(`failed to parse the control side's config: ${cfg.layerErrors.join('; ')} — no component sources carried`)
  }
  const plugins = cfg.effective.plugins
  if (!Array.isArray(plugins)) return []
  return sourcesFromPlugins(plugins, { configDir: cfg.dir }).fetches.map((f) => f.spec)
}

// ── component sources: the plugins array of the control side's opencode config ─
// ocrc reads the control side's config; it does not maintain its own component
// inventory. The fetch sources for `--with-components` are the `plugins` array
// merged from the control side's two opencode.json(c) layers. Classification
// has two steps:
//   step 1 · syntactic classification (sourcesFromPlugins — pure, offline):
//     decide "what is this entry" one by one;
//   step 2 · decided at fetch time (resolveComponentSources) — an entry that
//     goes to fetch is classified A (has provision.json, install channel) /
//     B (without, entry synced only) / D (fetch failed — fatal for
//     apply/prepare/bootstrap, note-only on the sync-only path) once its bytes
//     are in hand.
// Engine-side semantics follow opencode's core/src/config/plugin/source.ts:
// string entries are the target; `-x` is a removal operator; an object form
// {package, options} carries its options with the entry.

/** Directory entry → component name: `…/.ocrc/components/<n>/package` (a
 *  trailing slash optional) yields `<n>`; anything else returns null. nameOf's
 *  directory branch and the bare-sync name reverse lookup share this one
 *  regex — the reverse lookup accepts only this one shape: an npm string in
 *  the peer's plugins proves nothing about a component directory on the peer. */
export function componentDirName(entry: string): string | null {
  const dir = /\/\.ocrc\/components\/([^/]+)\/package\/?$/.exec(entry.trim())
  return dir ? dir[1]! : null
}

/** Same-package decision (pinned). An npm string is version-stripped to its
 *  name — **the scope is kept**: `@bd7pil/reeve` → `@bd7pil/reeve`; a peer
 *  directory entry `…/.ocrc/components/<n>/package` yields `<n>`.
 *  Why the plan's literal "strip the scope" (`@bd7pil/reeve` → `reeve`) is NOT
 *  done: that would make `@other/reeve@1.0.0` (the peer user's own plugin)
 *  same-package with the component `reeve`, and mergePeerPluginEntries would
 *  delete it as "our stale entry with no new entry" — the negative case
 *  explicitly requires `@other/reeve` to not match and not be deleted. The
 *  same-package decision between `@bd7pil/reeve` and `reeve` is covered by the
 *  component identity set (manifest.name + version-stripped enginePlugin.spec
 *  name), see componentIdentity(). `-x`, URLs, `opencode.*`, empty strings
 *  return null (never same-package). */
export function nameOf(entry: string): string | null {
  const s = entry.trim()
  if (!s || s.startsWith('-')) return null
  const dirName = componentDirName(s)
  if (dirName !== null) return dirName
  if (/^opencode\./.test(s) || /^https?:\/\//i.test(s) || /^git(\+|@|:)/i.test(s) || /^ssh:\/\//i.test(s)) return null
  // npm string version strip: everything after the last @ is the version
  // (@bd7pil/reeve@0.5.0 → @bd7pil/reeve).
  const at = s.lastIndexOf('@')
  const name = at > 0 ? s.slice(0, at) : s
  return name || null
}

/** A component's same-package identity set: its own name + the engine spec's
 *  version-stripped name. A peer entry whose nameOf hits the set is "our stale
 *  entry" (replaceable in place / deletable); the two negative cases
 *  (`reeve-tools@…`, `@other/reeve@…`) are not in it. */
export function componentIdentity(manifest: ComponentManifest): string[] {
  const ids = [manifest.name]
  const spec = manifest.enginePlugin ? nameOf(manifest.enginePlugin.spec) : null
  if (spec && !ids.includes(spec)) ids.push(spec)
  return ids
}

/** A peer entry's `package` field: the string itself, or the object form's `package`. Null otherwise. */
export function pluginEntryPackage(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { package?: unknown }).package === 'string') {
    return (v as { package: string }).package
  }
  return null
}

/** A stable key for an entry (JSON): dedup of equal values — object entries with
 *  equal values but different references must dedup too. */
export function pluginEntryKey(v: unknown): string {
  return JSON.stringify(v)
}

export const pluginEntryRaw = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v))

/** Local-path shape (syntactic, no disk access): `./`, `../`, absolute paths,
 *  `file://`, drive letters, plus `~/` (expanded against the user's home — the
 *  engine treats it as a path; treating it as an npm spec would fetch wrongly). */
export function isLocalPathSpec(spec: string): boolean {
  const s = spec.trim()
  if (!s) return false
  if (s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../') || s.startsWith(`.${sep}`) || s.startsWith(`..${sep}`)) return true
  if (s.startsWith('/') || s.startsWith('\\')) return true
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true
  if (/^file:/i.test(s)) return true
  if (s === '~' || s.startsWith('~/') || s.startsWith(`~${sep}`)) return true
  return false
}

function isUrlSpec(spec: string): boolean {
  return /^https?:\/\//i.test(spec) || /^git\+/i.test(spec) || /^git@/i.test(spec) || /^git:\/\//i.test(spec) || /^ssh:\/\//i.test(spec)
}

/** Relative paths resolve against the config dir; `~` expands to the user's
 *  home; file:// converts back to a local path. */
function resolveLocalPathSpec(spec: string, configDir: string): string {
  const s = spec.trim()
  if (/^file:\/\//i.test(s)) {
    try { return fileURLToPath(s) } catch { return s }
  }
  if (/^file:/i.test(s)) return s.slice('file:'.length)
  if (s === '~' || s.startsWith('~/') || s.startsWith(`~${sep}`)) {
    return join(process.env.HOME ?? process.env.USERPROFILE ?? '', s.slice(1))
  }
  if (isAbsolute(s)) return s
  return resolve(configDir, s)
}

export type ClassifiedPluginEntry =
  | { kind: 'pass-through'; entry: PeerPluginEntry; pkg: string }
  | { kind: 'local-path'; entry: PeerPluginEntry; pkg: string; abs: string; exists: boolean; isDir: boolean; hasProvision: boolean; options?: Record<string, unknown> }
  | { kind: 'url'; entry: PeerPluginEntry; pkg: string; options?: Record<string, unknown> }
  | { kind: 'npm-spec'; entry: PeerPluginEntry; pkg: string; options?: Record<string, unknown> }
  | { kind: 'unusable'; entry: PeerPluginEntry; reason: string }

/** Syntactic classification of one plugins entry (step 1, offline — except the
 *  exists/provision probe for local paths).
 *  (1) `-x` removal operators and `opencode.*` built-in selectors →
 *     pass-through (synced as-is);
 *  (2) local paths → local-path (with probe results; only fetched when it exists
 *     and carries provision.json);
 *  (3) git / http(s) URLs → url (entry synced only);
 *  (4) everything else → npm-spec (fetched);
 *  (5) object entries {package, options} run (1)–(4) on package, options travel
 *     with the entry. */
export function classifyPluginEntry(value: unknown, configDir: string): ClassifiedPluginEntry {
  let entry: PeerPluginEntry
  let spec: string
  let options: Record<string, unknown> | undefined
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as { package?: unknown; options?: unknown }
    entry = value as PeerPluginEntry
    if (typeof o.package !== 'string' || o.package.trim() === '') {
      return { kind: 'unusable', entry, reason: 'object entry\'s package is not a non-empty string' }
    }
    if (o.options !== undefined && (!o.options || typeof o.options !== 'object' || Array.isArray(o.options))) {
      return { kind: 'unusable', entry, reason: 'object entry\'s options is not an object' }
    }
    options = o.options as Record<string, unknown> | undefined
    spec = o.package.trim()
  } else if (typeof value === 'string' && value.trim() !== '') {
    entry = value
    spec = value.trim()
  } else {
    return { kind: 'unusable', entry: String(value), reason: 'entry is neither a string nor a {package, options} object' }
  }
  if (spec === '-') return { kind: 'unusable', entry, reason: 'removal operator missing its target (the engine\'s source.ts requires a target after -)' }
  if (spec.startsWith('-')) return { kind: 'pass-through', entry, pkg: spec }
  if (spec.startsWith('opencode.')) return { kind: 'pass-through', entry, pkg: spec }
  if (isLocalPathSpec(spec)) {
    const abs = resolveLocalPathSpec(spec, configDir)
    const exists = existsSync(abs)
    const isDir = exists && statSync(abs).isDirectory()
    const hasProvision = isDir && existsSync(join(abs, 'provision.json'))
    return { kind: 'local-path', entry, pkg: spec, abs, exists, isDir, hasProvision, options }
  }
  if (isUrlSpec(spec)) return { kind: 'url', entry, pkg: spec, options }
  return { kind: 'npm-spec', entry, pkg: spec, options }
}

/** One derived source to fetch ((2) local paths/local tgz with provision.json +
 *  (4) npm specs). */
export interface DerivedSourceFetch {
  /** The entry's index in the plugins array (1-based; used to name an entry in
   *  errors). */
  index: number
  /** The original text (used by notes and errors to name the entry). */
  raw: string
  /** Fetch source: an absolute local path (directory or tgz) or an npm spec. */
  spec: string
  /** The original entry (object entries carry options; matched by its exact
   *  shape when the sync path excludes/rewrites). */
  entry: PeerPluginEntry
  options?: Record<string, unknown>
  sourceKind: 'directory' | 'tarball' | 'npm'
}

export interface ClassifiedPlugins {
  fetches: DerivedSourceFetch[]
  /** (1) pass-through and (3) URLs: entries synced as-is (written into the peer's
   *  plugins). */
  keep: PeerPluginEntry[]
  /** Not written to the remote: missing local path / no provision.json, broken
   *  object (a local tgz without provision.json is only known at fetch time,
   *  where resolveComponentSources appends it here). */
  excluded: PeerPluginEntry[]
  notes: string[]
}

/** Step 1 · syntactic classification (pure, offline — except the
 *  exists/provision probe for local paths): decide "what is this entry" for
 *  each config-derived source; fetchable ones go to fetches, as-is-synced ones
 *  to keep, not-written-to-the-remote ones to excluded with a note. Notes carry
 *  the entry index and original text. */
export function sourcesFromPlugins(plugins: readonly unknown[], opts: { configDir: string }): ClassifiedPlugins {
  const out: ClassifiedPlugins = { fetches: [], keep: [], excluded: [], notes: [] }
  plugins.forEach((value, i) => {
    const index = i + 1
    const raw = pluginEntryRaw(value)
    const c = classifyPluginEntry(value, opts.configDir)
    switch (c.kind) {
      case 'pass-through':
        out.keep.push(c.entry)
        break
      case 'url':
        out.keep.push(c.entry)
        out.notes.push(`entry ${index} \`${raw}\`: git/URL plugin carried no package — entry synced only (the remote machine fetches it itself)`)
        break
      case 'unusable':
        out.excluded.push(c.entry)
        out.notes.push(`entry ${index} \`${raw}\`: unrecognized entry (${c.reason}) — not written to the remote machine`)
        break
      case 'npm-spec':
        out.fetches.push({ index, raw, spec: c.pkg, entry: c.entry, options: c.options, sourceKind: 'npm' })
        break
      case 'local-path':
        if (!c.exists) {
          out.excluded.push(c.entry)
          out.notes.push(`entry ${index} \`${raw}\`: local path does not exist — not written to the remote machine`)
          break
        }
        if (!c.isDir) {
          // Local tgz: whether it carries provision.json is only known at fetch
          // time (tar probe), so it goes to fetch.
          out.fetches.push({ index, raw, spec: c.abs, entry: c.entry, options: c.options, sourceKind: 'tarball' })
          break
        }
        if (!c.hasProvision) {
          out.excluded.push(c.entry)
          out.notes.push(`entry ${index} \`${raw}\`: control-side local plugin (no provision.json); the remote machine has no such path — not written to the remote machine`)
          break
        }
        out.fetches.push({ index, raw, spec: c.abs, entry: c.entry, options: c.options, sourceKind: 'directory' })
        break
    }
  })
  return out
}

// ── remote install scripts ──────────────────────────────────────────────────

export function componentRemoteDir(manifest: ComponentManifest): string {
  return `$HOME/.ocrc/components/${manifest.name}`
}

/** The value written into the engine's v2 `plugins` array.
 *  `kind` defaults to the manifest's own; ocrc's install path forces
 *  `directory` because it pushed the bytes and the peer may be air-gapped. */
export function pluginEntryFor(
  manifest: ComponentManifest,
  remoteHome: string,
  kind: ComponentPluginKind = manifest.enginePlugin?.kind ?? 'package',
): string | undefined {
  if (!manifest.enginePlugin) return undefined
  return kind === 'directory'
    ? `${remoteHome}/.ocrc/components/${manifest.name}/package`
    : manifest.enginePlugin.spec
}

/** Script that unpacks an already-pushed tarball atomically and keeps the old
 *  tree as `.ocrc-bak` (one level, so a failed second install is recoverable). */
export function buildComponentUnpackScript(manifest: ComponentManifest, tarballName: string): string {
  const dir = componentRemoteDir(manifest)
  return [
    'set -e',
    `D="${dir}"`,
    `T="$D/${tarballName}"`,
    '[ -f "$T" ] || { echo "component tarball missing" >&2; exit 1; }',
    'rm -rf "$D.next" && mkdir -p "$D.next"',
    'tar xzf "$T" -C "$D.next"',
    '[ -f "$D.next/package/package.json" ] || { echo "component tree has no package.json" >&2; exit 1; }',
    'rm -rf "$D.bak"',
    'if [ -d "$D" ]; then mv "$D" "$D.bak"; fi',
    'mv "$D.next" "$D"',
    'echo component-unpacked',
  ].join('\n')
}

export function buildArtifactProbeCommand(dest: string): string {
  const f = dest.replace(/^~\//, '$HOME/')
  return `f="${f}"; if [ -f "$f" ]; then sha256sum "$f" | cut -d" " -f1; else echo MISSING; fi`
}

export function buildArtifactPushScript(dest: string, sha256: string, mode = '0644'): string {
  const f = dest.replace(/^~\//, '$HOME/')
  return [
    'set -e',
    `D="${dirname(f)}"`,
    `F="${f}"`,
    'mkdir -p "$D"',
    'cat > "$F.part"',
    `echo "${sha256}  $F.part" | sha256sum -c - >/dev/null`,
    'if [ -f "$F" ]; then cp -p "$F" "$F.ocrc-bak" 2>/dev/null || true; fi',
    'mv "$F.part" "$F"',
    `chmod ${mode} "$F"`,
    `echo "${sha256}  $F" | sha256sum -c - >/dev/null`,
    'echo artifact-ok',
  ].join('\n')
}

export function buildExtensionInstallScript(o: {
  port: number
  zipPath: string
  id: string
  capabilities: readonly string[]
}): string {
  const granted = o.capabilities.length > 0 ? o.capabilities.join(',') : 'sessions'
  return [
    'set -e',
    'PW="${OPENCHAMBER_UI_PASSWORD:-}"',
    '[ -n "$PW" ] || { echo "no ui password in env" >&2; exit 1; }',
    'C=$(mktemp)',
    'trap \'rm -f "$C"\' EXIT',
    `curl -fsS -c "$C" -X POST "http://127.0.0.1:${o.port}/auth/session" -H 'Content-Type: application/json' --data-binary "{\\"password\\":\\"$PW\\"}" >/dev/null`,
    `curl -fsS -b "$C" -X POST "http://127.0.0.1:${o.port}/api/guests" -H 'Content-Type: application/json' --data-binary "{\\"path\\":\\"${o.zipPath}\\",\\"replace\\":true}" >/dev/null`,
    `curl -fsS -b "$C" -X PUT "http://127.0.0.1:${o.port}/api/guests/${o.id}/capabilities" -H 'Content-Type: application/json' --data-binary '{"granted":[${granted.split(',').map((c) => `"${c}"`).join(',')}]}' >/dev/null`,
    `curl -fsS -b "$C" "http://127.0.0.1:${o.port}/api/guests" | grep -q '"id":"${o.id}"'`,
    'echo extension-installed',
  ].join('\n')
}

// ── IO helpers ──────────────────────────────────────────────────────────────

export interface ComponentInstallResult {
  ok: boolean
  details: string[]
  /** Entries for the engine's v2 `plugins` array (object entries may carry
   *  component-declared options). */
  plugins: PeerPluginEntry[]
  extensionInstalled: boolean
}

async function remoteSha(target: SshTargetRef, dest: string): Promise<string> {
  const r = await sshRun(target, buildArtifactProbeCommand(dest), { timeoutMs: 30_000 })
  return (r.stdout.trim().split('\n').pop() ?? '').trim()
}

async function fetchArtifact(artifact: ComponentArtifact): Promise<string> {
  const cache = join(componentCacheDir(), 'artifacts')
  mkdirSync(cache, { recursive: true })
  const dest = join(cache, `${artifact.id}-${artifact.version}`)
  if (existsSync(dest) && sha256File(dest) === artifact.sha256) return dest
  // A local path is allowed: an air-gapped control side can pre-place the exact
  // bytes (verified below, same as a download).
  const buf = /^https?:/.test(artifact.url)
    ? await (async () => {
      const res = await proxyAwareFetch(artifact.url, 900_000)
      if (!res.ok || !res.body) throw new Error(`download ${artifact.id} failed: HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    })()
    : readFileSync(artifact.url)
  if (artifact.size !== undefined && buf.length !== artifact.size) {
    throw new Error(`${artifact.id} size mismatch: expected ${artifact.size}, got ${buf.length}`)
  }
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== artifact.sha256) throw new Error(`${artifact.id} sha256 mismatch: expected ${artifact.sha256}, got ${actual}`)
  writeFileSync(dest, buf, { mode: 0o644 })
  return dest
}

/** Install one prepared component on the peer. Every step is idempotent.
 *  `entryOptions`: the options an object config entry carries, deep-merged with
 *  manifest.pluginOptions (the entry value wins) and written into the peer's
 *  plugins entry. */
export async function installPreparedComponent(
  target: SshTargetRef,
  component: PreparedComponent,
  opts: { log?: (line: string) => void; uiPassword?: string; instancePort: number; remoteHome: string; instanceRunning: boolean; entryOptions?: Record<string, unknown> },
): Promise<ComponentInstallResult> {
  const details: string[] = []
  const plugins: PeerPluginEntry[] = []
  const { manifest } = component
  const dir = componentRemoteDir(manifest)
  const tarballName = `${manifest.name}-${manifest.version}.tgz`

  mkdirSync(componentCacheDir(), { recursive: true })
  const push = await pushFileOverSsh(target, component.tarball, [
    'set -e',
    `mkdir -p "${dir}"`,
    `cat > "${dir}/${tarballName}.part"`,
    `mv "${dir}/${tarballName}.part" "${dir}/${tarballName}"`,
    'echo tarball-ok',
  ].join('\n'), { timeoutMs: 300_000 })
  if (push.code !== 0) return { ok: false, details: [`${manifest.name}: failed to push the install package (${push.stderr.trim() || `exit ${push.code}`})`], plugins, extensionInstalled: false }
  const unpack = await sshRun(target, buildComponentUnpackScript(manifest, tarballName), { timeoutMs: 120_000 })
  if (unpack.code !== 0) return { ok: false, details: [`${manifest.name}: unpack failed (${unpack.stderr.trim() || `exit ${unpack.code}`})`], plugins, extensionInstalled: false }
  details.push(`${manifest.name} ${manifest.version} → ${dir}/package`)

  if (manifest.enginePlugin) {
    // Directory, not the package spec: the bytes are already on the peer and an
    // air-gapped host cannot resolve a registry package name.
    const spec = pluginEntryFor(manifest, opts.remoteHome, 'directory')
    if (spec) {
      // A config object entry's options override package-level defaults
      // (mergeOptionsDeep keeps old keys, new values win).
      const finalOptions: Record<string, unknown> | undefined = manifest.pluginOptions && opts.entryOptions
        ? mergeOptionsDeep(manifest.pluginOptions, opts.entryOptions) as Record<string, unknown>
        : (manifest.pluginOptions ?? opts.entryOptions)
      plugins.push(finalOptions ? { package: spec, options: finalOptions } : spec)
      details.push(finalOptions ? `plugin entry (with options): ${spec}` : `plugin entry: ${spec}`)
    }
  }

  for (const artifact of manifest.artifacts ?? []) {
    const local = await fetchArtifact(artifact)
    const want = artifact.sha256
    const have = await remoteSha(target, artifact.dest)
    if (have === want) {
      details.push(`${artifact.id} ${artifact.version} already in place (sha256 hit)`)
      continue
    }
    const pushed = await pushFileOverSsh(target, local, buildArtifactPushScript(artifact.dest, want, artifact.mode), { timeoutMs: 900_000 })
    if (pushed.code !== 0) {
      return { ok: false, details: [...details, `${artifact.id}: failed to land (${pushed.stderr.trim() || `exit ${pushed.code}`})`], plugins, extensionInstalled: false }
    }
    details.push(`${artifact.id} ${artifact.version} → ${artifact.dest}`)
  }

  let extensionInstalled = false
  if (manifest.extension) {
    const ext = manifest.extension
    const zipPath = `${dir}/${ext.id}.zip`
    // A local zip is allowed for an air-gapped control side (and for release
    // rehearsal before the GitHub asset exists).
    const envKey = `OCRC_EXTENSION_ZIP_${ext.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
    const source = process.env[envKey] ?? ext.zip
    let buf: Buffer | undefined
    if (/^https?:/.test(source)) {
      const res = await proxyAwareFetch(source, 300_000)
      if (res.ok && res.body) buf = Buffer.from(await res.arrayBuffer())
      else details.push(`extension ${ext.id}: download failed HTTP ${res.status} (does not block instance start)`)
    } else {
      try {
        buf = readFileSync(source)
      } catch {
        details.push(`extension ${ext.id}: cannot read ${source} (does not block instance start)`)
      }
    }
    if (buf) {
      if (buf.subarray(0, 2).toString() !== 'PK') {
        details.push(`extension ${ext.id}: not a zip (does not block instance start)`)
      } else {
        const zipLocal = join(componentCacheDir(), `${ext.id}-${manifest.version}.zip`)
        writeFileSync(zipLocal, buf)
        const p = await pushFileOverSsh(target, zipLocal, [
          'set -e',
          `cat > "${zipPath}.part"`,
          `mv "${zipPath}.part" "${zipPath}"`,
          'echo zip-ok',
        ].join('\n'), { timeoutMs: 300_000 })
        if (p.code !== 0) {
          details.push(`extension ${ext.id}: push failed (does not block instance start)`)
        } else if (!opts.instanceRunning) {
          details.push(`extension ${ext.id}: package in place (${zipPath}), instance not running — installed after the next start`)
        } else {
          const cmd = buildExtensionInstallScript({
            port: opts.instancePort,
            zipPath,
            id: ext.id,
            capabilities: ext.capabilities ?? ['sessions'],
          })
          const install = await sshRunWithStdin(
            target,
            `export OPENCHAMBER_UI_PASSWORD=${JSON.stringify(opts.uiPassword ?? '')}\n${cmd}`,
            '',
            { timeoutMs: 120_000 },
          )
          if (install.code === 0 && /extension-installed/.test(install.stdout)) {
            extensionInstalled = true
            details.push(`extension ${ext.id} installed and authorized: ${(ext.capabilities ?? ['sessions']).join('+')}`)
          } else {
            details.push(`extension ${ext.id}: install did not complete (${(install.stderr || install.stdout).trim().split('\n').pop() || `exit ${install.code}`}; does not block instance start)`)
          }
        }
      }
    }
  }

  return { ok: true, details, plugins, extensionInstalled }
}

// ── config registration ─────────────────────────────────────────────────────

const entryKey = (v: unknown) => JSON.stringify(v)

/** Stale entries of our own components (string or object form) are both stale —
 *  rebuilt into the newest shape (with new options) on merge. */
const entryPackage = (v: unknown): string | null => {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && typeof (v as { package?: unknown }).package === 'string') {
    return (v as { package: string }).package
  }
  return null
}

const entryOptions = (v: unknown): Record<string, unknown> | null => {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = (v as { options?: unknown }).options
    if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, unknown>
  }
  return null
}

/** Deep-merge options: new values override same-name keys, **keys unique to the
 *  old entry are kept**.
 *  The peer's `gate.port` is a deployment fact (one host keeps the default
 *  8080, another runs 18080); provision.json's pluginOptions are only
 *  package-level defaults and must not erase it. */
export const mergeOptionsDeep = (prev: unknown, next: unknown): unknown => {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next
  if (Array.isArray(prev) || Array.isArray(next)) return next
  const out: Record<string, unknown> = { ...(prev as Record<string, unknown>) }
  for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
    out[k] = mergeOptionsDeep((prev as Record<string, unknown>)[k], v)
  }
  return out
}

/** Pure: merge our component entries into the peer's existing plugins array.
 *  Our own stale shapes are only ever added/replaced in place on upgrade
 *  (string → object, old options → new options); entries that are not ours
 *  (the user's own npm plugins etc.) are not touched by a single byte. */
export function mergePeerPluginEntries(
  current: readonly unknown[],
  additions: readonly PeerPluginEntry[],
  isStale: (pkg: string) => boolean,
): { merged: unknown[]; changed: boolean } {
  const pending = new Map<string, PeerPluginEntry>()
  for (const a of additions) {
    const pkg = entryPackage(a)
    if (pkg !== null && !pending.has(pkg)) pending.set(pkg, a)
  }
  const consumed = new Set<string>()
  const merged: unknown[] = []
  let changed = false
  for (const v of current) {
    const pkg = entryPackage(v)
    if (pkg !== null && isStale(pkg)) {
      const repl = pkg !== null ? pending.get(pkg) : undefined
      if (repl !== undefined && !consumed.has(pkg)) {
        const prevOpts = entryOptions(v)
        const nextOpts = entryOptions(repl)
        const entry = prevOpts && nextOpts ? { ...(repl as Record<string, unknown>), options: mergeOptionsDeep(prevOpts, nextOpts) } : repl
        if (entryKey(entry) !== entryKey(v)) changed = true
        merged.push(entry)
        consumed.add(pkg)
      } else {
        changed = true // our stale entry with no matching new entry: delete
      }
      continue
    }
    merged.push(v)
  }
  for (const a of additions) {
    const pkg = entryPackage(a)
    if (pkg !== null && consumed.has(pkg)) continue
    if (merged.some((v) => entryKey(v) === entryKey(a))) continue
    merged.push(a)
    changed = true
  }
  return { merged, changed }
}

/** Merge plugin entries into the peer's effective user config (the `.jsonc`
 *  wins when it exists). Comments in a rewritten `.jsonc` are lost; the file is
 *  backed up first and the loss is reported, never silent.
 *
 *  `identities`: the same-package identity set of each class-A component
 *  (componentIdentity expanded) — a peer entry whose nameOf hits the set is
 *  "our stale entry" (replaced in place / deleted). `reeve-tools@…`,
 *  `@other/reeve@…` are not in it and are never deleted. */
export async function registerPeerPlugins(
  target: SshTargetRef,
  entries: readonly PeerPluginEntry[],
  opts: { readScript: string; log?: (line: string) => void; identities?: readonly string[] },
): Promise<{ ok: boolean; detail: string }> {
  const log = opts.log ?? (() => {})
  const { parsePeerConfigRead } = await import('./instance-config.js')
  const read = await sshRun(target, opts.readScript, { timeoutMs: 45_000 })
  if (read.code !== 0) return { ok: false, detail: `failed to read the remote machine's config: ${read.stderr.trim() || `exit ${read.code}`}` }
  const peer = parsePeerConfigRead(read.stdout)
  const file = peer.targetBasename
  const layer = peer.layers.find((l) => l.basename === file)
  // A fresh peer has no user config at all. Writing ONLY `plugins` is safe: the
  // engine merges it with openchamber's managed layer as a union (verified on a
  // real v2 engine), so an empty document does not shadow anything.
  const doc = layer
    ? (JSON.parse(JSON.stringify(layer.parsed ?? {})) as Record<string, unknown>)
    : { $schema: 'https://opencode.ai/config.json' }
  const identities = opts.identities ?? []
  const stale = (pkg: string) => {
    const n = nameOf(pkg)
    return n !== null && identities.includes(n)
  }
  const current = Array.isArray(doc.plugins) ? (doc.plugins as unknown[]) : []
  const { merged, changed } = mergePeerPluginEntries(current, entries, stale)
  if (!changed) {
    return { ok: true, detail: `plugins already a union (${merged.length} entries)` }
  }
  doc.plugins = merged
  const text = `${JSON.stringify(doc, null, 2)}\n`
  const path = `$HOME/.config/opencode/${file}`
  const written = await sshRunWithStdin(
    target,
    [
      'set -e',
      `F="${path}"`,
      'mkdir -p "$(dirname "$F")"',
      'cat > "$F.part"',
      'if [ -f "$F" ]; then cp -p "$F" "$F.ocrc-bak"; fi',
      'mv "$F.part" "$F"',
      'echo config-ok',
    ].join('\n'),
    text,
    { timeoutMs: 45_000 },
  )
  if (written.code !== 0) return { ok: false, detail: `failed to write ${file}: ${written.stderr.trim() || `exit ${written.code}`}` }
  log(`registered ${merged.length} plugins (${file}${file.endsWith('.jsonc') ? '; comments are lost, the old file is kept as .ocrc-bak' : ''})`)
  return {
    ok: true,
    detail: layer ? `plugins union written to ${file}` : `created ${file} and registered ${merged.length} plugins`,
  }
}
