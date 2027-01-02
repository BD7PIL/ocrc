import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { HostClient } from '@openchamber/sdk'
import type { MenuItem } from '@openchamber/sdk/ui'
import { egressModeLabel, networkLabel, phaseLabel, stateLabel, tierLabel } from '../shared/instance-labels.js'
import { useHostLocale, wordlist, type UiLocale } from '../shared/i18n.js'
import type { Wordlist } from '../shared/locales/en.js'
import { buildFileTree, checkState, leafPaths, minCover, setSubtree, type TreeNode } from '../shared/file-tree.js'
import { KitBadge, KitBanner, KitButton, KitCheck, KitEmpty, KitIcon, KitField, KitMenu, KitModal, KitSegmented, KitSeparator, KitSpinner, KitSwitch, KitTabs, SubCard } from '../shared/kit.js'
import { post, type RequestFn } from '../shared/service-client.js'

/**
 * Remote server list (the reworked card: all visuals ride on host tokens).
 *
 * This page does one thing: **install OpenChamber on a remote machine, then
 * connect the app to it**. The flow is linear — add a server → check & install
 * → start → create a pairing link (after confirming in the desktop app, the
 * machine shows up under "Other OpenChamber servers").
 *
 * Cards are drawn in a **fixed field order**; missing facts read "unknown".
 * Card head = name + state badge + at most 1 action badge (≤2 badges total);
 * the body opens with the structured fact rows (address/version/network/
 * state/next step — one fact per Row, no more 60–100 character prose lines);
 * card titles use the RM density tier (13px/600, class `.oc-card-title`),
 * while modal titles sit one tier higher (`calc(15rem / 14)` / 600).
 * Action row: **at most 3 solid buttons per card** — the primary action
 * advances with state (not installed → check & install; stopped → start;
 * online → open UI) + create pairing link + logs (high-frequency core actions
 * stay direct, never menued); "stop" (production-safety friction) and
 * upgrade actions live in the "···" menu, and Details also exposes direct
 * in-row upgrade buttons for both OpenChamber and OpenCode. The kebab collects
 * low-frequency items (UI password / config diff / edit / clean up old
 * versions / remove), state-advancing items (stop / upgrade), and "check
 * updates" (the read-only reconciliation exit).
 *
 * Compact management summary rows at the bottom of each card replace inline
 * config/extensions/preferences accordions: three single-line rows (Config &
 * credentials, OpenChamber extensions, OpenChamber preferences) with `Manage`
 * buttons open dedicated `size="lg"` management dialogs (`role="dialog"`).
 * Zero SSH runs on mount; first `Manage` open auto-fetches once and lifts
 * fetched data and drafted edits onto per-server `ServerCards` so closing and
 * reopening preserves state without redundant SSH.
 *
 * Panel-wide single-dialog exclusivity + monotonic sequence guards: one
 * `dialog` union slot per server cleared atomically across all other cards on
 * open (nested/stacked modals are structurally impossible), paired with
 * per-card sequence refs (`configDiffSeqRef`, `extGateSeqRef`,
 * `prefsGateSeqRef`) and synchronous `cardsRef` checks so stale in-flight
 * reads/gates bail cleanly on close, refresh, edit, or dialog switch.
 *
 * Confirmation scales with what each flow's plan shows (every write gets one
 * explicit confirmation; previews are read-only):
 *   - install / app upgrade / engine-only upgrade / remove / cleanup open
 *     dedicated `size="sm"` confirm gates (`role="alertdialog"`); OpenChamber
 *     app upgrade and OpenCode engine-only upgrade have distinct rows, modals,
 *     and wire payloads (`{ to }` vs `{ engineOnly: true }`, where the backend
 *     refuses if channel latest moved ahead of `appVersion` or the store pin
 *     already matches and never sweeps OpenChamber version slots);
 *   - extensions sync and preferences carry gate every click inside their
 *     management dialog with a fresh ctx-less dry-run: safe plans close the
 *     dialog and run directly (unless a write lock appeared mid-gate, which
 *     arms inline with a lock note); destructive plans render an inline
 *     `.oc-modal-confirm` panel as the first content block inside scrollable
 *     `.oc-modal-body` (never a nested alertdialog) and arm the pinned footer
 *     with `[Cancel]` + `[Confirm sync (...)]`;
 *   - config diff & sync keeps the always-visible "What this sync will do"
 *     preview block (including pending deletions) as consent for push/creds
 *     and two-stage arming for overwriting pull-back; read-only dry-runs stay
 *     in-dialog while all writes close the dialog and hand off to the card's
 *     OperationConsole.
 *
 * Popups and management dialogs are gates/workspaces, never run surfaces:
 * every write closes its dialog immediately upon acceptance and runs in the
 * card's OperationConsole, while header Refresh buttons and gate reads remain
 * write-lock exempt and disarm stale armed confirmations.
 *
 * Operation console: while a plan/apply/upgrade/up/down/sync job runs, the
 * card expands a live console — a phase track (state transitions actually
 * observed between job polls, never invented) + step/byte progress + a
 * monospace log stream collapsed by default (auto-expands on failure;
 * auto-follows only while the user reads at the bottom); success collapses
 * into a result chip after 3s, failure stays expanded. Start confirmation
 * rides on the result side (`needsConsent` → "stage then start" with
 * `confirm: true`).
 */

interface InstanceStatus {
  state: string
  detail?: string
  url: string
  forwardPid?: number
  forwardAttempts?: number
  engine?: { path: string; version: string }
  runtime?: string
  app?: string
  /** The running instance's self-reported openchamber version (live probe;
   *  when it disagrees with the pin, both are shown). */
  liveApp?: string
  proxy?: { enabled: boolean; localPort: number; remotePort: number }
  egress?: { mode: string; relay: boolean; reason: string; probe?: string; cached: boolean }
  /** Credential-drift verdict (present after check/sync-auth; verdict + reason
   *  + time only — no hashes, no credentials). */
  auth?: { sync: 'match' | 'drift' | 'unknown'; reason?: string; at: number }
  /** Who holds each forward leg (pid + role), from the manager's markers. */
  holders?: string[]
  inspected?: { uname?: string; glibc?: string }
}

interface InstanceRow {
  id: string
  host: string
  user?: string
  port: number
  instancePort: number
  localPort: number
  appVersion: string
  name?: string
  enginePath?: string
  engineVersion?: string
  reconnect?: boolean
  restoreOnStart?: boolean
  sshAuth?: 'key' | 'password'
  /** Key quick-pick: an explicit identity for key auth. sshAlias wins (dialing
   *  goes through the alias); the edit form echoes the pick back. */
  sshKeyPath?: string
  sshAlias?: string
  provision?: 'push' | 'reuse'
  egress?: 'auto' | 'relay' | 'direct'
  bind?: 'loopback' | 'lan'
  /** enabled / hasSshPassword / hasUiPassword are server-side-only fields and
   *  stay out of the row type (zero render references); `enabled` is produced
   *  by CLI `remote set --enabled`. */
  /** The most recently observed running version + time — powers the "was
   *  online" hint (cold-state recognition). */
  observed?: { app?: string; at?: number; auth?: { sync: 'match' | 'drift' | 'unknown'; at: number } }
  status: InstanceStatus | null
}

interface PlanDetail {
  reachable: boolean
  sshError?: string
  inspected?: { uname?: string; glibc?: string; home?: string; ips?: string[] }
  instancePort?: number
  runtime?: string
  app?: string
  engine?: { path: string; version: string }
  engineError?: string
  engineCandidates: Array<{ path: string; raw: string }>
  actions: string[]
  url: string
  egress?: { mode: string; relay: boolean; reason: string; probe?: string }
  provision?: 'push' | 'reuse'
  bind?: 'loopback' | 'lan'
  tier?: string
  peerPort?: 'open' | 'closed' | 'unknown'
  /** The running instance's self-reported version (plan probes it too). */
  liveApp?: string
  /** The newest pack published on the channel (upgrade candidate); honestly
   *  reports failure when it cannot be looked up. */
  latestPack?: { version: string } | { error: string }
  /** Credential-drift verdict (plan probes it; a drift lights the badge). */
  auth?: { sync: 'match' | 'drift' | 'unknown'; reason?: string; at: number }
}

interface Defaults {
  localPort: number
  instancePort: number
  appVersion: string
  latestPack?: { version?: string; error?: string }
  /** Engine channel latest (npm dist-tags.latest); honestly reports failure. */
  engineLatest?: { version?: string; error?: string }
  enginePin: string
  nodeRuntime: string
  taken: number[]
}

/** Key quick-pick candidates (metadata rows from the service `sshidentities`
 *  op; key contents never reach the panel). `recent` marks entries the service
 *  saw used recently — the panel annotates them with a locale suffix. */
interface SshIdentityCandidate {
  kind: 'key' | 'alias'
  value: string
  label: string
  hasPub?: boolean
  recent?: boolean
  hostName?: string
  /** kind=alias: an explicit `Port` from the alias block (integer 1-65535;
   *  absent = ssh's default 22, which the rows must not fake). */
  port?: number
  user?: string
  identityFile?: string
  identitiesOnly?: boolean
}

interface SshIdentityList {
  candidates: SshIdentityCandidate[]
  error?: string
}

/** The lazy `ssh -G` correction for the selected alias (service-side probe;
 *  the answer refines the linked host/user/port fields — dialing itself stays
 *  alias-driven). Structurally keyless: `-G` reports default identity files
 *  even for aliases configured without one, so a key path can only come from
 *  the static parse. */
interface SshAliasResolution {
  alias: string
  source: 'ssh-g' | 'static'
  host?: string
  port?: number
  user?: string
}

/** Reply shape of `sshidentities` with a `resolve` payload. */
interface SshAliasResolveReply {
  resolution?: SshAliasResolution
}

interface PairLink {
  ok: boolean
  detail: string
  link?: string
  expiresAt?: string
  url?: string
  /** A named LAN address may lack sudo at generation time: true = the panel
   *  collects a password once and retries (never stored). */
  needsSudo?: boolean
  backend?: 'firewalld' | 'ufw' | 'none' | 'unknown'
}

/** Address-menu data for the pairing section: every peer address + a
 *  controller-side reachability probe per address + firewall truth.
 *  Menu only — which address to use is the user's button, never an automatic
 *  decision made here. */
interface LanInfo {
  ok: boolean
  detail?: string
  port?: number
  bind?: 'loopback' | 'lan'
  addresses?: string[]
  reachable?: Record<string, boolean>
  firewall?: { backend: 'firewalld' | 'ufw' | 'none' | 'unknown'; portOpen: 'open' | 'closed' | 'unknown'; sudo: 'nopasswd' | 'needed' }
}

/** Reply for closing the LAN port: the same needsSudo handshake as the pairing
 *  link (password used once, then discarded). */
interface LanCloseReply {
  ok: boolean
  detail: string
  needsSudo?: boolean
  backend?: 'firewalld' | 'ufw' | 'none' | 'unknown'
  changed?: boolean
}

/** Config diff between the controller and the remote machine + what one sync
 *  would do (the same plan the apply path uses). */
interface ConfigDiff {
  localDir: string
  add: string[]
  change: string[]
  same: string[]
  peerOnly: string[]
  unknown: string[]
  auth: { local: boolean; peer: boolean }
  /** The ignore table this diff applied (same rules for push/pull/CLI). */
  ignore: { patterns: string[]; filtered: number }
  /** The per-entry sync scope surface: the whitelist entry names the "Sync
   *  scope" card configures (always the existing entry set) + this record's
   *  current scope (entry name → direction; absent = both ways). */
  syncEntries?: string[]
  syncScope?: Record<string, string>
  plan: {
    basename: string
    configChanged: boolean
    files: string[]
    deletes: string[]
    keyDeletes: { requested: string[]; removed: string[] }
    keyDeleteCandidates: Array<{ collection: string; key: string }>
    droppedManagedKeys: string[]
    secretsReplaced: Array<{ path: string; env: string }>
    baseUrlRewrites: Array<{ provider: string; from?: string; to: string }>
    commentsWillBeLost?: boolean
    shadowed: string[]
    notes: string[]
  }
  peerError?: string
}

/** Remote guest extension record (GET /api/guests shape, only known fields). */
interface RemoteGuest {
  id: string
  name?: string
  version?: string
  enabled?: boolean
  path?: string
  capabilities?: { requested?: string[]; granted?: string[] }
}

interface ExtensionListEntry {
  id: string
  name: string
  version: string
  source: string
  path: string
  grants: string[]
  defaultSelected: boolean
  remote?: RemoteGuest
  remoteGrants: string[]
  disabled: boolean
  state: 'absent' | 'installed' | 'differs' | 'unknown'
}

interface ExtensionsListOutcome {
  ok: boolean
  entries: ExtensionListEntry[]
  notes: string[]
  detail?: string
}

interface ExtensionSyncOutcome {
  ok: boolean
  detail: string
  notes: string[]
  results: Array<{ id: string; version: string; action: 'installed' | 'updated' | 'unchanged' | 'failed' | 'dry-run' | 'skipped'; detail?: string }>
}

const PREFS_FILES = ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'] as const
type PrefsCarryFile = (typeof PREFS_FILES)[number]

interface PrefsFilePlan {
  file: PrefsCarryFile
  local: boolean
  remote: boolean
  state: 'new' | 'same' | 'changed' | 'merged' | 'missing-local' | 'unknown'
  detail?: string
  settings?: { changed: number; added: number; keptRemote: number }
}

interface PrefsInfoOutcome {
  ok: boolean
  detail?: string
  files: PrefsFilePlan[]
  notes: string[]
}

interface PrefsSyncOutcome {
  ok: boolean
  detail: string
  wrote: PrefsCarryFile[]
  backup?: string
  plan?: PrefsFilePlan[]
  notes: string[]
}

/** Reply of `ocrc remote prune` (dry-run plan and real run share the shape).
 *  `wouldRemove` is the deletion plan: the dry-run populates it with the slots
 *  a real run would delete (`removed` stays empty — nothing was deleted); a
 *  real run mirrors the actually-deleted set there, so the popups always
 *  itemize consent from one field. */
interface PruneOutcome {
  ok: boolean
  removed: string[]
  wouldRemove: string[]
  kept: string[]
  dryRun?: boolean
  detail: string
}

/** The delete job's structured verdict (top-level ok is true whenever the
 *  record was removed — sub-outcomes never paint a dishonest red banner for a
 *  removal that did happen). The human line is composed client-side. */
interface DeleteVerdict {
  ok: boolean
  record: 'removed'
  stopped: { ok: boolean; detail: string }
  cleanup?: { ok: boolean; removed: string[]; kept: string[]; verified: boolean; detail: string }
}

/** Byte-weighted transfer progress, exactly the service's wire shape (the
 *  panel renders what the poll carried — never interpolates). */
interface JobProgress {
  sent: number
  total: number | null
  steps: Array<{ key: string; sent: number; total: number | null }>
}

/** The open (still-counting) segment of a job's progress: the last step whose
 *  transfer has not reached its total yet. Closed segments freeze at
 *  sent=total; a null total (tar pushes) never produces a percent. */
function activeProgressSegment(progress: JobProgress | undefined, activeStepKey: string | undefined): { key: string; sent: number; total: number } | undefined {
  if (!progress || activeStepKey === undefined) return undefined
  const seg = progress.steps.find((s) => s.key === activeStepKey)
  if (!seg || seg.total === null || seg.total <= 0) return undefined
  return { key: seg.key, sent: Math.min(seg.sent, seg.total), total: seg.total }
}

/** Extension checkbox map after a list read: previous choices stick, new ids
 *  take their default, ids that disappeared are dropped. */
function mergeSelected(prev: Record<string, boolean> | undefined, list: ExtensionsListOutcome): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const entry of list.entries) out[entry.id] = prev?.[entry.id] ?? entry.defaultSelected
  return out
}

/** Preference checkbox map after a plan read: previous choices stick, new
 *  files default to "present locally". */
function mergePrefsSelected(prev: Partial<Record<PrefsCarryFile, boolean>> | undefined, info: PrefsInfoOutcome): Record<PrefsCarryFile, boolean> {
  const byFile = new Map(info.files.map((plan) => [plan.file, plan]))
  const out = {} as Record<PrefsCarryFile, boolean>
  for (const file of PREFS_FILES) out[file] = prev?.[file] ?? byFile.get(file)?.local ?? false
  return out
}

/** The form IS the install input; every other value is derived and stays out
 *  of it. */
interface FormState {
  id?: string
  name: string
  host: string
  user: string
  port: string
  sshAuth: 'key' | 'password'
  sshPassword: string
  /** Key quick-pick: an explicit identity for key auth. sshAlias = a
   *  ~/.ssh/config alias (dialing goes through the alias; while it is linked
   *  the host/user/port/key-path fields mirror what the alias dials, and a
   *  hand edit of any of them unlinks); sshKeyPath = a local private key
   *  path. Mutually exclusive; both empty = the current default identity. */
  sshKeyPath: string
  sshAlias: string
  provision: 'push' | 'reuse'
  egress: 'auto' | 'relay' | 'direct'
  bind: 'loopback' | 'lan'
  instancePort: string
  localPort: string
  reconnect: boolean
  restoreOnStart: boolean
}

const EMPTY_FORM: FormState = {
  name: '', host: '', user: '', port: '22',
  sshAuth: 'key', sshPassword: '',
  sshKeyPath: '', sshAlias: '',
  provision: 'push', egress: 'auto', bind: 'loopback',
  instancePort: '2610', localPort: '4610',
  reconnect: true, restoreOnStart: true,
}

/** The remote machine keeps two logs (our serve redirect + the instance's own). */
interface PeerLogs {
  ok: boolean
  error?: string
  instance: string[]
  app: string[]
  paths: { instance: string; app: string }
}

/** Console state: everything observed (job poll logTail + state transitions
 *  read between polls). */
interface ConsoleState {
  id: string
  label: string
  jobId: string
  startedAt: number
  lines: string[]
  /** Observed state transitions (checking → installing → …); { at } is when
   *  each was observed. */
  phases: Array<{ text: string; at: number }>
  /** Install sub-step progress (apply jobs): the service seeds the expected
   *  list from record facts and flips states on real manager events — the
   *  panel only renders what the poll carried, never interpolates. */
  steps?: { mode: 'push' | 'reuse'; items: Array<{ key: string; state: 'pending' | 'active' | 'done' | 'failed' }> }
  /** Byte-weighted transfer progress (absent until the first transfer starts;
   *  `total: null` = tar pushes with no known denominator — bytes render, no
   *  percent anywhere). */
  progress?: JobProgress
  phase: 'running' | 'done' | 'error'
  ok?: boolean
  summary?: string
  /** Collapses into a result chip 3s after success; the chip reopens the full
   *  console. */
  chip: boolean
}

const clockOf = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false })

/** The "running · Ns" stopwatch — one convention shared by the console and the
 *  minimal progress line shown after collapse. */
