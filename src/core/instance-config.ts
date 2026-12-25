/**
 * C1–C4 — pushing our opencode config and credentials to the peer that runs the
 * instance.
 *
 * The peer's engine reads **its own** `~/.config/opencode` (the panel host's
 * config never travels there by itself), and openchamber's provider UI cannot
 * delete a provider — so this sync is the only path that can express "the peer
 * should have what I have". Three rules come straight from the plan and are
 * enforced here rather than in the UI:
 *
 *   · **Diff first, and only on demand.** Nothing is pushed implicitly; the
 *     panel/CLI shows local-vs-peer (both directions) and the user triggers one
 *     sync. A silent push would rewrite a peer's config behind their back.
 *   · **Never a whole-file overwrite.** `opencode.json` is deep-merged by the
 *     shared engine (`core/config-merge.ts`), so keys we do not mention survive;
 *     `plugins`/`plugin` are dropped because the peer's own openchamber owns them
 *     (`~/.config/openchamber/opencode.managed.json`, upstream-verified).
 *   · **Deletions are explicit.** Files that exist only on the peer are
 *     *reported*, never removed unless the caller names them (`deletes`). That
 *     is what makes "local deleted a provider → the peer's copy goes too"
 *     possible without turning a sync into a wipe.
 *
 * The peer side is two round trips, both POSIX sh + coreutils (`base64`,
 * `sha256sum`, `tar`), because EL7 is the floor: read (base64 + hashes) and
 * apply (tar on stdin, `.ocrc-bak` before every overwrite).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { dirname, join, relative, sep } from 'node:path'
import { parseConfig, stripJsonc } from '../utils/jsonc.js'
import { hasChanges, mergeSticky, stripLiteralSecrets } from './config-merge.js'
import { instancePaths } from './remote-instance.js'
// 与 components.ts 存在模块环（它静态引用本模块的 readLocalEffectiveConfig）：
// 两边互相引用都只发生在函数调用期、模块求值期互不调用，ESM 循环安全。
import {
  componentDirName, isLocalPathSpec, mergeOptionsDeep, nameOf, pluginEntryKey, pluginEntryPackage, pluginEntryRaw,
} from './components.js'
import type { PeerPluginEntry } from './components.js'

/** The peer's user-level config dir — the one the instance's engine reads. */
export const PEER_CONFIG_DIR = '$HOME/.config/opencode'
/** opencode keeps provider credentials here, not in the config file. */
export const PEER_AUTH_PATH = '$HOME/.local/share/opencode/auth.json'

/** One whitelisted sync entry. `localSource` is the 方案 A source map: where the
 *  bytes actually live on the control side when that is not the config dir. The
 *  peer always sees the config-relative name (`skills/…`) — only the READ side
 *  is remapped; nothing is ever linked (the control side keeps zero links). */
export interface InstanceSyncEntry {
  entry: string
  localSource?: string
}

/** What travels — exactly six entries since the v1-B5 prune. `plugin/` stays
 *  out on purpose: the peer's own openchamber owns its plugin layer, and
 *  pushing ours would fight it. Pruned on purpose: `agent`/`skill`/`agents`
 *  (superseded names), `oh-my-opencode-slim.json`, `reeve.jsonc` and `reeve/`
 *  (Bifrost-era GATE declarations) no longer travel. */
export const INSTANCE_SYNC_ENTRIES: readonly InstanceSyncEntry[] = [
  { entry: 'opencode.json' },
  { entry: 'opencode.jsonc' },
  { entry: 'AGENTS.md' },
  { entry: 'CLAUDE.md' },
  { entry: 'command' },
  // 技能本体在控制端是 ~/.agents/skills 的实体目录（方案 A：清单明写来源，配置目录零链接、
  // 零影子副本）。localSource 只作用于本机读取；对端仍是相对名 `skills/`，目标路径不变。
  { entry: 'skills', localSource: '~/.agents/skills' },
]

/** `~` → the user's home, `HOME` first with the Windows fallback (`USERPROFILE`)
 *  — the same fallback `readLocalConfig` uses for the config dir itself. */
function expandTilde(p: string): string {
  if (p !== '~' && !p.startsWith('~/') && !p.startsWith(`~${sep}`)) return p
  return join(process.env.HOME ?? process.env.USERPROFILE ?? '', p.slice(1))
}

/** The whitelist entry a config-relative path belongs to (`skills/x.md` → the
 *  `skills` entry) — used to tell source-mapped entries apart when staging and
 *  when refusing a pull. */
export function syncEntryCovering(rel: string): InstanceSyncEntry | undefined {
  return INSTANCE_SYNC_ENTRIES.find((e) => rel === e.entry || rel.startsWith(`${e.entry}/`))
}

/** Absolute source roots for the mapped whitelist entries (方案 A): a mapped
 *  root is listed even when it does not exist — a missing dir is staged as
 *  nothing (the caller was already warned), never silently re-read from the
 *  config dir, because the config dir must not grow a shadow copy. That is the
 *  whole point of 方案 A. Plain entries are absent from this map and keep
 *  reading the config dir. */
export function syncEntrySources(): Array<{ entry: string; root: string }> {
  return INSTANCE_SYNC_ENTRIES
    .filter((e) => e.localSource !== undefined)
    .map((e) => ({ entry: e.entry, root: expandTilde(e.localSource!) }))
}

const CONFIG_CANDIDATES = ['opencode.json', 'opencode.jsonc'] as const

/**
 * Config file load order, source-verified against openchamber
 * (`server/lib/opencode/shared.js`: `userPaths = [opencode.json, opencode.jsonc]`,
 * `getPrimaryUserConfigPath` = the first that exists, and `readConfigLayers`
 * merges the `.jsonc` **over** the `.json`).
 *
 * Two consequences the sync must respect, and did not before:
 *   · the **effective** local config is both layers merged, not just the first
 *     file — reading only `opencode.json` would sync an incomplete picture;
 *   · on the peer, the `.jsonc` **overrides** the `.json` for the keys it sets,
 *     so a merged document written to `opencode.json` can be silently overridden
 *     by an existing `opencode.jsonc`. We therefore write to the file that
 *     actually wins there (the `.jsonc` when present) and say so.
 */
export function mergeConfigLayers(layers: readonly ConfigFileState[]): {
  effective: Record<string, unknown>
  errors: string[]
} {
  let effective: Record<string, unknown> = {}
  const errors: string[] = []
  for (const layer of layers) {
    if (layer.parseError) {
      errors.push(`${layer.basename} 解析失败：${layer.parseError}`)
      continue
    }
    if (layer.parsed) effective = mergeSticky(effective, layer.parsed)
  }
  return { effective, errors }
}

export interface ConfigFileState {
  basename: string
  raw: string
  parsed?: Record<string, unknown>
  parseError?: string
  /** A `.jsonc` with comments: the merge writes JSON, so they are lost — the UI
   *  has to say it before the user presses sync. */
  commentsWillBeLost?: boolean
}

export interface FileFingerprint {
  rel: string
  /** First 16 hex chars of sha256; `?` when the peer could not compute one. */
  hash: string
}

export interface LocalConfigState {
  dir: string
  authPath: string
  authPresent: boolean
  /** Every config layer present, in load order (`.jsonc` last = overrides). */
  layers: ConfigFileState[]
  /** Both layers merged the way the engine merges them. */
  effective: Record<string, unknown>
  layerErrors: string[]
  /** Source-map alarms (方案 A): a whitelisted entry whose `localSource` does
   *  not exist. Surfaced into every plan's notes — the whitelist must tell the
   *  truth, including about what it could not read. */
  warnings: string[]
  files: FileFingerprint[]
}

export interface PeerConfigState {
  layers: ConfigFileState[]
  effective: Record<string, unknown>
  layerErrors: string[]
  /** The file a merged document must be written to in order to take effect. */
  targetBasename: string
  authPresent: boolean
  files: FileFingerprint[]
}

/** sha256, truncated — we compare, we never need the full digest. */
function shortHash(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16)
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/')
}

/** Every file under one whitelisted entry, as a path relative to the config dir.
 *  `root` is where the bytes actually live; `emit` is always the config-relative
 *  name, because that is all the peer will ever see. Plain entries live under
 *  the config dir (`root = dir`, `sub = emit = entry name`); a mapped entry's
 *  root IS the entry — there `sub` starts empty and only `emit` carries the
 *  `skills/` prefix (方案 A: the peer's relative name never changes). */
function walkEntry(root: string, emit: string, sub: string, out: FileFingerprint[]): void {
  const abs = sub === '' ? root : join(root, sub)
  if (!existsSync(abs)) return
  const st = statSync(abs)
  if (st.isFile()) {
    out.push({ rel: toPosix(emit), hash: shortHash(readFileSync(abs)) })
    return
  }
  if (!st.isDirectory()) return
  for (const name of readdirSync(abs)) {
    const child = sub === '' ? name : `${sub}/${name}`
    const childAbs = join(root, child)
    const childStat = statSync(childAbs)
    if (childStat.isDirectory()) walkEntry(root, `${emit}/${name}`, child, out)
    else if (childStat.isFile()) out.push({ rel: toPosix(`${emit}/${name}`), hash: shortHash(readFileSync(childAbs)) })
  }
}

/** Read one config layer from disk (or the peer's base64, see parsePeerConfigRead). */
function parseLayer(basename: string, raw: string): ConfigFileState {
  const format = basename.endsWith('.jsonc') ? 'jsonc' : 'json'
  const file: ConfigFileState = { basename, raw }
  if (format === 'jsonc' && /(^|\n)\s*(\/\/|\/\*)/.test(raw)) file.commentsWillBeLost = true
  const parsed = parseConfig(format === 'jsonc' ? stripJsonc(raw) : raw)
  if (parsed.ok) file.parsed = parsed.parsed
  else file.parseError = parsed.error
  return file
}

/** 只读两层 opencode 配置的结果（不做白名单指纹）。 */
export interface LocalEffectiveConfig {
  dir: string
  /** Every config layer present, in load order (`.jsonc` last = overrides). */
  layers: ConfigFileState[]
  /** Both layers merged the way the engine merges them. */
  effective: Record<string, unknown>
  layerErrors: string[]
}

/** 只解析两层 opencode 配置（json + jsonc，jsonc 后读、键级覆盖）并合并生效值。
 *  §2.1：--with-components 的组件源看这里——**不做**白名单指纹（readLocalConfig
 *  会给 skills 树约 1.4 万个文件算哈希，组件源用不着）。 */
export function readLocalEffectiveConfig(opts: { dir?: string } = {}): LocalEffectiveConfig {
  const dir = opts.dir ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.config', 'opencode')
  const layers: ConfigFileState[] = []
  for (const name of CONFIG_CANDIDATES) {
    const abs = join(dir, name)
    if (!existsSync(abs)) continue
    layers.push(parseLayer(name, readFileSync(abs, 'utf-8')))
  }
  const { effective, errors } = mergeConfigLayers(layers)
  return { dir, layers, effective, layerErrors: errors }
}

