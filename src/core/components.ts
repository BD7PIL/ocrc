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
  /** 组件声明：写进远程机器 plugins 数组条目的 options（对象条目形式）。
   *  reeve 用它给远程机器带 `agents.hideBuiltins`——选项跟组件契约走，ocrc 不硬编码组件细节。 */
  pluginOptions?: Record<string, unknown>
}

/** 远程机器 plugins 数组的一个条目：裸路径字符串，或带 options 的对象形式。 */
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
  if (typeof value !== 'string' || value.trim().length === 0) fail(source, `${field} 必须是非空字符串`)
  return value
}

/** Parse and validate a `provision.json`. Unknown keys are ignored on purpose:
 *  a newer component may add fields the current ocrc does not act on. */
export function parseComponentManifest(raw: unknown, source = 'provision.json'): ComponentManifest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail(source, '必须是 JSON 对象')
  const doc = raw as Record<string, unknown>
  if (doc.schema !== COMPONENT_SCHEMA) fail(source, `schema 必须是 ${COMPONENT_SCHEMA}（收到 ${String(doc.schema)}）`)
  const manifest: ComponentManifest = {
    schema: COMPONENT_SCHEMA,
    name: requireString(source, doc.name, 'name'),
    version: requireString(source, doc.version, 'version'),
  }
  if (doc.license !== undefined) manifest.license = requireString(source, doc.license, 'license')
  if (doc.host !== undefined) {
    if (typeof doc.host !== 'object' || doc.host === null) fail(source, 'host 必须是对象')
    const host = doc.host as Record<string, unknown>
    manifest.host = {
      node: host.node === undefined ? undefined : requireString(source, host.node, 'host.node'),
      os: Array.isArray(host.os) ? host.os.map((v) => requireString(source, v, 'host.os[]')) : undefined,
      arch: Array.isArray(host.arch) ? host.arch.map((v) => requireString(source, v, 'host.arch[]')) : undefined,
    }
  }
  if (doc.enginePlugin !== undefined) {
    if (typeof doc.enginePlugin !== 'object' || doc.enginePlugin === null) fail(source, 'enginePlugin 必须是对象')
    const plugin = doc.enginePlugin as Record<string, unknown>
    const kind = plugin.kind
    if (kind !== 'package' && kind !== 'directory') fail(source, 'enginePlugin.kind 只认 package | directory')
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
    if (!Array.isArray(doc.artifacts)) fail(source, 'artifacts 必须是数组')
    manifest.artifacts = doc.artifacts.map((entry, i) => {
      if (typeof entry !== 'object' || entry === null) fail(source, `artifacts[${i}] 必须是对象`)
      const a = entry as Record<string, unknown>
      const sha256 = requireString(source, a.sha256, `artifacts[${i}].sha256`).toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(sha256)) fail(source, `artifacts[${i}].sha256 必须是 64 位十六进制`)
      const dest = requireString(source, a.dest, `artifacts[${i}].dest`)
      if (!dest.startsWith('~/') && !dest.startsWith('/')) fail(source, `artifacts[${i}].dest 必须是 ~/ 或绝对路径`)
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
    if (typeof doc.extension !== 'object' || doc.extension === null) fail(source, 'extension 必须是对象')
    const e = doc.extension as Record<string, unknown>
    const zip = requireString(source, e.zip, 'extension.zip')
    if (!/^https:\/\//.test(zip) || !zip.endsWith('.zip')) fail(source, 'extension.zip 必须是 https .zip URL')
    manifest.extension = {
      apiVersion: typeof e.apiVersion === 'number' ? e.apiVersion : fail(source, 'extension.apiVersion 必须是数字'),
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
    if (!Array.isArray(doc.configSync)) fail(source, 'configSync 必须是数组')
    manifest.configSync = doc.configSync.map((v) => requireString(source, v, 'configSync[]'))
  }
  if (doc.pluginOptions !== undefined) {
    if (typeof doc.pluginOptions !== 'object' || doc.pluginOptions === null || Array.isArray(doc.pluginOptions)) {
      fail(source, 'pluginOptions 必须是对象')
    }
    manifest.pluginOptions = doc.pluginOptions as Record<string, unknown>
  }
  if (doc.verify !== undefined) {
    if (!Array.isArray(doc.verify)) fail(source, 'verify 必须是数组')
    manifest.verify = doc.verify.map((entry, i) => {
      if (typeof entry !== 'object' || entry === null) fail(source, `verify[${i}] 必须是对象`)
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
      return fail(source, `verify[${i}].kind 认不出（${String(v.kind)}）`)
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

/** `tar -xOf` 单成员读取，专供「探一下有没有」的探针：成员不存在是**预期
 *  分支**（引擎等 B 类工件本就没有 provision.json），tar 的 stderr 直通父进程
 *  会让每次 apply 都刷一行 "Not found in archive" 噪音——静默它，失败语义
 *  由调用方的 catch 分支负责说清（2026-12-24）。 */
function tarReadMember(tarball: string, member: string): string {
  return execFileSync(tarBinary(), ['-xOf', tarball, member], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

/** npm 的版本权威是 `package.json`；`provision.json` 只是安装契约，它的 version 会漂。
 * 真实事故（reeve 0.2.9）：契约里还写着 0.2.8，于是 `ocrc remote apply` 装的是 0.2.9、
 * 日志与缓存名却报 0.2.8 —— 运维据此反复重装。这里以 package.json 为准。 */
function reconcileVersion(manifest: ComponentManifest, packageJsonText: string | null): ComponentManifest {
  if (!packageJsonText) return manifest
  try {
    const v = (JSON.parse(packageJsonText) as { version?: unknown }).version
    if (typeof v === 'string' && v.length > 0 && v !== manifest.version) return { ...manifest, version: v }
  } catch {
    /* package.json 坏了就沿用契约的版本，不挡安装 */
  }
  return manifest
}

export function readManifestFromDir(dir: string): ComponentManifest {
  const file = join(dir, 'provision.json')
  if (!existsSync(file)) throw new Error(`${dir}: 没有 provision.json（组件必须自带安装契约）`)
  const manifest = parseComponentManifest(JSON.parse(readFileSync(file, 'utf8')), file)
  const pkgFile = join(dir, 'package.json')
  return reconcileVersion(manifest, existsSync(pkgFile) ? readFileSync(pkgFile, 'utf8') : null)
}

export function readManifestFromTarball(tarball: string): ComponentManifest {
  let text: string
  try {
    text = tarReadMember(tarball, 'package/provision.json')
  } catch {
    throw new Error(`${tarball}: 包里没有 package/provision.json`)
  }
  const manifest = parseComponentManifest(JSON.parse(text), `${tarball}:package/provision.json`)
  let pkgText: string | null = null
  try {
    pkgText = tarReadMember(tarball, 'package/package.json')
  } catch {
    /* 没有 package.json：沿用契约版本 */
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

function packNpmSpec(spec: string): string {
  const dir = join(tmpdir(), `ocrc-npm-${process.pid}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  execFileSync(npm, ['pack', spec, '--silent', '--pack-destination', dir], {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Node 24 on Windows refuses to spawn .cmd files without a shell.
    shell: process.platform === 'win32',
  })
  const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'))
  if (!tgz) throw new Error(`npm pack ${spec}: 没有产出 tgz`)
  return join(dir, tgz)
}

/** 取件分类的探针：provision.json 在 → component；只有 package.json → plain（B 类）；
 *  两者都取不出来 → corrupt（tgz 损坏，D 类）。provision.json 存在但解析失败也按
 *  corrupt 报——计划口径："provision.json 不合法" 属于取件失败（D），不是 B。 */
export type TarballProbe =
  | { kind: 'component'; manifest: ComponentManifest }
  | { kind: 'plain' }
  | { kind: 'corrupt'; message: string }

export function probeTarball(tarball: string): TarballProbe {
  let provision: string | null = null
  try {
    provision = tarReadMember(tarball, 'package/provision.json')
  } catch {
    /* 没有 package/provision.json，或包根本不是 tarball */
  }
  if (provision !== null) {
    try {
      return { kind: 'component', manifest: readManifestFromTarball(tarball) }
    } catch (err) {
      return { kind: 'corrupt', message: `provision.json 不合法：${(err as Error).message}` }
    }
  }
  try {
    execFileSync(tarBinary(), ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return { kind: 'corrupt', message: 'tgz 损坏或不是 npm 打包布局（应有 package/ 前缀）' }
  }
  return { kind: 'plain' }
}

/** 精确版本的 npm spec → `名字（无 scope）-版本`，缓存短路用的键。范围/`latest`
 *  等写法返回 null（不短路——内容不唯一，缓存键会撒谎）。 */
function exactNpmVersion(spec: string): { scopeless: string; version: string } | null {
  const m = /^(?:(@[^/@]+)\/)?([^/@]+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(spec.trim())
  if (!m) return null
  return { scopeless: m[2]!, version: m[3]! }
}

/** npm spec 取件（§2.1 缓存短路）：精确版本先查 `<component-cache>/<无 scope 名>-<版本>.tgz`，
 *  在就直接用（面板"配置差异"页签一打开就取件——不短路就每次 npm pack，控制端
 *  离线时页签直接报错）。pack 之后按 manifest 的 name-version 落缓存（与既有缓存
 *  命名一致）；不带 provision.json 的包回 plain（B 类），也尽力缓存（名字取包内
 *  package.json），让下一次分类同样离线可判。 */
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
      // 缓存文件损坏：落穿重新 pack（pack 成功后按下面逻辑覆盖缓存）。
    }
  }
  const packed = packNpmSpec(spec)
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
    /* 包名/版本读不出来就不缓存——分类照常回 plain */
  }
  return { kind: 'plain' }
}

/** Resolve a `--component` argument: a directory, a local `.tgz`, or an npm spec.
 *  显式源行为不变：任何错误（没有 provision.json、tgz 损坏、npm pack 失败）都抛。 */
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
    if (fetched.kind === 'plain') throw new Error(`${source}: 包里没有 provision.json（组件必须自带安装契约）`)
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

// ── 组件源解析（§2.1 第二步·取件时判定）───────────────────────────────────────

/** 解析完的一条组件源：A 类（带 provision.json，走安装/目录条目通道）。 */
export interface DerivedComponent {
  prepared: PreparedComponent
  /** 显式 `--component` 源（行为不变：同步路径也无条件写目录条目、错误硬失败）。 */
  explicit: boolean
  /** plugins 条目序号（1 起；显式源按出现顺序编）。 */
  index: number
  raw: string
  /** 对象条目随带的 options（与 manifest.pluginOptions 深合并，条目值覆盖默认）。 */
  options?: Record<string, unknown>
  sourceKind: 'directory' | 'tarball' | 'npm'
}

/** 取件失败（D 类）的一条：只同步路径收集并提示；apply/prepare/bootstrap 直接抛。 */
export interface ComponentSourceFailure {
  index: number
  raw: string
  message: string
}

export interface ComponentSourceResolution {
  /** A 类：带 provision.json（显式 --component + 配置派生的目录/tgz/npm）。 */
  components: DerivedComponent[]
  /** 只同步条目：① pass-through、③ git/URL、④ 不带 provision.json 的 npm 串（B 类）。 */
  syncEntries: PeerPluginEntry[]
  /** 不写入远程机器的本地条目：②路径不存在/目录不带 provision.json、本地 tgz 不带
   *  provision.json、坏对象、取件失败（只同步路径：该包条目原样不动，不写 npm 串）。 */
  excludedLocal: PeerPluginEntry[]
  /** A 类组件名（apply 侧装完即写目录条目；同步侧以探远程机器的结果为准再定）。 */
  names: string[]
  notes: string[]
  failures: ComponentSourceFailure[]
}

export interface ResolveComponentSourcesOptions {
  /** 显式 `--component` 源：行为不变，任何错误照旧硬失败（抛原始错误）。 */
  components?: readonly string[]
  /** `--with-components`：取件源 = 控制端 opencode.json(c) 的 plugins 数组。 */
  componentsFromConfig?: boolean
  /** 控制端配置目录（默认 `~/.config/opencode`；bridge 传 manager 级 localConfigDir）。 */
  configDir?: string
  /** 只做同步的路径（config-diff / sync-config / 面板）：不因配置读不出/取件失败
   *  拖垮整次操作——收集为 notes/failures/excluded，不抛。 */
  syncOnly?: boolean
}

/** 组件源解析的唯一下口：显式源 + 控制端配置派生源，两步分类，产出
 *  A/B/D 三类结果与全部提示。CLI 五处调用点与 bridge 的面板路径都走这里。 */
export async function resolveComponentSources(opts: ResolveComponentSourcesOptions = {}): Promise<ComponentSourceResolution> {
  const out: ComponentSourceResolution = { components: [], syncEntries: [], excludedLocal: [], names: [], notes: [], failures: [] }

  // 显式 --component 源：行为不变。任何错误照旧硬失败——错误是 prepareComponent
  // 的原始错误（不加"第 N 条"包装，脚本按旧文案匹配不破）。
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

  // 与 instance-config 存在模块环（它静态引用本模块的 nameOf 等）：两边互相引用
  // 都只发生在函数调用期、模块求值期互不调用，ESM 循环安全。
  const cfg = readLocalEffectiveConfig({ dir: opts.configDir })
  if (cfg.layers.length === 0) {
    if (opts.syncOnly) {
      out.notes.push(`控制端没有 opencode.json/jsonc（${cfg.dir}），未带组件`)
      return out
    }
    throw new Error(`控制端配置读不出来：${cfg.dir} 下没有 opencode.json/jsonc——--with-components 没有可读的组件源`)
  }
  if (cfg.layerErrors.length > 0) {
    const detail = cfg.layerErrors.join('；')
    if (opts.syncOnly) {
      out.notes.push(`控制端配置有解析错误（${detail}），未带组件`)
      return out
    }
    throw new Error(`控制端配置解析失败：${detail}——未带组件`)
  }
  const plugins = cfg.effective.plugins
  if (plugins === undefined) return out
  if (!Array.isArray(plugins)) {
    out.notes.push('控制端配置的 plugins 不是数组——未带组件')
    return out
  }
  // 两层都有 plugins 时显式提示：数组是叶，jsonc（后层）整体覆盖 json。
  const layersWithPlugins = cfg.layers.filter((l) => l.parsed && Array.isArray((l.parsed as Record<string, unknown>).plugins))
  if (layersWithPlugins.length > 1) {
    out.notes.push(`控制端 opencode.json 与 opencode.jsonc 都有 plugins：以 ${cfg.layers[cfg.layers.length - 1]?.basename ?? 'opencode.jsonc'} 为准`)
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
          // B 类：取到（pack 成功）但不带 provision.json——只同步条目，不带包。
          out.syncEntries.push(fetch.entry)
          out.notes.push(`第 ${fetch.index} 条 \`${fetch.raw}\` 不是 ocrc 组件：只同步了条目，未带包（远程机器有网、或经中继连着控制端时引擎自装；都不满足时该插件不会出现）`)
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
          // 本地 tgz 不带 provision.json：远程机器没有这个文件，写入本地路径没有意义。
          out.excludedLocal.push(fetch.entry)
          out.notes.push(`第 ${fetch.index} 条 \`${fetch.raw}\`：控制端本地插件包（不带 provision.json），远程机器无此文件——不写入远程机器`)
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
        // D 类对只同步路径不致命：该包的条目原样不动（不写 npm 串、不碰远程机器目录条目）并提示。
        out.failures.push({ index: fetch.index, raw: fetch.raw, message })
        out.excludedLocal.push(fetch.entry)
        out.notes.push(`第 ${fetch.index} 条 \`${fetch.raw}\` 取件失败，已跳过：该条目原样未动（${message}）`)
      } else {
        throw new Error(`第 ${fetch.index} 条 \`${fetch.raw}\`（控制端配置 plugins）取件失败：${message}——兜底：改用显式源（如 apply <id> --component <目录>），不带 --with-components`)
      }
    }
  }
  return out
}

/** 组件源薄包装（§2.1）：读控制端两层配置的 plugins、语法分类，返回要进取件的源。
 *  配置读不出来（一层都没有/解析失败）按 CLI `--with-components` 的致命语义抛错点名层；
 *  完整的 A/B/D 分类与提示走 resolveComponentSources。 */
export function defaultComponentSources(opts: { dir?: string } = {}): string[] {
  const cfg = readLocalEffectiveConfig({ dir: opts.dir })
  if (cfg.layers.length === 0) {
    throw new Error(`控制端配置读不出来：${cfg.dir} 下没有 opencode.json/jsonc`)
  }
  if (cfg.layerErrors.length > 0) {
    throw new Error(`控制端配置解析失败：${cfg.layerErrors.join('；')}——未带组件`)
  }
  const plugins = cfg.effective.plugins
  if (!Array.isArray(plugins)) return []
  return sourcesFromPlugins(plugins, { configDir: cfg.dir }).fetches.map((f) => f.spec)
}

// ── 组件源：控制端 opencode 配置的 plugins 数组（§2.1）─────────────────────────
// 用户裁定（2026-12-21）："我需要它看，而不是维护自己的组件清单"。
// ocrc 不再维护仓内清单；`--with-components` 的取件源 = 控制端 opencode.json(c)
// 两层合并后的 `plugins` 数组。分类分两步：
//   第一步·语法分类（sourcesFromPlugins，纯函数、不联网）——逐条判"这条是什么"；
//   第二步·取件时判定（resolveComponentSources）——进取件的条目拿到字节后才能
//   分 A（带 provision.json，走安装通道）/ B（不带，只同步条目）/ D（取件失败，
//   对 apply/prepare/bootstrap 致命、对只同步路径只提示）。
// 引擎侧语义对照 opencode 2.6.4 core/src/config/plugin/source.ts：字符串条目是
// 目标；`-x` 是移除算子；对象形态 {package, options} 的 options 随条目走。

/** 目录条目 → 组件名：`…/.ocrc/components/<n>/package`（尾斜杠可有）取 `<n>`；
 *  不是目录条目返回 null。nameOf 的目录分支与 §2.3 裸 sync 的组件名反推共用
 *  这一条正则——反推只认这一种形态：远程机器 plugins 里的一条 npm 串证明不了
 *  组件目录在远程机器。 */
export function componentDirName(entry: string): string | null {
  const dir = /\/\.ocrc\/components\/([^/]+)\/package\/?$/.exec(entry.trim())
  return dir ? dir[1]! : null
}

/** 同包判定（§2.1 写死）。npm 串去版本取名字——**scope 保留**：`@bd7pil/reeve`
 *  → `@bd7pil/reeve`；远程机器目录条目 `…/.ocrc/components/<n>/package` 取 `<n>`。
 *  为什么不像计划字面那样把 scope 剥掉（`@bd7pil/reeve` → `reeve`）：那样
 *  `@other/reeve@1.0.0`（远程机器用户自己的插件）也会与组件 `reeve` 同包，被
 *  mergePeerPluginEntries 当成"我们的旧条目且无新条目"删掉——负例明确要求
 *  `@other/reeve` 不匹配、不被删。`@bd7pil/reeve` 与 `reeve` 的同包判定由
 *  组件身份集（manifest.name + enginePlugin.spec 去版本名）覆盖，见
 *  componentIdentity()。`-x`、URL、`opencode.*`、空串返回 null（永不同包）。 */
export function nameOf(entry: string): string | null {
  const s = entry.trim()
  if (!s || s.startsWith('-')) return null
  const dirName = componentDirName(s)
  if (dirName !== null) return dirName
  if (/^opencode\./.test(s) || /^https?:\/\//i.test(s) || /^git(\+|@|:)/i.test(s) || /^ssh:\/\//i.test(s)) return null
  // npm 串去版本：最后一个 @ 之后是版本（@bd7pil/reeve@0.5.0 → @bd7pil/reeve）。
  const at = s.lastIndexOf('@')
  const name = at > 0 ? s.slice(0, at) : s
  return name || null
}

/** 一个组件的同包身份集：自身名字 + 引擎 spec 去版本名。远程机器条目的 nameOf
 *  命中其中之一即"我们的旧条目"（可原位替换/删除）；两个负例
 *  （`reeve-tools@…`、`@other/reeve@…`）都不在其中。 */
export function componentIdentity(manifest: ComponentManifest): string[] {
  const ids = [manifest.name]
  const spec = manifest.enginePlugin ? nameOf(manifest.enginePlugin.spec) : null
  if (spec && !ids.includes(spec)) ids.push(spec)
  return ids
}

/** 远程机器条目的 package 字段：字符串本体，或对象形态的 `package`。其余 null。 */
export function pluginEntryPackage(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { package?: unknown }).package === 'string') {
    return (v as { package: string }).package
  }
  return null
}

/** 条目的稳定键（JSON）：同值去重用——对象条目同值不同引用也要去得掉。 */
export function pluginEntryKey(v: unknown): string {
  return JSON.stringify(v)
}

export const pluginEntryRaw = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v))

/** 本地路径形态（语法判定，不碰盘）：`./`、`../`、绝对路径、`file://`、盘符，
 *  外加 `~/`（按用户家目录展开——引擎侧对它按路径处理，当成 npm spec 会误进取件）。 */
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

/** 相对路径按配置目录解析；`~` 按用户家目录展开；file:// 还原成本地路径。 */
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

/** 语法分类一条 plugins 条目（第一步，不联网；本地路径的 exists/provision 探测除外）。
 *  ① `-x` 移除算子、`opencode.*` 内置选择器 → pass-through（原样同步）；
 *  ② 本地路径 → local-path（带探测结果；存在且带 provision.json 才进取件）；
 *  ③ git / http(s) URL → url（只同步条目）；
 *  ④ 其余 → npm-spec（进取件）；
 *  ⑤ 对象条目 {package, options} 按 package 走①–④，options 随条目走。 */
export function classifyPluginEntry(value: unknown, configDir: string): ClassifiedPluginEntry {
  let entry: PeerPluginEntry
  let spec: string
  let options: Record<string, unknown> | undefined
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as { package?: unknown; options?: unknown }
    entry = value as PeerPluginEntry
    if (typeof o.package !== 'string' || o.package.trim() === '') {
      return { kind: 'unusable', entry, reason: '对象条目的 package 不是非空字符串' }
    }
    if (o.options !== undefined && (!o.options || typeof o.options !== 'object' || Array.isArray(o.options))) {
      return { kind: 'unusable', entry, reason: '对象条目的 options 不是对象' }
    }
    options = o.options as Record<string, unknown> | undefined
    spec = o.package.trim()
  } else if (typeof value === 'string' && value.trim() !== '') {
    entry = value
    spec = value.trim()
  } else {
    return { kind: 'unusable', entry: String(value), reason: '条目不是字符串也不是 {package, options} 对象' }
  }
  if (spec === '-') return { kind: 'unusable', entry, reason: '移除算子缺目标（引擎 source.ts 要求 - 后有 target）' }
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

/** 要进取件的一条派生源（②带 provision.json 的本地路径/本地 tgz + ④ npm spec）。 */
export interface DerivedSourceFetch {
  /** 条目在 plugins 数组里的序号（1 起；报错点名用）。 */
  index: number
  /** 原文（提示与报错点名用）。 */
  raw: string
  /** 取件源：本地绝对路径（目录或 tgz）或 npm spec。 */
  spec: string
  /** 原条目（对象条目带 options；同步路径排除/改写时按原样匹配）。 */
  entry: PeerPluginEntry
  options?: Record<string, unknown>
  sourceKind: 'directory' | 'tarball' | 'npm'
}

export interface ClassifiedPlugins {
  fetches: DerivedSourceFetch[]
  /** ① pass-through 与 ③ URL：原样同步条目（写进远程机器 plugins）。 */
  keep: PeerPluginEntry[]
  /** 不写入远程机器：本地路径不存在/不带 provision.json、坏对象（本地 tgz 不带
   *  provision.json 要到取件时才知道，由 resolveComponentSources 补进这里）。 */
  excluded: PeerPluginEntry[]
  notes: string[]
}

/** 第一步·语法分类（纯函数，不联网——本地路径的 exists/provision 探测除外）：
 *  对配置派生源逐条判"这条是什么"，进取件的列 fetches，原样同步的列 keep，
 *  不写入远程机器的列 excluded 并给提示。提示带条目序号与原文。 */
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
        out.notes.push(`第 ${index} 条 \`${raw}\`：git/URL 插件未携带包，只同步条目（远程机器自取）`)
        break
      case 'unusable':
        out.excluded.push(c.entry)
        out.notes.push(`第 ${index} 条 \`${raw}\`：认不出的条目（${c.reason}）——不写入远程机器`)
        break
      case 'npm-spec':
        out.fetches.push({ index, raw, spec: c.pkg, entry: c.entry, options: c.options, sourceKind: 'npm' })
        break
      case 'local-path':
        if (!c.exists) {
          out.excluded.push(c.entry)
          out.notes.push(`第 ${index} 条 \`${raw}\`：本地路径不存在——不写入远程机器`)
          break
        }
        if (!c.isDir) {
          // 本地 tgz：带不带 provision.json 要到取件时才知道（tar 探测），进取件。
          out.fetches.push({ index, raw, spec: c.abs, entry: c.entry, options: c.options, sourceKind: 'tarball' })
          break
        }
        if (!c.hasProvision) {
          out.excluded.push(c.entry)
          out.notes.push(`第 ${index} 条 \`${raw}\`：控制端本地插件（不带 provision.json），远程机器无此路径——不写入远程机器`)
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
  /** Entries to put into the engine's v2 `plugins` array（对象条目可带组件声明的 options）。 */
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
      if (!res.ok || !res.body) throw new Error(`下载 ${artifact.id} 失败：HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    })()
    : readFileSync(artifact.url)
  if (artifact.size !== undefined && buf.length !== artifact.size) {
    throw new Error(`${artifact.id} 大小不符：期望 ${artifact.size}，收到 ${buf.length}`)
  }
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== artifact.sha256) throw new Error(`${artifact.id} sha256 不符：期望 ${artifact.sha256}，收到 ${actual}`)
  writeFileSync(dest, buf, { mode: 0o644 })
  return dest
}

/** Install one prepared component on the peer. Every step is idempotent.
 *  `entryOptions`（§2.1⑤）：配置对象条目随带的 options，与 manifest.pluginOptions
 *  深合并（条目值覆盖包级默认）后写进远程机器 plugins 条目。 */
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
  if (push.code !== 0) return { ok: false, details: [`${manifest.name}: 推送安装包失败（${push.stderr.trim() || `exit ${push.code}`}）`], plugins, extensionInstalled: false }
  const unpack = await sshRun(target, buildComponentUnpackScript(manifest, tarballName), { timeoutMs: 120_000 })
  if (unpack.code !== 0) return { ok: false, details: [`${manifest.name}: 解包失败（${unpack.stderr.trim() || `exit ${unpack.code}`}）`], plugins, extensionInstalled: false }
  details.push(`${manifest.name} ${manifest.version} → ${dir}/package`)

  if (manifest.enginePlugin) {
    // Directory, not the package spec: the bytes are already on the peer and an
    // air-gapped host cannot resolve a registry package name.
    const spec = pluginEntryFor(manifest, opts.remoteHome, 'directory')
    if (spec) {
      // 配置对象条目的 options 覆盖包级默认（mergeOptionsDeep 保留旧键、新值赢）。
      const finalOptions: Record<string, unknown> | undefined = manifest.pluginOptions && opts.entryOptions
        ? mergeOptionsDeep(manifest.pluginOptions, opts.entryOptions) as Record<string, unknown>
        : (manifest.pluginOptions ?? opts.entryOptions)
      plugins.push(finalOptions ? { package: spec, options: finalOptions } : spec)
      details.push(finalOptions ? `插件条目（带 options）：${spec}` : `插件条目：${spec}`)
    }
  }

  for (const artifact of manifest.artifacts ?? []) {
    const local = await fetchArtifact(artifact)
    const want = artifact.sha256
    const have = await remoteSha(target, artifact.dest)
    if (have === want) {
      details.push(`${artifact.id} ${artifact.version} 已在位（sha256 命中）`)
      continue
    }
    const pushed = await pushFileOverSsh(target, local, buildArtifactPushScript(artifact.dest, want, artifact.mode), { timeoutMs: 900_000 })
    if (pushed.code !== 0) {
      return { ok: false, details: [...details, `${artifact.id}: 落位失败（${pushed.stderr.trim() || `exit ${pushed.code}`}）`], plugins, extensionInstalled: false }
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
      else details.push(`扩展 ${ext.id}：下载失败 HTTP ${res.status}（不阻断实例启动）`)
    } else {
      try {
        buf = readFileSync(source)
      } catch {
        details.push(`扩展 ${ext.id}：读不到 ${source}（不阻断实例启动）`)
      }
    }
    if (buf) {
      if (buf.subarray(0, 2).toString() !== 'PK') {
        details.push(`扩展 ${ext.id}：拿到的不是 zip（不阻断实例启动）`)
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
          details.push(`扩展 ${ext.id}：推送失败（不阻断实例启动）`)
        } else if (!opts.instanceRunning) {
          details.push(`扩展 ${ext.id}：包已就位（${zipPath}），实例未运行，启动后再装`)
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
            details.push(`扩展 ${ext.id} 已安装并授权：${(ext.capabilities ?? ['sessions']).join('+')}`)
          } else {
            details.push(`扩展 ${ext.id}：安装未完成（${(install.stderr || install.stdout).trim().split('\n').pop() || `exit ${install.code}`}；不阻断实例启动）`)
          }
        }
      }
    }
  }

  return { ok: true, details, plugins, extensionInstalled }
}

// ── config registration ─────────────────────────────────────────────────────

const entryKey = (v: unknown) => JSON.stringify(v)

/** 我们组件的旧条目（字符串或对象形式）都算 stale——重建时换成最新形态（含新 options）。 */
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

/** 深合并 options：新值覆盖同名键，**旧条目独有的键保留**。
 * 远程机器的 `gate.port` 是部署事实（EL7 用默认 8080、ubuntu 是 18080），
 * provision.json 的 pluginOptions 只是包级默认值，不能把它抹掉。 */
export const mergeOptionsDeep = (prev: unknown, next: unknown): unknown => {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next
  if (Array.isArray(prev) || Array.isArray(next)) return next
  const out: Record<string, unknown> = { ...(prev as Record<string, unknown>) }
  for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
    out[k] = mergeOptionsDeep((prev as Record<string, unknown>)[k], v)
  }
  return out
}

/** 纯函数：把我们的组件条目并进远程机器现有 plugins 数组。
 * 只增不删我们自己的旧形态（升级即**原位**替换：字符串 → 对象、旧 options → 新 options）；
 * 非我们的条目（用户自己的 npm 插件等）一个字节都不碰。 */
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
        changed = true // 我们的旧条目且无对应新条目：删除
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
 *  `identities`（§2.1）：各 A 类组件的同包身份集（componentIdentity 展开）——
 *  远程机器条目的 nameOf 命中其中之一才算"我们的旧条目"（原位替换/删除）。
 *  `reeve-tools@…`、`@other/reeve@…` 不在其中，永不被删。 */
export async function registerPeerPlugins(
  target: SshTargetRef,
  entries: readonly PeerPluginEntry[],
  opts: { readScript: string; log?: (line: string) => void; identities?: readonly string[] },
): Promise<{ ok: boolean; detail: string }> {
  const log = opts.log ?? (() => {})
  const { parsePeerConfigRead } = await import('./instance-config.js')
  const read = await sshRun(target, opts.readScript, { timeoutMs: 45_000 })
  if (read.code !== 0) return { ok: false, detail: `读取远程机器配置失败：${read.stderr.trim() || `exit ${read.code}`}` }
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
    return { ok: true, detail: `plugins 已是并集（${merged.length} 条）` }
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
  if (written.code !== 0) return { ok: false, detail: `写入 ${file} 失败：${written.stderr.trim() || `exit ${written.code}`}` }
  log(`已登记 ${merged.length} 个插件（${file}${file.endsWith('.jsonc') ? '，注释会丢失，旧件在 .ocrc-bak' : ''}）`)
  return {
    ok: true,
    detail: layer ? `plugins 已并集写入 ${file}` : `已创建 ${file} 并登记 ${merged.length} 个插件`,
  }
}