function elapsedLabel(from: number): string {
  const s = Math.max(0, Math.round((Date.now() - from) / 1000))
  return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`
}

/** Localize timestamps — nobody reads raw ISO UTC; convert to the local zone.
 *  Unparseable input renders as-is (never overwrite a real value with a made-up
 *  "unknown"). */
function dateTimeOf(iso: string): string {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? iso : new Date(at).toLocaleString([], { hour12: false })
}

/** Install step label: key → localized text, split by the job's install mode
 *  (push installs push bytes; reuse-install only checks — the label must not
 *  claim a push that did not happen). */
function applyStepLabel(key: string, mode: 'push' | 'reuse', words: Wordlist): string {
  if (key === 'probe') return words.applyStepProbe
  if (key === 'runtime') return mode === 'reuse' ? words.applyStepCheckRuntime : words.applyStepPushRuntime
  if (key === 'engine') return mode === 'reuse' ? words.applyStepVerifyEngine : words.applyStepInstallEngine
  if (key === 'app') return mode === 'reuse' ? words.applyStepCheckApp : words.applyStepPushApp
  if (key === 'components') return words.applyStepComponents
  return key
}

/** Masking for pairing links / UI passwords (plaintext on screen = one
 *  screenshot away from a leak). By default the scheme is kept (so the reader
 *  can tell what kind of link it is) plus a "reveal" hint; `{ scheme: false }`
 *  renders a plain dot string with no suffix (the suffix sentence would
 *  duplicate the Show toggle the password card already has). */
function maskSecret(value: string, words: Wordlist, opts?: { scheme?: boolean }): string {
  if (opts?.scheme === false) return '••••••••••••••••'
  const scheme = /^openchamber:\/\/[a-z]+/.exec(value)?.[0]
  return `${scheme ?? '••••••••'} ${words.maskLinkSuffix}`
}

/**
 * One fact per row — the host's `.oc-sdk-row` row grammar (lead = a 64px
 * fixed-width muted label / main = value + secondary line / meta = a tabular
 * readout on the right); all styling comes from the kit-injected UI_CSS, this
 * component only owns structure. `tone` puts a status icon at the row start
 * (✓ / ✗ / ⚠, Remixicon paths); without a tone there is no icon.
 */
function Row(props: {
  lead: string
  title: ReactNode
  sub?: ReactNode
  meta?: ReactNode
  /** Optional trailing control (e.g. in-row Upgrade button inside Details). */
  action?: ReactNode
  /** `info` = an informational hint row (e.g. "upgradable to X" in the
   *  details) — no status icon, never blends with the ok/warn/err verdict
   *  voices. */
  tone?: 'ok' | 'warn' | 'err' | 'info'
  mono?: boolean
  titleAttr?: string
}) {
  const tone = props.tone
  const icon = tone === 'ok' ? <KitIcon name="check" size={12} />
    : tone === 'warn' ? <KitIcon name="warn" size={12} />
      : tone === 'err' ? <KitIcon name="close" size={12} /> : null
  const toneClass = tone === 'ok' ? 'oc-ok' : tone === 'warn' ? 'oc-warn' : tone === 'err' ? 'oc-err' : 'oc-info'
  return (
    <div className="oc-sdk-row oc-row-wrap">
      {icon ? <span className={`oc-icon ${toneClass}`}>{icon}</span> : null}
      <span className="oc-sdk-row-lead" title={props.lead}>{props.lead}</span>
      <span className="oc-sdk-row-main">
        <span className="oc-sdk-row-title" title={props.titleAttr ?? (typeof props.title === 'string' ? props.title : undefined)}>
          {props.mono ? <span className="oc-sdk-mono">{props.title}</span> : props.title}
        </span>
        {props.sub ? <span className="oc-sdk-row-sub" title={typeof props.sub === 'string' ? props.sub : undefined}>{props.sub}</span> : null}
      </span>
      {props.meta ? <span className="oc-sdk-row-meta">{props.meta}</span> : null}
      {props.action ? <span className="oc-row-action">{props.action}</span> : null}
    </div>
  )
}

/**
 * Mutually exclusive reason copy for writes on the same card (a disabled
 * control always carries a reason title). A busy value is the run label
 * (`op:${id}`); strip the id and map the prefix to one human phrase; an
 * unknown op renders as-is, never invented.
 */
const WRITE_BUSY_WORDS: Record<string, (w: Wordlist) => string> = {
  up: (w) => w.busyUp, down: (w) => w.busyDown, upgrade: (w) => w.busyUpgrade, apply: (w) => w.busyApply, delete: (w) => w.busyDelete,
  syncconfig: (w) => w.busySyncConfig, dryrun: (w) => w.busyDryRun, pullfiles: (w) => w.busyPullFiles, pulldry: (w) => w.busyPullDry,
  syncauth: (w) => w.busySyncAuth, lanclose: (w) => w.busyLanClose, pairlink: (w) => w.busyPairlink,
  // paircard (openPairing) sends the pairlink write job directly for loopback —
  // it must join the write mutex too, otherwise the other write buttons on the
  // card stay enabled while it runs and a re-entry would overwrite the busy
  // slot with scope=row.id, releasing the running job's lock early.
  paircard: (w) => w.busyPaircard,
  // ignoreadd/ignoreremove are writes (the service-side store.update persists
  // ignorePaths and configdiff re-reads it) — their entries disable under the
  // write lock as well, so they cannot re-enter while another write job runs
  // and wipe that job's error when it finishes.
  ignore: (w) => w.busyIgnoreAdd, unignore: (w) => w.busyIgnoreRemove,
  // The scope card's save/reset is a patch (a store write; configdiff is not
  // re-read — the reply's scope lands in card state directly), so it joins the
  // write lock like every other store write.
  scope: (w) => w.busyScope,
  extsync: (w) => w.busyExtSync, prefsync: (w) => w.busyPrefs,
  // prune (the real run — the dry-run preparation read labels itself
  // `cleanupprobe`, deliberately absent here so popup reads stay lock-exempt).
  prune: (w) => w.busyPrune,
  patch: (w) => w.busyPatch, save: (w) => w.busySave,
}
function busyReason(key: string | undefined, locale: UiLocale): string {
  if (!key) return ''
  const head = key.includes(':') ? key.slice(0, key.indexOf(':')) : key
  const fn = WRITE_BUSY_WORDS[head]
  return fn ? fn(wordlist(locale)) : head
}

/**
 * **All attached-card state for one server** (the ownership model): keyed by
 * server id, machines never affect each other. These 15 states used to be
 * global singletons (`xxxFor: { id } | null`) only assigned to a row by render
 * gates — three real defects: same-kind cards silently migrated across
 * machines; removing a server left its cards behind (re-adding the same id
 * resurrected old data); collapsing did not clear sub-state (tree checks /
 * pullArmed / sudoPw lingered). Ownership fixes all three at once: keys live
 * and die with the server.
 */
type DialogKind =
  | 'config'
  | 'extensions'
  | 'prefs'
  | 'upgrade'
  | 'upgrade-engine'
  | 'install'
  | 'remove'
  | 'cleanup'

function bumpSeq(ref: { current: Record<string, number> }, id: string): number {
  const next = (ref.current[id] ?? 0) + 1
  ref.current[id] = next
  return next
}

interface ServerCards {
  /** Check result (read-only) — `gen` = the action generation: when an action
   *  re-opens the card the SubCard remounts by key, so a collapsed state never
   *  swallows the freshly entered anchor text; content refreshes (configdiff
   *  re-read / log polling) keep the old gen — no remount, no collapsed-state
   *  reset. */
  plan?: { reply: PlanDetail; gen: number }
  /** Single modal slot per card (panel-wide single-dialog exclusivity enforced
   *  in openDialog so stacking two modals is structurally impossible). */
  dialog?: DialogKind
  /** Load/refresh error for the Config diff dialog (swallowed out of run() so
   *  card-scoped error and in-dialog error never duplicate). */
  configError?: string
  /** The remove popup's optional remote-cleanup rider (checked state + the
   *  lazy victims probe). `probe: 'idle'` = not fetched yet (toggle-on starts
   *  the ctx-less dry-run once); 'failed' disables the checkbox. */
  removeCleanup?: { checked: boolean; probe: 'idle' | 'running' | 'done' | 'failed'; plan?: PruneOutcome }
  /** The standalone cleanup popup: the preparation read (ctx-less prune
   *  dry-run) lands in `plan`; a failure lands in `failed` (the popup's own
   *  banner + Retry — the popup never closes itself on failure). */
  cleanup?: { plan?: PruneOutcome; failed?: string }
  /** Extensions-sync gate verdict (destructive plans or safe plan landing
   *  under a held write lock): the click-time snapshot of BOTH dimensions
   *  (ids + carryGrants) plus the gate's fresh plan. Confirm runs exactly this
   *  snapshot; Cancel disarms in-place while keeping the dialog open. */
  extConfirm?: { ids: string[]; carryGrants: boolean; plan: ExtensionSyncOutcome; lockBlocked?: boolean }
  /** Preferences-carry gate verdict (destructive plans or safe plan landing
   *  under a held write lock): the click-time files snapshot + the gate's
   *  fresh plan. */
  prefsConfirm?: { files: PrefsCarryFile[]; plan: PrefsSyncOutcome; lockBlocked?: boolean }
  pair?: { reply: PairLink; gen: number }
  lan?: { info: LanInfo }
  lanClose?: { reply?: LanCloseReply; gen: number }
  secret?: { url: string; uiPassword: string; gen: number }
  /** Masking default state: UI password / pairing link start masked, "Show"
   *  reveals the full value. "Collapse = fold with summary" no longer clears
   *  the card — the mask reset moved to the SubCard onOpenChange(false)
   *  callback (see each SubCard's callback); re-running the action (gen
   *  remount) still resets it. */
  secretShown?: boolean
  linkShown?: boolean
  config?: { diff: ConfigDiff; gen: number }
  syncResult?: string
  /** OpenChamber extensions card (unconditional; `list` stays undefined until
   *  the user presses Refresh — no automatic ssh on mount). `gen` remounts only
   *  on the first load; later refreshes keep it so a collapsed state sticks. */
  ext?: { gen: number; list?: ExtensionsListOutcome; selected: Record<string, boolean>; carryGrants: boolean; result?: string }
  /** OpenChamber preferences carry card (same unconditional/no-auto-ssh rule). */
  prefs?: { gen: number; info?: PrefsInfoOutcome; selected: Record<PrefsCarryFile, boolean>; result?: string }
  /** The active tab of the logs card: owned by the card name, dies with it
   *  (reopening returns to the default tab). */
  logsTab?: string
  /** This card's most recent failed "start" (direct failure or job failure).
   *  The hint and the primary action's disabled reason read this same fact, so
   *  a failure never leaves the old observed state behind. A successful
   *  start/stop/check/install/upgrade clears it. */
  lastFail?: { op: 'up'; label: string; message: string }
  /** The head refresh's live-probe verdict for this card: pass (with the
   *  check time) or failure with the manager's own reason text. One probe per
   *  refresh click; never set by the background light poll (that stays
   *  silent). */
  check?: { ok: boolean; neutral?: boolean; detail: string; at: string }
  /** The start-consent card (the needsConsent handshake): when up is missing
   *  pieces the bridge answers needsConsent + an actions list (zero writes);
   *  the panel shows the list and waits for explicit confirmation — the
   *  confirmed retry re-sends up with confirm:true, cancel clears the card.
   *  Never auto-retried. Not lastFail: nothing was written, so the start
   *  button must not be locked as "last start failed". */
  upConsent?: { actions: string[]; detail?: string }
  /** The "keep old version slot" switch inside the upgrade confirmation (the
   *  panel equivalent of CLI --keep-old). Default off = the old slot is swept
   *  automatically after a successful upgrade (same convention as the CLI
   *  default); reset when the block opens. */
  upgradeKeepOld?: boolean
  /** Interaction state of the diff tree: owned by the config card, dies with it
   *  (reset on next open). */
  tree: {
    checkedDeletes: Record<string, boolean>
    checkedPush: Record<string, boolean>
    directions: Record<string, boolean>
    checkedPull: Record<string, boolean>
    cfgExpanded: Record<string, boolean>
    pullArmed: boolean
  }
  /** Logs card: `open` = SubCard expanded (collapsing does not clear the
   *  card). The 5s peerlog poll is a real ssh to the peer — run only while
   *  expanded (keeps the existing "collapsed = paused" economy). */
  logs?: { lines: string[]; peer?: PeerLogs; gen: number; open: boolean }
  /** The sudo password lives in memory only (this machine's state), used once
   *  per request and discarded. */
  sudoPw?: string
  sudoRetryAddr?: string
  /** Operation console (previously a global singleton) — parallel operations
   *  each get their own; keys are the ownership, no id stored. */
  console?: Omit<ConsoleState, 'id'>
}

const EMPTY_TREE = { checkedDeletes: {}, checkedPush: {}, directions: {}, checkedPull: {}, cfgExpanded: {}, pullArmed: false }
const EMPTY_CARDS: ServerCards = { tree: EMPTY_TREE }

/**
 * One region of the diff tree (direction-A table form): one row per node,
 * columns = ☑+path | kind | action. Typography aligned with the official
 * ChangesTreeRows.tsx (git-tracked tree rows): row text at meta 12.5 sans
 * (typography-meta), directory names muted and not bold (official directory
 * row), tree rows are not monospace (official mono only inside code blocks);
 * ☑ + path form one clickable unit (the KitCheck label is the path — both the
 * accessible name and existing tests that find checkboxes by name rely on
 * it); a directory row = collapse caret + a gray "N files" note
 * (micro/tabular); checks cascade (a checked directory = its whole subtree).
 * "Different on the two sides" region: the action column is a segmented
 * control "push over | pull back" (the former push/pull ghost buttons,
 * semantics/cascade unchanged); "only on the remote machine" region: the
 * action column is a segmented control "pull only | delete" (the former
 * pull-check + delete-check collapsed into ☑+segment — ☑ = included by the
 * current segment, flipping the segment rewrites the corresponding flag, the
 * two flags are mutually exclusive; downstream minCover/checkedDeletes
 * consumption unchanged). The ignore button follows the official ActionLane
 * shape (row end, muted, visible on hover/focus).
 * Default expansion: <50 files expands one level, otherwise all collapsed.
 * Indentation uses rem (1rem = the guest root font size, scaling with the
 * host UI font size — raw inline px is forbidden by the gate), applied on
 * .oc-diff-path so the kind/action columns stay aligned across wrapped rows.
 * Pure display + callbacks — tree semantics live in shared/file-tree.ts,
 * which has its own unit tests.
 */
/** Last path segment of a key path (Windows and POSIX separators alike) — the
 *  summary names the key briefly, the full path stays in the record field. */
function sshKeyBasename(path: string): string {
  return path.split(/[\\/]+/).pop() || path
}

/** The port an alias display may show. Explicitness rule (per the studied
 *  reference): only a port the config explicitly carries joins `host:port` —
 *  a `ssh -G` default (22) without static confirmation must not fake it. A
 *  non-22 `-G` answer, though, can only have come from somewhere in the
 *  config (Include / Match chains the static parse cannot see) → shown. */
function displayPort(c: SshIdentityCandidate, r: SshAliasResolution | null): number | undefined {
  if (c.port !== undefined) return c.port
  if (r && r.source === 'ssh-g' && r.port !== undefined && r.port !== 22) return r.port
  return undefined
}

/** `user@host:port` head for an alias row / summary, -G corrected when the
 *  resolution is for this alias. */
function aliasHeadText(c: SshIdentityCandidate, r: SshAliasResolution | null): string {
  const host = (r?.host || c.hostName || c.value).trim()
  const user = (r?.user || c.user || '').trim()
  const port = displayPort(c, r)
  return `${user ? `${user}@` : ''}${host}${port !== undefined ? `:${String(port)}` : ''}`
}

/**
 * Key quick-pick: candidates = local private keys + ~/.ssh/config aliases +
 * recently used paths (the op merges from existing instance records). Control
 * shape follows the global option principle: **≤5 candidates** render as a
 * button group (visible controls), **>5** as a compact scrollable list;
 * **typing a path by hand is first-class** — the input is always present and
 * candidates merely accelerate filling it; a key may live at any path outside
 * ~/.ssh. Alias candidates carry their own detail line.
 *
 * Alias selection (0.27.6 linked-fields semantics): picking an alias writes
 * what it dials straight into the form — host/user/port/key path mirror the
 * alias (host falls back to the alias name itself until the lazy `ssh -G`
 * probe refines the fields; the key path comes from the static parse only),
 * while the record keeps dialing through the alias (alias wins at save). The
 * alias-in-force chip sits between the candidates and the path input as two
 * rows: a success-colored check + "Linked to Host X" badge + ✕ reset, then
 * the edit-unlink hint — editing any field unlinks the alias and dials
 * exactly what is filled, and the ✕ resets the whole pick. Clicking the
 * selected alias again deselects it (explicit "default identity"). Lists with
 * more than 8 candidates gain a filter input (match string = alias +
 * user@host:port) and a keyboard-navigable listbox (roving tabindex per the
 * APG: ↑/↓ move focus, Home/End jump, Enter/Space pick, Tab exits normally,
 * the filter's ↓/↑ hand off into the list); the empty states split honestly
 * between "no config Host entries" and "read failed". The selected listbox
 * row carries an info-colored leading check so selection keeps a colored
 * affordance on top of the host's selection fill.
 */
function SshKeyPick(props: {
  list: SshIdentityList | null
  words: Wordlist
  valuePath: string
  valueAlias: string
  /** The lazy `-G` correction for the currently selected alias (null while
   *  the probe is in flight or absent). */
  resolved: SshAliasResolution | null
  onPick: (pick: { keyPath?: string; alias?: string }) => void
  /** Hand edits of the key-path field: unlink-on-edit, exactly like the
   *  other linked fields (host / user / port). */
  onEditPath: (v: string) => void
  /** The badge ✕: reset the whole pick (the parent undoes what the landing
   *  wrote — alias, key path, prefilled host/user, a written port). */
  onResetPick: () => void
}) {
  const words = props.words
  const candidates = props.list?.candidates ?? []
  const aliasCandidates = candidates.filter((c) => c.kind === 'alias')
  const asList = candidates.length > 5
  // Searchable past 8 candidates (the studied reference's threshold): the
  // match string is the alias plus its user@host:port head (keys match on
  // label + path).
  const filterable = candidates.length > 8
  const [filter, setFilter] = useState('')
  const needle = filter.trim().toLowerCase()
  const searchOf = (c: SshIdentityCandidate): string =>
    c.kind === 'alias'
      ? `${c.value} ${aliasHeadText(c, c.value === props.valueAlias ? props.resolved : null)}`.toLowerCase()
      : `${c.label} ${c.value}`.toLowerCase()
  const shown = filterable && needle ? candidates.filter((c) => searchOf(c).includes(needle)) : candidates
  // Roving tabindex over the listbox options (APG): exactly one option is
  // tabbable (the roving one), arrow keys move DOM focus, Home/End jump.
  // Enter/Space activate the focused option button natively; Tab exits the
  // widget normally (WCAG 2.1.2 — no focus pull-back) and re-entry lands on
  // the roving option, which persists across renders. The index clamps to the
  // current `shown` length: a filter edit shrinks the list under the focus,
  // and a stale index must not park the tab stop outside the list.
  const [rovingIdx, setRovingIdx] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  const roving = shown.length === 0 ? 0 : Math.min(rovingIdx, shown.length - 1)
  const optionAt = (idx: number): HTMLButtonElement | null =>
    listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[idx] ?? null
  const moveFocus = (idx: number) => {
    const next = Math.max(0, Math.min(idx, shown.length - 1))
    setRovingIdx(next)
    optionAt(next)?.focus()
  }
  // Enter/Space are handled explicitly (and prevented) so activation fires
  // exactly once — the native button keyup click would double-toggle the
  // pick on top of the keydown handler.
  const onOptionKeyDown = (e: ReactKeyboardEvent, idx: number) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveFocus(roving + 1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocus(roving - 1) }
    else if (e.key === 'Home') { e.preventDefault(); moveFocus(0) }
    else if (e.key === 'End') { e.preventDefault(); moveFocus(shown.length - 1) }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(shown[idx]) }
  }
  // The filter → list handoff is the primary flow (the list renders exactly
  // when the filter exists): ↓ enters at the first option, ↑ at the last.
  const onFilterKeyDown = (e: ReactKeyboardEvent) => {
    if (shown.length === 0) return
    if (e.key === 'ArrowDown') { e.preventDefault(); moveFocus(0) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocus(shown.length - 1) }
  }
  const pick = (c: SshIdentityCandidate) => {
    if (c.kind !== 'alias') return props.onPick({ keyPath: c.value, alias: '' })
    // Clicking the selected alias again deselects it (explicit "default
    // identity" — the only kind of off-switch an aria-pressed control has).
    props.onPick(props.valueAlias === c.value ? { keyPath: '', alias: '' } : { keyPath: '', alias: c.value })
  }
  const isOn = (c: SshIdentityCandidate) =>
    c.kind === 'alias' ? props.valueAlias === c.value : !props.valueAlias && props.valuePath === c.value
  const label = (c: SshIdentityCandidate): string => (c.recent ? words.keyRecentSuffix(c.label) : c.label)
  const resolvedFor = (c: SshIdentityCandidate): SshAliasResolution | null =>
    c.kind === 'alias' && c.value === props.valueAlias ? props.resolved : null
  const detail = (c: SshIdentityCandidate): string =>
    c.kind === 'alias'
      ? [
          aliasHeadText(c, resolvedFor(c)),
          c.identityFile ? sshKeyBasename(c.identityFile) : undefined,
          c.identitiesOnly ? 'IdentitiesOnly' : undefined,
        ].filter(Boolean).join(' · ')
      : c.value
  return (
    <div className="oc-keypick">
      {props.list === null ? <div className="oc-xs oc-muted">{words.sshIdLoading}</div> : null}
      {props.list?.error ? <div className="oc-xs oc-muted">{props.list.error}</div> : null}
      {props.list !== null && !props.list.error && candidates.length === 0 ? (
        <div className="oc-xs oc-muted">{words.sshIdEmpty}</div>
      ) : null}
      {props.list !== null && !props.list.error && candidates.length > 0 && aliasCandidates.length === 0 ? (
        <div className="oc-xs oc-muted">{words.sshAliasNone}</div>
      ) : null}
      {filterable ? (
        <input
          className="oc-keyfilter"
          value={filter}
          placeholder={words.sshIdFilterPlaceholder}
          aria-label={words.sshIdFilterLabel}
          onKeyDown={onFilterKeyDown}
          onChange={(e) => setFilter(e.target.value)}
        />
      ) : null}
      {filterable && needle && shown.length === 0 ? (
        <div className="oc-xs oc-muted">{words.sshFilterEmpty}</div>
      ) : null}
      {!filterable && shown.length > 0 && shown.length <= 5 ? (
        <div className="oc-row oc-chip-row oc-keychips">
          {shown.map((c) => (
            <button
              key={`${c.kind}:${c.value}`}
              type="button"
              className="oc-keychip"
              data-on={isOn(c) ? 'true' : 'false'}
              aria-pressed={isOn(c)}
              title={detail(c) || c.value}
              onClick={() => pick(c)}
            >
              {label(c)}
            </button>
          ))}
        </div>
      ) : null}
      {asList && shown.length > 0 ? (
        <div ref={listRef} className="oc-keylist" role="listbox" aria-label={words.sshIdListLabel}>
          {shown.map((c, i) => (
            <button
              key={`${c.kind}:${c.value}`}
              type="button"
              className="oc-keyitem"
              data-on={isOn(c) ? 'true' : 'false'}
              role="option"
              aria-selected={isOn(c)}
              tabIndex={i === roving ? 0 : -1}
              title={detail(c) || c.value}
              onClick={() => { setRovingIdx(i); pick(c) }}
              onFocus={() => setRovingIdx(i)}
              onKeyDown={(e) => onOptionKeyDown(e, i)}
            >
              <span className="oc-keyitem-head">
                {isOn(c) ? (
                  <span className="oc-keyitem-check">
                    <KitIcon name="check" size={12} />
                  </span>
                ) : null}
                <span className="oc-truncate">{label(c)}</span>
              </span>
              <span className="oc-xs oc-muted oc-truncate">{detail(c) || c.value}</span>
            </button>
          ))}
        </div>
      ) : null}
      {/* Hand-typed path (first-class, always present): shows the full path of
          the selected candidate; editing it directly = pointing at any path
          (outside ~/.ssh too). With an alias linked the field mirrors the
          alias's IdentityFile, and any hand edit here unlinks — the chip's
          hint row says so. */}
      <div className="oc-keypath">
        {props.valueAlias ? (
          <div className="oc-keyalias" data-testid="alias-active">
            {/* Row 1: success check + "Linked to Host X" badge + ✕ reset (the
                reset undoes everything the pick wrote). */}
            <div className="oc-keyalias-row">
              <span className="oc-keyalias-check">
                <KitIcon name="check" size={12} />
              </span>
              <span className="oc-keyalias-name">{words.sshAliasBadge(props.valueAlias)}</span>
              <button
                type="button"
                className="oc-keyalias-x"
                aria-label={words.sshAliasUnlink}
                title={words.sshAliasUnlink}
                onClick={props.onResetPick}
              >
                <KitIcon name="close" size={10} />
              </button>
            </div>
            {/* Row 2: the edit-unlink hint — editing any field unlinks and
                dials exactly what is filled. */}
            <div className="oc-keyalias-row">
              <span className="oc-keyalias-hint">{words.sshAliasEditHint}</span>
            </div>
          </div>
        ) : null}
        <KitField
          label={words.sshKeyPathLabel}
          value={props.valuePath}
          mono
          onChange={(v) => props.onEditPath(v)}
          placeholder={words.sshKeyPathPlaceholder}
          helper={props.valueAlias ? undefined : words.sshKeyPathAliasHelper}
        />
      </div>
    </div>
  )
}

/** Inline segmented control (xs): two mutually exclusive segments (real radios,
 *  natively grouped by name); on = second segment selected. DiffTree names the
 *  group with useId per region — cards never steal each other's selection. */function rowSegmented(props: {
  label: string
  name: string
  on: boolean
  labels: [string, string]
  onFlip: (second: boolean) => void
}) {
  return (
    <span className="oc-seg-track oc-seg-xs" role="radiogroup" aria-label={props.label}>
      <label className="oc-seg-btn" data-on={!props.on ? 'true' : 'false'}>
        <input
          type="radio"
          className="oc-seg-input"
          name={props.name}
          checked={!props.on}
          onChange={() => props.onFlip(false)}
          aria-label={props.labels[0]}
        />
        {props.labels[0]}
      </label>
      <label className="oc-seg-btn" data-on={props.on ? 'true' : 'false'}>
        <input
          type="radio"
          className="oc-seg-input"
          name={props.name}
          checked={props.on}
          onChange={() => props.onFlip(true)}
          aria-label={props.labels[1]}
        />
        {props.labels[1]}
      </label>
    </span>
  )
}

function DiffTree(props: {
  tree: TreeNode
  words: Wordlist
  region: string
  depth: number
  /** Fewer than 50 files total → expand one level below the root. */
  defaultOpen: boolean
  expanded: Record<string, boolean>
  toggleExpanded: (path: string) => void
  overrides: Record<string, boolean>
  defaultOn: boolean
  onCheck: (node: TreeNode, value: boolean) => void
  /** "Different on the two sides" region only: direction (false=push default /
   *  true=pull), leaf granularity. */
  directions?: Record<string, boolean>
  onDirection?: (node: TreeNode, pull: boolean) => void
  /** "Only on the remote machine" region only: action segment (true=pull only /
   *  false=delete). */
  segOf?: (node: TreeNode) => boolean
  onSegment?: (node: TreeNode, pull: boolean) => void
  onIgnore?: (dirPath: string) => void
  /** While the write lock is held the "ignore" entry is disabled with a
   *  reason (ignoreadd is a write). */
  ignoreDisabled?: boolean
  ignoreTitle?: string
}) {
  const words = props.words
  const { tree, depth } = props
  // Radio group name for inline segments (useId isolates each DiffTree
  // instance — without a form, same-name radios group at document level and
  // two cards' tables would steal each other's selection).
  const segName = `${useId()}-${props.region}`
  if (!tree.dir) {
    const pull = props.directions ? props.directions[tree.path] === true : false
    const segPull = props.segOf ? props.segOf(tree) : undefined
    return (
      <div
        className={`oc-diff-row oc-diff-cols-${props.region}`}
        data-danger={segPull === false ? 'true' : undefined}
      >
        <span className="oc-diff-path" style={{ paddingLeft: `${depth}rem` }}>
          {/* The diff tree selects with checkboxes (KitCheck), not switches
              (host plaintext principle: selection stays neutral). */}
          <KitCheck
            label={tree.name}
            checked={props.overrides[tree.path] ?? props.defaultOn}
            onChange={(v) => props.onCheck(tree, v)}
          />
        </span>
        <span className="oc-diff-type">{words.diffTypeFile}</span>
        <span className="oc-diff-ctl">
          {props.onDirection ? rowSegmented({ label: words.segDirectionLabel(tree.name), name: `${segName}-dir`, on: pull, labels: [words.segPush, words.segPull], onFlip: (p) => props.onDirection!(tree, p) }) : null}
          {props.onSegment ? rowSegmented({ label: words.segActionLabel(tree.name), name: `${segName}-seg`, on: segPull === false, labels: [words.segPullOnly, words.segDelete], onFlip: (del) => props.onSegment!(tree, !del) }) : null}
        </span>
      </div>
    )
  }
  // The root ('') is always expanded; everything else follows memory, falling
  // back to defaultOpen (first level only).
  const open = tree.path === '' ? true : props.expanded[`${props.region}:${tree.path}`] ?? (depth < 1 && props.defaultOpen)
  const state = checkState(tree, props.overrides, props.defaultOn)
  const dirPull = props.directions ? checkState(tree, props.directions, false) === 'on' : false
  const dirSeg = props.segOf ? props.segOf(tree) : undefined
  return (
    <div className="oc-col">
      {tree.path !== '' ? (
        <div
          className={`oc-diff-row oc-diff-cols-${props.region}`}
          data-dir="true"
          data-danger={dirSeg === false ? 'true' : undefined}
        >
          <span className="oc-diff-path" style={{ paddingLeft: `${depth - 1}rem` }}>
            <button
              type="button"
              className="oc-tree-caret"
              aria-expanded={open}
              aria-label={words.treeCaretLabel(tree.name)}
              onClick={() => props.toggleExpanded(tree.path)}
            >
              <KitIcon name="chevron" size={12} />
            </button>
            <KitCheck
              label={tree.name}
              checked={state !== 'off'}
              onChange={(v) => props.onCheck(tree, v)}
            />
            <span className="oc-group-count">{words.diffFileCount(tree.count)}</span>
          </span>
          <span className="oc-diff-type">{words.diffTypeDir}</span>
          <span className="oc-diff-ctl">
            {props.onDirection ? rowSegmented({ label: words.segDirectionLabel(tree.name), name: `${segName}-dir`, on: dirPull, labels: [words.segPush, words.segPull], onFlip: (p) => props.onDirection!(tree, p) }) : null}
            {props.onSegment ? rowSegmented({ label: words.segActionLabel(tree.name), name: `${segName}-seg`, on: dirSeg === false, labels: [words.segPullOnly, words.segDelete], onFlip: (del) => props.onSegment!(tree, !del) }) : null}
            {props.onIgnore ? (
              /* Official ActionLane convention: the action button is a muted
                 ghost, revealed on hover/focus (150ms ease-out). */
              <span className="oc-diff-ignore">
                <KitButton
                  size="xs"
                  variant="ghost"
                  label={words.diffIgnore}
                  disabled={props.ignoreDisabled}
                  title={props.ignoreDisabled ? props.ignoreTitle : undefined}
                  onClick={() => props.onIgnore!(tree.path)}
                />
              </span>
            ) : null}
          </span>
        </div>
      ) : null}
      {open ? (
        <div className="oc-col">
          {tree.children.map((c) => (
            <DiffTree key={c.path} {...props} tree={c} depth={tree.path === '' ? 0 : depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Operation console. Pure display + three interactions (collapse / expand logs
 * / copy logs).
 *
 * The console ↔ result-chip swap happens inside a **persistent root** (motion
 * rule 5 of docs/motion-design.md): the component mounts once for the whole
 * console lifetime; chip-ification only switches the content inside the root,
 * replacing the old "unmount console + mount chip" enter/exit pair; the chip
 * mount plays a 150ms fade+rise (.oc-in). The root's data-phase / data-chip
 * exist for the audit's state waits (a failure screenshot must wait for
 * phase==='error' to land, never blind-wait on milliseconds).
 */
function OperationConsole(props: {
  state: ConsoleState
  words: Wordlist
  onCollapse: () => void
  onExpand: () => void
  onCopyLogs: () => void
}) {
  const words = props.words
  const { state } = props
  const [logsOpen, setLogsOpen] = useState(state.phase === 'error')
  // Auto-expand on failure: the console usually mounts while still running;
  // the moment phase flips to error the logs open.
  useEffect(() => { if (state.phase === 'error') setLogsOpen(true) }, [state.phase])
  const [pinned, setPinned] = useState(true)
  const preRef = useRef<HTMLPreElement | null>(null)
  const lastLines = useRef(0)
  // Bottom-follow: auto-scroll only when the user is already at the bottom
  // (≤2px) — reading history upward is never disturbed.
  useLayoutEffect(() => {
    const pre = preRef.current
    if (!pre || !logsOpen) return
    if (pinned && lastLines.current !== state.lines.length) {
      pre.scrollTop = pre.scrollHeight
    }
    lastLines.current = state.lines.length
  }, [state.lines, logsOpen, pinned])

  const elapsed = elapsedLabel(state.startedAt)
  // Byte-weighted readouts (all three surfaces read the same poll-carried
  // state; no separate polling, no interpolation): the segment-scoped percent
  // is exact per transfer and is the ONLY percent the collapsed chip carries;
  // the unclamped aggregate lives in the console head with its basis stated
  // in the label. Unknown totals render bytes + the unknown-total line and no
  // percent anywhere — no fabricated fill, no fake 0%.
  const activeStepKey = state.steps?.items.find((s) => s.state === 'active')?.key
  const seg = activeProgressSegment(state.progress, activeStepKey)
  const segPct = seg ? Math.floor((seg.sent * 100) / seg.total) : undefined
  const segLabel = seg ? applyStepLabel(seg.key, state.steps!.mode, words) : undefined
  const segBar = seg ? Math.min(100, Math.max(0, segPct as number)) / 100 : undefined
  const bytesMb = state.progress ? (state.progress.sent / 1_048_576).toFixed(1) : undefined
  if (state.chip) {
    // Collapsed state: the chip is one line swapped inside the persistent root;
    // mounting plays 150ms fade+rise (new mounts only).
    return (
      <div className="oc-col" data-testid={`console-${state.id}`} data-phase={state.phase} data-chip="true">
        {state.phase === 'running' ? (
          // Collapsing a running console must not make progress vanish — keep
          // the thin running line (with the segment-scoped percent as the
          // middle slot when a known-total transfer is underway); tapping it
          // reopens the console. The job poll patches the console every
          // second, so the stopwatch ticks.
          <button
            type="button"
            className="oc-result-chip oc-in"
            data-ok="running"
            title={words.consoleRunningTitle}
            onClick={props.onExpand}
          >
            <KitSpinner />
            <span className="oc-truncate">{words.consoleRunningChip(state.label, seg && segPct !== undefined ? words.progressChipPercent(segLabel as string, segPct) : '', elapsed)}</span>
          </button>
        ) : (
          <button
            type="button"
            className="oc-result-chip oc-in"
            data-ok={state.ok === true ? 'true' : 'false'}
            onClick={props.onExpand}
          >
            {state.ok === false ? <KitIcon name="close" size={10} /> : <KitIcon name="check" size={10} />}
            <span className="oc-truncate">{words.consoleChipLine(state.label, state.summary ?? (state.ok === false ? words.phaseError : words.phaseOnline))}</span>
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="oc-col" data-testid={`console-${state.id}`} data-phase={state.phase} data-chip="false">
      <div className="oc-row oc-row-nowrap">
        {state.phase === 'done' ? <span className="oc-ok oc-icon"><KitIcon name="check" size={12} /></span> : null}
        {state.phase === 'error' ? <span className="oc-err oc-icon"><KitIcon name="close" size={12} /></span> : null}
        <span className="oc-card-title">{state.label}</span>
        {/* Live install steps: N/M counts done rows — the total is the seeded
            step list (a record fact), the done count is real events; no time
            estimate anywhere. */}
        {state.steps ? (
          <span className="oc-xs oc-muted" data-testid="console-steps-counter">
            {words.stepsCounter(state.steps.items.filter((s) => s.state === 'done').length, state.steps.items.length)}
          </span>
        ) : null}
        {/* Title left, stopwatch + collapse right: this row owns exactly one
            auto margin (.oc-stage-time's margin-left:auto). Stacking a second
            .oc-push here made two autos, free space was split in half and the
            stopwatch hung mid-row. */}
        <span className="oc-stage-time">{elapsed}</span>
        <KitButton size="xs" variant="ghost" label={words.consoleCollapse} onClick={props.onCollapse} />
      </div>
      {/* Byte progress line (console head only): the unclamped aggregate
          percent with its basis disclosed by the label, plus the absolute
          bytes readout; unknown totals replace the percent with the honest
          unknown-total line — bytes still count up. */}
      {state.progress ? (
        <div className="oc-xs oc-muted" data-testid="console-progress">
          {state.progress.total !== null && state.progress.total > 0
            ? `${words.progressJobPercent(Math.floor((state.progress.sent * 100) / state.progress.total))} · `
            : state.progress.total === null
              ? `${words.progressBytesUnknownTotal} · `
              : ''}
          {words.progressBytes(bytesMb as string)}
        </div>
      ) : null}
      {state.phases.length > 0 ? (
        <div className="oc-stage-track">
          {state.phases.map((p, i) => {
            const isLast = i === state.phases.length - 1
            const kind = state.phase === 'error' && isLast ? 'failed'
              : state.phase !== 'running' || !isLast ? 'done'
                : 'active'
            return (
              <div key={`${p.text}-${p.at}`} className="oc-stage-row" data-kind={kind}>
                {/* Three states, three faces, always mounted: kind flips only
                    opacity (120ms crossfade, guest.css .oc-stage-face), never
                    unmounts. Inactive faces are unclickable and take no layout. */}
                <span className="oc-stage-icon">
                  <span className="oc-stage-face" data-on={kind === 'active'}><KitSpinner /></span>
                  <span className="oc-stage-face" data-on={kind === 'done'}><KitIcon name="check" size={9} /></span>
                  <span className="oc-stage-face" data-on={kind === 'failed'}><KitIcon name="close" size={9} /></span>
                </span>
                <span className="oc-truncate">{p.text}</span>
                <span className="oc-stage-time">{clockOf(p.at)}</span>
              </div>
            )
          })}
        </div>
      ) : null}
      {state.steps && state.steps.items.length > 0 ? (
        <ul className="oc-stage-track oc-step-track" aria-label={words.stepsTrackLabel} data-testid="console-steps">
          {state.steps.items.map((s) => {
            const kind = s.state === 'pending' ? 'pending' : s.state
            const rowSeg = s.state === 'active' ? seg : undefined
            const rowPct = rowSeg ? segPct : undefined
            return (
              <li key={s.key} className="oc-stage-row" data-kind={kind} data-step={s.key}>
                <span className="oc-stage-icon">
                  <span className="oc-stage-face" data-on={kind === 'active'}><KitSpinner /></span>
                  <span className="oc-stage-face" data-on={kind === 'done'}><KitIcon name="check" size={9} /></span>
                  <span className="oc-stage-face" data-on={kind === 'failed'}><KitIcon name="close" size={9} /></span>
                </span>
                <span className="oc-progress-row">
                  <span className="oc-truncate">{applyStepLabel(s.key, state.steps!.mode, words)}</span>
                  {/* Segment-scoped readout for the transfer underway: the
                      exact percent of THIS transfer (a new segment restarts
                      the readout under its own label); the bar animates
                      transform only (kit progress-bar tier). Unknown totals
                      render neither — the spinner face already says
                      "moving", and no percent is fabricated. */}
                  {rowPct !== undefined ? (
                    <>
                      <span className="oc-xs oc-muted" data-testid={`progress-${s.key}`}>{words.progressStepPercent(applyStepLabel(s.key, state.steps!.mode, words), rowPct)}</span>
                      <span className="oc-progress-track" aria-hidden="true"><span className="oc-progress-fill" style={{ transform: `scaleX(${segBar})` }} /></span>
                    </>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ul>
      ) : null}
      {state.phase === 'error' && state.summary ? (
        <div className="oc-in"><KitBanner tone="error" title={words.consoleFailedTitle(state.label)} body={state.summary} /></div>
      ) : null}
      {/* The log toggle button is wrapped in a .oc-row: KitButton's outer .oc-kit
          is display:contents, so a bare button as a direct flex item of the
          .oc-col (column flex) would be stretched to full row width by
          align-items:stretch and the SDK button's internal justify-content
          would center the text — left alignment needs a real row box (same
          idiom as "Copy logs" below). */}
      <div className="oc-row">
        <KitButton
          size="xs"
          variant="ghost"
          label={logsOpen ? words.consoleLogHide(state.lines.length) : words.consoleLogShow(state.lines.length)}
          onClick={() => setLogsOpen((v) => !v)}
        />
      </div>
      {/* The log block stays mounted: open/close rides a 0.2s height transition
          on .oc-log-wrap (grid 0fr↔1fr), no conditional unmount. Collapsed
          state blocks focus (inert); opening restores it. */}
      <div className="oc-log-wrap" data-open={logsOpen ? 'true' : 'false'}>
        <div className="oc-log-clip" inert={logsOpen ? undefined : true}>
          <div className="oc-col">
            <pre
              ref={preRef}
              className="oc-pre"
              onScroll={(e) => {
                const el = e.currentTarget
                setPinned(el.scrollHeight - el.scrollTop - el.clientHeight <= 2)
              }}
            >{state.lines.length ? state.lines.join('\n') : words.consoleNoLogs}</pre>
            <div className="oc-row">
              <KitButton
                size="xs"
                variant="ghost"
                label={words.consoleCopyLogs}
                onClick={props.onCopyLogs}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Strict 3-part semver comparison: returns true iff `candidate` is strictly
 *  newer than `current` (invalid inputs return false — the panel only raises
 *  upgrade affordances; the real decision lives in core). */
function isNewerSemver(candidate: string | undefined, current: string | undefined): boolean {
  const a = /^(\d+)\.(\d+)\.(\d+)$/.exec(candidate ?? '')
  const b = /^(\d+)\.(\d+)\.(\d+)$/.exec(current ?? '')
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i])
    if (d !== 0) return d > 0
  }
  return false
}

/** The read-only verification payload the service appends to a healthy up
 *  result (verifyAuth: six credential states + the provider definition
 *  surface). The panel consumes only the states for wording; providerState
 *  never lands in the store (it flows through runtime lastCred / job result
 *  only — the "providerState is not persisted" assertion must keep holding). */
interface UpVerify {
  ok?: boolean
  credentialState?: string
  detail?: string
  provider?: { state?: string; detail?: string; checks?: Array<{ id: string; ok: boolean; reason?: string }> }
}

/** Six credential states → wording for the status line. Everything except
 *  verified keeps an informational voice — unknown means "cannot be confirmed"
 *  (evidence unavailable, not bad news) and never reads "failed/error". */
function credStatePhrase(state: string | undefined, words: Wordlist): string {
  switch (state) {
    case 'verified': return words.credVerified
    case 'staged': return words.credStaged
    case 'partial': return words.credPartial
    case 'failed': return words.credFailed
    case 'refused': return words.credRefused
    default: return words.credUnknown
  }
}

/**
 * The verification echo line shown after a healthy up (rendered in the
 * existing syncResult slot — the config card's action area). Wording
 * contract: only "credentials verified ∧ definition surface verified" says
 * "definitions verified"; HTTP reachability alone says "HTTP healthy" and is
 * never conflated with definition verification; providerState n/a means "not
 * compared — the controller has none configured", unknown means "evidence
 * unavailable — re-run verify-auth later"; both stay informational and never
 * render as errors; the line never contains an unqualified "ready". When
 * verify is absent (old service / needsConsent path) return undefined —
 * nothing renders.
 */
function upVerifyLine(verify: UpVerify | undefined, words: Wordlist): string | undefined {
  if (!verify) return undefined
  const defState = verify.provider?.state
  const def = defState === 'n/a' ? words.verifyProviderNa
    : defState === 'partial' ? words.verifyProviderPartial
      : defState === 'refused' ? words.verifyProviderRefused
        : defState === 'verified' && verify.credentialState === 'verified' ? words.verifyProviderVerified
          : defState === 'verified' ? words.verifyProviderDefOk
            : words.verifyProviderUnknown
  return words.verifyLine(credStatePhrase(verify.credentialState, words), def)
}

export function RemoteInstance(props: { request: RequestFn; host: HostClient | null }) {
  const { request, host } = props
  const locale = useHostLocale(host)
  const words = wordlist(locale)
  const [rows, setRows] = useState<InstanceRow[]>([])
  /** Per-scope busy: one server's operation no longer wipes another machine's
   *  button state (the disease of the single-string era). busy must be a set
   *  of labels, not a single overwritten slot, so exempted read-only actions
   *  can run beside a write job without erasing the job's loading state. */
  const [busy, setBusy] = useState<Record<string, string[]>>({})
  const busyHas = (scope: string, label: string) => (busy[scope] ?? []).includes(label)
  /** The same-card write mutex: only **write operations** register (label
   *  prefix present in WRITE_BUSY_WORDS). Deliberately separate from the busy
   *  display set, but both manage sets of labels: exempted actions (logs /
   *  details / open UI / check updates, same scope=row.id) coexist with a
   *  running write job and each finish removes only its own label, never the
   *  write job's lock. Only write actions touch the lock. */
  const [writeLocks, setWriteLocks] = useState<Record<string, string>>({})
  /** The same table mirrored in a ref, updated inside the setter (single
   *  writer: `setWriteLock` below is the only writer). The gates need it: they
   *  check the lock AFTER awaiting the dry-run, and their closures hold the
   *  click-time render's `writeLocks` state — a write that started mid-gate
   *  would be invisible to the stale state read, and the safe path would
   *  auto-start a second write over a held lock. The ref is always current. */
  const writeLocksRef = useRef<Record<string, string>>({})
  const setWriteLock = (updater: (m: Record<string, string>) => Record<string, string>) => {
    setWriteLocks((m) => {
      const next = updater(m)
      writeLocksRef.current = next
      return next
    })
  }
  /** **Scoped** error banners: `page` (list read failure) pins to the top; a
   *  server's id pins inside **that card** — with a long list, a failure in a
   *  card mid-screen would otherwise be reported by a top banner that is off
   *  screen. */
  /** Page/card level errors. `kind:'load'` is reserved for **list read
   *  failures** — the only "service unreachable" banner (title + how to start
   *  it + retry); action errors such as form validation also land in page
   *  scope but are not service problems, so the banner keeps a neutral title
   *  (never mislabeled). */
  const [error, setError] = useState<{ scope: string; message: string; kind?: 'load' } | null>(null)
  /** Page-scoped remove verdict (the delete job's banner) — card-independent
   *  on purpose: in the terminal poll tick the ctx block runs first, the list
   *  reconciles, the removed card unmounts and its state is wiped in the same
   *  commit, and only afterwards does the verdict land — dead card state,
   *  batched away, rendered nowhere. The banner lives at the page slot beside
   *  the page-error banner; Done dismisses it (auto-dismiss after 15s), and a
   *  second removal completing first overwrites it (latest verdict wins). */
  const [removeVerdict, setRemoveVerdict] = useState<{ tone: 'success' | 'warning'; line: string } | null>(null)
  /** One wording source, two surfaces: the confirming mount and the re-attach
   *  mount compose the same line from the same structured verdict. Tone
   *  follows the composed verdict: warning whenever the stop or the opted
   *  cleanup did not verify — never a green "removed, cleaned up" claim for
   *  an unverified one. */
  const showRemoveVerdict = useCallback((verdict: DeleteVerdict) => {
    const warned = !verdict.stopped.ok || (verdict.cleanup !== undefined && !(verdict.cleanup.verified && verdict.cleanup.ok))
    setRemoveVerdict({ tone: warned ? 'warning' : 'success', line: words.deleteVerdictLine(verdict.stopped, verdict.cleanup) })
  }, [words])
  useEffect(() => {
    if (!removeVerdict) return
    const t = setTimeout(() => setRemoveVerdict(null), 15_000)
    return () => clearTimeout(t)
  }, [removeVerdict])
  /** Whether the first list read is still in flight. Without it, a slow
   *  service flashes "no servers yet" first. */
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState<FormState | null>(null)
  /** The "Advanced (optional)" disclosure state. Fields all live in the form
   *  state object; collapsing only stops rendering them — save always carries
   *  every field. Opening the form returns to the first screen (collapsed). */
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [defaults, setDefaults] = useState<Defaults | null>(null)
  /** Key quick-pick candidates (enumerated once when the form opens); null =
   *  not answered yet. */
  const [sshIdList, setSshIdList] = useState<SshIdentityList | null>(null)
  /** The lazy `ssh -G` correction for the selected alias: one service-side
   *  probe per pick (1.5s cap); the answer lands here and refines the linked
   *  form fields (display rows use it too) — never the record directly. */
  const [aliasRes, setAliasRes] = useState<{ alias: string; res: SshAliasResolution } | null>(null)
  /** Programmatic-alias-write guard: hand-editing a linked field (host /
   *  port / user / key path) drops the alias, so the alias feature's own
   *  writes (pick prefill, stale-alias cleanup) must bypass that unlink —
   *  the ref marks them. Synchronous by construction: every guarded write
   *  clears the flag in its own `finally`; the async `-G` refinement guards
   *  itself with the alias-still-linked check inside its functional update. */
  const aliasProgramRef = useRef(false)
  /** The form as it stood before the first linked pick (host / user / port /
   *  key path / auth): the badge ✕ restores it verbatim, so reset never
   *  loses a record's pre-pick values. Seeded from the record when an edit
   *  form opens already alias-linked; cleared when the link dies by any
   *  other route (hand edit, stale cleanup, reset itself). */
  const aliasPickSnapshotRef = useRef<{ host: string; user: string; port: string; sshKeyPath: string; sshAuth: 'key' | 'password' } | null>(null)
  /** Probe generation counter: picking alias B supersedes a still-in-flight
   *  A probe, and a slow A reply must not clobber B's landed resolution. */
  const aliasProbeSeqRef = useRef(0)
  /** Ownership model: every server owns all of its attached-card state. Writes
   *  go through patchCard (functional updates), reads through card(id)
   *  (defaulting to EMPTY) — no more `xxxFor?.id === row.id` gatekeeping.
   *  `cardsRef` mirrors `cards` synchronously inside the single-writer setter
   *  so post-await guards inspect live card state rather than stale closures. */
  const [cards, setCardsState] = useState<Record<string, ServerCards>>({})
  const cardsRef = useRef<Record<string, ServerCards>>({})
  const setCards = useCallback((updater: Record<string, ServerCards> | ((prev: Record<string, ServerCards>) => Record<string, ServerCards>)) => {
    setCardsState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      cardsRef.current = next
      return next
    })
  }, [])
  /** Monotonic per-card sequence guards for async management reads/gates so
   *  closing, refreshing, editing, or switching dialogs cancels stale replies. */
  const configDiffSeqRef = useRef<Record<string, number>>({})
  const extGateSeqRef = useRef<Record<string, number>>({})
  const prefsGateSeqRef = useRef<Record<string, number>>({})
  /** Scroll-into-view ref for inline `.oc-modal-confirm` panels inside
   *  scrollable `.oc-modal-body` (Extensions & Preferences dialogs). */
  const confirmRef = useRef<HTMLDivElement | null>(null)
  /** Card-scoped error banner rendered as the first child inside scrollable
   *  `.oc-modal-body` so `.oc-modal-confirm` remains the immediate next sibling
   *  with no redundant wrapper div. */
  const renderCardErrorBanner = (scope: string) => error?.scope === scope ? (
    <div className="oc-in"><KitBanner tone="error" title={words.errorTitle} body={error.message} /></div>
  ) : null
  /** Unmount flag: the job-poll coroutine is the only background activity not
   *  hosted by an effect — a bare async loop (1s ticks, jobs up to 10 minutes)
   *  survives component unmount in tests and in the real host. After unmount
   *  any dispatch it makes (setCards/setRows/setWriteLocks…) touches a
   *  destroyed window in jsdom (react-dom requestUpdateLane) and fails the
   *  whole test run as an unhandled rejection. Unmount = the coroutine
   *  suspends forever at the top of the next tick: the job keeps running
   *  service-side; the panel re-syncs via refresh. */
  const disposedRef = useRef(false)
  useEffect(() => () => { disposedRef.current = true }, [])
  /** List response sequence number — a stale list that answers late must not
   *  overwrite newer row state. */
  const rowsSeqRef = useRef(0)
  /** After unmount, suspend the coroutine forever (every await funnels here;
   *  never dispatch again). */
  const suspendIfDisposed = useCallback(async () => {
    if (disposedRef.current) await new Promise<never>(() => {})
  }, [])

  const patchCard = useCallback((id: string, patch: Partial<ServerCards> | ((c: ServerCards) => Partial<ServerCards>)) => {
    setCards((prev) => {
      const cur = prev[id] ?? EMPTY_CARDS
      const next = { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) }
      if (!next.tree) next.tree = EMPTY_TREE
      return { ...prev, [id]: next }
    })
  }, [setCards])
  const dropCard = useCallback((id: string) => {
    setCards((prev) => {
      if (!(id in prev)) return prev
      const { [id]: _gone, ...rest } = prev
      return rest
    })
  }, [setCards])
  /** Panel-wide single-dialog opener: atomically clears dialog / confirm /
   *  armed state on every other server card (and bumps their seq refs so
   *  in-flight reads/gates on other cards bail cleanly), while giving
   *  `extra.tree` precedence over the `pullArmed` reset on the target card. */
  const openDialog = useCallback((id: string, kind: DialogKind, extra?: Partial<ServerCards>) => {
    setCards((prev) => {
      const out: Record<string, ServerCards> = {}
      for (const [otherId, other] of Object.entries(prev)) {
        if (otherId === id) continue
        if (other.dialog || other.extConfirm || other.prefsConfirm || other.tree.pullArmed || other.removeCleanup || other.cleanup) {
          bumpSeq(configDiffSeqRef, otherId)
          bumpSeq(extGateSeqRef, otherId)
          bumpSeq(prefsGateSeqRef, otherId)
          out[otherId] = {
            ...other,
            dialog: undefined,
            extConfirm: undefined,
            prefsConfirm: undefined,
            configError: undefined,
            removeCleanup: undefined,
            cleanup: undefined,
            tree: other.tree.pullArmed ? { ...other.tree, pullArmed: false } : other.tree,
          }
        } else {
          out[otherId] = other
        }
      }
      const cur = prev[id] ?? EMPTY_CARDS
      const nextTree = extra?.tree !== undefined
        ? extra.tree
        : (cur.tree.pullArmed ? { ...cur.tree, pullArmed: false } : cur.tree)
      out[id] = {
        ...cur,
        dialog: kind,
        extConfirm: undefined,
        prefsConfirm: undefined,
        configError: undefined,
        ...extra,
        tree: nextTree,
      }
      return out
    })
  }, [setCards])
  /** Kind-guarded dialog closer: bumps all three per-card sequence refs for
   *  `id` and clears transient dialog / confirm / armed state while preserving
   *  lifted data and drafted selections. */
  const closeDialog = useCallback((id: string, expectedKind?: DialogKind) => {
    bumpSeq(configDiffSeqRef, id)
    bumpSeq(extGateSeqRef, id)
    bumpSeq(prefsGateSeqRef, id)
    setCards((prev) => {
      const cur = prev[id]
      if (!cur) return prev
      if (expectedKind !== undefined && cur.dialog !== expectedKind) return prev
      return {
        ...prev,
        [id]: {
          ...cur,
          dialog: undefined,
          extConfirm: undefined,
          prefsConfirm: undefined,
          configError: undefined,
          removeCleanup: undefined,
          cleanup: undefined,
          tree: cur.tree.pullArmed ? { ...cur.tree, pullArmed: false } : cur.tree,
        },
      }
    })
  }, [setCards])
  useEffect(() => {
    const armed = Object.values(cards).some((c) => (c.dialog === 'extensions' && c.extConfirm) || (c.dialog === 'prefs' && c.prefsConfirm))
    if (!armed) return
    const node = confirmRef.current
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' })
    }
  }, [cards])
  /** Small setters for one config tree (reads and writes both land in the
   *  card-local tree). */
  const patchTree = useCallback((id: string, patch: Partial<ServerCards['tree']>) => {
    setCards((prev) => {
      const cur = prev[id] ?? EMPTY_CARDS
      return { ...prev, [id]: { ...cur, tree: { ...cur.tree, ...patch } } }
    })
  }, [setCards])
  /** Read one server's card state; missing = EMPTY (stable reference, render
   *  gates just check `c.pair`). */
  const card = (id: string): ServerCards => cards[id] ?? EMPTY_CARDS
  /** Action generations: each action (open/reopen card) takes a new generation
   *  and the SubCard uses it as key — re-running the action remounts the sub
   *  card and `defaultOpen` applies again (a collapsed state never swallows
   *  freshly entered anchor text); content refreshes (diff re-read / log
   *  polling) keep the old generation, no remount, no collapsed-state reset. */
  const cardGen = useRef(0)
  const nextGen = () => ++cardGen.current

  const fetchRows = useCallback(async (): Promise<InstanceRow[]> => {
    const reply = await post<{ instances: InstanceRow[] }>(request, '/remote-instance', { op: 'list' })
    return reply.instances ?? []
  }, [request])

  const pollJob = useCallback(
    /** Drive one started job to its terminal state: 1s ticks, the step track
     *  and log tail land on the card's console, and every tick reconciles the
     *  list (the badge tracks the manager's runtime table). Terminal exits
     *  patch the console (done/error) and return/throw the verdict — the same
     *  completion path for a fresh 202 (via `op`) and for a re-attached job
     *  (the re-attach effect below resumes an orphaned service-side job here,
     *  so a remount never forks the finish-up behavior). */
    async <T,>(jobId: string, ctx?: { id: string; label: string }, actx?: { jobId?: string; pollFresh?: boolean }): Promise<T> => {
      const deadline = Date.now() + 10 * 60_000
      let lastState: string | undefined
      let pollFailures = 0
      while (Date.now() < deadline) {
        // Unmount = suspend forever at the top of the tick (see the
        // disposedRef note). Suspend, not break/throw: any downstream of this
        // coroutine (run's catch/finally) writes React state; suspending
        // freezes it at the most harmless point and never dispatches after
        // unmount.
        if (disposedRef.current) await new Promise<never>(() => {})
        await new Promise((r) => setTimeout(r, 1_000))
        await suspendIfDisposed()
        // Start of tick: record "list not yet refreshed" — a throwing poll
        // request stops here at false.
        if (actx) actx.pollFresh = false
        let reply: { job: { op?: string; state: string; result?: T; error?: string; startedAt?: number; steps?: { mode: 'push' | 'reuse'; items: Array<{ key: string; state: 'pending' | 'active' | 'done' | 'failed' }> }; progress?: JobProgress }; logTail?: string[] }
        try {
          reply = await post<{ job: { op?: string; state: string; result?: T; error?: string; startedAt?: number; steps?: { mode: 'push' | 'reuse'; items: Array<{ key: string; state: 'pending' | 'active' | 'done' | 'failed' }> }; progress?: JobProgress }; logTail?: string[] }>(
            request, '/remote-instance', { op: 'job', jobId })
        } catch (err) {
          // One network hiccup is not a job failure — only 3 consecutive poll
          // failures count as error; the error is flagged pollLost (result
          // unknown: the job may still finish on the peer, callers must not
          // book it as a business failure).
          pollFailures += 1
          if (pollFailures < 3) continue
          const lost = new Error((err as Error).message) as Error & { pollLost?: boolean }
          lost.pollLost = true
          // A failed poll request ≠ the job still running — the console moves
          // to error instead of staying running forever; the error keeps
          // propagating for run to land as a card-level banner.
          if (!disposedRef.current) patchCard(ctx?.id ?? '', (c) => (c.console && c.console.jobId === jobId && c.console.phase === 'running'
            ? { console: { ...c.console, phase: 'error', ok: false, summary: words.pollLost(lost.message) } } : {}))
          throw lost
        }
        pollFailures = 0
        await suspendIfDisposed()
        // Unmount inside the tick (microtask window): skip the rest of this
        // tick's dispatches too.
        if (ctx && !disposedRef.current) {
          patchCard(ctx.id, (c) => (c.console && c.console.jobId === jobId
            ? { console: { ...c.console, lines: reply.logTail ?? c.console.lines, steps: reply.job.steps ?? c.console.steps, progress: reply.job.progress ?? c.console.progress } } : {}))
          try {
            const seq = ++rowsSeqRef.current
            const rowsNow = await fetchRows()
            await suspendIfDisposed()
            const rowsCurrent = seq === rowsSeqRef.current
            if (rowsCurrent) setRows(rowsNow)
            // This tick's reconciliation happened — every later done/error
            // exit of this run counts as "already brought up to date".
            if (actx) actx.pollFresh = true
            const st = rowsCurrent ? rowsNow.find((r) => r.id === ctx.id)?.status?.state : undefined
            if (st && !disposedRef.current) {
              // Observed state word → semantic phase label (checking /
              // installing / starting / done / failed). The sampling
              // limitation of the observation method is documented on
              // instance-labels.phaseLabel — stated plainly, never faked.
              const label = phaseLabel(st, locale)
              if (label !== lastState) {
                lastState = label
                const at = Date.now()
                patchCard(ctx.id, (c) => (c.console && c.console.jobId === jobId && c.console.phase === 'running'
                  ? { console: { ...c.console, phases: [...c.console.phases, { text: label, at }] } } : {}))
              }
            }
          } catch { /* a failed list read does not disturb the job poll itself */ }
        }
        if (reply.job.state === 'done') {
          const result = reply.job.result as ({ ok?: boolean; detail?: string } | undefined)
          if (!disposedRef.current) patchCard(ctx?.id ?? '', (c) => (c.console && c.console.jobId === jobId
            ? { console: { ...c.console, phase: 'done', ok: result?.ok !== false, summary: result?.detail } } : {}))
          return reply.job.result as T
        }
        if (reply.job.state === 'error') {
          if (!disposedRef.current) patchCard(ctx?.id ?? '', (c) => (c.console && c.console.jobId === jobId
            ? { console: { ...c.console, phase: 'error', ok: false, summary: reply.job.error ?? words.opFailed } } : {}))
          throw new Error(reply.job.error ?? words.opFailed)
        }
      }
      throw new Error(words.opTimeout)
    },
    [request, fetchRows, patchCard, suspendIfDisposed, words, locale],
  )

  const op = useCallback(
    /** `actx` (action context): when an op starts a polled job it writes **this
     *  action's own jobId** back — run's finish-up refresh uses it to decide
     *  "the polling already brought the list up to date". Only filled when ctx
     *  is present (polling really does fetchRows every second): job calls
     *  without ctx (the logs card's 5s peerlog poll, configdiff re-reads) never
     *  fill it and can never influence any action's finish-up decision.
     *  `pollFresh`: **whether this tick's fetchRows actually ran** — set false
     *  at tick start, true after fetchRows succeeds. The catch exit (the poll
     *  request itself failed) stays false: that tick's fetchRows did not run,
     *  so the "list already refreshed" premise fails and run's finish-up
     *  refresh re-runs (done/error/timeout exits are true). */
    async <T,>(body: Record<string, unknown>, ctx?: { id: string; label: string }, actx?: { jobId?: string; pollFresh?: boolean }): Promise<T> => {
      const first = await post<{ jobId?: string } & T>(request, '/remote-instance', body)
      await suspendIfDisposed()
      if (first && typeof (first as { jobId?: string }).jobId === 'string') {
        const jobId = (first as { jobId: string }).jobId
        if (ctx && actx) actx.jobId = jobId
        // Console: the job starting expands it (card-local); a running console
        // is never displaced. Writes are serialized by the write lock; exempted
        // read-only actions (check updates / logs) may run concurrently with a
        // write job — in that case the second job does not take the console
        // (the phase==='running' guard keeps the first) and each lands its own
        // result at its own exit (concurrency was explicitly preferred over
        // queueing; recorded here as-is).
        // Re-check disposedRef after the first await too — no dispatch inside
        // the unmount window.
        if (ctx && !disposedRef.current) {
          patchCard(ctx.id, (c) => (c.console && c.console.phase === 'running' ? {} : {
            console: { label: ctx.label, jobId, startedAt: Date.now(), lines: [], phases: [], phase: 'running', chip: false },
          }))
        }
        return pollJob<T>(jobId, ctx, actx)
      }
      return first as T
    },
    [request, suspendIfDisposed, patchCard, pollJob],
  )

  /** Fetch the list into rows. `silent`: sets no page-level error and clears no
   *  card-level error (banners landed by failed actions at scope=row.id); but
   *  a silent success **does** clear an expired kind:'load' "service
   *  unreachable" page error (a successful list read proves it expired). Used
   *  by run's finish-up refresh after failures and by the panel's light
   *  polling. Returns early after unmount: orphan coroutines never dispatch
   *  their finish-up refresh either. */
  const refresh = useCallback(async (opts?: { silent?: boolean }) => {
    if (disposedRef.current) return
    const seq = ++rowsSeqRef.current
    try {
      const next = await fetchRows()
      // Unmount during the await, or a later-issued list already answered
      // first: stale responses must not dispatch (they would overwrite newer
      // state).
      if (disposedRef.current || seq !== rowsSeqRef.current) return
      setRows(next)
      // Ownership cleanup: when a server disappears from the list (deleted
      // here, elsewhere, or by the host), all of its cards and sub-states die
      // with it — re-adding the same id never resurrects old logs/diffs/
      // consoles.
      setCards((prev) => {
        const alive = new Set(next.map((r) => r.id))
        const stale = Object.keys(prev).filter((id) => !alive.has(id))
        if (!stale.length) return prev
        const out = { ...prev }
        for (const id of stale) delete out[id]
        return out
      })
      if (!opts?.silent) setError(null)
      // A silent success also clears an expired "service unreachable" page
      // error — kind:'load' claims the list cannot be read, and this
      // successful list read proves otherwise; without clearing it the screen
      // would show both the unreachable banner and a healthy live list. Only
      // load errors are cleared: card-level errors landed by failed actions
      // (scope=row.id) are unrelated and silent mode leaves them alone.
      else setError((e) => (e && e.kind === 'load' ? null : e))
    } catch (err) {
      if (!disposedRef.current && seq === rowsSeqRef.current && !opts?.silent) setError({ scope: 'page', kind: 'load', message: (err as Error).message })
    } finally {
      if (!disposedRef.current && seq === rowsSeqRef.current) setLoading(false)
    }
  }, [fetchRows, setCards])

  // The host bridge must be ready first: on Panel's first render host is still
  // null and requests would only get "bridge not ready" — normally overwritten
  // by the successful reply right after, but a slow service would leave it on
  // screen.
  useEffect(() => { if (host) void refresh() }, [host, refresh])

  // The status rail re-reads the same list every 15 seconds while the panel
  // used to refresh only on mount/after actions — the two surfaces drifted.
  // The panel follows the same rhythm with a light poll, silent mode (no page
  // error on failure; success only clears an expired kind:'load' error; card
  // errors untouched; no loading flash); the job poll's per-second fetchRows
  // still runs ahead of it.
  useEffect(() => {
    if (!host) return
    const t = setInterval(() => {
      void (async () => {
        try { await refresh({ silent: true }) } catch { /* a light-poll failure stays quiet */ }
      })()
    }, 15_000)
    return () => clearInterval(t)
  }, [host, refresh])

  // Job re-attach (field incident: switching extension panels remounts this
  // component — the service-side job keeps running to completion, but the
  // step track and the operation console were lost with the component state).
  // While a card's record reads as actively working and the card has no
  // console yet, ask the service — once per id per mount — for that
  // instance's job ({op:'job', id}: the running one first, else the most
  // recent terminal one inside the TTL). A hit re-attaches the console (the
  // service reply carries the jobId) and resumes the normal poll loop, so the
  // terminal path is the poll's own completion — console verdict + final-tick
  // list refresh — and a stale "installing" badge is corrected by the same
  // mechanism as a normally-completed poll. A miss (the common "no job ever
  // started" case) never re-asks this mount. `cleaning` (prune /
  // delete+cleanup jobs) is in the trigger set: both runners announce the
  // state at their job-start/mid-job boundaries exactly so this gate can find
  // them.
  const attachSig = rows.map((r) => `${r.id}:${r.status?.state ?? ''}:${cards[r.id]?.console ? 1 : 0}`).join('|')
  const jobAttachTried = useRef<Set<string>>(new Set())
  // biome-ignore lint/correctness/useExhaustiveDependencies: triggers on the attach signature — rows/cards are new references every frame (same pattern as consoleSig above); the signature carries everything the body reads
  useEffect(() => {
    if (disposedRef.current) return
    for (const row of rows) {
      const st = row.status?.state
      if (st !== 'provisioning' && st !== 'checking' && st !== 'starting' && st !== 'cleaning') continue
      if (cards[row.id]?.console) continue
      if (jobAttachTried.current.has(row.id)) continue
      jobAttachTried.current.add(row.id)
      const phase = phaseLabel(st, locale)
      void (async () => {
        let reply: { jobId: string; job: { op?: string; state: string; startedAt?: number; steps?: { mode: 'push' | 'reuse'; items: Array<{ key: string; state: 'pending' | 'active' | 'done' | 'failed' }> } }; logTail?: string[] }
        try {
          // Direct post, NOT op(): op auto-polls any jobId-bearing reply, and
          // this reply carries one — re-attach attaches the console itself and
          // then hands the jobId to pollJob exactly once.
          reply = await post<{ jobId: string; job: { op?: string; state: string; startedAt?: number; steps?: { mode: 'push' | 'reuse'; items: Array<{ key: string; state: 'pending' | 'active' | 'done' | 'failed' }> } }; logTail?: string[] }>(request, '/remote-instance', { op: 'job', id: row.id })
        } catch { return }
        // A degenerate reply (no jobId/job — the "no job" 404 surfaces as a
        // thrown error above; this guards stub handlers) attaches nothing.
        if (disposedRef.current || !reply?.jobId || !reply?.job) return
        // The attached console resumes where the service job is; the poll
        // below lands the terminal verdict through the shared completion path.
        patchCard(row.id, (c) => (c.console ? {} : {
          console: {
            label: phase, jobId: reply.jobId, startedAt: reply.job.startedAt ?? Date.now(),
            lines: reply.logTail ?? [], phases: [], phase: 'running', chip: false,
            steps: reply.job.steps,
          },
        }))
        // The result is consumed, not discarded: a re-attached DELETE job's
        // verdict renders the same page banner as the confirming mount (the
        // card dies with the record in the terminal commit, before any
        // card-scoped verdict could render). `job.op` from the reply selects
        // the path — a reply without it stays unidentified and claims no
        // banner.
        void pollJob<DeleteVerdict>(reply.jobId, { id: row.id, label: phase }).then((result) => {
          if (reply.job.op === 'delete' && result && typeof result === 'object' && result.record === 'removed') {
            showRemoveVerdict(result)
          }
        }).catch(() => { /* the loop already landed the verdict on the console */ })
      })()
    }
  }, [attachSig, request, pollJob, patchCard, locale, rows, showRemoveVerdict])

  /** The head refresh must never be a silent flash (the field incident: the
   *  peer died mid-install, the user pressed Refresh and got no verdict). After
   *  the list re-read, every card gets one live status probe — op:'status' is
   *  the only op that measures the peer — and the verdict lands on the card:
   *  pass with the time, failure with the manager's own reason text (never a
   *  generic one). The probes also reconcile the runtime table (the manager
   *  writes online/offline corrections itself), so the second list read
   *  reflects them. */
  const refreshWithVerdict = async () => {
    await refresh()
    // Probe the list as it stands NOW, not the click-time snapshot: a click
    // that raced the initial load must still check every server, never flash
    // silently.
    const current = await fetchRows()
    // One probe JOB per card (op 'probe' — 202 + poll, like every long op):
    // manager.probe measures the peer with long ssh timeouts, far past the
    // host proxy's 20s request budget — the exact constraint that turned the
    // long ops into jobs. The inline status op would die on the unreachable
    // peer this button exists for, and the card would show a transport
    // rejection instead of the manager's measured reason. No ctx: a refresh
    // check must not take the operation console; the runtime-table
    // reconciliation still happens (the manager writes online/offline itself
    // at job completion) and lands with the list read below.
    const probes = await Promise.allSettled(current.map((row) => op<{ online?: boolean; detail?: string }>({ op: 'probe', id: row.id })))
    await refresh({ silent: true })
    const at = new Date().toLocaleTimeString([], { hour12: false })
    probes.forEach((p, i) => {
      const row = current[i]
      if (!row) return
      if (p.status === 'fulfilled') {
        const r = p.value
        const detail = r.detail ?? ''
        // A disabled instance's probe is the manager's own "disabled — no
        // auto probe/restore" sentence: informational, not a failure.
        const disabled = r.online !== true && detail.startsWith('disabled')
        patchCard(row.id, { check: { ok: r.online === true, neutral: disabled, detail, at } })
      } else {
        patchCard(row.id, { check: { ok: false, neutral: false, detail: (p.reason as Error).message, at } })
      }
    })
  }

  // The pins and the free local port are needed outside the form too (the plan
  // card names the app version), so they are fetched once on mount. Failures
  // are no longer fully silent: the form's pin lines state "unknown (reason)".
  useEffect(() => {
    if (!host) return
    void op<Defaults>({ op: 'defaults' }).then(setDefaults).catch((err: Error) => {
      // The fallback object keeps only fields inside the Defaults interface.
      setDefaults((d) => d ?? ({ localPort: 4610, instancePort: 2610, appVersion: '…', enginePin: '…', nodeRuntime: '…', taken: [], latestPack: { error: err.message }, engineLatest: { error: err.message } }))
    })
  }, [host, op])

  // Success → collapse into a result chip after 3s; failure stays expanded.
  // Signature-based dependency: whichever machine's console reaches done gets
  // its chip; other cards are untouched.
  const consoleSig = Object.values(cards).map((c) => (c.console ? `${c.console.phase}:${c.console.chip ? 1 : 0}` : '-')).join('|')
  // biome-ignore lint/correctness/useExhaustiveDependencies: triggers on the consoleSig signature — cards is a new reference every frame and depending on it would rebuild the 3s timer per frame; the due decision snapshots inside the effect
  useEffect(() => {
    const due = Object.entries(cards).filter(([, c]) => c.console?.phase === 'done' && !c.console.chip).map(([id]) => id)
    if (!due.length) return
    const t = setTimeout(() => {
      for (const id of due) patchCard(id, (c) => (c.console && c.console.phase === 'done' ? { console: { ...c.console, chip: true } } : {}))
    }, 3_000)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleSig, patchCard])

  // While the "Logs" card is open, poll every 5 seconds (live snapshot);
  // collapsing pauses it (the open flag feeds logSig — under the ownership
  // model several machines can keep log cards open at once, each pulled
  // independently).
  const logSig = Object.entries(cards).filter(([, c]) => c.logs?.open === true).map(([id]) => id).join('|')
  useEffect(() => {
    const ids = logSig ? logSig.split('|') : []
    if (!ids.length) return
    const timer = setInterval(() => {
      void (async () => {
        for (const id of ids) {
          try {
            const lines = await op<{ lines: string[] }>({ op: 'logs', id, tail: 80 })
            const peer = await op<PeerLogs>({ op: 'peerlog', id, lines: 60 })
            patchCard(id, (cur) => (cur.logs ? { logs: { lines: lines.lines ?? [], peer, gen: cur.logs.gen, open: cur.logs.open } } : {}))
          } catch { /* one failed poll keeps the previous content; retry next round */ }
        }
      })()
    }, 5_000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logSig, op, patchCard])

  const run = async (label: string, fn: (actx: { jobId?: string; pollFresh?: boolean }) => Promise<unknown>, scope = 'page') => {
    setBusy((b) => ({ ...b, [scope]: [...(b[scope] ?? []), label] }))
    // Clear only this scope's stale error: another card's banner must not be
    // wiped by this card's new action.
    setError((e) => (e && e.scope === scope ? null : e))
    // Write operations classify themselves by label prefix (WRITE_BUSY_WORDS
    // holds exactly the write ops) and take the write lock; exempted actions
    // never join the lock and so can never release it by overwriting the busy
    // slot.
    const head = label.includes(':') ? label.slice(0, label.indexOf(':')) : label
    const isWrite = WRITE_BUSY_WORDS[head] !== undefined
    if (isWrite) setWriteLock((m) => ({ ...m, [scope]: label }))
    // Action context: ops inside fn write back the jobId when they start a
    // polled job (see the op note).
    const actx: { jobId?: string; pollFresh?: boolean } = {}
    let failed = false
    try {
      await fn(actx)
    } catch (err) {
      failed = true
      // A failure after unmount writes no state (see the disposedRef note) —
      // job-shaped fns would be suspended inside the poll coroutine anyway;
      // this branch only catches microtask-level failures inside the unmount
      // window.
      if (!disposedRef.current) setError({ scope, message: (err as Error).message })
    } finally {
      // After unmount locks/busy die with component state and no finish-up
      // refresh happens — never dispatch again.
      if (!disposedRef.current) {
        // Failures also reconcile the list back to reality (previously only
        // success refreshed, leaving hints and the primary action stuck on the
        // stale observed state). Not simply moved into the shared finally —
        //   · a successful refresh clears errors and a failed one sets a page
        //     error: the failure path uses silent mode so the just-landed card
        //     error is not displaced/wiped;
        //   · throwing again inside finally escapes as an unhandled rejection:
        //     wrapped in its own try/catch;
        //   · job-shaped actions already fetchRows every second while polling,
        //     so their finish-up refresh skips to avoid duplication — the skip
        //     is decided per **this action's job** (op writes back jobId +
        //     pollFresh, i.e. whether this tick's fetchRows really ran); the
        //     poll-request-failed exit stops at pollFresh=false — that tick
        //     did not reconcile and the job may still finish on the peer, so
        //     the premise fails → one more silent refresh as before;
        //     done/error/timeout exits are pollFresh=true, keeping the skip;
        //   · a fn whose label is 'refresh' IS a refresh — another one would
        //     double-read the list.
        const polled = actx.jobId !== undefined && actx.pollFresh === true
        if (!polled && label !== 'refresh') {
          try {
            await refresh({ silent: failed })
          } catch { /* the finish-up refresh must not change the action's verdict */ }
        }
        // Re-check disposedRef after the finish-up refresh's await before any
        // dispatch cleanup.
        if (!disposedRef.current) {
          // The write lock and busy release only after the finish-up refresh
          // lands — otherwise buttons are clickable while the refresh is in
          // flight, the next write on the card could interleave, and the old
          // finally's busy/error cleanup would wipe the new action.
          if (isWrite) {
            setWriteLock((m) => {
              // Release only the lock we took: if the slot was overwritten by
              // another write on the same card (theoretically unreachable while
              // locked), do not release theirs.
              if (m[scope] !== label) return m
              const { [scope]: _released, ...rest } = m
              return rest
            })
          }
          setBusy((b) => {
            const cur = b[scope]
            if (!cur || !cur.includes(label)) return b
            const next = { ...b }
            const rest = cur.filter((x) => x !== label)
            if (rest.length > 0) next[scope] = rest
            else delete next[scope]
            return next
          })
        }
      }
    }
  }

  /** Open the form: defaults come from the service (the local port is
   *  **measured** free, not guessed). Collapsing back to the first screen; the
   *  list is mutually exclusive with the open form (render gate below). */
  const openForm = (row?: InstanceRow) => {
    setAdvancedOpen(false)
    setSshIdList(null)
    // Key quick-pick candidates: enumerate local ssh identity material when the
    // form opens (read-only metadata; failure degrades honestly to "no
    // candidates + hand-typed path", never blocking the form).
    void op<SshIdentityList>({ op: 'sshidentities' })
      .then((list) => setSshIdList(list?.candidates ? list : { candidates: [] }))
      .catch(() => setSshIdList({ candidates: [], error: words.sshIdListError }))
    void run('defaults', async () => {
      const d = await op<Defaults>({ op: 'defaults' })
      setDefaults(d)
      // The ✕ snapshot is the form as it stood before any pick of this form
      // session: for a fresh form that is the pristine fields; for an edit
      // form that opened already alias-linked it is the record itself (the
      // echo ✕ must restore the record's values, never blank them).
      aliasPickSnapshotRef.current = row && row.sshAlias
        ? {
            host: row.host,
            user: row.user ?? '',
            port: String(row.port),
            sshKeyPath: row.sshKeyPath ?? '',
            sshAuth: row.sshAuth === 'password' ? 'password' : 'key',
          }
        : null
      setForm(row
        ? {
            id: row.id,
            name: row.name ?? '',
            host: row.host,
            user: row.user ?? '',
            port: String(row.port),
            sshAuth: row.sshAuth === 'password' ? 'password' : 'key',
            // Passwords are never echoed: empty = "keep current", filled = overwrite.
            sshPassword: '',
            sshKeyPath: row.sshKeyPath ?? '',
            sshAlias: row.sshAlias ?? '',
            provision: row.provision === 'reuse' ? 'reuse' : 'push',
            egress: row.egress ?? 'auto',
            bind: row.bind === 'lan' ? 'lan' : 'loopback',
            instancePort: String(row.instancePort),
            localPort: String(row.localPort),
            reconnect: row.reconnect !== false,
            restoreOnStart: row.restoreOnStart !== false,
          }
        : { ...EMPTY_FORM, instancePort: String(d.instancePort), localPort: String(d.localPort) })
    })
  }

  /** The selected alias's own candidate row (the static config fields), or
   *  undefined when the list has not loaded / no longer carries it. */
  const aliasCandidateOf = (alias: string): SshIdentityCandidate | undefined =>
    sshIdList?.candidates.find((c) => c.kind === 'alias' && c.value === alias)

  /** Lazy `ssh -G` correction: one service-side probe per picked alias. The
   *  answer refines the linked fields (the prefill invariant: while linked,
   *  the fields show exactly what the dial will use) — the dial itself stays
   *  alias-driven, and the key path is structurally absent from the reply. A
   *  failed/slow probe simply never lands. A generation counter discards
   *  out-of-order answers: picking another alias supersedes the probe in
   *  flight, and a slow earlier reply touches neither `aliasRes` nor the
   *  fields. */
  const probeAlias = (alias: string) => {
    const seq = ++aliasProbeSeqRef.current
    setAliasRes(null)
    void op<SshAliasResolveReply>({ op: 'sshidentities', resolve: alias })
      .then((r) => {
        if (disposedRef.current || aliasProbeSeqRef.current !== seq) return
        if (!r?.resolution) return
        setAliasRes({ alias, res: r.resolution })
        refineAliasFields(alias, r.resolution)
      })
      .catch(() => {
        if (!disposedRef.current && aliasProbeSeqRef.current === seq) setAliasRes(null)
      })
  }

  /** The `-G` refinement landing: fold the resolved host/user/port into the
   *  linked fields — a programmatic write that never unlinks. The guard is
   *  the alias-still-linked check inside the functional updater (it reads the
   *  latest form, not the render this probe started from): a hand edit would
   *  already have dropped the alias, so refinement can only land on
   *  still-mirrored fields. */
  const refineAliasFields = (alias: string, res: SshAliasResolution) => {
    setForm((prev) => {
      if (!prev || prev.sshAlias !== alias) return prev
      return {
        ...prev,
        ...(res.host !== undefined ? { host: res.host } : {}),
        ...(res.user !== undefined ? { user: res.user } : {}),
        ...(res.port !== undefined ? { port: String(res.port) } : {}),
      }
    })
  }

  /** Quick-pick landing — programmatic (the ref keeps the auto-unlink from
   *  firing on the feature's own writes). Linked-fields prefill: the alias
   *  writes what it dials into host/user/port/key path — host falls back to
   *  the alias name itself (the honest placeholder the `-G` refinement then
   *  corrects), the port always mirrors the dialed port (22 when the config
   *  carries none — the candidate rows' "never fake 22" rule is about detail
   *  lines, not form fields), and the auth mode pins on "key" only when the
   *  alias brings its own IdentityFile. The first linked pick snapshots the
   *  pre-pick form for the ✕ reset; a re-pick while already linked keeps
   *  that snapshot. The record still keeps dialing through the alias (alias
   *  wins at save). The key-path case is the plain explicit path. */
  const applyAliasPick = (p: { keyPath?: string; alias?: string }) => {
    if (!form) return
    const alias = p.alias ?? ''
    const cand = alias ? aliasCandidateOf(alias) : undefined
    aliasProgramRef.current = true
    try {
      if (alias && !form.sshAlias) {
        aliasPickSnapshotRef.current = { host: form.host, user: form.user, port: form.port, sshKeyPath: form.sshKeyPath, sshAuth: form.sshAuth }
      }
      setForm({
        ...form,
        ...(alias
          ? {
              host: cand?.hostName?.trim() || alias,
              user: (cand?.user ?? '').trim(),
              port: String(cand?.port ?? 22),
              sshKeyPath: cand?.identityFile ?? '',
              sshAuth: cand?.identityFile ? 'key' : form.sshAuth,
            }
          : { sshKeyPath: p.keyPath ?? '' }),
        sshAlias: alias,
      })
    } finally {
      aliasProgramRef.current = false
    }
    if (alias) probeAlias(alias)
    else invalidateAliasProbe()
  }

  /** Kill any in-flight `-G` probe and drop the display answer: the generation
   *  counter makes a late reply stale, so a probe that outran its own link can
   *  never land `aliasRes` for an alias that is no longer picked. Called
   *  wherever the link dies without a new pick — deselect (the key-path pick
   *  branch above), the ✕ reset, a hand-edit unlink, and the stale-alias
   *  cleanup. Stable identity (reads only the ref + the state setter) so it
   *  can join effect dependency lists without re-arming them. */
  const invalidateAliasProbe = useCallback(() => {
    aliasProbeSeqRef.current++
    setAliasRes(null)
  }, [])

  /** Auto-unlink: hand-editing any linked field (host / port / user / key
   *  path) drops the alias — from then on the connection dials exactly what
   *  is filled. Programmatic writes pass the ref; a write that does not
   *  change the value is not an edit. The pick snapshot dies with the link:
   *  once unlinked by hand, the ✕ is unreachable, so undoing is moot. */
  const editLinkedField = (field: 'host' | 'user' | 'port' | 'sshKeyPath', value: string) => {
    if (!form) return
    if (aliasProgramRef.current || form[field] === value) {
      setForm({ ...form, [field]: value })
      return
    }
    aliasPickSnapshotRef.current = null
    invalidateAliasProbe()
    setForm({ ...form, [field]: value, sshAlias: '' })
  }

  /** The badge ✕: reset the whole pick — the exact undo of the pick's own
   *  writes. The pre-pick snapshot (taken on the first linked pick, or seeded
   *  from the record when the edit form opened already alias-linked) comes
   *  back verbatim — host/user/port/key path/auth — so ✕ on an edit form
   *  never loses the record's values; on a fresh form the snapshot is the
   *  pristine fields, so ✕ clears them. The snapshot should always exist
   *  while linked; the clearing fallback below only guards a state that
   *  cannot be produced. Programmatic (the ref). */
  const resetAliasPick = () => {
    if (!form?.sshAlias) return
    const snap = aliasPickSnapshotRef.current
    aliasPickSnapshotRef.current = null
    aliasProgramRef.current = true
    try {
      setForm(snap
        ? { ...form, ...snap, sshAlias: '' }
        : {
            ...form,
            host: '',
            user: '',
            port: '22',
            sshKeyPath: '',
            sshAlias: '',
          })
    } finally {
      aliasProgramRef.current = false
    }
    invalidateAliasProbe()
  }

  /** Stale-alias cleanup: after the candidate list (re)loads, a selected
   *  alias that no longer exists unlinks itself — the record would otherwise
   *  dial a dead name. The resolved field values stay (they are still true
   *  facts about the machine); the ✕ snapshot dies with the link. A read
   *  failure never invalidates: an unreachable list is not evidence the
   *  alias is gone. */
  useEffect(() => {
    if (!sshIdList || sshIdList.error || !form?.sshAlias) return
    if (sshIdList.candidates.some((c) => c.kind === 'alias' && c.value === form.sshAlias)) return
    aliasPickSnapshotRef.current = null
    invalidateAliasProbe()
    aliasProgramRef.current = true
    try {
      setForm({ ...form, sshAlias: '' })
    } finally {
      aliasProgramRef.current = false
    }
  }, [sshIdList, form, invalidateAliasProbe])

  const save = () => run('save', async () => {
    if (!form) return
    const host0 = form.host.trim()
    if (!host0) throw new Error(words.errHostRequired)
    const port = Number(form.port)
    if (!Number.isFinite(port) || port < 1 || port > 65535) throw new Error(words.errInvalidPort)
    const payload: Record<string, unknown> = {
      host: host0,
      name: form.name.trim() || undefined,
      user: form.user.trim() || undefined,
      port,
      sshAuth: form.sshAuth,
      // Quick-pick lands here: alias wins, mutually exclusive; no pick = two
      // empty strings ('' in the store = the default identity; under patch
      // semantics an empty string is an explicit "clear", undefined would be
      // dropped by JSON and never clear the old value).
      sshKeyPath: form.sshAlias.trim() ? '' : form.sshKeyPath.trim(),
      sshAlias: form.sshAlias.trim(),
      provision: form.provision,
      egress: form.egress,
      bind: form.bind,
      instancePort: Number(form.instancePort),
      localPort: Number(form.localPort),
      reconnect: form.reconnect,
      restoreOnStart: form.restoreOnStart,
    }
    // A new install's default pin = the channel latest; when it cannot be
    // looked up the backend constant covers it.
    if (!form.id && defaults?.latestPack?.version) payload.appVersion = defaults.latestPack.version
    // The password enters the payload only when filled: empty = keep the
    // current one (the backend never echoes it either).
    if (form.sshAuth === 'password' && form.sshPassword) payload.sshPassword = form.sshPassword
    if (form.sshAuth === 'key') payload.sshPassword = undefined
    if (form.id) await op({ op: 'patch', id: form.id, payload })
    else await op({ op: 'add', payload })
    // lan → loopback does not make the firewall rule vanish — show the cleanup
    // card (with its close button).
    const prev = form.id ? rows.find((r) => r.id === form.id) : undefined
    if (form.id && prev?.bind === 'lan' && form.bind !== 'lan') patchCard(form.id, { lanClose: { gen: nextGen() } })
    setForm(null)
  }, form?.id ?? 'page')

  /** Retract the firewall rule previously opened for the instance port (with
   *  one sudo-password retry when needsSudo; used once, discarded). */
  const closeLanPort = (id: string, sudoPassword?: string) => run(`lanclose:${id}`, async (actx) => {
    const reply = await op<LanCloseReply>({ op: 'lanclose', id, payload: sudoPassword ? { sudoPassword } : undefined }, { id, label: words.closeLanPort }, actx)
    patchCard(id, { sudoPw: '', lanClose: { reply, gen: card(id).lanClose?.gen ?? nextGen() } })
  }, id)

  const plan = (id: string) => run(`plan:${id}`, async (actx) => {
    const reply = await op<PlanDetail>({ op: 'plan', id }, { id, label: words.checkUpdates }, actx)
    // "Check updates" is one of the designated exits from the failure state —
    // a **successful** reconciliation retires the old failure record. An
    // ssh-unreachable plan also resolves normally (the bridge answers
    // reachable:false) — that is not "the cause was found", so the start-fail
    // gate must not be released by an unfulfilled reconciliation; only a
    // reachable one clears.
    patchCard(id, (cur) => ({
      plan: { reply, gen: nextGen() },
      ...(cur.dialog === 'install' ? { dialog: undefined } : {}),
      // The check is a reconciliation exit: a reachable reconciliation retires
      // both "last start failed" and the consent card (its list came from the
      // previous up's facts and may be stale after a check).
      ...(reply.reachable ? { lastFail: undefined, upConsent: undefined } : {}),
    }))
  }, id)

  const applyNow = (row: InstanceRow, reuse = false) => run(`apply:${row.id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string }>({ op: 'apply', id: row.id, payload: { confirm: true } }, { id: row.id, label: reuse ? words.applyReuseLabel : words.busyApply }, actx)
    // ok:false used to be dropped silently (only a badge footnote) — it is
    // exactly what this card must shout about.
    if (r && r.ok === false) throw new Error(r.detail || (reuse ? words.reuseCheckFailed : words.applyFailed))
    patchCard(row.id, (cur) => ({
      ...(cur.dialog === 'install' ? { dialog: undefined } : {}),
      plan: undefined,
      lastFail: undefined,
      upConsent: undefined,
    }))
  }, row.id)

  const upgradeNow = (row: InstanceRow, to: string, keepOld = false) => run(`upgrade:${row.id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string } & { from?: string; to?: string }>(
      // keepOld is carried only when the "keep old version slot" switch is on
      // (the service passes it through under the same condition: the default
      // path stays {} and the manager sweeps the old slot automatically).
      { op: 'upgrade', id: row.id, payload: { to, ...(keepOld ? { keepOld: true } : {}) } }, { id: row.id, label: words.upgradeTo(to) }, actx)
    if (r && r.ok === false) throw new Error(r.detail || words.upgradeFailed)
    patchCard(row.id, (cur) => ({
      plan: undefined,
      lastFail: undefined,
      ...(cur.dialog === 'upgrade' || cur.dialog === 'upgrade-engine' ? { dialog: undefined } : {}),
    }))
  }, row.id)

  const upgradeEngineNow = (row: InstanceRow, target: string) => run(`upgrade:${row.id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string } & { from?: string; to?: string }>(
      { op: 'upgrade', id: row.id, payload: { engineOnly: true } },
      { id: row.id, label: words.upgradeEngineTo(target) },
      actx,
    )
    if (r && r.ok === false) throw new Error(r.detail || words.upgradeFailed)
    patchCard(row.id, (cur) => ({
      plan: undefined,
      lastFail: undefined,
      ...(cur.dialog === 'upgrade-engine' ? { dialog: undefined } : {}),
    }))
  }, row.id)

  const upNow = (id: string, confirm = false) => run(`up:${id}`, async (actx) => {
    let r: { ok?: boolean; detail?: string; needsConsent?: boolean; actions?: string[]; verify?: UpVerify }
    // Disabled is a configuration fact, not a "start failure" — a 409 must not
    // write lastFail, otherwise the start button would be locked as "last start
    // failed" with no in-panel exit (check updates 409s for disabled too).
    const disabledReply = (msg?: string) => Boolean(msg && msg.includes('instance is disabled'))
    try {
      // confirm === true is the consent card's confirmed retry (below) — the
      // service turns it into yes:true and the bridge stages missing pieces
      // directly (no needsConsent again, no auto loop).
      r = await op<{ ok: boolean; detail: string; needsConsent?: boolean; actions?: string[]; verify?: UpVerify }>(
        { op: 'up', id, ...(confirm ? { payload: { confirm: true } } : {}) },
        { id, label: confirm ? words.startStageLabel : words.start }, actx)
    } catch (err) {
      // A lost poll ≠ a failed start (the job may still finish on the peer) —
      // do not write lastFail (never lock the start button as "last start
      // failed"), report the unknown result only.
      if ((err as { pollLost?: boolean }).pollLost) {
        throw new Error(words.pollLostStart((err as Error).message))
      }
      if (disabledReply((err as Error).message)) throw err
      // Failure reconciliation material — "last start failed" is recorded on
      // this card; the hint and the primary action's disabled reason both read
      // it (a direct failure has no job banner to lean on, even less silence).
      patchCard(id, { lastFail: { op: 'up', label: words.start, message: (err as Error).message } })
      throw err
    }
    if (r && r.needsConsent === true) {
      // needsConsent ≠ failure: pieces are missing and not one byte was
      // written. Do not write lastFail (the start button is not locked as
      // "last start failed"); show the list + confirm controls and wait for
      // the user's nod; cancel clears the card. Never auto-retry here —
      // writing to a remote machine must pass through a human. The console
      // summary uses the panel's own wording: the bridge detail is CLI
      // "--yes to proceed" phrasing and the panel has its own confirm
      // controls, so the CLI flag stays off screen.
      patchCard(id, (c) => ({
        upConsent: { actions: r.actions ?? [], detail: r.detail },
        lastFail: undefined,
        ...(c.console && c.console.phase !== 'running' ? { console: { ...c.console, summary: words.consentConsoleSummary } } : {}),
      }))
      return
    }
    if (r && r.ok === false) {
      if (disabledReply(r.detail)) throw new Error(r.detail || words.startFailed)
      patchCard(id, { lastFail: { op: 'up', label: words.start, message: r.detail || words.startFailed }, upConsent: undefined })
      throw new Error(r.detail || words.startFailed)
    }
    // Read-only verification echo: the service appends the verifyAuth payload
    // after a healthy up; it renders as one status line in the existing
    // syncResult slot (the config card's action area; not written while the
    // config card is closed — sync-auth follows the same rule). unknown/refused
    // stay informational: this line never triggers an error banner; up's
    // verdict belongs to manager.up alone.
    const verifyLine = upVerifyLine(r.verify, words)
    patchCard(id, (c) => ({
      lastFail: undefined,
      upConsent: undefined,
      ...(verifyLine && (c.config || c.dialog === 'config') ? { syncResult: verifyLine } : {}),
    }))
  }, id)

  const downNow = (id: string) => run(`down:${id}`, async (actx) => {
    const r = await op<{ ok: boolean; detail: string }>({ op: 'down', id }, { id, label: words.stop }, actx)
    if (r && r.ok === false) throw new Error(r.detail || words.stopFailed)
    // After an explicit stop, "last start failed" no longer describes the
    // situation — clear it.
    patchCard(id, { lastFail: undefined })
  }, id)

  const openUi = (row: InstanceRow) => run(`url:${row.id}`, async () => {
    const reply = await op<{ url: string }>({ op: 'url', id: row.id })
    // The guest sandbox has no allow-popups, so window.open is blocked.
    // host.openUrl is the sanctioned "open externally".
    if (!host) throw new Error(words.noHostOpenUi)
    await host.openUrl(reply.url)
  }, row.id)

  /** Open the pairing card: bind=lan fetches the address menu first (one row
   *  per address); loopback generates the controller-forward link directly —
   *  that is its only correct candidate. Opening clears this card's leftover
   *  sudo state and the old address menu. The whole action shares one gen: the
   *  placeholder and final state land twice without remounting (the placeholder
   *  SubCard is already expanded via defaultOpen). */
  const openPairing = (row: InstanceRow) => run(`paircard:${row.id}`, async (actx) => {
    // Every open/reopen resets "shown" — a new token starts masked; carrying
    // over the previous session's "Show" click would widen the screenshot
    // leak surface.
    const gen = nextGen()
    patchCard(row.id, { sudoPw: '', sudoRetryAddr: '', lan: undefined, linkShown: false, pair: { reply: { ok: true, detail: words.readingLan }, gen } })
    if (row.bind !== 'lan') {
      const reply = await op<PairLink>({ op: 'pairlink', id: row.id }, { id: row.id, label: words.createPairLink }, actx)
      patchCard(row.id, { pair: { reply, gen }, linkShown: false })
      return
    }
    const info = await op<LanInfo>({ op: 'laninfo', id: row.id }, { id: row.id, label: words.readAddresses }, actx)
    patchCard(row.id, {
      lan: { info },
      linkShown: false,
      pair: { reply: { ok: true, detail: info.ok && (info.addresses?.length ?? 0) > 0 ? words.lanInfoHint : (info.detail ?? words.lanNoAddresses) }, gen },
    })
  }, row.id)

  /** A named LAN address becomes the direct candidate (sudoPassword carried
   *  only when needed — used once, discarded). When the card is already open
   *  the old gen is kept (no remount, no collapsed-state reset). */
  const makePairLink = (id: string, opts?: { address?: string; sudoPassword?: string }) => run(
    opts?.address ? `pairlink:${id}:${opts.address}` : `pairlink:${id}`,
    async (actx) => {
      const reply = await op<PairLink>({ op: 'pairlink', id, payload: opts }, { id, label: words.createPairLink }, actx)
      patchCard(id, { sudoPw: '', sudoRetryAddr: reply.needsSudo && opts?.address ? opts.address : '', pair: { reply, gen: card(id).pair?.gen ?? nextGen() }, linkShown: false })
      if (reply.needsSudo || reply.link) {
        // The badge must catch up with what just happened (port opened / still
        // missing the password).
        void op<LanInfo>({ op: 'laninfo', id }).then((info) => patchCard(id, { lan: { info } })).catch(() => { /* the menu staying on old data is still usable */ })
      }
    },
    id,
  )

  const showLogs = (id: string) => run(`logs:${id}`, async () => {
    // The controller-forward log is **this process's** (fetched synchronously);
    // the remote machine's two logs need one ssh (job-shaped). peerlog
    // deliberately carries no ctx/actx: its job poll does not fetchRows every
    // second and must not record this action as "the list was refreshed by
    // polling" — the finish-up refresh still runs.
    const reply = await op<{ lines: string[] }>({ op: 'logs', id, tail: 80 })
    const peer = await op<PeerLogs>({ op: 'peerlog', id, lines: 60 })
    patchCard(id, { logs: { lines: reply.lines ?? [], peer, gen: nextGen(), open: false } })
  }, id)

  const showSecret = (id: string) => run(`secret:${id}`, async () => {
    const reply = await op<{ uiPassword: string; url: string }>({ op: 'uipassword', id })
    // Every open of the UI-password card returns to the masked state (never
    // carrying over the previous "Show").
    patchCard(id, { secret: { url: reply.url, uiPassword: reply.uiPassword, gen: nextGen() }, secretShown: false })
  }, id)

  /** Open the Config diff & sync management dialog. `fresh: true` (menu entry
   *  or first Manage click) resets the tree and fetches a fresh diff; reopening
   *  after a close shows the cached diff and drafted selections without SSH.
   *  Calls openDialog first, then bumpSeq immediately before await op(...) so
   *  openDialog never self-invalidates. Errors swallow into `configError` when
   *  seq and dialog still match so run() never duplicates the banner on the card. */
  const openConfigDiff = (id: string, opts?: { fresh?: boolean }) => {
    const fresh = opts?.fresh === true
    openDialog(id, 'config', fresh
      ? { configError: undefined, syncResult: '', tree: { ...EMPTY_TREE } }
      : { configError: undefined })
    if (!fresh && cardsRef.current[id]?.config) return Promise.resolve()
    const seq = bumpSeq(configDiffSeqRef, id)
    return run(`configdiff:${id}`, async () => {
      try {
        const diff = await op<ConfigDiff>({ op: 'configdiff', id })
        if (disposedRef.current || configDiffSeqRef.current[id] !== seq) return
        patchCard(id, (cur) => ({
          config: { diff, gen: nextGen() },
          configError: undefined,
          ...(fresh
            ? {
                syncResult: '',
                ...(cur.dialog !== 'config' ? { tree: { ...EMPTY_TREE } } : {}),
              }
            : {}),
        }))
      } catch (err) {
        if (disposedRef.current || configDiffSeqRef.current[id] !== seq) return
        if (cardsRef.current[id]?.dialog === 'config') {
          patchCard(id, { configError: (err as Error).message })
        }
        // Swallow: configdiff failure renders in the dialog's own banner + Retry;
        // letting it rethrow into run() would also set card-scoped error and duplicate banners.
      }
    }, id)
  }

  /** Refresh the Config diff inside an already-open dialog: keeps previously
   *  loaded diff visible while spinning (never replaces it with a spinner),
   *  preserves drafted checks/directions, disarms pullArmed, and swallows
   *  errors into `configError` above the still-visible diff. */
  const refreshConfigDiff = (id: string) => {
    patchCard(id, (cur) => ({
      configError: undefined,
      tree: cur.tree.pullArmed ? { ...cur.tree, pullArmed: false } : cur.tree,
    }))
    const seq = bumpSeq(configDiffSeqRef, id)
    return run(`configdiff:${id}`, async () => {
      try {
        const diff = await op<ConfigDiff>({ op: 'configdiff', id })
        if (disposedRef.current || configDiffSeqRef.current[id] !== seq) return
        patchCard(id, (cur) => ({
          config: { diff, gen: cur.config?.gen ?? nextGen() },
          configError: undefined,
        }))
      } catch (err) {
        if (disposedRef.current || configDiffSeqRef.current[id] !== seq) return
        if (cardsRef.current[id]?.dialog === 'config') {
          patchCard(id, { configError: (err as Error).message })
        }
      }
    }, id)
  }

  /** Three region trees + push/pull minimal cover + cover counts: all derived
   *  from the **card-local** config card state. Pure functions (module-level
   *  helpers), each row computes its own at render time — no global memo. */
  function cfgViews(c: ServerCards) {
    if (!c.config) return null
    const t = c.tree
    const trees = {
      add: buildFileTree(c.config.diff.add),
      change: buildFileTree(c.config.diff.change),
      peer: buildFileTree(c.config.diff.peerOnly),
      changePush: buildFileTree(c.config.diff.change.filter((rel) => t.directions[rel] !== true)),
      changePull: buildFileTree(c.config.diff.change.filter((rel) => t.directions[rel] === true)),
    }
    // Split the "one check table, two semantics" ambiguity: push reads
    // checkedPush, pull reads checkedPull (the change region picks the table
    // per leaf direction; the peer region still reads checkedPull). Flipping a
    // check writes only the current direction's table, so push/pull counts
    // never move together again.
    const changeChecked: Record<string, boolean> = {}
    for (const rel of c.config.diff.change) {
      changeChecked[rel] = t.directions[rel] === true ? (t.checkedPull[rel] ?? true) : (t.checkedPush[rel] ?? true)
    }
    return {
      trees,
      changeChecked,
      defaultOpen: c.config.diff.add.length + c.config.diff.change.length + c.config.diff.peerOnly.length < 50,
      push: [...minCover(trees.add, t.checkedPush, true), ...minCover(trees.changePush, t.checkedPush, true)],
      pull: [...minCover(trees.changePull, t.checkedPull, true), ...minCover(trees.peer, t.checkedPull, false)],
      overwrite: leafPaths(trees.changePull).filter((rel) => t.checkedPull[rel] ?? true).length,
      // For the diff region head badges: the change region counts push/pull per
      // direction; the peer region counts explicit "delete" checks (0 = no
      // badge). Candidate counts use the diff arrays directly.
      pushCount: c.config.diff.change.filter((rel) => t.directions[rel] !== true).length,
      pullCount: c.config.diff.change.filter((rel) => t.directions[rel] === true).length,
      deleteCount: leafPaths(trees.peer).filter((rel) => t.checkedDeletes[rel] ?? false).length,
      // Direction-A table: peer-region ☑ = included via the "pull only/delete"
      // segment — a merged view (pull ∨ delete makes it checked); segment
      // exclusivity is maintained by onSegment/onCheck.
      peerMerged: Object.fromEntries(
        c.config.diff.peerOnly.map((rel) => [rel, (t.checkedPull[rel] ?? false) || (t.checkedDeletes[rel] ?? false)]),
      ) as Record<string, boolean>,
    }
  }

  const clearSyncResult = (id: string) => patchCard(id, (c) => ({
    ...(c.config ? { syncResult: '' } : {}),
    ...(c.console && c.console.phase !== 'running' ? { console: undefined } : {}),
  }))

  const syncConfigNow = (id: string, dryRun: boolean) => run(`${dryRun ? 'dryrun' : 'syncconfig'}:${id}`, async (actx) => {
    const c0 = card(id)
    // Key-format contract: a checkedDeletes file key = the bare posix path
    // relative to the peer's config dir (the write-side segment/cascade
    // callbacks store leaf paths); the service matches exactly against the
    // peerOnly allowlist (syncconfig → planConfigSync; unmatched entries are
    // dropped silently); a `key:` prefix denotes the config-key family
    // (collection:key). Historical defect (fixed): this used to require a
    // `file:` prefix that the write side never produced — deletes was always
    // empty and checked file deletions never reached the payload.
    const deletes = Object.entries(c0.tree.checkedDeletes).filter(([k, v]) => v && !k.startsWith('key:')).map(([k]) => k)
    const keyDeletes = Object.entries(c0.tree.checkedDeletes).filter(([k, v]) => v && k.startsWith('key:')).map(([k]) => k.slice(4))
    // Terminal shape of tree checks: `only` uses the minimal cover (whole
    // checked directories are sent as directories, the bridge expands by
    // prefix). An empty array is a valid choice (push only the merged config
    // document). An UNTOUCHED tree names no explicit selection: the payload
    // omits `only` and the record's sync scope decides (no scope = every
    // entry, byte-identical to always sending the full set). Any tree
    // interaction makes the selection explicit and overrides the scope.
    const views = cfgViews(c0)
    const only = views ? views.push : []
    const treeTouched = Object.keys(c0.tree.checkedPush).length > 0
      || Object.keys(c0.tree.checkedPull).length > 0
      || Object.keys(c0.tree.directions).length > 0
    // Writes close the Config dialog immediately upon acceptance and hand off
    // to the card's OperationConsole; read-only dry-runs stay in-dialog.
    if (!dryRun) closeDialog(id, 'config')
    // When op throws (job error / initial POST failure / poll interruption)
    // the config card's previous syncResult (an old OK or another action's OK)
    // must be cleared — otherwise an old OK and the card-level error banner
    // share the screen.
    try {
      const r = await op<{ ok: boolean; detail: string }>({ op: 'syncconfig', id, payload: { deletes, keyDeletes, only: treeTouched ? only : undefined, dryRun } }, { id, label: dryRun ? words.busyDryRun : words.busySyncConfig }, actx)
      const diff = await op<ConfigDiff>({ op: 'configdiff', id })
      patchCard(id, (cur) => ({
        syncResult: words.resultLine(r.ok ? words.syncOk : words.syncFail, r.detail),
        config: { diff, gen: cur.config?.gen ?? nextGen() },
      }))
    } catch (err) {
      clearSyncResult(id)
      throw err
    }
  }, id)

  const pullNow = (id: string, dryRun: boolean) => run(`${dryRun ? 'pulldry' : 'pullfiles'}:${id}`, async (actx) => {
    const paths = cfgViews(card(id))?.pull ?? []
    if (paths.length === 0) return
    if (!dryRun) closeDialog(id, 'config')
    try {
      const r = await op<{ ok: boolean; detail: string }>({ op: 'pullfiles', id, payload: { paths, dryRun } }, { id, label: dryRun ? words.busyPullDry : words.busyPullFiles }, actx)
      const diff = await op<ConfigDiff>({ op: 'configdiff', id })
      patchCard(id, (cur) => ({
        syncResult: words.resultLine(r.ok ? words.syncOk : words.syncFail, r.detail),
        config: { diff, gen: cur.config?.gen ?? nextGen() },
        tree: { ...cur.tree, pullArmed: false },
      }))
    } catch (err) {
      clearSyncResult(id)
      throw err
    }
  }, id)

  const ignorePattern = (id: string, pattern: string) => run(`ignore:${id}`, async () => {
    // The configdiff re-read below deliberately carries no ctx/actx (its job
    // poll does not fetchRows) — this action's finish-up refresh must not be
    // recorded as already done by polling.
    await op({ op: 'ignoreadd', id, payload: { pattern } })
    const diff = await op<ConfigDiff>({ op: 'configdiff', id })
    patchCard(id, { config: { diff, gen: card(id).config?.gen ?? nextGen() } })
  }, id)

  const unignorePattern = (id: string, pattern: string) => run(`unignore:${id}`, async () => {
    await op({ op: 'ignoreremove', id, payload: { pattern } })
    const diff = await op<ConfigDiff>({ op: 'configdiff', id })
    patchCard(id, { config: { diff, gen: card(id).config?.gen ?? nextGen() } })
  }, id)

  /** The Sync scope card's write (the ignore table's immediate-write pattern:
   *  one op per change, no apply button). The patch reply's record — already
   *  normalize-sanitized — is the truth that lands in card state; no
   *  configdiff round trip is spent on it. An empty map is the explicit "back
   *  to default" shape and reads back as undefined (no scope = every entry
   *  both ways). */
  const applyScope = (id: string, next: Record<string, string> | undefined) => run(`scope:${id}`, async () => {
    const body = next && Object.keys(next).length > 0 ? next : {}
    const r = await op<{ instance?: { syncScope?: Record<string, string> } }>({ op: 'patch', id, payload: { syncScope: body } })
    patchCard(id, (c) => (c.config ? { config: { ...c.config, diff: { ...c.config.diff, syncScope: r.instance?.syncScope } } } : {}))
  }, id)

  const setScopeDirection = (id: string, entry: string, direction: string) => {
    const current = card(id).config?.diff.syncScope ?? {}
    const next = { ...current }
    if (direction === 'push' || direction === 'pull' || direction === 'skip') next[entry] = direction
    else delete next[entry]
    return applyScope(id, next)
  }

  const resetScope = (id: string) => applyScope(id, undefined)

  const syncAuthNow = (id: string) => run(`syncauth:${id}`, async (actx) => {
    // On failure (including op throws: job error / poll interruption / initial
    // POST failure) the config card's previous success echo must be cleared —
    // otherwise an old "OK …" line and the card-level error banner contradict
    // each other on screen. ok:false is handed to run for the card banner.
    let r: { ok: boolean; detail: string }
    try {
      r = await op<{ ok: boolean; detail: string }>({ op: 'syncauth', id }, { id, label: words.busySyncAuth }, actx)
    } catch (err) {
      clearSyncResult(id)
      throw err
    }
    // When triggered from the drift row directly (no config loaded and dialog
    // not open), syncResult is not written — success feedback is the drift
    // badge disappearing on refresh, failure is the card error banner. When
    // triggered from the Config dialog (which closes on accept) or when config
    // is loaded, syncResult lands once in the mutually-exclusive slot (card
    // summary row while closed, inside dialog if reopened).
    if (!r.ok) {
      clearSyncResult(id)
      throw new Error(r.detail || words.syncAuthNoReason)
    }
    // Wording mapping: staged/partial/unknown are not "success" — the prefix
    // word degrades honestly; only verified counts as success.
    const state = (r as { credentialState?: string }).credentialState
    const word = state === 'staged' ? words.credStaged
      : state === 'partial' ? words.credPartial
        : state === 'unknown' ? words.credUnknown
          : words.syncOk
    patchCard(id, (c) => (c.config || c.dialog === 'config' ? { syncResult: words.resultLine(word, r.detail) } : {}))
  }, id)

  const loadExtList = (id: string) => {
    bumpSeq(extGateSeqRef, id)
    patchCard(id, { extConfirm: undefined })
    return run(`extlist:${id}`, async () => {
      const list = await op<ExtensionsListOutcome>({ op: 'extlist', id })
      patchCard(id, (c) => ({
        ext: {
          gen: c.ext?.gen ?? 0,
          list,
          selected: mergeSelected(c.ext?.selected, list),
          carryGrants: c.ext?.carryGrants ?? false,
          result: c.ext?.result,
        },
      }))
    }, id)
  }

  /** The real extensions sync. `opts` is the click-time snapshot: the gate's
   *  safe path and the armed confirm both pass it verbatim, so the run set
   *  equals the classified set in BOTH dimensions by construction. */
  const syncExtNow = (id: string, opts?: { ids?: string[]; carryGrants?: boolean }) => run(`extsync:${id}`, async (actx) => {
    const st = card(id).ext
    const ids = opts?.ids ?? (st ? Object.entries(st.selected).filter(([, v]) => v).map(([k]) => k) : [])
    const carryGrants = opts ? opts.carryGrants === true : st?.carryGrants === true
    if (ids.length === 0) return
    try {
      const r = await op<ExtensionSyncOutcome>(
        { op: 'extsync', id, payload: { ids, carryGrants } },
        { id, label: words.busyExtSync },
        actx,
      )
      const list = await op<ExtensionsListOutcome>({ op: 'extlist', id })
      patchCard(id, (c) => ({
        ext: {
          gen: c.ext?.gen ?? 0,
          list,
          selected: mergeSelected(c.ext?.selected, list),
          carryGrants: c.ext?.carryGrants ?? false,
          result: words.resultLine(r.ok ? words.syncOk : words.syncFail, r.detail),
        },
      }))
    } catch (err) {
      patchCard(id, (c) => (c.ext ? { ext: { ...c.ext, result: '' } } : {}))
      throw err
    }
  }, id)

  /** The extensions gate (conditional gating): captures a monotonic sequence
   *  number and snapshots BOTH dimensions (`ids` + `carryGrants`) at click
   *  time, runs a ctx-less dry-run, and bails cleanly if the user closed the
   *  dialog, switched dialogs, refreshed, or edited a checkbox/grant toggle
   *  mid-gate. Provably safe plans close the dialog and run immediately unless
   *  a write lock appeared mid-gate (which arms inline with `lockBlocked`);
   *  destructive plans arm inline `.oc-modal-confirm` inside `.oc-modal-body`. */
  const extGate = (id: string) => run(`extgate:${id}`, async () => {
    const st = card(id).ext
    const ids = st ? Object.entries(st.selected).filter(([, v]) => v).map(([k]) => k) : []
    const carryGrants = st?.carryGrants === true
    if (ids.length === 0) return
    const seq = bumpSeq(extGateSeqRef, id)
    // Ctx-less on purpose (the logs-card pattern): the gate read must not
    // seize the card's operation console.
    const plan = await op<ExtensionSyncOutcome>({ op: 'extsync', id, payload: { ids, carryGrants, dryRun: true } })
    if (disposedRef.current || extGateSeqRef.current[id] !== seq || cardsRef.current[id]?.dialog !== 'extensions') return
    if (plan.ok === false) throw new Error(plan.detail || words.opFailed)
    const destructive = plan.results.some((r) => ids.includes(r.id) && r.action !== 'unchanged')
      || plan.results.some((r) => ids.includes(r.id) && r.action === 'skipped')
      || ids.some((extId) => !plan.results.some((r) => r.id === extId))
    if (!destructive) {
      // The lock check reads the REF, not the closure-captured state.
      if (writeLocksRef.current[id] !== undefined) {
        patchCard(id, { extConfirm: { ids, carryGrants, plan, lockBlocked: true } })
        return
      }
      closeDialog(id, 'extensions')
      await syncExtNow(id, { ids, carryGrants })
      return
    }
    patchCard(id, { extConfirm: { ids, carryGrants, plan, lockBlocked: false } })
  }, id)

  const loadPrefsInfo = (id: string) => {
    bumpSeq(prefsGateSeqRef, id)
    patchCard(id, { prefsConfirm: undefined })
    return run(`prefsinfo:${id}`, async () => {
      const info = await op<PrefsInfoOutcome>({ op: 'prefsinfo', id })
      patchCard(id, (c) => ({
        prefs: {
          gen: c.prefs?.gen ?? 0,
          info,
          selected: mergePrefsSelected(c.prefs?.selected, info),
          result: c.prefs?.result,
        },
      }))
    }, id)
  }

  /** The real preferences carry — snapshot discipline identical to
   *  syncExtNow, one dimension narrower (files only). */
  const syncPrefsNow = (id: string, opts?: { files?: PrefsCarryFile[] }) => run(`prefsync:${id}`, async (actx) => {
    const st = card(id).prefs
    const files = opts?.files ?? (st ? PREFS_FILES.filter((file) => st.selected[file]) : [])
    if (files.length === 0) return
    try {
      const r = await op<PrefsSyncOutcome>(
        { op: 'prefssync', id, payload: { files, dryRun: false } },
        { id, label: words.busyPrefs },
        actx,
      )
      const info = await op<PrefsInfoOutcome>({ op: 'prefsinfo', id })
      patchCard(id, (c) => ({
        prefs: {
          gen: c.prefs?.gen ?? 0,
          info,
          selected: mergePrefsSelected(c.prefs?.selected, info),
          result: words.resultLine(r.ok ? words.syncOk : words.syncFail, r.detail),
        },
      }))
    } catch (err) {
      patchCard(id, (c) => (c.prefs ? { prefs: { ...c.prefs, result: '' } } : {}))
      throw err
    }
  }, id)

  /** The preferences gate — mirror of extGate using prefsGateSeqRef and
   *  cardsRef.current[id]?.dialog === 'prefs'. */
  const prefsGate = (id: string) => run(`prefsgate:${id}`, async () => {
    const st = card(id).prefs
    const files = st ? PREFS_FILES.filter((file) => st.selected[file]) : []
    if (files.length === 0) return
    const seq = bumpSeq(prefsGateSeqRef, id)
    // Ctx-less (see extGate).
    const plan = await op<PrefsSyncOutcome>({ op: 'prefssync', id, payload: { files, dryRun: true } })
    if (disposedRef.current || prefsGateSeqRef.current[id] !== seq || cardsRef.current[id]?.dialog !== 'prefs') return
    if (plan.ok === false) throw new Error(plan.detail || words.opFailed)
    const planByFile = new Map((plan.plan ?? []).map((p) => [p.file, p]))
    const safe = files.every((file) => {
      const row = planByFile.get(file)
      return row !== undefined && (row.state === 'new' || row.state === 'same')
    })
    if (safe) {
      // Ref read, not the closure-captured state (see extGate).
      if (writeLocksRef.current[id] !== undefined) {
        patchCard(id, { prefsConfirm: { files, plan, lockBlocked: true } })
        return
      }
      closeDialog(id, 'prefs')
      await syncPrefsNow(id, { files })
      return
    }
    patchCard(id, { prefsConfirm: { files, plan, lockBlocked: false } })
  }, id)

  const openExtDialog = (id: string) => {
    openDialog(id, 'extensions')
    if (!cardsRef.current[id]?.ext?.list && !busyHas(id, `extlist:${id}`)) {
      void loadExtList(id)
    }
  }

  const openPrefsDialog = (id: string) => {
    openDialog(id, 'prefs')
    if (!cardsRef.current[id]?.prefs?.info && !busyHas(id, `prefsinfo:${id}`)) {
      void loadPrefsInfo(id)
    }
  }

  /** Cleanup popup: opens instantly and fires the preparation read (a ctx-less
   *  prune dry-run — headless poll, no console, no write lock; the `cleanupprobe`
   *  label is deliberately absent from WRITE_BUSY_WORDS). A failure lands in
   *  the popup's own banner (never on the card, never a self-close). */
  const openCleanup = (id: string) => {
    openDialog(id, 'cleanup', { cleanup: {} })
    void run(`cleanupprobe:${id}`, async () => {
      try {
        const plan = await op<PruneOutcome>({ op: 'prune', id, payload: { dryRun: true } })
        patchCard(id, (c) => (c.cleanup ? { cleanup: { ...c.cleanup, plan } } : {}))
      } catch (err) {
        patchCard(id, (c) => (c.cleanup ? { cleanup: { ...c.cleanup, failed: (err as Error).message } } : {}))
      }
    }, id)
  }

  /** Cleanup confirm: the one explicit write — op `prune` without dryRun, a
   *  job with the `prune` kind under the write lock, carried by the operation
   *  console (the popup is a gate, not a run surface). */
  const pruneNow = (id: string) => run(`prune:${id}`, async (actx) => {
    const r = await op<PruneOutcome>({ op: 'prune', id }, { id, label: words.busyPrune }, actx)
    if (r && r.ok === false) throw new Error(r.detail || words.opFailed)
    patchCard(id, (cur) => ({
      cleanup: undefined,
      ...(cur.dialog === 'cleanup' ? { dialog: undefined } : {}),
    }))
  }, id)

  /** Remove confirm: one op, one job — stop → prune (when opted) → record
   *  removal service-side, one verdict. The card cannot host the terminal
   *  verdict (the terminal tick reconciles the list first and the card
   *  unmounts), so pollJob's RETURN value renders the page-scoped banner.
   *  dropCard stays as belt-and-braces hygiene. */
  const deleteNow = (id: string, cleanup: boolean) => run(`delete:${id}`, async (actx) => {
    const verdict = await op<DeleteVerdict>(
      { op: 'delete', id, ...(cleanup ? { payload: { cleanup: true } } : {}) },
      { id, label: cleanup ? words.busyDeleteCleanup : words.busyDelete },
      actx,
    )
    dropCard(id)
    if (verdict && (verdict as DeleteVerdict).record === 'removed') showRemoveVerdict(verdict)
  }, id)

  /** The remove popup's lazy victims probe: fires on first toggle-on (and
   *  again after a failed probe — idle semantics); a settled plan is reused,
   *  never re-probed. The response settles `probe` on EVERY landing,
   *  regardless of the checkbox's current state: unchecking mid-probe must not
   *  drop the response (a stuck 'running' would block confirm until the popup
   *  is reopened — checked governs opt-in, probe governs the fetch lifecycle).
   *  A failure disables the checkbox UNCHECKED (cleanup is not offered — the
   *  wording says only the record is removed; removal itself stays available).
   *  Ctx-less, same read class as the cleanup popup's plan. */
  const probeRemoveCleanup = (id: string) => {
    patchCard(id, (c) => (c.removeCleanup ? { removeCleanup: { ...c.removeCleanup, probe: 'running' } } : {}))
    void run(`cleanupprobe:${id}`, async () => {
      try {
        const plan = await op<PruneOutcome>({ op: 'prune', id, payload: { dryRun: true } })
        patchCard(id, (c) => (c.removeCleanup ? { removeCleanup: { ...c.removeCleanup, probe: 'done', plan } } : {}))
      } catch {
        patchCard(id, (c) => (c.removeCleanup ? { removeCleanup: { checked: false, probe: 'failed' } } : {}))
      }
    }, id)
  }

  const copy = async (label: string, text: string, scope = 'page') => {
    if (!host) throw new Error(words.noHostClipboard)
    await run(label, async () => { await host.writeClipboard(text) }, scope)
  }

  const channelLatest = defaults?.latestPack?.version
  /** Engine channel latest (npm dist-tags.latest); undefined when it cannot be
   *  looked up and the badge never appears. */
  const channelEngineLatest = defaults?.engineLatest?.version

  return (
    <div className="oc-stack">
      {/* The page-level error (list read failure) has exactly one source — the
          banner. kind='load' means the service is unreachable: it carries
          "retry" plus how to start the service — an error without a next step
          is just noise. Other page-level errors (form validation etc.) keep a
          neutral title and never pose as service failures. While it shows the
          empty state is hidden — the request failed and we cannot claim
          "there are no servers". */}
      {error?.scope === 'page' ? (
        error.kind === 'load' ? (
          <KitBanner
            tone="error"
            title={words.loadFailTitle}
            body={words.loadFailBody(error.message)}
            action={{ label: words.retryLabel, onClick: () => void run('refresh', async () => refresh()) }}
          />
        ) : (
          <KitBanner tone="error" title={words.errorTitle} body={error.message} />
        )
      ) : null}

      {/* Remove verdict banner (page-scoped, card-independent — the removed
          card dies with the record before any card-scoped verdict could
          render; see showRemoveVerdict). Success when cleanup verified;
          warning when the stop or the opted cleanup did not verify — the
          plain wording of what did and did not happen, never a green claim
          for an unverified one. */}
      {removeVerdict ? (
        <KitBanner tone={removeVerdict.tone} title={words.removeVerdictTitle} body={removeVerdict.line} action={{ label: words.removeVerdictDone, onClick: () => setRemoveVerdict(null) }} />
      ) : null}

      <span className="oc-muted oc-sm">{words.pageIntro}</span>
      <div className="oc-row oc-row-between">
        <h1 className="oc-group-head">
          {words.serversHeading}
          <span className="oc-group-count">
            {/* While the form is open the group head neither counts nor says
                "nothing added" — the form is the single current truth; counting
                resumes back on the list. */}
            {form ? undefined
              : error?.scope === 'page'
                ? undefined
                : loading && rows.length === 0
                  ? words.loadingList
                  : rows.length > 0 ? words.serversCount(rows.length) : words.serversNone}
          </span>
        </h1>
        <div className="oc-row">
          {/* "Cancel" exists only at the form's bottom — the group head's
              add/cancel toggle button retires with the form; "refresh" is also
              noise while filling (the list is mutually hidden), so it goes
              too. "Add server" appears only for a non-empty list: the empty
              state has its own primary button of the same name. */}
          {!form && rows.length > 0 ? (
            <KitButton size="sm" label={words.addServer} variant="default" loading={busyHas('page', 'defaults')} onClick={() => openForm()} />
          ) : null}
          {!form ? <KitButton size="sm" label={words.refreshLabel} variant="ghost" loading={busyHas('page', 'refresh')} onClick={() => void run('refresh', () => refreshWithVerdict())} /> : null}
        </div>
      </div>

      {/* First-paint skeleton: the first read is no longer one "reading…" line —
          three skeletons shaped like real cards (title/badge/two fact lines/
          divider/action slot), shimmer sweeping slowly left→right; the list
          replaces the whole block on arrival so layout never jumps from one
          line to three cards. While the form is open the list side (skeleton/
          empty/cards) is mutually hidden — "form + list + a running job" three
          states coexisting was a real defect (the start button stayed clickable
          for the machine being edited). The job keeps running service-side;
          console/chip state is kept per card, the 15s poll still reconciles,
          and closing the form reveals the latest. */}
      {!form && loading && rows.length === 0 ? (
        <div className="oc-col">
          {[0, 1, 2].map((i) => (
            <div className="oc-card" aria-hidden="true" data-testid="oc-skeleton-card" key={i}>
              <div className="oc-row oc-row-between">
                <span className="oc-skel oc-skel-title" />
                <span className="oc-skel oc-skel-badge" />
              </div>
              <span className="oc-skel oc-skel-line oc-skel-line-60" />
              <span className="oc-skel oc-skel-line oc-skel-line-40" />
              <div className="oc-card-rule" />
              <div className="oc-row">
                <span className="oc-skel oc-skel-btn" />
                <span className="oc-skel oc-skel-btn" />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {form ? (
        <div className="oc-card">
          <span className="oc-card-title">{form.id ? words.editServer(form.name || form.id) : words.addServer}</span>
          {/* Edit-mode save failures scope the error to form.id (save's run
              scope), while the row card that renders error?.scope === row.id is
              mutually hidden by the form — without a banner here, clearing the
              host and saving (or a 400 from patch) would show nothing until the
              user presses Cancel. Add-mode scope='page' uses the top banner and
              does not repeat it here. */}
          {form.id && error?.scope === form.id ? (
            <div className="oc-in"><KitBanner tone="error" title={words.errorTitle} body={error.message} /></div>
          ) : null}
          {/* First screen = the 3 required fields (name/host/user) + login
              method; the other 6 fields with usable defaults and the 2
              connection switches live in "Advanced (optional)". Fields all
              live in the form state object; the first screen renders a subset:
              save always carries every field. Three-part layout: the first
              screen splits into "Connection" (name/host/user) and "Login"
              (login method + SSH password); the SSH password no longer gets an
              empty placeholder cell — the login section lays out its own two
              columns, the password field appears only in this section's right
              column, and the section above and below shift by zero pixels. */}
          <KitSeparator label={words.formSectionConnect} />
          <div className="oc-form">
            <div className="oc-form-cell">
              <KitField label={words.fieldName} value={form.name} onChange={(v) => setForm({ ...form, name: v })} placeholder={words.namePlaceholder} />
            </div>
            <div className="oc-form-cell">
              {/* host/user/port/key-path are linked fields: a hand edit drops
                  the alias (editLinkedField; programmatic writes pass the ref
                  guard — the -G refinement never does). */}
              <KitField label={words.fieldHost} value={form.host} mono onChange={(v) => editLinkedField('host', v)} placeholder={words.hostPlaceholder} />
            </div>
            <div className="oc-form-cell">
              <KitField label={words.fieldUser} value={form.user} mono onChange={(v) => editLinkedField('user', v)} placeholder={words.userPlaceholder} />
            </div>
          </div>
          <KitSeparator label={words.formSectionLogin} />
          <div className="oc-form">
            <div className="oc-form-cell">
              {/* Option principle: two mutually exclusive options use a
                  segmented control (visible controls), not a dropdown; the
                  selected option's hint moves below the segment, not one word
                  lost. */}
              <KitSegmented
                label={words.fieldAuthMode}
                value={form.sshAuth}
                options={[
                  { id: 'key', label: words.authKey, hint: words.authKeyHint },
                  { id: 'password', label: words.authPassword, hint: words.authPasswordHint },
                ]}
                onChange={(id) => setForm({ ...form, sshAuth: id === 'password' ? 'password' : 'key' })}
              />
            </div>
            {form.sshAuth === 'password' ? (
              <div className="oc-form-cell">
                <KitField
                  label={words.fieldSshPassword}
                  value={form.sshPassword}
                  password
                  onChange={(v) => setForm({ ...form, sshPassword: v })}
                  placeholder={form.id ? words.sshPasswordKeep : words.sshPasswordNew}
                  helper={words.sshPasswordHelper}
                />
              </div>
            ) : null}
            {form.sshAuth === 'key' ? (
              <div className="oc-form-cell-wide">
                {/* Key quick-pick: local identity material is enumerated when
                    the form opens; no pick = the current default identity +
                    agent (zero regression). Hand-typed paths are first-class —
                    a key may live at any path outside ~/.ssh.
                    oc-form-cell-wide does not carry the oc-form-cell class: the
                    existing guard assertion "login section has 1 cell (key
                    mode has no password cell)" must not be distorted by the
                    picker. */}
                <SshKeyPick
                  list={sshIdList}
                  words={words}
                  valuePath={form.sshKeyPath}
                  valueAlias={form.sshAlias}
                  resolved={aliasRes && aliasRes.alias === form.sshAlias ? aliasRes.res : null}
                  onPick={applyAliasPick}
                  onEditPath={(v) => editLinkedField('sshKeyPath', v)}
                  onResetPick={resetAliasPick}
                />
              </div>
            ) : null}
          </div>

          {/* The remaining 6 fields with usable defaults + 2 connection
              switches + the auto-decision note live in the "Advanced (optional)"
              disclosure — the only collapse level (≤2). The SDK has no collapse
              primitive: a local disclosure (bare button + aria-expanded
              driving the chevron). The LAN exposure warning lives in the same
              cell as "Access scope": it is a consequence display, not a field,
              and takes no grid column. */}
          <button
            type="button"
            className="oc-form-advanced"
            aria-expanded={advancedOpen}
            data-testid="form-advanced-toggle"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <KitIcon name="chevron" size={12} />
            <span>{words.advancedToggle}</span>
          </button>
          {advancedOpen ? (
            <div className="oc-col">
              <div className="oc-form">
                <div className="oc-form-cell">
                  <KitField label={words.fieldSshPort} value={form.port} mono onChange={(v) => editLinkedField('port', v)} />
                </div>
                <div className="oc-form-cell">
                  <KitSegmented
                    label={words.fieldProvision}
                    value={form.provision}
                    options={[
                      { id: 'push', label: words.provisionPush, hint: words.provisionPushHint },
                      { id: 'reuse', label: words.provisionReuse, hint: words.provisionReuseHint },
                    ]}
                    onChange={(id) => setForm({ ...form, provision: id === 'reuse' ? 'reuse' : 'push' })}
                  />
                </div>
                <div className="oc-form-cell">
                  <KitSegmented
                    label={words.fieldEgress}
                    value={form.egress}
                    options={[
                      { id: 'auto', label: words.egressAutoForm, hint: words.egressAutoHint },
                      { id: 'relay', label: words.egressRelayForm, hint: words.egressRelayHint },
                      { id: 'direct', label: words.egressDirectForm, hint: words.egressDirectHint },
                    ]}
                    onChange={(id) => setForm({ ...form, egress: id === 'relay' ? 'relay' : id === 'direct' ? 'direct' : 'auto' })}
                  />
                </div>
                <div className="oc-form-cell">
                  <KitSegmented
                    label={words.fieldBind}
                    value={form.bind}
                    options={[
                      { id: 'loopback', label: words.bindLoopback, hint: words.bindLoopbackHint },
                      { id: 'lan', label: words.bindLan, hint: words.bindLanHint },
                    ]}
                    onChange={(id) => setForm({ ...form, bind: id === 'lan' ? 'lan' : 'loopback' })}
                  />
                  {/* Choosing "LAN direct" gets its own exposure warning line —
                      the consequence must not hide inside the option hint. */}
                  {form.bind === 'lan' ? (
                    <div className="oc-row">
                      <span className="oc-icon oc-warn"><KitIcon name="warn" size={14} /></span>
                      <span className="oc-xs oc-warn">{words.bindLanWarning}</span>
                    </div>
                  ) : null}
                </div>
                <div className="oc-form-cell">
                  <KitField
                    label={words.fieldInstancePort}
                    value={form.instancePort}
                    mono
                    onChange={(v) => setForm({ ...form, instancePort: v })}
                    helper={defaults ? words.instancePortHelper(defaults.instancePort) : undefined}
                  />
                </div>
                <div className="oc-form-cell">
                  <KitField
                    label={words.fieldLocalPort}
                    value={form.localPort}
                    mono
                    onChange={(v) => setForm({ ...form, localPort: v })}
                    helper={defaults
                      ? words.localPortHelper(defaults.localPort, defaults.taken.length ? defaults.taken.join(', ') : words.portTakenNone)
                      : undefined}
                  />
                </div>
              </div>

              <KitSeparator label={words.formSectionBehavior} />
              <div className="oc-row">
                <KitSwitch label={words.switchReconnect} checked={form.reconnect} onChange={(v) => setForm({ ...form, reconnect: v })} />
                <KitSwitch label={words.switchRestore} checked={form.restoreOnStart} onChange={(v) => setForm({ ...form, restoreOnStart: v })} />
              </div>

              <KitSeparator label={words.formSectionAuto} />
          <div className="oc-xs oc-muted">
            {words.autoTierLine(defaults ? words.autoTierGlibcNote : '', defaults?.nodeRuntime ?? '…')}
          </div>
          <div className="oc-xs oc-muted">
            {defaults?.latestPack?.version
              ? words.pinLineLatest(defaults.latestPack.version, defaults.enginePin, channelEngineLatest ? words.pinEngineFollowVer(channelEngineLatest) : words.pinEngineFollow)
              : defaults?.latestPack?.error
                ? words.pinLineError(defaults.latestPack.error, defaults.appVersion, defaults.enginePin)
                : words.pinLinePlain(defaults?.appVersion ?? '…', defaults?.enginePin ?? '…')}
          </div>
          <div className="oc-xs oc-muted">{words.uiPasswordNote}</div>
            </div>
          ) : null}

          {/* "Cancel" exists exactly once on the page. Footer order follows
              the modal convention: the escape hatch (cancel) sits on the left,
              the advancing action (save/add) on the right. */}
          <div className="oc-row">
            <KitButton size="sm" variant="ghost" label={words.cancelLabel} disabled={busyHas(form.id ?? 'page', 'save')} onClick={() => setForm(null)} />
            {/* save's busy key is this card's id (not `${op}:${id}`) — that is
                exactly why it previously escaped the same-card mutex — so the
                lock is applied explicitly here (lock source writeLocks): while
                a write runs on this card, save is disabled. */}
            <KitButton
              size="sm"
              label={form.id ? words.saveLabel : words.addLabel}
              disabled={form.id ? writeLocks[form.id] !== undefined : false}
              title={form.id && writeLocks[form.id] ? words.saveLockTitle(busyReason(writeLocks[form.id], locale)) : undefined}
              loading={busyHas(form.id ?? 'page', 'save')}
              onClick={() => void save()}
            />
          </div>
        </div>
      ) : null}

      {/* Centered empty state: KitEmpty is centered by itself; the wrapper lets
          it claim the remaining height instead of stalling at the top third. */}
      {!loading && !form && !error && rows.length === 0 ? (
        <div className="oc-empty-center">
          <KitEmpty
            title={words.emptyTitle}
            body={words.emptyBody}
            action={{ label: words.addServer, onClick: () => openForm() }}
          />
        </div>
      ) : null}

      {/* Mutual exclusion: while the form is open the list is hidden as a
          whole — the machine being edited no longer keeps its full action set
          below the form (the start button stayed clickable mid-edit). */}
      {!form && rows.map((row) => {
        const st = row.status
        const state = stateLabel(st?.state, locale)
        const isUp = st?.state === 'online'
        // enabled=false is a configuration fact — the panel offers no
        // clickable start/check-updates, otherwise the service 409 would lock
        // the start button as "last start failed" with no in-panel exit.
        const isDisabled = st?.state === 'disabled'
        // "Installed or not" looks at one thing only: whether OpenCode was
        // detected. Being online is itself evidence.
        const provisioned = Boolean(st?.engine) || isUp
        const address = `${row.user ? `${row.user}@` : ''}${row.host}:${row.port}`
        const c = card(row.id)
        const cfg = cfgViews(c)
        const extState = c.ext
        const extList = extState?.list
        const prefsState = c.prefs
        const prefsInfo = prefsState?.info
        /** The plan card's channel latest wins (fresher); otherwise the copy
         *  fetched at mount. */
        const planLatest = c.plan && c.plan.reply.latestPack && 'version' in c.plan.reply.latestPack ? c.plan.reply.latestPack.version : channelLatest
        const upgradeTo = !isDisabled && provisioned && isNewerSemver(planLatest, row.appVersion) ? planLatest : undefined
        /** The engine follows the channel too — when the installed OpenCode is
         *  older than the npm channel latest, hint it (the real decision lives
         *  in upgrade, never downgrades). */
        const engineUpgradeTo = !isDisabled && provisioned && isNewerSemver(channelEngineLatest, st?.engine?.version) ? channelEngineLatest : undefined
        const isMgmtDialogOpen = c.dialog === 'config' || c.dialog === 'extensions' || c.dialog === 'prefs'
        /** Credential drift: a badge only when a verdict exists and says
         *  drift; match is good news and stays quiet, unknown is "not probed",
         *  not bad news. */
        const authDrift = st?.auth?.sync === 'drift' ? st.auth : undefined
        const showVersion = st?.liveApp ?? st?.app
        /** The single fact behind a failed start. The hint and the primary
         *  action's disabled reason both read it; a start currently in
         *  progress is not a failure (that is loading). */
        const startFail = c.lastFail?.op === 'up' && !isUp && !isDisabled && !busyHas(row.id, `up:${row.id}`) ? c.lastFail : undefined
        // The error text may already carry a "start failed:" prefix; strip it
        // before composing "Last start failed —" so the screen never reads
        // "Last start failed — start failed: …" with the prefix twice.
        const startFailMessage = startFail ? startFail.message.replace(/^start failed:\s*/i, '').replace(/^failed to start(?: instance)?:\s*/i, '') : ''
        /** Same-card write mutex — while a write runs, the other write buttons
         *  are disabled (with a reason title). Logs/details/open UI/check
         *  updates (read-only) are exempt: jobs run up to 10 minutes and a
         *  failure window is exactly when they are needed. The lock source is
         *  writeLocks (touched only by write actions); busy is a label set for
         *  the same scope, so exempted actions coexist with a running write
         *  job and each finish removes only its own label. */
        const writeBusy = writeLocks[row.id]
        const writeLockTitle = writeBusy ? words.writeLockTitle(busyReason(writeBusy, locale)) : undefined
        /** The remove popup's cleanup rider: while the victims probe is in
         *  flight confirm is disabled (the consent must see the list it
         *  consents to); a landed plan (zero victims included) or an
         *  unreachable peer keeps confirm alive — removal is the primary
         *  action the user has already decided on. */
        const rc = c.removeCleanup
        const confirmBlockedByProbe = rc?.checked === true && rc.probe === 'running'
        const cleanupOpted = rc?.checked === true && rc.probe === 'done'
        const startLockTitle = startFail
          ? words.startLockTitle(startFailMessage)
          : writeLockTitle
        /** The head action badge (at most 1 per card, tone=warning): aggregates
         *  lastFail / credential drift / FAIL gate / pending confirmation —
         *  "needs handling" facts converge from prose rows and button titles
         *  into one place (the official top status badge shape). Passive
         *  badge; the title states the first cause. */
        const planFails = c.plan ? c.plan.reply.actions.filter((a) => a.startsWith('FAIL')) : []
        const consentWaiting = Boolean(c.upConsent) && !isUp && !isDisabled
        const needsAttention = Boolean(startFail) || consentWaiting || Boolean(authDrift) || planFails.length > 0
        const attentionTitle = startFail
          ? words.attentionStartFail
          : consentWaiting
            ? words.attentionConsent
            : authDrift
              ? words.attentionAuthDrift
              : words.attentionPlanFails(planFails.length)
        /** The kebab collects only the four low-frequency items (UI password /
            config diff / edit / remove) + two state-advancing items — "stop"
            (production-safety friction: a mis-tap stops the machine) and
            "upgrade to X" (asymmetric risk on production machines, pulled out
            of the primary button slot; the entry merged into one place).
            "Check updates" is the read-only reconciliation exit (exempt, still
            clickable). Write items (stop/upgrade) disable inside the write
            lock; MenuItem has no title slot — the disabled reason goes through
            KitMenu's title prop onto the SDK trigger button itself (.oc-sdk-btn,
            the only box-generating element; the .oc-kit/.oc-menu-more wrappers
            are display:contents), visible on hover. */
        const menuItems: MenuItem[] = [
          ...(upgradeTo ? [{ id: 'upgrade', label: words.upgradeTo(upgradeTo), disabled: writeBusy !== undefined }] : []),
          ...(engineUpgradeTo && !upgradeTo ? [{ id: 'upgrade-engine', label: words.upgradeEngineTo(engineUpgradeTo), disabled: writeBusy !== undefined }] : []),
          ...(isUp ? [{ id: 'stop', label: words.stop, disabled: writeBusy !== undefined }] : []),
          ...(provisioned && !isUp && !isDisabled ? [{ id: 'plan', label: words.checkUpdates }] : []),
          { separator: true },
          { id: 'configdiff', label: words.configDiffLabel },
          { id: 'secret', label: words.uiPasswordLabel },
          { id: 'edit', label: words.editLabel },
          // Standalone cleanup (CLI parity: `ocrc remote prune`); the popup
          // answers "nothing to clear" honestly for a peer with no old slots.
          ...(provisioned ? [{ id: 'cleanup', label: words.cleanupMenuLabel }] : []),
          { separator: true },
          { id: 'remove', label: words.removeServer, destructive: true },
        ]
        return (
          <div className="oc-card" key={row.id}>
            {/* Card head: name + state badge + at most 1 action badge ("needs
                attention"). "Upgradable X / OpenCode upgradable X / credential
                mismatch" no longer occupy the badge layer — the upgrade fact
                moved into the details' structured Row (tone=info) and the
                credential drift is expressed by the card's credentials row
                (direct button) and the action badge. */}
            <div className="oc-card-head">
              <h2 className="oc-card-title oc-truncate" title={row.name ?? row.id}>{row.name ?? row.id}</h2>
              <KitBadge label={state.label} tone={state.tone} />
              {needsAttention ? <KitBadge label={words.needsAttention} tone="warning" title={attentionTitle} /> : null}
            </div>
            {/* Structured fact rows: address / version / network / state / next
                step — one fact per Row, missing facts read "unknown", never
                60–100 character prose lines. Rows live in the zero-gap .oc-rows
                stack; row spacing comes only from each row's own vertical
                padding. */}
            <div className="oc-rows">
              <Row lead={words.rowAddress} title={address} sub={row.sshAuth === 'password' ? words.loginByPassword : words.loginByKey} />
              {/* When the live version disagrees with the pin, both are shown
                  (the sub carries the pinned version). */}
              <Row
                lead={words.rowOpenchamber}
                title={showVersion ?? words.commonUnknown}
                sub={st?.liveApp && st.liveApp !== row.appVersion ? words.pinnedVersion(row.appVersion) : undefined}
              />
              <Row lead={words.rowOpencode} title={st?.engine?.version ?? words.commonUnknown} />
              <Row lead={words.rowNetwork} title={networkLabel(st?.egress, locale)} />
              {/* Errors this card itself produced land here unless a management
                  dialog is open (single-source rule: inside the open management
                  dialog body while open, on the card otherwise). */}
              {error?.scope === row.id && !isMgmtDialogOpen ? (
                <div className="oc-in"><KitBanner tone="error" title={words.errorTitle} body={error.message} /></div>
              ) : null}
              {/* Only states that need human care explain themselves; online
                  does not (its explanation lives in the details). */}
              {st && st.state !== 'online' && st.detail ? <Row lead={words.rowState} title={st.detail} /> : null}
              {/* The head refresh's check verdict: pass with the time, failure
                  with the manager's own reason. Lives until the next Refresh —
                  a deliberate answer to "the page flashed, but what did it
                  check?". */}
              {c.check && c.check.ok ? (
                <Row tone="ok" lead={words.rowCheck} title={words.checkPass} sub={words.checkAt(c.check.at)} />
              ) : c.check && !c.check.neutral ? (
                <Row tone="err" lead={words.rowCheck} title={words.checkFail(c.check.detail)} sub={words.checkAt(c.check.at)} />
              ) : c.check ? (
                <Row lead={words.rowCheck} title={c.check.detail || words.commonUnknown} sub={words.checkAt(c.check.at)} />
              ) : null}
              {/* First-run flow: when installed but not started, say the next
                  step — "create pairing link" stays hidden until installed.
                  With a new version available the upgrade is pushed first, but
                  starting the current version is always a road. Machines
                  observed online (observed carries a version) do not get the
                  "next step" line — starting reuses without restarting, no
                  need to alarm. The hint also takes failures into account: on
                  "last start failed" it names the failure and the exits
                  (logs / check updates) instead of holding the old "next: start"
                  wording. Prose compressed to a ≤40 character summary. */}
              {provisioned && !isUp && !isDisabled && !busyHas(row.id, `up:${row.id}`) ? (
                startFail ? (
                  <Row
                    tone="warn"
                    lead={words.rowNext}
                    title={words.nextAfterFail}
                    sub={words.lastStartFailed(startFailMessage)}
                  />
                ) : row.observed?.app ? (
                  <Row
                    lead={words.rowNext}
                    title={words.nextReuseStart}
                    sub={words.lastSeenOnline(row.observed.app, upgradeTo ? words.upgradeTail(upgradeTo) : '')}
                  />
                ) : upgradeTo ? (
                  <Row lead={words.rowNext} title={words.nextStartOrUpgrade(upgradeTo)} sub={words.installedAt(row.appVersion)} />
                ) : (
                  <Row lead={words.rowNext} title={words.nextStartThenPair} sub={words.installedAt(row.appVersion)} />
                )
              ) : null}
              {/* Credential drift: row grammar + status icon + a **direct fix
                  button** — when the fix is known, give a button instead of
                  sending the user through "More → config diff → sync
                  credentials". The result is not read from syncResult (that
                  lives in the config card): success = the badge disappears on
                  the next refresh; failure = this card's error banner. The
                  mechanism note (100+ characters) moved into the matching
                  details Row's sub; this row's sub is compressed to one fix
                  summary. */}
              {authDrift ? (
                <div className="oc-sdk-row oc-row-wrap">
                  <span className="oc-icon oc-warn"><KitIcon name="warn" size={12} /></span>
                  <span className="oc-sdk-row-lead">{words.rowAuth}</span>
                  <span className="oc-sdk-row-main">
                    <span className="oc-sdk-row-title" title={words.authDriftTitle(authDrift.reason ?? '')}>{words.authDriftTitle(authDrift.reason ?? '')}</span>
                    <span className="oc-sdk-row-sub" title={words.authDriftSub}>{words.authDriftSub}</span>
                  </span>
                  <KitButton
                    size="xs"
                    variant="outline"
                    label={words.syncAuth}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `syncauth:${row.id}`)}
                    onClick={() => void syncAuthNow(row.id)}
                  />
                </div>
              ) : null}
            </div>

            {/* Operation console (auto-expands while a job runs; collapses into
                a chip on success) — this card's own. Its mount point is only
                here: the console ↔ chip swap happens inside OperationConsole's
                persistent root, the chip's fade+rise lives in the component. */}
            {c.console ? (
              <OperationConsole
                state={{ ...c.console, id: row.id }}
                words={words}
                onCollapse={() => patchCard(row.id, (cur) => (cur.console ? { console: { ...cur.console, chip: true } } : {}))}
                onExpand={() => patchCard(row.id, (cur) => (cur.console ? { console: { ...cur.console, chip: false } } : {}))}
                onCopyLogs={() => {
                  void copy(`copylog:${row.id}`, c.console!.lines.join('\n'), row.id)
                }}
              />
            ) : null}

            {/* The start-consent card (the panel half of the needsConsent
                handshake): when up answers needsConsent (zero writes) it shows
                the "what will be pushed" list and one confirm button — the
                confirmation re-sends up with confirm:true, cancel clears the
                card; once the instance is online or disabled the card goes
                away with the fact. The write mutex applies as usual (up is in
                the WRITE_BUSY_WORDS table, the confirm button shares the start
                button's lock). */}
            {c.upConsent && !isUp && !isDisabled ? (
              <div className="oc-col oc-in" data-testid={`up-consent-${row.id}`}>
                <KitBanner
                  tone="warning"
                  title={words.consentTitle}
                  body={words.consentBody}
                />
                <div className="oc-preview">
                  <div className="oc-preview-head">{words.consentPreviewHead}</div>
                  <div className="oc-rows">
                    {c.upConsent.actions.map((a, i) => <Row key={String(i)} lead={words.rowStep} title={a} />)}
                  </div>
                </div>
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    label={words.consentConfirm}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    loading={busyHas(row.id, `up:${row.id}`)}
                    onClick={() => void upNow(row.id, true)}
                  />
                  <KitButton size="sm" variant="ghost" label={words.cancelLabel} onClick={() => patchCard(row.id, { upConsent: undefined })} />
                </div>
              </div>
            ) : null}

            <div className="oc-card-rule" />

            {/* Action row: at most 3 solid buttons per card — the primary action
                advances with state (not installed → check & install / stopped →
                start / online → open UI, one JSX for the primary) + create
                pairing link + logs (the high-frequency core actions stay
                direct). "Stop", "Upgrade to X" and "Check updates" live in the
                "···" menu. */}
            <div className="oc-row">
              {isDisabled ? (
                <KitButton
                  size="sm"
                  label={words.stateDisabled}
                  disabled
                  onClick={() => {}}
                  title={words.disabledHint(row.id)}
                />
              ) : !provisioned ? (
                <KitButton
                  size="sm"
                  label={words.checkAndInstall}
                  loading={busyHas(row.id, `plan:${row.id}`)}
                  onClick={() => void plan(row.id)}
                />
              ) : isUp ? (
                <KitButton size="sm" label={words.openUi} loading={busyHas(row.id, `url:${row.id}`)} onClick={() => void openUi(row)} />
              ) : (
                <KitButton
                  size="sm"
                  label={words.start}
                  disabled={Boolean(startFail) || writeBusy !== undefined}
                  title={startLockTitle}
                  loading={busyHas(row.id, `up:${row.id}`)}
                  onClick={() => void upNow(row.id)}
                />
              )}
              {/* Pairing requires the instance to run, so an uninstalled machine
                  gets no pairing button (better than clicking and failing).
                  loopback's openPairing sends the pairlink write directly, with
                  lock key = paircard (in the WRITE_BUSY_WORDS table) — while it
                  runs the card's other write buttons disable; the reverse (the
                  pairing button disabling while another write runs) is handled
                  by the writeBusy check. */}
              {provisioned ? (
                <KitButton
                  size="sm"
                  variant="outline"
                  label={words.createPairLink}
                  disabled={writeBusy !== undefined}
                  title={writeLockTitle}
                  loading={busyHas(row.id, `paircard:${row.id}`) || busyHas(row.id, `pairlink:${row.id}`)}
                  onClick={() => void openPairing(row)}
                />
              ) : null}
              {provisioned ? (
                <KitButton
                  size="sm"
                  variant="ghost"
                  label={words.logsLabel}
                  loading={busyHas(row.id, `logs:${row.id}`)}
                  onClick={() => void showLogs(row.id)}
                />
              ) : null}
              <span className="oc-push" />
              {/* Menu trigger: the "···" icon + expanded highlight (aria-expanded
                  is written on the trigger button by the SDK open/close, styled
                  by guest.css .oc-menu-more). The trigger never loads nor
                  disables — during a job the menu's low-frequency items (UI
                  password / config diff / edit) must stay reachable, progress
                  feedback is the console's job. The disabled-reason title lands
                  on the SDK trigger button itself (KitMenu writes it to the
                  box-generating element; the .oc-menu-more and .oc-kit wrappers
                  are display:contents in guest.css, no box). */}
              <span className="oc-menu-more">
                <KitMenu
                  label={words.moreLabel}
                  title={writeLockTitle}
                  variant="ghost"
                  size="sm"
                  items={menuItems}
                  onSelect={(id) => {
                    if (id === 'upgrade') openDialog(row.id, 'upgrade', { upgradeKeepOld: false })
                    else if (id === 'upgrade-engine') openDialog(row.id, 'upgrade-engine')
                    else if (id === 'stop') void downNow(row.id)
                    else if (id === 'plan') void plan(row.id)
                    else if (id === 'configdiff') void openConfigDiff(row.id, { fresh: true })
                    else if (id === 'secret') void showSecret(row.id)
                    else if (id === 'edit') openForm(row)
                    else if (id === 'cleanup') openCleanup(row.id)
                    else if (id === 'remove') openDialog(row.id, 'remove', { removeCleanup: { checked: false, probe: 'idle' } })
                  }}
                />
              </span>
            </div>

            {/* OpenChamber app (+ optional engine) upgrade confirmation modal:
                itemized KV rows replace run-on prose, and the rollback switch
                sits inside a bordered `.oc-modal-block` with live KV updates. */}
            {c.dialog === 'upgrade' && upgradeTo ? (
              <KitModal
                size="sm"
                role="alertdialog"
                title={words.upgradeConfirmTitle(upgradeTo)}
                body={(
                  <div className="oc-col oc-in">
                    <span className="oc-sm">{words.upgradeLead}</span>
                    <div className="oc-modal-kv">
                      <div className="oc-modal-kv-row">
                        <span className="oc-modal-kv-label">{words.rowOpenchamber}</span>
                        <span className="oc-modal-kv-value">{words.upgradeKvTransition(row.appVersion, upgradeTo)}</span>
                      </div>
                      <div className="oc-modal-kv-row">
                        <span className="oc-modal-kv-label">{words.rowOpencode}</span>
                        <span className="oc-modal-kv-value">
                          {engineUpgradeTo
                            ? words.upgradeEngineFollowShort(words.upgradeKvTransition(st?.engine?.version ?? words.commonUnknown, engineUpgradeTo))
                            : words.upgradeEngineLatestShort}
                        </span>
                      </div>
                      <div className="oc-modal-kv-row">
                        <span className="oc-modal-kv-label">{words.upgradeKvSlot}</span>
                        <span className="oc-modal-kv-value">{c.upgradeKeepOld ? words.upgradeSlotKeepShort : words.upgradeSlotCleanShort}</span>
                      </div>
                    </div>
                    <div className="oc-modal-block">
                      <div className="oc-modal-block-head">{words.upgradeOptionHead}</div>
                      <KitSwitch
                        label={words.keepOldSwitch}
                        description={c.upgradeKeepOld ? words.keepOldOn : words.keepOldOff}
                        checked={c.upgradeKeepOld === true}
                        title={c.upgradeKeepOld ? words.keepOldOn : words.keepOldOff}
                        onChange={(v) => patchCard(row.id, { upgradeKeepOld: v })}
                      />
                    </div>
                  </div>
                )}
                footer={(
                  <div className="oc-row">
                    <KitButton size="sm" variant="ghost" label={words.cancelLabel} onClick={() => closeDialog(row.id, 'upgrade')} />
                    <KitButton
                      size="sm"
                      variant="destructive"
                      label={words.upgradeConfirmBtn(upgradeTo)}
                      disabled={writeBusy !== undefined}
                      title={writeLockTitle}
                      loading={busyHas(row.id, `upgrade:${row.id}`)}
                      onClick={() => { closeDialog(row.id, 'upgrade'); void upgradeNow(row, upgradeTo, c.upgradeKeepOld === true) }}
                    />
                  </div>
                )}
                onCancel={() => closeDialog(row.id, 'upgrade')}
              />
            ) : null}

            {/* OpenCode engine-only upgrade confirmation modal: dedicated
                payload `{ engineOnly: true }`, hides keepOldSwitch (OpenChamber
                slots are untouched), and matches the App modal KV row order. */}
            {c.dialog === 'upgrade-engine' && engineUpgradeTo ? (
              <KitModal
                size="sm"
                role="alertdialog"
                title={words.upgradeEngineConfirmTitle(engineUpgradeTo)}
                body={(
                  <div className="oc-col oc-in">
                    <span className="oc-sm">{words.upgradeLeadEngineOnly}</span>
                    <div className="oc-modal-kv">
                      <div className="oc-modal-kv-row">
                        <span className="oc-modal-kv-label">{words.rowOpenchamber}</span>
                        <span className="oc-modal-kv-value">{words.upgradeKvUnchanged(row.appVersion)}</span>
                      </div>
                      <div className="oc-modal-kv-row">
                        <span className="oc-modal-kv-label">{words.rowOpencode}</span>
                        <span className="oc-modal-kv-value">
                          {words.upgradeEngineFollowShort(words.upgradeKvTransition(st?.engine?.version ?? words.commonUnknown, engineUpgradeTo))}
                        </span>
                      </div>
                      <div className="oc-modal-kv-row">
                        <span className="oc-modal-kv-label">{words.upgradeKvSlot}</span>
                        <span className="oc-modal-kv-value">{words.upgradeSlotNotTouched}</span>
                      </div>
                    </div>
                  </div>
                )}
                footer={(
                  <div className="oc-row">
                    <KitButton size="sm" variant="ghost" label={words.cancelLabel} onClick={() => closeDialog(row.id, 'upgrade-engine')} />
                    <KitButton
                      size="sm"
                      variant="destructive"
                      label={words.upgradeEngineConfirmBtn(engineUpgradeTo)}
                      disabled={writeBusy !== undefined}
                      title={writeLockTitle}
                      loading={busyHas(row.id, `upgrade:${row.id}`)}
                      onClick={() => { closeDialog(row.id, 'upgrade-engine'); void upgradeEngineNow(row, engineUpgradeTo) }}
                    />
                  </div>
                )}
                onCancel={() => closeDialog(row.id, 'upgrade-engine')}
              />
            ) : null}

            {/* Removal is destructive: ask once in an alert-dialog modal
                (opened from the menu). Render gate is `c.dialog === 'remove'`
                alone with safe defaults for `removeCleanup` so concurrent
                cleanup clears can never prevent the modal from mounting. */}
            {c.dialog === 'remove' ? (() => {
              const rcChecked = rc?.checked ?? false
              const rcProbe = rc?.probe ?? 'idle'
              const rcPlan = rc?.plan
              return (
                <KitModal
                  size="sm"
                  role="alertdialog"
                  title={words.removeTitle}
                  body={(
                    <div className="oc-col oc-in">
                      <span className="oc-sm">{words.removeBody}</span>
                      <div className="oc-modal-kv">
                        <div className="oc-modal-kv-row">
                          <span className="oc-modal-kv-label">{words.removeKvInstance}</span>
                          <span className="oc-modal-kv-value">{address}</span>
                        </div>
                        <div className="oc-modal-kv-row">
                          <span className="oc-modal-kv-label">{words.stop}</span>
                          <span className="oc-modal-kv-value">{words.removeStopDetail}</span>
                        </div>
                      </div>
                      <div className="oc-modal-block">
                        <div className="oc-modal-block-head">{words.cleanupMenuLabel}</div>
                        <KitCheck
                          label={words.removeCleanupSwitch}
                          checked={rcChecked}
                          disabled={rcProbe === 'failed'}
                          onChange={(v) => {
                            // First toggle-on AND a re-check after a failed probe
                            // (idle semantics) start the probe; a re-check over a
                            // settled plan just opts back in (no second probe);
                            // unchecking only drops the opt-in — the fetch
                            // lifecycle (probe) settles independently of it.
                            if (v && (rcProbe === 'idle' || rcProbe === 'failed')) {
                              patchCard(row.id, { removeCleanup: { checked: true, probe: 'running' } })
                              probeRemoveCleanup(row.id)
                            } else {
                              patchCard(row.id, (cur) => (cur.removeCleanup ? { removeCleanup: { ...cur.removeCleanup, checked: v } } : {}))
                            }
                          }}
                        />
                        {/* The standing rule renders before and regardless of any
                            fetch — consent covers the unreachable case too. */}
                        <span className="oc-xs oc-muted">{words.removeCleanupRule}</span>
                        {rcProbe === 'running' ? <span className="oc-xs oc-muted">{words.popupPreparing}</span> : null}
                        {rcProbe === 'failed' ? (
                          <>
                            <KitBanner tone="warning" title={words.removeCleanupUnavailable} />
                            <span className="oc-xs oc-muted">{words.cleanupUnreachable}</span>
                          </>
                        ) : null}
                        {rcProbe === 'done' && rcPlan ? (
                          rcPlan.wouldRemove.length > 0 ? (
                            <div className="oc-col oc-in">
                              <div className="oc-preview">
                                <div className="oc-preview-head">{words.cleanupVictimsHead}</div>
                                <div className="oc-rows">
                                  {rcPlan.wouldRemove.map((slot) => (
                                    <Row key={slot} tone="warn" lead={words.rowStep} title={slot} mono />
                                  ))}
                                </div>
                              </div>
                              <div className="oc-preview">
                                <div className="oc-preview-head">{words.cleanupKeptHead}</div>
                                <div className="oc-rows">
                                  {rcPlan.kept.map((slot) => (
                                    <Row key={slot} lead={words.rowStep} title={slot} mono />
                                  ))}
                                </div>
                              </div>
                              <div className="oc-xs oc-muted">{rcPlan.detail}</div>
                            </div>
                          ) : (
                            <div className="oc-col oc-in">
                              <span className="oc-sm">{words.cleanupNothing}</span>
                              <div className="oc-preview">
                                <div className="oc-preview-head">{words.cleanupKeptHead}</div>
                                <div className="oc-rows">
                                  {rcPlan.kept.map((slot) => (
                                    <Row key={slot} lead={words.rowStep} title={slot} mono />
                                  ))}
                                </div>
                              </div>
                            </div>
                          )
                        ) : null}
                      </div>
                    </div>
                  )}
                  footer={(
                    <div className="oc-row">
                      <KitButton size="sm" variant="ghost" label={words.cancelLabel} onClick={() => closeDialog(row.id, 'remove')} />
                      <KitButton
                        size="sm"
                        variant="destructive"
                        label={words.removeConfirm}
                        disabled={confirmBlockedByProbe || writeBusy !== undefined}
                        title={confirmBlockedByProbe ? words.popupPreparing : writeLockTitle}
                        onClick={() => { closeDialog(row.id, 'remove'); void deleteNow(row.id, cleanupOpted) }}
                      />
                    </div>
                  )}
                  onCancel={() => closeDialog(row.id, 'remove')}
                />
              )
            })() : null}

            {/* Details (SubCard): facts + two switches (settings, not actions).
                Row grammar = .oc-sdk-row (values align on one line no matter how
                long the labels are). Both OpenChamber and OpenCode upgrade rows
                expose direct in-row action buttons via Row.action. */}
            <SubCard
              title={words.detailsTitle}
              summary={words.detailsSummary}
            >
                {/* Rows live in the zero-gap .oc-rows stack; the switch row stays
                    outside it, keeping the SubCard body's section gap. */}
                <div className="oc-rows">
                  {upgradeTo ? (
                    <Row
                      tone="info"
                      lead={words.rowOpenchamber}
                      title={words.upgradableTo(upgradeTo)}
                      sub={words.upgradableSub}
                      action={(
                        <KitButton
                          size="xs"
                          variant="outline"
                          label={words.upgradeAction}
                          disabled={writeBusy !== undefined}
                          title={writeLockTitle}
                          onClick={() => openDialog(row.id, 'upgrade', { upgradeKeepOld: false })}
                        />
                      )}
                    />
                  ) : null}
                  {/* The UI compares the channel latest against the **measured
                      peer engine version** while the server-side upgrade
                      decision compares the store pin — different baselines are
                      stated as such, never presented as one conclusion. */}
                  {engineUpgradeTo ? (
                    <Row
                      tone="info"
                      lead={words.rowOpencode}
                      title={words.upgradableTo(engineUpgradeTo)}
                      sub={words.engineUpgradeSub}
                      titleAttr={words.engineUpgradeTitleAttr(st?.engine?.version ?? words.commonUnknown)}
                      action={(
                        <KitButton
                          size="xs"
                          variant="outline"
                          label={words.upgradeEngineAction}
                          disabled={writeBusy !== undefined}
                          title={writeLockTitle}
                          onClick={() => openDialog(row.id, 'upgrade-engine')}
                        />
                      )}
                    />
                  ) : null}
                  {/* The credential verdict reads the **most recent probe**
                      (runtime cache / store.observed; the list does not re-ssh
                      and may be stale); the plan card's credentials row is
                      force-probed by manager.plan with bust. */}
                  {authDrift ? (
                    <Row
                      lead={words.rowAuth}
                      title={words.authConclusionTitle}
                      sub={words.authConclusionSub}
                    />
                  ) : null}
                  <Row
                    lead={words.rowPorts}
                    title={words.portsLine(String(row.instancePort), String(row.localPort))}
                    sub={row.bind === 'lan' ? words.bindLanDetail : words.bindLoopbackDetail}
                  />
                  {st?.engine ? <Row lead={words.rowOpencode} title={st.engine.path} /> : null}
                  {st?.runtime ? <Row lead={words.rowRuntime} title={words.nodeVersion(st.runtime)} /> : null}
                  {st?.proxy?.enabled && st?.egress?.relay ? <Row lead={words.rowProxy} title={words.proxyLine(st.proxy.localPort, st.proxy.remotePort)} /> : null}
                  {st?.egress ? (
                    <Row
                      lead={words.fieldEgress}
                      title={egressModeLabel(st.egress.mode, locale)}
                      sub={st.egress.reason}
                    />
                  ) : null}
                  {st?.inspected ? <Row lead={words.rowMachine} title={st.inspected.uname ?? '?'} sub={st.inspected.glibc ? words.glibcVersion(st.inspected.glibc) : undefined} /> : null}
                  {st?.forwardAttempts ? <Row lead={words.rowForwardRetries} title={words.timesCount(st.forwardAttempts)} /> : null}
                  {(st?.holders ?? []).map((line) => <Row key={line} lead={words.rowHolders} title={line} />)}
                  {st?.detail ? <Row lead={words.rowLastResult} title={st.detail} /> : null}
                </div>
                <div className="oc-row">
                  <KitSwitch
                    label={words.switchReconnect}
                    checked={row.reconnect !== false}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    onChange={(v) => void run(`patch:${row.id}`, async () => {
                      await op({ op: 'patch', id: row.id, payload: { reconnect: v } })
                    }, row.id)}
                  />
                  <KitSwitch
                    label={words.switchRestore}
                    checked={row.restoreOnStart !== false}
                    disabled={writeBusy !== undefined}
                    title={writeLockTitle}
                    onChange={(v) => void run(`patch:${row.id}`, async () => {
                      await op({ op: 'patch', id: row.id, payload: { restoreOnStart: v } })
                    }, row.id)}
                  />
                </div>
            </SubCard>

            {/* syncResult, ext.result, and prefs.result each land in exactly
                one mutually-exclusive place: inside the open management dialog
                when open, or as a single compact `.oc-mgmt-result` line under
                the corresponding card summary row while closed. */}

            {/* The lan → loopback port cleanup: the rule does not vanish on its
                own, so show the close path. Action (save) opens the SubCard
                expanded via defaultOpen; collapsing keeps the summary. */}
            {c.lanClose ? (
              <SubCard
                key={c.lanClose.gen}
                title={words.lanCloseTitle}
                summary={c.lanClose.reply
                  ? (c.lanClose.reply.ok ? (c.lanClose.reply.changed ? words.lanCloseDone : words.lanCloseNothing) : words.lanCloseNotDone)
                  : words.lanClosePending}
                defaultOpen
              >
                {!c.lanClose.reply ? (
                  <>
                    <div className="oc-muted oc-sm">
                      {words.lanClosePendingBody(row.instancePort)}
                    </div>
                    <div className="oc-row">
                      <KitButton
                        size="sm"
                        variant="outline"
                        label={words.closeLanPort}
                        disabled={writeBusy !== undefined}
                        title={writeLockTitle}
                        loading={busyHas(row.id, `lanclose:${row.id}`)}
                        onClick={() => void closeLanPort(row.id)}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <KitBanner
                      tone={c.lanClose.reply.ok ? 'success' : 'warning'}
                      title={c.lanClose.reply.ok ? (c.lanClose.reply.changed ? words.lanCloseDone : words.lanCloseNothing) : words.lanCloseFailed}
                      body={c.lanClose.reply.detail}
                    />
                    {c.lanClose.reply.needsSudo ? (
                      <>
                        <KitField label={words.sudoPasswordLanClose(c.lanClose.reply.backend === 'ufw' ? 'ufw' : 'firewalld')} value={c.sudoPw ?? ''} password placeholder={words.sudoPasswordPlaceholder} onChange={(v) => patchCard(row.id, { sudoPw: v })} />
                        <div className="oc-row">
                          <KitButton
                            size="sm"
                            label={words.retractRule}
                            disabled={writeBusy !== undefined}
                            title={writeLockTitle}
                            loading={busyHas(row.id, `lanclose:${row.id}`)}
                            onClick={() => void closeLanPort(row.id, c.sudoPw)}
                          />
                        </div>
                      </>
                    ) : null}
                  </>
                )}
              </SubCard>
            ) : null}

            {/* Pairing link (SubCard): the action opens it expanded via
                defaultOpen; collapsing keeps the summary, and the mask reset is
                carried by onOpenChange(false) (collapse no longer clears the
                card; that discipline moved to the collapse callback). gen = the
                action generation: re-pressing "create pairing link" remounts
                and re-expands. */}
            {c.pair ? (
              <SubCard
                key={c.pair.gen}
                title={words.pairTitle}
                summary={c.pair.reply.link
                  ? words.pairSummaryLink
                  : c.pair.reply.needsSudo
                    ? words.pairSummarySudo
                    : words.pairSummaryPick}
                defaultOpen
                onOpenChange={(open) => { if (!open) patchCard(row.id, { linkShown: false, sudoPw: '', sudoRetryAddr: '' }) }}
              >
                {/* LAN address menu: one row per address; the reachable badge is
                    a controller-side probe. Which address to use is always the
                    user's button — auto-picking the first hostname -I segment
                    was retired long ago. */}
                {row.bind === 'lan' && !c.pair.reply.link ? (
                  c.lan && c.lan.info.ok && (c.lan.info.addresses?.length ?? 0) > 0 ? (
                    <>
                      <KitSeparator label={words.lanPickHead} />
                      {/* ✓/✗ no longer use text glyphs — the same Remixicon
                          paths as KitIcon; the address column truncates and the
                          status word no longer squeezes into the same cell. */}
                      {c.lan.info.addresses!.map((addr) => {
                        const reachable = c.lan!.info.reachable?.[addr] === true
                        return (
                          <div key={addr} className="oc-row oc-row-nowrap">
                            <span className={`oc-icon ${reachable ? 'oc-ok' : 'oc-err'}`}>
                              <KitIcon name={reachable ? 'check' : 'close'} size={12} />
                            </span>
                            <span className="oc-sm oc-grow oc-truncate" title={`http://${addr}:${c.lan!.info.port ?? row.instancePort}`}>
                              {`http://${addr}:${c.lan!.info.port ?? row.instancePort}`}
                            </span>
                            <span className={`oc-xs ${reachable ? 'oc-ok' : 'oc-muted'}`}>
                              {reachable ? words.lanReachable : words.lanUnreachable}
                            </span>
                            <KitButton
                              size="xs"
                              variant="outline"
                              label={words.pairForAddress}
                              disabled={writeBusy !== undefined}
                              title={writeLockTitle}
                              loading={busyHas(row.id, `pairlink:${row.id}:${addr}`)}
                              onClick={() => void makePairLink(row.id, { address: addr, ...(c.sudoPw ? { sudoPassword: c.sudoPw } : {}) })}
                            />
                          </div>
                        )
                      })}
                      {c.lan.info.firewall ? (
                        <div className="oc-xs oc-muted">
                          {words.firewallLine(
                            c.lan.info.firewall.backend === 'none' ? words.firewallNone : c.lan.info.firewall.backend,
                            c.lan.info.port ?? row.instancePort,
                            c.lan.info.firewall.portOpen === 'open' ? words.portOpen : c.lan.info.firewall.portOpen === 'closed' ? words.portClosed : words.portUnknown,
                            c.lan.info.firewall.sudo === 'nopasswd' ? words.sudoNopasswd : words.sudoNeeded,
                          )}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <KitSeparator label={words.lanDirectHead} />
                  )
                ) : null}
                {/* needsSudo: the bridge probed a firewall blocking the port
                    without passwordless sudo — collect a password once and
                    retry, used once and discarded (never stored, never
                    remembered). Pressing an address button above re-sends with
                    the password. Before executing, a confirmation block lists
                    **the rules about to be written to the remote machine** (the
                    display is the rule-intent summary from core
                    buildFirewallPortCommand; the real run adds a sudo prefix
                    for password mode plus a completion marker); the remote may
                    be a production machine — changing its firewall requires
                    seeing the change first. */}
                {c.pair.reply.needsSudo ? (
                  <>
                    <div className="oc-preview oc-in">
                      <Row
                        tone="warn"
                        lead={words.willWrite}
                        title={words.allowRuleTitle(c.sudoRetryAddr || words.theRemoteMachine, c.lan?.info.port ?? row.instancePort)}
                        sub={c.pair.reply.backend === 'ufw'
                          ? words.ufwRule(c.lan?.info.port ?? row.instancePort)
                          : words.firewalldRule(c.lan?.info.port ?? row.instancePort)}
                      />
                      <Row
                        lead={words.impact}
                        title={words.impactTitle}
                        sub={words.impactSub}
                      />
                    </div>
                    <KitField label={words.sudoPasswordPair(c.pair.reply.backend === 'ufw' ? 'ufw' : 'firewalld')} value={c.sudoPw ?? ''} password placeholder={words.sudoPasswordPlaceholder} onChange={(v) => patchCard(row.id, { sudoPw: v })} />
                    <div className="oc-row">
                      {/* When needsSudo comes from a pairlink without an
                          address, sudoRetryAddr is empty — the button used to
                          be alive but did nothing; now it disables and explains
                          itself. */}
                      <KitButton
                        size="sm"
                        label={words.allowAndLink}
                        disabled={!c.sudoRetryAddr || writeBusy !== undefined}
                        title={!c.sudoRetryAddr
                          ? words.noAddressTitle
                          : writeLockTitle}
                        loading={(busy[row.id] ?? []).some((v) => v.startsWith(`pairlink:${row.id}:`))}
                        onClick={() => {
                          if (c.sudoRetryAddr) void makePairLink(row.id, { address: c.sudoRetryAddr, sudoPassword: c.sudoPw })
                        }}
                      />
                    </div>
                  </>
                ) : null}
                {/* A detail for ok:false without needsSudo is spoken once by the
                    "no link" banner below — this note line only serves the
                    in-progress / success / needsSudo landings (never the same
                    thing twice). */}
                {c.pair.reply.ok || c.pair.reply.needsSudo ? <div className="oc-muted">{c.pair.reply.detail}</div> : null}
                {c.pair.reply.link ? (
                  <>
                    {/* The link contains the pairing token and starts masked —
                        a screenshot/screen-share never leaks the full secret;
                        "Show" reveals it. */}
                    <pre className="oc-pre" data-testid={`pair-link-${row.id}`}>{c.linkShown ? c.pair.reply.link : maskSecret(c.pair.reply.link, words)}</pre>
                    {/* "Open in app" is impossible here: the host validates the
                        open-url payload as http(s) (attach / start-session share
                        the same check), and an `openchamber://` deep link is
                        always rejected. The upstream path is "copy the link →
                        import it in the app's server list". */}
                    {/* "No expiry" and "valid until" are not a contradiction —
                        what never expires is the token (a revocable device
                        credential); what has a deadline is this link's import
                        window. The original sentence squeezed both subjects
                        together and read self-contradictory. Separate sentences;
                        localize the timestamp. */}
                    <div className="oc-muted oc-xs">
                      {words.pairInstructions}
                      {c.pair.reply.expiresAt ? words.pairExpires(dateTimeOf(c.pair.reply.expiresAt)) : ''}
                    </div>
                    <div className="oc-row">
                      <KitButton size="sm" variant="outline" label={c.linkShown ? words.hideLabel : words.showLabel} onClick={() => patchCard(row.id, { linkShown: !c.linkShown })} />
                      <KitButton
                        size="sm"
                        label={words.copyLink}
                        loading={busyHas(row.id, `copy:${row.id}`)}
                        onClick={() => void run(`copy:${row.id}`, async () => {
                          const link = c.pair!.reply.link as string
                          await copy(`copy:${row.id}`, link, row.id)
                          // The toast carries its own Copy (the host's `copy`
                          // field): if the clipboard write fails the user gets
                          // a second chance, and "where to paste" is on screen
                          // at that exact moment.
                          await host?.toast({
                            kind: 'success',
                            message: words.pairCopiedToast,
                            copy: { text: link },
                            dismiss: true,
                          }).catch(() => { /* older hosts have no toast; the copy itself is unaffected */ })
                        }, row.id)}
                      />
                      {/* A link with a stopped instance = a dead-port URL. The
                          isUp measured when the card opened is the only gate;
                          disabling must explain itself. */}
                      <KitButton
                        size="sm"
                        variant="outline"
                        label={words.openUi}
                        disabled={!isUp}
                        title={isUp ? undefined : words.openUiDeadPort}
                        loading={busyHas(row.id, `url:${row.id}`)}
                        onClick={() => void openUi(row)}
                      />
                      {/* The same openPairing path as "create pairing link"
                          (loopback sends the pairlink write directly), same
                          lock. */}
                      <KitButton
                        size="sm"
                        variant="ghost"
                        label={words.recreate}
                        disabled={writeBusy !== undefined}
                        title={writeLockTitle}
                        loading={busyHas(row.id, `paircard:${row.id}`)}
                        onClick={() => void openPairing(row)}
                      />
                    </div>
                  </>
                ) : !c.pair.reply.ok && !c.pair.reply.needsSudo ? (
                  <div className="oc-in"><KitBanner tone="warning" title={words.noLinkTitle} body={c.pair.reply.detail} /></div>
                ) : null}
              </SubCard>
            ) : null}

            {/* UI password (SubCard): collapsed by default + masked by default —
                plaintext on screen equals a screenshot leak. The mask reset is
                carried by onOpenChange(false); gen = the action generation, so
                re-opening from the menu returns to the mask. */}
            {c.secret ? (
              <SubCard
                key={c.secret.gen}
                title={words.secretTitle}
                summary={words.secretSummary}
                defaultOpen={false}
                onOpenChange={(open) => { if (!open) patchCard(row.id, { secretShown: false }) }}
              >
                {/* Row grammar matches the card; the copy is still "address +
                    password" on two lines (that is exactly what the browser
                    paste needs). Masking goes through maskSecret uniformly
                    ({ scheme: false } = a plain dot string, no suffix sentence —
                    the suffix would duplicate the Show toggle). */}
                <Row lead={words.rowAddress} title={c.secret.url} />
                <div className="oc-sdk-row">
                  <span className="oc-sdk-row-lead">{words.passwordLead}</span>
                  <span className="oc-sdk-row-main">
                    {/* The password value is a credential/code context (official
                        --text-code style): keep monospace; address/path rows are
                        sans. */}
                    <span className="oc-sdk-row-title oc-sdk-mono" data-testid={`secret-value-${row.id}`}>
                      {c.secretShown ? c.secret.uiPassword : maskSecret(c.secret.uiPassword, words, { scheme: false })}
                    </span>
                  </span>
                  <KitButton
                    size="xs"
                    variant="ghost"
                    label={c.secretShown ? words.hideLabel : words.showLabel}
                    onClick={() => patchCard(row.id, { secretShown: !c.secretShown })}
                  />
                </div>
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    variant="outline"
                    label={words.copyLabel}
                    onClick={() => void copy(`copysecret:${row.id}`, `${c.secret!.url}\n${c.secret!.uiPassword}`, row.id)}
                  />
                  <span className="oc-xs oc-muted">{words.copySecretHint}</span>
                </div>
              </SubCard>
            ) : null}

            {/* Compact 1-line management summary rows (Config & credentials,
                OpenChamber extensions, OpenChamber preferences). Zero SSH on
                mount; Manage opens the dedicated size="lg" management dialog
                and auto-fetches once if unread. Post-action results render
                once: inside the dialog when open, or as a compact muted line
                under the card row when closed. */}
            <div className="oc-mgmt-list">
              <div className="oc-mgmt-row" data-testid={`mgmt-row-config-${row.id}`}>
                <div className="oc-mgmt-main">
                  <div className="oc-mgmt-line">
                    <span className="oc-mgmt-title">{words.configRowTitle}</span>
                    <span className="oc-mgmt-sep" aria-hidden="true">·</span>
                    <span
                      className="oc-mgmt-summary oc-truncate"
                      title={c.config && cfg
                        ? words.configSummary(
                            cfg.push.length,
                            c.config.diff.plan.configChanged ? words.configDocTail : '',
                            cfg.pull.length,
                            c.config.diff.auth.local && c.config.diff.auth.peer ? words.authBoth : c.config.diff.auth.local ? words.authLocalOnly : c.config.diff.auth.peer ? words.authPeerOnly : words.authNone,
                          ) + (Object.keys(c.config.diff.syncScope ?? {}).length > 0
                            ? ' · ' + words.scopeSummary(Object.keys(c.config.diff.syncScope ?? {}).length)
                            : '')
                        : words.configSummaryUnread}
                    >
                      {c.config && cfg
                        ? words.configSummary(
                            cfg.push.length,
                            c.config.diff.plan.configChanged ? words.configDocTail : '',
                            cfg.pull.length,
                            c.config.diff.auth.local && c.config.diff.auth.peer ? words.authBoth : c.config.diff.auth.local ? words.authLocalOnly : c.config.diff.auth.peer ? words.authPeerOnly : words.authNone,
                          ) + (Object.keys(c.config.diff.syncScope ?? {}).length > 0
                            ? ' · ' + words.scopeSummary(Object.keys(c.config.diff.syncScope ?? {}).length)
                            : '')
                        : words.configSummaryUnread}
                    </span>
                  </div>
                  {c.dialog !== 'config' && c.syncResult ? (
                    <div className="oc-mgmt-result oc-truncate" title={c.syncResult}>{c.syncResult}</div>
                  ) : null}
                </div>
                <span className="oc-mgmt-action">
                  <KitButton
                    size="xs"
                    variant="outline"
                    label={words.manageLabel}
                    loading={c.dialog !== 'config' && busyHas(row.id, `configdiff:${row.id}`)}
                    onClick={() => void openConfigDiff(row.id, { fresh: !c.config })}
                  />
                </span>
              </div>

              <div className="oc-mgmt-row" data-testid={`mgmt-row-ext-${row.id}`}>
                <div className="oc-mgmt-main">
                  <div className="oc-mgmt-line">
                    <span className="oc-mgmt-title">{words.extTitle}</span>
                    <span className="oc-mgmt-sep" aria-hidden="true">·</span>
                    <span
                      className="oc-mgmt-summary oc-truncate"
                      title={extList && extList.ok
                        ? words.extSummary(
                            extList.entries.length,
                            extList.entries.filter((entry) => entry.state === 'installed' || entry.state === 'differs').length,
                          )
                        : words.extSummaryUnread}
                    >
                      {extList && extList.ok
                        ? words.extSummary(
                            extList.entries.length,
                            extList.entries.filter((entry) => entry.state === 'installed' || entry.state === 'differs').length,
                          )
                        : words.extSummaryUnread}
                    </span>
                  </div>
                  {c.dialog !== 'extensions' && extState?.result ? (
                    <div className="oc-mgmt-result oc-truncate" title={extState.result}>{extState.result}</div>
                  ) : null}
                </div>
                <span className="oc-mgmt-action">
                  <KitButton
                    size="xs"
                    variant="outline"
                    label={words.manageLabel}
                    loading={c.dialog !== 'extensions' && busyHas(row.id, `extlist:${row.id}`)}
                    onClick={() => openExtDialog(row.id)}
                  />
                </span>
              </div>

              <div className="oc-mgmt-row" data-testid={`mgmt-row-prefs-${row.id}`}>
                <div className="oc-mgmt-main">
                  <div className="oc-mgmt-line">
                    <span className="oc-mgmt-title">{words.prefsTitle}</span>
                    <span className="oc-mgmt-sep" aria-hidden="true">·</span>
                    <span
                      className="oc-mgmt-summary oc-truncate"
                      title={prefsInfo && prefsInfo.ok
                        ? words.prefsSummary(prefsInfo.files.filter((plan) => plan.local).length)
                        : words.prefsSummaryUnread}
                    >
                      {prefsInfo && prefsInfo.ok
                        ? words.prefsSummary(prefsInfo.files.filter((plan) => plan.local).length)
                        : words.prefsSummaryUnread}
                    </span>
                  </div>
                  {c.dialog !== 'prefs' && prefsState?.result ? (
                    <div className="oc-mgmt-result oc-truncate" title={prefsState.result}>{prefsState.result}</div>
                  ) : null}
                </div>
                <span className="oc-mgmt-action">
                  <KitButton
                    size="xs"
                    variant="outline"
                    label={words.manageLabel}
                    loading={c.dialog !== 'prefs' && busyHas(row.id, `prefsinfo:${row.id}`)}
                    onClick={() => openPrefsDialog(row.id)}
                  />
                </span>
              </div>
            </div>

            {/* Management dialog 1: Config diff & sync (`size="lg"`, role="dialog").
                Exact 4-branch body order: card error -> configError+Retry ->
                initial loading spinner -> loaded diff UI (kept visible during
                Refresh). Actions live in `.oc-modal-actions` inside scrollable
                `.oc-modal-body`; pinned `.oc-modal-foot` holds only `[Close]`.
                Writes close the dialog and hand off to OperationConsole;
                read-only dry-runs stay in-dialog. */}
            {c.dialog === 'config' ? (() => {
              const diff = c.config?.diff
              const scopeCount = Object.keys(diff?.syncScope ?? {}).length
              return (
                <KitModal
                  size="lg"
                  role="dialog"
                  title={words.configDialogTitle}
                  subtitle={words.configTitle}
                  headerAction={(
                    <KitButton
                      size="xs"
                      variant="outline"
                      label={words.refreshLabel}
                      loading={busyHas(row.id, `configdiff:${row.id}`)}
                      onClick={() => void refreshConfigDiff(row.id)}
                    />
                  )}
                  body={(
                    <>
                      {renderCardErrorBanner(row.id)}
                      <div key="config-body-content" className="oc-col">
                        {c.configError ? (
                          <div className="oc-in">
                            <KitBanner
                              tone="error"
                              title={words.configLoadFailed}
                              body={c.configError}
                              action={{ label: words.retryLabel, onClick: () => void openConfigDiff(row.id, { fresh: true }) }}
                            />
                          </div>
                        ) : null}
                        {!c.config || !cfg || !diff ? (
                          <div className="oc-row">
                            <KitSpinner />
                            <span className="oc-xs oc-muted">{words.configLoading}</span>
                          </div>
                        ) : (
                          <>
                            <div className="oc-row oc-chip-row">
                              <span className="oc-diff-pill oc-ok">{words.pillPush(cfg.push.length)}</span>
                              <span className="oc-diff-pill oc-info">{words.pillPull(cfg.pull.length)}</span>
                              {cfg.deleteCount > 0 ? (
                                <span key="pill-delete" className="oc-diff-pill oc-warn"><KitIcon name="close" size={10} />{words.pillDelete(cfg.deleteCount)}</span>
                              ) : null}
                              {diff.plan.shadowed.length > 0 ? (
                                <span key="pill-shadowed" className="oc-diff-pill oc-warn"><KitIcon name="warn" size={10} />{words.pillShadowed(diff.plan.shadowed.length)}</span>
                              ) : null}
                              <span className="oc-diff-pill">{words.pillSame(diff.same.length)}</span>
                              <span className="oc-diff-pill">{words.pillAuth(diff.auth.local && diff.auth.peer ? words.authShortBoth : diff.auth.local ? words.authShortLocal : diff.auth.peer ? words.authShortPeer : words.authShortNone)}</span>
                            </div>
                            {diff.peerError ? <KitBanner tone="error" title={words.peerErrorTitle} body={diff.peerError} /> : null}
                            <div className="oc-preview">
                              <div className="oc-preview-head">{words.syncPreviewHead}</div>
                              <div className="oc-rows">
                                <Row
                                  lead={words.pushLead}
                                  title={words.pushFilesTitle(cfg.push.length, diff.plan.configChanged ? words.configDocNamed(diff.plan.basename) : '')}
                                  sub={cfg.push.length === 0 && !diff.plan.configChanged
                                    ? words.pushNone
                                    : diff.plan.configChanged
                                      ? words.pushMerge(diff.plan.basename)
                                      : words.pushNoDocChange(diff.plan.basename)}
                                />
                                <Row
                                  lead={words.pullLead}
                                  title={cfg.pull.length === 0 ? words.pullNone : words.pullCount(cfg.pull.length)}
                                  sub={cfg.pull.length === 0
                                    ? undefined
                                    : cfg.overwrite > 0
                                      ? words.pullOverwriteSub(cfg.overwrite)
                                      : words.pullNewOnlySub}
                                />
                                <Row
                                  lead={words.rowAuth}
                                  title={words.authPresence(diff.auth.local, diff.auth.peer)}
                                  sub={words.authSyncSub(diff.auth.local && diff.auth.peer)}
                                />
                                {(() => {
                                  const checkedKeyDeletes = Object.entries(c.tree.checkedDeletes)
                                    .filter(([k, v]) => v && k.startsWith('key:'))
                                    .map(([k]) => k.slice(4))
                                  return cfg.deleteCount > 0 || checkedKeyDeletes.length > 0 ? (
                                    <Row
                                      key="preview-delete"
                                      tone="warn"
                                      lead={words.configDeleteLead}
                                      title={words.configDeleteSummary(cfg.deleteCount, checkedKeyDeletes.length)}
                                    />
                                  ) : null
                                })()}
                                {diff.plan.shadowed.length > 0 ? (
                                  <Row
                                    key="preview-shadowed"
                                    tone="warn"
                                    lead={words.shadowedLead}
                                    title={words.shadowedTitle(diff.plan.shadowed.join(words.listJoiner))}
                                    sub={words.shadowedSub}
                                  />
                                ) : null}
                              </div>
                            </div>

                            <KitSeparator label={words.diffSection} />
                            <div className="oc-xs oc-muted">{words.localDirLine(diff.localDir)}</div>

                            {diff.ignore.patterns.length > 0 ? (
                              <div className="oc-row oc-chip-row">
                                <span className="oc-xs oc-muted">{words.ignoreLine(diff.ignore.filtered)}</span>
                                {diff.ignore.patterns.map((p) => (
                                  <span key={p} className="oc-row oc-row-nowrap">
                                    <span className="oc-xs oc-sdk-mono">{p}</span>
                                    <button
                                      type="button"
                                      className="oc-tree-caret"
                                      disabled={writeBusy !== undefined}
                                      aria-label={words.removeIgnoreRule(p)}
                                      title={writeBusy ? writeLockTitle : words.removeIgnoreRule(p)}
                                      onClick={() => void unignorePattern(row.id, p)}
                                    >
                                      <KitIcon name="close" size={10} />
                                    </button>
                                  </span>
                                ))}
                              </div>
                            ) : null}

                            {diff.add.length > 0 ? (
                              <Fragment key="cfg-region-add">
                                <div className="oc-region-head">
                                  <span className="oc-truncate">{words.regionAdd}</span>
                                  <KitBadge label={words.badgePush(diff.add.length)} tone="info" />
                                </div>
                                <DiffTree
                                  tree={cfg.trees.add}
                                  words={words}
                                  region="add"
                                  depth={0}
                                  defaultOpen={cfg.defaultOpen}
                                  expanded={c.tree.cfgExpanded}
                                  toggleExpanded={(p) => patchTree(row.id, { cfgExpanded: { ...c.tree.cfgExpanded, [`add:${p}`]: !(c.tree.cfgExpanded[`add:${p}`] ?? true) } })}
                                  overrides={c.tree.checkedPush}
                                  defaultOn
                                  onCheck={(node, v) => patchTree(row.id, { checkedPush: setSubtree(node, { ...c.tree.checkedPush }, v) })}
                                  onIgnore={(dir) => void ignorePattern(row.id, `${dir}/`)}
                                  ignoreDisabled={writeBusy !== undefined}
                                  ignoreTitle={writeLockTitle}
                                />
                                <div className="oc-diff-note">{words.noteAddRegion}</div>
                              </Fragment>
                            ) : null}

                            {diff.change.length > 0 ? (
                              <Fragment key="cfg-region-change">
                                <div className="oc-region-head">
                                  <span className="oc-truncate">{words.regionChange}</span>
                                  <KitBadge label={words.badgePush(cfg.pushCount)} tone="info" />
                                  <KitBadge label={words.badgePull(cfg.pullCount)} tone="info" />
                                </div>
                                <DiffTree
                                  tree={cfg.trees.change}
                                  words={words}
                                  region="change"
                                  depth={0}
                                  defaultOpen={cfg.defaultOpen}
                                  expanded={c.tree.cfgExpanded}
                                  toggleExpanded={(p) => patchTree(row.id, { cfgExpanded: { ...c.tree.cfgExpanded, [`change:${p}`]: !(c.tree.cfgExpanded[`change:${p}`] ?? true) } })}
                                  overrides={cfg.changeChecked}
                                  defaultOn
                                  onCheck={(node, v) => {
                                    const nextPush = { ...c.tree.checkedPush }
                                    const nextPull = { ...c.tree.checkedPull }
                                    for (const leaf of leafPaths(node)) {
                                      if (c.tree.directions[leaf] === true) nextPull[leaf] = v
                                      else nextPush[leaf] = v
                                    }
                                    patchTree(row.id, { checkedPush: nextPush, checkedPull: nextPull })
                                  }}
                                  directions={c.tree.directions}
                                  onDirection={(node, pull) => {
                                    const nextPush = { ...c.tree.checkedPush }
                                    const nextPull = { ...c.tree.checkedPull }
                                    for (const leaf of leafPaths(node)) {
                                      const wasPull = c.tree.directions[leaf] === true
                                      const checked = wasPull ? (c.tree.checkedPull[leaf] ?? true) : (c.tree.checkedPush[leaf] ?? true)
                                      if (pull) nextPull[leaf] = checked
                                      else nextPush[leaf] = checked
                                    }
                                    patchTree(row.id, {
                                      directions: setSubtree(node, { ...c.tree.directions }, pull),
                                      checkedPush: nextPush,
                                      checkedPull: nextPull,
                                    })
                                  }}
                                  onIgnore={(dir) => void ignorePattern(row.id, `${dir}/`)}
                                  ignoreDisabled={writeBusy !== undefined}
                                  ignoreTitle={writeLockTitle}
                                />
                                <div className="oc-diff-note">{words.noteChangeRegion}</div>
                              </Fragment>
                            ) : null}

                            {diff.peerOnly.length > 0 ? (
                              <Fragment key="cfg-region-peer">
                                <div className="oc-region-head">
                                  <span className="oc-truncate">{words.regionPeer}</span>
                                  <KitBadge label={words.badgePull(diff.peerOnly.length)} tone="info" />
                                  {cfg.deleteCount > 0 ? <KitBadge key="peer-del-badge" label={words.badgeDelete(cfg.deleteCount)} tone="warning" /> : null}
                                </div>
                                <DiffTree
                                  tree={cfg.trees.peer}
                                  words={words}
                                  region="peer"
                                  depth={0}
                                  defaultOpen={cfg.defaultOpen}
                                  expanded={c.tree.cfgExpanded}
                                  toggleExpanded={(p) => patchTree(row.id, { cfgExpanded: { ...c.tree.cfgExpanded, [`peer:${p}`]: !(c.tree.cfgExpanded[`peer:${p}`] ?? true) } })}
                                  overrides={cfg.peerMerged}
                                  defaultOn={false}
                                  onCheck={(node, v) => {
                                    const paths = leafPaths(node)
                                    const nextPull = { ...c.tree.checkedPull }
                                    const nextDel = { ...c.tree.checkedDeletes }
                                    for (const p of paths) {
                                      if (v) nextPull[p] = true
                                      else { delete nextPull[p]; delete nextDel[p] }
                                    }
                                    patchTree(row.id, { checkedPull: nextPull, checkedDeletes: nextDel })
                                  }}
                                  segOf={(node) => !leafPaths(node).some((p) => c.tree.checkedDeletes[p] ?? false)}
                                  onSegment={(node, pull) => {
                                    const paths = leafPaths(node)
                                    const nextPull = { ...c.tree.checkedPull }
                                    const nextDel = { ...c.tree.checkedDeletes }
                                    for (const p of paths) {
                                      if (pull) { nextPull[p] = true; delete nextDel[p] }
                                      else { nextDel[p] = true; delete nextPull[p] }
                                    }
                                    patchTree(row.id, { checkedPull: nextPull, checkedDeletes: nextDel })
                                  }}
                                  onIgnore={(dir) => void ignorePattern(row.id, `${dir}/`)}
                                  ignoreDisabled={writeBusy !== undefined}
                                  ignoreTitle={writeLockTitle}
                                />
                                <div className="oc-diff-note">{words.notePeerRegion}</div>
                              </Fragment>
                            ) : null}

                            {diff.unknown.length > 0 ? (
                              <Fragment key="cfg-region-unknown">
                                <div className="oc-region-head">
                                  <span className="oc-truncate">{words.regionUnknown}</span>
                                  <KitBadge label={`${diff.unknown.length}`} />
                                </div>
                                <pre className="oc-pre">{diff.unknown.map((f) => `? ${f}`).join('\n')}</pre>
                                <div className="oc-diff-note">{words.noteUnknownRegion}</div>
                              </Fragment>
                            ) : null}

                            {diff.plan.keyDeleteCandidates.length > 0 ? (
                              <Fragment key="cfg-key-deletes">
                                <KitSeparator label={words.keyDeleteHead} />
                                <div className="oc-col">
                                  {diff.plan.keyDeleteCandidates.map((kc) => (
                                    <div key={`key:${kc.collection}:${kc.key}`} className="oc-diff-row oc-diff-cols-add" data-code="true">
                                      <span className="oc-diff-path">
                                        <KitCheck
                                          label={`${kc.collection}:${kc.key}`}
                                          checked={c.tree.checkedDeletes[`key:${kc.collection}:${kc.key}`] === true}
                                          onChange={(v) => patchTree(row.id, { checkedDeletes: { ...c.tree.checkedDeletes, [`key:${kc.collection}:${kc.key}`]: v } })}
                                        />
                                      </span>
                                      <span className="oc-diff-type" />
                                      <span className="oc-diff-ctl" />
                                    </div>
                                  ))}
                                </div>
                              </Fragment>
                            ) : null}

                            {diff.plan.notes.length > 0 ? (
                              <Fragment key="cfg-notes">
                                <KitSeparator label={words.notesHead} />
                                <div className="oc-col">
                                  {diff.plan.notes.map((n, i) => (
                                    <div key={String(i)} className="oc-xs oc-muted">{`· ${n}`}</div>
                                  ))}
                                </div>
                              </Fragment>
                            ) : null}

                            {diff.syncEntries ? (
                              <SubCard
                                title={words.scopeSectionTitle}
                                summary={words.scopeSummary(scopeCount)}
                              >
                                <div className="oc-xs oc-muted">{words.scopeHint}</div>
                                <div className="oc-xs oc-muted">{words.scopeGroupEngineSettings}</div>
                                <div className="oc-col">
                                  {diff.syncEntries.map((entry) => (
                                    <fieldset key={entry} className="oc-col oc-scope-entry" aria-label={words.scopeEntryAriaLabel(entry)}>
                                      <span className="oc-xs oc-sdk-mono">{entry}</span>
                                      <KitSegmented
                                        size="xs"
                                        label={words.scopeDirectionAriaLabel(entry)}
                                        value={diff.syncScope?.[entry] ?? 'both'}
                                        options={[
                                          { id: 'both', label: words.scopeDirBoth },
                                          { id: 'push', label: words.scopeDirPush },
                                          { id: 'pull', label: words.scopeDirPull },
                                          { id: 'skip', label: words.scopeDirSkip },
                                        ]}
                                        onChange={(dir) => void setScopeDirection(row.id, entry, dir)}
                                      />
                                    </fieldset>
                                  ))}
                                </div>
                                <div className="oc-xs oc-muted">{words.scopeApplyNote}</div>
                                <div className="oc-row">
                                  <KitButton
                                    size="sm"
                                    variant="outline"
                                    label={words.scopeResetBtn}
                                    disabled={scopeCount === 0 || writeBusy !== undefined}
                                    title={writeLockTitle}
                                    loading={busyHas(row.id, `scope:${row.id}`)}
                                    onClick={() => void resetScope(row.id)}
                                  />
                                </div>
                              </SubCard>
                            ) : null}

                            {c.syncResult ? <div className="oc-sm">{c.syncResult}</div> : null}

                            <div className="oc-modal-actions">
                              <div className="oc-row">
                                <KitButton
                                  size="sm"
                                  variant="outline"
                                  label={words.dryRunBtn}
                                  disabled={writeBusy !== undefined}
                                  title={writeLockTitle}
                                  loading={busyHas(row.id, `dryrun:${row.id}`)}
                                  onClick={() => void syncConfigNow(row.id, true)}
                                />
                                <KitButton
                                  size="sm"
                                  label={words.syncConfigBtn(cfg.push.length)}
                                  disabled={(cfg.push.length === 0 && !diff.plan.configChanged) || writeBusy !== undefined}
                                  title={writeLockTitle}
                                  loading={busyHas(row.id, `syncconfig:${row.id}`)}
                                  onClick={() => void syncConfigNow(row.id, false)}
                                />
                                <KitButton
                                  size="sm"
                                  variant="outline"
                                  label={words.syncAuthBtn}
                                  disabled={writeBusy !== undefined}
                                  title={writeLockTitle}
                                  loading={busyHas(row.id, `syncauth:${row.id}`)}
                                  onClick={() => { closeDialog(row.id, 'config'); void syncAuthNow(row.id) }}
                                />
                              </div>
                              <div className="oc-row">
                                <KitButton
                                  size="sm"
                                  variant="outline"
                                  label={words.pullDryBtn}
                                  disabled={cfg.pull.length === 0 || writeBusy !== undefined}
                                  title={writeLockTitle}
                                  loading={busyHas(row.id, `pulldry:${row.id}`)}
                                  onClick={() => void pullNow(row.id, true)}
                                />
                                {c.tree.pullArmed && cfg.pull.length > 0 ? (
                                  <>
                                    <KitButton
                                      key="cfg-pull-confirm"
                                      size="sm"
                                      variant="destructive"
                                      label={words.pullConfirmBtn(cfg.pull.length, cfg.overwrite > 0 ? words.pullOverwriteTail(cfg.overwrite) : '')}
                                      disabled={writeBusy !== undefined}
                                      title={writeLockTitle}
                                      loading={busyHas(row.id, `pullfiles:${row.id}`)}
                                      onClick={() => void pullNow(row.id, false)}
                                    />
                                    <KitButton key="cfg-pull-cancel" size="sm" variant="ghost" label={words.cancelLabel} onClick={() => patchTree(row.id, { pullArmed: false })} />
                                  </>
                                ) : (
                                  <KitButton
                                    key="cfg-pull-trigger"
                                    size="sm"
                                    variant="outline"
                                    label={words.pullBtn(cfg.pull.length)}
                                    disabled={cfg.pull.length === 0 || writeBusy !== undefined}
                                    title={writeLockTitle}
                                    onClick={() => (cfg.overwrite > 0 ? patchTree(row.id, { pullArmed: true }) : void pullNow(row.id, false))}
                                  />
                                )}
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                    </>
                  )}
                  footer={(
                    <div className="oc-row oc-modal-footer-split">
                      <KitButton size="sm" variant="ghost" label={words.closeLabel} onClick={() => closeDialog(row.id, 'config')} />
                    </div>
                  )}
                  onCancel={() => closeDialog(row.id, 'config')}
                />
              )
            })() : null}

            {/* Management dialog 2: OpenChamber extensions (`size="lg"`, role="dialog").
                Exact 5-branch body order: card error -> inline `.oc-modal-confirm`
                (first content child inside scrollable `.oc-modal-body`, never a
                nested alertdialog) -> initial loading spinner -> `!ok` error
                banner + notes -> loaded structured checklist + grants block +
                result + notes. Header Refresh stays write-lock exempt. */}
            {c.dialog === 'extensions' ? (() => {
              const entries = extList?.ok ? extList.entries : []
              const selectedMap = extState?.selected ?? {}
              const selectedCount = entries.filter((entry) => selectedMap[entry.id] ?? entry.defaultSelected).length
              const extChangedCount = c.extConfirm
                ? c.extConfirm.ids.filter((id) => {
                    const r = c.extConfirm!.plan.results.find((x) => x.id === id)
                    return !r || r.action !== 'unchanged'
                  }).length
                : 0
              return (
                <KitModal
                  size="lg"
                  role="dialog"
                  title={words.extTitle}
                  subtitle={words.extHint}
                  headerAction={(
                    <KitButton
                      size="xs"
                      variant="outline"
                      label={words.extRefresh}
                      loading={busyHas(row.id, `extlist:${row.id}`)}
                      onClick={() => void loadExtList(row.id)}
                    />
                  )}
                  body={(
                    <>
                      {renderCardErrorBanner(row.id)}
                      {c.extConfirm ? (
                        <div key="ext-confirm" ref={confirmRef} className="oc-modal-confirm oc-in">
                          <div className="oc-modal-confirm-head">{words.extPopupTitle(c.extConfirm.ids.length)}</div>
                          <div className="oc-preview">
                            <div className="oc-preview-head">{words.extPopupHead}</div>
                            <div className="oc-rows">
                              {c.extConfirm.plan.results.filter((r) => c.extConfirm!.ids.includes(r.id)).map((r) => {
                                const word = r.action === 'unchanged' ? words.extStateSame(r.version)
                                  : r.detail ?? r.action
                                return (
                                  <Row key={r.id} tone={r.action === 'unchanged' ? undefined : 'warn'} lead={r.id} title={word} />
                                )
                              })}
                            </div>
                          </div>
                          <span className="oc-xs oc-muted">{words.extPopupNeverRegistry}</span>
                          {c.extConfirm.lockBlocked ? (
                            <span className="oc-xs oc-muted">{words.extConfirmLockNote}</span>
                          ) : null}
                        </div>
                      ) : null}
                      <div key="ext-body-content" className="oc-col">
                        {!extState || !extList ? (
                          busyHas(row.id, `extlist:${row.id}`) ? (
                            <div className="oc-row">
                              <KitSpinner />
                              <span className="oc-xs oc-muted">{words.extLoading}</span>
                            </div>
                          ) : null
                        ) : !extList.ok ? (
                          <>
                            <div className="oc-in"><KitBanner tone="error" title={words.errorTitle} body={extList.detail ?? words.commonUnknown} /></div>
                            {extList.notes.map((note, i) => (
                              <div key={String(i)} className="oc-xs oc-muted">{`· ${note}`}</div>
                            ))}
                          </>
                        ) : (
                          <>
                            {entries.length === 0 ? (
                              <div className="oc-xs oc-muted">{words.extNone}</div>
                            ) : (
                              <div className="oc-mgmt-item-list">
                                {entries.map((entry) => {
                                  const stateWord = entry.state === 'absent' ? words.extStateAbsent
                                    : entry.state === 'installed' ? words.extStateSame(entry.remote?.version ?? entry.version)
                                      : entry.state === 'differs' ? words.extStateDiffers(entry.remote?.version ?? '?', entry.version)
                                        : words.extUnknown
                                  const grantsWord = extState.carryGrants === false ? words.extGrantsNotCarried
                                    : entry.grants.length > 0 ? words.extGrants(entry.grants.join(', '))
                                      : words.extNoGrants
                                  return (
                                    <div className="oc-mgmt-item-row" key={entry.id}>
                                      <div className="oc-mgmt-item-top">
                                        <KitCheck
                                          label={entry.name}
                                          checked={selectedMap[entry.id] ?? entry.defaultSelected}
                                          onChange={(v) => {
                                            bumpSeq(extGateSeqRef, row.id)
                                            patchCard(row.id, (cur) => ({
                                              extConfirm: undefined,
                                              ...(cur.ext ? { ext: { ...cur.ext, selected: { ...cur.ext.selected, [entry.id]: v } } } : {}),
                                            }))
                                          }}
                                        />
                                        <span className="oc-xs oc-sdk-mono">v{entry.version}</span>
                                        <span className="oc-xs oc-muted">{stateWord}{entry.disabled ? ` · ${words.extStateDisabled}` : ''}</span>
                                      </div>
                                      <div className="oc-mgmt-item-meta">
                                        <span className="oc-xs oc-muted">{grantsWord}</span>
                                        {entry.id === 'ocrc' ? <span className="oc-xs oc-muted">{words.extOcrcNote}</span> : null}
                                      </div>
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                            <div className="oc-modal-block">
                              <KitCheck
                                label={words.extCarryGrants}
                                checked={extState.carryGrants === true}
                                onChange={(v) => {
                                  bumpSeq(extGateSeqRef, row.id)
                                  patchCard(row.id, (cur) => ({
                                    extConfirm: undefined,
                                    ...(cur.ext ? { ext: { ...cur.ext, carryGrants: v } } : {}),
                                  }))
                                }}
                              />
                            </div>
                            {extState.result ? <div className="oc-sm">{extState.result}</div> : null}
                            {extList.notes.map((note, i) => (
                              <div key={String(i)} className="oc-xs oc-muted">{`· ${note}`}</div>
                            ))}
                          </>
                        )}
                      </div>
                    </>
                  )}
                  footer={(
                    <div className="oc-row oc-modal-footer-split">
                      <KitButton size="sm" variant="ghost" label={words.closeLabel} onClick={() => closeDialog(row.id, 'extensions')} />
                      <div className="oc-row">
                        {c.extConfirm ? (
                          <>
                            <KitButton key="ext-cancel-arm" size="sm" variant="ghost" label={words.cancelLabel} onClick={() => patchCard(row.id, { extConfirm: undefined })} />
                            <KitButton
                              key="ext-confirm-arm"
                              size="sm"
                              variant="destructive"
                              label={c.extConfirm.lockBlocked ? words.extSyncBtn(c.extConfirm.ids.length) : words.extConfirmArmBtn(extChangedCount)}
                              disabled={writeBusy !== undefined}
                              title={writeLockTitle}
                              loading={busyHas(row.id, `extsync:${row.id}`)}
                              onClick={() => {
                                const snap = c.extConfirm!
                                closeDialog(row.id, 'extensions')
                                void syncExtNow(row.id, { ids: snap.ids, carryGrants: snap.carryGrants })
                              }}
                            />
                          </>
                        ) : extList?.ok ? (
                          <KitButton
                            key="ext-sync-trigger"
                            size="sm"
                            label={words.extSyncBtn(selectedCount)}
                            disabled={selectedCount === 0}
                            title={busyHas(row.id, `extgate:${row.id}`) ? words.popupPreparing : writeLockTitle}
                            loading={busyHas(row.id, `extgate:${row.id}`) || busyHas(row.id, `extsync:${row.id}`)}
                            onClick={() => void extGate(row.id)}
                          />
                        ) : null}
                      </div>
                    </div>
                  )}
                  onCancel={() => closeDialog(row.id, 'extensions')}
                />
              )
            })() : null}

            {/* Management dialog 3: OpenChamber preferences (`size="lg"`, role="dialog").
                Exact mirror of Extensions: 5-branch body order, inline
                `.oc-modal-confirm` inside scrollable body, structured 4-file
                list, lock-exempt Refresh plan, and single-row pinned footer. */}
            {c.dialog === 'prefs' ? (() => {
              const files = prefsInfo?.ok ? prefsInfo.files : []
              const selectedMap = prefsState?.selected ?? {} as Partial<Record<PrefsCarryFile, boolean>>
              const selectedCount = PREFS_FILES.filter((file) => selectedMap[file] ?? files.find((plan) => plan.file === file)?.local ?? false).length
              const prefsDestructiveCount = c.prefsConfirm
                ? c.prefsConfirm.files.filter((file) => {
                    const p = c.prefsConfirm!.plan.plan?.find((x) => x.file === file)
                    return !p || (p.state !== 'new' && p.state !== 'same')
                  }).length
                : 0
              return (
                <KitModal
                  size="lg"
                  role="dialog"
                  title={words.prefsTitle}
                  subtitle={words.prefsHint}
                  headerAction={(
                    <KitButton
                      size="xs"
                      variant="outline"
                      label={words.prefsRefresh}
                      loading={busyHas(row.id, `prefsinfo:${row.id}`)}
                      onClick={() => void loadPrefsInfo(row.id)}
                    />
                  )}
                  body={(
                    <>
                      {renderCardErrorBanner(row.id)}
                      {c.prefsConfirm ? (
                        <div key="prefs-confirm" ref={confirmRef} className="oc-modal-confirm oc-in">
                          <div className="oc-modal-confirm-head">{words.prefsPopupTitle(c.prefsConfirm.files.length)}</div>
                          <div className="oc-preview">
                            <div className="oc-preview-head">{words.prefsPopupHead}</div>
                            <div className="oc-rows">
                              {c.prefsConfirm.plan.plan?.filter((p) => c.prefsConfirm!.files.includes(p.file)).map((p) => {
                                const word = p.state === 'new' ? words.prefsStateNew
                                  : p.state === 'same' ? words.prefsStateSame
                                    : p.state === 'changed' ? words.prefsStateChanged
                                      : p.state === 'merged' ? words.prefsStateMerged((p.settings?.changed ?? 0) + (p.settings?.added ?? 0))
                                        : p.state === 'missing-local' ? words.prefsStateMissing
                                          : words.prefsStateUnknown
                                return (
                                  <Row key={p.file} tone={p.state === 'new' || p.state === 'same' ? undefined : 'warn'} lead={p.file} title={word} sub={p.detail} />
                                )
                              })}
                            </div>
                          </div>
                          {c.prefsConfirm.files.includes('plugin-switches.json') ? (
                            <span className="oc-xs oc-muted">{words.prefsPopupSwitchesNote}</span>
                          ) : null}
                          <span className="oc-xs oc-muted">{words.prefsPopupBackupNote}</span>
                          <span className="oc-xs oc-muted">{words.prefsPopupCorruptNote}</span>
                          {c.prefsConfirm.lockBlocked ? (
                            <span className="oc-xs oc-muted">{words.extConfirmLockNote}</span>
                          ) : null}
                        </div>
                      ) : null}
                      <div key="prefs-body-content" className="oc-col">
                        {!prefsState || !prefsInfo ? (
                          busyHas(row.id, `prefsinfo:${row.id}`) ? (
                            <div className="oc-row">
                              <KitSpinner />
                              <span className="oc-xs oc-muted">{words.prefsLoading}</span>
                            </div>
                          ) : null
                        ) : !prefsInfo.ok ? (
                          <>
                            <div className="oc-in"><KitBanner tone="error" title={words.errorTitle} body={prefsInfo.detail ?? words.commonUnknown} /></div>
                            {prefsInfo.notes.map((note, i) => (
                              <div key={String(i)} className="oc-xs oc-muted">{`· ${note}`}</div>
                            ))}
                          </>
                        ) : (
                          <>
                            <div className="oc-mgmt-item-list">
                              {files.map((plan) => {
                                const stateWord = plan.state === 'new' ? words.prefsStateNew
                                  : plan.state === 'same' ? words.prefsStateSame
                                    : plan.state === 'changed' ? words.prefsStateChanged
                                      : plan.state === 'merged' ? words.prefsStateMerged((plan.settings?.changed ?? 0) + (plan.settings?.added ?? 0))
                                        : plan.state === 'missing-local' ? words.prefsStateMissing
                                          : words.prefsStateUnknown
                                return (
                                  <div className="oc-mgmt-item-row" key={plan.file}>
                                    <div className="oc-mgmt-item-top">
                                      {/* missing-local renders disabled: you cannot carry
                                          a file the control side does not have. */}
                                      <KitCheck
                                        label={plan.file}
                                        checked={selectedMap[plan.file] ?? plan.local}
                                        disabled={plan.state === 'missing-local'}
                                        onChange={(v) => {
                                          bumpSeq(prefsGateSeqRef, row.id)
                                          patchCard(row.id, (cur) => ({
                                            prefsConfirm: undefined,
                                            ...(cur.prefs ? { prefs: { ...cur.prefs, selected: { ...cur.prefs.selected, [plan.file]: v } } } : {}),
                                          }))
                                        }}
                                      />
                                      <span className="oc-xs oc-muted">{stateWord}</span>
                                    </div>
                                    {plan.detail ? (
                                      <div className="oc-mgmt-item-meta">
                                        <span className="oc-xs oc-muted">{plan.detail}</span>
                                      </div>
                                    ) : null}
                                  </div>
                                )
                              })}
                            </div>
                            {prefsState.result ? <div className="oc-sm">{prefsState.result}</div> : null}
                            {prefsInfo.notes.map((note, i) => (
                              <div key={String(i)} className="oc-xs oc-muted">{`· ${note}`}</div>
                            ))}
                          </>
                        )}
                      </div>
                    </>
                  )}
                  footer={(
                    <div className="oc-row oc-modal-footer-split">
                      <KitButton size="sm" variant="ghost" label={words.closeLabel} onClick={() => closeDialog(row.id, 'prefs')} />
                      <div className="oc-row">
                        {c.prefsConfirm ? (
                          <>
                            <KitButton key="prefs-cancel-arm" size="sm" variant="ghost" label={words.cancelLabel} onClick={() => patchCard(row.id, { prefsConfirm: undefined })} />
                            <KitButton
                              key="prefs-confirm-arm"
                              size="sm"
                              variant="destructive"
                              label={c.prefsConfirm.lockBlocked ? words.prefsSyncBtn(c.prefsConfirm.files.length) : words.prefsConfirmArmBtn(prefsDestructiveCount)}
                              disabled={writeBusy !== undefined}
                              title={writeLockTitle}
                              loading={busyHas(row.id, `prefsync:${row.id}`)}
                              onClick={() => {
                                const snap = c.prefsConfirm!
                                closeDialog(row.id, 'prefs')
                                void syncPrefsNow(row.id, { files: snap.files })
                              }}
                            />
                          </>
                        ) : prefsInfo?.ok ? (
                          <KitButton
                            key="prefs-sync-trigger"
                            size="sm"
                            label={words.prefsSyncBtn(selectedCount)}
                            disabled={selectedCount === 0}
                            title={busyHas(row.id, `prefsgate:${row.id}`) ? words.popupPreparing : writeLockTitle}
                            loading={busyHas(row.id, `prefsgate:${row.id}`) || busyHas(row.id, `prefsync:${row.id}`)}
                            onClick={() => void prefsGate(row.id)}
                          />
                        ) : null}
                      </div>
                    </div>
                  )}
                  onCancel={() => closeDialog(row.id, 'prefs')}
                />
              )
            })() : null}

            {/* Standalone cleanup popup ("Clean up old versions"): opens with
                the preparation read already in flight (the menu handler fired
                it). Confirm is a gated write — the job joins the write lock
                and the operation console carries the run. Zero victims is an
                honest dead end (confirm disabled), never a hidden no-op; a
                failed read keeps the popup open with its own banner + Retry. */}
            {c.dialog === 'cleanup' ? (
              <KitModal
                size="sm"
                role="alertdialog"
                title={words.cleanupPopupTitle}
                body={(
                  <div className="oc-col oc-in">
                    {c.cleanup?.failed ? (
                      <>
                        <KitBanner tone="error" title={words.popupPrepFailed} body={c.cleanup.failed} action={{ label: words.popupRetry, onClick: () => openCleanup(row.id) }} />
                        <span className="oc-xs oc-muted">{words.cleanupUnreachable}</span>
                      </>
                    ) : c.cleanup?.plan ? (
                      c.cleanup.plan.wouldRemove.length > 0 ? (
                        <>
                          <div className="oc-preview">
                            <div className="oc-preview-head">{words.cleanupVictimsHead}</div>
                            <div className="oc-rows">
                              {c.cleanup.plan.wouldRemove.map((slot) => (
                                <Row key={slot} tone="warn" lead={words.rowStep} title={slot} mono />
                              ))}
                            </div>
                          </div>
                          <div className="oc-preview">
                            <div className="oc-preview-head">{words.cleanupKeptHead}</div>
                            <div className="oc-rows">
                              {c.cleanup.plan.kept.map((slot) => (
                                <Row key={slot} lead={words.rowStep} title={slot} mono />
                              ))}
                            </div>
                          </div>
                          <div className="oc-xs oc-muted">{c.cleanup.plan.detail}</div>
                        </>
                      ) : (
                        <>
                          <span className="oc-sm">{words.cleanupNothing}</span>
                          <div className="oc-preview">
                            <div className="oc-preview-head">{words.cleanupKeptHead}</div>
                            <div className="oc-rows">
                              {c.cleanup.plan.kept.map((slot) => (
                                <Row key={slot} lead={words.rowStep} title={slot} mono />
                              ))}
                            </div>
                          </div>
                        </>
                      )
                    ) : (
                      <div className="oc-row">
                        <KitSpinner />
                        <span className="oc-xs oc-muted">{words.popupPreparing}</span>
                      </div>
                    )}
                  </div>
                )}
                footer={(
                  <div className="oc-row">
                    <KitButton size="sm" variant="ghost" label={words.cancelLabel} onClick={() => closeDialog(row.id, 'cleanup')} />
                    <KitButton
                      size="sm"
                      variant="destructive"
                      label={words.cleanupConfirmBtn}
                      disabled={!c.cleanup?.plan || c.cleanup.plan.wouldRemove.length === 0 || writeBusy !== undefined}
                      title={!c.cleanup?.plan || c.cleanup.plan.wouldRemove.length === 0 ? undefined : writeLockTitle}
                      loading={busyHas(row.id, `prune:${row.id}`)}
                      onClick={() => { closeDialog(row.id, 'cleanup'); void pruneNow(row.id) }}
                    />
                  </div>
                )}
                onCancel={() => closeDialog(row.id, 'cleanup')}
              />
            ) : null}

            {/* Logs (SubCard + tabs): collapsed by default; the collapsed
                summary carries each group's newest line (truncated). gen = the
                action generation (pressing "Logs" again remounts and returns to
                the controller-forward tab); the 5s poll runs only while
                expanded (the open flag feeds logSig, collapse pauses it). The
                tabs render only the tablist track; content is conditionally
                rendered by activeId; onChange goes through the functional
                patchCard (KitTabs' shallow-compare guard's closure-stability
                contract). */}
            {c.logs ? (
              <SubCard
                key={c.logs.gen}
                title={words.logsTitle}
                summary={[
                  words.logSummaryController(c.logs.lines[c.logs.lines.length - 1] ?? words.logEmpty),
                  words.logSummaryInstance(c.logs.peer?.instance[c.logs.peer.instance.length - 1] ?? words.logEmpty),
                  words.logSummaryApp(c.logs.peer?.app[c.logs.peer.app.length - 1] ?? words.logEmpty),
                ].join(' · ')}
                defaultOpen={false}
                onOpenChange={(open) => patchCard(row.id, (cur) => (cur.logs ? { logs: { ...cur.logs, open } } : {}))}
              >
                <div className="oc-xs oc-muted">{words.logsLiveHint}</div>
                {c.logs.peer && !c.logs.peer.ok ? (
                  <div className="oc-in"><KitBanner tone="warning" title={words.peerLogFailTitle} body={c.logs.peer.error ?? words.commonUnknown} /></div>
                ) : null}
                <KitTabs
                  items={[
                    { id: 'forward', label: words.tabForward, count: c.logs.lines.length },
                    ...(c.logs.peer ? [
                      { id: 'instance', label: words.tabInstance, count: c.logs.peer.instance.length },
                      { id: 'app', label: words.tabApp, count: c.logs.peer.app.length },
                    ] : []),
                  ]}
                  activeId={c.logsTab ?? 'forward'}
                  onChange={(id) => patchCard(row.id, () => ({ logsTab: id }))}
                />
                {(c.logsTab ?? 'forward') === 'forward' ? (
                  <pre className="oc-pre">{c.logs.lines.length ? c.logs.lines.join('\n') : words.logEmpty}</pre>
                ) : c.logs.peer && (c.logsTab ?? 'forward') === 'instance' ? (
                  <pre className="oc-pre">{c.logs.peer.instance.length ? c.logs.peer.instance.join('\n') : words.logEmptyInstance}</pre>
                ) : c.logs.peer ? (
                  <pre className="oc-pre">{c.logs.peer.app.length ? c.logs.peer.app.join('\n') : words.logEmpty}</pre>
                ) : null}
              </SubCard>
            ) : null}

            {/* Check results: the plan's read-only verdict + the install/
                upgrade entries (their confirm gates live below). Row grammar =
                .oc-sdk-row + ✓/✗/⚠ status icons (the old mixed-bullet wall of
                text let the install button stay clickable even with FAILs). */}
            {c.plan ? (() => {
              if (!c.plan) return null
              const plan = c.plan.reply
              /** A FAIL row present → the write primary disables and explains
               *  itself. FAIL rows only appear in reuse mode
               *  (provisionActions); they state the hard reason an install
               *  cannot proceed. */
              const planFails = plan.actions.filter((a) => a.startsWith('FAIL'))
              const isReusePlan = plan.provision === 'reuse'
              const failGate = planFails.length > 0
                ? isReusePlan
                  ? words.failGateReuse(planFails.length)
                  : words.failGatePush(planFails.length)
                : undefined
              /** engineError, the same long copy, may appear only once — the
               *  reuse-mode FAIL row already carries it, so no extra KitBanner;
               *  push mode has no FAIL rows and the banner speaks once. The
               *  OpenCode row itself keeps only the short verdict. */
              const engineError = plan.engineError
              const engineErrorInFail = Boolean(engineError) && planFails.some((a) => a.includes(engineError ?? ''))
              const pushWillWrite = plan.provision !== 'reuse' && plan.actions.some((a) => a.startsWith('push ') || a.startsWith('install the pinned OpenCode '))
              return (
                <>
                <SubCard
                  key={c.plan.gen}
                  title={words.planTitle}
                  summary={!plan.reachable
                    ? words.planSummaryUnreachable
                    : planFails.length > 0
                      ? words.planSummaryFails(planFails.length)
                      : words.planSummaryPass}
                  defaultOpen
                >
                {/* Check-result rows live in the zero-gap .oc-rows stack; the
                    "what will happen" preview rows follow the same rule. */}
                <div className="oc-rows">
                  {plan.reachable ? (
                    <Row
                      tone="ok"
                      lead={words.rowSystem}
                      title={plan.inspected?.uname ?? '?'}
                      sub={plan.inspected?.home ? `HOME=${plan.inspected.home}` : undefined}
                      meta={plan.inspected?.glibc ? words.glibcVersion(plan.inspected.glibc) : undefined}
                    />
                  ) : (
                    <Row tone="err" lead={words.rowSystem} title={words.planUnreachable(plan.sshError ?? words.commonUnknown)} />
                  )}
                {/* When ssh is unreachable the core only answers reachable/
                    sshError/empty actions — the peer was not probed, so
                    undefined must never render as fact claims like "missing /
                    version mismatch / push install". */}
                {plan.reachable ? (
                  <>
                    {plan.runtime
                      ? <Row tone="ok" lead={words.rowRuntime} title={words.nodeVersion(plan.runtime)} />
                      : <Row tone="warn" lead={words.rowRuntime} title={plan.provision === 'reuse' ? words.missingRuntimeReuse : words.missingRuntimePush} />}
                    {plan.app
                      ? <Row tone="ok" lead={words.rowOpenchamber} title={plan.app} sub={plan.liveApp && plan.liveApp !== plan.app ? words.liveAppReports(plan.liveApp) : undefined} />
                      : <Row tone="warn" lead={words.rowOpenchamber} title={plan.provision === 'reuse' ? words.missingRuntimeReuse : words.missingAppPush} />}
                    {plan.engine
                      ? <Row tone="ok" lead={words.rowOpencode} title={words.engineLine(plan.engine.path, plan.engine.version)} />
                      : <Row tone="err" lead={words.rowOpencode} title={words.engineMissing} />}
                    <Row
                      lead={words.rowTier}
                      title={tierLabel(plan.tier, locale)}
                      sub={words.tierSub(plan.inspected?.glibc ?? '?', plan.provision === 'reuse' ? words.provisionReuseWord : words.provisionPushWord)}
                    />
                    {plan.bind === 'lan' ? (
                      <Row
                        tone="warn"
                        lead={words.fieldBind}
                        title={words.planBindLanTitle(plan.inspected?.ips?.length ? plan.inspected.ips.map((ip) => `http://${ip}:${plan.instancePort ?? ''}`).join(' / ') : '')}
                        sub={words.planBindLanSub}
                      />
                    ) : null}
                    {plan.egress ? (
                      <Row
                        lead={words.rowNetwork}
                        title={plan.egress.relay ? words.netRelay : words.netDirect}
                        sub={words.egressPolicyLine(egressModeLabel(plan.egress.mode, locale), plan.egress.reason)}
                      />
                    ) : null}
                    {plan.latestPack && 'error' in plan.latestPack ? (
                      <Row tone="warn" lead={words.rowChannelLatest} title={words.channelLookupFail(plan.latestPack.error)} />
                    ) : null}
                    {plan.auth ? (
                      <Row
                        tone={plan.auth.sync === 'match' ? 'ok' : plan.auth.sync === 'drift' ? 'warn' : undefined}
                        lead={words.rowAuth}
                        title={plan.auth.sync === 'match'
                          ? words.authMatch
                          : plan.auth.sync === 'drift'
                            ? words.authDriftPlan(plan.auth.reason ?? words.authDriftDefaultReason)
                            : words.authUndecided(plan.auth.reason ?? words.probeFailed)}
                        sub={words.authPlanSub}
                      />
                    ) : null}
                    {plan.engineCandidates.length > 0 ? (
                      plan.engineCandidates.map((ec) => (
                        <Row key={ec.path} lead={words.rowCandidate} title={ec.raw || words.versionUnknown} sub={ec.path} />
                      ))
                    ) : null}
                    {engineError && !engineErrorInFail ? <KitBanner tone="warning" title={words.engineErrorTitle} body={engineError} /> : null}
                  </>
                ) : null}
                </div>
                {plan.reachable ? (
                  <div className="oc-preview">
                    <div className="oc-preview-head">{words.planActionsHead}</div>
                    <div className="oc-rows">
                      {plan.actions.map((a, i) => {
                        const fail = a.startsWith('FAIL')
                        const pass = a.startsWith('checks passed')
                        return fail ? (
                          <Row key={String(i)} tone="err" lead={words.actionFailedLead} title={a.replace(/^FAIL\s*/, '')} />
                        ) : pass ? (
                          <Row key={String(i)} tone="ok" lead={words.actionPassLead} title={a} />
                        ) : (
                          <Row key={String(i)} lead={words.rowStep} title={a} />
                        )
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="oc-xs oc-muted">{words.planUnreachableFoot}</div>
                )}
                <KitSeparator />
                {/* The arm trigger is write-lock exempt (§ the popup shell:
                    opens are user gestures on read-only facts; only consent
                    stays gated). The FAIL gate still blocks: a plan with
                    failing rows cannot be armed into a popup. */}
                <div className="oc-row">
                  <KitButton
                    size="sm"
                    variant={upgradeTo ? 'outline' : 'default'}
                    label={isReusePlan ? words.armReuseBtn : words.armInstallBtn(row.appVersion)}
                    disabled={!plan.reachable || Boolean(failGate)}
                    title={!plan.reachable ? words.armUnreachableTitle : failGate}
                    onClick={() => openDialog(row.id, 'install')}
                  />
                </div>
                </SubCard>
                {/* Install popup: the three-sentence variant logic + the
                    plan's itemized action rows (the same rows the "What will
                    happen" preview shows), so the consent sees the write list
                    without scrolling the card. FAIL rows render tone=err and
                    disable confirm with the gate text. Confirm runs the
                    unchanged applyNow; the popup closes and the operation
                    console takes over. */}
                {c.dialog === 'install' && plan.reachable ? (
                  <KitModal
                    size="sm"
                    role="alertdialog"
                    title={words.installPopupTitle}
                    body={(
                      <div className="oc-col oc-in">
                        <span>{isReusePlan
                          ? words.confirmReuseText
                          : pushWillWrite
                            ? words.confirmWriteText
                            : words.confirmNoWriteText}</span>
                        <div className="oc-preview">
                          <div className="oc-preview-head">{words.planActionsHead}</div>
                          <div className="oc-rows">
                            {plan.actions.map((a, i) => {
                              const fail = a.startsWith('FAIL')
                              const pass = a.startsWith('checks passed')
                              return fail ? (
                                <Row key={String(i)} tone="err" lead={words.actionFailedLead} title={a.replace(/^FAIL\s*/, '')} />
                              ) : pass ? (
                                <Row key={String(i)} tone="ok" lead={words.actionPassLead} title={a} />
                              ) : (
                                <Row key={String(i)} lead={words.rowStep} title={a} />
                              )
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                    footer={(
                      <div className="oc-row">
                        <KitButton size="sm" variant="ghost" label={words.cancelLabel} onClick={() => closeDialog(row.id, 'install')} />
                        <KitButton
                          size="sm"
                          variant="destructive"
                          label={isReusePlan ? words.confirmCheck : words.confirmInstall}
                          disabled={writeBusy !== undefined || Boolean(failGate)}
                          title={failGate ?? writeLockTitle}
                          loading={busyHas(row.id, `apply:${row.id}`)}
                          onClick={() => { closeDialog(row.id, 'install'); void applyNow(row, isReusePlan) }}
                        />
                      </div>
                    )}
                    onCancel={() => closeDialog(row.id, 'install')}
                  />
                ) : null}
              </>
            )
          })() : null}
          </div>
        )
      })}
    </div>
  )
}