/** The control side's config, read the way the peer's will be compared. */
export function readLocalConfig(opts: { dir?: string; authPath?: string } = {}): LocalConfigState {
  const cfg = readLocalEffectiveConfig({ dir: opts.dir })
  const dir = cfg.dir
  const authPath = opts.authPath ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.local', 'share', 'opencode', 'auth.json')
  const files: FileFingerprint[] = []
  const warnings: string[] = []
  for (const entry of INSTANCE_SYNC_ENTRIES) {
    // 方案 A source map: a mapped entry's bytes live at `localSource`, never in
    // the config dir. A missing source is an explicit alarm, not a silent skip
    // (walkEntry's old behavior) — "the config tells the truth" runs all the
    // way down.
    const root = entry.localSource === undefined ? dir : expandTilde(entry.localSource)
    if (entry.localSource !== undefined && !existsSync(root)) {
      warnings.push(`同步条目 ${entry.entry} 的本地源 ${entry.localSource} 不存在：该条目按空处理，不会向远程机器推送 ${entry.entry}/ 下的任何文件`)
      continue
    }
    if (entry.localSource === undefined) walkEntry(dir, entry.entry, entry.entry, files)
    else walkEntry(root, entry.entry, '', files) // 映射条目：root 就是条目本体，条目名只作 rel 前缀
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return { dir, authPath, authPresent: existsSync(authPath), layers: cfg.layers, effective: cfg.effective, layerErrors: cfg.layerErrors, warnings, files }
}

/**
 * One ssh round trip: **both** config layers (base64), whether `auth.json`
 * exists, and a hash per whitelisted file. `sha256sum` is coreutils; a host
 * without it reports `?` for every file, which the diff treats as "cannot tell"
 * rather than "identical" — a wrong "same" would silently skip a real change.
 */
export function buildPeerConfigReadScript(): string {
  // Entries are objects now (方案 A source map): the peer only ever sees names,
  // so the join must map to `entry` — a bare join would silently emit
  // `[object Object] …` (TS cannot catch it; the peer's find would all fail).
  const list = INSTANCE_SYNC_ENTRIES.map((e) => e.entry).join(' ')
  return [
    `D="${PEER_CONFIG_DIR}"`,
    'echo "B64_JSON_BEGIN"',
    '[ -f "$D/opencode.json" ] && base64 < "$D/opencode.json"',
    'echo "B64_JSON_END"',
    'echo "B64_JSONC_BEGIN"',
    '[ -f "$D/opencode.jsonc" ] && base64 < "$D/opencode.jsonc"',
    'echo "B64_JSONC_END"',
    `if [ -f "${PEER_AUTH_PATH}" ]; then echo "AUTH=present"; else echo "AUTH=missing"; fi`,
    'echo "LIST_BEGIN"',
    // Batched + parallel hashing: one sha256sum per 50 files, 4 at a time —
    // the per-file spawn loop cost ~minutes on EL7-class CPUs once the skills
    // tree (~14k files) entered the whitelist. The find list is joined with the
    // hash output so a file that fails to hash still emits `?` ("cannot tell",
    // never "same"); without the join it would vanish and read as "peer lacks
    // it", which turns into a wrong push.
    'F=$(mktemp /tmp/.ocrc-f.XXXXXX 2>/dev/null); H=$(mktemp /tmp/.ocrc-h.XXXXXX 2>/dev/null)',
    'if [ -n "$F" ] && [ -n "$H" ] && cd "$D" 2>/dev/null; then',
    `  for e in ${list}; do [ -e "$e" ] || continue; find "$e" -type f 2>/dev/null; done | sort -u > "$F"`,
    "  tr '\\n' '\\0' < \"$F\" | xargs -0 -r -n50 -P4 sha256sum 2>/dev/null > \"$H\"",
    // sha256sum prints `<64hex>␣␣<name>` (text mode) — name starts at col 67.
    `  awk 'NR==FNR { if (length($0) > 66) h[substr($0,67)] = substr($0,1,16); next } { print (($0 in h) ? h[$0] : "?") " " $0 }' "$H" "$F"`,
    'else',
    // Floor fallback (no mktemp / unwritable /tmp): the original per-file loop.
    `  cd "$D" 2>/dev/null && for e in ${list}; do [ -e "$e" ] || continue; find "$e" -type f 2>/dev/null; done | sort -u | while IFS= read -r rel; do`,
    '    h=$(sha256sum "$rel" 2>/dev/null | cut -c1-16)',
    '    echo "${h:-?} $rel"',
    '  done',
    'fi',
    'rm -f "$F" "$H" 2>/dev/null',
    'echo "LIST_END"',
  ].join('\n')
}

function decodeBlock(stdout: string, name: string): string | undefined {
  const re = new RegExp(`${name}_BEGIN\\r?\\n([\\s\\S]*?)\\r?\\n${name}_END`)
  const block = re.exec(stdout)
  if (!block) return undefined
  const body = block[1].replace(/[\r\n]/g, '')
  if (!body.trim()) return undefined
  return Buffer.from(body, 'base64').toString('utf-8')
}

export function parsePeerConfigRead(stdout: string): PeerConfigState {
  const layers: ConfigFileState[] = []
  const json = decodeBlock(stdout, 'B64_JSON')
  const jsonc = decodeBlock(stdout, 'B64_JSONC')
  if (json !== undefined) layers.push(parseLayer('opencode.json', json))
  if (jsonc !== undefined) layers.push(parseLayer('opencode.jsonc', jsonc))
  const { effective, errors } = mergeConfigLayers(layers)
  const files: FileFingerprint[] = []
  const list = /LIST_BEGIN\r?\n([\s\S]*?)\r?\nLIST_END/.exec(stdout)?.[1] ?? ''
  for (const line of list.split('\n')) {
    const m = /^(\S+)\s+(.+)$/.exec(line.trim())
    if (m) files.push({ hash: m[1], rel: m[2] })
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return {
    layers,
    effective,
    layerErrors: errors,
    // The `.jsonc` wins when it exists (source-verified load order), so that is
    // where a merged document has to land to actually take effect.
    targetBasename: jsonc !== undefined ? 'opencode.jsonc' : 'opencode.json',
    authPresent: /^AUTH=present$/m.test(stdout),
    files,
  }
}

export interface ConfigDiff {
  /** On the control side only. */
  add: string[]
  /** Both sides, different content. */
  change: string[]
  /** Both sides, same content (hash `?` never counts as same). */
  same: string[]
  /** On the peer only — reported, and removed only when named in `deletes`. */
  peerOnly: string[]
  /** Entries the peer could not be hashed for (`?`): "cannot tell", not "same". */
  unknown: string[]
  auth: { local: boolean; peer: boolean }
}

export function diffConfig(local: LocalConfigState, peer: PeerConfigState): ConfigDiff {
  const diff: ConfigDiff = { add: [], change: [], same: [], peerOnly: [], unknown: [], auth: { local: local.authPresent, peer: peer.authPresent } }
  const peerMap = new Map(peer.files.map((f) => [f.rel, f.hash]))
  const localMap = new Map(local.files.map((f) => [f.rel, f.hash]))
  for (const [rel, hash] of localMap) {
    const remote = peerMap.get(rel)
    if (remote === undefined) diff.add.push(rel)
    else if (remote === '?' || hash === '?') diff.unknown.push(rel)
    else if (remote !== hash) diff.change.push(rel)
    else diff.same.push(rel)
  }
  for (const rel of peerMap.keys()) if (!localMap.has(rel)) diff.peerOnly.push(rel)
  diff.add.sort(); diff.change.sort(); diff.same.sort(); diff.peerOnly.sort(); diff.unknown.sort()
  return diff
}

export interface SyncPlan {
  /** The file the merged document is written to on the peer. */
  basename: string
  /** Only the files that actually differ (plus the merged config). */
  files: string[]
  /** The merged document, ready to serialize. */
  merged?: Record<string, unknown>
  configChanged: boolean
  /** The v1 `plugin` key, preserved from the peer (openchamber owns it). */
  preservedPluginKey: boolean
  /** v2 `plugins` entries ocrc is responsible for (from component manifests;
   *  object entries carry the component-declared options). */
  managedPlugins: PeerPluginEntry[]
  /** Legacy: keys dropped because a peer-owned layer manages them. */
  droppedManagedKeys: string[]
  /** Literal secrets replaced by `{env:VAR}` (MCP environment only). */
  secretsReplaced: Array<{ path: string; env: string }>
  /** Peer-only files the caller asked to remove. */
  deletes: string[]
  /** Keys the caller asked to remove from the merged config (`provider:x`). */
  keyDeletes: { requested: string[]; removed: string[] }
  /** Peer-only keys we did NOT remove — the panel offers them as
   *  checkboxes, so the list is the choice the user is being offered.
   *  `collection` 是父容器的点路径（'' = 顶层），`--delete-key` 用 `collection:key`
   *  或 `collection.key` 都收；既有的 `provider:lmuai` / `mcp.servers:acc` 形状不变。 */
  keyDeleteCandidates: Array<{ collection: string; key: string }>
  /** Provider baseURL rewrites applied for this peer (C2b). */
  baseUrlRewrites: Array<{ provider: string; from?: string; to: string }>
  commentsWillBeLost?: boolean
  /** Keys our merged document would set that the peer's overriding layer also
   *  sets with a different value — i.e. keys that will NOT take effect. Named so
   *  the user can act instead of wondering why the sync "did nothing". */
  shadowed: string[]
  notes: string[]
}

/**
 * Collections where "present locally" is the user's whole intent.
 *
 * The panel has no delete for a provider (upstream ships only add/edit/disable),
 * so a sync is the only way to say "remove it". Deletion stays **explicit** —
 * `findPeerOnlyKeys` only *reports* candidates, and `applyKeyDeletes` removes
 * what the caller named — because the alternative (treating the local file as
 * authoritative for the whole map) would delete a provider someone added on the
 * peer, which is exactly the "peer's own keys survive" rule C2 protects.
 */
export const MANAGED_COLLECTIONS = [
  { id: 'provider', path: ['provider'] },
  // opencode v2 的复数形状（custom provider 写这里：providers.<id>.settings.baseURL）。
  // legacy 单数仍在列表里：老配置/老 CLI 还在用它，两边都要纳入"peer-only 报告"。
  { id: 'providers', path: ['providers'] },
  { id: 'mcp.servers', path: ['mcp', 'servers'] },
] as const

/** Keys that exist on the peer but not locally, per managed collection. */
export function findPeerOnlyKeys(
  localEffective: Record<string, unknown>,
  peerEffective: Record<string, unknown>,
): Array<{ collection: string; key: string }> {
  const out: Array<{ collection: string; key: string }> = []
  for (const { id, path } of MANAGED_COLLECTIONS) {
    const at = (doc: Record<string, unknown>) => {
      let node: unknown = doc
      for (const step of path) {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined
        node = (node as Record<string, unknown>)[step]
      }
      return node && typeof node === 'object' && !Array.isArray(node) ? (node as Record<string, unknown>) : undefined
    }
    const localMap = at(localEffective)
    const peerMap = at(peerEffective)
    if (!peerMap) continue
    for (const key of Object.keys(peerMap)) {
      if (!localMap || !(key in localMap)) out.push({ collection: id, key })
    }
  }
  // ── 全推送面：把"对端独有键"从两个集合扩到整份文档 ──
  // 起因（2026-10 实况）：v1 时代留在对端的两枚键（compaction.tail_turns、顶层
  // subagent_depth）不在任何集合里，于是它们在每一次 sync 里都"看不见"地活着，
  // 直到有人手工考古。删除仍然**只报告、永远显式**（C2）；这里只是把报告面补齐。
  //
  // 深度 ≤ 2：与 findShadowedKeys 同一条可操作性规则 —— `compaction.tail_turns`
  // 是可以下手的一件事，两三百条叶子路径不是。整棵只在远端存在的容器按"容器本身"
  // 报告（删它 = 删整块），不再往里数。
  //
  // 两个已管理的集合（provider / mcp.servers）在上面按条目报过了，这里跳过它们的
  // 子树，避免同一件事报两遍；集合内部共享条目的值差异属本地赢的合并语义，不在这里。
  const inManagedSubtree = (path: string[]) =>
    MANAGED_COLLECTIONS.some((c) => c.path.length <= path.length && c.path.every((step, i) => path[i] === step))
  /** 这块子树里有没有"不归已管理集合管"的内容（决定"只在远端的容器"要不要报/下走）。 */
  const hasOutsideManaged = (node: Record<string, unknown>, path: string[]): boolean => {
    for (const [key, value] of Object.entries(node)) {
      const here = [...path, key]
      if (inManagedSubtree(here)) continue
      const child = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
      if (!child || hasOutsideManaged(child, here)) return true
    }
    return false
  }
  const asRecord = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  const walk = (peerNode: Record<string, unknown>, localNode: unknown, path: string[]): void => {
    for (const [key, value] of Object.entries(peerNode)) {
      const here = [...path, key]
      if (inManagedSubtree(here)) continue
      const localValue = asRecord(localNode)?.[key]
      if (localValue === undefined) {
        // 只在远端的容器，若里面全是已管理集合的内容（例如对端有 mcp、本地没有），
        // 就不报容器本身 —— 集合分支已经按条目报过了，再报一次是纯噪声。
        if (asRecord(value) && here.length < 2 && !hasOutsideManaged(asRecord(value) as Record<string, unknown>, here)) continue
        // collection 用父容器的点路径（顶层为 ''）—— 与既有的 `provider:lmuai`
        // 同一种写法，`--delete-key` 把 `:` 与 `.` 都当路径分隔符。
        out.push({ collection: path.join('.'), key })
        continue
      }
      if (here.length < 2) {
        const peerChild = asRecord(value)
        const localChild = asRecord(localValue)
        if (peerChild && localChild) walk(peerChild, localChild, here)
      }
    }
  }
  walk(peerEffective, localEffective, [])
  return out.sort((a, b) => `${a.collection}:${a.key}`.localeCompare(`${b.collection}:${b.key}`))
}

/** Remove the named keys from a merged document. Unknown/absent keys are ignored
 *  (a stale checkbox must not fail a whole sync).
 *
 *  Spec = 一条路径，`:` 与 `.` 都当分隔符：`provider:lmuai`（集合条目，历史写法）、
 *  `compaction.tail_turns`（全推送面的嵌套键）、`subagent_depth`（顶层键）三种都收。
 *  删除按路径逐级下走，走到头才删叶子 —— 中间任一步不存在就当"没有对应项"报给调用方
 *  （绝不因为一次手滑把整个容器删掉）。
 */
export function applyKeyDeletes(
  merged: Record<string, unknown>,
  deletes: readonly string[],
): { merged: Record<string, unknown>; removed: string[] } {
  const next = structuredClone(merged) as Record<string, unknown>
  const removed: string[] = []
  for (const spec of deletes) {
    const segments = String(spec).split(/[.:]/).filter((s) => s.length > 0)
    if (segments.length === 0) continue
    const parent = segments.slice(0, -1).reduce<Record<string, unknown> | undefined>((node, step) => {
      const child = node?.[step]
      return child && typeof child === 'object' && !Array.isArray(child) ? (child as Record<string, unknown>) : undefined
    }, next)
    const leaf = segments[segments.length - 1]
    if (!parent || !(leaf in parent)) continue
    delete parent[leaf]
    removed.push(spec)
  }
  return { merged: next, removed }
}

/**
 * Which of our keys the peer's higher-priority layer would override.
 *
 * Reported at depth ≤ 2 (`provider.deepseek`) because that is the granularity a
 * person can act on: "your peer's opencode.jsonc still wins for provider.deepseek"
 * is actionable; a list of 200 leaf paths is not.
 */
export function findShadowedKeys(higher: Record<string, unknown>, merged: Record<string, unknown>): string[] {
  const out = new Set<string>()
  const walk = (node: unknown, path: string[]): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      const current = path.reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), merged)
      if (JSON.stringify(current) !== JSON.stringify(node)) out.add(path.slice(0, 2).join('.'))
      return
    }
    for (const [key, value] of Object.entries(node)) walk(value, [...path, key])
  }
  for (const [key, value] of Object.entries(higher)) walk(value, [key])
  return [...out].sort()
}

/**
 * Decide exactly what one sync would do. Pure: no fs, no ssh — so the panel can
 * show the same numbers the apply step will act on, and tests can pin the rules.
 */
