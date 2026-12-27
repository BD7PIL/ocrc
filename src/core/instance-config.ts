/**
 * Pushing our opencode config and credentials to the peer that runs the
 * instance.
 *
 * The peer's engine reads **its own** `~/.config/opencode` (the panel host's
 * config never travels there by itself), and openchamber's provider UI cannot
 * delete a provider — so this sync is the only path that can express "the peer
 * should have what I have". Three rules are enforced here rather than in the UI:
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
import { instancePaths, type InstanceSyncScope, type SyncEntryDirection } from './remote-instance.js'
// Module cycle with components.ts (it statically imports this module's
// readLocalEffectiveConfig): both sides only call each other at function-call
// time, never during module evaluation, so the ESM cycle is safe.
import {
  componentDirName, isLocalPathSpec, mergeOptionsDeep, nameOf, pluginEntryKey, pluginEntryPackage, pluginEntryRaw,
} from './components.js'
import type { PeerPluginEntry } from './components.js'

/** The peer's user-level config dir — the one the instance's engine reads. */
export const PEER_CONFIG_DIR = '$HOME/.config/opencode'
/** opencode keeps provider credentials here, not in the config file. */
export const PEER_AUTH_PATH = '$HOME/.local/share/opencode/auth.json'

/** One whitelisted sync entry. `localSource` is the source map: where the
 *  bytes actually live on the control side when that is not the config dir. The
 *  peer always sees the config-relative name (`skills/…`) — only the READ side
 *  is remapped; nothing is ever linked (the control side keeps zero links). */
export interface InstanceSyncEntry {
  entry: string
  localSource?: string
}

/** What travels — exactly six entries. `plugin/` stays out on purpose: the
 *  peer's own openchamber owns its plugin layer, and pushing ours would fight
 *  it. Pruned on purpose: `agent`/`skill`/`agents` (superseded names) and the
 *  legacy internal project declaration files/dirs no longer travel. */