export function planConfigSync(
  local: LocalConfigState,
  peer: PeerConfigState,
  opts: {
    deletes?: readonly string[]
    /** `provider:acc-provider` / `mcp.servers:acc` — explicit config-key removals. */
    keyDeletes?: readonly string[]
    providerBaseUrl?: Record<string, string>
    /** v2 `plugins` entries the components being installed declare. Each one is a
     *  directory entry (`…/.ocrc/components/<n>/package`) — the form the peer can
     *  actually load. §2.3：与对端同组件的目录条目**不重复登记**，options 深合并进
     *  对端那条（见 planConfigSync 里的存活规则）。 */
    componentPlugins?: readonly PeerPluginEntry[]
    /** Component names whose directory entry will be on the peer after this sync
     *  （只传"目录条目确实会写"的那些——探对端不中的保留 npm 串）。§2.3：名单与
     *  specNames 都为空 = 裸 sync，组件名改从对端 plugins 里的目录条目反推。 */
    componentNames?: readonly string[]
    /** 组件的 npm 名（去版本、scope 保留，如 `@bd7pil/reeve`）：本地 npm 串与
     *  目录条目的同包判定靠它（§2.1 的 nameOf 规则，取代写死的 `@bd7pil/`）。 */
    componentSpecNames?: readonly string[]
    /** §2.1 分类判「不写入对端」的本地条目（本地路径、取件失败、坏对象）：
     *  合并时按原样排除。undefined = 调用方没跑组件源推导（裸 sync）。§2.3 起
     *  本地路径形态的语法兜底两个分支都走（传空名单的裸 sync 同样不把本地路径
     *  写给对端）。 */
    localPluginDrops?: readonly PeerPluginEntry[]
    diff?: ConfigDiff
    /** Write the commented override layer anyway (comments are lost). Off by
     *  default: that file is the user's, and its comments are documentation. */
    preferCommentedTarget?: boolean
  } = {},
): SyncPlan {
  const diff = opts.diff ?? diffConfig(local, peer)
  const notes: string[] = []
  const jsoncLayer = peer.layers.find((l) => l.basename === 'opencode.jsonc')
  const commentedTarget = !!jsoncLayer?.commentsWillBeLost
  // Writing a commented `.jsonc` as JSON destroys the user's own annotations —
  // this peer's file documents platform differences across three machines. So we
  // land in the primary `opencode.json` instead and name the keys the commented
  // layer will keep overriding; `preferCommentedTarget` is the explicit opt-in.
  const basename = commentedTarget && !opts.preferCommentedTarget ? 'opencode.json' : peer.targetBasename
  const plan: SyncPlan = {
    basename,
    files: [],
    configChanged: false,
    preservedPluginKey: false,
    managedPlugins: [...(opts.componentPlugins ?? [])],
    droppedManagedKeys: [],
    secretsReplaced: [],
    deletes: [...(opts.deletes ?? [])].filter((rel) => diff.peerOnly.includes(rel)),
    keyDeletes: { requested: [...(opts.keyDeletes ?? [])], removed: [] },
    keyDeleteCandidates: findPeerOnlyKeys(local.effective, peer.effective),
    baseUrlRewrites: [],
    shadowed: [],
    notes,
  }
  for (const err of local.layerErrors) notes.push(`本地 ${err}——该层未参与合并`)
  // 方案 A 源映射报警跟着进 plan：面板/CLI 显示的 notes 必须包含"本地源缺失"这类真相。
  for (const w of local.warnings) notes.push(w)
  for (const err of peer.layerErrors) notes.push(`远程机器 ${err}——该层未参与合并`)

  // The config file is never "just another file": it is merged, and the merged
  // document is written to one layer. Listing the other layer as a file to push
  // would be a lie (we do not send it).
  const otherLayers = CONFIG_CANDIDATES.filter((name) => name !== plan.basename && peer.layers.some((l) => l.basename === name))
  plan.files = [...diff.add, ...diff.change].filter((rel) => !CONFIG_CANDIDATES.includes(rel as typeof CONFIG_CANDIDATES[number]))
  if (otherLayers.length > 0 && !commentedTarget) {
    notes.push(`远程机器的 ${otherLayers.join('/')} 是低优先级层（被 ${plan.basename} 覆盖），只参与合并、不单独推`)
  }

  let merged: Record<string, unknown> | undefined
  if (Object.keys(local.effective).length > 0) {
    merged = mergeSticky(peer.effective, local.effective)
    // C2b: a peer without egress reaches a provider through the relay/internal
    // gateway, so the baseURL may have to change for THIS host only. Both shapes
    // are rewritten: v2 `providers.<id>.settings.baseURL` and legacy
    // `provider.<id>.options.baseURL`.
    for (const [provider, url] of Object.entries(opts.providerBaseUrl ?? {})) {
      const plural = (merged.providers as Record<string, Record<string, unknown>> | undefined)?.[provider]
      if (plural) {
        if (!plural.settings || typeof plural.settings !== 'object' || Array.isArray(plural.settings)) plural.settings = {}
        const settings = plural.settings as Record<string, unknown>
        const from = typeof settings.baseURL === 'string' ? settings.baseURL : undefined
        if (from !== url) {
          settings.baseURL = url
          plan.baseUrlRewrites.push({ provider, from, to: url })
        }
      }
      const entry = (merged.provider as Record<string, Record<string, unknown>> | undefined)?.[provider]
      if (entry) {
        if (!entry.options) entry.options = {}
        const options = entry.options as Record<string, unknown>
        const from = typeof options.baseURL === 'string' ? options.baseURL : undefined
        if (from !== url) {
          options.baseURL = url
          plan.baseUrlRewrites.push({ provider, from, to: url })
        }
      }
    }
    const stripped = stripLiteralSecrets(merged)
    merged = stripped.config
    plan.secretsReplaced = stripped.replaced
    // C4: removals happen before the write and only for what the caller named —
    // the panel's checkboxes are the decision, not the diff.
    if (plan.keyDeletes.requested.length > 0) {
      const applied = applyKeyDeletes(merged, plan.keyDeletes.requested)
      merged = applied.merged
      plan.keyDeletes.removed = applied.removed
      if (applied.removed.length > 0) notes.push(`按你的选择删除：${applied.removed.join('、')}（旧配置已先备份）`)
      const missed = plan.keyDeletes.requested.filter((spec) => !applied.removed.includes(spec))
      if (missed.length > 0) notes.push(`以下删除请求没有对应项（已忽略）：${missed.join('、')}`)
    }
    // v1 `plugin` belongs to the peer's own openchamber: never push our local
    // value; carry the peer's through untouched.
    plan.preservedPluginKey = 'plugin' in peer.effective
    if (plan.preservedPluginKey) merged.plugin = peer.effective.plugin
    else delete merged.plugin
    // v2 `plugins` merges as a UNION across config layers — verified on a real
    // v2.0.32 engine: two documents each contributed an entry and both loaded.
    // So this key is merged (peer + local + component-declared), never dropped.
    // The control side may name a component by package (`@bd7pil/reeve@0.1.2`)
    // while the peer can only load it from the installed directory — copying the
    // package spec to an air-gapped peer adds a plugin that can never resolve.
    //
    // §2.1：字符串与 {package, options} 对象条目都保留（asStrings 曾把对象条目
    // 整条丢掉，"已同步"是假话）；组件源分类判「不写入对端」的本地条目按原样排除。
    //
    // §2.3 存活规则：一个组件在对端只留**一条**条目，且是目录条目
    // （…/.ocrc/components/<n>/package）。前提：对端有该组件目录，或本次会安装它。
    // 前提成立时，同包的其它形态（本地 npm 串、{package, options} 对象、本次生成
    // 的目录条目）都不单独成条，options 深合并进那条目录条目；对端那条原位存活
    // （字符串形态遇到 options 升为对象）。前提不成立——对端没有该目录——时本地
    // npm 串原样同步：带组件的路径上这是调用方探对端的结论（名单里没有它），裸
    // sync 上是对端 plugins 里没有它的目录条目。
    //
    // 为什么不能靠同值去重：§4.5 的 apply 登记进对端的对象条目与本次生成的对象
    // 条目同包、同路径、不同值（对端多一枚部署键），JSON 键不一样，并集会留下
    // 两条 → 引擎加载两次（advisor B1 的"双 reeve"）。
    const asEntries = (v: unknown): PeerPluginEntry[] => {
      if (!Array.isArray(v)) return []
      const out: PeerPluginEntry[] = []
      for (const x of v) {
        if (typeof x === 'string' && x.trim().length > 0) { out.push(x); continue }
        if (pluginEntryPackage(x) !== null) out.push(x as PeerPluginEntry)
      }
      return out
    }
    const callerNames = opts.componentNames ?? []
    const callerSpecNames = opts.componentSpecNames ?? []
    /** 裸 sync：调用方没给任何组件身份——CLI 不带 --with-components/--component，
     *  或推导一无所获（取件失败、条目为非组件）。 */
    const bareSync = callerNames.length === 0 && callerSpecNames.length === 0
    /** npm 名去 scope（`@bd7pil/reeve` → `reeve`）。只用于"折并进哪条目录条目"的
     *  定位与裸 sync 的同包判定，不进 nameOf（§2.1 负例守的是删对端条目）。 */
    const unscoped = (n: string): string => n.replace(/^@[^/]+\//, '')
    const entryOptions = (entry: PeerPluginEntry): Record<string, unknown> | undefined => {
      const o = typeof entry === 'string' ? undefined : (entry as { options?: unknown }).options
      return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined
    }
    const plugins: PeerPluginEntry[] = []
    const seen = new Set<string>()
    /** 并集里推入一条（同值去重）；已在并集里返回 undefined。 */
    const push = (entry: PeerPluginEntry): number | undefined => {
      const key = pluginEntryKey(entry)
      if (seen.has(key)) return undefined
      seen.add(key)
      plugins.push(entry)
      return plugins.length - 1
    }
    /** 组件名 → 幸存目录条目在 plugins 里的下标。对端的优先；本次生成的目录条目
     *  在对端没有时补位。本地的目录形态永远不当幸存者（那是控制端的路径）。 */
    const owners = new Map<string, number>()
    /** 幸存目录条目还没出现时先攒着的 options（本地条目排在组件条目前面）。 */
    const stash = new Map<string, Record<string, unknown>[]>()
    /** 组件名 → 折并进来的条目（提示用）。 */
    const folded = new Map<string, string[]>()
    /** 真有 options 并进去的组件（提示里才说"options 已深合并"）。 */
    const foldedOptions = new Set<string>()
    /** 把 options 深合并进幸存条目：新来的同名键赢、对端独有的键保留——与安装通道
     *  mergePeerPluginEntries 同一个 mergeOptionsDeep 语义。不碰对端对象本体
     *  （peer.effective 还要参与 hasChanges 比较）。 */
    const mergeInto = (owner: string, idx: number, options: Record<string, unknown>): void => {
      const current = plugins[idx]
      if (current === undefined) return
      foldedOptions.add(owner)
      const currentOptions = entryOptions(current)
      const base = typeof current === 'string' ? { package: current } : { ...current }
      const merged: PeerPluginEntry = {
        ...base,
        options: currentOptions ? (mergeOptionsDeep(currentOptions, options) as Record<string, unknown>) : structuredClone(options),
      }
      plugins[idx] = merged
      seen.add(pluginEntryKey(merged))
    }
    const fold = (owner: string, entry: PeerPluginEntry, label: string): void => {
      folded.set(owner, [...(folded.get(owner) ?? []), label])
      const options = entryOptions(entry)
      if (!options) return
      const idx = owners.get(owner)
      if (idx === undefined) stash.set(owner, [...(stash.get(owner) ?? []), options])
      else mergeInto(owner, idx, options)
    }
    for (const entry of asEntries(peer.effective.plugins)) {
      const idx = push(entry)
      if (idx === undefined) continue
      const name = componentDirName(pluginEntryPackage(entry) ?? '')
      if (name !== null && !owners.has(name)) owners.set(name, idx)
    }
    /** 对端 plugins 里的目录条目反推出的组件名——每一条都证明"对端有该组件目录"。 */
    const peerDirNames = new Set(owners.keys())
    /** 幸存目录条目的组件名全集：对端的 + 本次 componentPlugins 将写入的。 */
    const survivorNames = new Set(peerDirNames)
    for (const entry of opts.componentPlugins ?? []) {
      const name = componentDirName(pluginEntryPackage(entry) ?? '')
      if (name !== null) survivorNames.add(name)
    }
    const drops = opts.localPluginDrops === undefined ? undefined : new Set(opts.localPluginDrops.map(pluginEntryKey))
    const barePathDropped: string[] = []
    const localPlugins = asEntries(local.effective.plugins).filter((entry) => {
      if (drops?.has(pluginEntryKey(entry))) return false
      const pkg = pluginEntryPackage(entry)
      // 本地路径形态的条目对端永远解析不了（引擎 source.ts 对本地路径 stat）：不写、
      // 给一句提示。推导分支与裸分支一视同仁——调用方没分类到的本地路径（CLI 裸 sync
      // 传的是空名单）与 A 类组件源的原路径条目（对端写的是目录条目）都不该上对端。
      // 唯一的例外：本身就是组件目录条目形态、且该组件有幸存目录条目——它走下面的
      // 折并（options 并进幸存那条），路径同样不写。
      if (pkg !== null && isLocalPathSpec(pkg)) {
        const name = componentDirName(pkg)
        if (name === null || !survivorNames.has(name)) {
          barePathDropped.push(pluginEntryRaw(entry))
          return false
        }
      }
      return true
    })
    /** 裸 sync 的宽松判定（带 scope 的 npm 名去 scope 后与目录条目的组件名同名）只在
     *  该组件名下候选唯一时成立：`@bd7pil/reeve` 与 `@other/reeve` 同时在场就判不出
     *  哪条是组件的 npm 名——都原样同步并说明，不猜。 */
    const looseCandidates = new Map<string, Set<string>>()
    if (bareSync) {
      for (const entry of [...localPlugins, ...(opts.componentPlugins ?? [])]) {
        const n = nameOf(pluginEntryPackage(entry) ?? '')
        if (n === null) continue
        const bare = unscoped(n)
        if (bare === n || !peerDirNames.has(bare)) continue
        const set = looseCandidates.get(bare) ?? new Set<string>()
        set.add(n)
        looseCandidates.set(bare, set)
      }
    }
    /** 靠宽松判定折并进来的组件（提示里注明这是没有 manifest 的判定）。 */
    const looseOwners = new Set<string>()
    /** 这条条目是哪个组件的 npm 串（该组件目录在对端，或本次会装）→ 组件名；不是 → null。 */
    const componentOf = (entry: PeerPluginEntry): string | null => {
      const n = nameOf(pluginEntryPackage(entry) ?? '')
      if (n === null) return null
      if (!bareSync) {
        // 调用方带着 manifest 身份：精确按 nameOf——§2.1 负例照旧，`reeve-tools`、
        // `@other/reeve` 不在名单里就不匹配。经 npm 名命中的，折并目标按去 scope
        // 同名的组件目录条目定位。
        if (callerNames.includes(n)) return n
        return callerSpecNames.includes(n) ? unscoped(n) : null
      }
      // 裸 sync：组件名只能从对端 plugins 里的目录条目按 nameOf 反推。不带 scope 的
      // npm 名精确相等；带 scope 的去 scope 后同名——裸 sync 手里没有 manifest，这是
      // 能拿到的全部证据。它只决定"这条是否单独成条"，对端条目一条不删。
      if (peerDirNames.has(n)) return n
      const bare = unscoped(n)
      if (bare === n || !peerDirNames.has(bare) || looseCandidates.get(bare)?.size !== 1) return null
      looseOwners.add(bare)
      return bare
    }
    const incoming = (entry: PeerPluginEntry, fromComponent: boolean): void => {
      const dir = componentDirName(pluginEntryPackage(entry) ?? '')
      if (dir !== null) {
        // 目录条目：该组件已有幸存条目 → 并进那条；本次生成的目录条目在对端没有时
        // 自己当幸存者。本地的目录形态到这儿时必有幸存组件名（否则上面已按本地
        // 路径丢弃），只折并、不当幸存者——那是控制端的路径。
        if (owners.has(dir) || !fromComponent) {
          fold(dir, entry, fromComponent ? '组件声明的目录条目' : `\`${pluginEntryRaw(entry)}\``)
          return
        }
      } else {
        const owner = componentOf(entry)
        if (owner !== null) {
          fold(owner, entry, `\`${pluginEntryRaw(entry)}\``)
          return
        }
      }
      const idx = push(entry)
      if (idx === undefined || dir === null) return
      if (!owners.has(dir)) owners.set(dir, idx)
      for (const options of stash.get(dir) ?? []) mergeInto(dir, idx, options)
      stash.delete(dir)
    }
    for (const entry of localPlugins) incoming(entry, false)
    for (const entry of opts.componentPlugins ?? []) incoming(entry, true)
    if (barePathDropped.length > 0) {
      notes.push(`本地路径插件条目不会同步到远程机器：${barePathDropped.map((r) => `\`${r}\``).join('、')}（远程机器没有控制端的文件系统路径；离线携带用 apply --with-components）`)
    }
    for (const [owner, labels] of folded) {
      const loose = looseOwners.has(owner)
        ? '；裸 sync 手里没有组件 manifest，带 scope 的 npm 名按"去 scope 同名"判同包（要精确判定请带 --with-components）'
        : ''
      notes.push(`组件 \`${owner}\` 只留一条目录条目：${labels.join('、')} 不单独成条${foldedOptions.has(owner) ? '（options 已并入目录条目）' : ''}${loose}`)
    }
    for (const [owner, candidates] of looseCandidates) {
      if (candidates.size > 1) {
        notes.push(`判不出哪条是组件 \`${owner}\` 的 npm 名（去 scope 同名：${[...candidates].map((c) => `\`${c}\``).join('、')}）——这些条目原样同步；要精确判定请带 --with-components`)
      }
    }
    if (plugins.length > 0) merged.plugins = plugins
    else delete merged.plugins
    plan.managedPlugins = [...(opts.componentPlugins ?? [])]
    if (plan.preservedPluginKey) notes.push('远程机器的 v1 plugin 键由它自己的 OpenChamber 管理，原样保留')
    if (plan.managedPlugins.length > 0) notes.push(`组件插件条目：${plan.managedPlugins.map((e) => (typeof e === 'string' ? e : `${e.package}（带 options）`)).join('、')}`)
    plan.merged = merged
    plan.configChanged = hasChanges(peer.effective, merged)
    if (plan.configChanged) plan.files.unshift(plan.basename)
    if (commentedTarget) {
      if (opts.preferCommentedTarget) {
        plan.commentsWillBeLost = true
        notes.push(`远程机器 ${peer.targetBasename} 里有注释，按你的选择写回（注释会丢）`)
      } else {
        // Keys we deliberately do not write (the managed plugin layer) are not
        // "shadowed" — naming them would send the user after a non-issue.
        plan.shadowed = findShadowedKeys(jsoncLayer?.parsed ?? {}, merged)
          .filter((key) => key.split('.')[0] !== 'plugin' && key.split('.')[0] !== 'plugins')
        notes.push(`远程机器 ${peer.targetBasename} 有注释，不重写它（注释是你的文档）；本次写 opencode.json`)
        if (plan.shadowed.length > 0) {
          notes.push(`以下键会被远程机器 ${peer.targetBasename} 的现值覆盖，同步后不生效：${plan.shadowed.join('、')}——更新或删掉那个文件才生效`)
        }
      }
    }
  } else {
    notes.push('本地没有 opencode.json/jsonc —— 只同步目录类条目')
  }
  if (diff.unknown.length > 0) notes.push(`${diff.unknown.length} 个文件远程机器没算出文件指纹（缺 sha256sum）：按"不可判定"处理，不当作相同`)
  if (diff.peerOnly.length > 0 && plan.deletes.length === 0) {
    notes.push(`远程机器独有的 ${diff.peerOnly.length} 个文件不会被动（要删得显式勾选）`)
  }
  if (plan.keyDeleteCandidates.length > 0 && plan.keyDeletes.requested.length === 0) {
    const list = plan.keyDeleteCandidates.map((c) => (c.collection ? `${c.collection}:${c.key}` : c.key))
    notes.push(`远程机器独有、本地没有的配置项不会被动（要删得显式勾选）：${list.join('、')}`)
  }
  return plan
}

/**
 * Stage the tree we are about to tar: the whitelisted entries, with the config
 * file replaced by the **merged** document. Staging (instead of tarring the
 * local dir directly) is what makes the merge apply to the peer's file rather
 * than a byte copy of ours.
 */
export function isSafeConfigRel(rel: string): boolean {
  if (!rel || rel.length > 512) return false
  if (rel.includes('\0') || rel.includes('\\')) return false
  if (/^[a-zA-Z]:/.test(rel)) return false
  if (rel.startsWith('/')) return false
  const segs = rel.split('/')
  // `.`/`..`/empty segments (`a//b`) would walk or duplicate — neither is a
  // path we ever produced, so neither is a path we ever accept.
  return segs.every((s) => s.length > 0 && s !== '.' && s !== '..')
}

/** Stage exactly the files the plan will push (per file: the ignore table and
 *  the tree's checkboxes can both carve holes a whole-directory copy would
 *  fill back in). Links are dereferenced on purpose: the peer is another
 *  machine — a link's target does not exist there.
 *
 *  方案 A source map: `sources` names per-entry absolute roots for entries whose
 *  bytes live outside the config dir (`skills` → ~/.agents/skills). A rel under
 *  a mapped entry is read from its root — NEVER from `sourceDir`, which must
 *  not grow a shadow copy; a mapped rel whose source file is missing is simply
 *  not staged. Unmapped rels keep reading `sourceDir` (behavior unchanged). */
export function stageConfigFiles(opts: {
  sourceDir: string
  destDir: string
  files: readonly string[]
  mergedConfig?: { basename: string; content: string }
  sources?: readonly { entry: string; root: string }[]
}): string[] {
  mkdirSync(opts.destDir, { recursive: true })
  const staged: string[] = []
  for (const rel of opts.files) {
    if (!isSafeConfigRel(rel)) continue
    // The config doc travels as the MERGED document (mergedConfig below), never
    // as a byte copy of ours.
    if ((CONFIG_CANDIDATES as readonly string[]).includes(rel)) continue
    const mapped = opts.sources?.find((s) => rel === s.entry || rel.startsWith(`${s.entry}/`))
    const sub = mapped ? rel.slice(mapped.entry.length + 1) : rel
    const src = join(mapped ? mapped.root : opts.sourceDir, sub)
    if (!existsSync(src)) continue
    const dest = join(opts.destDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(src, dest)
    staged.push(rel)
  }
  if (opts.mergedConfig) {
    writeFileSync(join(opts.destDir, opts.mergedConfig.basename), opts.mergedConfig.content)
    staged.push(opts.mergedConfig.basename)
  }
  return staged
}

// ── pull（对端 → 控制端）──────────────────────────────────────────────────────

/** Hard cap on one pull, measured on the uncompressed size the peer reports. */
export const MAX_PULL_BYTES = 512 * 1024 * 1024

/**
 * The peer side of a pull: report the uncompressed byte sum, then stream a
 * gzipped tar of exactly the named paths on stdout. `dryRun` stops after the
 * size — a preview that costs one `du`, not a compression round trip.
 * Paths arrive pre-validated (`isSafeConfigRel`); they are single-quoted here
 * anyway, because defensive quoting is the whole job of a script builder.
 */
export function buildPeerPullScript(paths: readonly string[], opts: { dryRun?: boolean } = {}): string {
  const qq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  const list = paths.map(qq).join(' ')
  return [
    `D="${PEER_CONFIG_DIR}"`,
    'cd "$D" 2>/dev/null || { echo "PULL_ERR cannot-enter-config-dir"; exit 3; }',
    'missing=0',
    `for p in ${list}; do [ -e "$p" ] || { echo "PULL_MISSING $p"; missing=1; }; done`,
    '[ "$missing" = 0 ] || exit 4',
    `echo "PULL_SIZE $(du -sb ${list} 2>/dev/null | awk '{s+=$1} END {print s+0}')"`,
    ...(opts.dryRun ? ['exit 0'] : [`tar czf - ${list}`]),
  ].join('\n')
}

/** Success path: `PULL_SIZE <n>\n` followed by the raw gzip stream. */
export function parsePullSize(buf: Buffer): { bytes: number; gzip: Buffer } {
  const nl = buf.indexOf(0x0a)
  if (nl < 0) throw new Error('拉取输出里没有 PULL_SIZE 行')
  const line = buf.subarray(0, nl).toString('utf-8').trim()
  const m = /^PULL_SIZE (\d+)$/.exec(line)
  if (!m) throw new Error(`拉取输出头不是 PULL_SIZE：${line.slice(0, 80)}`)
  return { bytes: Number(m[1]), gzip: buf.subarray(nl + 1) }
}

/** Failure path: collect PULL_MISSING / PULL_ERR lines from a text stdout. */
export function parsePullFailures(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const missing = lines.filter((l) => l.startsWith('PULL_MISSING ')).map((l) => l.slice('PULL_MISSING '.length))
  const errs = lines.filter((l) => l.startsWith('PULL_ERR ')).map((l) => l.slice('PULL_ERR '.length))
  const parts: string[] = []
  if (missing.length > 0) parts.push(`远程机器已不存在：${missing.join('、')}`)
  if (errs.length > 0) parts.push(errs.join('；'))
  return parts.join('；') || text.split('\n').filter(Boolean).slice(-1)[0] || '拉取失败'
}

export interface ExtractedFile { rel: string; content: Buffer }
export interface TarExtractResult {
  files: ExtractedFile[]
  dirs: string[]
  /** Non-regular entries (links, devices) and entries outside the requested
   *  roots — reported, never written. */
  skipped: Array<{ name: string; type: string }>
}

/**
 * Hand-rolled GNU-tar reader (zero runtime deps, zlib is built in): 512-byte
 * headers, ustar prefix, GNU longname (`L`) for >100-char names — skills trees
 * produce those. Every entry passes `isSafeConfigRel` AND must live under one
 * of the requested roots: the peer builds the archive from our args, but the
 * archive is still remote input, so extraction is defended on this side.
 * Header checksums are verified — a truncated or corrupted stream must fail,
 * not half-apply.
 */
export function extractConfigTar(buf: Buffer, allowedRoots: readonly string[]): TarExtractResult {
  const files: ExtractedFile[] = []
  const dirs: string[] = []
  const skipped: Array<{ name: string; type: string }> = []
  const underRoots = (rel: string) =>
    allowedRoots.length === 0 || allowedRoots.some((r) => rel === r || rel.startsWith(r.endsWith('/') ? r : `${r}/`))
  let off = 0
  let longName: string | null = null
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512)
    if (isZeroBlock(header)) break
    if (!tarChecksumOk(header)) throw new Error(`tar 头校验失败（偏移 ${off}）：流被截断或损坏`)
    const rawName = fieldString(header, 0, 100)
    const size = fieldOctal(header, 124, 12)
    if (size < 0) throw new Error('tar 尺寸字段非法：流被截断或损坏')
    const type = String.fromCharCode(header[156] ?? 0)
    const prefix = fieldString(header, 345, 155)
    const magic = fieldString(header, 257, 6)
    let name = magic.startsWith('ustar') && prefix ? `${prefix}/${rawName}` : rawName
    const dataStart = off + 512
    const dataEnd = dataStart + size
    if (dataEnd > buf.length) throw new Error('tar 数据段截断：流不完整')
    const data = buf.subarray(dataStart, dataEnd)
    off = dataStart + Math.ceil(size / 512) * 512
    if (type === 'L') { longName = data.toString('utf-8').replace(/\0+$/, ''); continue }
    if (type === 'K' || type === 'x' || type === 'g') continue
    if (longName !== null) { name = longName; longName = null }
    const rel = name.replace(/^\.\//, '').replace(/\/+$/, '')
    if (rel === '') continue
    if (type === '5') {
      if (isSafeConfigRel(rel) && underRoots(rel)) dirs.push(rel)
      else skipped.push({ name, type: 'dir-out-of-scope' })
      continue
    }
    if (type === '0' || type === '\0') {
      if (!isSafeConfigRel(rel)) { skipped.push({ name, type: 'unsafe-name' }); continue }
      if (!underRoots(rel)) { skipped.push({ name, type: 'out-of-scope' }); continue }
      files.push({ rel, content: Buffer.from(data) })
      continue
    }
    skipped.push({ name, type })
  }
  return { files, dirs, skipped }
}

/** Gunzip with the pull cap applied inside zlib (bomb guard, zero deps). */
export function gunzipCapped(gzip: Buffer): Buffer {
  return gunzipSync(gzip, { maxOutputLength: MAX_PULL_BYTES })
}

function isZeroBlock(b: Buffer): boolean {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false
  return true
}

function tarChecksumOk(h: Buffer): boolean {
  const stored = fieldOctal(h, 148, 8)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!
  return sum === stored
}

function fieldString(b: Buffer, start: number, len: number): string {
  const slice = b.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf-8')
}

function fieldOctal(b: Buffer, start: number, len: number): number {
  const s = fieldString(b, start, len).trim()
  if (!s) return 0
  const v = parseInt(s, 8)
  return Number.isNaN(v) ? -1 : v
}

/**
 * The peer side of one sync, fed a gzipped tar on stdin: untar into a staging
 * dir, move each file into place (`.ocrc-bak` on collision), then apply the
 * explicit deletions — also with a `.ocrc-bak`, because "delete" on someone
 * else's machine should still be reversible.
 */
export function buildConfigApplyScript(deletes: readonly string[] = []): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  const lines = [
    'set -e',
    `D="${PEER_CONFIG_DIR}"`,
    'S="$D/.ocrc-sync.$$"',
    'mkdir -p "$S"',
    'tar -xzf - -C "$S"',
    'cd "$S"',
    'find . -type f | sed \'s#^\\./##\' | while IFS= read -r rel; do',
    '  tgt="$D/$rel"',
    '  mkdir -p "$(dirname "$tgt")"',
    '  if [ -f "$tgt" ]; then',
    '    cp -p "$tgt" "$tgt.ocrc-bak"',
    '    echo "backup: $rel"',
    '  else',
    '    echo "new: $rel"',
    '  fi',
    '  mv "$S/$rel" "$tgt"',
    'done',
    'rm -rf "$S"',
  ]
  if (deletes.length > 0) {
    // Names come from the peer's own listing, so they are quoted as shell words
    // (a space or a quote in a filename must not turn into a command).
    lines.push(
      `for rel in ${deletes.map(q).join(' ')}; do`,
      '  tgt="$D/$rel"',
      '  if [ -f "$tgt" ]; then cp -p "$tgt" "$tgt.ocrc-bak"; rm -f "$tgt"; echo "deleted: $rel"; fi',
      'done',
    )
  }
  lines.push('echo "sync-config: applied"')
  return lines.join('\n')
}

/** Credentials travel over ssh stdin and land 0600 — never in a config file,
 *  never echoed back. 2026-12-25 契约起不再是整份替换：对端既有条目保留、仅
 *  本次授权的 api 条目同名覆盖（见 authMergeProgram / buildAuthPushScript）。 */
/** 对端 auth.json 白名单合并程序（2026-12-25 契约 §4.2）：stdin 吃
 *  `{entries:{id:key}}`——**仅本次授权的 api 条目**（oauth/不受支持条目不进任何
 *  下行载荷）。读对端既有 auth.json，**保留远端独有条目**、同名授权 id 覆盖
 *  （原对象上的未知字段随条目保留）。CAS：mv 前对指纹（AUTH_PATH 当前 sha256
 *  vs CAS_EXPECT，'missing'=应不存在），不符 → `CONFLICT` 零写入退出；不做
 *  进程级互斥。0600 + `.ocrc-bak` 备份保留。源码经本函数导出——真机跑在
 *  EL7 的 node 上，单测在宿主 node 上**原样执行**（auth-merge-script.test.ts）。 */
export function authMergeProgram(): string {
  return [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const crypto = require('node:crypto');",
    "let raw = '';",
    'process.stdin.on("data", (d) => { raw += d });',
    'process.stdin.on("end", () => {',
    '  const out = (s) => process.stdout.write(s + "\\n");',
    '  const A = process.env.AUTH_PATH;',
    '  const expect = process.env.CAS_EXPECT || "missing";',
    '  const shaOf = () => { try { return crypto.createHash("sha256").update(fs.readFileSync(A)).digest("hex"); } catch { return "missing"; } };',
    '  let doc;',
    '  try { doc = JSON.parse(raw); } catch { out("PAYLOAD-PARSE-FAIL"); return; }',
    '  const entries = doc && typeof doc.entries === "object" && doc.entries ? doc.entries : null;',
    '  if (!entries || Object.keys(entries).length === 0) { out("EMPTY-PAYLOAD"); return; }',
    '  const current = shaOf();',
    '  if (current !== expect) { out("CONFLICT " + current.slice(0, 12)); return; }',
    '  let peer = {};',
    '  if (current !== "missing") {',
    '    try {',
    '      const parsed = JSON.parse(fs.readFileSync(A, "utf8"));',
    '      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) peer = parsed;',
    '    } catch { peer = {}; }',
    '  }',
    '  let updated = 0;',
    '  for (const [id, key] of Object.entries(entries)) {',
    '    if (typeof key !== "string" || !key) continue;',
    '    const prev = peer[id];',
    '    peer[id] = { ...(prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {}), type: "api", key };',
    '    updated += 1;',
    '  }',
    '  const recheck = shaOf();',
    '  if (recheck !== expect) { out("CONFLICT " + recheck.slice(0, 12)); return; }',
    '  fs.mkdirSync(path.dirname(A), { recursive: true });',
    '  if (current !== "missing") { try { fs.copyFileSync(A, A + ".ocrc-bak"); } catch {} }',
    '  const T = A + ".ocrc-tmp." + process.pid;',
    '  fs.writeFileSync(T, JSON.stringify(peer, null, 2));',
    '  fs.chmodSync(T, 0o600);',
    '  fs.renameSync(T, A);',
    '  const kept = Object.keys(peer).length - updated;',
    '  out("MERGED updated=" + updated + " kept=" + kept);',
    '});',
  ].join('\n')
}

export type AuthMergeResult =
  | { kind: 'merged'; updated: number; kept: number }
  | { kind: 'conflict' }
  | { kind: 'node-missing' }
  | { kind: 'bad-payload' }
  | { kind: 'unknown' }

/** 解析合并脚本的**状态行**（只有这些行是契约；其余是噪音）。 */
export function parseAuthMergeResult(out: string): AuthMergeResult {
  for (const lineRaw of out.split('\n')) {
    const t = lineRaw.trim()
    const m = /^MERGED updated=(\d+) kept=(\d+)$/.exec(t)
    if (m) return { kind: 'merged', updated: Number(m[1]), kept: Number(m[2]) }
    if (t === 'CONFLICT' || t.startsWith('CONFLICT ')) return { kind: 'conflict' }
    if (t === 'NODE-MISSING') return { kind: 'node-missing' }
    if (t === 'PAYLOAD-PARSE-FAIL' || t === 'EMPTY-PAYLOAD') return { kind: 'bad-payload' }
  }
  return { kind: 'unknown' }
}

/** auth.json 下行：白名单合并写 + 对端脚本内 sha256 CAS。stdin 只承载授权
 *  条目（`{entries:{id:key}}`）——坏 JSON/纯 OAuth 在控制端**写入前**就早拒绝
 *  （零写入），对端程序见 §authMergeProgram。`casExpect` 来自写入前的探测
 *  （AUTHFILE 全 sha256，或 'missing'=对端应无文件）。 */
export function buildAuthPushScript(nodeVersion: string, casExpect: string): string {
  const b64 = Buffer.from(authMergeProgram(), 'utf8').toString('base64')
  const expect = /^[0-9a-f]{64}$/.test(casExpect) || casExpect === 'missing' ? casExpect : 'missing'
  return [
    'set -e',
    `A="${PEER_AUTH_PATH}"`,
    `N="$HOME/.ocrc/remote/runtime/node-v${nodeVersion}/bin/node"`,
    // 没有运行时 node 就无法安全合并 JSON——零写入回报；绝不退回整份覆盖。
    'if [ ! -x "$N" ]; then echo NODE-MISSING; exit 0; fi',
    `AUTH_PATH="$A" CAS_EXPECT='${expect}' "$N" -e "$(echo '${b64}' | base64 -d)"`,
  ].join('\n')
}

// ── auth 漂移探测（2026-10-24：DS key 轮换后对端还在用旧 key，问题不可见）──
// 设计与 egress 探测同款：**只比哈希，凭据内容永不回传/进面板**；探测是显式
// 动作（plan / sync-auth 自证 / CLI status），status 读只看缓存。

export type AuthSyncState = 'match' | 'drift' | 'unknown'

export interface AuthFingerprint { sha?: string; mtime?: number }

// ── 引擎凭据（opencode v2 的真实存储；2026-10-24 深夜取证后的 v2 同步）──
// v2 把 provider key 存在 `~/.local/share/opencode/opencode.db` 的 credential 表
// （value={type:"key",key}），auth.json 只在 DB 首次初始化时被一次性迁移导入、
// 之后引擎不再读——所以只写 auth.json 对已迁移的库是死信（EL7 实证：DB 里
// deepseek=旧key(尾5499)，auth.json=新key，引擎用 DB 的旧 key 被 DS 拒）。
// 官方写入面 = 引擎 `POST /api/credential`（openchamber renewStoredLogin 同款：
// 先建新行 activate，再删同 integration 旧行）。读走 GET /api/credential，
// **明文不出对端**：在对端 node 里就地指纹化，只回传 fp/len/尾4。

export interface EngineCredView {
  id: string
  /** 引擎行的活动位：'1' 活动 / '0' 非活动 / '?' 不可读。唯一性只数 '1'。 */
  active?: '0' | '1' | '?'
  fp?: string
  len?: number
  tail4?: string
}

export type EnginePresence = 'running' | 'not-running' | 'no-password' | 'runtime-missing' | 'probe-fail'

export interface AuthSyncProbeView {
  authFile: AuthFingerprint | 'missing' | undefined
  /** 引擎 DB（v2 的真实凭据存储）在不在。undefined = 探测没到这一步（ssh 失败）。 */
  db?: 'present' | 'missing'
  engine: EnginePresence
  creds: EngineCredView[]
  credsParseFail?: boolean
}

// ── 目标绑定定位器（2026-12-25 运行时核验修正规格 §1）────────────────────────
// 只读核验与显式同步必须用**同一个远端程序**确认目标实例：依据 store 的
// appVersion/instancePort、instancePaths(appVersion) 导出的受管路径与启动合同，
// 核对 /proc 中应用端口的真实监听者（TCP LISTEN inode ↔ /proc/<pid>/fd）、
// PID + stat 第 22 域启动时刻、规范化绝对路径、分列启动参数和属主。
// 拆分（定位器与测试拆分条款）：
//   · shell 发射器（locatorScriptBody）吐候选行（纯证据，零判定）；
//   · 纯 TS 判定器 judgeInstanceBinding 在合成 /proc 转录上跨平台测试
//     （win32 可跑），并以**函数源内嵌**进远端 node 程序——两端同一份判定；
//   · node 探测/推杆程序对进程级假引擎全平台实跑；
//   · 完整 shell 定位器在 POSIX 环境标注执行。

/** 受管布局（判定器的期望面）：全部是远端**真实**绝对路径（$HOME 已展开）。 */
export interface ManagedLayout {
  runtimeNode: string
  cliJs: string
  appPrefix: string
  /** 启动合同里 OPENCODE_BINARY 应等于的引擎 pin（绝对路径）。 */
  enginePath: string
}

/** instancePaths 的 `$HOME/...` 形状 → 远端真实绝对路径（判定器输入面）。
 *  `home='$HOME'` 允许（脚本内嵌形状：远端程序用转录 HOME 二次展开）。 */
export function resolveManagedPaths(o: { appVersion: string; home: string; enginePath?: string }): ManagedLayout | undefined {
  if (!o.home || !(o.home.startsWith('/') || o.home === '$HOME')) return undefined
  const p = instancePaths(o.appVersion)
  const expand = (s: string): string => (s.startsWith('$HOME') ? o.home + s.slice('$HOME'.length) : s)
  const enginePath = o.enginePath?.trim()
  if (!enginePath || !(enginePath.startsWith('/') || enginePath.startsWith('$HOME'))) return undefined
  return {
    runtimeNode: expand(p.node),
    cliJs: expand(p.cli),
    appPrefix: expand(p.appPrefix),
    enginePath: expand(enginePath),
  }
}

export interface LocatorSock { inode: string; port: number; addr: string }
export interface LocatorCandidate {
  kind: 'app' | 'serve' | 'engine'
  pid: number
  /** /proc/<pid>/stat 第 22 域启动时刻。 */
  start: number
  uid: number
  ppid: number
  /** 该进程持有的 socket:[inode] 列表。 */
  listen: string[]
  /** 分列启动参数（cmdline 按 \0 分列）。 */
  args: string[]
  exe?: string
  /** 进程环境里的 OPENCODE_BINARY。 */
  bin?: string
}
export interface LocatorChainRow { of: number; pid: number; ppid: number; start: number }
export interface LocatorTranscript {
  home: string
  selfUid: number
  appPort: number
  socks: LocatorSock[]
  candidates: LocatorCandidate[]
  chains: LocatorChainRow[]
}

/** 转录解析（发射器输出 → 结构化转录）。自包含函数——同时被控制端与远端
 *  node 程序以函数源内嵌使用，两端同语义。转录超界/畸形一律 undefined
 *  （不可用），绝不宽松回退。 */
export function parseLocatorTranscript(text: string): LocatorTranscript | undefined {
  const lines = String(text ?? '').split('\n')
  if (lines.length > 4096) return undefined
  const begin = lines.indexOf('LOCBEGIN')
  const end = lines.indexOf('LOCEND')
  if (begin === -1 || end === -1 || end < begin) return undefined
  const t: LocatorTranscript = { home: '', selfUid: -1, appPort: -1, socks: [], candidates: [], chains: [] }
  for (const raw of lines.slice(begin + 1, end)) {
    const line = raw.replace(/\r$/, '')
    if (!line) continue
    const sp = line.indexOf(' ')
    const head = sp === -1 ? line : line.slice(0, sp)
    const rest = sp === -1 ? '' : line.slice(sp + 1)
    if (head === 'HOME') { if (!rest || t.home) return undefined; t.home = rest; continue }
    if (head === 'SELFUID') { if (!/^\d+$/.test(rest)) return undefined; t.selfUid = Number(rest); continue }
    if (head === 'APPPORT') {
      const m = /^(\d+) ([0-9A-F]+)$/.exec(rest)
      if (!m) return undefined
      t.appPort = Number(m[1])
      continue
    }
    if (head === 'SOCK') {
      if (t.socks.length > 256) return undefined
      const m = /^(\d+) ([0-9A-F]+):([0-9A-F]+)$/.exec(rest)
      if (!m) return undefined
      t.socks.push({ inode: m[1]!, addr: m[2]!, port: parseInt(m[3]!, 16) })
      continue
    }
    if (head === 'CAND') {
      if (t.candidates.length > 32) return undefined
      const m = /^(app|serve|engine) pid=(\d+) start=(\d+) uid=(\d+) ppid=(\d+) listen=(\S+) args=(\S+) exe=(\S+) bin=(\S+)$/.exec(rest)
      if (!m) return undefined
      let args: string[]
      try { args = Buffer.from(m[7]!, 'base64').toString('utf8').split('\n') } catch { return undefined }
      if (args.length === 0 || args.length > 256) return undefined
      const cand: LocatorCandidate = {
        kind: m[1] as LocatorCandidate['kind'],
        pid: Number(m[2]), start: Number(m[3]), uid: Number(m[4]), ppid: Number(m[5]),
        listen: m[6] === '-' ? [] : m[6]!.split(',').filter(Boolean),
        args,
        // exe/bin 是标量：剥一个尾 \n，兼容旧行式发射（readlink/sed 输出的尾
        // 换行被 base64 进载荷）——新发射端已在源头规整，此处是双端收口的容错。
        // args 是 \n 分隔列表，尾 \n 属列表语义，不剥离。
        exe: m[8] === '-' ? undefined : Buffer.from(m[8]!, 'base64').toString('utf8').replace(/\n$/, ''),
        bin: m[9] === '-' ? undefined : Buffer.from(m[9]!, 'base64').toString('utf8').replace(/\n$/, ''),
      }
      if (args.some((a) => a === undefined)) return undefined
      t.candidates.push(cand)
      continue
    }
    if (head === 'CHAIN') {
      if (t.chains.length > 1024) return undefined
      const m = /^of=(\d+) pid=(\d+) ppid=(\d+) start=(\d+)$/.exec(rest)
      if (!m) return undefined
      t.chains.push({ of: Number(m[1]), pid: Number(m[2]), ppid: Number(m[3]), start: Number(m[4]) })
      continue
    }
    return undefined
  }
  if (!t.home || t.selfUid < 0 || t.appPort <= 0) return undefined
  return t
}

/**
 * 目标绑定判定器（纯函数，规格 §1）。自包含——控制端直用，远端 node 程序以
 * `judgeInstanceBinding.toString()` 内嵌同一份源（不许出现第二份判定逻辑）。
 *
 * 只接受：应用端口监听者唯一且在受管路径、serve 启动进程唯一且
 * OPENCODE_BINARY 与 pin 一致、引擎是应用进程的可证实后代或与该 serve 共享
 * 启动进程且归属唯一、实际持有目标环回监听、属主与 SSH 会话一致。
 * 候选为零/多个、链路或权限查不到一律 `ok:false`（带原因码），不做首进程
 * 回退、不选别的进程。
 */