export const INSTANCE_SYNC_ENTRIES: readonly InstanceSyncEntry[] = [
  { entry: 'opencode.json' },
  { entry: 'opencode.jsonc' },
  { entry: 'AGENTS.md' },
  { entry: 'CLAUDE.md' },
  { entry: 'command' },
  // The skills tree lives on the control side as the real directory
  // ~/.agents/skills (the whitelist names the source explicitly: zero links,
  // zero shadow copies in the config dir). localSource only affects local
  // reads; the peer still sees the relative name `skills/`, target unchanged.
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

/** Absolute source roots for the mapped whitelist entries: a mapped
 *  root is listed even when it does not exist — a missing dir is staged as
 *  nothing (the caller was already warned), never silently re-read from the
 *  config dir, because the config dir must not grow a shadow copy. That is
 *  the whole point of the source map. Plain entries are absent from this map
 *  and keep reading the config dir. */
export function syncEntrySources(): Array<{ entry: string; root: string }> {
  return INSTANCE_SYNC_ENTRIES
    .filter((e) => e.localSource !== undefined)
    .map((e) => ({ entry: e.entry, root: expandTilde(e.localSource!) }))
}

// ── Per-entry sync scope ("Sync scope" card) ────────────────────────────────
// The standing default for every sync that carries no explicit selection: the
// CLI's `sync-config` without `--only`, a service payload without `only`, and
// a panel sync whose tree was left untouched. An explicit selection always
// overrides the scope — the scope never overrules a tree the caller named.
//
// The scope operates ONLY over the existing whitelist above. It is not a way
// to grow the sync surface: unknown entry names are dropped at normalize time
// (the same closed-set discipline as `egress`/`bind`), so a hand-edited record
// cannot smuggle in a file the whitelist does not own.

/** The closed direction vocabulary (unknown values equal unset = both). */
export const SYNC_ENTRY_DIRECTIONS: readonly SyncEntryDirection[] = ['push', 'pull', 'skip']

/** Direction of one whitelist entry under a scope; absent entry/field = both
 *  (the behavior every sync had before this field existed). */
export function syncScopeDirection(scope: InstanceSyncScope | undefined, entry: string): 'both' | SyncEntryDirection {
  const d = scope?.[entry]
  return d === 'push' || d === 'pull' || d === 'skip' ? d : 'both'
}

/** Push participation: `pull` (pull-only) and `skip` never travel on a push. */
export function scopeAllowsPush(d: 'both' | SyncEntryDirection): boolean {
  return d === 'both' || d === 'push'
}

/** Pull participation: `push` (push-only) and `skip` never travel on a pull. */
export function scopeAllowsPull(d: 'both' | SyncEntryDirection): boolean {
  return d === 'both' || d === 'pull'
}

/** Drop everything the whitelist does not own: unknown names, unknown values,
 *  non-object shapes. `undefined` when nothing survives (and for garbage
 *  input) — "no scope" and "empty scope" are the same state: every entry
 *  participates in both directions. */
export function sanitizeSyncScope(raw: unknown): InstanceSyncScope | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: InstanceSyncScope = {}
  for (const [entry, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!INSTANCE_SYNC_ENTRIES.some((e) => e.entry === entry)) continue
    if (value !== 'push' && value !== 'pull' && value !== 'skip') continue
    out[entry] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** How many entries carry a non-default direction (the panel's summary count). */
export function syncScopeCustomizedCount(scope: InstanceSyncScope | undefined): number {
  return scope ? Object.keys(scope).length : 0
}

/** File filter a scope implies for a DEFAULT push: a path travels when its
 *  covering entry participates. Paths outside the whitelist are not governed
 *  by the scope and pass. `undefined` = no narrowing (scope absent/empty). */
export function pushScopeFileFilter(scope: InstanceSyncScope | undefined): ((rel: string) => boolean) | undefined {
  const clean = sanitizeSyncScope(scope)
  if (!clean) return undefined
  return (rel: string) => {
    const entry = syncEntryCovering(rel)
    return !entry || scopeAllowsPush(syncScopeDirection(clean, entry.entry))
  }
}

/** One-line English description for terminal output (`config-diff`): the
 *  standing default must be visible where the sync is planned, or the CLI
 *  default and the panel's card would silently disagree. */
export function formatSyncScope(scope: InstanceSyncScope | undefined): string {
  const clean = sanitizeSyncScope(scope)
  if (!clean) return 'default (every entry takes part in both directions)'
  const parts = Object.entries(clean).map(([entry, d]) => `${entry}=${d}`)
  return `${parts.length} customized: ${parts.join(', ')}`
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
      errors.push(`${layer.basename} failed to parse: ${layer.parseError}`)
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
  /** Source-map alarms: a whitelisted entry whose `localSource` does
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
 *  `skills/` prefix (with a source map the peer's relative name never changes). */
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

/** Result of reading the two opencode config layers (no whitelist fingerprints). */
export interface LocalEffectiveConfig {
  dir: string
  /** Every config layer present, in load order (`.jsonc` last = overrides). */
  layers: ConfigFileState[]
  /** Both layers merged the way the engine merges them. */
  effective: Record<string, unknown>
  layerErrors: string[]
}

/** Parse and merge just the two opencode config layers (json + jsonc; the
 *  jsonc is read last and overrides key-by-key) into the effective values.
 *  This is where --with-components reads component sources from — deliberately
 *  WITHOUT whitelist fingerprints (readLocalConfig would hash the ~14k-file
 *  skills tree, which component sourcing does not need). */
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
    // Source-mapped entry: the bytes live at `localSource`, never in
    // the config dir. A missing source is an explicit alarm, not a silent skip
    // (walkEntry's old behavior) — "the config tells the truth" runs all the
    // way down.
    const root = entry.localSource === undefined ? dir : expandTilde(entry.localSource)
    if (entry.localSource !== undefined && !existsSync(root)) {
      warnings.push(`local source ${entry.localSource} for sync entry ${entry.entry} does not exist: the entry is treated as empty and no files under ${entry.entry}/ will be pushed to the remote machine`)
      continue
    }
    if (entry.localSource === undefined) walkEntry(dir, entry.entry, entry.entry, files)
    else walkEntry(root, entry.entry, '', files) // mapped entry: root IS the entry, the entry name is only a rel prefix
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
  // Entries are objects now (source-mapped entries): the peer only ever sees
  // names, so the join must map to `entry` — a bare join would silently emit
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
   *  `collection` is the dot path of the parent container ('' = top level);
   *  `--delete-key` accepts both `collection:key` and `collection.key`; the
   *  established `provider:<id>` / `mcp.servers:<id>` shape is unchanged. */
  keyDeleteCandidates: Array<{ collection: string; key: string }>
  /** Provider baseURL rewrites applied for this peer. */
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
 * peer, which is exactly the "peer's own keys survive" rule this module
 * protects.
 */
export const MANAGED_COLLECTIONS = [
  { id: 'provider', path: ['provider'] },
  // opencode v2's plural shape (custom providers live here:
  // providers.<id>.settings.baseURL). The legacy singular stays in the list:
  // old configs / old CLIs still use it, and both must take part in the
  // "peer-only" report.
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
  // ── Full push surface: extend "peer-only keys" from the two managed
  // collections to the whole document.
  // Motivation: two keys left on the peer from an earlier era
  // (compaction.tail_turns, top-level subagent_depth) lived in no collection,
  // so every sync silently kept them until someone dug manually. Deletion
  // stays **report-only, always explicit**; this only completes the report
  // surface.
  //
  // Depth ≤ 2: the same usability rule as findShadowedKeys —
  // `compaction.tail_turns` is something one can act on; a few hundred leaf
  // paths are not. A container that exists only remotely is reported as "the
  // container itself" (deleting it = deleting the block), not counted deeper.
  //
  // The two managed collections (provider / mcp.servers) are already reported
  // per-entry above; their subtrees are skipped here to avoid reporting the
  // same thing twice. Value differences of keys shared inside a collection are
  // local-wins merge semantics, not reported here.
  const inManagedSubtree = (path: string[]) =>
    MANAGED_COLLECTIONS.some((c) => c.path.length <= path.length && c.path.every((step, i) => path[i] === step))
  /** Whether this subtree holds anything outside the managed collections
   *  (decides whether a remote-only container is reported / descended into). */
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
        // A container that exists only remotely and whose contents all belong
        // to managed collections (e.g. the peer has mcp, local does not) is
        // NOT reported as a container — the collection branch already reported
        // its entries; reporting again is pure noise.
        if (asRecord(value) && here.length < 2 && !hasOutsideManaged(asRecord(value) as Record<string, unknown>, here)) continue
        // `collection` is the parent container's dot path ('' at the top
        // level) — same shape as the established `provider:<id>` entries;
        // `--delete-key` treats both `:` and `.` as path separators.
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
 *  A spec is one path with `:` and `.` both treated as separators; collection
 *  entries (`provider:<id>`, the historical spelling), fully-pushed nested keys
 *  (`compaction.tail_turns`) and top-level keys (`subagent_depth`) are all
 *  accepted. Deletion walks the path level by level and only removes the leaf
 *  when it gets there — any missing intermediate step is reported back to the
 *  caller as "no such entry" (never nuke a whole container by accident).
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
    /** `provider:<id>` / `mcp.servers:<id>` — explicit config-key removals. */
    keyDeletes?: readonly string[]
    providerBaseUrl?: Record<string, string>
    /** v2 `plugins` entries the components being installed declare. Each one is a
     *  directory entry (`…/.ocrc/components/<n>/package`) — the form the peer can
     *  actually load. A directory entry for a component the peer already has is
     *  NOT registered twice: its options are deep-merged into the existing peer
     *  entry (see the survival rule inside planConfigSync). */
    componentPlugins?: readonly PeerPluginEntry[]
    /** Component names whose directory entry will be on the peer after this sync
     *  (only those whose directory entry will actually be written — probed peer
     *  misses keep their npm strings). Both lists empty = bare sync; component
     *  names are then inferred from the peer's directory entries in plugins. */
    componentNames?: readonly string[]
    /** Components' npm names (version stripped, scope kept): the same-package
     *  test between local npm strings and directory entries relies on them
     *  (the nameOf rule, replacing a hard-coded scope prefix). */
    componentSpecNames?: readonly string[]
    /** Local entries classified as "do not write to the peer" by component
     *  sourcing (local paths, fetch failures, malformed objects): excluded
     *  from the merge as-is. undefined = the caller did not run component
     *  sourcing (bare sync). Local-path-shaped entries never reach the peer on
     *  either branch (bare sync with empty lists included). */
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
  // that file may document platform differences across machines. So we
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
  for (const err of local.layerErrors) notes.push(`local: ${err} — this layer did not take part in the merge`)
  // Source-map alarms flow into the plan too: notes shown by the panel/CLI must
  // include truths like "the local source is missing".
  for (const w of local.warnings) notes.push(w)
  for (const err of peer.layerErrors) notes.push(`remote machine: ${err} — this layer did not take part in the merge`)

  // The config file is never "just another file": it is merged, and the merged
  // document is written to one layer. Listing the other layer as a file to push
  // would be a lie (we do not send it).
  const otherLayers = CONFIG_CANDIDATES.filter((name) => name !== plan.basename && peer.layers.some((l) => l.basename === name))
  plan.files = [...diff.add, ...diff.change].filter((rel) => !CONFIG_CANDIDATES.includes(rel as typeof CONFIG_CANDIDATES[number]))
  if (otherLayers.length > 0 && !commentedTarget) {
    notes.push(`the remote machine's ${otherLayers.join('/')} is the lower-priority layer (overridden by ${plan.basename}); it takes part in the merge only and is not pushed separately`)
  }

  let merged: Record<string, unknown> | undefined
  if (Object.keys(local.effective).length > 0) {
    merged = mergeSticky(peer.effective, local.effective)
    // A peer without egress reaches a provider through the relay/internal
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
    // Removals happen before the write and only for what the caller named —
    // the panel's checkboxes are the decision, not the diff.
    if (plan.keyDeletes.requested.length > 0) {
      const applied = applyKeyDeletes(merged, plan.keyDeletes.requested)
      merged = applied.merged
      plan.keyDeletes.removed = applied.removed
      if (applied.removed.length > 0) notes.push(`removed as you chose: ${applied.removed.join(', ')} (the previous config was backed up first)`)
      const missed = plan.keyDeletes.requested.filter((spec) => !applied.removed.includes(spec))
      if (missed.length > 0) notes.push(`these removal requests had no matching entry and were ignored: ${missed.join(', ')}`)
    }
    // v1 `plugin` belongs to the peer's own openchamber: never push our local
    // value; carry the peer's through untouched.
    plan.preservedPluginKey = 'plugin' in peer.effective
    if (plan.preservedPluginKey) merged.plugin = peer.effective.plugin
    else delete merged.plugin
    // v2 `plugins` merges as a UNION across config layers — verified on a real
    // v2.0.32 engine: two documents each contributed an entry and both loaded.
    // So this key is merged (peer + local + component-declared), never dropped.
    // The control side may name a component by package (`@scope/name@1.2.3`)
    // while the peer can only load it from the installed directory — copying the
    // package spec to an air-gapped peer adds a plugin that can never resolve.
    //
    // Both string entries and {package, options} object entries are kept (an
    // earlier asStrings implementation dropped object entries wholesale, making
    // "synced" a lie); local entries classified as "do not write to the peer"
    // by component sourcing are excluded as-is.
    //
    // Survival rule: one component keeps exactly ONE entry on the peer, and it
    // is the directory entry (…/.ocrc/components/<n>/package). Precondition:
    // the peer already has that component directory, or this sync will install
    // it. When the precondition holds, every other form of the same package
    // (local npm string, {package, options} object, the directory entry being
    // generated now) does not become a separate entry — its options are
    // deep-merged into that directory entry, which survives in place (a string
    // entry meeting options is promoted to an object). When the precondition
    // does not hold — the peer has no such directory — local npm strings sync
    // as-is: on the component path that is the caller's probe conclusion (the
    // name list lacks it); on a bare sync it is the absence of a directory
    // entry for it in the peer's plugins.
    //
    // Why value-based dedup alone cannot do this: the object entry the apply
    // step registered on the peer earlier and the object entry generated now
    // can be the same package at the same path with different values (the peer
    // has one extra deploy key), so the JSON keys differ and the union keeps
    // both → the engine loads the plugin twice.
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
    /** Bare sync: the caller provided no component identity — the CLI runs
     *  without --with-components/--component, or component sourcing yielded
     *  nothing (fetch failures, non-component entries). */
    const bareSync = callerNames.length === 0 && callerSpecNames.length === 0
    /** Strip the npm scope (`@scope/name` → `name`). Only used to locate which
     *  directory entry to fold into, and for the bare-sync same-package test;
     *  it does not go into nameOf (whose negative cases protect entry removal). */
    const unscoped = (n: string): string => n.replace(/^@[^/]+\//, '')
    const entryOptions = (entry: PeerPluginEntry): Record<string, unknown> | undefined => {
      const o = typeof entry === 'string' ? undefined : (entry as { options?: unknown }).options
      return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined
    }
    const plugins: PeerPluginEntry[] = []
    const seen = new Set<string>()
    /** Push one entry into the union (same-value dedup); returns undefined
     *  when already present. */
    const push = (entry: PeerPluginEntry): number | undefined => {
      const key = pluginEntryKey(entry)
      if (seen.has(key)) return undefined
      seen.add(key)
      plugins.push(entry)
      return plugins.length - 1
    }
    /** Component name → index of the surviving directory entry in plugins.
     *  The peer's own entry wins; directory entries generated now fill in when
     *  the peer has none. Local directory-shaped entries never become the
     *  survivor (that path belongs to the control side). */
    const owners = new Map<string, number>()
    /** Options stashed while no surviving directory entry exists yet (local
     *  entries are processed before component entries). */
    const stash = new Map<string, Record<string, unknown>[]>()
    /** Component name → entries folded into it (for the notes). */
    const folded = new Map<string, string[]>()
    /** Components that really had options merged in (only then do the notes
     *  say "options were deep-merged"). */
    const foldedOptions = new Set<string>()
    /** Deep-merge options into the surviving entry: incoming same-name keys
     *  win, peer-only keys survive — the same mergeOptionsDeep semantics as
     *  the install path. Does not touch the peer's own object (peer.effective
     *  still takes part in the hasChanges comparison). */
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
    /** Component names inferred from directory entries in the peer's plugins —
     *  each one is proof the peer has that component directory. */
    const peerDirNames = new Set(owners.keys())
    /** Full set of surviving directory-entry component names: the peer's plus
     *  the ones this sync's componentPlugins will write. */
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
      // A local-path-shaped entry can never resolve on the peer (the engine
      // stats local paths): do not write it, and say so. The sourcing branch
      // and the bare branch are treated alike — a local path the caller did
      // not classify (bare sync passes an empty list) and an original-path
      // entry from component sourcing (the peer gets a directory entry) must
      // both stay off the peer. The one exception: an entry that is itself
      // directory-entry-shaped AND whose component has a surviving directory
      // entry — it is folded below (options merged into the survivor), the
      // path is still not written.
      if (pkg !== null && isLocalPathSpec(pkg)) {
        const name = componentDirName(pkg)
        if (name === null || !survivorNames.has(name)) {
          barePathDropped.push(pluginEntryRaw(entry))
          return false
        }
      }
      return true
    })
    /** The bare-sync loose match (a scoped npm name whose unscoped form equals
     *  a directory entry's component name) only holds when the candidate is
     *  unique under that component name: if `@scope/a` and `@other/a` are both
     *  present, the component's npm name cannot be determined — sync all of
     *  them as-is and say so, never guess. */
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
    /** Components folded in via the loose match (the notes flag that this is
     *  the match without manifests). */
    const looseOwners = new Set<string>()
    /** Which component's npm string this entry is (the component directory is
     *  on the peer, or will be installed now) → component name; else null. */
    const componentOf = (entry: PeerPluginEntry): string | null => {
      const n = nameOf(pluginEntryPackage(entry) ?? '')
      if (n === null) return null
      if (!bareSync) {
        // The caller carries manifest identity: match exactly by nameOf — the
        // negative cases stand (`name-tools`, `@other/name` do not match when
        // absent from the lists). For npm-name hits, the fold target is
        // located by the directory entry whose component name equals the
        // unscoped form.
        if (callerNames.includes(n)) return n
        return callerSpecNames.includes(n) ? unscoped(n) : null
      }
      // Bare sync: component names can only be inferred from directory entries
      // in the peer's plugins, via nameOf. Unscoped npm names match exactly; a
      // scoped name matches when its unscoped form is equal — without
      // manifests that is all the evidence there is. It only decides whether
      // this entry becomes a separate entry; not one peer entry is removed.
      if (peerDirNames.has(n)) return n
      const bare = unscoped(n)
      if (bare === n || !peerDirNames.has(bare) || looseCandidates.get(bare)?.size !== 1) return null
      looseOwners.add(bare)
      return bare
    }
    const incoming = (entry: PeerPluginEntry, fromComponent: boolean): void => {
      const dir = componentDirName(pluginEntryPackage(entry) ?? '')
      if (dir !== null) {
        // Directory entry: if the component already has a surviving entry,
        // fold into it; a directory entry generated now becomes the survivor
        // when the peer has none. By the time a local directory-shaped entry
        // reaches here it always has a surviving component name (otherwise it
        // was dropped as a local path above) — it only folds, never becomes
        // the survivor (that path belongs to the control side).
        if (owners.has(dir) || !fromComponent) {
          fold(dir, entry, fromComponent ? 'component-declared directory entry' : `\`${pluginEntryRaw(entry)}\``)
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
      notes.push(`local-path plugin entries are not synced to the remote machine: ${barePathDropped.map((r) => `\`${r}\``).join(', ')} (the remote machine has no access to the control side's file system paths; for offline carry use apply --with-components)`)
    }
    for (const [owner, labels] of folded) {
      const loose = looseOwners.has(owner)
        ? '; bare sync has no component manifest, so a scoped npm name was matched by its unscoped name (pass --with-components for exact matching)'
        : ''
      notes.push(`component \`${owner}\` keeps a single directory entry: ${labels.join(', ')} did not become separate entries${foldedOptions.has(owner) ? ' (options were merged into the directory entry)' : ''}${loose}`)
    }
    for (const [owner, candidates] of looseCandidates) {
      if (candidates.size > 1) {
        notes.push(`cannot tell which entry is component \`${owner}\`'s npm name (same unscoped name: ${[...candidates].map((c) => `\`${c}\``).join(', ')}) — these entries sync as-is; pass --with-components for exact matching`)
      }
    }
    if (plugins.length > 0) merged.plugins = plugins
    else delete merged.plugins
    plan.managedPlugins = [...(opts.componentPlugins ?? [])]
    if (plan.preservedPluginKey) notes.push('the remote machine\'s v1 plugin key is owned by its own OpenChamber and is preserved as-is')
    if (plan.managedPlugins.length > 0) notes.push(`component plugin entries: ${plan.managedPlugins.map((e) => (typeof e === 'string' ? e : `${e.package} (with options)`)).join(', ')}`)
    plan.merged = merged
    plan.configChanged = hasChanges(peer.effective, merged)
    if (plan.configChanged) plan.files.unshift(plan.basename)
    if (commentedTarget) {
      if (opts.preferCommentedTarget) {
        plan.commentsWillBeLost = true
        notes.push(`the remote machine's ${peer.targetBasename} has comments; writing it back as you chose (comments will be lost)`)
      } else {
        // Keys we deliberately do not write (the managed plugin layer) are not
        // "shadowed" — naming them would send the user after a non-issue.
        plan.shadowed = findShadowedKeys(jsoncLayer?.parsed ?? {}, merged)
          .filter((key) => key.split('.')[0] !== 'plugin' && key.split('.')[0] !== 'plugins')
        notes.push(`the remote machine's ${peer.targetBasename} has comments and will not be rewritten (comments are your documentation); this sync writes opencode.json`)
        if (plan.shadowed.length > 0) {
          notes.push(`these keys are overridden by the remote machine's current ${peer.targetBasename} and will not take effect after the sync: ${plan.shadowed.join(', ')} — update or remove that file for them to apply`)
        }
      }
    }
  } else {
    notes.push('no local opencode.json/jsonc — only directory-type entries will be synced')
  }
  if (diff.unknown.length > 0) notes.push(`${diff.unknown.length} file(s) could not be fingerprinted on the remote machine (sha256sum missing): treated as "undecidable", never as "same"`)
  if (diff.peerOnly.length > 0 && plan.deletes.length === 0) {
    notes.push(`${diff.peerOnly.length} file(s) exist only on the remote machine and are left alone (removal requires an explicit selection)`)
  }
  if (plan.keyDeleteCandidates.length > 0 && plan.keyDeletes.requested.length === 0) {
    const list = plan.keyDeleteCandidates.map((c) => (c.collection ? `${c.collection}:${c.key}` : c.key))
    notes.push(`config entries that exist only on the remote machine are left alone (removal requires an explicit selection): ${list.join(', ')}`)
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
 *  Source map: `sources` names per-entry absolute roots for entries whose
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

// ── pull (peer → control side) ───────────────────────────────────────────────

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
  if (nl < 0) throw new Error('pull output has no PULL_SIZE line')
  const line = buf.subarray(0, nl).toString('utf-8').trim()
  const m = /^PULL_SIZE (\d+)$/.exec(line)
  if (!m) throw new Error(`pull output header is not PULL_SIZE: ${line.slice(0, 80)}`)
  return { bytes: Number(m[1]), gzip: buf.subarray(nl + 1) }
}

/** Failure path: collect PULL_MISSING / PULL_ERR lines from a text stdout. */
export function parsePullFailures(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const missing = lines.filter((l) => l.startsWith('PULL_MISSING ')).map((l) => l.slice('PULL_MISSING '.length))
  const errs = lines.filter((l) => l.startsWith('PULL_ERR ')).map((l) => l.slice('PULL_ERR '.length))
  const parts: string[] = []
  if (missing.length > 0) parts.push(`no longer present on the remote machine: ${missing.join(', ')}`)
  if (errs.length > 0) parts.push(errs.join('; '))
  return parts.join('; ') || text.split('\n').filter(Boolean).slice(-1)[0] || 'pull failed'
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
    if (!tarChecksumOk(header)) throw new Error(`tar header checksum failed (offset ${off}): the stream is truncated or corrupted`)
    const rawName = fieldString(header, 0, 100)
    const size = fieldOctal(header, 124, 12)
    if (size < 0) throw new Error('tar size field is invalid: the stream is truncated or corrupted')
    const type = String.fromCharCode(header[156] ?? 0)
    const prefix = fieldString(header, 345, 155)
    const magic = fieldString(header, 257, 6)
    let name = magic.startsWith('ustar') && prefix ? `${prefix}/${rawName}` : rawName
    const dataStart = off + 512
    const dataEnd = dataStart + size
    if (dataEnd > buf.length) throw new Error('tar data section is truncated: the stream is incomplete')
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
 *  never echoed back. Since the auth-merge contract this is no longer a whole
 *  file replacement: existing peer entries are kept and only the api entries
 *  authorized this time are overwritten by the same id (see authMergeProgram /
 *  buildAuthPushScript). */
/** The peer auth.json whitelist-merge program: reads stdin
 *  `{entries:{id:key}}` — ONLY the api entries authorized this time (oauth /
 *  unsupported entries never enter any downstream payload). Reads the peer's
 *  existing auth.json, KEEPS entries that exist only remotely, and overwrites
 *  same-id authorized entries (unknown fields on the original object travel
 *  with the entry). CAS: before the mv, the fingerprint (current sha256 of
 *  AUTH_PATH vs CAS_EXPECT, 'missing' = expected absent) must match, otherwise
 *  `CONFLICT` with zero writes; no process-level mutex. 0600 + `.ocrc-bak`
 *  backup preserved. The source is exported by this function — the real
 *  machine runs it on the EL7 node while unit tests execute the same source
 *  verbatim on the host node (auth-merge-script.test.ts). */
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

/** Parse the merge program's STATUS lines (only these lines are contract;
 *  everything else is noise). */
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

/** auth.json downstream push: whitelist-merge write + an in-script sha256 CAS
 *  on the peer. stdin carries only authorized entries (`{entries:{id:key}}`) —
 *  malformed JSON / pure OAuth is rejected on the control side BEFORE any
 *  write (zero-write); the peer program is documented at authMergeProgram.
 *  `casExpect` comes from the pre-write probe (full sha256 of AUTHFILE, or
 *  'missing' = the peer should have no file). */
export function buildAuthPushScript(nodeVersion: string, casExpect: string): string {
  const b64 = Buffer.from(authMergeProgram(), 'utf8').toString('base64')
  const expect = /^[0-9a-f]{64}$/.test(casExpect) || casExpect === 'missing' ? casExpect : 'missing'
  return [
    'set -e',
    `A="${PEER_AUTH_PATH}"`,
    `N="$HOME/.ocrc/remote/runtime/node-v${nodeVersion}/bin/node"`,
    // Without a runtime node there is no safe JSON merge — report with zero
    // writes; never fall back to a whole-file overwrite.
    'if [ ! -x "$N" ]; then echo NODE-MISSING; exit 0; fi',
    `AUTH_PATH="$A" CAS_EXPECT='${expect}' "$N" -e "$(echo '${b64}' | base64 -d)"`,
  ].join('\n')
}

// ── auth drift probe (a rotated provider key can leave the peer silently
// using the old key — the problem is invisible without a check) ──
// Same design as the egress probe: **hash comparison only; credential contents
// are never returned or shown in the panel**; probing is an explicit action
// (plan / sync-auth self-check / CLI status); the status read only looks at
// the cache.

export type AuthSyncState = 'match' | 'drift' | 'unknown'

export interface AuthFingerprint { sha?: string; mtime?: number }

// ── Engine credentials (opencode v2's real storage; synced accordingly) ──
// v2 stores provider keys in the credential table of
// `~/.local/share/opencode/opencode.db` (value={type:"key",key}); auth.json is
// only imported once, when the DB is first initialized, and the engine never
// reads it afterwards — so writing only auth.json is a dead letter for a
// migrated DB (observed on a real deployment: the DB held the older key while
// auth.json held the newer one, and the engine kept using the stale DB key,
// which the provider rejected).
// The official write path is the engine's `POST /api/credential` (the same
// sequence as openchamber's renewStoredLogin: create the new row activated,
// then delete the old row of the same integration). Reads go through
// GET /api/credential, **plaintext never leaves the peer**: fingerprints are
// computed in-place in peer-side node, and only fp/len/tail4 come back.

export interface EngineCredView {
  id: string
  /** The engine row's active flag: '1' active / '0' inactive / '?' unreadable.
   *  Uniqueness counts only '1'. */
  active?: '0' | '1' | '?'
  fp?: string
  len?: number
  tail4?: string
}

export type EnginePresence = 'running' | 'not-running' | 'no-password' | 'runtime-missing' | 'probe-fail'

export interface AuthSyncProbeView {
  authFile: AuthFingerprint | 'missing' | undefined
  /** The engine DB (v2's real credential store) present or not. undefined =
   *  the probe never got that far (ssh failure). */
  db?: 'present' | 'missing'
  engine: EnginePresence
  creds: EngineCredView[]
  credsParseFail?: boolean
}

// ── Target-binding locator (verified against a live runtime) ────────────────
// Read-only verification and explicit sync must confirm the target instance
// with THE SAME remote program: from the store's appVersion/instancePort, the
// managed paths exported by instancePaths(appVersion), and the launch
// contract, it cross-checks the real listener of the app port in /proc
// (TCP LISTEN inode ↔ /proc/<pid>/fd), PID + stat field 22 start time,
// normalized absolute path, split launch args, and owner.
// Split (locator vs judge):
//   · the shell emitter (locatorScriptBody) emits candidate lines (pure
//     evidence, zero judgment);
//   · the pure-TS judge judgeInstanceBinding is tested cross-platform on
//     synthetic /proc transcripts (runs on win32) and is embedded INTO the
//     remote node program via its function source — both ends share one judge;
//   · the node probe/pusher programs run for real, on every platform, against
//     process-level fake engines;
//   · the full shell locator runs only in marked POSIX environments.

/** Managed layout (the judge's expectation surface): all are the remote's REAL
 *  absolute paths ($HOME expanded). */
export interface ManagedLayout {
  runtimeNode: string
  cliJs: string
  appPrefix: string
  /** The engine pin that OPENCODE_BINARY in the launch contract must equal
   *  (absolute path). */
  enginePath: string
}

/** instancePaths' `$HOME/...` shapes → the remote's real absolute paths (the
 *  judge's input surface). `home='$HOME'` is allowed (embedded-script shape:
 *  the remote program expands again from the transcript HOME). */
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
  /** Field 22 of /proc/<pid>/stat: process start time. */
  start: number
  uid: number
  ppid: number
  /** The socket:[inode] list this process holds. */
  listen: string[]
  /** Split launch args (cmdline split on \0). */
  args: string[]
  exe?: string
  /** OPENCODE_BINARY from the process environment. */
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

/** Transcript parser (emitter output → structured transcript). A
 *  self-contained function — used by the control side AND embedded by function
 *  source into the remote node program, same semantics on both ends. An
 *  out-of-bounds or malformed transcript is always undefined (unusable);
 *  never a lenient fallback. */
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
        // exe/bin are scalars: strip one trailing \n, tolerating the older
        // line-based emitter (the trailing newline of readlink/sed output got
        // base64'd into the payload) — new emitters normalize at the source,
        // this is the belt-and-braces cleanup on the receiving end.
        // args is a \n-separated list, where the trailing \n is list
        // semantics and is NOT stripped.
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
 * The target-binding judge (pure function). Self-contained — the control side
 * calls it directly, and the remote node program embeds the same source via
 * `judgeInstanceBinding.toString()` (a second copy of the judgment logic is
 * not allowed).
 *
 * Accepted only when: the app-port listener is unique and on a managed path,
 * the serve launch process is unique with OPENCODE_BINARY matching the pin,
 * the engine is a provable descendant of the app process or shares the serve
 * launch process with unique attribution, it actually holds the target's
 * loopback listener, and the owner matches the SSH session. Zero/multiple
 * candidates, or an untraceable chain/owner, is always `ok:false` with a
 * reason code — no first-process fallback, no picking another process.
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
  // 0. The managed layout must be complete (missing engine pin / unknown paths
  //    = attribution cannot be proven)
  for (const v of [managed.runtimeNode, managed.cliJs, managed.appPrefix, managed.enginePath]) {
    if (!v || !v.startsWith('/')) return { ok: false, reason: 'no-managed-paths' }
  }
  // 1. The app port's real listener: must be unique
  const appListenerCands = t.candidates.filter((c) => socksOf(c.listen).some((s) => s.port === t.appPort))
  const appPids = [...new Set(appListenerCands.map((c) => c.pid))]
  if (appPids.length === 0) return { ok: false, reason: 'no-app-listener' }
  if (appPids.length > 1) return { ok: false, reason: 'multi-app-listener' }
  const app = t.candidates.find((c) => c.pid === appPids[0])!
  if (app.uid !== t.selfUid) return { ok: false, reason: 'uid-mismatch' }
  // 2. The listener must be on a managed path (exe wins when readable; argv[0]
  //    only when exe is unreadable)
  const exeOk = app.exe !== undefined
    ? normPosix(app.exe) === normPosix(managed.runtimeNode)
    : normPosix(app.args[0] || '') === normPosix(managed.runtimeNode)
  const appPathOk = app.args.some((a) => {
    const n = normPosix(a)
    return n === normPosix(managed.cliJs) || n === normPosix(managed.appPrefix) || n.startsWith(normPosix(managed.appPrefix) + '/')
  })
  if (!exeOk || !appPathOk) return { ok: false, reason: 'app-not-managed' }
  // 3. The serve launch process: unique by structural shape (a managed serve
  //    command line); its OPENCODE_BINARY must match the pin (a mismatch means
  //    the launcher switched engines → bin-mismatch). Only when the serve line
  //    is entirely absent (a sampling window after the nohup shell exits) does
  //    the app process's own OPENCODE_BINARY serve as fallback.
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
  // 4. The chain: serve (or the app itself when there is no serve) must be a
  //    provable ancestor of the app process
  const appChains = ancestorsOf(app.pid)
  let chainAnchorOk = false
  if (serve) {
    const row = appChains.find((r) => r.pid === serve!.pid && r.start === serve!.start)
    if (!row) return { ok: false, reason: 'chain-broken' }
    // Chain internal continuity: each row's ppid === the next row's pid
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
  // 5. Engine candidates: argv[0] = pin, contains serve, owner matches.
  //    Accepted = a provable descendant of the app process, or shares the
  //    verified serve launch process; attribution must be unique.
  const engineCands = t.candidates.filter((c) =>
    c.kind === 'engine'
    && normPosix(c.args[0] || '') === normPosix(managed.enginePath)
    && c.args.indexOf('serve') !== -1
    && c.uid === t.selfUid)
  const engineChainsList = engineCands.map((c) => ({ c, rows: ancestorsOf(c.pid) }))
  // The engine chain itself must be continuous (a tampered/missing ancestor
  // chain makes the evidence unusable) — before attribution.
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
    // The app process itself appearing on the engine's ancestor chain (the app
    // is a child of serve, so the chain anchor is serve and descendant-of-app
    // evidence is equivalent to the serve anchor; both still require a
    // provable chain).
    return rows.some((r) => r.pid === app.pid && r.start === app.start)
  })
  if (engineCands.length === 0) return { ok: false, reason: 'no-engine' }
  if (accepted.length !== 1) return { ok: false, reason: accepted.length === 0 ? 'no-engine' : 'multi-engine' }
  const engine = accepted[0]!.c
  // 6. The engine actually holds the target loopback listener + port location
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

/** Binding failure reason codes → human-readable text (mapped on the control
 *  side; the remote only returns whitelisted codes). */
export const BINDING_REASON_TEXT: Record<string, string> = {
  'no-managed-paths': 'managed paths or the engine pin are missing — attribution cannot be proven (run apply/plan first to pin the engine)',
  'no-app-listener': 'no listener on the app port — the target instance is not running (start it and try again)',
  'multi-app-listener': 'the app port has more than one listener — the target instance cannot be confirmed',
  'app-not-managed': 'the port listener is not on a managed path — not an instance this tool manages',
  'uid-mismatch': 'the process owner does not match the SSH session — no attribution guessing',
  'no-opencode-binary': 'the serve launch process has no OPENCODE_BINARY evidence — attribution cannot be proven',
  'bin-mismatch': 'OPENCODE_BINARY does not match the profile\'s pin — the engine was swapped out',
  'no-serve': 'no managed serve launch process was found',
  'multi-serve': 'the managed serve launch process is not unique — the target cannot be confirmed',
  'chain-broken': 'the process chain cannot be proven (ancestor chain missing or discontinuous)',
  'no-engine': 'no engine process on the managed chain — the engine is not running or was swapped out',
  'multi-engine': 'engine candidates are not unique — no first-process fallback',
  'engine-no-listen': 'the engine does not hold the target loopback listening socket',
  'engine-port-unknown': 'the engine port cannot be located',
}

/** The peer-side POSIX sh emitter: emits candidate lines (the LOC protocol).
 *  Zero judgment — judgment happens only in judgeInstanceBinding (run directly
 *  on the control side and embedded verbatim on the remote). Written to a temp
 *  file consumed by the node gate in the same ssh program; run standalone
 *  (buildInstanceLocatorScript) it emits to stdout. */
export function locatorScriptBody(o: { appVersion: string; instancePort: number; enginePath?: string }): string {
  const p = instancePaths(o.appVersion)
  // Managed paths enter the shell: a `$HOME` prefix must be expanded to the
  // real path at assignment time to compare against /proc.
  const afterHome = (s: string): string => s.startsWith('$HOME') ? s.slice('$HOME'.length) : s
  const qm = (s: string): string => {
    // Keep the `$HOME` prefix expandable (same technique as quoteRemotePath):
    // `"$HOME"'/rest'`.
    if (s.startsWith('$HOME')) return `"$HOME"'${s.slice('$HOME'.length).replaceAll("'", `'\\''`)}'`
    return `'${s.replaceAll("'", `'\\''`)}'`
  }
  const engineRaw = o.enginePath?.trim() ?? ''
  // The port hex MUST be zero-padded to 4 digits: /proc/net/tcp's address
  // column is always %04X (2610 → 0A32, not A32) — the APPINODES gate compares
  // PHEX against `${2#*:}` verbatim, so one missing digit always mismatches →
  // the CAND app line never appears → binding always reports no-app-listener
  // (observed on a sandbox deployment on that very port).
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
    // Listening sockets (LISTEN only): emit all first (capped at 200); the
    // app-port inodes are collected separately.
    // ⚠️ Field 10 must be written ${10}: in POSIX sh $10 parses as ${1}0
    // (observed on a real deployment: "SOCK 0:0" → transcript parse failure →
    // every verification permanently probe-fail). Likewise /proc stat's
    // starttime is field 20 and must be ${20}.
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
    // Application-port listeners: inode ↔ /proc/<pid>/fd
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
    // Candidate-line emitter (shared by app/serve/engine): split cmdline,
    // start time, uid, listening inodes, OPENCODE_BINARY, ancestor-chain
    // marker.
    'emit_cand() {',
    '  _kind=$1; _pid=$2',
    '  _args=$(tr \'\\0\' \'\\n\' < "/proc/$_pid/cmdline" 2>/dev/null | base64 2>/dev/null | tr -d \'\\n\')',
    '  [ -n "$_args" ] || return 0',
    '  # exe/bin are single-value scalars: a trailing \\n from readlink/sed output',
    '  # would be base64-embedded into the payload (the decoding side would then',
    '  # fail the verbatim comparison as bin-mismatch/app-not-managed) — capture',
    '  # via command substitution first (which strips trailing newlines) before',
    '  # encoding. args is a \\n-separated list; its trailing \\n is list semantics',
    '  # and is not normalized here.',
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

/** Standalone full shell locator (run in marked POSIX environments only; cannot run on win32). */
export function buildInstanceLocatorScript(o: { appVersion: string; instancePort: number; enginePath?: string }): string {
  return ['#!/bin/sh', locatorScriptBody(o), ''].join('\n')
}

// ── Provider / default-model definition probe ───────────────────────────────
// Read-only introspection endpoints: /api/config, /api/provider, /api/model,
// /api/model/default — same Basic auth as /api/credential. All four endpoints
// carry an explicit location[directory]=remote normalized HOME; endpoints that
// return a {location,data} envelope must carry a matching normalized
// location.directory. Field whitelist: settings/headers/body are never
// returned; non-200 answers only ENDPROBE <endpoint> <status>, never a body.
// Budget: per-request ≤5s, whole program ≤30s (OC_DEADLINE_MS, including the
// identity check and parsing); on expiry, remaining requests are skipped and
// marked unfinished (DEADLINE line). CFGDOC lines are classified locally by
// normalized path: TARGET_SYNC (the two synced docs only) / MANAGED_LAYER /
// OTHER_LOADED / ORIGIN_UNKNOWN.

export type ProviderDocClass = 'TARGET_SYNC' | 'MANAGED_LAYER' | 'OTHER_LOADED' | 'ORIGIN_UNKNOWN' | 'DIR'

export interface ProviderProbeDoc {
  /** Sequence number in the answers (1-based) — priority evidence (for the
   *  same key, the last document wins). */
  seq: number
  cls: ProviderDocClass
  sha8: string
  hasModel: boolean
  /** The declaration failed to parse (wrong shape): NOT the same as "no
   *  declaration". */
  modelUnusable?: boolean
  /** Projected providerID/modelID (`pid/mid`). */
  model?: string
  variant?: string
  providerKeys: string[]
  /** The projected key list exceeded 4096 bytes. */
  providerKeysUnusable?: boolean
}

export interface ProviderProbeRow {
  id: string
  /** Verbatim token: 'auto'|'enabled'|'disabled' are decidable; unknown values
   *  like 'active' and '?' are unusable. */
  activation?: string
  package?: string
  integrationID?: string
  /** The routed available(): true/false/'?' (unreadable); undefined = the
   *  field is genuinely absent. */
  available?: boolean | '?'
}

export interface ProviderProbeModel {
  providerID: string
  modelID: string
  /** true/false; undefined = absent; '?' = unreadable. */
  enabled?: boolean | '?'
  status?: string
}

export interface ProviderProbeDef {
  providerID: string
  modelID: string
}

export interface ProviderProbeView {
  docs: ProviderProbeDoc[]
  /** CFGDOC_DONE n: /api/config returned 200 and parsed to an array; the total
   *  document count; missing = the section is unusable. */
  docsDone?: number
  docsBad?: boolean
  /** CFGDOC_TRUNC n: truncation marker when documents exceed 16. */
  truncated?: number
  providers: ProviderProbeRow[]
  provDone?: number
  provBad?: boolean
  models: ProviderProbeModel[]
  modelBad?: boolean
  /** DEF line: - → {missing:true}; ? ? → {unusable:true}; absent (no DEF
   *  line) → undefined. */
  def?: ProviderProbeDef | { missing: true } | { unusable: true }
  endpoints: Array<{ endpoint: string; code: string }>
  /** A missing/mismatched location envelope (per endpoint). */
  envFail: string[]
  /** Budget expired (DEADLINE line): later requests were not sent, evidence
   *  is incomplete. */
  deadline?: boolean
  /** The delayed read-only re-read ran (model snapshot race window). */
  delayedReread?: boolean
  /** The delayed read-only re-read ran (provider warm-up window: the first
   *  query is valid but the expected row is missing). */
  provDelayedReread?: boolean
}

/** Probe core (JS source fragment): http helpers + location envelope + the
 *  four-endpoint whitelist projection. Shared verbatim by
 *  providerProbeProgram (the standalone process-level fake-engine test) and
 *  authSyncRunProgram (the bound run program) — single source, no second copy
 *  of the probe logic. */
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
    '// location envelope: endpoints returning {location,data} must carry a',
    '// matching normalized directory. The baseline is the remote normalized',
    '// HOME; both sides use the same lexical posix rules (the engine-reported',
    '// directory, once normalized the same way, must equal HOME); missing or',
    '// mismatched envelopes are ENVFAIL.',
    'const ocEnvelope = (j, state) => {',
    '  if (!j || typeof j !== "object" || Array.isArray(j)) return { fail: "no-envelope" };',
    '  const dir = j.location && typeof j.location === "object" ? j.location.directory : undefined;',
    '  if (typeof dir !== "string" || !dir) return { fail: "no-envelope" };',
    '  const nd = ocNorm(dir);',
    '  if (!nd) return { fail: "bad-envelope" };',
    '  if (nd !== state.dir) return { fail: "env-mismatch" };',
    '  return { fail: null, data: j.data };',
    '};',
    '// Default-model declaration projection: `p/m[#v]` (the first / splits the',
    '// provider, the model ID keeps the rest of the /s, # extracts the variant',
    '// separately) or {providerID, model, variant?}; a wrong shape → null.',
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
    '    // Provider warm-up window: while the engine is still warming up, the',
    '    // first query occasionally returns an empty list (expected row missing)',
    '    // → one delayed read-only re-query of ≤2s, like the model section',
    '    // (counted against the total budget); error paths (non-200 / parse',
    '    // failure) are not re-queried and stay unknown. The re-query replaces',
    "    // the first query's lines wholesale (PROV_DELAYRE marker).",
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
    '        // The av projection column is kept (zero change to the protocol line',
    '        // format): the pinned-engine (2.6.6 line) contract has no available',
    '        // field on row objects — this column is always "-" there, diagnostic',
    '        // only; the judge never reads it.',
    '        const av = row.available === true ? "1" : row.available === false ? "0" : row.available === undefined ? "-" : "?";',
    '        out("PROV " + row.id + " " + act + " " + field(row.package) + " " + field(row.integrationID) + " " + av);',
    '        n++;',
    '      }',
    '      // Expected provider missing on the first query and the budget allows',
    '      // → one delayed re-query (capped like the model section).',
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
    '      // Model snapshot race window: the expected pair has no rows on the',
    '      // first query and the budget allows → one delayed read-only re-read',
    '      // of ≤2s.',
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

/** Standalone probe program (run for real, on every platform, against a
 *  process-level fake engine; **consumed by tests only**; the production
 *  definition-surface probe is handled by the same probeCore embedded in
 *  authSyncRunProgram).
 *  Environment surface (this program's test seams): OC_PORT/OC_PW/
 *  EXPECTED_B64/OCRC_HOME_DIR — all fed directly by the tests; unrelated to
 *  production scripts, which never run this program. */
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
    // Provider warm-up marker: the provider query was valid but the expected
    // row was missing → one delayed re-query; the re-query's lines replace the
    // first query's wholesale (section counts reset with them; the protocol
    // count cross-check is unaffected).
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
        // '-' = genuinely absent → undefined; '?' = unusable → kept as-is
        // (judged unknown); other tokens verbatim (unknown values like
        // 'active' are delimited by the judge).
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
      // Multiple lines for the same model pair: a contradiction (enabled/status
      // disagree) makes the evidence unusable.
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
  // Section count cross-check: CFGDOC_DONE/PROVDONE disagreeing with the line
  // count = unusable evidence (protocol integrity).
  if (view.docsDone !== undefined && docLines.length !== Math.min(view.docsDone, 16)) view.docsBad = true
  if (view.provDone !== undefined && provLines.length !== view.provDone) view.provBad = true
  // Same-id PROV contradiction: two lines with the same id but different
  // values → unusable evidence.
  const seen = new Map<string, ProviderProbeRow>()
  for (const p of view.providers) {
    const prev = seen.get(p.id)
    if (prev && (prev.activation !== p.activation || prev.package !== p.package || prev.integrationID !== p.integrationID || prev.available !== p.available)) view.provBad = true
    if (!prev) seen.set(p.id, p)
  }
  return view
}

/** v2 drift decision (the engine's real credentials are the truth — whichever
 *  key the engine uses is the one that counts):
 *  · engine not running / unreachable → unknown (neither the peer's fault nor
 *    a match);
 *  · integrationID unusable ('?') or an unreadable active flag → unknown (no
 *    fallback to entry.id);
 *  · uniqueness counts only active='1' rows: multiple active rows with the
 *    same id → unknown; benign inactive historical rows are not conflicts;
 *  · any control-side provider missing an active engine row or with a
 *    different fingerprint → drift (named);
 *  · extra entries the peer created on its own are left alone and are not
 *    drift; on match the reason reports their count. */
export function decideAuthSyncV2(o: {
  local: Array<{ id: string; fp: string }>
  probe: AuthSyncProbeView
}): { sync: AuthSyncState; reason?: string } {
  // Contract precondition: when the control side has no pushable api
  // credentials (pure OAuth / empty file), a zero-iteration loop must NOT
  // decide match — that would read "nothing to compare" as "already equal".
  if (o.local.length === 0) return { sync: 'unknown', reason: 'the control side has no pushable api credentials' }
  if (o.probe.engine !== 'running') {
    const why: Record<Exclude<EnginePresence, 'running'>, string> = {
      'not-running': 'the engine is not running (start it, then run one check or sync to compare)',
      'no-password': 'the engine is running but its API password cannot be obtained (an externally managed instance?)',
      'runtime-missing': 'the remote machine lacks the runtime node — install it first',
      'probe-fail': 'the engine credential probe failed (could not reach the remote machine, or its output was malformed)',
    }
    return { sync: 'unknown', reason: why[o.probe.engine] }
  }
  if (o.probe.credsParseFail) return { sync: 'unknown', reason: 'failed to parse the engine /api/credential output' }
  if (o.probe.creds.some((c) => c.id === '?')) return { sync: 'unknown', reason: 'an engine credential row has an unusable integrationID (?) — the effective value cannot be confirmed, no fallback to entry.id' }
  if (o.probe.creds.some((c) => c.active === '?')) return { sync: 'unknown', reason: 'an engine credential row has an unreadable active flag — the effective value cannot be confirmed' }
  // Uniqueness counts only active='1'; multiple active rows with the same id
  // (regardless of fingerprint equality) → unknown.
  const activeById = new Map<string, EngineCredView[]>()
  for (const c of o.probe.creds) {
    if (c.active !== '1') continue
    const list = activeById.get(c.id) ?? []
    list.push(c)
    activeById.set(c.id, list)
  }
  for (const [id, rows] of activeById) {
    if (rows.length > 1) return { sync: 'unknown', reason: `the engine holds ${rows.length} active credential rows for ${id} — the effective value cannot be confirmed` }
  }
  const problems: string[] = []
  for (const want of o.local) {
    const rows = activeById.get(want.id)
    if (!rows || rows.length === 0) problems.push(`${want.id} (no active credential in the engine)`)
    else if (!rows[0]!.fp) problems.push(`${want.id} (the engine entry is not an api key)`)
    else if (rows[0]!.fp !== want.fp) problems.push(`${want.id} (older key, suffix ${rows[0]!.tail4 ?? '?'})`)
  }
  if (problems.length) return { sync: 'drift', reason: `engine credentials differ from the control side: ${problems.join(', ')}` }
  const extra = o.probe.creds.filter((c) => c.active === '1' && !o.local.some((l) => l.id === c.id)).length
  return { sync: 'match', reason: extra ? `the engine also holds ${extra} credential(s) created on the remote machine itself (left alone)` : undefined }
}

/** Peer-side node pusher core (JS source fragment, embedded into
 *  authSyncRunProgram; independently testable): the renewStoredLogin sequence
 *  — POST the new row (activated) first, then delete the old rows of the same
 *  integration; on a unique-active index conflict, fall back to
 *  delete-then-create. Emits only REPLY ok/err and WARN status lines; the key
 *  plaintext never appears in any output. Old-row grouping: group by
 *  integrationID only when it is a usable string; fall back to the row id only
 *  when genuinely absent; unusable ('?'/empty/non-string) rows are neither
 *  grouped nor deleted. */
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

// ── One remote program for everything: binding + read-back + (explicit sync
// only) commit ───────────────────────────────────────────────────────────────
// Read-only verification (mode=verify) and explicit sync (mode=sync) confirm
// the target with the SAME remote program: the shell emitter emits the
// transcript → the node program binds with the same judge (embedded via
// judgeInstanceBinding.toString()); only after binding succeeds does it read
// the port/password and the credentials from THAT engine process; mode=sync
// re-verifies the generation within the same connection before committing,
// and re-checks it around the commit — a lost receipt or a generation change
// → cannot-confirm, never claiming zero-write/rolled-back. The AUTHFILE
// fingerprint read side is kept for drift display.

export const AUTHSYNC_RUN_MARKER = 'OCRC-AUTHSYNC-RUN'

/** Credential fingerprinting core (JS fragment): GET /api/credential → CRED
 *  lines (with the active flag). id: the integrationID is used only when it is
 *  a usable string; the row id is the fallback only when genuinely absent;
 *  unusable → '?'. */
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

/** The bound run program (node, embedded base64): transcript parsing + the
 *  same-source judge + credential/definition reads + (sync) generation
 *  re-verification and commit. Environment surface (paired name-by-name with
 *  buildAuthSyncRunScript; the pairing is pinned by unit tests): the
 *  production script feeds LOC_B64 (locator transcript) / OCRC_RUN_MODE /
 *  OCRC_MANAGED_B64 / OCRC_PROVIDERS / EXPECTED_B64 (definition-surface
 *  expected pairs — the old name OCRC_EXPECTED_B64 is a dead name this program
 *  never reads); GEN_B64 (fixed generation samples), OC_PORT/OC_PW (fake
 *  engine port/password), OC_DEADLINE_MS/OC_REQ_TIMEOUT_MS/OC_DELAYRE_MS
 *  (request budgets, with defaults) are pure test seams / optional tuning the
 *  production script never sets. */
export function authSyncRunProgram(): string {
  return [
    "const fs = require('node:fs');",
    'const out = (s) => process.stdout.write(s + "\\n");',
    judgeInstanceBinding.toString(),
    parseLocatorTranscript.toString(),
    ...probeCoreJs(),
    ...credReaderJs(),
    ...pusherCoreJs(),
    '    // Generation sampling: re-read the app/engine PID start times from',
    '    // /proc and confirm the engine still holds the target port listener.',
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
    '// AUTHFILE fingerprint + DB presence (the read side of drift display;',
    '// early-exit paths report truthfully too).',
    'function ocAuthfile() {',
    '  const home = process.env.HOME || "";',
    '  const A = home + "/.local/share/opencode/auth.json";',
    '  try { const b = fs.readFileSync(A); out("AUTHFILE " + crypto.createHash("sha256").update(b).digest("hex")); out(String(Math.floor(fs.statSync(A).mtime.getTime() / 1000))); }',
    '  catch { out("AUTHFILE=MISSING"); }',
    '  try { if (fs.existsSync(home + "/.local/share/opencode/opencode.db")) out("DB=present"); else out("DB=missing"); } catch { out("DB=missing"); }',
    '}',
    '// Engine port/password: read ONLY from the bound engine process',
    '// environment and launch args (never leaves the peer).',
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
    '  // stdin carries the payload only in sync mode; every other mode must',
    '  // still drain it (the ssh pipe must not hang).',
    '  let payload = "";',
    '  const stdinDone = new Promise((res) => { process.stdin.on("data", (d) => { payload += d }); process.stdin.on("end", res); process.stdin.on("error", res); });',
    '  ocAuthfile();',
    '  const t = parseLocatorTranscript(Buffer.from(process.env.LOC_B64 || "", "base64").toString("utf8"));',
    '  if (!t) { out("LOCBAD"); out("ENGINE=probe-fail"); out("RUN_DONE"); return; }',
    '  // The transcript is echoed back verbatim (whitelisted lines; the control',
    '  // side\'s judge uses it for same-source cross-verification). The port hex',
    '  // is zero-padded to 4 digits by the same rule as the locator (the /proc',
    '  // address column is always %04X): the transcript is binding evidence and',
    '  // both ends must share the exact shape to reconcile it verbatim; the',
    '  // parser reads only the numbers, but the format must not drift.',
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
    '  // Post-evidence generation re-verification (shared by verify/sync): one',
    '  // sample each before the connection, after it, and at the end.',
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
  /** Whether to pull the definition surface's four endpoints (stays 0 when
   *  there is nothing expected — zero engine requests). */
  providers: boolean
  expected?: { pairs: Array<[string, string]>; providerIds: string[] }
  /** The sync-mode commit payload (`{"providers":[…]}` JSON text). Embedded
   *  base64 into the orchestration script and decoded remotely straight into
   *  node stdin — the credential plaintext never enters any argv. */
  providersJson?: string
}

/** The two-layer carrier of one ssh run: an argv element (the launcher) plus
 *  the stdin payload (the orchestration script). */
export interface AuthSyncRunTransport {
  /** The ssh single argv element: a ≤2KB launcher (well inside win32
   *  CreateProcess's 32,767-character limit for a single argv element, and far
   *  smaller than the old ~42KB shape). */
  command: string
  /** base64(orchestration script): locator transcript → node gate → program
   *  body + all options. */
  payload: string
}

/** The bound-run script (one ssh): **the payload travels on stdin, argv
 *  carries only the launcher** (a win32-structural fix — a single ssh argv
 *  hits Windows CreateProcess's 32,767-character limit; the old shape stuffed
 *  the whole embedded base64 program body (~40k chars) into argv →
 *  ENAMETOOLONG, spawn failed outright, and the win32 control side's
 *  verify-auth / sync-auth always fell to the conservative unknown path).
 *  The launcher only: base64-decodes stdin into a temp file → runs sh →
 *  passes the exit code through.
 *  Secrets discipline bonus: the program body and the sync credential payload
 *  arrive inside the stdin payload and no longer appear in the peer's
 *  argv/ps (the old `node -e "$(…)"` shape's shell expansion spread the whole
 *  program body into the peer's process list; the engine password has always
 *  been read only from the bound engine process's environ, never from a
 *  command line).
 *  The transcript protocol (LOC/GEN/BIND/CREDS/REPLY/ENGINE/RUN_DONE) and the
 *  judgment semantics are completely unchanged.
 *  Environment plumbing (set ↔ read paired name-by-name; the pairing is
 *  pinned by unit tests): the script feeds
 *  LOC_B64 / OCRC_RUN_MODE / OCRC_MANAGED_B64 / OCRC_PROVIDERS / EXPECTED_B64,
 *  and the program reads exactly those five; GEN_B64 / OC_PORT / OC_PW are
 *  pure test seams the production script never sets; HOME is inherited from
 *  the login shell. instancePort does not enter env — it goes only into the
 *  locator (the transcript's APPPORT is the program side's only port
 *  source). */
export function buildAuthSyncRunScript(nodeVersion: string, o: AuthSyncRunOpts): AuthSyncRunTransport {
  const p = instancePaths(o.appVersion)
  const managed = resolveManagedPaths({ appVersion: o.appVersion, home: '$HOME', enginePath: o.enginePath })
  if (!managed) {
    // No pin means no provable attribution — report honestly at the script
    // level and do not send any request.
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
    // The transcript must be written to disk as one block: locatorScriptBody is
    // a multi-line script, and appending `> "$LOC"` at the end of the joined
    // lines would redirect only the LAST line (echo LOCEND) — observed on a
    // real machine: $LOC ended up holding only LOCEND while the whole
    // transcript leaked to stdout → the parser always reported LOCBAD. The
    // brace group applies the redirection to the entire block (the body
    // contains function definitions and loops; it expands verbatim inside the
    // group).
    '{\n' + locatorScriptBody({ appVersion: o.appVersion, instancePort: o.instancePort, enginePath: o.enginePath }) + '\n} > "$LOC"',
    `N="${p.node}"`,
    'if [ ! -x "$N" ]; then echo \'ENGINE=runtime-missing\'; rm -f "$LOC" "$PROG"; exit 0; fi',
    // The program body lands in a temp file and node executes it by path: the
    // node argv holds only the path, never the program body.
    `printf %s '${progB64}' | base64 -d > "$PROG"`,
    // The sync commit payload is decoded straight into node stdin (the same
    // stdin carrier as the program body); in every other mode node stdin is
    // always EOF (the launcher drained it; the ssh pipe does not hang).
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
  /** Coarse engine state (the ENGINE= line; binding failures map by reason). */
  engine: EnginePresence
  /** The binding verdict (the BIND line). undefined = no BIND line (the
   *  program exited early). */
  bind?: { ok: boolean; reason?: string; app?: string; serve?: string; engine?: string }
  /** Generation re-verification: phase → ok. undefined = no line for that
   *  phase (unfinished). */
  gen?: { bind?: boolean; pre?: boolean; post?: boolean }
  /** The synthetic /proc transcript for the control side's cross-verification
   *  (input of the same-source judge). */
  transcript?: LocatorTranscript
  locBad?: boolean
  authFile: AuthFingerprint | 'missing' | undefined
  db?: 'present' | 'missing'
  creds: EngineCredView[]
  credsParseFail?: boolean
  /** The CREDS phase=pre|post read-back grouping. */
  credsPre: EngineCredView[]
  credsPost: EngineCredView[]
  probe: ProviderProbeView
  /** Pusher replies (REPLY ok/err). */
  replies: Array<{ id: string; ok: boolean; reason?: string }>
  runDone: boolean
}

/** Parse the bound-run output: LOC/GEN/BIND/CREDS/CRED/REPLY/ENGINE/AUTHFILE/
 *  DB + definition-surface lines (delegates to parseProviderProbe). */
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
    // Definition-surface / budget / envelope lines → the probe view (LOC/GEN/
    // BIND etc. were already routed upstream).
    probeLines.push(line)
  }
  view.probe = parseProviderProbe(probeLines.join('\n'))
  if (locLines.length > 0 && !view.locBad) {
    view.transcript = parseLocatorTranscript(locLines.join('\n'))
  }
  return view
}

/** Control-side auth.json → engine push entries (only type=api is pushed;
 *  oauth is machine-specific — skipped and named). */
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