export function judgeInstanceBinding(t: LocatorTranscript, managed: ManagedLayout): { ok: true; app: { pid: number; start: number }; serve: { pid: number; start: number }; engine: { pid: number; start: number; port: number }; uid: number } | { ok: false; reason: string } {
  const normPosix = (p: string): string => {
    if (typeof p !== 'string' || !p.startsWith('/')) return ''
    const o: string[] = []
    for (const seg of p.split('/')) {
      if (seg === '' || seg === '.') continue
      if (seg === '..') { if (o.length > 0) o.pop(); continue }
      o.push(seg)
    }
    return '/' + o.join('/')
  }
  const loopbackOk = (addrHex: string): boolean => {
    const a = String(addrHex || '').toUpperCase()
    if (a === '0100007F' || a === '00000000') return true
    if (a.length === 32) return /^0{28}0001$/.test(a) || /^0+$/.test(a)
    return false
  }
  const socksOf = (inodes: string[]): LocatorSock[] => t.socks.filter((s) => inodes.indexOf(s.inode) !== -1)
  const portArg = (args: string[]): number | undefined => {
    const i = args.indexOf('--port')
    if (i === -1 || i + 1 >= args.length) return undefined
    const v = Number(args[i + 1])
    return Number.isInteger(v) && v > 0 ? v : undefined
  }
  const ancestorsOf = (pid: number): LocatorChainRow[] => t.chains.filter((r) => r.of === pid)
  // 0. 受管布局齐备（缺引擎 pin / 路径未知 = 无法证实归属）
  for (const v of [managed.runtimeNode, managed.cliJs, managed.appPrefix, managed.enginePath]) {
    if (!v || !v.startsWith('/')) return { ok: false, reason: 'no-managed-paths' }
  }
  // 1. 应用端口真实监听者：必须唯一
  const appListenerCands = t.candidates.filter((c) => socksOf(c.listen).some((s) => s.port === t.appPort))
  const appPids = [...new Set(appListenerCands.map((c) => c.pid))]
  if (appPids.length === 0) return { ok: false, reason: 'no-app-listener' }
  if (appPids.length > 1) return { ok: false, reason: 'multi-app-listener' }
  const app = t.candidates.find((c) => c.pid === appPids[0])!
  if (app.uid !== t.selfUid) return { ok: false, reason: 'uid-mismatch' }
  // 2. 监听者必须在受管路径（exe 可读时以 exe 为准；exe 不可读才退 argv0）
  const exeOk = app.exe !== undefined
    ? normPosix(app.exe) === normPosix(managed.runtimeNode)
    : normPosix(app.args[0] || '') === normPosix(managed.runtimeNode)
  const appPathOk = app.args.some((a) => {
    const n = normPosix(a)
    return n === normPosix(managed.cliJs) || n === normPosix(managed.appPrefix) || n.startsWith(normPosix(managed.appPrefix) + '/')
  })
  if (!exeOk || !appPathOk) return { ok: false, reason: 'app-not-managed' }
  // 3. serve 启动进程：结构形状（受管 serve 命令行）唯一；其 OPENCODE_BINARY
  //    必须与 pin 一致（不一致 = 启动器已换引擎 → bin-mismatch）。serve 行完全
  //    缺席（nohup 壳退出后的采样窗口）才退回应用进程自带的 OPENCODE_BINARY。
  const structuralServe = t.candidates.filter((c) =>
    c.kind === 'serve'
    && normPosix(c.args[0] || '') === normPosix(managed.runtimeNode)
    && normPosix(c.args[1] || '') === normPosix(managed.cliJs)
    && c.args.indexOf('serve') !== -1
    && portArg(c.args) === t.appPort
    && c.uid === t.selfUid)
  let serve: LocatorCandidate | undefined
  if (structuralServe.length > 1) return { ok: false, reason: 'multi-serve' }
  if (structuralServe.length === 1) {
    serve = structuralServe[0]
    if (normPosix(serve.bin || '') !== normPosix(managed.enginePath)) {
      return { ok: false, reason: serve.bin ? 'bin-mismatch' : 'no-opencode-binary' }
    }
  } else {
    const binNorm = normPosix(app.bin || '')
    if (binNorm !== normPosix(managed.enginePath)) return { ok: false, reason: binNorm ? 'bin-mismatch' : 'no-opencode-binary' }
  }
  // 4. 链路：serve（或无 serve 时的应用自身）必须是应用进程的可证实祖先
  const appChains = ancestorsOf(app.pid)
  let chainAnchorOk = false
  if (serve) {
    const row = appChains.find((r) => r.pid === serve!.pid && r.start === serve!.start)
    if (!row) return { ok: false, reason: 'chain-broken' }
    // 链内部连续性：逐行 ppid === 下一行 pid
    for (let i = 0; i + 1 < appChains.length; i++) {
      if (appChains[i]!.ppid !== appChains[i + 1]!.pid) return { ok: false, reason: 'chain-broken' }
    }
    chainAnchorOk = true
  } else if (appChains.length > 0) {
    chainAnchorOk = true
  } else {
    return { ok: false, reason: 'chain-broken' }
  }
  void chainAnchorOk
  // 5. 引擎候选：argv0 = pin、含 serve、属主一致；接受 = 应用进程的可证实后代，
  //    或与已核实的 serve 共享启动进程；归属必须唯一。
  const engineCands = t.candidates.filter((c) =>
    c.kind === 'engine'
    && normPosix(c.args[0] || '') === normPosix(managed.enginePath)
    && c.args.indexOf('serve') !== -1
    && c.uid === t.selfUid)
  const engineChainsList = engineCands.map((c) => ({ c, rows: ancestorsOf(c.pid) }))
  // 引擎链自身必须连续（祖先链被篡改/缺失 → 证据不可用）——先于归属判定。
  for (const { rows } of engineChainsList) {
    for (let i = 0; i + 1 < rows.length; i++) {
      if (rows[i]!.ppid !== rows[i + 1]!.pid) return { ok: false, reason: 'chain-broken' }
    }
  }
  const accepted = engineChainsList.filter(({ rows }) => {
    const anchored = serve
      ? rows.some((r) => r.pid === serve!.pid && r.start === serve!.start)
      : rows.some((r) => r.pid === app.pid && r.start === app.start)
    if (anchored) return true
    // 应用进程本体出现在引擎祖先链上（应用是 serve 的子进程时，链锚点= serve，
    // 应用后代证据等价于 serve 锚点；两者都要求链可证实）。
    return rows.some((r) => r.pid === app.pid && r.start === app.start)
  })
  if (engineCands.length === 0) return { ok: false, reason: 'no-engine' }
  if (accepted.length !== 1) return { ok: false, reason: accepted.length === 0 ? 'no-engine' : 'multi-engine' }
  const engine = accepted[0]!.c
  // 6. 引擎实际持有目标环回监听 + 端口定位
  const engineSocks = socksOf(engine.listen).filter((s) => loopbackOk(s.addr))
  if (engineSocks.length === 0) return { ok: false, reason: 'engine-no-listen' }
  let enginePort = portArg(engine.args)
  if (enginePort === undefined) {
    const ports = [...new Set(engineSocks.map((s) => s.port))]
    if (ports.length !== 1) return { ok: false, reason: 'engine-port-unknown' }
    enginePort = ports[0]!
  } else if (!engineSocks.some((s) => s.port === enginePort)) {
    return { ok: false, reason: 'engine-no-listen' }
  }
  if (serve && serve.uid !== t.selfUid) return { ok: false, reason: 'uid-mismatch' }
  return {
    ok: true,
    app: { pid: app.pid, start: app.start },
    serve: serve ? { pid: serve.pid, start: serve.start } : { pid: app.pid, start: app.start },
    engine: { pid: engine.pid, start: engine.start, port: enginePort },
    uid: t.selfUid,
  }
}

/** 绑定失败原因码 → 人读文案（控制端映射；远端只回白名单码）。 */
export const BINDING_REASON_TEXT: Record<string, string> = {
  'no-managed-paths': '受管路径或引擎 pin 缺失——无法证实归属（先 apply/plan 固定引擎）',
  'no-app-listener': '应用端口无监听者——目标实例未运行（启动后再试）',
  'multi-app-listener': '应用端口监听者不唯一——不能确认目标实例',
  'app-not-managed': '端口监听者不在受管路径——不是本工具管理的实例',
  'uid-mismatch': '进程属主与 SSH 会话不一致——不做归属猜测',
  'no-opencode-binary': 'serve 启动进程没有 OPENCODE_BINARY 证据——归属不可证实',
  'bin-mismatch': 'OPENCODE_BINARY 与档案 pin 不一致——引擎已被换出',
  'no-serve': '没有找到受管 serve 启动进程',
  'multi-serve': '受管 serve 启动进程不唯一——不能确认目标',
  'chain-broken': '进程链路无法证实（祖先链缺失或不连续）',
  'no-engine': '受管链上没有引擎进程——引擎未运行或已换出',
  'multi-engine': '引擎候选不唯一——不做首进程回退',
  'engine-no-listen': '引擎未持有目标环回监听套接字',
  'engine-port-unknown': '引擎端口无法定位',
}

/** 对端 POSIX sh 发射器：吐候选行（LOC 协议）。零判定——判定只发生在
 *  judgeInstanceBinding（控制端直跑 + 远端内嵌同源）。写进临时文件由同一
 *  ssh 程序里的 node 门消费；独立运行（buildInstanceLocatorScript）直接吐
 *  stdout。 */
export function locatorScriptBody(o: { appVersion: string; instancePort: number; enginePath?: string }): string {
  const p = instancePaths(o.appVersion)
  // 受管路径进 shell：`$HOME` 前缀要在赋值时展开成真实路径再与 /proc 对比。
  const afterHome = (s: string): string => s.startsWith('$HOME') ? s.slice('$HOME'.length) : s
  const qm = (s: string): string => {
    // `$HOME` 前缀保持可展开（与 quoteRemotePath 同法）：`"$HOME"'/rest'`。
    if (s.startsWith('$HOME')) return `"$HOME"'${s.slice('$HOME'.length).replaceAll("'", `'\\''`)}'`
    return `'${s.replaceAll("'", `'\\''`)}'`
  }
  const engineRaw = o.enginePath?.trim() ?? ''
  // 端口 hex 必须 4 位补零：/proc/net/tcp 地址列恒 %04X（2610 → 0A32，不是
  // A32）——APPINODES 门拿 PHEX 与 `${2#*:}` 逐字比对，短一位恒失配 → CAND
  // app 永缺 → 绑定恒 no-app-listener（26.101 沙箱即 2610 端口部署，实证）。
  const hex = o.instancePort.toString(16).toUpperCase().padStart(4, '0')
  return [
    `PORT=${o.instancePort}`,
    `PHEX='${hex}'`,
    `NODE_BIN="$HOME${afterHome(p.node).replaceAll("'", `'\\''`)}"`,
    `CLI_JS="$HOME${afterHome(p.cli).replaceAll("'", `'\\''`)}"`,
    engineRaw ? `ENGINE_BIN=${qm(engineRaw)}` : 'ENGINE_BIN=""',
    'echo LOCBEGIN',
    'echo "HOME $HOME"',
    'echo "SELFUID $(id -u 2>/dev/null || echo ?)"',
    'echo "APPPORT $PORT $PHEX"',
    // 监听套接字（仅 LISTEN）：先全量吐（封顶 200），应用端口 inode 另集。
    // ⚠️ 第 10 字段必须写 ${10}：POSIX sh 里 $10 解析成 ${1}0（26.101 实证
    // "SOCK 0:0" → 转录解析失败 → 一切核验恒 probe-fail）。同理 /proc stat
    // 的 starttime 是第 20 字段，必须 ${20}。
    'APPINODES=" "',
    'SOCKN=0',
    'for _f in /proc/net/tcp /proc/net/tcp6; do',
    '  [ -r "$_f" ] || continue',
    '  while IFS= read -r _l; do',
    '    set -- $_l',
    '    [ "$#" -ge 10 ] || continue',
    '    [ "$4" = "0A" ] || continue',
    '    SOCKN=$((SOCKN + 1))',
    '    [ "$SOCKN" -le 200 ] && echo "SOCK ${10} $2"',
    '    [ "${2#*:}" = "$PHEX" ] && APPINODES="$APPINODES${10} "',
    '  done < "$_f"',
    'done',
    // 应用端口监听者：inode ↔ /proc/<pid>/fd
    'APPPIDS=" "',
    'for _d in /proc/[0-9]*; do',
    '  [ -d "$_d/fd" ] || continue',
    '  _ls=$(ls -l "$_d/fd" 2>/dev/null) || continue',
    '  for _i in $APPINODES; do',
    '    [ -n "$_i" ] || continue',
    '    case "$_ls" in *"socket:[$_i]"*)',
    '      _p=${_d#/proc/}',
    '      case "$APPPIDS" in *" $_p "*) ;; *) APPPIDS="$APPPIDS$_p " ;; esac',
    '      break',
    '    ;; esac',
    '  done',
    'done',
    // 候选行发射器（app/serve/engine 三类共用）：分列 cmdline、启动时刻、uid、
    // 监听 inode、OPENCODE_BINARY、祖先链标记。
    'emit_cand() {',
    '  _kind=$1; _pid=$2',
    '  _args=$(tr \'\\0\' \'\\n\' < "/proc/$_pid/cmdline" 2>/dev/null | base64 2>/dev/null | tr -d \'\\n\')',
    '  [ -n "$_args" ] || return 0',
    '  # exe/bin 是单值标量：readlink/sed 输出的尾 \\n 会被 base64 进载荷（解码端',
    '  # 逐字比对即 bin-mismatch/app-not-managed）——先经命令替换捕获（天然剥尾',
    '  # 换行）再编码。args 是 \\n 分隔列表，尾 \\n 属列表语义，不在此规整。',
    '  _exe_raw=$(readlink "/proc/$_pid/exe" 2>/dev/null); [ -n "$_exe_raw" ] || _exe_raw=\'\'',
    '  _exe=$(printf \'%s\' "$_exe_raw" | base64 2>/dev/null | tr -d \'\\n\'); [ -n "$_exe" ] || _exe=-',
    '  _bin_raw=$(tr \'\\0\' \'\\n\' < "/proc/$_pid/environ" 2>/dev/null | sed -n \'s/^OPENCODE_BINARY=//p\' | sed -n 1p)',
    '  _bin=$(printf \'%s\' "$_bin_raw" | base64 2>/dev/null | tr -d \'\\n\'); [ -n "$_bin" ] || _bin=-',
    '  _uid=$(stat -c %u "/proc/$_pid" 2>/dev/null); [ -n "$_uid" ] || _uid=?',
    '  _listen=$(ls -l "/proc/$_pid/fd" 2>/dev/null | sed -n \'s/.*socket:\\[\\([0-9]\\{1,\\}\\)\\].*/\\1/p\' | tr \'\\n\' \',\' | sed \'s/,$//\'); [ -n "$_listen" ] || _listen=-',
    '  _sline=$(sed \'s/.*) //\' "/proc/$_pid/stat" 2>/dev/null) || return 0',
    '  set -f; _OIFS=$IFS; IFS=\' \'; set -- $_sline; IFS=$_OIFS; set +f',
    '  [ "$#" -ge 20 ] || return 0',
    '  _ppid=$2; _start=${20}',
    '  echo "CAND $_kind pid=$_pid start=$_start uid=$_uid ppid=$_ppid listen=$_listen args=$_args exe=$_exe bin=$_bin"',
    '  _c=$_pid; _depth=0',
    '  while [ "$_depth" -lt 48 ]; do',
    '    echo "CHAIN of=$_pid pid=$_c ppid=$_ppid start=$_start"',
    '    [ "$_ppid" = "0" ] && break',
    '    _c=$_ppid',
    '    _sline=$(sed \'s/.*) //\' "/proc/$_c/stat" 2>/dev/null) || break',
    '    set -f; IFS=\' \'; set -- $_sline; IFS=$_OIFS; set +f',
    '    [ "$#" -ge 20 ] || break',
    '    _ppid=$2; _start=${20}',
    '    _depth=$((_depth + 1))',
    '  done',
    '}',
    '_n=0',
    'for _pid in $APPPIDS; do',
    '  [ -n "$_pid" ] || continue',
    '  _n=$((_n + 1)); [ "$_n" -gt 4 ] && break',
    '  emit_cand app "$_pid"',
    'done',
    'SERVEN=0; ENGINEN=0',
    'for _d in /proc/[0-9]*; do',
    '  _pid=${_d#/proc/}',
    '  [ -r "$_d/cmdline" ] || continue',
    '  _raw=$(tr \'\\0\' \'\\n\' < "$_d/cmdline" 2>/dev/null) || continue',
    '  [ -n "$_raw" ] || continue',
    '  set -f; _OIFS=$IFS; IFS=\'',
    '\'',
    '  set -- $_raw; IFS=$_OIFS; set +f',
    '  [ "$#" -ge 2 ] || continue',
    '  _isserve=0; _isengine=0',
    '  if [ "$1" = "$NODE_BIN" ] && [ "$2" = "$CLI_JS" ]; then',
    '    for _a in "$@"; do [ "$_a" = "serve" ] && _isserve=1; done',
    '  fi',
    '  if [ -n "$ENGINE_BIN" ] && [ "$1" = "$ENGINE_BIN" ]; then',
    '    for _a in "$@"; do [ "$_a" = "serve" ] && _isengine=1; done',
    '  fi',
    '  if [ "$_isserve" = 1 ]; then SERVEN=$((SERVEN + 1)); [ "$SERVEN" -le 8 ] && emit_cand serve "$_pid"; fi',
    '  if [ "$_isengine" = 1 ]; then ENGINEN=$((ENGINEN + 1)); [ "$ENGINEN" -le 8 ] && emit_cand engine "$_pid"; fi',
    'done',
    'echo LOCEND',
  ].join('\n')
}

/** 独立完整 shell 定位器（POSIX 环境标注执行；win32 不可跑）。 */
export function buildInstanceLocatorScript(o: { appVersion: string; instancePort: number; enginePath?: string }): string {
  return ['#!/bin/sh', locatorScriptBody(o), ''].join('\n')
}

// ── Provider/默认模型定义核验（2026-12-25 核验修正规格 §3–§4）─────────────────
// 只读自省端点：/api/config、/api/provider、/api/model、/api/model/default，
// 与 /api/credential 同一 Basic 认证。四个端点都带明确的
// location[directory]=远端规范化 HOME；返回 {location,data} 信封的端点必须带
// 匹配的规范化 location.directory。白名单挑字段：settings/headers/body 绝不
// 回传；非 200 只回 ENDPROBE <端点> <状态码>，绝不回应答体。
// 预算：单请求 ≤5s、整个程序 ≤30s（OC_DEADLINE_MS，含身份检查与解析），
// 到期终止后续请求并标记未完成（DEADLINE 行）。CFGDOC 本地按规范化路径分类：
// TARGET_SYNC（仅两个同步文档）/ MANAGED_LAYER / OTHER_LOADED / ORIGIN_UNKNOWN。

export type ProviderDocClass = 'TARGET_SYNC' | 'MANAGED_LAYER' | 'OTHER_LOADED' | 'ORIGIN_UNKNOWN' | 'DIR'

export interface ProviderProbeDoc {
  /** 应答中的序号（1 起）——优先级证据（同键按最后文档裁决）。 */
  seq: number
  cls: ProviderDocClass
  sha8: string
  hasModel: boolean
  /** 声明不可解析（形状不符）：不等于「无声明」。 */
  modelUnusable?: boolean
  /** 投影 providerID/modelID（`pid/mid`）。 */
  model?: string
  variant?: string
  providerKeys: string[]
  /** 键投影超过 4096 字节。 */
  providerKeysUnusable?: boolean
}

export interface ProviderProbeRow {
  id: string
  /** 原样 token：'auto'|'enabled'|'disabled' 可判，'active' 等未知值与 '?' 不可用。 */
  activation?: string
  package?: string
  integrationID?: string
  /** 路由 available()：true/false/'?'（不可读）；undefined = 字段真缺失。 */
  available?: boolean | '?'
}

export interface ProviderProbeModel {
  providerID: string
  modelID: string
  /** true/false；undefined = 缺失；'?' = 不可读。 */
  enabled?: boolean | '?'
  status?: string
}

export interface ProviderProbeDef {
  providerID: string
  modelID: string
}

export interface ProviderProbeView {
  docs: ProviderProbeDoc[]
  /** CFGDOC_DONE n：/api/config 200 且解析为数组的 document 总数；缺失 = 段落不可用 */
  docsDone?: number
  docsBad?: boolean
  /** CFGDOC_TRUNC n：document 超过 16 条的截断标记 */
  truncated?: number
  providers: ProviderProbeRow[]
  provDone?: number
  provBad?: boolean
  models: ProviderProbeModel[]
  modelBad?: boolean
  /** DEF 行：- → {missing:true}；? ? → {unusable:true}；缺失（无 DEF 行）→ undefined */
  def?: ProviderProbeDef | { missing: true } | { unusable: true }
  endpoints: Array<{ endpoint: string; code: string }>
  /** location 信封缺失/不符（按端点）。 */
  envFail: string[]
  /** 预算到期（DEADLINE 行）：后续请求未发，证据未完成。 */
  deadline?: boolean
  /** 延迟只读重读已执行（模型快照竞态缝）。 */
  delayedReread?: boolean
  /** 延迟只读重读已执行（D-9 provider 预热缝：首查合法但期望行缺失）。 */
  provDelayedReread?: boolean
}

/** 探测核心（JS 源片段）：http 助手 + location 信封 + 四端点白名单投影。
 *  providerProbeProgram（独立进程级假引擎测试）与 authSyncRunProgram（绑定
 *  运行程序）共用同一份片段——单一来源，不许第二份探测逻辑。 */
function probeCoreJs(): string[] {
  return [
    "const http = require('node:http');",
    "const crypto = require('node:crypto');",
    'const OC_T0 = Date.now();',
    'const OC_DEADLINE = Math.max(1000, Number(process.env.OC_DEADLINE_MS || 30000));',
    'const OC_REQ_MS = Math.max(200, Number(process.env.OC_REQ_TIMEOUT_MS || 5000));',
    'const OC_DELAYRE_MS = Math.max(0, Number(process.env.OC_DELAYRE_MS || 2000));',
    'const OC_SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));',
    'const token = (v) => (typeof v === "string" && /^[\\x21-\\x7e]+$/.test(v) ? v : undefined);',
    'const field = (v) => (v === undefined || v === null ? "-" : (token(String(v)) ?? "?"));',
    'const sha8 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 8);',
    'const ocNorm = (p) => {',
    '  if (typeof p !== "string" || !p.startsWith("/")) return "";',
    '  const o = [];',
    '  for (const seg of p.split("/")) {',
    '    if (seg === "" || seg === ".") continue;',
    '    if (seg === "..") { if (o.length > 0) o.pop(); continue; }',
    '    o.push(seg);',
    '  }',
    '  return "/" + o.join("/");',
    '};',
    'const ocGet = (port, pw, path, locationDir) => new Promise((resolve) => {',
    '  if (Date.now() - OC_T0 > OC_DEADLINE) { resolve({ code: "DEADLINE", body: "" }); return; }',
    '  const p = path + "?location%5Bdirectory%5D=" + encodeURIComponent(locationDir);',
    '  const req = http.get({ host: "127.0.0.1", port: Number(port), path: p, headers: { authorization: "Basic " + Buffer.from("opencode:" + pw).toString("base64") } }, (res) => {',
    '    let body = "";',
    '    res.on("data", (d) => { body += d });',
    '    res.on("end", () => resolve({ code: res.statusCode, body }));',
    '  });',
    '  req.on("error", () => resolve({ code: 0, body: "" }));',
    '  req.setTimeout(OC_REQ_MS, () => { req.destroy(); resolve({ code: 0, body: "" }); });',
    '});',
    '// location 信封：返回 {location,data} 的端点必须带匹配的规范化 directory。',
    '// 基准 = 远端规范化 HOME；两侧同用 lexical posix 规则（引擎自报 directory',
    '// 经同一规范化后必须与 HOME 一致）；缺失或不符都 ENVFAIL。',
    'const ocEnvelope = (j, state) => {',
    '  if (!j || typeof j !== "object" || Array.isArray(j)) return { fail: "no-envelope" };',
    '  const dir = j.location && typeof j.location === "object" ? j.location.directory : undefined;',
    '  if (typeof dir !== "string" || !dir) return { fail: "no-envelope" };',
    '  const nd = ocNorm(dir);',
    '  if (!nd) return { fail: "bad-envelope" };',
    '  if (nd !== state.dir) return { fail: "env-mismatch" };',
    '  return { fail: null, data: j.data };',
    '};',
    '// 默认模型声明投影：`p/m[#v]`（首个 / 拆 Provider，模型 ID 其余 / 保留，',
    '// # 单独提取变体）或 {providerID, model, variant?}；形状不符 → null。',
    'const ocModelPair = (v) => {',
    '  if (typeof v === "string") {',
    '    let s = v;',
    '    let variant = "";',
    '    const hi = s.indexOf("#");',
    '    if (hi !== -1) { variant = s.slice(hi + 1); s = s.slice(0, hi); }',
    '    const si = s.indexOf("/");',
    '    if (si <= 0 || si === s.length - 1) return null;',
    '    const pid = s.slice(0, si);',
    '    const mid = s.slice(si + 1);',
    '    if (!pid || !mid || mid.indexOf("#") !== -1) return null;',
    '    return { pid, mid, variant };',
    '  }',
    '  if (v && typeof v === "object" && !Array.isArray(v)) {',
    '    const pid = v.providerID;',
    '    let mv = v.model;',
    '    let variant = typeof v.variant === "string" ? v.variant : "";',
    '    if (typeof pid !== "string" || !pid || typeof mv !== "string" || !mv) return null;',
    '    const hi = mv.indexOf("#");',
    '    if (hi !== -1) { if (!variant) variant = mv.slice(hi + 1); mv = mv.slice(0, hi); }',
    '    if (!mv) return null;',
    '    return { pid, mid: mv, variant };',
    '  }',
    '  return null;',
    '};',
    'async function ocProbeEndpoints(port, pw, expected, homeDir, out) {',
    '  const state = { dir: ocNorm(homeDir) };',
    '  const locDir = ocNorm(homeDir) || "/";',
    '  {',
    '    const r = await ocGet(port, pw, "/api/config", locDir);',
    '    if (r.code === "DEADLINE") { out("DEADLINE /api/config"); return; }',
    '    if (r.code !== 200) { out("ENDPROBE /api/config " + r.code); }',
    '    else {',
    '      let arr;',
    '      try { arr = JSON.parse(r.body); } catch { arr = undefined; }',
    '      if (arr === undefined || !Array.isArray(arr)) { out("CFGDOC_BAD"); }',
    '      else {',
    '        const targets = [',
    '          ocNorm(homeDir + "/.config/opencode/opencode.json"),',
    '          ocNorm(homeDir + "/.config/opencode/opencode.jsonc"),',
    '        ];',
    '        const managedDoc = ocNorm(homeDir + "/.config/openchamber/opencode.managed.json");',
    '        let docs = 0;',
    '        let lines = 0;',
    '        let seq = 0;',
    '        for (const e of arr) {',
    '          seq++;',
    '          const rawPath = e && typeof e === "object" && typeof e.path === "string" ? e.path : "";',
    '          const h = sha8(rawPath || "?");',
    '          let cls = "ORIGIN_UNKNOWN";',
    '          if (e && e.type === "directory") cls = "DIR";',
    '          else if (rawPath) {',
    '            const np = ocNorm(rawPath);',
    '            if (np && targets.indexOf(np) !== -1) cls = "TARGET_SYNC";',
    '            else if (np && np === managedDoc) cls = "MANAGED_LAYER";',
    '            else if (np) cls = "OTHER_LOADED";',
    '          }',
    '          if (cls === "DIR") { if (lines < 16) { out("CFGDOC " + seq + " DIR " + h + " - - - -"); lines++; } continue; }',
    '          docs++;',
    '          if (docs <= 16) {',
    '            const info = e && typeof e.info === "object" && e.info && !Array.isArray(e.info) ? e.info : {};',
    '            const declared = info.model !== undefined && info.model !== null;',
    '            let mv = "-";',
    '            let vv = "-";',
    '            let mflag = "0";',
    '            if (declared) {',
    '              mflag = "1";',
    '              const mp = ocModelPair(info.model);',
    '              if (!mp) { mv = "?"; vv = "?"; }',
    '              else {',
    '                mv = token(mp.pid) && token(mp.mid) ? mp.pid + "/" + mp.mid : "?";',
    '                vv = mp.variant ? (token(mp.variant) ?? "?") : "-";',
    '              }',
    '            }',
    '            const keys = info.providers && typeof info.providers === "object" && !Array.isArray(info.providers) ? Object.keys(info.providers) : [];',
    '            let pk = keys.length ? keys.map((k) => token(k) ?? "?").join(",") : "-";',
    '            if (pk.length > 4096) pk = "?";',
    '            out("CFGDOC " + seq + " " + cls + " " + h + " " + mflag + " " + mv + " " + vv + " " + pk);',
    '            lines++;',
    '          }',
    '        }',
    '        out("CFGDOC_DONE " + docs);',
    '        if (docs > 16) out("CFGDOC_TRUNC " + docs);',
    '      }',
    '    }',
    '  }',
    '  {',
    '    const wanted = new Set(expected.providerIds);',
    '    let rows = null;',
    '    let bad = false;',
    '    let n = 0;',
    '    // D-9 预热缝：引擎预热未完时首查偶发空列表（期望行缺失）→ 与 model 段',
    '    // 同款的一次 ≤2s 延迟只读重查（计入总预算）；错误路径（非 200/解析失败）',
    '    // 不重查，维持 unknown。重查行整段替换首查行（PROV_DELAYRE 标记）。',
    '    for (let pass = 0; pass < 2; pass++) {',
    '      const r = await ocGet(port, pw, "/api/provider", locDir);',
    '      if (r.code === "DEADLINE") { out("DEADLINE /api/provider"); return; }',
    '      if (r.code !== 200) { out("ENDPROBE /api/provider " + r.code); break; }',
    '      let j;',
    '      try { j = JSON.parse(r.body); } catch { j = undefined; }',
    '      if (j === undefined) { out("PROV_BAD"); break; }',
    '      const env = ocEnvelope(j, state);',
    '      if (env.fail) { out("ENVFAIL /api/provider " + env.fail); break; }',
    '      const rr = Array.isArray(env.data) ? env.data : null;',
    '      if (rr === null) { out("PROV_BAD"); break; }',
    '      if (pass === 1) out("PROV_DELAYRE 1");',
    '      rows = rr; bad = false; n = 0;',
    '      for (const row of rr) {',
    '        if (!row || typeof row.id !== "string" || !token(row.id)) { bad = true; continue; }',
    '        if (!wanted.has(row.id)) continue;',
    '        const act = row.activation === undefined || row.activation === null ? "-" : (token(String(row.activation)) ?? "?");',
    '        // av 投影列保留（协议行格式零变化）：钉版 2.6.6 契约里行对象无',
    '        // available 字段——本列对钉版引擎恒 "-"，仅诊断用；判定器不读它。',
    '        const av = row.available === true ? "1" : row.available === false ? "0" : row.available === undefined ? "-" : "?";',
    '        out("PROV " + row.id + " " + act + " " + field(row.package) + " " + field(row.integrationID) + " " + av);',
    '        n++;',
    '      }',
    '      // 期望 provider 首查缺失且预算允许 → 一次延迟重查（预算封顶同 model 段）。',
    '      const missing = expected.providerIds.length > 0 && expected.providerIds.some((id) => !rr.some((row) => row && row.id === id));',
    '      if (!(pass === 0 && missing)) break;',
    '      if (Date.now() - OC_T0 + OC_DELAYRE_MS + 1000 > OC_DEADLINE) break;',
    '      await OC_SLEEP(OC_DELAYRE_MS);',
    '    }',
    '    if (rows === null) out("PROV_BAD");',
    '    else if (bad) out("PROV_BAD");',
    '    else out("PROVDONE " + n);',
    '  }',
    '  {',
    '    const want = expected.pairs.map((p) => p[0] + "/" + p[1]);',
    '    const wantSet = new Set(want);',
    '    let matched = 0;',
    '    for (let pass = 0; pass < 2; pass++) {',
    '      const r = await ocGet(port, pw, "/api/model", locDir);',
    '      if (r.code === "DEADLINE") { out("DEADLINE /api/model"); return; }',
    '      if (r.code !== 200) { out("ENDPROBE /api/model " + r.code); break; }',
    '      let j;',
    '      try { j = JSON.parse(r.body); } catch { j = undefined; }',
    '      if (j === undefined) { out("MODEL_BAD"); break; }',
    '      const env = ocEnvelope(j, state);',
    '      if (env.fail) { out("ENVFAIL /api/model " + env.fail); break; }',
    '      const rows = Array.isArray(env.data) ? env.data : null;',
    '      if (rows === null) { out("MODEL_BAD"); break; }',
    '      if (pass === 1) out("DELAYRE 1");',
    '      for (const row of rows) {',
    '        const pid = row && typeof row.providerID === "string" ? row.providerID : undefined;',
    '        const mid = row && typeof row.modelID === "string" ? row.modelID : undefined;',
    '        if (!pid || !mid || !token(pid) || !token(mid)) continue;',
    '        if (!wantSet.has(pid + "/" + mid)) continue;',
    '        const en = row.enabled === true ? "1" : row.enabled === false ? "0" : row.enabled === undefined ? "-" : "?";',
    '        out("MODEL " + pid + " " + mid + " " + en + " " + (token(row.status) ?? "?"));',
    '        matched++;',
    '      }',
    '      // 模型快照竞态缝：期望对首查无行且预算允许 → 一次 ≤2s 延迟只读重读。',
    '      if (!(pass === 0 && want.length > 0 && matched === 0)) break;',
    '      if (Date.now() - OC_T0 + OC_DELAYRE_MS + 1000 > OC_DEADLINE) break;',
    '      await OC_SLEEP(OC_DELAYRE_MS);',
    '    }',
    '  }',
    '  {',
    '    const r = await ocGet(port, pw, "/api/model/default", locDir);',
    '    if (r.code === "DEADLINE") { out("DEADLINE /api/model/default"); return; }',
    '    if (r.code !== 200) { out("ENDPROBE /api/model/default " + r.code); }',
    '    else {',
    '      let j;',
    '      try { j = JSON.parse(r.body); } catch { j = undefined; }',
    '      if (j === undefined) { out("DEF ? ?"); }',
    '      else {',
    '        const env = ocEnvelope(j, state);',
    '        if (env.fail) out("ENVFAIL /api/model/default " + env.fail);',
    '        else {',
    '          const d = env.data;',
    '          if (!d || typeof d !== "object" || Array.isArray(d)) out("DEF -");',
    '          else if (typeof d.providerID === "string" && typeof d.modelID === "string" && token(d.providerID) && token(d.modelID)) out("DEF " + d.providerID + " " + d.modelID);',
    '          else out("DEF ? ?");',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
  ]
}

/** 独立探测程序（进程级假引擎全平台实跑，**仅测试消费**；生产定义面探测由
 *  authSyncRunProgram 内嵌的同一 probeCore 承担）。
 *  环境面（本程序的测试缝）：OC_PORT/OC_PW/EXPECTED_B64/OCRC_HOME_DIR，
 *  全部由测试直接喂——与生产脚本无关，生产脚本不运行本程序。 */
export function providerProbeProgram(): string {
  return [
    'const out = (s) => process.stdout.write(s + "\\n");',
    'let expected = { pairs: [], providerIds: [] };',
    "try { expected = JSON.parse(Buffer.from(process.env.EXPECTED_B64 || '', 'base64').toString('utf8')); } catch {}",
    ...probeCoreJs(),
    '(async () => {',
    '  await ocProbeEndpoints(process.env.OC_PORT, process.env.OC_PW, expected, process.env.OCRC_HOME_DIR || "", out);',
    '  out("RUN_DONE");',
    '})().catch(() => { process.stdout.write("RUN_BROKEN\\n"); });',
  ].join('\n')
}

export const PROVIDER_PROBE_MARKER = 'OCRC-PROVIDER-PROBE'

export function parseProviderProbe(out: string): ProviderProbeView {
  const view: ProviderProbeView = {
    docs: [],
    providers: [],
    models: [],
    endpoints: [],
    envFail: [],
  }
  const docLines: number[] = []
  const provLines: number[] = []
  for (const lineRaw of out.split('\n')) {
    const line = lineRaw.trim()
    if (!line) continue
    if (line === 'CFGDOC_BAD') { view.docsBad = true; continue }
    let m = /^CFGDOC_DONE (\d+)$/.exec(line)
    if (m) { view.docsDone = Number(m[1]); continue }
    m = /^CFGDOC_TRUNC (\d+)$/.exec(line)
    if (m) { view.truncated = Number(m[1]); continue }
    m = /^CFGDOC (\d+) (TARGET_SYNC|MANAGED_LAYER|OTHER_LOADED|ORIGIN_UNKNOWN|DIR) (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line)
    if (m) {
      if (m[2] !== 'DIR') docLines.push(1)
      if (m[2] === 'DIR') {
        view.docs.push({ seq: Number(m[1]), cls: 'DIR', sha8: m[3]!, hasModel: false, providerKeys: [] })
      } else {
        view.docs.push({
          seq: Number(m[1]),
          cls: m[2] as ProviderDocClass,
          sha8: m[3]!,
          hasModel: m[4] === '1',
          modelUnusable: m[4] === '1' && m[5] === '?',
          model: m[5] === '-' || m[5] === '?' ? undefined : m[5],
          variant: m[6] === '-' || m[6] === '?' ? undefined : m[6],
          providerKeys: m[7] === '-' ? [] : m[7]!.split(','),
          providerKeysUnusable: m[7] === '?',
        })
      }
      continue
    }
    if (line === 'PROV_BAD') { view.provBad = true; continue }
    // D-9 预热缝标记：provider 首查合法但期望行缺失 → 一次延迟重查；重查行
    // 整段替换首查行（段落计数随之重置，协议计数核对不受影响）。
    if (line === 'PROV_DELAYRE 1') {
      view.providers = []
      provLines.length = 0
      view.provDone = undefined
      view.provBad = false
      view.provDelayedReread = true
      continue
    }
    m = /^PROVDONE (\d+)$/.exec(line)
    if (m) { view.provDone = Number(m[1]); continue }
    m = /^PROV (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line)
    if (m) {
      provLines.push(1)
      view.providers.push({
        id: m[1]!,
        // '-' = 真缺失 → undefined；'?' = 不可用 → 原样保留（判定 unknown）；
        // 其余 token 原样（'active' 等未知值由判定器定界）。
        activation: m[2] === '-' ? undefined : m[2],
        package: m[3] === '-' ? undefined : m[3],
        integrationID: m[4] === '-' ? undefined : m[4],
        available: m[5] === '1' ? true : m[5] === '0' ? false : m[5] === '-' ? undefined : '?',
      })
      continue
    }
    if (line === 'MODEL_BAD') { view.modelBad = true; continue }
    m = /^MODEL (\S+) (\S+) (\S+) (\S+)$/.exec(line)
    if (m) {
      const modelRow: ProviderProbeModel = {
        providerID: m[1]!,
        modelID: m[2]!,
        enabled: m[3] === '1' ? true : m[3] === '0' ? false : m[3] === '-' ? undefined : '?',
        status: m[4] === '?' || m[4] === '-' ? undefined : m[4],
      }
      // 同一模型对多行：矛盾（enabled/status 不一致）即证据不可用。
      const prev = view.models.find((x) => x.providerID === modelRow.providerID && x.modelID === modelRow.modelID)
      if (prev && (prev.enabled !== modelRow.enabled || prev.status !== modelRow.status)) view.modelBad = true
      if (!prev) view.models.push(modelRow)
      continue
    }
    m = /^DEF -$/.exec(line)
    if (m) { view.def = { missing: true }; continue }
    m = /^DEF \? \?$/.exec(line)
    if (m) { view.def = { unusable: true }; continue }
    m = /^DEF (\S+) (\S+)$/.exec(line)
    if (m) {
      view.def = { providerID: m[1]!, modelID: m[2]! }
      continue
    }
    m = /^ENDPROBE (\S+) (\S+)$/.exec(line)
    if (m) { view.endpoints.push({ endpoint: m[1]!, code: m[2]! }); continue }
    m = /^ENVFAIL (\S+) (\S+)$/.exec(line)
    if (m) { view.envFail.push(`${m[1]}:${m[2]}`); continue }
    if (line.startsWith('DEADLINE ')) { view.deadline = true; continue }
    if (line === 'DELAYRE 1') { view.delayedReread = true; continue }
  }
  // 段落计数核对：CFGDOC_DONE/PROVDONE 与行数不符 = 证据不可用（协议完整性）。
  if (view.docsDone !== undefined && docLines.length !== Math.min(view.docsDone, 16)) view.docsBad = true
  if (view.provDone !== undefined && provLines.length !== view.provDone) view.provBad = true
  // 同 id PROV 矛盾：同 id 两行值不同 → 证据不可用。
  const seen = new Map<string, ProviderProbeRow>()
  for (const p of view.providers) {
    const prev = seen.get(p.id)
    if (prev && (prev.activation !== p.activation || prev.package !== p.package || prev.integrationID !== p.integrationID || prev.available !== p.available)) view.provBad = true
    if (!prev) seen.set(p.id, p)
  }
  return view
}

/** v2 漂移判定（引擎真实凭据为准——引擎用哪把算哪把）：
 *  · 引擎没跑/取不到 → unknown（不是对端的错，也不是 match）；
 *  · integrationID 不可用（'?'）或活动位不可读 → unknown（不回退 entry.id）；
 *  · 唯一性只数 active='1' 的行：同 id 多活动行 → unknown；良性 inactive
 *    历史行不计冲突；
 *  · 控制端任一 provider 在引擎里缺活动行或指纹不等 → drift（点名）；
 *  · 引擎里多出来的（对端自建）不动也不算 drift，match 时 reason 报备数量。 */
export function decideAuthSyncV2(o: {
  local: Array<{ id: string; fp: string }>
  probe: AuthSyncProbeView
}): { sync: AuthSyncState; reason?: string } {
  // 2026-12-25 契约前置：控制端没有可推送的 api 凭据（纯 OAuth/空文件）时
  // **不能**因循环零次而判 match——那是把「没得比」当成「已一致」。
  if (o.local.length === 0) return { sync: 'unknown', reason: '控制端没有可推送的 api 凭据' }
  if (o.probe.engine !== 'running') {
    const why: Record<Exclude<EnginePresence, 'running'>, string> = {
      'not-running': '引擎未运行（启动后跑一次检查或同步即可核对）',
      'no-password': '引擎在跑但取不到它的 API 密码（外部实例？）',
      'runtime-missing': '远程机器缺运行时 node——先安装',
      'probe-fail': '引擎凭据探测失败（连接远程机器或输出异常）',
    }
    return { sync: 'unknown', reason: why[o.probe.engine] }
  }
  if (o.probe.credsParseFail) return { sync: 'unknown', reason: '引擎 /api/credential 输出解析失败' }
  if (o.probe.creds.some((c) => c.id === '?')) return { sync: 'unknown', reason: '引擎凭据行 integrationID 不可用（?）——生效值不能确认，不回退 entry.id' }
  if (o.probe.creds.some((c) => c.active === '?')) return { sync: 'unknown', reason: '引擎凭据行的活动位不可读——生效值不能确认' }
  // 唯一性只数 active='1'；同 id 多活动行（指纹是否相同都不行）→ unknown。
  const activeById = new Map<string, EngineCredView[]>()
  for (const c of o.probe.creds) {
    if (c.active !== '1') continue
    const list = activeById.get(c.id) ?? []
    list.push(c)
    activeById.set(c.id, list)
  }
  for (const [id, rows] of activeById) {
    if (rows.length > 1) return { sync: 'unknown', reason: `引擎里 ${id} 有 ${rows.length} 行活动凭据——生效值不能确认` }
  }
  const problems: string[] = []
  for (const want of o.local) {
    const rows = activeById.get(want.id)
    if (!rows || rows.length === 0) problems.push(`${want.id}（引擎里没有活动凭据）`)
    else if (!rows[0]!.fp) problems.push(`${want.id}（引擎存的不是 api key）`)
    else if (rows[0]!.fp !== want.fp) problems.push(`${want.id}（旧 key，尾号 ${rows[0]!.tail4 ?? '?'}）`)
  }
  if (problems.length) return { sync: 'drift', reason: `引擎凭据与控制端不一致：${problems.join('、')}` }
  const extra = o.probe.creds.filter((c) => c.active === '1' && !o.local.some((l) => l.id === c.id)).length
  return { sync: 'match', reason: extra ? `引擎另有 ${extra} 个远程机器自建凭据（不动）` : undefined }
}

/** 对端 node 推杆核心（JS 源片段，内嵌进 authSyncRunProgram；独立可测）：
 *  renewStoredLogin 同款顺序——先 POST 新行（activate），再删同 integration 的
 *  旧行；唯一 active 索引冲突时退「先删后建」。只输出 REPLY ok/err 与 WARN
 *  状态行，key 明文不出现在任何输出里。旧行归属：integrationID 可用字符串
 *  才归组；真缺失才回退行 id；不可用（'?'/空/非串）不归组不删除。 */
function pusherCoreJs(): string[] {
  return [
    'async function ocPush(providers, port, pw, out) {',
    '  const auth = "Basic " + Buffer.from("opencode:" + pw).toString("base64");',
    '  const base = "http://127.0.0.1:" + port;',
    '  let listRes;',
    '  try { listRes = await fetch(base + "/api/credential", { headers: { authorization: auth } }); } catch { out("PUSH list-net"); return; }',
    '  if (!listRes.ok) { out("PUSH list-HTTP-" + listRes.status); return; }',
    '  let list = null;',
    '  try { list = await listRes.json(); } catch { out("PUSH list-parse"); return; }',
    '  const old = new Map();',
    '  for (const c of (Array.isArray(list) ? list : (list && list.data) ?? [])) {',
    '    const k = (typeof c.integrationID === "string" && c.integrationID) ? c.integrationID',
    '      : ((c.integrationID === undefined || c.integrationID === null) && typeof c.id === "string" && c.id) ? c.id : null;',
    '    if (!k) continue;',
    '    if (!old.has(k)) old.set(k, []);',
    '    old.get(k).push(c.id);',
    '  }',
    '  for (const p of providers) {',
    '    try {',
    '      const body = JSON.stringify({ integrationID: p.id, label: "ocrc sync", value: { type: "key", key: p.key }, activate: true });',
    '      let made = await fetch(base + "/api/credential", { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body });',
    '      if (made.status === 409) {',
    '        for (const oid of (old.get(p.id) ?? [])) await fetch(base + "/api/credential/" + oid, { method: "DELETE", headers: { authorization: auth } }).catch(() => {});',
    '        made = await fetch(base + "/api/credential", { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body });',
    '      }',
    '      if (!made.ok) { out("REPLY err " + p.id + " HTTP-" + made.status); continue; }',
    '      const created = await made.json().catch(() => ({}));',
    '      const newId = (created && created.data && created.data.id) || (created && created.id);',
    '      for (const oid of (old.get(p.id) ?? [])) {',
    '        if (oid === newId) continue;',
    '        const del = await fetch(base + "/api/credential/" + oid, { method: "DELETE", headers: { authorization: auth } }).catch(() => null);',
    '        if (!del || !del.ok) out("WARN " + p.id + " old-row-cleanup-failed");',
    '      }',
    '      out("REPLY ok " + p.id);',
    '    } catch (e) { out("REPLY err " + p.id + " " + String((e && e.message) || e).slice(0, 80).replace(/[^A-Za-z0-9_.\\-]+/g, "-")); }',
    '  }',
    '}',
  ]
}

// ── 同一远端程序：绑定 + 读回 + （显式 sync 才有）提交（规格 §1–§2）──────────
// 只读核验（mode=verify）与显式同步（mode=sync）用同一个远端程序确认目标：
// shell 发射器吐转录 → node 程序以同一份判定器（judgeInstanceBinding.toString()
// 内嵌）绑定；绑定成功才从**该引擎进程**读端口/密码并读凭据；mode=sync 在
// 同一连接内复验代际后提交，提交前后代际再核——回执丢失或代际变化 →
// cannot-confirm，绝不宣称零写/已回滚。AUTHFILE 指纹读侧保留供漂移显示。

export const AUTHSYNC_RUN_MARKER = 'OCRC-AUTHSYNC-RUN'

/** 凭据指纹化核心（JS 片段）：GET /api/credential → CRED 行（含 active 位）。
 *  id：integrationID 可用字符串才用之；真缺失才回退行 id；不可用 → '?'。 */
function credReaderJs(): string[] {
  return [
    'function ocToken(v) { return typeof v === "string" && /^[\\x21-\\x7e]+$/.test(v) ? v : undefined; }',
    'async function ocFetchCreds(port, pw, phase, out) {',
    '  const auth = "Basic " + Buffer.from("opencode:" + pw).toString("base64");',
    '  let res;',
    '  try { res = await fetch("http://127.0.0.1:" + port + "/api/credential", { headers: { authorization: auth } }); } catch { out("CREDS parse-fail"); return; }',
    '  if (!res.ok) { out("CREDS parse-fail"); return; }',
    '  let j = null;',
    '  try { j = await res.json(); } catch { out("CREDS parse-fail"); return; }',
    '  const rows = Array.isArray(j) ? j : (j && j.data) ?? [];',
    '  for (const c of rows) {',
    '    const iid = c.integrationID;',
    '    let id;',
    '    if (typeof iid === "string" && iid) id = ocToken(iid) ?? "?";',
    '    else if ((iid === undefined || iid === null) && typeof c.id === "string" && c.id) id = ocToken(c.id) ?? "?";',
    '    else id = "?";',
    '    const act = c.active === true ? "1" : c.active === false ? "0" : "?";',
    '    const key = c.value && typeof c.value === "object" ? (c.value.key ?? c.value.access) : undefined;',
    '    if (typeof key === "string" && key) {',
    '      out("CRED " + id + " " + act + " " + crypto.createHash("sha256").update(key).digest("hex").slice(0, 12) + " " + key.length + " " + key.slice(-4));',
    '    } else {',
    '      out("CRED " + id + " " + act + " no-key(" + (c.value && c.value.type ? c.value.type : "?") + ")");',
    '    }',
    '  }',
    '}',
  ]
}

/** 绑定运行程序（node，base64 内嵌）：转录解析 + 同源判定器 + 凭据/定义读 +
 *  （sync）代际复验与提交。env 面（与 buildAuthSyncRunScript 逐名配对，审计有
 *  单测钉死）：生产脚本喂 LOC_B64（定位器转录）/ OCRC_RUN_MODE /
 *  OCRC_MANAGED_B64 / OCRC_PROVIDERS / EXPECTED_B64（定义面期望对——旧名
 *  OCRC_EXPECTED_B64 是程序从不读的死名，F3 修复）；GEN_B64（固定代际采样）、
 *  OC_PORT/OC_PW（假引擎端口/密码）、OC_DEADLINE_MS/OC_REQ_TIMEOUT_MS/
 *  OC_DELAYRE_MS（请求预算，有默认值）是纯测试缝/可选调优，生产脚本不设。 */
export function authSyncRunProgram(): string {
  return [
    "const fs = require('node:fs');",
    'const out = (s) => process.stdout.write(s + "\\n");',
    judgeInstanceBinding.toString(),
    parseLocatorTranscript.toString(),
    ...probeCoreJs(),
    ...credReaderJs(),
    ...pusherCoreJs(),
    // 代际采样：/proc 重读应用/引擎 PID 启动时刻 + 引擎仍持有目标端口监听。
    'function ocGenSample(verdict, t) {',
    '  try {',
    '    const st = (pid) => {',
    '      const s = fs.readFileSync("/proc/" + pid + "/stat", "utf8");',
    '      const rest = s.slice(s.lastIndexOf(")") + 2).trim().split(/\\s+/);',
    '      return Number(rest[19]);',
    '    };',
    '    if (st(verdict.app.pid) !== verdict.app.start) return false;',
    '    if (st(verdict.engine.pid) !== verdict.engine.start) return false;',
    '    const inodes = fs.readdirSync("/proc/" + verdict.engine.pid + "/fd").map((f) => {',
    '      try { const l = fs.readlinkSync("/proc/" + verdict.engine.pid + "/fd/" + f); const m = /^socket:\\[(\\d+)\\]$/.exec(l); return m ? m[1] : ""; } catch { return ""; }',
    '    });',
    '    return t.socks.some((s) => s.port === verdict.engine.port && inodes.indexOf(s.inode) !== -1);',
    '  } catch { return false; }',
    '}',
    'let ocGenQueue = null;',
    'try { ocGenQueue = JSON.parse(Buffer.from(process.env.GEN_B64 || "", "base64").toString("utf8")); } catch {}',
    'let ocGenIdx = 0;',
    'function ocGenCheck(phase, verdict, t) {',
    '  let ok = false;',
    '  if (Array.isArray(ocGenQueue)) { const v = ocGenQueue[ocGenIdx++]; ok = v === 1; }',
    '  else ok = ocGenSample(verdict, t);',
    '  out("GEN phase=" + phase + " ok=" + (ok ? 1 : 0));',
    '  return ok;',
    '}',
    '// AUTHFILE 指纹 + DB 在位（漂移显示读侧；早退路径也如实报）。',
    'function ocAuthfile() {',
    '  const home = process.env.HOME || "";',
    '  const A = home + "/.local/share/opencode/auth.json";',
    '  try { const b = fs.readFileSync(A); out("AUTHFILE " + crypto.createHash("sha256").update(b).digest("hex")); out(String(Math.floor(fs.statSync(A).mtime.getTime() / 1000))); }',
    '  catch { out("AUTHFILE=MISSING"); }',
    '  try { if (fs.existsSync(home + "/.local/share/opencode/opencode.db")) out("DB=present"); else out("DB=missing"); } catch { out("DB=missing"); }',
    '}',
    '// 引擎端口/密码：只从**已绑定**的引擎进程环境与启动参数读（不出对端）。',
    'function ocEngineAccess(pid) {',
    '  let args = [];',
    '  try { args = fs.readFileSync("/proc/" + pid + "/cmdline").toString().split("\\0").filter(Boolean); } catch {}',
    '  let env = [];',
    '  try { env = fs.readFileSync("/proc/" + pid + "/environ").toString().split("\\0"); } catch {}',
    '  const envGet = (k) => { const line = env.find((e) => e.startsWith(k + "=")); return line ? line.slice(k.length + 1) : ""; };',
    '  let port = "";',
    '  const pi = args.indexOf("--port");',
    '  if (pi !== -1 && args[pi + 1]) port = String(args[pi + 1]);',
    '  else if (/^\\d+$/.test(envGet("OPENCODE_PORT"))) port = envGet("OPENCODE_PORT");',
    '  return { port, pw: envGet("OPENCODE_SERVER_PASSWORD") };',
    '}',
    '(async () => {',
    '  const mode = process.env.OCRC_RUN_MODE || "verify";',
    '  // stdin 只在 sync 承载载荷；其余模式也必须排空（ssh 管道不悬）。',
    '  let payload = "";',
    '  const stdinDone = new Promise((res) => { process.stdin.on("data", (d) => { payload += d }); process.stdin.on("end", res); process.stdin.on("error", res); });',
    '  ocAuthfile();',
    '  const t = parseLocatorTranscript(Buffer.from(process.env.LOC_B64 || "", "base64").toString("utf8"));',
    '  if (!t) { out("LOCBAD"); out("ENGINE=probe-fail"); out("RUN_DONE"); return; }',
    '  // 转录原样回吐（白名单行；控制端判定器用它做同源交叉核验）。',
    '  // 端口 hex 与定位器同规则 4 位补零（/proc 地址列恒 %04X）：转录是绑定',
    '  // 证据，两端同形才可逐字对账；解析端只取数值，但格式不得漂移。',
    '  out("LOCBEGIN");',
    '  out("HOME " + t.home);',
    '  out("SELFUID " + t.selfUid);',
    '  out("APPPORT " + t.appPort + " " + t.appPort.toString(16).toUpperCase().padStart(4, "0"));',
    '  for (const s of t.socks) out("SOCK " + s.inode + " " + s.addr + ":" + s.port.toString(16).toUpperCase().padStart(4, "0"));',
    '  for (const c of t.candidates) {',
    '    const b64 = (v) => (v === undefined ? "-" : Buffer.from(String(v), "utf8").toString("base64"));',
    '    out("CAND " + c.kind + " pid=" + c.pid + " start=" + c.start + " uid=" + c.uid + " ppid=" + c.ppid + " listen=" + (c.listen.length ? c.listen.join(",") : "-") + " args=" + b64(c.args.join("\\n")) + " exe=" + b64(c.exe) + " bin=" + b64(c.bin));',
    '  }',
    '  for (const r of t.chains) out("CHAIN of=" + r.of + " pid=" + r.pid + " ppid=" + r.ppid + " start=" + r.start);',
    '  out("LOCEND");',
    '  let managed = null;',
    '  try { managed = JSON.parse(Buffer.from(process.env.OCRC_MANAGED_B64 || "", "base64").toString("utf8")); } catch {}',
    '  if (managed) {',
    '    const ex = (s) => (typeof s === "string" && s.startsWith("$HOME")) ? t.home + s.slice(5) : s;',
    '    managed = { runtimeNode: ex(managed.runtimeNode), cliJs: ex(managed.cliJs), appPrefix: ex(managed.appPrefix), enginePath: ex(managed.enginePath) };',
    '  }',
    '  const verdict = managed ? judgeInstanceBinding(t, managed) : { ok: false, reason: "no-managed-paths" };',
    '  if (!verdict.ok) {',
    '    out("BIND=unknown reason=" + verdict.reason);',
    '    out(verdict.reason === "no-app-listener" ? "ENGINE=not-running" : "ENGINE=probe-fail");',
    '    out("RUN_DONE");',
    '    return;',
    '  }',
    '  out("BIND ok=1 app=" + verdict.app.pid + ":" + verdict.app.start + " serve=" + verdict.serve.pid + ":" + verdict.serve.start + " engine=" + verdict.engine.pid + ":" + verdict.engine.start + ":" + verdict.engine.port);',
    '  ocGenCheck("bind", verdict, t);',
    '  const access = ocEngineAccess(verdict.engine.pid);',
    '  const port = process.env.OC_PORT || access.port;',
    '  const pw = process.env.OC_PW || access.pw;',
    '  if (!port || !pw || !/[^\\s:]+/.test(pw)) { out("ENGINE=no-password"); out("RUN_DONE"); return; }',
    '  out("ENGINE=running");',
    '  out("CREDS phase=pre");',
    '  await ocFetchCreds(port, pw, "pre", out);',
    '  let expected = { pairs: [], providerIds: [] };',
    '  try { expected = JSON.parse(Buffer.from(process.env.EXPECTED_B64 || "", "base64").toString("utf8")); } catch {}',
    '  if (process.env.OCRC_PROVIDERS === "1") await ocProbeEndpoints(port, pw, expected, t.home, out);',
    '  // 取证结束代际复验（verify/sync 通用）：连接前后与结束各采样一次。',
    '  if (mode !== "sync") ocGenCheck("post", verdict, t);',
    '  if (mode === "sync") {',
    '    await stdinDone;',
    '    let providers = null;',
    '    try { providers = JSON.parse(payload).providers; } catch { providers = null; }',
    '    if (!Array.isArray(providers) || providers.length === 0) { out("PUSH parse-fail"); out("RUN_DONE"); return; }',
    '    const pre = ocGenCheck("pre", verdict, t);',
    '    if (!pre) { out("GENFAIL pre"); out("RUN_DONE"); return; }',
    '    await ocPush(providers, port, pw, out);',
    '    out("CREDS phase=post");',
    '    await ocFetchCreds(port, pw, "post", out);',
    '    ocGenCheck("post", verdict, t);',
    '  }',
    '  out("RUN_DONE");',
    '})().catch(() => { process.stdout.write("RUN_BROKEN\\n"); });',
  ].join('\n')
}

export interface AuthSyncRunOpts {
  mode: 'verify' | 'sync' | 'creds'
  appVersion: string
  instancePort: number
  enginePath?: string
  /** 是否拉取定义面四端点（期望 n/a 时保持 0——零引擎请求）。 */
  providers: boolean
  expected?: { pairs: Array<[string, string]>; providerIds: string[] }
  /** sync 模式的提交载荷（`{"providers":[…]}` JSON 文本）。内嵌 base64 进
   *  编排脚本、远端解码后直通 node stdin——凭据明文不进任何 argv。 */
  providersJson?: string
}

/** 一次 ssh 的两层载体：argv 元素（启动器）+ stdin 载荷（编排脚本）。 */
export interface AuthSyncRunTransport {
  /** ssh 的单个 argv 元素：≤2KB 启动器（win32 CreateProcess 单 argv 元素
   *  32,767 字符上限之内，且远小于旧形态的 ~42KB）。 */
  command: string
  /** base64(编排脚本)：定位器转录 → node 门 → 程序体 + 全部选项。 */
  payload: string
}

/** 绑定运行脚本（一次 ssh）：**载荷走 stdin，argv 只剩启动器**（F1 修复，
 *  win32 结构性——单条 ssh argv 在 Windows CreateProcess 有 32,767 字符上限，
 *  旧形态把内嵌 base64 程序体（~4 万字符）整个塞进 argv → ENAMETOOLONG，
 *  spawn 直接失败，win32 控制端 verify-auth / sync-auth 恒落 unknown 保守路）。
 *  启动器只做：stdin base64 解码到临时文件 → sh 执行 → 透传退出码。
 *  秘密纪律加成：程序体与 sync 凭据载荷经 stdin 进载荷，不再出现在对端
 *  argv/ps（旧形态 `node -e "$(…)"` 的 shell 展开会把整个程序体摊进对端进程
 *  列表；引擎密码始终只从已绑定引擎进程的 environ 读，从未进过命令行）。
 *  转录协议（LOC/GEN/BIND/CREDS/REPLY/ENGINE/RUN_DONE）与判定语义完全不变。
 *  env 管道（设置↔读取逐名配对，配对审计有单测钉死）：脚本喂
 *  LOC_B64 / OCRC_RUN_MODE / OCRC_MANAGED_B64 / OCRC_PROVIDERS / EXPECTED_B64，
 *  程序恰读这五个；GEN_B64 / OC_PORT / OC_PW 是纯测试缝生产不设，HOME 由登录
 *  shell 继承。instancePort 不进 env——它只进定位器（转录 APPPORT 是程序
 *  侧唯一的端口来源）。 */
export function buildAuthSyncRunScript(nodeVersion: string, o: AuthSyncRunOpts): AuthSyncRunTransport {
  const p = instancePaths(o.appVersion)
  const managed = resolveManagedPaths({ appVersion: o.appVersion, home: '$HOME', enginePath: o.enginePath })
  if (!managed) {
    // 没有 pin 就没有可证实的归属——脚本层面直接如实报，不发起任何请求。
    return {
      command: ['# ' + AUTHSYNC_RUN_MARKER, "echo 'ENGINE=probe-fail'", "echo 'BIND=unknown reason=no-managed-paths'", "echo 'RUN_DONE'", 'exit 0'].join('\n'),
      payload: '',
    }
  }
  const head = '# ' + AUTHSYNC_RUN_MARKER + ' mode=' + o.mode + ' rt=' + nodeVersion
  const progB64 = Buffer.from(authSyncRunProgram(), 'utf8').toString('base64')
  const managedB64 = Buffer.from(JSON.stringify({ ...managed, home: '$HOME' }), 'utf8').toString('base64')
  const expectedB64 = Buffer.from(JSON.stringify(o.expected ?? { pairs: [], providerIds: [] }), 'utf8').toString('base64')
  const script = [
    head,
    'set -u',
    'LOC=$(mktemp /tmp/.ocrc-loc.XXXXXX 2>/dev/null) || { echo \'ENGINE=probe-fail\'; echo \'RUN_DONE\'; exit 0; }',
    'PROG=$(mktemp /tmp/.ocrc-prog.XXXXXX 2>/dev/null) || { echo \'ENGINE=probe-fail\'; echo \'RUN_DONE\'; rm -f "$LOC"; exit 0; }',
    // 转录必须整段落盘：locatorScriptBody 是多行脚本，行尾拼接 `> "$LOC"` 只
    // 重定向最后一行（echo LOCEND）——真机实证 $LOC 仅剩 LOCEND、整份转录漏到
    // stdout → 解析恒 LOCBAD。花括号组把重定向作用于整段（body 含函数定义与
    // 循环，组内原样展开）。
    '{\n' + locatorScriptBody({ appVersion: o.appVersion, instancePort: o.instancePort, enginePath: o.enginePath }) + '\n} > "$LOC"',
    `N="${p.node}"`,
    'if [ ! -x "$N" ]; then echo \'ENGINE=runtime-missing\'; rm -f "$LOC" "$PROG"; exit 0; fi',
    // 程序体落临时文件后由 node 按文件执行：node 的 argv 里只有路径，无程序体。
    `printf %s '${progB64}' | base64 -d > "$PROG"`,
    // sync 的提交载荷解码后直通 node stdin（与程序体同一份 stdin 载荷）；
    // 其余模式 node stdin 恒 EOF（启动器已排空，ssh 管道不悬）。
    ...(o.providersJson !== undefined
      ? [`printf %s '${Buffer.from(o.providersJson, 'utf8').toString('base64')}' | base64 -d |`]
      : []),
    `LOC_B64="$(base64 < "$LOC" | tr -d '\\n')" \\`,
    `OCRC_RUN_MODE='${o.mode}' \\`,
    `OCRC_MANAGED_B64='${managedB64}' \\`,
    `OCRC_PROVIDERS='${o.providers ? 1 : 0}' \\`,
    `EXPECTED_B64='${expectedB64}' \\`,
    `"$N" "$PROG"`,
    'rc=$?',
    'rm -f "$LOC" "$PROG"',
    'exit $rc',
  ].join('\n')
  return {
    command: [
      head,
      'T=$(mktemp /tmp/.ocrc-pay.XXXXXX 2>/dev/null) || { echo \'ENGINE=probe-fail\'; echo \'RUN_DONE\'; exit 0; }',
      'base64 -d > "$T" || { echo \'ENGINE=probe-fail\'; echo \'RUN_DONE\'; rm -f "$T"; exit 0; }',
      'sh "$T"',
      'rc=$?',
      'rm -f "$T"',
      'exit $rc',
    ].join('\n'),
    payload: Buffer.from(script, 'utf8').toString('base64'),
  }
}

export interface AuthSyncRunView {
  /** 粗粒度引擎状态（ENGINE= 行；绑定失败按原因映射）。 */
  engine: EnginePresence
  /** 绑定裁决（BIND 行）。undefined = 无 BIND 行（程序早退）。 */
  bind?: { ok: boolean; reason?: string; app?: string; serve?: string; engine?: string }
  /** 代际复验：phase → ok。undefined = 该相位无行（未完成）。 */
  gen?: { bind?: boolean; pre?: boolean; post?: boolean }
  /** 控制端交叉核验用的合成 /proc 转录（同源判定器输入）。 */
  transcript?: LocatorTranscript
  locBad?: boolean
  authFile: AuthFingerprint | 'missing' | undefined
  db?: 'present' | 'missing'
  creds: EngineCredView[]
  credsParseFail?: boolean
  /** CREDS phase=pre|post 的读回分组。 */
  credsPre: EngineCredView[]
  credsPost: EngineCredView[]
  probe: ProviderProbeView
  /** 推杆应答（REPLY ok/err）。 */
  replies: Array<{ id: string; ok: boolean; reason?: string }>
  runDone: boolean
}

/** 解析绑定运行输出：LOC/GEN/BIND/CREDS/CRED/REPLY/ENGINE/AUTHFILE/DB + 定义
 *  面行（复用 parseProviderProbe）。 */
export function parseAuthSyncRun(out: string): AuthSyncRunView {
  const view: AuthSyncRunView = {
    engine: 'probe-fail',
    authFile: undefined,
    creds: [],
    credsPre: [],
    credsPost: [],
    probe: parseProviderProbe(''),
    replies: [],
    runDone: false,
  }
  const probeLines: string[] = []
  const locLines: string[] = []
  let inLoc = false
  let credsPhase = ''
  for (const lineRaw of out.split('\n')) {
    const line = lineRaw.trim()
    if (!line) continue
    if (line === 'LOCBEGIN') { inLoc = true; locLines.push(line); continue }
    if (line === 'LOCEND') { inLoc = false; locLines.push(line); continue }
    if (inLoc) { locLines.push(line); continue }
    if (line === 'LOCBAD') { view.locBad = true; continue }
    if (line === 'RUN_DONE') { view.runDone = true; continue }
    if (line === 'RUN_BROKEN') { continue }
    if (line.startsWith('ENGINE=')) {
      const v = line.slice('ENGINE='.length)
      view.engine = (['running', 'not-running', 'no-password', 'runtime-missing', 'probe-fail'] as const).includes(v as never)
        ? (v as EnginePresence)
        : 'probe-fail'
      continue
    }
    if (line === 'AUTHFILE=MISSING') { view.authFile = 'missing'; continue }
    const af = /^AUTHFILE ([0-9a-f]{64})$/.exec(line)
    if (af) { view.authFile = { sha: af[1]! }; continue }
    if (/^\d{9,11}$/.test(line) && view.authFile && view.authFile !== 'missing') {
      ;(view.authFile as { mtime?: number }).mtime = Number(line)
      continue
    }
    if (line === 'DB=present') { view.db = 'present'; continue }
    if (line === 'DB=missing') { view.db = 'missing'; continue }
    let m = /^BIND=unknown reason=(\S+)$/.exec(line)
    if (m) { view.bind = { ok: false, reason: m[1] }; continue }
    m = /^BIND ok=1 app=(\S+) serve=(\S+) engine=(\S+)$/.exec(line)
    if (m) { view.bind = { ok: true, app: m[1], serve: m[2], engine: m[3] }; continue }
    m = /^GEN phase=(bind|pre|post) ok=([01])$/.exec(line)
    if (m) {
      view.gen = view.gen ?? {}
      view.gen[m[1] as 'bind' | 'pre' | 'post'] = m[2] === '1'
      continue
    }
    if (line === 'CREDS parse-fail') { view.credsParseFail = true; continue }
    m = /^CREDS phase=(pre|post)$/.exec(line)
    if (m) { credsPhase = m[1]!; continue }
    m = /^CRED (\S+) ([01?])(?: ([0-9a-f]{12}) (\d+) (\S{1,8}))?/.exec(line)
    if (m) {
      const cred: EngineCredView = m[3]
        ? { id: m[1]!, active: m[2] as EngineCredView['active'], fp: m[3], len: Number(m[4]), tail4: m[5] }
        : { id: m[1]!, active: m[2] as EngineCredView['active'] }
      view.creds.push(cred)
      if (credsPhase === 'pre') view.credsPre.push(cred)
      else if (credsPhase === 'post') view.credsPost.push(cred)
      continue
    }
    m = /^REPLY (ok|err) (\S+)(?: (\S+))?$/.exec(line)
    if (m) { view.replies.push({ ok: m[1] === 'ok', id: m[2]!, reason: m[3] }); continue }
    // 定义面/预算/信封行 → 探测视图（LOC/GEN/BIND 等已在上游分流）。
    probeLines.push(line)
  }
  view.probe = parseProviderProbe(probeLines.join('\n'))
  if (locLines.length > 0 && !view.locBad) {
    view.transcript = parseLocatorTranscript(locLines.join('\n'))
  }
  return view
}

/** 控制端 auth.json → 引擎推送条目（type=api 才推；oauth 机器相关，跳过并点名）。 */
export function enginePushEntries(authJson: string): { providers: Array<{ id: string; key: string }>; skippedOauth: string[] } {
  const j = JSON.parse(authJson) as Record<string, { type?: string; key?: string; api_key?: string; apiKey?: string }>
  const providers: Array<{ id: string; key: string }> = []
  const skippedOauth: string[] = []
  for (const [id, v] of Object.entries(j)) {
    if (!v || typeof v !== 'object') continue
    const key = v.key ?? v.api_key ?? v.apiKey
    if (typeof key === 'string' && key && (v.type ?? 'api') === 'api') providers.push({ id, key })
    else skippedOauth.push(id)
  }
  return { providers, skippedOauth }
}

/** Remove a staging tree (the manager's cleanup, kept here so the temp layout
 *  lives in one module). */
export function discardStaging(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

/** Relative paths inside a staged tree, for logging/diagnostics. */
export function listStaged(dir: string): string[] {
  const out: string[] = []
  const walk = (base: string) => {
    for (const name of readdirSync(base)) {
      const abs = join(base, name)
      const st = statSync(abs)
      if (st.isDirectory()) walk(abs)
      else if (st.isFile()) out.push(toPosix(relative(dir, abs)))
    }
  }
  if (existsSync(dir)) walk(dir)
  return out.sort()
}
