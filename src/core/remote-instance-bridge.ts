/**
 * Remote instance lifecycle — the half that actually drives ssh.
 *
 * Three responsibilities:
 *   · **Engine gate on every path that can start something**: `plan`, `apply`
 *     and `up` all refuse to proceed when the far side has no opencode v2
 *     (major 2, ≥ 2.0.20). A pinned `enginePath` must itself satisfy the gate;
 *     we never silently swap the user's pin for another binary.
 *   · **Restart-restore**: the persisted list plus `ensureAll()` is what
 *     re-establishes every tunnel after the control side restarts.
 *   · **Forward supervision**: keepalives are in the ssh args, and an
 *     unexpected exit reconnects with `nextRetryDelay` (2s→60s) — toggled by
 *     `instance.reconnect`.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ocrcHome } from '../utils/paths.js'
import { createLogger } from '../utils/logger.js'
import { parseGlibcVersion, nextRetryDelay } from './remote-common.js'
import { createInstanceProxy, type InstanceProxy } from './remote-instance-proxy.js'
import {
  DEFAULT_ENGINE_CANDIDATES, PROXY_DEFAULTS, buildEngineProbeCommand,
  buildForwardArgs, buildRelayForwardArgs, buildInstanceServeCommand, buildInstanceStopCommand, buildRemotePortProbeCommand, buildSshExecArgs,
  buildPeerPortProbeCommand, parsePortProbe, provisionActions, buildPeerLogCommand, parsePeerLogs, type PeerLogs,
  buildInstanceProxyProbeCommand, parseInstanceProxyProbe, relayProxyUrl,
  buildPairLinkCommand, parsePairLink, describePairLink, buildEgressProbeCommand, parseEgressProbe, resolveEgressPolicy,
  relayHostFor, type BindMode,
  buildFirewallPortCommand, buildFirewallProbeCommand, isLanAddress, parseFirewallProbe,
  type FirewallBackend, type FirewallState,
  EGRESS_DEFAULT, type EgressMode, type EgressProbe, type ProvisionMode,
  decideUpgrade,
  NODE_RUNTIME,
  buildTerminalProbeCommand, errorLineFromLog, hostKeyFailureHint, instancePaths, parseTerminalProbe,
  engineErrorLine, judgeEngineCompat, judgeInstanceVersion, parseEngineProbe, pickV2Engine, withCompatRetry, type EngineCandidate,
  type EngineCompatPayload, type EnginePick, type ForwardSpec, type InstanceProxyConfig,
  type RemoteInstance, type SshTargetRef,
} from './remote-instance.js'
import { appPackTierForGlibc, buildAppProbeCommand, buildListAppSlotsCommand, buildOfflineGuardExports, buildPruneAppSlotsCommand, buildRuntimeProbeCommand, engineGlibcHintLine, enginePinLine, enginePinSourceNote, parseAppSlots, pickRollbackTarget, pipeTarOverSsh, provisionOffline, pruneVictims, resolveEnginePin, resolveEnginePinWithSource, sshRun, sshRunWithStdin, stdinRunTransport, type AppPackTier, type SshResult } from './remote-instance-push.js'
import { latestPublishedPack, latestEngineVersion, packReleaseAvailable, planUpgradeRun, type LatestEngineResult, type UpgradeRun } from './app-pack-registry.js'
import {
  BINDING_REASON_TEXT, buildAuthSyncRunScript, buildConfigApplyScript, buildPeerConfigReadScript,
  buildPeerPullScript, decideAuthSyncV2, enginePushEntries, extractConfigTar, gunzipCapped, isSafeConfigRel,
  judgeInstanceBinding, parseAuthSyncRun, parsePeerConfigRead, parsePullFailures, parsePullSize,
  resolveManagedPaths,
  diffConfig, discardStaging, planConfigSync, readLocalConfig, stageConfigFiles, MAX_PULL_BYTES,
  pushScopeFileFilter, sanitizeSyncScope, syncEntryCovering, syncEntrySources,
  scopeAllowsPull, scopeAllowsPush, syncScopeDirection, INSTANCE_SYNC_ENTRIES,
  type AuthSyncState, type LocalConfigState, type PeerConfigState, type ConfigFileState,
  type AuthSyncRunView, type EngineCredView, type ProviderProbeView,
} from './instance-config.js'
import type { InstanceSyncScope } from './remote-instance.js'
import { compileIgnoreMatcher, DEFAULT_IGNORE_PATHS } from '../utils/ignore-patterns.js'
import { componentIdentity, installPreparedComponent, mergeOptionsDeep, nameOf, pluginEntryFor, registerPeerPlugins, resolveComponentSources } from './components.js'
import type { ComponentSourceResolution } from './components.js'
import type { PeerPluginEntry } from './components.js'
import { renderConfig } from './config-merge.js'
import {
  buildExtensionListEntries, buildExtensionPushScript, buildGuestInstallScript, buildGuestListScript,
  isSafeExtensionId, openchamberConfigDir, parseRemoteGuests, readLocalOpenchamberExtensions,
  type ExtensionSyncOutcome, type ExtensionSyncResult, type ExtensionsListOutcome,
  type LocalOpenchamberExtension, type RemoteGuest,
} from './openchamber-extensions.js'
import {
  PREFS_CARRY_FILES, PREFS_LAST_GOOD_FILE, buildPrefsApplyScript, buildPrefsReadScript,
  filterCarriedSettings, mergePreferences, mergeSettings, parsePrefsReadOutput, planPrefsCarry,
  prefsApplyOrder, stripPreferenceUpdatedAt,
  type PrefsCarryFile, type PrefsFilePlan, type PrefsInfoOutcome, type PrefsRemoteFile,
  type PrefsSyncOutcome,
} from './openchamber-prefs.js'
import { askpassEnv } from './ssh-askpass.js'
import { clearForwardMarker, describeHolders, findHolder, writeForwardMarker, type ForwardKind } from './forward-ownership.js'
import type { RemoteInstancesStore } from './remote-instances.js'

const log = createLogger('remote-instance')

/** Guardrail for the config-document side of sync-config: besides the file
 *  count, the detail must state where opencode.json(c) landed — merged and
 *  written, unchanged and not rewritten, or held back by the sync scope. When
 *  the local side has no config layer at all there is nothing to compare, so
 *  say nothing (planConfigSync already reports that separately). */
function configDocNote(plan: { configChanged: boolean; basename: string }, local?: { layers: ConfigFileState[] }, scopeGated = false): string {
  if (plan.configChanged) return `; config document merged and written to ${plan.basename}`
  if (scopeGated) return '; config document not rewritten (outside the default push scope)'
  if (local && local.layers.length === 0) return ''
  return '; config document unchanged (provider and other keys already match the control side on the remote machine; not rewritten)'
}

/** How often external mode re-checks the far side it cannot watch. */
const EXTERNAL_MONITOR_MS = 20_000

export type InstanceState =
  | 'unknown' | 'checking' | 'provisioning' | 'starting' | 'online'
  | 'offline' | 'error' | 'disabled' | 'cleaning'

export interface InstanceStatus {
  id: string
  state: InstanceState
  detail?: string
  since?: number
  /** `http://127.0.0.1:<localPort>` — the URL the user actually opens. */
  url: string
  /** Who owns the UI tunnel: this manager (`self`) or the desktop shell (`external`). */
  tunnelOwner?: 'self' | 'external'
  forwardPid?: number
  forwardAttempts?: number
  /** One line per forward leg that has a holder on disk (ui/relay/pair),
   *  with pid and role — distinguishes "nobody holds it" from "someone else
   *  does". */
  holders?: string[]
  engine?: { path: string; version: string }
  runtime?: string
  app?: string
  /** The openchamber version the running instance reports (GET /api/version). */
  liveApp?: string
  inspected?: InstanceInspection
  /** Whether the terminal works (node-pty's GLIBCXX dependency is a hard
   *  blocker on EL7); labeled honestly when unavailable. */
  terminal?: { ok: boolean; reason?: string }
  /** Where the controlled host's egress comes out, and what it has dialled. */
  proxy?: { enabled: boolean; localPort: number; remotePort: number; listening: boolean; connects: string[] }
  /** Auth-drift verdict (populated after plan/sync-auth/CLI status probing;
   *  verdict and reason only — no hashes, no credentials). drift = the peer's
   *  auth.json differs from the control side's. */
  auth?: { sync: AuthSyncState; reason?: string; at: number }
  /** Six-state verdict of the latest credential sync/re-check (in-memory,
   *  travels with status; lets the CLI status line name staged/partial). The
   *  ready semantic is `credentialState`. */
  cred?: { state: CredentialState; providerState?: ProviderVerifyState; at: number }
  /** D1: the egress **decision** (not just the relay config) with its reason, so
   *  a peer that is direct by design never looks like a missing relay. */
  egress?: { mode: EgressMode; relay: boolean; reason: string; probe?: EgressProbe; cached: boolean }
  logTail: string[]
}

export interface InstanceInspection {
  uname?: string
  glibc?: string
  home?: string
  /** All addresses of the peer (full `hostname -I`) — the address menu for
   *  bind=lan; display only, never a decision. */
  ips?: string[]
}

export interface InstancePlan {
  id: string
  target: string
  reachable: boolean
  sshError?: string
  inspected?: InstanceInspection
  runtime?: string
  app?: string
  engine?: { path: string; version: string }
  engineError?: string
  engineCandidates: EngineCandidate[]
  actions: string[]
  url: string
  /** Version the running instance reports (measured; may differ from the pin —
   *  that is exactly what a manually upgraded peer looks like). */
  liveApp?: string
  /** Latest pack published on the release channel (upgrade target candidate);
   *  an `error` when it cannot be fetched, reported as-is. */
  latestPack?: { version: string } | { error: string }
  /** Credential-drift verdict (probed as part of the plan; the panel flags
   *  "credentials differ" on drift). */
  auth?: { sync: AuthSyncState; reason?: string; at: number }
  /** The effective egress policy, probed while planning when the mode is
   *  `auto` — "auto" is only a choice, the user still has to see what it picked. */
  egress?: { mode: EgressMode; relay: boolean; reason: string; probe?: EgressProbe }
  /** Push the pack or reuse the installed one — what the install button will do. */
  provision?: ProvisionMode
  /** The peer's bind surface (the plan states it together with the exposure
   *  cost). */
  bind?: BindMode
  /** Which app pack this peer gets, decided by its glibc (legacy rebuilds
   *  node-pty). Shown read-only — it is derived, never a user choice. */
  tier?: AppPackTier
  /** Is the instance port already taken on the peer? `unknown` when neither
   *  our runtime nor `ss`/`netstat` could answer — never silently "free". */
  peerPort?: 'open' | 'closed' | 'unknown'
}

export interface InstanceOutcome {
  ok: boolean
  detail: string
  /** Automatic provisioning would write to the remote machine but no consent
   *  was given (non-interactive, no --yes, no confirm gate) — the CLI exits
   *  with code 2 and prints actions; the panel walks the user into "install". */
  needsConsent?: boolean
  /** What automatic provisioning would do (provisionActions output, attached
   *  on needsConsent/cancel). */
  actions?: string[]
}

/** What a sync would change, as the panel shows it before anything moves. */
export interface InstanceConfigDiff {
  localDir: string
  add: string[]
  change: string[]
  same: string[]
  peerOnly: string[]
  unknown: string[]
  auth: { local: boolean; peer: boolean }
  /** The ignore table this diff was computed under (same caliber as sync/pull). */
  ignore: { patterns: string[]; filtered: number }
  /** The per-entry sync scope surface: the whitelist entry names the panel's
   *  "Sync scope" card configures (always the existing entry set — the scope
   *  never grows the sync surface) and this record's current scope. */
  syncEntries: string[]
  syncScope?: InstanceSyncScope
  /** What one sync would do right now (the same plan the apply step uses). */
  plan: {
    basename: string
    configChanged: boolean
    files: string[]
    deletes: string[]
    keyDeletes: { requested: string[]; removed: string[] }
    keyDeleteCandidates: Array<{ collection: string; key: string }>
    /** v2 `plugins` entries the components being installed require. */
    managedPlugins: PeerPluginEntry[]
    droppedManagedKeys: string[]
    secretsReplaced: Array<{ path: string; env: string }>
    baseUrlRewrites: Array<{ provider: string; from?: string; to: string }>
    commentsWillBeLost?: boolean
    /** Keys the peer's own commented layer will keep overriding (see
     *  `findShadowedKeys`): the reason a sync can look like it did nothing. */
    shadowed: string[]
    notes: string[]
  }
  peerError?: string
}

export interface InstanceConfigOutcome { ok: boolean; detail: string }

/** Pull-back (peer → control side): peerOnly paths are created new with zero
 *  conflicts; for paths that differ on both sides the pull snapshots the
 *  overwritten files to `~/.ocrc/pull-backup-<timestamp>/<id>/` before writing. */
export interface InstancePullOutcome {
  ok: boolean
  detail: string
  /** Uncompressed bytes the peer reported (preview + real run). */
  bytes?: number
  pulled?: string[]
  backedUp?: string[]
  backupRoot?: string
  skipped?: Array<{ name: string; type: string }>
}

/** The install (apply) sub-steps the panel can render as live progress. Keys
 *  are stable identifiers — the manager fires only steps that actually run
 *  (push and reuse-install both cover runtime/engine/app; `probe` is
 *  push-only, `components` fires only for an explicit component list) and the
 *  panel maps key → localized label itself. */
export type ApplyStepKey = 'probe' | 'runtime' | 'engine' | 'app' | 'components'
export type ApplyStepPhase = 'start' | 'done' | 'failed'

export interface RemoteInstanceManager {
  plan(id: string): Promise<InstancePlan>
  /** Push runtime + engine + app (offline path) — the engine gate runs first.
   *  `componentsFromConfig`: component sources are read from the control
   *  opencode.json(c) `plugins` array; no new fields are introduced and the
   *  read goes through the manager-level localConfigDir. `onStep`: install
   *  sub-step progress, fired at real deploy boundaries only (never a timer or
   *  a percentage — an unobservable stretch simply emits no events). */
  apply(id: string, opts?: { force?: boolean; engineVersion?: string; guard?: boolean; trace?: string; onLog?: (line: string) => void; tier?: AppPackTier; components?: string[]; componentsFromConfig?: boolean; onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void; onProgress?: (sent: number, total: number) => void }): Promise<InstanceOutcome>
  /** Move this server onto the latest pack published on the release channel
   *  (`--to`/`payload.to` pins an exact version). If the target has no pack,
   *  say so and write nothing; an instance that was online before the upgrade
   *  restarts automatically to load the new version.
   *  Old version slots are not deleted until the health check (up's
   *  waitHealthy) passes (apps are versioned directories anyway); if the
   *  post-restart health check fails, return failure and name rollback.
   *  `healthTimeoutMs` is a test seam (real-machine calls omit it; default 45s).
   *  After a successful upgrade (apply passed / restart loaded and passed the
   *  health check), prune removes the old version slots by default; `keepOld`
   *  (CLI --keep-old) keeps them explicitly.
   *  When the health check fails the old slots remain and rollback is the way
   *  back — only the success path cleans up.
   *  `onStep`/`onProgress`: the upgrade delegates to apply — both hooks are
   *  forwarded, so an upgrade's transfers are as visible as an install's.
   *  `engineOnly`: upgrade only the OpenCode engine when OpenChamber already
   *  matches the channel's latest pack (refuses with zero writes if the channel
   *  moved ahead of `appVersion`, if the store pin already matches channel
   *  latest, or if combined with `to` or `keepOld`); never sweeps OpenChamber
   *  version slots. */
  upgrade(id: string, opts?: { to?: string; healthTimeoutMs?: number; keepOld?: boolean; engineOnly?: boolean; onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void; onProgress?: (sent: number, total: number) => void }): Promise<InstanceOutcome & { from: string; to: string; changed: boolean }>
  /** Roll back to a retained old version slot (`openchamber/<old-version>`) —
   *  the pin flips back, and an instance that was online before the upgrade
   *  restarts to load it and runs the health check. With no old version to
   *  return to (or an incomplete slot) it fails clearly and writes nothing. */
  rollback(id: string, opts?: { healthTimeoutMs?: number }): Promise<InstanceOutcome & { from: string; to?: string; changed: boolean }>
  /** Delete retained old version slots. Only version-shaped slots are removed;
   *  the running version itself and its same-version repair backup
   *  (`<version>.ocrc-bak`) are never touched. `--dry-run` only reports.
   *  `wouldRemove` is the deletion plan: the dry-run populates it with the
   *  slots a real run would delete (`removed` stays empty — nothing was
   *  deleted); a real run mirrors the actually-deleted set there, so a consumer
   *  can always read the victim list from one field. */
  prune(id: string, opts?: { dryRun?: boolean }): Promise<InstanceOutcome & { removed: string[]; wouldRemove: string[]; kept: string[]; dryRun?: boolean }>
  /** Ensure the instance is serving on the far side and the tunnel is up.
   *  `guard` starts it under the poisoned-egress env (offline proof).
   *  `healthTimeoutMs` is a test seam (real-machine calls omit it; the
   *  waitHealthy default cap is 45s).
   *  Pre-start check: when the instance is not running and spare parts are
   *  missing (target OpenChamber absent / runtime missing / engine below
   *  requirement), it automatically takes the same provision path as apply —
   *  `yes` (CLI --yes / the panel's post-confirm retry) provisions directly;
   *  `confirm` (the same confirm gate bootstrap uses) returning false cancels;
   *  with neither, returns needsConsent (CLI exit code 2).
   *  `noProvision` (CLI --no-provision) skips provisioning and just starts. */
  up(id: string, opts?: { guard?: boolean; healthTimeoutMs?: number; noProvision?: boolean; yes?: boolean; confirm?: (actions: readonly string[]) => boolean | Promise<boolean> }): Promise<InstanceOutcome>
  /** Stop the instance and tear the tunnel down (records are kept). */
  down(id: string): Promise<InstanceOutcome>
  /** Measured, not read from in-memory state: whether the tunnel connects plus
   *  the version the instance itself reports. CLI/routes in another process can
   *  then tell the truth too — in-memory state exists only in the process that
   *  owns the tunnel.
   *  `remote` means "the far-side instance is running, but the local forward is
   *  not in this process / on this port" (the desktop shell picked its own
   *  port, or another process holds the tunnel) — not to be treated as unknown. */
  probe(id: string): Promise<{ online: boolean; version?: string; detail?: string; remote?: boolean }>
  /** Ask the peer's own openchamber for a single-use pairing link (identity stays
   *  upstream's: the link is redeemed for a per-device, revocable token). We only
   *  hold the `-L` that makes its URL reachable.
   *  `address` names a LAN direct-connection candidate: measured and firewall-
   *  opened for `address:instancePort` before generating; without sudo returns
   *  `needsSudo` and the caller collects the password and retries (password is
   *  used once and discarded). */
  pairLink(id: string, opts?: { address?: string; sudoPassword?: string }): Promise<{ ok: boolean; detail: string; link?: string; expiresAt?: string; url?: string; needsSudo?: boolean; backend?: FirewallBackend }>
  /** The pairing section's address menu: every peer address + per-address
   *  reachability measured from the control side + firewall truth.
   *  Display only: picking an address is always the user's button, not ours. */
  lanInfo(id: string): Promise<{ ok: boolean; detail?: string; port?: number; bind?: BindMode; addresses?: string[]; reachable?: Record<string, boolean>; firewall?: FirewallState }>
  /** Cleanup when bind moves back to loopback: withdraw the firewall rule
   *  previously opened for the instance port. Only the instance port we opened;
   *  without sudo returns `needsSudo` (same handshake as pairlink). */
  closeLanPort(id: string, opts?: { sudoPassword?: string }): Promise<{ ok: boolean; detail: string; needsSudo?: boolean; backend?: FirewallBackend; changed?: boolean }>
  status(id: string): InstanceStatus | undefined
  statusAll(): InstanceStatus[]
  /** D1: decide (and cache) where this peer's egress goes. `status` reads the
   *  cache only — it must not cost an ssh round trip — so a caller that wants a
   *  real answer on a cold process asks for it explicitly. */
  egress(id: string): Promise<{ mode: EgressMode; relay: boolean; reason: string; probe?: EgressProbe }>
  /** Auth-drift probe (same cache semantics as egress): sha256-compare the
   *  control-side and peer auth.json; the verdict goes into the cache and
   *  store.observed; status reads the cache only. Neither credential content
   *  nor hashes ever leave. */
  authSyncState(id: string): Promise<{ sync: AuthSyncState; reason?: string; at: number }>
  /** Local-vs-peer config diff, both directions. Read-only.
   *  `componentResolution` carries the two-step classification of component
   *  sources: when a directory-sourced component already has its bytes on the
   *  peer (peer probe hit), its directory entry is folded into "what one sync
   *  would write"; hints for the remaining entries go into plan.notes. When
   *  absent (panel path) it is derived in place under syncOnly semantics. */
  configDiff(id: string, opts?: { componentResolution?: ComponentSourceResolution }): Promise<InstanceConfigDiff>
  /** One explicit push of the whitelisted config (+ explicit deletions).
   *  `dryRun` computes everything and writes nothing. `only` narrows the push to
   *  the named files (the tree's checkboxes); the merged config doc is not a
   *  selectable file and always travels when the merge changed.
   *  `componentResolution` behaves as in configDiff; when absent (panel path)
   *  it is derived under syncOnly semantics, and the hints land in both detail
   *  and pushLog. */
  syncConfig(id: string, opts?: { deletes?: string[]; keyDeletes?: string[]; dryRun?: boolean; preferCommentedTarget?: boolean; componentResolution?: ComponentSourceResolution; only?: string[] }): Promise<InstanceConfigOutcome>
  /** Pull peer-side paths back into the control tree. peerOnly paths must
   *  not exist locally (zero conflict); paths that differ on both sides
   *  overwrite after a snapshot. `dryRun` reports the size preview only. */
  pullFiles(id: string, opts?: { paths?: string[]; dryRun?: boolean }): Promise<InstancePullOutcome>
  /** Provider credentials (`auth.json`) over ssh stdin, 0600 on the peer.
   *  Contract: whitelist-based merge write + CAS; returns the SyncAuthOutcome
   *  six states — `ok` is command-level semantics (staged counts as done), and
   *  **ready judgments look only at credentialState**. */
  syncAuth(id: string): Promise<SyncAuthOutcome>
  /** verify-auth (first-connect takeover): reads back the running engine's
   *  credentials against `opts.pushed` (the first-connect frozen push-payload
   *  fingerprints, passed in process memory); for the missing/failed subset it
   *  performs exactly one bounded engine push → read-back → final state.
   *  Only the engine surface is pushed; auth.json is not written; no loops.
   *  `provider` = definition-surface verification against the running engine
   *  (/api/config|provider|model|default read-only endpoints, probed only by
   *  verifyAuth); ready = credentialState verified ∧
   *  provider ∈ {verified, n/a}. */
  verifyAuth(id: string, opts?: { pushed?: Record<string, string> }): Promise<SyncAuthOutcome & { provider: ProviderVerifyOutcome }>
  logs(id: string): string[]
  /** The **peer-side** logs (our serve redirect + the instance's own), in one
   *  round trip. `logs` is the control side's tunnel log — different machine,
   *  different story, and a failure is rarely explained by both at once. */
  peerLogs(id: string, opts?: { lines?: number }): Promise<PeerLogs & { ok: boolean; error?: string }>
  /** Control-side OpenChamber extensions + their state on the remote
   *  (read-only; one ssh round trip through the remote guest extension API).
   *  When the record has no UI password or the remote cannot be read every
   *  entry is `unknown` — never disguised as "not installed". */
  extensionsList(id: string): Promise<ExtensionsListOutcome>
  /** Push selected local extensions to `~/.ocrc/extensions/<id>` and install/
   *  update them through the remote OpenChamber's own guest API (grants only
   *  ever grow; an empty `granted` array is never sent). `dryRun` maps the plan
   *  without writing a byte. */
  syncExtensions(id: string, opts?: { ids?: string[]; carryGrants?: boolean; dryRun?: boolean; onLog?: (line: string) => void; onProgress?: (sent: number) => void }): Promise<ExtensionSyncOutcome>
  /** Control-side openchamber preference files vs the remote
   *  `~/.config/openchamber` copies + the carry plan (read-only). */
  prefsInfo(id: string): Promise<PrefsInfoOutcome>
  /** Carry the selected preference files to the remote (backup → atomic
   *  replace → read-back verification). `dryRun` writes nothing. */
  syncPrefs(id: string, opts?: { files?: PrefsCarryFile[]; dryRun?: boolean; onLog?: (line: string) => void; onProgress?: (sent: number) => void }): Promise<PrefsSyncOutcome>
  /** Announce an instance state from outside the manager's own flows (the
   *  service layer's prune / delete+cleanup jobs announce `cleaning` at their
   *  job-start and mid-job boundaries so a remounted panel's re-attach gate can
   *  find the job). The manager owns the state table; this is the one
   *  sanctioned write path for callers that do not run inside the bridge. */
  announceState(id: string, state: InstanceState, detail?: string): void
  /** Boot restore: bring up every enabled record. */
  ensureAll(): void
  /** Cold-state detection: after the service (re)starts, in-memory state is
   *  empty and cards would sit at "not checked" even while the instance stays
   *  online (the tunnel held by the desktop app). For each enabled instance,
   *  fire-and-forget the existing probe() and write the measured verdict back
   *  into state; 5-minute cooldown per instance. */
  probeColdAll(): void
  dispose(): void
}

const LOG_CAP = 200

// ── Credential sync result contract ──────────────────────────────────────────
// The six states describe only the credential surface; `ok` is frozen as
// command-level semantics (staged = the command did statable work, exit 0),
// and **every ready judgment looks only at credentialState**. The persisted
// drift vocabulary remains observed.auth.sync's match|drift|unknown — the two
// are never mixed.

export type CredentialState = 'refused' | 'staged' | 'verified' | 'partial' | 'unknown' | 'failed'

export interface SyncAuthOutcome {
  ok: boolean
  credentialState: CredentialState
  /** Provider ids whose read-back fingerprint matched (the verified evidence). */
  effective: string[]
  /** Entries the engine answered ERR for. */
  failed: Array<{ id: string; reason: string }>
  /** Entries written to file, awaiting start/re-check. */
  pending: string[]
  /** Excluded oauth entries (named; never enters any downstream payload). */
  skippedOauth: string[]
  detail: string
  /** First-connect frozen metadata: per-id key fingerprint (first 12 hex of
   *  sha256) of this push payload. Passed in process memory — never on disk,
   *  in the store, in logs, or as plaintext; bootstrap's verify-auth uses it
   *  as the read-back baseline (metadata == hash of the pushed bytes). */
  pushedFp?: Record<string, string>
}

// ── Provider / default-model definition verification ─────────────────────────
// Independent of the credential six states: verifyAuth's return gains a
// provider surface; syncAuth carries no provider field; the provider outcome
// never lands in the store (observed.auth.sync stays three-valued).

export type ProviderVerifyState = 'verified' | 'partial' | 'unknown' | 'refused' | 'n/a'

export interface ProviderVerifyOutcome {
  state: ProviderVerifyState
  checks: Array<{ id: string; ok: boolean; reason?: string }>
  detail: string
}

/** The control side's expectation (extractProviderExpectation output).
 *  `refused` = the expectation cannot be formalized (unsupported model shape /
 *  config-layer parse failure) — zero side effects, no engine request is made.
 *  Package names key on the v2-native `providers.<id>.package` (packageById);
 *  the legacy `provider.<id>.npm` is only an "unverified source" annotation
 *  (legacyNpmById) and does not participate in exact comparison. */
export interface ProviderExpectation {
  state: 'ok' | 'n/a' | 'refused'
  /** Union of expected provider keys (both control-side shapes: `provider` +
   *  `providers`). */
  providerKeys: string[]
  /** v2-native providers.<id>.package (only when configured). */
  packageById: Record<string, string>
  /** Legacy provider.<id>.npm (only for the "legacy package source
   *  unverified" annotation). */
  legacyNpmById: Record<string, string>
  /** Control-side model: string `p/m[#v]` or object {providerID, model,
   *  variant?}, projected to the canonical (providerID, modelID, variant?). */
  model?: { raw: string; providerID: string; modelID: string; variant?: string }
  refusedReason?: string
}

const PROVIDER_PROBE_ENDPOINTS = ['/api/config', '/api/provider', '/api/model', '/api/model/default'] as const

/** Default-model declaration projection: string `p/m[#v]` (first `/` splits
 *  the provider; remaining `/` stay in the model id; `#` extracts the variant)
 *  or object {providerID, model, variant?}. Wrong shape/empty segment →
 *  undefined (caller refuses). */
export function projectModelDeclaration(raw: unknown): { providerID: string; modelID: string; variant?: string } | undefined {
  if (typeof raw === 'string') {
    let s = raw
    let variant: string | undefined
    const hi = s.indexOf('#')
    if (hi !== -1) { variant = s.slice(hi + 1); s = s.slice(0, hi) }
    const si = s.indexOf('/')
    if (si <= 0 || si === s.length - 1) return undefined
    const providerID = s.slice(0, si)
    const modelID = s.slice(si + 1)
    if (!providerID || !modelID || modelID.includes('#')) return undefined
    return variant ? { providerID, modelID, variant } : { providerID, modelID }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>
    const providerID = typeof o.providerID === 'string' ? o.providerID : ''
    const modelRaw = typeof o.model === 'string' ? o.model : ''
    let variant: string | undefined
    if (typeof o.variant === 'string' && o.variant) variant = o.variant
    if (!providerID || !modelRaw) return undefined
    let modelID = modelRaw
    const hi = modelID.indexOf('#')
    if (hi !== -1) {
      if (!variant) variant = modelID.slice(hi + 1) || undefined
      modelID = modelID.slice(0, hi)
    }
    if (!modelID) return undefined
    return { providerID, modelID, variant }
  }
  return undefined
}

/** Expectation extraction: sourced from the effective values of the control
 *  opencode.json(c) (same source as sync-config). `model` accepts both the
 *  `<p/m>` string and object shapes — both project to the canonical triple. */
export function extractProviderExpectation(local: {
  layers: unknown[]
  layerErrors: string[]
  effective: Record<string, unknown>
}): ProviderExpectation {
  if (local.layerErrors.length > 0) {
    return { state: 'refused', providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `control-side config failed to parse (${local.layerErrors.join('; ')}) — expectation cannot be formalized; definition surface refuses with zero requests` }
  }
  const providerKeys = new Set<string>()
  const packageById: Record<string, string> = {}
  const legacyNpmById: Record<string, string> = {}
  for (const coll of ['provider', 'providers'] as const) {
    const node = local.effective[coll]
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue
    for (const [id, entry] of Object.entries(node as Record<string, unknown>)) {
      providerKeys.add(id)
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const e = entry as Record<string, unknown>
        if (coll === 'providers' && typeof e.package === 'string' && e.package) packageById[id] = e.package
        if (typeof e.npm === 'string' && e.npm) legacyNpmById[id] = e.npm
      }
    }
  }
  const rawModel = local.effective.model
  if (rawModel === undefined || rawModel === null) {
    if (providerKeys.size === 0) return { state: 'n/a', providerKeys: [], packageById: {}, legacyNpmById: {} }
    // providers-only: the definition surface has verification targets, but
    // "the control side specifies no default model" is a definite gap —
    // classifyProviderVerify records partial and names it.
    return { state: 'ok', providerKeys: [...providerKeys], packageById, legacyNpmById }
  }
  const projected = projectModelDeclaration(rawModel)
  if (!projected) {
    return { state: 'refused', providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `control-side model shape unsupported (${Array.isArray(rawModel) ? 'array' : typeof rawModel === 'object' ? 'object with missing fields' : JSON.stringify(rawModel)}: must be <provider>/<model> or {providerID, model}, segments non-empty) — expectation cannot be formalized; definition surface refuses with zero requests` }
  }
  const rawStr = `${projected.providerID}/${projected.modelID}${projected.variant ? `#${projected.variant}` : ''}`
  return { state: 'ok', providerKeys: [...providerKeys], packageById, legacyNpmById, model: { raw: rawStr, ...projected } }
}

/** Six-surface verdict (pure function: the verification checklist and its
 *  merge). `effectiveIds` = the ids of credentials whose read-back is
 *  **effective** this round (unique active-row fingerprint must match).
 *
 *  Verdict ranges: activation accepts only auto/enabled/disabled; the row must
 *  exist in the /api/provider returned list (pinned-engine contract: the
 *  returned list IS the filtered available list — the schema has no `available`
 *  field) ∧ auto/enabled → pass, disabled → partial; unknown values like
 *  'active' and '?' are always unknown; true absence is annotated. Package uses
 *  exact comparison against the v2-native providers.<id>.package (configured
 *  but missing/unusable → unknown; legacy npm key → "legacy package source
 *  unverified" stays unknown instead of mis-reporting partial); `-` is true
 *  absence, `?` is unusable, and `?` never falls back.
 *
 *  Config location: only TARGET_SYNC-classified documents can satisfy
 *  declaration evidence; same-key TARGET documents are adjudicated by the last
 *  (highest-priority seq) document in the response; managed/other loaded layers
 *  participate only in override/conflict checks and cannot substitute; a model
 *  declaration conflict whose priority cannot be established → unknown. */
export function classifyProviderVerify(o: {
  expectation: ProviderExpectation
  probe: ProviderProbeView
  effectiveIds: string[]
  credentialIds: string[]
}): ProviderVerifyOutcome {
  const checks: Array<{ id: string; ok: boolean; reason?: string }> = []
  let state: ProviderVerifyState = 'verified'
  const probe = o.probe
  const exp = o.expectation

  const failPartial = (id: string, reason: string): void => {
    checks.push({ id, ok: false, reason })
    if (state !== 'unknown') state = 'partial'
  }
  const unknownBecause = (id: string, reason: string): void => {
    checks.push({ id, ok: false, reason })
    state = 'unknown'
  }
  const note = (id: string, reason: string): void => {
    checks.push({ id, ok: true, reason })
  }
  const finish = (): ProviderVerifyOutcome => {
    const failures = checks.filter((c) => !c.ok)
    const detail = state === 'verified' ? 'Provider/default-model definitions verified (read back item-by-item from the running engine and matching)'
      : state === 'n/a' ? 'control side configures no Provider/default-model — definition surface is empty, nothing to verify'
        : state === 'refused' ? exp.refusedReason ?? 'definition-surface expectation cannot be formalized'
          : state === 'unknown' ? `definition verification evidence unavailable: ${[...failures, ...checks.filter((c) => c.ok && c.reason)].slice(0, 3).map((c) => c.reason ?? c.id).join('; ') || 'endpoint responses unusable'}`
            : `definition verification did not fully pass: ${failures.map((c) => `${c.id} (${c.reason ?? ''})`).join('; ')}`
    return { state, checks, detail }
  }

  if (exp.state === 'refused') {
    state = 'refused'
    return finish()
  }
  if (exp.state === 'n/a') { state = 'n/a'; return finish() }

  // Evidence availability (endpoint 404/5xx/parse failure / location envelope /
  // budget / protocol integrity)
  if (probe.envFail.length > 0) {
    unknownBecause('location', `location envelope missing or mismatched (${probe.envFail.join(', ')}) — working location cannot be confirmed`)
    return finish()
  }
  if (probe.deadline) {
    unknownBecause('budget', 'remote probe budget expired (DEADLINE) — later requests did not complete')
    return finish()
  }
  const badEndpoint = probe.endpoints.find((e) => (PROVIDER_PROBE_ENDPOINTS as readonly string[]).includes(e.endpoint))
  if (badEndpoint) {
    const wording = badEndpoint.code === '404' ? 'this engine version has no such introspection endpoint'
      : badEndpoint.code === '503' ? 'engine not ready yet (HTTP 503) — rerun verify-auth later'
        : `engine endpoint HTTP ${badEndpoint.code}`
    unknownBecause(`endpoint:${badEndpoint.endpoint}`, `${wording} (${badEndpoint.endpoint})`)
    return finish()
  }
  if (probe.docsBad || probe.docsDone === undefined) { unknownBecause('cfgdoc', '/api/config evidence missing or unparseable (including section-count mismatch)'); return finish() }
  if (probe.provBad || probe.provDone === undefined) { unknownBecause('providers', '/api/provider evidence missing or unparseable (including section-count mismatch / same-id contradiction)'); return finish() }
  if (probe.modelBad) { unknownBecause('model', '/api/model evidence missing, unparseable, or same-model-pair contradiction'); return finish() }
  if (probe.def === undefined) { unknownBecause('model', '/api/model/default read-back missing'); return finish() }

  // ── Config document checks (only TARGET_SYNC can satisfy declaration evidence) ──
  if (probe.truncated !== undefined) {
    unknownBecause('cfgdoc', `${probe.truncated} config documents exceed the 16-document cap; evidence truncated (CFGDOC_TRUNC) — cannot judge`)
  } else {
    const targetDocs = probe.docs.filter((d) => d.cls === 'TARGET_SYNC')
    // TARGET-declared model: same key adjudicated by the last (highest-priority
    // seq) document in the response.
    const modelDecls = targetDocs.filter((d) => d.hasModel)
    const adjudicated = modelDecls.length > 0 ? [...modelDecls].sort((a, b) => a.seq - b.seq).at(-1) : undefined
    if (exp.model) {
      if (!targetDocs.length) {
        failPartial('cfgdoc', 'config documents have no TARGET_SYNC (opencode.json/jsonc) classified line — declaration evidence missing, not used as evidence')
      } else if (!adjudicated) {
        failPartial('cfgdoc', `TARGET document declares no model — expectation ${exp.model.raw} has no declaration evidence`)
      } else {
        // Protocol surface: the mv column is already the projected
        // `providerID/modelID` (variant in its own var column) — compare directly.
        const adjudicatedPair = adjudicated.model
        if (adjudicated.modelUnusable || !adjudicatedPair) {
          unknownBecause('cfgdoc', `model declaration in TARGET document ${adjudicated.sha8} is unparseable — response unparseable → unknown`)
        } else if (adjudicatedPair !== `${exp.model.providerID}/${exp.model.modelID}`) {
          // Mismatch: name both documents (last adjudication + expectation);
          // override conflicts are named the same way.
          const others = modelDecls.filter((d) => d !== adjudicated).map((d) => `doc ${d.sha8} declares ${d.model ?? '?'}`)
          failPartial('cfgdoc', `TARGET declaration adjudicated by the last document to ${adjudicatedPair} (doc ${adjudicated.sha8}) ≠ expected ${exp.model.raw}${others.length ? `; other declarations: ${others.join(', ')}` : ''}`)
        } else {
          const variantNote = adjudicated.variant !== undefined && adjudicated.variant !== exp.model.variant
            ? `; declared variant #${adjudicated.variant} ≠ expected${exp.model.variant ? ` #${exp.model.variant}` : ' (none)'}`
            : ''
          if (variantNote) failPartial('cfgdoc', `TARGET declaration ${adjudicatedPair} matches, but the variant differs${variantNote}`)
          else note('cfgdoc', `TARGET declaration adjudicated by the last document (highest priority) to ${adjudicatedPair} (doc ${adjudicated.sha8}), matching the expectation (${targetDocs.length} TARGET documents)`)
        }
        // Override/conflict check: same-key declarations from managed/other
        // loaded/origin-unknown layers only participate in conflict checks —
        // differing from the adjudicated value with unestablishable priority →
        // unknown.
        const adjPair = adjudicated ? adjudicated.model : undefined
        for (const d of probe.docs) {
          if (d.cls === 'TARGET_SYNC' || d.cls === 'DIR' || !d.hasModel || d.modelUnusable || !d.model) continue
          if (d.model !== adjPair) {
            unknownBecause('cfgdoc', `${d.cls === 'MANAGED_LAYER' ? 'managed layer' : d.cls === 'ORIGIN_UNKNOWN' ? 'document of unknown origin' : 'other loaded document'} ${d.sha8} declares ${d.model}, conflicting with the TARGET adjudication ${adjPair ?? '?'} with unestablishable priority — cannot judge`)
          }
        }
      }
    } else {
      // No default model specified on the control side: a TARGET declaring a
      // model is not a conflict (fallback-chain defaults are not one), but it
      // is named; providers-only is itself a definite gap.
      if (adjudicated) note('cfgdoc', `control side specifies no default model; TARGET document ${adjudicated.sha8} declares ${adjudicated.model ?? '?'} (not a conflict)`)
    }
    // provider keys: the union of TARGET document keys must cover the expected
    // keys (Config merge semantics: cross-layer union).
    const union = new Set(targetDocs.flatMap((d) => d.providerKeys))
    if (targetDocs.some((d) => d.providerKeysUnusable)) {
      unknownBecause('cfgdoc', 'TARGET document provider key projection exceeds 4096 bytes (?) — key list unusable')
    }
    for (const key of exp.providerKeys) {
      if (!union.has(key)) failPartial('cfgdoc', `config document providers union is missing expected key ${key}`)
    }
    if (!checks.some((c) => c.id === 'cfgdoc')) note('cfgdoc', `config document providers union matches the expectation (${targetDocs.length} TARGET documents)`)
  }

  // ── Provider definition checks (activation / package) ──
  for (const key of exp.providerKeys) {
    const row = probe.providers.find((p) => p.id === key)
    if (!row) {
      // Delayed-reread seam: still missing after the delayed re-read → name the
      // provider context (matching the model snapshot wording); without the
      // reread marker, keep the established wording.
      const warmup = probe.provDelayedReread ? ' (still missing after delayed re-read — engine provider snapshot may not have settled)' : ''
      failPartial(`provider:${key}`, `provider ${key} not in the engine's /api/provider${warmup}`)
      continue
    }
    // activation range: auto/enabled/disabled; unknown values like 'active' and
    // '?' → unknown; true absence (undefined) → annotated, non-blocking.
    const act = row.activation
    if (act === undefined) {
      note(`provider:${key}`, `provider ${key} lacks activation (annotated, non-blocking)`)
    } else if (act === '?') {
      unknownBecause(`provider:${key}`, `provider ${key} activation unreadable (?) — cannot judge`)
    } else if (act === 'disabled') {
      failPartial(`provider:${key}`, `provider ${key} activation=disabled — explicit fail`)
    } else if (act === 'auto' || act === 'enabled') {
      // Upstream contract (pinned engine's packages/core/src/provider.ts: the
      // returned list IS the filtered available list — disabled entries are
      // removed and auto availability is the engine's own judgment; the later
      // handler returns providers.available() directly and the schema has no
      // available field; measured row keys: id/integrationID/name/activation/
      // package/settings): "row exists in the returned list" is proof of
      // availability. `available` is no longer a verdict input — the pinned
      // engine always omits it, and the old gate would crush an enabled
      // provider down to unknown and mask accumulated partials.
      note(`provider:${key}`, `provider ${key} activation=${act}, in the available list (the returned list is the available list)`)
    } else {
      unknownBecause(`provider:${key}`, `provider ${key} activation=${act} is not auto/enabled/disabled — out of range, cannot judge`)
    }
    // package: exact comparison against the v2-native providers.<id>.package.
    const wantPkg = exp.packageById[key]
    const legacyNpm = exp.legacyNpmById[key]
    if (wantPkg !== undefined) {
      if (row.package === '?') unknownBecause(`provider:${key}`, `provider ${key} package unreadable (?) — cannot judge`)
      else if (row.package === undefined) unknownBecause(`provider:${key}`, `provider ${key} configured package=${wantPkg} but the engine's package is missing`)
      else if (row.package !== wantPkg) failPartial(`provider:${key}`, `provider ${key} package=${row.package} ≠ configured ${wantPkg}`)
      else note(`provider:${key}`, `provider ${key} package matches the configuration`)
    } else if (legacyNpm !== undefined) {
      unknownBecause(`provider:${key}`, `provider ${key} configured with legacy npm=${legacyNpm} — legacy package source unverified, stays unknown`)
    } else {
      note(`provider:${key}`, `provider ${key} has no package source configured — package=${row.package ?? '-'} (annotated, not a failure)`)
    }
  }

  // ── Credential hook checks (scope = expected providers ∩ control-side api
  // credential ids) ──
  for (const key of exp.providerKeys) {
    if (!o.credentialIds.includes(key)) {
      note(`hook:${key}`, `provider ${key} has no corresponding control-side api credential — hook not applicable (annotated)`)
      continue
    }
    const row = probe.providers.find((p) => p.id === key)
    if (row?.integrationID === '?') {
      unknownBecause(`hook:${key}`, `provider ${key} integrationID unusable (?) — no fallback to entry.id`)
      continue
    }
    const hookKey = row?.integrationID ?? key
    if (o.effectiveIds.includes(hookKey)) {
      note(`hook:${key}`, `provider ${key} hook credential ${hookKey} is in this round's effective list`)
    } else {
      failPartial(`hook:${key}`, `provider ${key} hook credential ${hookKey} not in this round's effective list — rerun sync-auth/verify-auth`)
    }
  }

  // ── Default model check ──
  if (!exp.model) {
    // providers-only: neither the model list nor DEF constitutes proof — a
    // definite gap; partial names it.
    failPartial('default-model', 'default model not compared — the control side specifies no default model')
  } else {
    const pair = exp.model
    const row = probe.models.find((mo) => mo.providerID === pair.providerID && mo.modelID === pair.modelID)
    const defPairOk = probe.def !== undefined && !('missing' in probe.def) && !('unusable' in probe.def)
      && probe.def.providerID === pair.providerID && probe.def.modelID === pair.modelID
    if (!row) {
      // Model list lacks the row: when both the TARGET declaration and DEF
      // match, the far side already did one delayed read-only re-read
      // (DELAYRE); if still missing, keep partial and name the snapshot race.
      if (defPairOk && !checks.some((c) => c.id === 'cfgdoc' && !c.ok)) {
        failPartial('default-model', `the engine's model snapshot may not have settled — rerun verify-auth later (expected pair ${pair.raw} still has no row in /api/model${probe.delayedReread ? ', still missing after the delayed re-read' : ''}; both the TARGET declaration and DEF agree)`)
      } else {
        failPartial('default-model', `expected pair ${pair.raw} has no row in the /api/model 200 response`)
      }
    } else if (row.enabled === false) {
      failPartial('default-model', `expected pair ${pair.raw} enabled=false (explicitly disabled)`)
    } else if (row.enabled === '?') {
      unknownBecause('default-model', `enabled of expected pair ${pair.raw} unreadable (?) — cannot judge`)
    } else if (row.enabled === undefined) {
      // Missing enabled is always unknown (a coincidental DEF hit is not proof).
      unknownBecause('default-model', `expected pair ${pair.raw} lacks the enabled field in the model list — cannot judge (a DEF hit is not proof)`)
    }
    if (probe.def === undefined) {
      unknownBecause('default-model', '/api/model/default read-back missing')
    } else if ('missing' in probe.def) {
      failPartial('default-model', `the engine has no default model (DEF -) — inconsistent with expectation ${pair.raw}`)
    } else if ('unusable' in probe.def) {
      unknownBecause('default-model', 'DEF field missing; the actual default model cannot be confirmed')
    } else if (probe.def.providerID !== pair.providerID || probe.def.modelID !== pair.modelID) {
      failPartial('default-model', `actual default model DEF ${probe.def.providerID}/${probe.def.modelID} ≠ expected ${pair.raw}`)
    }
    // Wording boundary: DEF compares only the model pair; variants are compared
    // only on the document-declaration surface — runtime variants are unverified.
  }

  return finish()
}

/** Fingerprinting: same shape as the peer-side fingerprinter — first 12 hex of sha256. */
const fp12 = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 12)

/** Group read-back rows by id — counting **active rows only** (active='1'):
 *  uniqueness holds only on active rows; benign inactive history does not
 *  count. Unreadable active flag ('?') and unusable integrationID ('?') are
 *  the caller's unknown judgments. */
function indexActiveReadback(creds: EngineCredView[]): { byId: Map<string, string[]>; unusable: boolean } {
  const m = new Map<string, string[]>()
  let unusable = false
  for (const c of creds) {
    if (c.id === '?') { unusable = true; continue }
    if (c.active === '?') { unusable = true; continue }
    if (c.active !== '1') continue
    if (!c.fp) continue
    const list = m.get(c.id) ?? []
    list.push(c.fp)
    m.set(c.id, list)
  }
  return { byId: m, unusable }
}

/** Binding-evidence cross-check: the BIND line from the remote embedded judge
 *  (same TS source) must agree with the control side's verdict from running
 *  the same judge over the transcript; disagreement = the evidence chain is
 *  tainted → unknown. */
function judgeBindConsistent(view: AuthSyncRunView, instance: RemoteInstance): { ok: boolean; reason?: string } {
  if (!view.bind) return { ok: false, reason: 'no BIND verdict line from the remote (program did not finish)' }
  if (!view.bind.ok) return { ok: false, reason: BINDING_REASON_TEXT[view.bind.reason ?? ''] ?? `binding failed (${view.bind.reason ?? 'unknown reason'})` }
  if (view.locBad || !view.transcript) return { ok: false, reason: 'process transcript missing or out of bounds — evidence chain unusable' }
  const managed = resolveManagedPaths({ appVersion: instance.appVersion, home: view.transcript.home, enginePath: instance.enginePath })
  if (!managed) return { ok: false, reason: BINDING_REASON_TEXT['no-managed-paths']! }
  const local = judgeInstanceBinding(view.transcript, managed)
  if (!local.ok) return { ok: false, reason: BINDING_REASON_TEXT[local.reason] ?? `binding judgment did not pass (${local.reason})` }
  return { ok: true }
}

/** Six-state verdict (pure function): accepts only **post-write evidence** —
 *  the engine submit reply + post-write generation re-check + post-write
 *  read-back (unique active row). A binding failure is rejected before any
 *  change (never reaches this function). Lost receipt / generation change is
 *  "result cannot be confirmed" (unknown) — never claim zero writes or a
 *  completed rollback. */
export function classifyAuthSync(o: {
  replies: Array<{ id: string; ok: boolean; reason?: string }>
  post: AuthSyncRunView
  pushedFp: Record<string, string>
  controlFp: Record<string, string>
}): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } {
  const ids = Object.keys(o.pushedFp)
  const { byId, unusable } = indexActiveReadback(o.post.credsPost.length > 0 ? o.post.credsPost : o.post.creds)
  const failedById = new Map(o.replies.filter((r) => !r.ok).map((r) => [r.id, r.reason ?? 'engine reply error']))
  const effective: string[] = []
  const failed: Array<{ id: string; reason: string }> = []
  const pending: string[] = []
  const notes: string[] = []
  let ambiguous = false

  const finishUnknown = (): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } =>
    ({ credentialState: 'unknown', effective, failed, pending, notes })

  // Post-submit generation re-check missing/failed → result cannot be
  // confirmed (no claim of zero writes or a completed rollback).
  if (o.post.gen?.post !== true) {
    notes.push('post-submit generation re-check missing or failed — the result cannot be confirmed')
    return finishUnknown()
  }
  // Pre-submit generation re-check missing/failed → the submit did not happen
  // (the program refused); the result equally cannot be confirmed.
  if (o.post.gen?.pre !== true) {
    notes.push('pre-submit generation re-check missing or failed — the result cannot be confirmed')
    return finishUnknown()
  }
  if (o.post.engine !== 'running') {
    notes.push('engine state unavailable after the submit — cannot confirm')
    return finishUnknown()
  }
  if (o.post.credsParseFail) {
    notes.push('failed to parse the engine /api/credential read-back after the write')
    return finishUnknown()
  }
  if (unusable) {
    notes.push('a read-back row has an unusable integrationID or active flag (?) — the effective value cannot be confirmed, no fallback')
    return finishUnknown()
  }

  // Post-write read-back unusable as a whole (OK reply but not a single active
  // row) → result cannot be confirmed.
  const anyRows = ids.some((id) => (byId.get(id)?.length ?? 0) > 0)
  if (!anyRows && ids.length > 0 && o.replies.some((r) => r.ok)) {
    notes.push('post-write read-back unusable (no active rows) — the result cannot be confirmed')
    return finishUnknown()
  }

  for (const id of ids) {
    const reason = failedById.get(id)
    if (reason !== undefined) { failed.push({ id, reason }); continue }
    if (!o.replies.some((r) => r.ok && r.id === id)) { failed.push({ id, reason: 'not in the engine reply\'s successful-submit list' }); continue }
    const fps = byId.get(id)
    if (!fps || fps.length === 0) {
      pending.push(id)
      notes.push(`${id}: submit reply OK but no active row in the post-write read-back — engine-side state pending confirmation`)
      continue
    }
    if (fps.length > 1) {
      ambiguous = true
      notes.push(`${id}: the engine holds ${fps.length} active credential rows — the effective value cannot be confirmed`)
      continue
    }
    const a = fps[0] === o.pushedFp[id]
    const b = fps[0] === o.controlFp[id]
    if (a && b) effective.push(id)
    else if (!a && b) {
      // (a) fail, (b) pass: the peer already has the current key (another
      // writer took effect) — the per-item (b) gate counts it as effective
      // (verdict verified, not partial; the message names "no rerun needed").
      effective.push(id)
      notes.push(`${id}: the peer already has the current key (another writer took effect); this push was not verified — no rerun needed`)
    } else if (a && !b) {
      // (a) only: the peer's effective key is the first-connect key; the
      // control side has rotated since.
      pending.push(id)
      notes.push(`${id}: the peer is still on the first-connect key while the control side has rotated since (${id}) — rerun sync-auth`)
    } else {
      ambiguous = true
      notes.push(`${id}: the read-back fingerprint matches neither the submitted payload nor the control side`)
    }
  }
  if (ambiguous) return finishUnknown()
  if (failed.length > 0 || pending.length > 0) {
    return { credentialState: 'partial', effective, failed, pending, notes }
  }
  return { credentialState: 'verified', effective, failed, pending, notes }
}

/** Read-only read-back verdict (verifyAuth only — zero writes): compares the
 *  active read-back against the frozen/control baselines and checks generation
 *  stability (binding phase vs post-read phase). Missing items = partial
 *  (naming the sync-auth rerun); ambiguity/unreadable/process change = unknown;
 *  never auto-repushes. */
export function classifyAuthReadback(o: {
  view: AuthSyncRunView
  bindOk: boolean
  bindReason?: string
  baselineFp: Record<string, string>
  controlFp: Record<string, string>
}): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } {
  const ids = Object.keys(o.baselineFp)
  const notes: string[] = []
  const failed: Array<{ id: string; reason: string }> = []
  const pending: string[] = []
  const effective: string[] = []
  const unknown = (): { credentialState: CredentialState; effective: string[]; failed: Array<{ id: string; reason: string }>; pending: string[]; notes: string[] } =>
    ({ credentialState: 'unknown', effective, failed, pending, notes })
  if (!o.bindOk) {
    return { credentialState: 'unknown', effective: [], failed, pending, notes: [o.bindReason ?? 'target binding failed — cannot confirm'] }
  }
  if (o.view.gen?.bind !== true) {
    notes.push('the generation re-check at bind time is missing — the evidence chain is incomplete')
    return unknown()
  }
  if (o.view.gen?.post !== true) {
    notes.push('the post-evidence generation re-check is missing or failed — a process swap cannot be ruled out')
    return unknown()
  }
  if (o.view.engine !== 'running') {
    notes.push(o.view.engine === 'not-running' ? 'the engine is not running — read-back unusable' : o.view.engine === 'no-password' ? 'the engine is running but its API password cannot be obtained (externally managed instance)' : 'engine state unusable — the read-back cannot be confirmed')
    return unknown()
  }
  if (o.view.credsParseFail) {
    notes.push('failed to parse the engine /api/credential read-back')
    return unknown()
  }
  const { byId, unusable } = indexActiveReadback(o.view.creds)
  if (unusable) {
    notes.push('a read-back row has an unusable integrationID or active flag (?) — no fallback, cannot confirm')
    return unknown()
  }
  let ambiguous = false
  for (const id of ids) {
    const fps = byId.get(id)
    if (!fps || fps.length === 0) {
      pending.push(id)
      notes.push(`${id}: no active credential row in the engine — rerun sync-auth to fill it in`)
      continue
    }
    if (fps.length > 1) {
      ambiguous = true
      notes.push(`${id}: the engine holds ${fps.length} active credential rows — the effective value cannot be confirmed`)
      continue
    }
    if (fps[0] === o.baselineFp[id]) effective.push(id)
    else {
      pending.push(id)
      notes.push(`${id}: the read-back fingerprint differs from the baseline — rerun sync-auth to align`)
    }
  }
  if (ambiguous) return unknown()
  if (pending.length > 0 || failed.length > 0) {
    return { credentialState: 'partial', effective, failed, pending, notes }
  }
  return { credentialState: 'verified', effective, failed, pending, notes }
}
/** How long a probe result is trusted before asking the peer again. */
const EGRESS_TTL_MS = 5 * 60_000
/** Cold-probe cooldown: no re-probe of the same instance within 5 minutes
 *  (startup storms and manual refreshes do not hammer the peer). */
export const COLD_PROBE_COOLDOWN_MS = 5 * 60_000
const coldProbeAt = new Map<string, number>()

/** Cold-probe due check (pure function, pinned by unit tests): never-probed
 *  (undefined) is due immediately. */
export function coldProbeDue(lastAt: number | undefined, now: number): boolean {
  return now - (lastAt ?? 0) >= COLD_PROBE_COOLDOWN_MS
}

/** Effective egress-proxy config for one instance (defaults filled in). */
export function proxyConfig(instance: RemoteInstance): InstanceProxyConfig {
  return {
    enabled: instance.proxy?.enabled ?? PROXY_DEFAULTS.enabled,
    localPort: instance.proxy?.localPort && instance.proxy.localPort > 0 ? instance.proxy.localPort : PROXY_DEFAULTS.localPort,
    remotePort: instance.proxy?.remotePort && instance.proxy.remotePort > 0 ? instance.proxy.remotePort : PROXY_DEFAULTS.remotePort,
    allow: instance.proxy?.allow ?? [],
  }
}

/** Is something already listening on the control-side relay port? (A detached
 *  `ocrc remote proxy-serve` from an earlier `up`, or an unrelated service —
 *  both mean "do not bind here".) */
function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.connect(port, '127.0.0.1')
    const done = (v: boolean) => {
      srv.destroy()
      resolve(v)
    }
    srv.once('connect', () => done(true))
    srv.once('error', () => done(false))
    srv.setTimeout(1_000, () => done(false))
  })
}

/** ssh prints advisory lines that are not our story (post-quantum warning, host
 *  key notices). Kept out of log tails so a real error is readable. */
export function cleanSshNoise(text: string): string {
  return (text ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => !/^\*\* WARNING: connection is not using/.test(l))
    .filter((l) => !/^\*\* This session may be vulnerable/.test(l))
    .filter((l) => !/^\*\* The server may need to be upgraded/.test(l))
    .filter((l) => !/^Warning: Permanently added /.test(l))
    .join('\n')
}

/** Remote: one round of environment facts (uname / glibc / HOME / all addresses). */
export function buildInstanceEnvProbeCommand(): string {
  return [
    'echo "UNAME=$(uname -s -m 2>/dev/null)"',
    'echo "LDD=$(ldd --version 2>/dev/null | head -1)"',
    'echo "HOME=$HOME"',
    // Feeds the bind=lan address menu: all peer addresses (display only, never
    // auto-selected for the user).
    'echo "IPS=$(hostname -I 2>/dev/null)"',
  ].join('; ')
}

/** Remote: HTTP health of the instance **on the controlled host** — answered
 *  before any tunnel exists, so `up` can tell "start it" from "just forward it".
 *  Uses the runtime we pushed (a host may have no curl), and always prints one
 *  line: the status code, or `000`. */
export function buildRemoteHealthCommand(appVersion: string, port: number): string {
  const node = instancePaths(appVersion).node
  const js = `const h=require('http');const r=h.get({host:'127.0.0.1',port:${port},path:'/health',timeout:3000},s=>{console.log(s.statusCode);process.exit(0)});r.on('error',()=>{console.log('000');process.exit(0)});r.on('timeout',()=>{console.log('000');r.destroy();process.exit(0)})`
  return `if [ -x ${node} ]; then ${node} -e "${js}"; else echo 000; fi`
}

export function parseEnvProbe(out: string): InstanceInspection {
  const kv = new Map<string, string>()
  for (const line of (out ?? '').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim())
  }
  return {
    uname: kv.get('UNAME') || undefined,
    glibc: parseGlibcVersion(kv.get('LDD')),
    home: kv.get('HOME') || undefined,
    ips: (kv.get('IPS') ?? '').split(/\s+/).map((s) => s.trim()).filter(Boolean),
  }
}

interface InstanceRuntime {
  state: InstanceState
  detail?: string
  since?: number
  logs: string[]
  inspected?: InstanceInspection
  terminal?: { ok: boolean; reason?: string }
  runtimeVersion?: string
  /** Measured version of the tree we pinned (written by plan/apply probes). */
  appVersion?: string
  /** Version the **running instance** itself reports (GET /api/version). When
   *  it disagrees with the pin the panel must state both — the pin must never
   *  impersonate the live reading. */
  liveApp?: string
  engine?: { path: string; version: string }
  forward?: ChildProcess
  forwardPid?: number
  /** The `-L` we hold for the pairing URL, when the desktop shell is not the one
   *  forwarding. Kept apart from `forward` so the relay bookkeeping is untouched. */
  pairForward?: ChildProcess
  /** Cached egress decision for this peer (see egressFor). */
  egress?: { relay: boolean; reason: string; probe?: EgressProbe; at: number }
  /** Cached auth-drift verdict (see authSyncFor): hashes only; credential
   *  content never lands in any cache. */
  authSync?: { sync: AuthSyncState; reason?: string; at: number }
  /** Six-state verdict of the latest credential sync/re-check (in-memory;
   *  source of status's cred field). */
  lastCred?: { state: CredentialState; providerState?: ProviderVerifyState; at: number }
  /** An `-R` relay adoption check is in flight (see ensureExternalRelayAsync). */
  relayPending?: boolean
  /** External-mode re-check timer (no child process to watch in that mode). */
  monitorTimer?: ReturnType<typeof setInterval>
  forwardAttempts: number
  forwardTimer?: ReturnType<typeof setTimeout>
  stopping: boolean
}

/** Which role is spawning a forward — the marker records it, because the two
 *  owners behave differently when they exit (a CLI tunnel is detached and
 *  outlives the command; a service tunnel dies with the service). */
function ownerRoleFor(detachedForwards: boolean): 'service' | 'cli' {
  return detachedForwards ? 'cli' : 'service'
}

/** Local port of the tunnel URL. */
export function instanceUrl(localPort: number): string {
  return `http://127.0.0.1:${localPort}`
}

/** The ssh fields every forward spec needs, taken from one place so no site can
 *  forget the auth mode — a tunnel that authenticates differently from the probe
 *  that just succeeded shows up as "dry-run passed, start failed" and nothing else. */
function sshFields(instance: RemoteInstance): Pick<ForwardSpec, 'host' | 'port' | 'user' | 'sshAuth' | 'sshPassword' | 'sshKeyPath' | 'sshAlias' | 'sshKnownHosts'> {
  return {
    host: instance.host,
    port: instance.port,
    user: instance.user,
    sshAuth: instance.sshAuth,
    sshPassword: instance.sshPassword,
    sshKeyPath: instance.sshKeyPath,
    sshAlias: instance.sshAlias,
    sshKnownHosts: instance.sshKnownHosts,
  }
}

export function createRemoteInstanceManager(opts: {
  store: RemoteInstancesStore
  /** Extra env prefix for the instance's own serve line (the plugin injects the
   *  egress proxy). */
  serveEnvPrefix?: (instance: RemoteInstance) => string
  /**
   * Control-side env var names to forward into the instance's serve line.
   * Defaults to `OCRC_INSTANCE_ENV` (comma-separated). This is a **generic**
   * passthrough: ocrc does not know which var is a credential or what it is
   * for — it only makes `{env:VAR}` in the peer's config resolvable.
   */
  envPassthrough?: readonly string[]
  /**
   * How the tunnel process is owned:
   *   · `supervised` (default; the panel host) — piped stdio so the log tail is
   *     live, and `dispose()` tears it down;
   *   · `detached` (the CLI) — the tunnel must **outlive the command** that
   *     created it: spawned detached with stderr appended to
   *     `<ocrcHome>/remote-forward.log`, `unref()`ed so the CLI can exit, and
   *     `dispose()` leaves it alone. Without this split one of the two is wrong:
   *     a piped child keeps the CLI's event loop alive (so `up` hangs), and
   *     killing it on dispose makes `up` pointless.
   */
  forwards?: 'supervised' | 'detached'
  /**
   * Who owns the UI tunnel:
   *   · `self` (default) — this manager spawns `-L`/`-R` and reconnects;
   *   · `external` — the openchamber desktop shell owns the UI's `-L`. This
   *     manager still runs the local relay listener and owns the reverse `-R`
   *     leg, uses a short-lived verification forward for probes, and never
   *     spawns or kills the user's UI tunnel.
   */
  tunnelOwner?: 'self' | 'external'
  /** Override the control-side home used for the forward log. */
  home?: string
  forwardLogPath?: string
  /** Where the control side's opencode config lives (defaults to
   *  `~/.config/opencode`; the CLI/panel pass nothing). Injectable so the config
   *  sync can be exercised without touching the developer's own config. */
  localConfigDir?: string
  /** The control side's `auth.json` (defaults to
   *  `~/.local/share/opencode/auth.json`). */
  localAuthPath?: string
  /** Where the control side's openchamber files live (defaults to
   *  `~/.config/openchamber`). Injectable so tests never touch a developer's
   *  own openchamber directory. */
  localOpenchamberDir?: string
}): RemoteInstanceManager {
  const openchamberDir = opts.localOpenchamberDir ?? openchamberConfigDir()
  const runtimes = new Map<string, InstanceRuntime>()
  const detachedForwards = opts.forwards === 'detached'
  const externalTunnel = opts.tunnelOwner === 'external'
  const forwardLogPath = opts.forwardLogPath ?? join(opts.home ?? ocrcHome(), 'remote-forward.log')
  const passthroughNames = opts.envPassthrough
    ?? (process.env.OCRC_INSTANCE_ENV ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  /** Values for the names the *control side* chose; absent vars are dropped. */
  const passthroughEnv = (): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const name of passthroughNames) {
      const value = process.env[name]
      if (value !== undefined && value !== '') out[name] = value
    }
    return out
  }

  const rt = (id: string): InstanceRuntime => {
    let r = runtimes.get(id)
    if (!r) {
      r = { state: 'unknown', logs: [], forwardAttempts: 0, stopping: false }
      runtimes.set(id, r)
    }
    return r
  }

  const pushLog = (id: string, line: string) => {
    const clean = cleanSshNoise(line).trim()
    if (!clean) return
    const r = rt(id)
    for (const one of clean.split('\n')) if (one.trim()) r.logs.push(one.trim())
    if (r.logs.length > LOG_CAP) r.logs.splice(0, r.logs.length - LOG_CAP)
  }

  const setState = (id: string, state: InstanceState, detail?: string) => {
    const r = rt(id)
    r.state = state
    r.detail = detail
    r.since = Date.now()
    log.info(`instance ${id}: ${state}${detail ? ` — ${detail}` : ''}`)
  }

  /** The measured live version is written to two places: the in-memory table
   *  (visible to status immediately) and store.observed (survives service
   *  restarts). Without a measurement nothing is written — "unknown" is honest;
   *  guessing is not. */
  const noteLiveApp = (id: string, app?: string) => {
    if (!app) return
    rt(id).liveApp = app
    const prev = opts.store.get(id)
    // Merge into the existing observed record (auth especially): a wholesale
    // overwrite would silently drop the credential verdict that plan wrote when
    // a later probe/up or service restart happens (false-negative drift badge).
    if (prev) opts.store.update(id, { observed: { ...prev.observed, app, at: Date.now() } })
  }

  const need = (id: string): RemoteInstance => {
    const instance = opts.store.get(id)
    if (!instance) throw new Error(`unknown remote instance ${id}`)
    return instance
  }

  /** One caliber for diff/push/pull: the ignore table filters the two file
   *  inventories BEFORE any comparison, so no ignored path can re-enter via a
   *  directory push or a pull. Mutates the fresh state objects in place. */
  function instanceIgnore(instance: RemoteInstance): { patterns: string[]; matcher: (rel: string) => boolean } {
    const patterns = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS]
    return { patterns, matcher: compileIgnoreMatcher(patterns) }
  }

  function applyInstanceIgnore(instance: RemoteInstance, local: LocalConfigState, peer: PeerConfigState): { patterns: string[]; filtered: number } {
    const { patterns, matcher } = instanceIgnore(instance)
    if (patterns.length === 0) return { patterns, filtered: 0 }
    const before = local.files.length + peer.files.length
    local.files = local.files.filter((f) => !matcher(f.rel))
    peer.files = peer.files.filter((f) => !matcher(f.rel))
    return { patterns, filtered: before - local.files.length - peer.files.length }
  }

  const ssh = (instance: SshTargetRef, command: string, timeoutMs = 60_000) => sshRun(instance, command, { timeoutMs })

  // ── Forward ownership ──────────────────────────────────────────────────────
  // A leg with no owner is what made the egress incident possible: nobody could
  // tell "nobody holds it" from "someone else holds it". Every spawn now writes a
  // marker, and every spawn looks first.

  const ownerRole = ownerRoleFor(detachedForwards)

  /** Look before spawning. A live holder means reuse (a second `-L` on the same
   *  port is a reconnect loop under `ExitOnForwardFailure`; a second `-R` on the
   *  same peer port just fails). A stale marker is cleaned up and ignored. */
  function holderOf(instance: RemoteInstance, kind: ForwardKind) {
    const lookup = findHolder(instance.id, kind, opts.home)
    if (lookup.staleCleared) pushLog(instance.id, `${kind} holder marker was stale (process gone); cleared`)
    return lookup.holder
  }

  function markForward(instance: RemoteInstance, kind: ForwardKind, child: ChildProcess, ports: { localPort?: number; remotePort?: number }): void {
    if (!child.pid) return
    writeForwardMarker({
      instanceId: instance.id, kind, pid: child.pid, owner: ownerRole,
      localPort: ports.localPort, remotePort: ports.remotePort, startedAt: Date.now(), host: instance.host,
    }, opts.home)
  }

  /**
   * Pipe a staged directory into one remote script on stdin (`tar -xzf -`).
   *
   * System `tar` on purpose, same posture as system `ssh`: the payload is our
   * own staged tree, the far side is POSIX sh + coreutils, and a hand-rolled
   * archive writer would be a second thing to get wrong. The tar process's
   * failure has to reach the caller too — an empty archive still extracts
   * "successfully", so a tar error would otherwise look like a clean sync.
   */
  /** Transport layer for config-sync apply (implementation lives in
   *  remote-instance-push alongside sshRun so tests can intercept on the same
   *  ssh seam): staged directory → gzip tar → peer script stdin. */
  function pipeTarToSsh(instance: SshTargetRef, dir: string, script: string, timeoutMs = 120_000): Promise<SshResult> {
    return pipeTarOverSsh(instance, dir, script, timeoutMs)
  }

  /** ssh with **binary** stdout — a pull streams a gzipped tar there, so the
   *  bytes must never round-trip through a string decode.
   *  Same transport posture as the F-series pushes: the pull script's path
   *  list is variable length (isSafeConfigRel bounds a single path at 512
   *  chars; the count is unbounded), so under wide selections a single argv can
   *  approach the win32 CreateProcess 32,767-char limit — the script travels
   *  whole on stdin (base64 payload), leaving argv a ≤2KB launcher. */
  function sshCaptureBinary(instance: SshTargetRef, script: string, timeoutMs = 120_000): Promise<{ code: number | null; stdoutBuf: Buffer; stderr: string }> {
    return new Promise((resolve) => {
      const run = stdinRunTransport(script, { marker: 'OCRC-STDIN-RUN' })
      const child = spawn('ssh', buildSshExecArgs(instance, run.command), { stdio: ['pipe', 'pipe', 'pipe'], env: askpassEnv(instance) })
      const chunks: Buffer[] = []
      let stderr = ''
      let settled = false
      const stdoutBuf = () => Buffer.concat(chunks)
      const done = (r: { code: number | null; stdoutBuf: Buffer; stderr: string }) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(r)
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* gone */ }
        done({ code: null, stdoutBuf: stdoutBuf(), stderr: `${stderr}\ntimeout after ${timeoutMs}ms` })
      }, timeoutMs)
      child.stdout?.on('data', (d: Buffer) => chunks.push(d))
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      child.on('error', (err) => done({ code: null, stdoutBuf: stdoutBuf(), stderr: `${stderr}\n${err.message}` }))
      child.on('close', (code) => done({ code, stdoutBuf: stdoutBuf(), stderr }))
      // EPIPE = the remote side exited early (it consumed the script or the
      // connection dropped); the exit code/stderr are the truth.
      child.stdin?.on('error', () => { /* reported through stderr/exit code */ })
      child.stdin?.end(run.payload)
    })
  }

  // ── OpenChamber extension sync + preference carry helpers ─────────────────

  const lastOutputLine = (text: string): string | undefined => {
    const lines = cleanSshNoise(text).trim().split('\n').map((line) => line.trim()).filter(Boolean)
    return lines.length > 0 ? lines[lines.length - 1] : undefined
  }

  /** Run a shell program on the peer through the small stdin launcher (the
   *  program body — which carries the base64 login body — never lands in ssh
   *  argv). */
  async function runStdinScript(instance: SshTargetRef, script: string, timeoutMs: number): Promise<SshResult> {
    const run = stdinRunTransport(script)
    return sshRunWithStdin(instance, run.command, run.payload, { timeoutMs })
  }

  function loginBodyB64(password: string): string {
    return Buffer.from(JSON.stringify({ password }), 'utf8').toString('base64')
  }

  function guestTransportFailure(instance: RemoteInstance, res: SshResult, curlCode?: number): string | undefined {
    const stderrLine = lastOutputLine(res.stderr)
    const suffix = stderrLine ? `: ${stderrLine}` : ''
    if (res.code === 127 || /curl:\s*not found/i.test(res.stderr)) {
      return 'curl is missing on the remote machine — extension sync needs it (same as the component installer)'
    }
    if (curlCode !== undefined) {
      return `the remote OpenChamber did not answer on 127.0.0.1:${instance.instancePort} — is the remote instance running? (curl exit ${curlCode})${suffix}`
    }
    return undefined
  }

  function parseGuestBlock(stdout: string): { ok: true; guests: RemoteGuest[] } | { ok: false } {
    const match = /OCRC_GUESTS_BEGIN\r?\n([\s\S]*?)\r?\n?OCRC_GUESTS_END/.exec(stdout)
    if (!match) return { ok: false }
    try {
      const b64 = match[1].split(/\r?\n/).map((line) => line.trim()).join('')
      const text = Buffer.from(b64, 'base64').toString('utf8')
      return { ok: true, guests: parseRemoteGuests(JSON.parse(text)) }
    } catch {
      return { ok: false }
    }
  }

  async function runGuestList(instance: RemoteInstance): Promise<{ ok: true; guests: RemoteGuest[] } | { ok: false; detail: string }> {
    const port = instance.instancePort
    const script = buildGuestListScript({ port, loginB64: loginBodyB64(instance.uiPassword ?? '') })
    const res = await runStdinScript(instance, script, 45_000)
    const curlFail = /^OCRC_CURL_FAIL\s+(\S+)\s+(\d+)\s*$/m.exec(res.stdout)
    const transportFailure = guestTransportFailure(instance, res, curlFail ? Number(curlFail[2]) : undefined)
    if (transportFailure) return { ok: false, detail: transportFailure }
    if (res.code !== 0 || res.stdout.trim() === '') {
      const stderrLine = lastOutputLine(res.stderr)
      return {
        ok: false,
        detail: `the remote OpenChamber did not answer on 127.0.0.1:${port} — is the remote instance running? (curl exit ${res.code ?? 'unknown'})${stderrLine ? `: ${stderrLine}` : ''}`,
      }
    }
    const loginCode = /^OCRC_LOGIN\s+(\d+)\s*$/m.exec(res.stdout)
    if (!loginCode) return { ok: false, detail: 'guest API returned an unexpected document' }
    if (loginCode[1] !== '200') return { ok: false, detail: `login to the remote OpenChamber failed (HTTP ${loginCode[1]})` }
    const guestsCode = /^OCRC_GUESTS\s+(\d+)\s*$/m.exec(res.stdout)
    if (!guestsCode) return { ok: false, detail: 'guest API returned an unexpected document' }
    if (guestsCode[1] !== '200') {
      return {
        ok: false,
        detail: guestsCode[1] === '404'
          ? 'the remote OpenChamber may predate the guest extension API (HTTP 404 on /api/guests)'
          : `guest API read failed (HTTP ${guestsCode[1]})`,
      }
    }
    const parsed = parseGuestBlock(res.stdout)
    if (!parsed.ok) return { ok: false, detail: 'guest API returned an unexpected document' }
    return { ok: true, guests: parsed.guests }
  }

  async function readRemotePrefs(instance: RemoteInstance): Promise<{ ok: true; files: Partial<Record<PrefsRemoteFile, string>> } | { ok: false; detail: string }> {
    const res = await runStdinScript(instance, buildPrefsReadScript(), 45_000)
    if (res.code !== 0) {
      const reason = lastOutputLine(res.stderr) ?? `exit ${res.code}`
      return { ok: false, detail: `failed to read the remote OpenChamber preference files: ${reason}` }
    }
    return { ok: true, files: parsePrefsReadOutput(res.stdout) }
  }

  function readLocalPrefsDir(dir: string): { files: Partial<Record<PrefsCarryFile, string>>; lastGood?: string } {
    const files: Partial<Record<PrefsCarryFile, string>> = {}
    for (const file of PREFS_CARRY_FILES) {
      try {
        files[file] = readFileSync(join(dir, file), 'utf8')
      } catch { /* absent */ }
    }
    let lastGood: string | undefined
    try {
      lastGood = readFileSync(join(dir, PREFS_LAST_GOOD_FILE), 'utf8')
    } catch { /* absent */ }
    return { files, lastGood }
  }

  const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

  type ParsedPrefsJson = { ok: true; value: Record<string, unknown> } | { ok: false }

  function parsePrefsJson(text: string, file: string): ParsedPrefsJson {
    try {
      const value: unknown = JSON.parse(text)
      if (!isPlainRecord(value)) return { ok: false }
      if (file === 'preferences.json' && value.fields !== undefined && !isPlainRecord(value.fields)) return { ok: false }
      return { ok: true, value }
    } catch {
      return { ok: false }
    }
  }

  function prefsRestoreLine(backup: string, files: readonly string[]): string {
    return 'restore with: ' + files.map((file) => `cp -p ${backup}/${file} ~/.config/openchamber/${file}`).join('; ')
  }

  function prefsDryRunDetail(plans: readonly PrefsFilePlan[], selected: readonly PrefsCarryFile[]): string {
    const byFile = new Map(plans.map((plan) => [plan.file, plan]))
    const parts = selected.map((file) => {
      const plan = byFile.get(file)
      if (!plan) return `${file} unknown`
      if (plan.state === 'merged' && plan.settings) {
        return `${file} merged (changed ${plan.settings.changed}, added ${plan.settings.added}, kept ${plan.settings.keptRemote})`
      }
      return `${file} ${plan.state}`
    })
    return `dry run: ${parts.join('; ')}`
  }

  // ── probes ──────────────────────────────────────────────────────────────────

  async function probeEnv(instance: RemoteInstance): Promise<InstanceInspection | undefined> {
    const r = await ssh(instance, buildInstanceEnvProbeCommand(), 25_000)
    if (r.code !== 0) return undefined
    return parseEnvProbe(r.stdout)
  }

  /** Engine gate. A pinned path must itself pass; an unpinned host is searched in
   *  preference order and the winner becomes the pin. */
  async function resolveEngine(instance: RemoteInstance): Promise<EnginePick> {
    const candidates = instance.enginePath
      ? [instance.enginePath]
      : DEFAULT_ENGINE_CANDIDATES
    const r = await ssh(instance, buildEngineProbeCommand(candidates), 45_000)
    const parsed = parseEngineProbe(r.stdout)
    const pick = pickV2Engine(parsed)
    if (!pick.ok && instance.enginePath) {
      return {
        ok: false,
        seen: parsed,
        error: `pinned OpenCode version does not meet the requirement (v2 required): ${parsed.map((c) => `${c.path} → ${c.raw || '(version unknown)'}`).join('; ') || instance.enginePath}`,
      }
    }
    return pick
  }

  async function remoteHealth(instance: RemoteInstance): Promise<string> {
    const r = await ssh(instance, buildRemoteHealthCommand(instance.appVersion, instance.instancePort), 20_000)
    return (r.stdout ?? '').trim().split('\n').pop()?.trim() || '000'
  }

  async function waitHealthy(instance: RemoteInstance, timeoutMs = 45_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if ((await remoteHealth(instance)) === '200') return true
      await new Promise((r) => setTimeout(r, 1_500))
    }
    return false
  }

  // ── instance process (remote) ───────────────────────────────────────────────

  /** `healthTimeoutMs` is a test seam (upgrade/rollback pass it through; real
   *  callers keep the 45s default) — the deadline given to `waitHealthy`. */
  async function startInstance(instance: RemoteInstance, enginePath: string, guard = false, healthTimeoutMs = 45_000): Promise<InstanceOutcome> {
    const prefix = guard ? buildOfflineGuardExports() : opts.serveEnvPrefix?.(instance) ?? ''
    // The engine's egress goes to its own loopback, which the reverse forward
    // brings back to the control side's relay. Loopback stays out of it
    // (NO_PROXY) so the instance can still talk to its engine locally. Only when
    // this peer actually needs us — see egressFor().
    // The URL comes from `relayProxyUrl` on both sides (inject here, compare in
    // `up`): two spellings of the same string would look like a permanent
    // mismatch and restart the instance on every `up`.
    const eg = await egressFor(instance)
    const relay = eg.relay
      ? relayProxyUrl(proxyConfig(instance).remotePort)
      : undefined
    const script = `${prefix}${buildInstanceServeCommand({
      appVersion: instance.appVersion,
      port: instance.instancePort,
      uiPassword: instance.uiPassword,
      enginePath,
      bind: instance.bind,
      // Inject `off` only when probing confirmed no outbound network and the
      // relay is not in play (relayHostFor pins the criteria); other peers
      // follow the app default, and relay state survives restarts via its own
      // config.
      relayHost: relayHostFor(eg.probe, eg.relay),
      proxy: relay ? { httpProxy: relay, httpsProxy: relay } : undefined,
      extraEnv: passthroughEnv(),
      detached: true,
    })}`
    pushLog(instance.id, `$ instance serve :${instance.instancePort} (engine ${enginePath})`)
    const r = await ssh(instance, script, 60_000)
    if (r.code !== 0) return { ok: false, detail: `failed to start the instance: ${cleanSshNoise(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}`}` }
    if (!(await waitHealthy(instance, healthTimeoutMs))) {
      const tail = await tailRemoteLog(instance)
      return { ok: false, detail: `health check did not pass after instance start${tail ? `; remote log tail: ${tail}` : ''}` }
    }
    return { ok: true, detail: `instance is HTTP healthy on :${instance.instancePort} (the credential surface is governed by sync-auth/verify-auth's credentialState)` }
  }

  /** Pick one human-readable error line from the peer's instance.log
   *  (errorLineFromLog): take the **first Error/exception line**, not the last
   *  3 — real crash logs tend to end in closing noise
   *  (`requireStack: [] | } | Node.js vX.Y.Z`), which squeezes out the actual
   *  `Error: Cannot find module '…'`. Pull 40 lines as raw material; output is
   *  still one line. */
  async function tailRemoteLog(instance: RemoteInstance): Promise<string> {
    const p = instancePaths(instance.appVersion)
    const r = await ssh(instance, `tail -n 40 ${p.log} 2>/dev/null || true`, 15_000)
    return errorLineFromLog(cleanSshNoise(r.stdout).split('\n'))
  }

  /** Which egress the **running** instance carries (`none` / a URL / `unknown`).
   *  Read from the peer's own process env, because that is the only place the
   *  decision actually lives once the instance is up. */
  async function probeInstanceProxy(instance: RemoteInstance): Promise<'none' | 'unknown' | string> {
    const r = await ssh(instance, buildInstanceProxyProbeCommand(instance.appVersion, instance.instancePort), 25_000)
    if (r.code !== 0 && !r.stdout.trim()) return 'unknown'
    return parseInstanceProxyProbe(r.stdout)
  }

  async function stopInstance(instance: RemoteInstance): Promise<InstanceOutcome> {    const r = await ssh(instance, buildInstanceStopCommand(instance.appVersion, instance.instancePort), 45_000)
    const code = (await remoteHealth(instance)) === '200'
    if (code) return { ok: false, detail: `instance still responding on :${instance.instancePort} (stop did not take effect)` }
    // exit code is 0 even when nothing was running (the `|| true`), so the health
    // probe — not the exit code — is the assertion.
    pushLog(instance.id, `$ instance stop :${instance.instancePort}`)
    return { ok: true, detail: r.stdout.trim().split('\n').pop() || 'stopped' }
  }

  // ── components (source = the control opencode config's plugins array) ──────

  /**
   * Install provision.json-backed components and register their engine plugin
   * entries — plus the npm/URL/pass-through entries the config carries
   * ("sync the entry only"). ocrc knows nothing about what the components do; it
   * only reads their contract. Every step is idempotent, and the extension
   * install is explicitly non-blocking (a missing console must not stop the
   * instance).
   */
  async function installComponents(
    instance: RemoteInstance,
    resolution: ComponentSourceResolution,
    onLog?: (line: string) => void,
  ): Promise<{ ok: boolean; details: string[]; plugins: PeerPluginEntry[] }> {
    const log = (line: string) => { pushLog(instance.id, line); onLog?.(line) }
    for (const note of resolution.notes) log(note)
    const home = (await ssh(instance, 'printf %s "$HOME"', 20_000)).stdout.trim()
    if (!home) return { ok: false, details: ['could not read the remote machine\'s $HOME'], plugins: [] }
    const running = (await remoteHealth(instance)) === '200'
    const details: string[] = []
    const plugins: PeerPluginEntry[] = []
    let ok = true
    let extensionInstalled = false
    for (const derived of resolution.components) {
      const component = derived.prepared
      log(`component: installing ${component.manifest.name} ${component.manifest.version}`)
      const result = await installPreparedComponent(instance, component, {
        log,
        uiPassword: instance.uiPassword,
        instancePort: instance.instancePort,
        remoteHome: home,
        instanceRunning: running,
        entryOptions: derived.options,
      })
      details.push(...result.details)
      plugins.push(...result.plugins)
      extensionInstalled = extensionInstalled || result.extensionInstalled
      if (!result.ok) ok = false
    }
    const entries = [...plugins, ...resolution.syncEntries]
    if (entries.length > 0) {
      const identities = [...new Set(resolution.components.flatMap((c) => componentIdentity(c.prepared.manifest)))]
      const registered = await registerPeerPlugins(instance, entries, {
        readScript: buildPeerConfigReadScript(),
        log,
        identities,
      })
      details.push(registered.detail)
      if (!registered.ok) ok = false
    }
    for (const derived of resolution.components) {
      const component = derived.prepared
      for (const check of component.manifest.verify ?? []) {
        if (check.kind === 'file') {
          if (check.when === 'directory' && component.manifest.enginePlugin?.kind !== 'directory') continue
          const path = check.path.replace(/^~\//, '$HOME/')
          const mode = check.mode ? `stat -c %a "$f"` : 'echo PRESENT'
          const r = await ssh(instance, `f="${path}"; if [ ! -f "$f" ]; then echo MISSING; else ${mode}; fi`, 30_000)
          const out = r.stdout.trim().split('\n').pop() ?? ''
          if (out === 'MISSING') {
            details.push(`verification failed: ${check.path} does not exist`)
            ok = false
          } else if (check.mode && out.replace(/^0+/, '') !== check.mode.replace(/^0+/, '')) {
            details.push(`verification failed: ${check.path} mode ${out} ≠ ${check.mode}`)
            ok = false
          } else {
            details.push(`verification passed: ${check.path}`)
          }
        } else if (check.kind === 'engine-plugin-loaded') {
          const dir = `$HOME/.ocrc/components/${component.manifest.name}/package`
          const r = await ssh(instance, `test -f "${dir}/package.json" && { test -e "${dir}/index.js" || test -e "${dir}/server.js"; } && echo ok`, 30_000)
          if (!/ok/.test(r.stdout)) {
            details.push(`verification failed: plugin tree of ${component.manifest.name} not at ${dir}`)
            ok = false
          } else {
            details.push(`verification passed: ${component.manifest.name} plugin tree in place`)
          }
        } else if (check.kind === 'guest-installed') {
          // Non-blocking by design: the instance keeps running without its console.
          details.push(extensionInstalled
            ? `verification passed: extension ${check.id} installed`
            : `note: installation of extension ${check.id} unconfirmed (does not block instance start)`)
        }
      }
    }
    return { ok, details, plugins }
  }

  async function installComponentsIfRequested(
    instance: RemoteInstance,
    applyOpts: { components?: string[]; componentsFromConfig?: boolean; onLog?: (line: string) => void },
  ): Promise<{ ok: boolean; details: string[]; plugins: PeerPluginEntry[] } | undefined> {
    // Strict resolution: unreadable config / fetch failure → throw (fatal for
    // apply --with-components). Errors from explicit --component sources still
    // hard-fail unchanged (resolveComponentSources does no wrapping).
    const resolution = await resolveComponentSources({
      components: applyOpts.components,
      componentsFromConfig: applyOpts.componentsFromConfig,
      configDir: opts.localConfigDir,
    })
    if (resolution.components.length === 0 && resolution.syncEntries.length === 0 && resolution.notes.length === 0) {
      return undefined
    }
    return installComponents(instance, resolution, applyOpts.onLog)
  }

  /** Plugin entries for a config-only operation (diff/sync) without installing.
   *  Derived provision.json-backed components are **probed on the peer first**
   *  (`<home>/.ocrc/components/<n>/package/package.json`): present → write the
   *  directory entry (the bytes are already there); absent → keep the local npm
   *  string (the peer's engine installs it itself) and say so.
   *  Explicit `--component` sources behave unchanged: directory entries are
   *  written unconditionally. names/specNames collect only components whose
   *  "directory entry will be written" — planConfigSync strips the local npm
   *  strings accordingly. */
  async function componentPluginsFor(
    instance: RemoteInstance,
    resolution: ComponentSourceResolution,
  ): Promise<{ plugins: PeerPluginEntry[]; names: string[]; specNames: string[]; notes: string[] }> {
    const plugins: PeerPluginEntry[] = []
    const names: string[] = []
    const specNames: string[] = []
    const notes: string[] = [...resolution.notes]
    if (resolution.components.length === 0) return { plugins, names, specNames, notes }
    const home = (await ssh(instance, 'printf %s "$HOME"', 20_000)).stdout.trim()
    if (!home) throw new Error('could not read the remote machine\'s $HOME')
    const entryFor = (derived: (typeof resolution.components)[number]): PeerPluginEntry | undefined => {
      const entry = pluginEntryFor(derived.prepared.manifest, home, 'directory')
      if (!entry) return undefined
      const finalOptions: Record<string, unknown> | undefined = derived.prepared.manifest.pluginOptions && derived.options
        ? mergeOptionsDeep(derived.prepared.manifest.pluginOptions, derived.options) as Record<string, unknown>
        : (derived.prepared.manifest.pluginOptions ?? derived.options)
      return finalOptions ? { package: entry, options: finalOptions } : entry
    }
    for (const derived of resolution.components.filter((c) => c.explicit)) {
      const entry = entryFor(derived)
      if (entry) plugins.push(entry)
      names.push(derived.prepared.manifest.name)
      const spec = derived.prepared.manifest.enginePlugin ? nameOf(derived.prepared.manifest.enginePlugin.spec) : null
      if (spec) specNames.push(spec)
    }
    const derived = resolution.components.filter((c) => !c.explicit)
    if (derived.length > 0) {
      // Probe the peer once in batch over ssh: whether a directory entry is
      // written follows what the probe finds.
      const list = [...new Set(derived.map((c) => c.prepared.manifest.name))]
      const probe = await ssh(
        instance,
        `for n in ${list.map((n) => `'${n.replaceAll(`'`, `'\\''`)}'`).join(' ')}; do if [ -f "$HOME/.ocrc/components/$n/package/package.json" ]; then echo "$n"; fi; done`,
        30_000,
      )
      const present = new Set(probe.stdout.trim().split('\n').filter(Boolean))
      for (const item of derived) {
        const name = item.prepared.manifest.name
        if (present.has(name)) {
          const entry = entryFor(item)
          if (entry) plugins.push(entry)
          names.push(name)
          const spec = item.prepared.manifest.enginePlugin ? nameOf(item.prepared.manifest.enginePlugin.spec) : null
          if (spec) specNames.push(spec)
        } else if (item.sourceKind === 'npm') {
          notes.push(`component \`${name}\` not installed on the remote machine: keeping the npm string \`${item.raw}\` for the remote engine to install itself; for offline carry run \`apply --with-components\``)
        } else {
          notes.push(`component \`${name}\` not installed on the remote machine (no ~/.ocrc/components/${name}/package there): no entry written this time; for offline carry run \`apply --with-components\``)
        }
      }
    }
    return { plugins, names, specNames, notes }
  }

  // ── egress relay ────────────────────────────────────────────────────────────

  /** One relay per control-side port, owned here when this process is the
   *  long-lived one (the panel host). A detached `ocrc remote proxy-serve` from
   *  an earlier CLI `up` shows up as `external` — both are fine, we just must not
   *  bind the same port twice. */
  const proxies = new Map<number, InstanceProxy>()

  /** Where this peer's egress goes. Cached briefly: a laptop moving between
   *  networks changes the answer, but not between two calls in the same tick. */
  async function egressFor(instance: RemoteInstance): Promise<{ relay: boolean; reason: string; probe?: EgressProbe }> {
    const r = rt(instance.id)
    if (r.egress && Date.now() - r.egress.at < EGRESS_TTL_MS) return r.egress
    const mode = instance.egress
    let probe: EgressProbe | undefined
    // Anything that is not an explicit `relay`/`direct` is decided by the probe,
    // so an unrecognized mode behaves like `auto` rather than silently relaying.
    if (mode !== 'relay' && mode !== 'direct') {
      // 30s: the probe budgets 8s itself, the rest is ssh setup on a slow host.
      const out = await ssh(instance, buildEgressProbeCommand({ appVersion: instance.appVersion }), 30_000)
      probe = parseEgressProbe(out.stdout)
    }
    const decision = resolveEgressPolicy({ mode, relayAllowed: proxyConfig(instance).enabled, probe })
    r.egress = { ...decision, probe, at: Date.now() }
    pushLog(instance.id, `network mode: ${decision.relay ? 'via the control side\'s relay' : 'direct'} (${decision.reason})`)
    return r.egress
  }

  /** The decision as the panel/CLI should show it. From the cache only — a
   *  status read must not cost an ssh round trip. `cached: false` means "nobody
   *  has decided yet in this process", which is a different statement from
   *  "the peer is offline", so it is said out loud instead of guessed. */
  function egressView(instance: RemoteInstance): InstanceStatus['egress'] {
    const mode = instance.egress ?? EGRESS_DEFAULT
    const cached = rt(instance.id).egress
    if (instance.enabled === false) return { mode, relay: false, reason: 'instance disabled — not probing', cached: false }
    if (!cached) return { mode, relay: false, reason: 'not probed yet (a check or start will decide it)', cached: false }
    return { mode, relay: cached.relay, reason: cached.reason, probe: cached.probe, cached: true }
  }

  /** Auth-drift probe v2: **the engine's real credentials are the truth** —
   *  opencode v2 stores keys in the engine DB (credential table); auth.json is
   *  read only once, migrating a brand-new DB. The probe runs through the same
   *  bound runner (mode=creds: binding + credential read-back, zero writes,
   *  zero definition-surface requests) — never falls back to the global first
   *  process. Verdict is written twice: the rt cache (5-minute TTL in this
   *  process) + store.observed (the badge survives service restarts). Failures
   *  do not throw: engine not running / ssh unreachable = unknown, and plan
   *  does not fail because of it. */
  async function authSyncFor(instance: RemoteInstance, probeOpts: { bust?: boolean } = {}): Promise<{ sync: AuthSyncState; reason?: string; at: number }> {
    const r = rt(instance.id)
    if (!probeOpts.bust && r.authSync && Date.now() - r.authSync.at < EGRESS_TTL_MS) return r.authSync
    const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
    let localLines: Array<{ id: string; fp: string }> | undefined
    if (local.authPresent) {
      const raw = readFileSync(local.authPath, 'utf8')
      try {
        localLines = enginePushEntries(raw).providers.map((p) => ({ id: p.id, fp: createHash('sha256').update(p.key).digest('hex').slice(0, 12) }))
      } catch { /* control-side auth.json parse failure → unknown */ }
    }
    let verdict: { sync: AuthSyncState; reason?: string } | undefined
    if (!localLines) {
      verdict = { sync: 'unknown', reason: `no usable auth.json on this machine (${local.authPath}) — log in to the provider locally first` }
    } else {
      try {
        // Structurally required on win32: the program body travels over ssh
        // stdin — a single ssh argv hits the Windows CreateProcess 32,767-char
        // cap, and the old single-argv form failed with ENAMETOOLONG.
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: 'creds',
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: false,
        })
        const out = await sshRunWithStdin(instance, run.command, run.payload, { timeoutMs: 45_000 })
        const view = parseAuthSyncRun(out.stdout)
        verdict = decideAuthSyncV2({
          local: localLines,
          probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail },
        })
      } catch (err) {
        verdict = { sync: 'unknown', reason: `probe failed (connecting to the remote machine: ${(err as Error).message})` }
      }
    }
    const value = { ...verdict, at: Date.now() }
    r.authSync = value
    // The app/at that noteLiveApp just wrote into store.observed during plan
    // must not be clobbered by the instance snapshot plan took at its start —
    // read the latest record and merge auth into it.
    const live = opts.store.get(instance.id) ?? instance
    opts.store.update(instance.id, {
      observed: { ...live.observed, auth: { sync: value.sync, at: value.at } },
    })
    if (value.sync === 'drift') pushLog(instance.id, `credentials differ: ${value.reason ?? 'engine credentials differ from the control side'} (sync-auth can align them)`)
    return value
  }

  /** Read-only view of the verdict: rt cache → store.observed (survives
   *  restarts) → field omitted when nothing exists (the same honest semantics
   *  as egress's cached:false: not probed is said as such; the badge appears
   *  only with a verdict of drift, so unknown/not-probed add no noise beyond
   *  the missing field). */
  function authView(instance: RemoteInstance): InstanceStatus['auth'] {
    return rt(instance.id).authSync ?? instance.observed?.auth
  }

  async function ensureProxy(instance: RemoteInstance): Promise<'in-process' | 'external' | 'off'> {
    const cfg = proxyConfig(instance)
    if (!cfg.enabled) return 'off'
    // A peer that can reach the internet itself must not be routed through us:
    // the detour costs latency and makes the control machine a single point of
    // failure for a peer that was never offline to begin with.
    if (!(await egressFor(instance)).relay) return 'off'
    if (proxies.has(cfg.localPort)) return 'in-process'
    if (await isListening(cfg.localPort)) {
      pushLog(instance.id, `egress relay already listening on :${cfg.localPort} (external process; reusing it)`)
      return 'external'
    }
    try {
      const proxy = await createInstanceProxy({
        port: cfg.localPort,
        allow: cfg.allow,
        onLog: (line) => pushLog(instance.id, `relay: ${line}`),
      })
      proxies.set(cfg.localPort, proxy)
      pushLog(instance.id, `egress relay started on 127.0.0.1:${cfg.localPort} (the remote machine reaches it via ssh -R 127.0.0.1:${cfg.remotePort})`)
      return 'in-process'
    } catch (err) {
      pushLog(instance.id, `egress relay failed to start: ${(err as Error).message}`)
      return 'off'
    }
  }

  // ── forward supervision ─────────────────────────────────────────────────────

  function stopForward(id: string): void {
    const r = rt(id)
    if (r.forwardTimer) {
      clearTimeout(r.forwardTimer)
      r.forwardTimer = undefined
    }
    const child = r.forward
    r.forward = undefined
    r.forwardPid = undefined
    if (child && child.exitCode === null) {
      try { child.kill() } catch { /* already gone */ }
    }
    // Our leg is gone, so the marker must go with it — a marker that
    // outlives its process would look like a holder to the next start.
    clearForwardMarker(id, 'ui', opts.home)
    clearForwardMarker(id, 'relay', opts.home)
  }

  /** Only tears down a `-L` this process spawned — if the desktop shell is the
   *  one forwarding, there is nothing here to kill and the shell's own leg stays. */
  function stopPairForward(id: string): void {
    const child = rt(id).pairForward
    rt(id).pairForward = undefined
    if (child && child.exitCode === null) {
      try { child.kill() } catch { /* already gone */ }
    }
    clearForwardMarker(id, 'pair', opts.home)
  }

  /** External mode has no child process to watch: nobody can tell us the
   *  desktop shell's tunnel or the far-side server went away. So we look
   *  ourselves, on a slow timer — re-start a stopped remote instance and
   *  re-establish the egress leg when it is gone. */
  function startExternalMonitor(id: string): void {
    if (!externalTunnel) return
    const r = rt(id)
    if (r.monitorTimer) return
    const tick = async () => {
      const here = rt(id)
      if (here.stopping) return
      try { opts.store.reload() } catch { /* best effort */ }
      const fresh = opts.store.get(id)
      if (!fresh || fresh.enabled === false) return
      const health = await remoteHealth(fresh)
      if (health !== '200') {
        if (fresh.reconnect === false) {
          setState(id, 'offline', 'remote instance not responding — "auto reconnect" is off, not restarting automatically')
          return
        }
        const pick = await resolveEngine(fresh)
        if (!pick.ok) {
          setState(id, 'error', engineErrorLine(pick.error))
          return
        }
        const relay = await ensureProxy(fresh)
        if (relay !== 'off') pushLog(id, `egress relay: ${relay}`)
        await ensureExternalRelayAsync(fresh)
        const started = await startInstance(fresh, pick.candidate.path)
        setState(id, started.ok ? 'online' : 'error', started.ok ? `instance restarted (${instanceUrl(fresh.localPort)})` : started.detail)
        if (started.ok) pushLog(id, started.detail)
        return
      }
      await ensureExternalRelayAsync(fresh)
      // Same rule as probe(): the desktop shell owns its own local port, so
      // "online" here means the far side + the egress leg are healthy.
      if (here.state !== 'online') setState(id, 'online', 'remote instance HTTP healthy (the forward is held by the desktop app)')
    }
    const timer = setInterval(() => { void tick().catch(() => { /* next tick */ }) }, EXTERNAL_MONITOR_MS)
    timer.unref?.()
    r.monitorTimer = timer
  }

  function stopExternalMonitor(id: string): void {
    const r = runtimes.get(id)
    if (r?.monitorTimer) {
      clearInterval(r.monitorTimer)
      r.monitorTimer = undefined
    }
  }

  /** Is the remote egress port already served by a tunnel this process did not
   *  spawn? The CLI's detached `up` and the extension service are separate
   *  processes; only one of them can hold a given remote listen port, and the
   *  other must adopt rather than fight (ssh fails the whole forward otherwise). */
  async function remoteRelayPresent(instance: RemoteInstance): Promise<boolean> {
    const cfg = proxyConfig(instance)
    if (!cfg.enabled) return false
    const probe = await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, cfg.remotePort), 20_000)
    return probe.stdout.trim().endsWith('open')
  }

  function ensureForward(instance: RemoteInstance): void {
    void ensureForwardAsync(instance)
  }

  async function ensureForwardAsync(instance: RemoteInstance): Promise<void> {
    if (externalTunnel) return
    const r = rt(instance.id)
    if (r.forward && r.forward.exitCode === null) return
    if (r.relayPending) return
    // Someone else already holds the UI leg (the CLI's detached tunnel, or a
    // previous service) — adopting beats fighting over the local port.
    const uiHolder = holderOf(instance, 'ui')
    if (uiHolder) {
      pushLog(instance.id, `local :${uiHolder.localPort ?? instance.localPort} is held by another holder (pid ${uiHolder.pid}, ${uiHolder.owner}) — this process will not start a -L; treating it as external`)
      setState(instance.id, 'online', `forward held by another holder (pid ${uiHolder.pid}, ${uiHolder.owner})`)
      return
    }
    const cfg = proxyConfig(instance)
    r.relayPending = true
    let adopted = false
    try {
      adopted = await remoteRelayPresent(instance)
    } finally {
      r.relayPending = false
    }
    if (adopted) pushLog(instance.id, `remote ${cfg.remotePort} is already listening — the main tunnel carries no -R (reusing the existing egress relay)`)
    // The egress relay rides the same ssh process: `-L` gives us the UI, `-R`
    // gives the controlled host its egress. One tunnel, one reconnect loop.
    const reverse = cfg.enabled && !adopted ? { remotePort: cfg.remotePort, localPort: cfg.localPort } : undefined
    const args = buildForwardArgs({
      ...sshFields(instance),
      localPort: instance.localPort,
      remotePort: instance.instancePort,
      reverse,
    })
    pushLog(instance.id, `$ ssh -N -L 127.0.0.1:${instance.localPort}:127.0.0.1:${instance.instancePort}${reverse ? ` -R 127.0.0.1:${reverse.remotePort}:127.0.0.1:${reverse.localPort}` : ''} ${instance.user ? `${instance.user}@` : ''}${instance.host}`)
    const child = detachedForwards
      ? spawn('ssh', args, { stdio: ['ignore', 'ignore', openSync(forwardLogPath, 'a')], detached: true, env: askpassEnv(instance) })
      : spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: askpassEnv(instance) })
    r.forward = child
    r.forwardPid = child.pid
    markForward(instance, 'ui', child, { localPort: instance.localPort, remotePort: reverse ? reverse.remotePort : undefined })
    if (detachedForwards) {
      // No pipes on purpose: pipes would hold this process's event loop open, so
      // `ocrc remote up` would never return. ssh's own story goes to the log file.
      child.unref()
      pushLog(instance.id, `tunnel started detached (stderr → ${forwardLogPath}); it stays alive after this process exits`)
      return
    }
    child.stdout?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.stderr?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.on('error', (err) => {
      pushLog(instance.id, `ssh: ${err.message}`)
      setState(instance.id, 'error', `forward process failed to start: ${err.message}`)
    })
    child.on('exit', (code) => {
      const current = rt(instance.id)
      if (current.forward === child) {
        current.forward = undefined
        current.forwardPid = undefined
      }
      if (current.stopping) return
      if (code === 0) {
        setState(instance.id, 'offline', 'forward exited')
        return
      }
      // Unexpected exit: reconnect while the record says so.
      // Reload first — the switch may have been flipped by another process
      // (CLI/panel) while this supervisor was running.
      try { opts.store.reload() } catch { /* best effort */ }
      const fresh = opts.store.get(instance.id)
      if (!fresh?.enabled || fresh.reconnect === false) {
        // Disabled and "auto reconnect off" are two different things; never
        // lump them together as "the switch is off".
        const why = fresh?.enabled === false ? 'the instance is disabled' : 'auto reconnect is off'
        setState(instance.id, 'offline', `local forward exited (${why}): exit ${code}`)
        return
      }
      current.forwardAttempts += 1
      const delay = nextRetryDelay(current.forwardAttempts)
      setState(instance.id, 'offline', `forward dropped; reconnecting in ${Math.round(delay / 1000)}s (attempt ${current.forwardAttempts})`)
      current.forwardTimer = setTimeout(() => {
        current.forwardTimer = undefined
        const again = opts.store.get(instance.id)
        if (!again || again.enabled === false || again.reconnect === false || current.stopping) return
        void resumeForward(again)
      }, delay)
      current.forwardTimer.unref?.()
    })
  }

  /** Re-establish a dropped tunnel: the far-side instance is usually still up,
   *  so this is "forward again and re-verify", not "restart everything". */
  async function resumeForward(instance: RemoteInstance): Promise<void> {
    await ensureForwardAsync(instance)
    await new Promise((r) => setTimeout(r, 800))
    const probe = await probeThroughForward(instance)
    if (probe.ok) {
      setState(instance.id, 'online', `forward restored (${probe.version})`)
      rt(instance.id).forwardAttempts = 0
    } else {
      pushLog(instance.id, `liveness probe after reconnect failed: ${probe.error}`)
    }
  }

  /** `/api/version` through the tunnel: proves forward + instance + capability
   *  in one call (the same judgement openchamber's own host probe makes). */
  async function probeThroughForward(instance: RemoteInstance) {
    try {
      const res = await fetch(`${instanceUrl(instance.localPort)}/api/version`, { signal: AbortSignal.timeout(5_000) })
      if (!res.ok) return { ok: false as const, error: `HTTP ${res.status}` }
      const payload = (await res.json()) as Record<string, unknown>
      return judgeInstanceVersion(payload)
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  }

  /** A free loopback port for a one-shot verification forward. */
  async function freeLocalPort(): Promise<number> {
    return await new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        srv.close(() => (port > 0 ? resolve(port) : reject(new Error('no free loopback port'))))
      })
    })
  }

  /** Run `fn` through a short-lived `-L` forward. External-tunnel mode needs the
   *  instance's HTTP surface for verification, but must not bind the user's
   *  configured localPort — the desktop shell owns that one. */
  async function withTempForward<T>(instance: RemoteInstance, fn: (temp: RemoteInstance) => Promise<T>): Promise<T> {
    const port = await freeLocalPort()
    const temp: RemoteInstance = { ...instance, localPort: port }
    const args = buildForwardArgs({
      ...sshFields(instance),
      localPort: port,
      remotePort: instance.instancePort,
    })
    const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], env: askpassEnv(instance) })
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const detail = cleanSshNoise(stderr).trim() || `exit ${child.exitCode}`
        const hint = hostKeyFailureHint(instance.host, stderr)
        throw new Error(`temporary forward failed to start: ${detail}${hint ? `\n${hint}` : ''}`)
      }
      if (await isListening(port)) break
      await new Promise((r) => setTimeout(r, 150))
    }
    if (!(await isListening(port))) {
      try { child.kill() } catch { /* already gone */ }
      throw new Error('temporary forward not listening within 8s')
    }
    try {
      return await fn(temp)
    } finally {
      try { child.kill() } catch { /* already gone */ }
    }
  }

  /** Hold a `-L` on the instance's configured localPort so the pairing link's
   *  URL (`http://127.0.0.1:<localPort>`) resolves. Reused when the desktop
   *  shell already forwards there; otherwise we own a detached ssh for it, kept
   *  in `pairForward` so the relay bookkeeping in `forward` stays untouched. */
  async function ensurePairingForwardAsync(instance: RemoteInstance): Promise<boolean> {
    if ((await probeThroughForward(instance)).ok) return true
    const r = rt(instance.id)
    // If a marker says someone holds the pairing leg, wait for their forward
    // to answer rather than binding the same port ourselves.
    const pairHolder = holderOf(instance, 'pair')
    if (pairHolder) pushLog(instance.id, `the pairing -L is held by another holder (pid ${pairHolder.pid}, ${pairHolder.owner}) — waiting for it, not fighting for the port`)
    if (!pairHolder && !(r.pairForward && r.pairForward.exitCode === null)) {
      const args = buildForwardArgs({
        ...sshFields(instance),
        localPort: instance.localPort,
        remotePort: instance.instancePort,
      })
      pushLog(instance.id, `$ ssh -N -L 127.0.0.1:${instance.localPort}:127.0.0.1:${instance.instancePort} ${instance.user ? `${instance.user}@` : ''}${instance.host}`)
      const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', openSync(forwardLogPath, 'a')], detached: true, env: askpassEnv(instance) })
      child.unref()
      r.pairForward = child
      markForward(instance, 'pair', child, { localPort: instance.localPort })
    }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if ((await probeThroughForward(instance)).ok) return true
      if (r.pairForward && r.pairForward.exitCode !== null) return false
      await new Promise((res) => setTimeout(res, 250))
    }
    return (await probeThroughForward(instance)).ok
  }

  /** Control-side reachability probe for `<address>:<port>` — a raw TCP connect
   *  with a short timeout. `open` means some host answered on that port; `error`
   *  is the honest third state (timeout/refused are distinct from "we know it
   *  is closed" which we never claim from the outside). */
  async function lanReachable(address: string, port: number, timeoutMs = 4_000): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ host: address, port, timeout: timeoutMs })
      const done = (ok: boolean) => {
        socket.destroy()
        resolve(ok)
      }
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
  }

  /** The LAN-direct contract, in order: measure → probe the firewall → open our
   *  instance port → re-measure. The sudo password travels stdin-only (ssh -S),
   *  never argv/env/disk/memory. Three outcomes the caller must keep straight:
   *  reachable, needs-sudo (caller shows the password box and retries), and
   *  genuinely unreachable (we do not mint a link that cannot work). */
  async function ensureLanPort(
    instance: RemoteInstance,
    address: string,
    sudoPassword?: string,
  ): Promise<{ state: 'open' | 'needs-sudo' | 'closed'; opened?: boolean; firewall?: FirewallState; reason?: string }> {
    const port = instance.instancePort
    if (await lanReachable(address, port)) return { state: 'open' }
    const fp = await ssh(instance, buildFirewallProbeCommand(port), 30_000)
    const firewall = parseFirewallProbe(fp.stdout)
    if (firewall.backend === 'none') {
      return { state: 'closed', firewall, reason: `${address}:${port} unreachable; the remote machine reports no firewalld/ufw — open ${port}/tcp manually` }
    }
    if (firewall.backend === 'unknown') {
      return { state: 'closed', firewall, reason: `${address}:${port} unreachable and the firewall backend cannot be determined — open ${port}/tcp manually` }
    }
    if (firewall.portOpen === 'open') {
      // Open but unreachable = the instance is most likely not listening on
      // 0.0.0.0 — not something a firewall can fix.
      return { state: 'closed', firewall, reason: `${address}:${port} unreachable, but the remote machine has already opened ${port}/tcp — check that the instance was restarted with "access scope = LAN"` }
    }
    // portOpen closed/unknown both fall through: the open command is idempotent
    // (adding an already-open port succeeds), and on EL7 even a status query can
    // be polkit-denied (unknown) — while the real password still opens the port.
    if (firewall.sudo === 'needed' && !sudoPassword) {
      return { state: 'needs-sudo', firewall, reason: `${firewall.backend === 'firewalld' ? 'firewalld' : 'ufw'} is blocking ${port}/tcp and the current user has no passwordless sudo` }
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, true, !!sudoPassword)
    const r = sudoPassword
      ? await sshRunWithStdin(instance, cmd, `${sudoPassword}\n`, { timeoutMs: 60_000 })
      : await ssh(instance, cmd, 60_000)
    if (!r.stdout.includes('FW_DONE')) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, ' ').slice(-200)
      return { state: 'closed', firewall, reason: `the command to open ${port}/tcp did not succeed: ${why}` }
    }
    if (await lanReachable(address, port)) return { state: 'open', opened: true, firewall }
    return { state: 'closed', firewall, reason: `opened ${port}/tcp and reloaded, but ${address}:${port} is still unreachable — confirm the instance listens on 0.0.0.0 and the route works` }
  }

  /** Data source for the pairing section: one ssh round trip fetches all
   *  addresses, each measured from the control side, plus the firewall truth.
   *  The panel renders "one row per address: reachability badge + generate
   *  button" from it. */
  async function lanInfo(id: string): Promise<{ ok: boolean; detail?: string; port?: number; bind?: BindMode; addresses?: string[]; reachable?: Record<string, boolean>; firewall?: FirewallState }> {
    const instance = opts.store.get(id)
    if (!instance) return { ok: false, detail: `no such instance: ${id}` }
    const env = await probeEnv(instance)
    if (!env) return { ok: false, detail: 'cannot reach the remote machine; no address list available' }
    const addresses = env.ips ?? []
    if (!addresses.length) return { ok: true, port: instance.instancePort, bind: instance.bind ?? 'loopback', addresses, reachable: {}, detail: 'the remote machine reported no addresses (hostname -I is empty)' }
    const reachable: Record<string, boolean> = {}
    for (const a of addresses) reachable[a] = await lanReachable(a, instance.instancePort)
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(instance.instancePort), 30_000)).stdout)
    return { ok: true, port: instance.instancePort, bind: instance.bind ?? 'loopback', addresses, reachable, firewall }
  }

  /** Cleanup when bind moves back to loopback: withdraw the firewall rule
   *  previously opened for the instance port — only that one rule. Success is
   *  judged on the **firewall side** (the rule is gone), not on whether the
   *  control side can connect — that may just mean the instance is down. sudo
   *  password discipline is the same as when opening: fed on stdin, used once,
   *  discarded. */
  async function closeLanPort(
    instance: RemoteInstance,
    sudoPassword?: string,
  ): Promise<{ state: 'closed' | 'needs-sudo' | 'failed'; changed?: boolean; firewall?: FirewallState; reason?: string }> {
    const port = instance.instancePort
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 30_000)).stdout)
    if (firewall.backend === 'none') {
      return { state: 'closed', firewall, reason: `the remote machine reports no firewalld/ufw — there is no ${port}/tcp rule of ours to withdraw` }
    }
    if (firewall.backend === 'unknown') {
      return { state: 'closed', firewall, reason: `firewall backend cannot be determined — confirm the ${port}/tcp rule manually` }
    }
    if (firewall.portOpen === 'closed') {
      return { state: 'closed', firewall, reason: `${port}/tcp was never opened — nothing to do` }
    }
    if (firewall.sudo === 'needed' && !sudoPassword) {
      return { state: 'needs-sudo', firewall, reason: `withdrawing the ${port}/tcp rule needs sudo (${firewall.backend}) and the current user has no passwordless sudo` }
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, false, !!sudoPassword)
    const r = sudoPassword
      ? await sshRunWithStdin(instance, cmd, `${sudoPassword}\n`, { timeoutMs: 60_000 })
      : await ssh(instance, cmd, 60_000)
    if (!r.stdout.includes('FW_DONE')) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, ' ').slice(-200)
      return { state: 'failed', firewall, reason: `the command to withdraw ${port}/tcp did not succeed: ${why}` }
    }
    const after = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 30_000)).stdout)
    if (after.portOpen !== 'closed') {
      return { state: 'failed', firewall: after, reason: `the command reported success, but the re-probe still shows ${port}/tcp as ${after.portOpen} — confirm manually` }
    }
    return { state: 'closed', changed: true, firewall: after }
  }

  /** Ask the peer's own CLI for a single-use pairing link and hand it back for
   *  the app to redeem. openchamber owns identity here: the link's secret is
   *  exchanged for a per-device, revocable client token, so nothing of ours
   *  stores a credential.
   *  `address`: the LAN address **named by the user** — it becomes the link's
   *  direct-connection candidate and is never auto-picked. Before naming it,
   *  `address:instancePort` is made truly reachable; if that cannot be done, no
   *  link is minted. */
  async function pairLink(
    id: string,
    linkOpts: { address?: string; sudoPassword?: string } = {},
  ): Promise<{ ok: boolean; detail: string; link?: string; expiresAt?: string; url?: string; needsSudo?: boolean; backend?: FirewallBackend }> {
    const instance = opts.store.get(id)
    if (!instance) return { ok: false, detail: `no such instance: ${id}` }
    const address = linkOpts.address?.trim()
    let serverUrl: string | undefined
    if (address) {
      if (instance.bind !== 'lan') {
        return { ok: false, detail: 'the instance is not in "access scope = LAN" mode — set bind to lan and restart the instance before LAN address candidates mean anything' }
      }
      if (!isLanAddress(address)) {
        return { ok: false, detail: `invalid address: ${address}` }
      }
      const lan = await ensureLanPort(instance, address, linkOpts.sudoPassword)
      if (lan.state === 'needs-sudo') {
        return { ok: false, detail: lan.reason ?? `sudo is required to open ${instance.instancePort}/tcp`, needsSudo: true, backend: lan.firewall?.backend }
      }
      if (lan.state !== 'open') {
        return { ok: false, detail: lan.reason ?? `${address}:${instance.instancePort} unreachable — not minting a link that cannot work` }
      }
      serverUrl = `http://${address}:${instance.instancePort}`
    }
    const forwarded = await ensurePairingForwardAsync(instance)
    if (!forwarded) {
      return { ok: false, detail: `the local forward 127.0.0.1:${instance.localPort} failed to start or the remote machine is unreachable — start the instance first (the pairing link requires it to run)` }
    }
    // The pairing link replaces the desktop shell's instance entry, and that
    // entry used to carry the reverse leg. Without it the peer's panel and
    // engine fail every outbound call — our serve env points HTTP(S)_PROXY at
    // the peer's own loopback, so whoever holds this leg is the peer's egress.
    await ensureExternalRelayAsync(instance)
    // "Running" is not "monitored": without the monitor nothing re-ensures that
    // leg, so it dies with whatever transient process started it (this is how
    // the peer ended up with 69 ECONNREFUSED 127.0.0.1:2711 in its log). The
    // panel reaches an instance through this call first, so start monitoring here.
    startExternalMonitor(id)
    const url = instanceUrl(instance.localPort)
    // bind=lan: `--server` (the LAN candidate in the link — upstream has no
    // separate candidate flag; `--lan` only means "bind 0.0.0.0 at start") uses
    // the address **named by the caller**; without a named address keep the
    // control-side forward and never auto-pick (auto-taking the first address
    // was retired: the first NIC is not a contract).
    const r = await ssh(instance, buildPairLinkCommand({
      appVersion: instance.appVersion,
      instancePort: instance.instancePort,
      serverUrl: serverUrl ?? url,
      label: instance.name?.trim() || instance.id,
      lan: instance.bind === 'lan',
    }), 45_000)
    const link = parsePairLink(r.stdout)
    if (!link) {
      return { ok: false, detail: `the remote machine produced no pairing link: ${(r.stdout + r.stderr).replace(/\s+/g, ' ').slice(-200)}` }
    }
    const info = describePairLink(link)
    pushLog(id, serverUrl
      ? `pairing link generated (direct-connection candidate ${serverUrl})`
      : `pairing link generated (single-use${info?.expiresAt ? `, expires ${info.expiresAt}` : ''}, ${info?.candidates ?? 0} routes)`)
    return { ok: true, detail: serverUrl ? `pairing link generated — direct-connection candidate ${serverUrl}; open it in the desktop app or paste it into "import link"` : 'pairing link generated — open it in the desktop app or paste it into "import link"', link, ...(info?.expiresAt ? { expiresAt: info.expiresAt } : {}), url }
  }

  /** External-tunnel mode: the desktop shell owns the UI's `-L`; this manager
   *  owns the reverse leg that gives the peer engine its egress. Separate ssh
   *  process, so the two never fight over the local port. */
  function ensureExternalRelay(instance: RemoteInstance): void {
    void ensureExternalRelayAsync(instance)
  }
  async function ensureExternalRelayAsync(instance: RemoteInstance): Promise<void> {
    const cfg = proxyConfig(instance)
    if (!cfg.enabled) return
    // Same rule as the proxy env: no relay leg for a peer that gets out itself.
    if (!(await egressFor(instance)).relay) return
    const r = rt(instance.id)
    if (r.forward && r.forward.exitCode === null) return
    // A second `-R` on the same peer port fails outright, and a live holder
    // marker tells us that is what would happen before we try.
    const relayHolder = holderOf(instance, 'relay')
    if (relayHolder) {
      pushLog(instance.id, `the egress leg is held by another holder (pid ${relayHolder.pid}, ${relayHolder.owner}) — reusing it, no second -R`)
      return
    }
    // The check below costs a round trip; two callers in the same `up()` would
    // otherwise both pass it and spawn two very short-lived ssh processes.
    if (r.relayPending) return
    r.relayPending = true
    try {
      // A CLI `up` (or the desktop shell) may already carry the reverse leg; a
      // second `-R` on the same remote port would fail and drop us into a
      // reconnect loop, so adopt what is there instead.
      if (await remoteRelayPresent(instance)) {
        pushLog(instance.id, `remote ${cfg.remotePort} is already listening (egress relay provided by an existing tunnel; reusing)`)
        return
      }
    } finally {
      r.relayPending = false
    }
    const args = buildRelayForwardArgs({
      ...sshFields(instance),
      localPort: cfg.localPort,
      remotePort: instance.instancePort,
      reverse: { remotePort: cfg.remotePort, localPort: cfg.localPort },
    })
    pushLog(instance.id, `$ ssh -N -R 127.0.0.1:${cfg.remotePort}:127.0.0.1:${cfg.localPort} ${instance.user ? `${instance.user}@` : ''}${instance.host}`)
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: askpassEnv(instance) })
    r.forward = child
    r.forwardPid = child.pid
    markForward(instance, 'relay', child, { localPort: cfg.localPort, remotePort: cfg.remotePort })
    child.stdout?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.stderr?.on('data', (d: Buffer) => pushLog(instance.id, d.toString()))
    child.on('error', (err) => {
      pushLog(instance.id, `ssh -R: ${err.message}`)
      setState(instance.id, 'error', `egress relay failed to start: ${err.message}`)
    })
    child.on('exit', (code) => {
      const current = rt(instance.id)
      if (current.forward === child) {
        current.forward = undefined
        current.forwardPid = undefined
      }
      if (current.stopping) return
      if (code === 0) {
        setState(instance.id, 'offline', 'egress relay exited')
        return
      }
      try { opts.store.reload() } catch { /* best effort */ }
      const fresh = opts.store.get(instance.id)
      if (!fresh?.enabled || fresh.reconnect === false) {
        const why = fresh?.enabled === false ? 'the instance is disabled' : 'auto reconnect is off'
        setState(instance.id, 'offline', `egress relay exited (${why}): exit ${code}`)
        return
      }
      current.forwardAttempts += 1
      const delay = nextRetryDelay(current.forwardAttempts)
      setState(instance.id, 'offline', `egress relay dropped; reconnecting in ${Math.round(delay / 1000)}s (attempt ${current.forwardAttempts})`)
      current.forwardTimer = setTimeout(() => {
        current.forwardTimer = undefined
        const again = opts.store.get(instance.id)
        if (!again || again.enabled === false || again.reconnect === false || current.stopping) return
        ensureExternalRelay(again)
      }, delay)
      current.forwardTimer.unref?.()
    })
  }

  /** Which engine is really behind the panel (assertion point for the engine
   *  gate). Needs the UI session: log in with the stored password, reuse the
   *  cookie for the one authenticated read. */
  async function probeEngineCompat(instance: RemoteInstance): Promise<ReturnType<typeof judgeEngineCompat>> {
    const base = instanceUrl(instance.localPort)
    try {
      const headers: Record<string, string> = {}
      if (instance.uiPassword) {
        const login = await fetch(`${base}/auth/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: instance.uiPassword, trustDevice: true }),
          signal: AbortSignal.timeout(8_000),
        })
        const cookie = login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie') ?? ''
        if (!login.ok || !cookie) return { ok: false as const, error: `instance login failed: HTTP ${login.status}` }
        headers.cookie = cookie.split(';')[0]!
      }
      const res = await fetch(`${base}/api/opencode/compatibility`, { headers, signal: AbortSignal.timeout(10_000) })
      if (!res.ok) return { ok: false as const, error: `compatibility endpoint HTTP ${res.status}` }
      return judgeEngineCompat((await res.json()) as EngineCompatPayload)
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  }

  // ── public surface ──────────────────────────────────────────────────────────

  const manager: RemoteInstanceManager = {
    async plan(id) {
      const instance = need(id)
      const target = `${instance.user ? `${instance.user}@` : ''}${instance.host}:${instance.port}`
      const actions: string[] = []
      const url = instanceUrl(instance.localPort)
      // Disabled instances are neither probed nor read from (enabled=false and
      // the actionable advice stay consistent).
      if (instance.enabled === false) {
        return { id, target, reachable: false, sshError: `the instance is disabled — run ocrc remote set ${id} --enabled true first, then check`, engineCandidates: [], actions, url }
      }
      setState(id, 'checking')
      const env = await probeEnv(instance)
      if (!env) {
        setState(id, 'error', 'cannot reach the remote machine')
        const how = instance.sshAuth === 'password' ? 'password login' : 'key login with no prompt'
        return { id, target, reachable: false, sshError: `login to ${target} failed (${how})`, engineCandidates: [], actions, url }
      }
      rt(id).inspected = env

      const engineCmd = await ssh(instance, buildEngineProbeCommand(instance.enginePath ? [instance.enginePath] : DEFAULT_ENGINE_CANDIDATES), 45_000)
      const candidates = parseEngineProbe(engineCmd.stdout)
      const pick = await resolveEngine(instance)
      if (pick.ok) rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version }

      const runtimeProbe = await ssh(instance, buildRuntimeProbeCommand(), 25_000)
      const runtimeRaw = runtimeProbe.stdout.trim().split('\n').pop() ?? ''
      const runtime = runtimeRaw && runtimeRaw !== 'MISSING' ? runtimeRaw : undefined
      rt(id).runtimeVersion = runtime

      const appProbe = await ssh(instance, buildAppProbeCommand(instance.appVersion), 45_000)
      const appRaw = appProbe.stdout.trim().split('\n').pop() ?? ''
      const app = appRaw && appRaw !== 'MISSING' ? appRaw : undefined
      rt(id).appVersion = app

      // Terminal availability (node-pty's GLIBCXX dependency) is stated in the
      // plan so the user learns before clicking the terminal. Only probe an
      // **installed app tree**: probing a not-yet-pushed version yields only a
      // misleading "Cannot find module …/<version>/…/pty.node" (the peer may
      // hold only the old version while the target is not pushed yet); the
      // install step is already stated by provisionActions, so drop that noise.
      if (app) {
        const termProbe = await ssh(instance, buildTerminalProbeCommand(instance.appVersion), 25_000)
        const terminal = parseTerminalProbe(termProbe.stdout)
        rt(id).terminal = terminal.ok ? { ok: true } : { ok: false, reason: terminal.reason }
      }

      // The "what will happen" list is a pure function of what the peer already
      // has, so the push path and the reuse path can never describe the same
      // peer differently.
      // Engine pin and its source: the derived value (desktop/PATH/fallback)
      // outranks the record — the record is the fact of the last deployment,
      // not a desired pin; apply deploys with the derived value and writes it
      // back. plan has no CLI flags, so it uses first-level derivation; the
      // source is written inline so it is visible what the default follows, and
      // a record deviation is announced in advance.
      const derivedPin = resolveEnginePinWithSource()
      const recordPin = instance.engineVersion?.trim() || undefined
      const enginePinNote = recordPin && recordPin !== derivedPin.version
        ? { pin: derivedPin.version, note: `${enginePinSourceNote(derivedPin.source)}; the previous deployment record ${recordPin} will be superseded and written back` }
        : { pin: derivedPin.version, note: enginePinSourceNote(derivedPin.source) }
      actions.push(...provisionActions({
        provision: instance.provision,
        runtime,
        app,
        targetAppVersion: instance.appVersion,
        engineOk: pick.ok,
        engineError: pick.ok ? undefined : pick.error,
        enginePin: enginePinNote.pin,
        engineSourceNote: enginePinNote.note,
      }))
      if (!pick.ok) {
        // When the derived version ≠ the verified baseline, state the legacy
        // tier's compatibility cost early (heard at planning, not at apply).
        // The record no longer grants exemption: deployment uses the derived
        // value, and an old record does not govern what gets installed now.
        const hint = engineGlibcHintLine(enginePinNote.pin, appPackTierForGlibc(env.glibc))
        if (hint) actions.push(hint)
      }
      const term = rt(id).terminal
      if (term && term.ok === false) {
        actions.push(`note: the terminal is temporarily unavailable (${term.reason ?? 'unknown reason'}) — the rest of the instance is unaffected`)
      }
      if (pick.ok) {
        actions.push(`start instance: OpenChamber listening on ${instance.bind === 'lan' ? '0.0.0.0' : '127.0.0.1'}:${instance.instancePort} (OpenCode ${pick.candidate.path} → ${pick.candidate.version})`)
      } else if (instance.provision !== 'reuse') {
        // The reuse path writes nothing to the remote machine, so it must not
        // promise "install OpenCode before starting" — the absence is already
        // stated by provisionActions' FAIL line; only the push path gets the
        // install step here.
        actions.push(`install OpenCode before starting the instance: opencode ${enginePinNote.pin} (${enginePinNote.note}) → ~/.ocrc/remote/engine/opencode (any existing v1 on the remote machine is left untouched)`)
      }
      actions.push(`create forward: local 127.0.0.1:${instance.localPort} → remote machine 127.0.0.1:${instance.instancePort} (open ${url})`)
      // bind=lan is an explicit opt-in exposure surface: the plan must state the
      // cost together with the addresses in one breath.
      if (instance.bind === 'lan') {
        const ips = env.ips?.length ? env.ips : []
        const lanHint = ips.length
          ? ips.map((ip) => `http://${ip}:${instance.instancePort}`).join(' / ')
          : `http://<remote machine IP>:${instance.instancePort}`
        actions.push(`note: the instance binds 0.0.0.0 and is exposed to the LAN at ${lanHint} — the UI password is the only gate (no TLS); whichever address a link is generated for is the one the firewall opens (port ${instance.instancePort}/tcp)`)
      }
      // `auto` must show what it picked, and the probe costs an ssh round
      // trip we can afford here (this is the "look before you leap" step).
      const egress = await egressFor(instance)
      actions.push(`network mode: ${egress.relay ? 'via the control side\'s relay' : 'direct'} (${egress.reason})`)
      // A busy instance port is the failure the user can still fix here.
      const portOut = await ssh(instance, buildPeerPortProbeCommand(instance.appVersion, instance.instancePort), 20_000)
      const peerPort = parsePortProbe(portOut.stdout)
      if (peerPort === 'open') actions.push(`note: instance port ${instance.instancePort} is already taken on the remote machine — pick another instance port, or confirm it is the previous instance (start will reuse it)`)
      if (peerPort === 'unknown') actions.push(`instance port ${instance.instancePort}: the remote machine has neither our runtime nor ss/netstat; occupancy cannot be determined (it will be known at start)`)
      // The live version of the running instance: read once through the local
      // forward when it is alive (read-only HTTP). A pin/liveness mismatch is a
      // truth the panel must state twice, not something to smooth over here.
      const live = await probeThroughForward(instance).catch(() => ({ ok: false as const, error: 'forward not up' }))
      noteLiveApp(id, live.ok ? live.version : undefined)
      // Credential drift and channel-latest are both truths a "check" should
      // bring back: one ssh fingerprint, verdict into the cache and the store
      // (status/panel badges read it later with no ssh). plan's credential line
      // is labeled "measured this check" in the UI — so bust the 5-minute TTL
      // here, otherwise within 5 minutes the old cache contradicts the wording.
      const auth = await authSyncFor(instance, { bust: true })
      // After a check the badge must not fall back to "not checked": if it was
      // checked, state the checked verdict (online state is kept — a live
      // tunnel is the stronger truth).
      if (rt(id).state !== 'online') setState(id, 'offline', 'checked (not started)')
      const latest = await latestPublishedPack()
      return {
        id, target, reachable: true, inspected: env, runtime, app,
        liveApp: live.ok ? live.version : undefined,
        auth,
        latestPack: latest.ok ? { version: latest.pack.version } : { error: latest.error },
        engine: pick.ok ? { path: pick.candidate.path, version: pick.candidate.version } : undefined,
        engineError: pick.ok ? undefined : pick.error,
        engineCandidates: candidates,
        actions,
        url,
        instancePort: instance.instancePort,
        egress: { mode: instance.egress ?? EGRESS_DEFAULT, relay: egress.relay, reason: egress.reason, probe: egress.probe },
        provision: instance.provision ?? 'push',
        bind: instance.bind ?? 'loopback',
        tier: appPackTierForGlibc(env.glibc),
        peerPort,
      }
    },

    /**
     * Upgrade target = the latest pack published on the release channel (a
     * release with the full asset set of `app-pack.yml`), never a build-time
     * constant — constants rot inside old extensions; the channel does not.
     * `to` pins explicitly. Three honest gates: channel unreadable is said,
     * missing target pack is said, same-version is said; failing any gate
     * writes nothing to the remote machine.
     */
    async upgrade(id, upgradeOpts = {}) {
      const instance = need(id)
      const from = instance.appVersion
      if (instance.enabled === false) return { ok: false, changed: false, from, to: upgradeOpts.to?.trim() ?? '', detail: `the instance is disabled — run ocrc remote set ${id} --enabled true first, then upgrade` }
      let run: Exclude<UpgradeRun, { kind: 'refuse' | 'noop' }>
      let engineLatest: LatestEngineResult
      let engineOnlyMode = false
      if (upgradeOpts.engineOnly === true) {
        if (upgradeOpts.to?.trim()) {
          return { ok: false, changed: false, from, to: '', detail: 'engineOnly upgrade cannot be combined with an explicit target version — writing nothing' }
        }
        if (upgradeOpts.keepOld === true) {
          return { ok: false, changed: false, from, to: from, detail: 'engineOnly upgrade cannot be combined with keepOld — writing nothing' }
        }
        const latest = await latestPublishedPack({ bust: true })
        if (!latest.ok) {
          return { ok: false, changed: false, from, to: from, detail: `cannot verify the channel's latest OpenChamber pack (${latest.error}) — writing nothing` }
        }
        if (latest.pack.version !== from) {
          return { ok: false, changed: false, from, to: from, detail: `OpenChamber channel latest is ${latest.pack.version}, but this record is pinned to ${from} — upgrade OpenChamber instead; writing nothing` }
        }
        engineLatest = await latestEngineVersion({ bust: true })
        if (!engineLatest.ok) {
          return { ok: false, changed: false, from, to: from, detail: `cannot read the latest OpenCode version (${engineLatest.error}) — writing nothing` }
        }
        const decision = decideUpgrade({ from, to: from })
        if (decision.action === 'refuse') {
          return { ok: false, changed: false, from, to: decision.to, detail: decision.detail }
        }
        if (!instance.engineVersion) {
          return { ok: false, changed: false, from, to: from, detail: 'remote OpenCode version is not recorded in the store pin — run "Check updates" or a full upgrade instead; writing nothing' }
        }
        const planned = planUpgradeRun({
          decision,
          engineCurrent: instance.engineVersion,
          enginePin: resolveEnginePin(),
          engineLatest: engineLatest.version,
        })
        if (planned.kind === 'refuse') {
          return { ok: false, changed: false, from, to: planned.to, detail: planned.detail }
        }
        if (planned.kind === 'noop') {
          return {
            ok: false,
            changed: false,
            from,
            to: from,
            detail: `OpenCode is already at channel latest (${engineLatest.version}) per the store pin (${instance.engineVersion}); if the remote machine reports an older version, run "Check updates" to reconcile the record`,
          }
        }
        if (planned.kind !== 'engine-only') {
          return { ok: false, changed: false, from, to: from, detail: `engineOnly upgrade resolved unexpected kind ${planned.kind} — writing nothing` }
        }
        engineOnlyMode = true
        run = planned
        pushLog(id, `engine-only upgrade: ${instance.engineVersion} → ${run.engineTo}`)
      } else {
        const explicit = upgradeOpts.to?.trim()
        const latest = explicit ? undefined : await latestPublishedPack()
        const decision = decideUpgrade({
          from,
          to: explicit,
          latest: latest ? (latest.ok ? { version: latest.pack.version } : { error: latest.error }) : undefined,
        })
        if (decision.action === 'refuse') {
          return { ok: false, changed: false, from, to: decision.to, detail: decision.detail }
        }
        // The engine follows the channel too (nobody should hand-edit a pin per
        // upgrade). Target = max(installed/effective pin, npm channel latest),
        // **upgrade-only, never downgrade**; after install the instance's own
        // compatibility endpoint (the up engine gate) judges whether this engine
        // suits this app. An app no-op does not short-circuit engine follow-up:
        // when the app is latest but the engine lags, install just the engine and
        // restart to load it.
        engineLatest = await latestEngineVersion()
        const planned = planUpgradeRun({
          decision,
          engineCurrent: instance.engineVersion,
          enginePin: resolveEnginePin(),
          engineLatest: engineLatest.ok ? engineLatest.version : undefined,
        })
        if (planned.kind === 'refuse' || planned.kind === 'noop') {
          return { ok: planned.kind === 'noop', changed: false, from, to: planned.to, detail: planned.detail }
        }
        run = planned
      }
      const to = run.to
      if (run.kind !== 'engine-only' && !(await packReleaseAvailable(to))) {
        return { ok: false, changed: false, from, to, detail: `the pack for ${to} is not published yet (ocrc-openchamber-pack-${to} missing or incomplete) — writing nothing` }
      }
      // "Online before the upgrade" cannot be judged from this process's memory
      // table alone: the CLI is a one-shot process (rt is always unknown); the
      // panel service is long-lived but the instance may have been started by
      // someone else. A real ssh health measurement is what counts.
      const wasOnline = rt(id).state === 'online' || (await remoteHealth(instance).catch(() => '000')) === '200'
      if (!engineOnlyMode && (run.kind === 'engine-only' || run.kind === 'app+engine')) {
        pushLog(id, `engine follows the channel: ${instance.engineVersion ?? '(unset)'} → ${run.engineTo}${engineLatest.ok ? '' : ' (channel probe failed; keeping the effective pin)'}`)
      }
      if (run.kind === 'app' || run.kind === 'app+engine') {
        pushLog(id, `upgrade: ${from} → ${to} (old version slots cleaned automatically on success; --keep-old keeps them)`)
        opts.store.update(id, { appVersion: to })
      } else if (!engineOnlyMode) {
        pushLog(id, `OpenChamber is already ${to} — installing only the engine, not reinstalling the app`)
      }
      // engine-only/app+engine carry the channel target; app (engine already
      // latest) explicitly continues the installed pin.
      const engineTo = 'engineTo' in run ? run.engineTo : instance.engineVersion
      // The upgrade's transfers must be as visible as an install's: both hooks
      // ride the delegation (the apply call used to drop them, leaving the
      // longest transfers silent to step events and byte progress alike).
      const result = await manager.apply(id, {
        force: false,
        engineVersion: engineTo,
        ...(upgradeOpts.onStep ? { onStep: upgradeOpts.onStep } : {}),
        ...(upgradeOpts.onProgress ? { onProgress: upgradeOpts.onProgress } : {}),
      })
      if (!result.ok) return { ...result, changed: false, from, to }
      // The sweep runs only on the success path: old version slots may be
      // deleted only after the health check passes; on failure the old slots
      // remain and rollback is the way back. A sweep failure does not overturn
      // the upgrade verdict — manual `ocrc remote prune <id>` can always catch up.
      const sweep = async (): Promise<string> => {
        if (run.kind === 'engine-only') {
          return '; OpenChamber unchanged (old version slots untouched)'
        }
        if (upgradeOpts.keepOld) {
          pushLog(id, '--keep-old: keeping old version slots (rollback / prune still available)')
          return '; old version slots kept per --keep-old'
        }
        const clean = await manager.prune(id).catch((err: unknown) => ({ ok: false, detail: (err as Error).message }))
        return clean.ok ? `; sweep: ${clean.detail}` : `; sweep failed (${clean.detail}) — run ocrc remote prune ${id} manually`
      }
      if (wasOnline) {
        // Online before the upgrade → must restart to load the new version;
        // "online but running the old version" would be a lie. up's waitHealthy
        // is the health check here — **no step deletes old version slots before
        // it passes** (apps are per-version directories; the push only writes
        // the new version's directory), so on failure the old version is still
        // there; say the rollback path out loud instead of quietly pretending
        // the upgrade succeeded.
        pushLog(id, 'instance was online — restarting to load the new version')
        await manager.down(id).catch(() => { /* even if stop fails, try to start it back */ })
        const restarted = await manager.up(id, { healthTimeoutMs: upgradeOpts.healthTimeoutMs })
        if (!restarted.ok) {
          const hint = ` — health check failed; the old version is still in place: run ocrc remote rollback ${id} to go back to ${from}`
          return { ok: false, changed: true, from, to, detail: `${result.detail}; restart load: ${restarted.detail}${hint}` }
        }
        const cleanNote = await sweep()
        return { ok: true, changed: true, from, to, detail: `${result.detail}; restart load: ${restarted.detail}${cleanNote}` }
      }
      const cleanNote = await sweep()
      return { ...result, changed: true, from, to, detail: `${result.detail}${cleanNote}` }
    },

    /**
     * The rollback half of "upgrade keeps the old version + a rollback command
     * (mutual exclusion resolved)". The slot mechanism is the status quo (each
     * app version occupies its own `~/.ocrc/remote/openchamber/<version>`
     * directory and upgrade never deletes old ones); this only consumes it:
     * list slots, pick the highest version strictly below the current pin,
     * verify that tree reports its own version, flip the pin back; an instance
     * that was online before the upgrade restarts to load it and runs the
     * health check (the same down→up as upgrade's restart). With no old version
     * or an incomplete slot it fails clearly — **no action** (pin and peer
     * files untouched).
     */
    async rollback(id, rbOpts = {}) {
      const instance = need(id)
      const from = instance.appVersion
      // Disabled is a configuration fact — rollback refuses up front too: no
      // ssh, no pin change, no stopping a running instance (up's disabled gate
      // must not interrupt rollback's down→up halfway).
      if (instance.enabled === false) {
        return { ok: false, changed: false, from, detail: `the instance is disabled — run ocrc remote set ${id} --enabled true first, then roll back` }
      }
      const ls = await ssh(instance, buildListAppSlotsCommand(), 20_000)
      const slots = parseAppSlots(ls.stdout)
      const target = pickRollbackTarget(slots, from)
      if (!target) {
        const detail = `no rollback target: the old version directories the remote machine kept (openchamber/) = ${slots.length ? slots.join(', ') : '(empty)'}, current pin ${from} — nothing was touched`
        pushLog(id, detail)
        return { ok: false, changed: false, from, detail }
      }
      // A slot counts only if it reports its own version: empty/half-written
      // directories are not rollback targets.
      // (Uses this process's ssh seam, not the push module's probeRemoteApp —
      // that one does not go through the bridge's ssh.)
      const probe = await ssh(instance, buildAppProbeCommand(target), 60_000)
      const probed = (probe.stdout ?? '').trim().split('\n')[0] ?? ''
      if (probed !== target) {
        const detail = `the retained old version directory openchamber/${target} is incomplete (probe ${probed || 'MISSING'}) — nothing was touched; to reinstall run ocrc remote apply <id>`
        pushLog(id, detail)
        return { ok: false, changed: false, from, detail }
      }
      // "Online before rollback" uses the same yardstick as upgrade: the
      // in-memory table plus a real ssh measurement.
      const wasOnline = rt(id).state === 'online' || (await remoteHealth(instance).catch(() => '000')) === '200'
      opts.store.update(id, { appVersion: target })
      pushLog(id, `rollback: ${from} → ${target} (old version directory openchamber/${target}; ${from}'s directory kept as-is)`)
      if (!wasOnline) {
        setState(id, 'offline', `rolled back to ${target} (instance was not running; not restarted)`)
        return { ok: true, changed: true, from, to: target, detail: `pin returned to ${target} (instance not running, no restart; next up loads ${target})` }
      }
      // Online → stop the old process, restart from the retained slot + health
      // check (up's waitHealthy).
      pushLog(id, 'instance was online — restarting to load the rolled-back version')
      await manager.down(id).catch(() => { /* even if stop fails, try to start it back */ })
      const restarted = await manager.up(id, { healthTimeoutMs: rbOpts.healthTimeoutMs })
      return {
        ok: restarted.ok,
        changed: true,
        from,
        to: target,
        detail: `rolled back ${from} → ${target}; restart load: ${restarted.detail}`,
      }
    },

    /**
     * The sweep half of the upgrade plan (realizing "only the current version
     * remains"): clears retained old version slots after the upgrade has passed
     * acceptance. Only version-shaped slots (the closed set from
     * `parseAppSlots`) are deleted; the running version itself and its
     * `.ocrc-bak` repair backup are always kept, and unrecognized names are
     * never touched; `--dry-run` only reports, deleting not a single byte.
     */
    async prune(id, pruneOpts = {}) {
      const instance = need(id)
      const ls = await ssh(instance, buildListAppSlotsCommand(), 20_000)
      const slots = parseAppSlots(ls.stdout)
      const victims = pruneVictims(slots, instance.appVersion)
      const kept = slots.filter((s) => !victims.includes(s))
      if (!victims.length) {
        const detail = `no old version directories to clear (openchamber/ holds only: ${kept.join(', ') || 'nothing'})`
        pushLog(id, detail)
        return { ok: true, removed: [], wouldRemove: [], kept, detail }
      }
      if (pruneOpts.dryRun) {
        const detail = `--dry-run: would delete ${victims.join(', ')}; keeping ${kept.join(', ')} (the running version ${instance.appVersion} is untouched) — nothing was deleted`
        pushLog(id, detail)
        // `removed` stays empty (nothing was deleted); the deletion plan lives
        // in `wouldRemove` — the popups itemize the consent from this field.
        return { ok: true, removed: [], wouldRemove: [...victims], kept, dryRun: true, detail }
      }
      const r = await ssh(instance, buildPruneAppSlotsCommand(victims), 60_000)
      if (r.code !== 0) {
        const detail = `failed to clear old version directories: ${cleanSshNoise(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}`}`
        pushLog(id, detail)
        return { ok: false, removed: [], wouldRemove: [], kept, detail }
      }
      const removed = victims.filter((v) => r.stdout.includes(`pruned: ${v}`))
      const detail = `cleared ${removed.join(', ')}; kept ${kept.join(', ')} (running version ${instance.appVersion} untouched)`
      pushLog(id, detail)
      return { ok: true, removed, wouldRemove: [...removed], kept, detail }
    },

    async apply(id, applyOpts = {}) {
      const instance = need(id)
      if (instance.enabled === false) return { ok: false, detail: `the instance is disabled — run ocrc remote set ${id} --enabled true first, then install` }
      // Reuse path: push no bytes, only check and pin the engine. Uses the same
      // probe commands, so "checks pass" and "what a push would do" say the same
      // thing — not two judgments.
      if (instance.provision === 'reuse' && !applyOpts.force) {
        setState(id, 'provisioning', 'reuse installed: check only, writes nothing to the remote machine')
        // Reuse-install fires the same step keys the push path uses — the three
        // packages are checked one by one, and the panel renders "check" faces
        // for them (mode comes from the record, a fact the service already has).
        applyOpts.onStep?.('runtime', 'start')
        const runtime = (await ssh(instance, buildRuntimeProbeCommand(), 25_000)).stdout.trim().split('\n').pop() ?? 'MISSING'
        applyOpts.onStep?.('runtime', runtime === 'MISSING' ? 'failed' : 'done')
        applyOpts.onStep?.('app', 'start')
        const appRaw = (await ssh(instance, buildAppProbeCommand(instance.appVersion), 45_000)).stdout.trim().split('\n').pop() ?? ''
        applyOpts.onStep?.('app', 'done')
        applyOpts.onStep?.('engine', 'start')
        const pick = await resolveEngine(instance)
        if (!pick.ok) applyOpts.onStep?.('engine', 'failed')
        const detail = `reuse installed: runtime ${runtime === 'MISSING' ? 'missing' : runtime}; OpenChamber ${appRaw === instance.appVersion ? instance.appVersion : `mismatch (${appRaw || 'missing'})`}; OpenCode ${pick.ok ? `${pick.candidate.version} @ ${pick.candidate.path}` : 'no acceptable version (a v2 engine is required)'}`
        pushLog(id, detail)
        if (runtime === 'MISSING' || appRaw !== instance.appVersion || !pick.ok) {
          if (appRaw !== instance.appVersion) applyOpts.onStep?.('app', 'failed')
          else if (!pick.ok) applyOpts.onStep?.('engine', 'failed')
          setState(id, 'error', 'reuse-installed check did not pass')
          return { ok: false, detail: `${detail} — reuse-installed writes no bytes; switch to push-install or install ${instance.appVersion} on the remote machine first` }
        }
        applyOpts.onStep?.('engine', 'done')
        if (pick.ok) {
          opts.store.update(id, { enginePath: pick.candidate.path, engineVersion: pick.candidate.version })
          rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version }
        }
        setState(id, 'offline', 'reuse-installed check passed (not started)')
        const components = await installComponentsIfRequested(instance, applyOpts)
        if (components) {
          const full = `${detail}; components: ${components.details.join('; ')}`
          setState(id, components.ok ? 'offline' : 'error', components.ok ? 'reuse check + component install done (not started)' : 'component install did not fully pass')
          return { ok: components.ok, detail: full }
        }
        return { ok: true, detail }
      }
      // The pack tier follows the target's glibc, not the control host's:
      // EL7 gets the legacy tier (rebuilt node-pty), modern hosts get the
      // modern tier. An explicit tier wins (tests / forced packs).
      applyOpts.onStep?.('probe', 'start')
      const inspected = await probeEnv(instance)
      const tier: AppPackTier = applyOpts.tier ?? appPackTierForGlibc(inspected?.glibc)
      applyOpts.onStep?.('probe', 'done')
      pushLog(id, `OpenChamber pack compatibility tier: ${tier}${inspected?.glibc ? ` (remote machine glibc ${inspected.glibc})` : ''}`)
      applyOpts.onLog?.(`OpenChamber pack compatibility tier: ${tier}${inspected?.glibc ? ` (remote machine glibc ${inspected.glibc})` : ''}`)
      const ourEngine = `${instancePaths('x').engineDir}/opencode`
      // A foreign pin (explicit --engine-path) is asserted, never replaced; the
      // default path deploys **our own** pinned v2 into our namespace, which is
      // what makes a controlled host with only a v1 usable at all.
      const foreignPin = instance.enginePath && instance.enginePath !== ourEngine ? instance.enginePath : undefined
      // Engine pin resolution (provision/apply chain): an explicit name
      // (--engine-version) wins; without one the **derived** value (the control
      // machine's follow chain) outranks the record — the record's engineVersion
      // is "the fact of the last deployment", not a desired pin. Previously a
      // stale record outranked derivation while provision wrote the resolution
      // back into the record, self-perpetuating: an explicit fix
      // (apply --engine-version X) was silently rolled back by the next
      // override-free apply/up (observed in the field). A foreignPin (explicit
      // --engine-path) goes through the assert gate, not this resolution. After
      // provisioning, the **actually deployed** version is still written back to
      // the record (store.update below — existing behavior kept).
      const cliPin = applyOpts.engineVersion?.trim() || undefined
      const derived = !cliPin && !foreignPin ? resolveEnginePinWithSource() : undefined
      const recordPin = derived ? instance.engineVersion?.trim() || undefined : undefined
      if (foreignPin) {
        setState(id, 'provisioning', 'verifying the pinned OpenCode')
        applyOpts.onStep?.('engine', 'start')
        const pick = await resolveEngine(instance)
        if (!pick.ok) {
          applyOpts.onStep?.('engine', 'failed')
          setState(id, 'error', 'OpenCode version does not meet the requirement (v2 required)')
          return { ok: false, detail: `${pick.error} (OpenCode v2 required; will not fall back to v1)` }
        }
        applyOpts.onStep?.('engine', 'done')
        rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version }
      } else {
        setState(id, 'provisioning', 'pushing runtime / OpenCode / OpenChamber')
        // Engine version provenance is visible: CLI-named / derived each state
        // their own source; the derived scenario's "engine version X
        // (following…)" detail line is printed by ensureEngineBinary (only the
        // CLI name + record-deviation note + glibc hint are added here, so the
        // same line is not printed twice).
        const sayPin = (line: string) => { pushLog(id, line); applyOpts.onLog?.(line) }
        if (cliPin) sayPin(`engine version ${cliPin} (--engine-version explicitly given)`)
        else if (derived) {
          sayPin(enginePinLine(derived.version, derived.source))
          if (recordPin && recordPin !== derived.version) {
            sayPin(`the previous deployment record was ${recordPin}, which differs from this derivation — the derivation wins; the record is written back afterwards`)
          }
        }
        // The glibc hint attaches only to the **derived** version: an explicit
        // name is a decision the user already made.
        const hint = derived ? engineGlibcHintLine(derived.version, tier) : undefined
        if (hint) sayPin(hint)
      }
      const result = await provisionOffline(instance, instance.appVersion, {
        force: applyOpts.force,
        skipEngine: !!foreignPin,
        // Explicit name wins; without one use the derived value (the control
        // machine's follow chain) — a stale record no longer outranks derivation
        // (with foreignPin, skipEngine is set and this value is not used to
        // install anyway).
        engineVersion: cliPin ?? derived?.version ?? instance.engineVersion,
        guard: applyOpts.guard,
        trace: applyOpts.trace,
        tier,
        onLog: (line) => { pushLog(id, line); applyOpts.onLog?.(line) },
        onStep: applyOpts.onStep,
        onProgress: applyOpts.onProgress,
      })
      const enginePath = (result.engine as { path?: string }).path ?? ourEngine
      if (result.engine.ok && !foreignPin) {
        // Pin what we deployed: every later start uses this exact path, never PATH.
        opts.store.update(id, { enginePath, engineVersion: result.engine.version })
        rt(id).engine = { path: enginePath, version: result.engine.version ?? '' }
      }
      if (result.runtime.ok) rt(id).runtimeVersion = result.runtime.detail.replace(/^pushed |^already in place /, '')
      if (result.app.ok) rt(id).appVersion = instance.appVersion
      const parts = `runtime: ${result.runtime.detail}; OpenCode: ${result.engine.detail}; OpenChamber: ${result.app.detail}`
      if (!result.ok) {
        setState(id, 'error', parts)
        return { ok: false, detail: parts }
      }
      // Component install is a step only when an explicit list was given (the
      // config-derived sources may legitimately resolve to nothing — firing a
      // step for a maybe-empty pass would be a made-up tick).
      const componentsRequested = (applyOpts.components?.length ?? 0) > 0
      if (componentsRequested) applyOpts.onStep?.('components', 'start')
      const components = await installComponentsIfRequested(instance, applyOpts)
      if (componentsRequested) applyOpts.onStep?.('components', components && !components.ok ? 'failed' : 'done')
      const full = components ? `${parts}; components: ${components.details.join('; ')}` : parts
      setState(id, components && !components.ok ? 'error' : 'offline', components && !components.ok ? 'component install did not fully pass' : 'install complete (not started)')
      return { ok: components ? components.ok : true, detail: full }
    },

    async up(id, upOpts: { guard?: boolean; healthTimeoutMs?: number; noProvision?: boolean; yes?: boolean; confirm?: (actions: readonly string[]) => boolean | Promise<boolean> } = {}) {
      const instance = need(id)
      if (instance.enabled === false) return { ok: false, detail: `the instance is disabled — run ocrc remote set ${id} --enabled true first, then start` }
      setState(id, 'starting')
      if (externalTunnel) startExternalMonitor(id)
      let live = opts.store.get(id) ?? instance
      let pick = await resolveEngine(live)
      if ((await remoteHealth(live)) !== '200') {
        // ── Pre-start provisioning ─────────────────────────────────────────
        // After `add` on a brand-new machine, `up` must work directly: when the
        // instance is not running, check the spare parts first — runtime /
        // target OpenChamber / engine v2 gate. The field-observed failure shape
        // was exactly runtime and engine present but the app slot not
        // installed, with the old path force-starting anyway → instance.log
        // `Error: Cannot find module '…/cli.js'`.
        const runtimeRaw = (await ssh(live, buildRuntimeProbeCommand(), 25_000)).stdout.trim().split('\n').pop() ?? 'MISSING'
        const runtimeMissing = runtimeRaw === 'MISSING'
        const appRaw = runtimeMissing ? '' : (await ssh(live, buildAppProbeCommand(live.appVersion), 45_000)).stdout.trim().split('\n').pop() ?? ''
        const appMissing = appRaw !== live.appVersion
        if ((!pick.ok || runtimeMissing || appMissing) && live.provision !== 'reuse') {
          if (upOpts.noProvision === true) {
            // Start-only: let a missing part fail the start on its real error;
            // do not block here.
            pushLog(id, '--no-provision: skipping auto provisioning, starting directly')
          } else {
            // The consent card must also show the engine pin and its source
            // (the same resolution as apply: derived > record; the record is a
            // fact, not a wish).
            const upDerived = resolveEnginePinWithSource()
            const upRecord = live.engineVersion?.trim()
            const upPin = upRecord && upRecord !== upDerived.version
              ? { pin: upDerived.version, note: `${enginePinSourceNote(upDerived.source)}; the previous deployment record ${upRecord} will be superseded and written back` }
              : { pin: upDerived.version, note: enginePinSourceNote(upDerived.source) }
            const actions = provisionActions({
              provision: live.provision,
              runtime: runtimeMissing ? undefined : runtimeRaw,
              app: appMissing ? undefined : appRaw,
              targetAppVersion: live.appVersion,
              engineOk: pick.ok,
              engineError: pick.ok ? undefined : pick.error,
              enginePin: upPin.pin,
              engineSourceNote: upPin.note,
            })
            const missing = [
              runtimeMissing ? 'runtime' : '',
              appMissing ? `OpenChamber ${live.appVersion}` : '',
              pick.ok ? '' : 'OpenCode engine',
            ].filter(Boolean).join(' + ')
            // The consent gate keeps bootstrap's three states: --yes proceeds
            // directly; the confirm gate goes to the caller (an interactive
            // terminal prints the action list and asks); with neither =
            // non-interactive and unauthorized → needsConsent (CLI exit code 2;
            // the panel walks the user into "install" first).
            if (!upOpts.yes && !upOpts.confirm) {
              const detail = `pre-start conditions are not met (missing ${missing}) — ${missing} would be pushed to the remote machine; pass --yes to proceed (or --dry-run to preview)`
              setState(id, 'error', detail)
              return { ok: false, needsConsent: true, actions, detail }
            }
            if (upOpts.confirm) {
              const go = await upOpts.confirm(actions)
              if (!go) {
                const detail = 'cancelled (nothing written to the remote machine)'
                setState(id, 'error', detail)
                return { ok: false, actions, detail }
              }
            }
            pushLog(id, `auto provisioning: missing ${missing} — taking the same push path as apply (the remote machine stays offline)`)
            const applied = await manager.apply(id, { guard: upOpts.guard, onLog: (line) => pushLog(id, line) })
            if (!applied.ok) {
              const detail = `auto provisioning failed: ${applied.detail}`
              setState(id, 'error', detail)
              return { ok: false, detail }
            }
            // apply already pinned the deployed engine into the store; re-run the
            // engine gate on the refreshed record, and the start below uses the
            // just-obtained real path.
            live = opts.store.get(id) ?? live
            pick = await resolveEngine(live)
          }
        }
        if (!pick.ok) {
          setState(id, 'error', 'OpenCode version does not meet the requirement (v2 required)')
          return { ok: false, detail: `${pick.error} (OpenCode v2 required; will not fall back to v1)` }
        }
        if (runtimeMissing) {
          setState(id, 'error', 'runtime missing')
          return { ok: false, detail: 'the remote machine has no runtime/app yet — run ocrc remote apply <id> first' }
        }
        // The relay must be up BEFORE the instance starts: the serve line hands the
        // engine a proxy URL, and a dead port there is a broken engine later.
        const relay = await ensureProxy(live)
        if (relay !== 'off') pushLog(live.id, `egress relay: ${relay}`)
        if (externalTunnel) ensureExternalRelay(live)
        const started = await startInstance(live, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs)
        if (!started.ok) {
          setState(id, 'error', started.detail)
          return started
        }
        pushLog(id, started.detail)
      } else {
        // The reuse path runs the engine gate too (the old implementation
        // blocked at function entry): when the egress policy disagrees a restart
        // is needed, and a restart needs the engine path — if pick is not ok,
        // refuse honestly instead of guessing a path.
        if (!pick.ok) {
          setState(id, 'error', 'OpenCode version does not meet the requirement (v2 required)')
          return { ok: false, detail: `${pick.error} (OpenCode v2 required; will not fall back to v1)` }
        }
        // A running instance carries the egress decision it was **started** with.
        // If the peer's connectivity changed since (which is the whole point of
        // probing), "reuse, don't restart" leaves it online-with-no-egress —
        // measured in the field when its internet was cut: the policy flipped to
        // relay, the instance still had zero proxy variables, and `up` reported
        // online anyway.
        const wantsRelay = (await egressFor(instance)).relay
        const running = await probeInstanceProxy(instance)
        const expected = wantsRelay ? relayProxyUrl(proxyConfig(instance).remotePort) : 'none'
        if (running === 'unknown') {
          pushLog(id, `instance already serving on :${instance.instancePort} (reused; the remote process's env is unreadable, so whether its network matches the policy is unknown)`)
        } else if (running === expected) {
          pushLog(id, `instance already serving on :${instance.instancePort} (reused, not restarted; egress ${running === 'none' ? 'direct' : running} matches the policy)`)
        } else {
          const why = wantsRelay ? 'the policy requires the control-side relay (the remote machine cannot reach the internet), but the instance was started in direct mode' : 'the policy is direct, but the instance is still on our relay'
          pushLog(id, `${why} — restarting the instance so its env catches up (now ${running}, expected ${expected})`)
          const stopped = await stopInstance(instance)
          if (!stopped.ok) {
            setState(id, 'error', stopped.detail)
            return stopped
          }
          const relay = await ensureProxy(instance)
          if (relay !== 'off') pushLog(instance.id, `egress relay: ${relay}`)
          if (externalTunnel) ensureExternalRelay(instance)
          const restarted = await startInstance(instance, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs)
          if (!restarted.ok) {
            setState(id, 'error', restarted.detail)
            return restarted
          }
          pushLog(id, `${restarted.detail} (restarted because the egress policy changed)`)
        }
      }
      // The relay is needed either way: a reused instance may have been started
      // without one and its engine would then have no egress.
      if (proxyConfig(instance).enabled) await ensureProxy(instance)
      if (externalTunnel) {
        ensureExternalRelay(instance)
        // The desktop shell owns the user's -L. Verify through a short-lived
        // forward, then hand off; do not bind the configured localPort here.
        const verified = await withTempForward(instance, async (temp) => {
          let probe = await probeThroughForward(temp)
          const deadline = Date.now() + 20_000
          while (!probe.ok && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1_000))
            probe = await probeThroughForward(temp)
          }
          if (!probe.ok) return { ok: false as const, detail: `instance started but the forward liveness probe failed: ${probe.error}` }
          const compat = await withCompatRetry(() => probeEngineCompat(temp))
          if (!compat.ok) return { ok: false as const, detail: `instance is running but its OpenCode version does not meet the requirement: ${compat.error}` }
          return { ok: true as const, version: probe.version, compat }
        }).catch((err: unknown) => ({ ok: false as const, detail: (err as Error).message }))
        if (!verified.ok) {
          setState(id, 'error', verified.detail)
          return { ok: false, detail: verified.detail }
        }
        const r = rt(id)
        r.forwardAttempts = 0
        r.engine = { path: verified.compat.binary, version: verified.compat.version }
        noteLiveApp(id, verified.version)
        setState(id, 'online', `OpenChamber ${verified.version} (OpenCode ${verified.compat.version} @ ${verified.compat.binary}; forward held by the desktop app)`)
        return { ok: true, detail: `the remote instance is online; the forward is held by the desktop app (${instanceUrl(instance.localPort)}; OpenChamber ${verified.version}, OpenCode ${verified.compat.version} @ ${verified.compat.binary})` }
      }
      // A tunnel from an earlier CLI run is invisible to this process. Reuse it
      // only when it carries the -R relay too; otherwise say so instead of
      // letting ssh die on a busy port (or silently stealing the port).
      if (await isListening(instance.localPort)) {
        const relayLive = proxyConfig(instance).enabled
          ? (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 20_000)).stdout.trim().endsWith('open')
          : true
        if (relayLive) {
          pushLog(id, `local ${instance.localPort} is already listening and carries the -R relay — reusing that tunnel`)
        } else {
          const detail = `local 127.0.0.1:${instance.localPort} is already taken, but it carries no -R egress forward (most likely a tunnel left by an earlier command) — stop it first, then run up`
          setState(id, 'error', detail)
          return { ok: false, detail }
        }
      }
      ensureForward(instance)
      // Through-the-tunnel verification: this is the URL the user opens.
      const deadline = Date.now() + 20_000
      let probe = await probeThroughForward(instance)
      while (!probe.ok && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1_000))
        probe = await probeThroughForward(instance)
      }
      if (!probe.ok) {
        setState(id, 'error', `forward liveness probe failed: ${probe.error}`)
        return { ok: false, detail: `instance started but the forward liveness probe failed: ${probe.error}` }
      }
      // The instance itself says which engine it is using — that is the evidence
      // for "the engine is v2", not us "asking it to be v2". Especially
      // important when reusing an existing instance. Transient answers from an
      // unsettled handshake are absorbed by withCompatRetry's retry window.
      const compat = await withCompatRetry(() => probeEngineCompat(instance))
      if (!compat.ok) {
        setState(id, 'error', `OpenCode version does not meet the requirement: ${compat.error}`)
        return { ok: false, detail: `instance is running but its OpenCode version does not meet the requirement: ${compat.error}` }
      }
      const r = rt(id)
      r.forwardAttempts = 0
      r.engine = { path: compat.binary, version: compat.version }
      noteLiveApp(id, probe.version)
      setState(id, 'online', `OpenChamber ${probe.version} (OpenCode ${compat.version} @ ${compat.binary})`)
      return { ok: true, detail: `online ${instanceUrl(instance.localPort)} (OpenChamber ${probe.version}, OpenCode ${compat.version} @ ${compat.binary})` }
    },

    async down(id) {
      const instance = need(id)
      const r = rt(id)
      r.stopping = true
      stopExternalMonitor(id)
      try {
        stopForward(id)
        stopPairForward(id)
        const stopped = await stopInstance(instance)
        setState(id, stopped.ok ? 'offline' : 'error', stopped.detail)
        return stopped
      } finally {
        r.stopping = false
      }
    },

async probe(id) {
      const instance = opts.store.get(id)
      if (!instance) return { online: false, detail: 'no such instance' }
      // enabled=false is a configuration fact and precedes any probing —
      // unprotected probe would let CLI/panel status keep probing and even run
      // the external branch's ensureExternalRelayAsync, writing rt.state back
      // to online, the opposite of "disabled (no auto probe/restore)".
      if (instance.enabled === false) {
        const r = rt(id)
        if (r.state !== 'disabled') setState(id, 'disabled')
        return { online: false, detail: `disabled — no auto probe/restore (ocrc remote set ${id} --enabled true re-enables)` }
      }
      if (externalTunnel) {
        // The desktop shell picks its own local port, so the configured
        // `localPort` is not a reliable "connected" signal. What this manager
        // can honestly assert is the pair it owns: the far-side instance is
        // serving and the egress leg is up.
        const health = await remoteHealth(instance)
        if (health !== '200') {
          const r = rt(id)
          if (r.state === 'online') setState(id, 'offline', `remote instance not responding (health ${health})`)
          return { online: false, detail: `remote instance not responding (health ${health})` }
        }
        await ensureExternalRelayAsync(instance)
        // Only a peer that needs us is required to have the leg up: for one with
        // its own egress a missing relay is the correct state, not a fault.
        const relayUp = !(await egressFor(instance)).relay
          || (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 20_000)).stdout.trim().endsWith('open')
        if (!relayUp) return { online: false, detail: `remote instance is running but the egress relay :${proxyConfig(instance).remotePort} is not established` }
        const r = rt(id)
        // Read the version through a one-shot forward: the desktop shell's own
        // port is not ours to use, and "online" deserves a real version, not a
        // guess.
        const probe = await withTempForward(instance, (temp) => probeThroughForward(temp))
          .catch(() => ({ ok: false as const, error: 'temporary forward failed' }))
        const version = probe.ok ? probe.version : undefined
        noteLiveApp(id, version)
        const ui = (await isListening(instance.localPort)) ? `; local forward :${instance.localPort} is also listening` : '; forward held by the desktop app'
        if (r.state !== 'online') setState(id, 'online', version ? `OpenChamber ${version} (measured on the far side)` : `remote machine HTTP healthy${ui}`)
        return { online: true, version, detail: `remote instance online${ui}` }
      }
      const probe = await probeThroughForward(instance)
      if (probe.ok) {
        // Align this process's state too (status turns online immediately in the
        // process that owns the tunnel)
        const r = rt(id)
        noteLiveApp(id, probe.version)
        if (r.state !== 'online') setState(id, 'online', `OpenChamber ${probe.version} (measured)`)
        return { online: true, version: probe.version }
      }
      // The local forward is not ours in this process. Say what the far side
      // actually is instead of "unknown": the desktop shell picks its own local
      // port, and a CLI `status` must not call that offline.
      const health = await remoteHealth(instance)
      if (health === '200') {
        return {
          online: false,
          remote: true,
          detail: `the remote instance is online (health 200); the local forward :${instance.localPort} is not up — the tunnel may be held by the desktop app or another process`,
        }
      }
      return { online: false, detail: probe.error }
    },

    pairLink(id, linkOpts) {
      return pairLink(id, linkOpts)
    },
    lanInfo(id) {
      return lanInfo(id)
    },
    async closeLanPort(id, closeOpts) {
      const instance = opts.store.get(id)
      if (!instance) return { ok: false, detail: `no such instance: ${id}` }
      const r = await closeLanPort(instance, closeOpts?.sudoPassword)
      if (r.state === 'needs-sudo') {
        return { ok: false, detail: r.reason ?? `withdrawing ${instance.instancePort}/tcp needs sudo`, needsSudo: true, backend: r.firewall?.backend }
      }
      if (r.state === 'failed') {
        return { ok: false, detail: r.reason ?? `withdrawing ${instance.instancePort}/tcp did not succeed`, backend: r.firewall?.backend }
      }
      if (r.changed) pushLog(id, `firewall rule withdrawn: ${instance.instancePort}/tcp no longer open to the LAN`)
      return {
        ok: true,
        detail: r.reason ?? (r.changed
          ? `withdrew ${instance.instancePort}/tcp — LAN direct disconnects immediately; the instance listener must restart (down && up) to return to 127.0.0.1`
          : `nothing to do for ${instance.instancePort}/tcp`),
        changed: r.changed,
      }
    },

    status(id) {
      const instance = opts.store.get(id)
      const r = runtimes.get(id)
      if (!instance) return undefined
      // ensureAll writes rt.state='disabled' for enabled=false at service start;
      // afterwards the CLI `set --enabled true` only changes the store and no
      // path clears the stale 'disabled', so a re-enabled instance would stay
      // "disabled" forever. With enabled=true and a stale disabled state, clear
      // back to unknown and let the next probe/plan provide the measured state.
      if (r && instance.enabled !== false && r.state === 'disabled') {
        r.state = 'unknown'
        r.detail = undefined
        r.since = Date.now()
      }
      const cfg = proxyConfig(instance)
      const proxy = proxies.get(cfg.localPort)
      return {
        id,
        // enabled=false is a configuration fact (where CLI `set --enabled
        // false` lands) — it precedes the runtime state judgment, otherwise an
        // instance probed before being disabled still shows online/stopped and
        // the disabled state becomes unreachable.
        state: instance.enabled === false ? 'disabled' : (r?.state ?? 'unknown'),
        detail: instance.enabled === false ? `disabled — no auto probe/restore (ocrc remote set ${instance.id} --enabled true re-enables)` : r?.detail,
        since: r?.since,
        url: instanceUrl(instance.localPort),
        tunnelOwner: externalTunnel ? 'external' : 'self',
        forwardPid: r?.forwardPid,
        forwardAttempts: r?.forwardAttempts,
        /** Who holds each leg, so "port busy" has a name attached. */
        holders: describeHolders(instance.id, opts.home),
        engine: r?.engine ?? (instance.enginePath ? { path: instance.enginePath, version: instance.engineVersion ?? "" } : undefined),
        runtime: r?.runtimeVersion,
        /** Measured version of the pinned tree; falls back to the store's pin
         *  once the service restart wiped the in-memory table. */
        app: r?.appVersion ?? instance.appVersion,
        /** Version the running instance reports (persisted in store.observed,
         *  visible across restarts). */
        liveApp: r?.liveApp ?? instance.observed?.app,
        inspected: r?.inspected,
        terminal: r?.terminal,
        proxy: {
          ...cfg,
          listening: !!proxy,
          connects: (proxy?.connects ?? []).slice(-20).map((t) => `${t.host}:${t.port}`),
        },
        egress: egressView(instance),
        auth: authView(instance),
        cred: r?.lastCred,
        logTail: r?.logs.slice(-40) ?? [],
      }
    },

    statusAll() {
      return opts.store.list().map((i) => manager.status(i.id)).filter((s): s is InstanceStatus => !!s)
    },

    async egress(id) {
      const instance = need(id)
      const decision = await egressFor(instance)
      return { mode: instance.egress ?? EGRESS_DEFAULT, ...decision }
    },

    async authSyncState(id) {
      return authSyncFor(need(id))
    },

    // ── C1–C4: config and credentials for the peer's engine ────────────────────

    async configDiff(id, diffOpts = {}) {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      const read = await ssh(instance, buildPeerConfigReadScript(), 45_000)
      const peer = parsePeerConfigRead(read.stdout)
      const ignore = applyInstanceIgnore(instance, local, peer)
      const peerError = read.code === 0 ? undefined : cleanSshNoise(read.stderr || read.stdout).trim().split('\n').pop()
      const diff = diffConfig(local, peer)
      // Panel path (no components passed) derives in place (syncOnly: an
      // unreadable config / failed fetch must not drag the whole diff down).
      const resolution = diffOpts.componentResolution
        ?? await resolveComponentSources({ syncOnly: true, configDir: opts.localConfigDir })
      const component = await componentPluginsFor(instance, resolution)
      const plan = planConfigSync(local, peer, {
        diff,
        providerBaseUrl: instance.providerBaseUrl,
        componentPlugins: component.plugins,
        componentNames: component.names,
        componentSpecNames: component.specNames,
        localPluginDrops: resolution.excludedLocal,
      })
      plan.notes.push(...component.notes)
      // The config files are merged, not copied: leaving them in the file lists
      // would show "opencode.jsonc will be pushed" for a file we never send.
      const notConfig = (rel: string) => rel !== 'opencode.json' && rel !== 'opencode.jsonc'
      return {
        localDir: local.dir,
        add: diff.add.filter(notConfig),
        change: diff.change.filter(notConfig),
        same: diff.same.filter(notConfig),
        peerOnly: diff.peerOnly.filter(notConfig),
        unknown: diff.unknown.filter(notConfig),
        auth: diff.auth,
        ignore,
        syncEntries: INSTANCE_SYNC_ENTRIES.map((e) => e.entry),
        syncScope: sanitizeSyncScope(instance.syncScope),
        plan: {
          basename: plan.basename,
          configChanged: plan.configChanged,
          files: plan.files,
          deletes: plan.deletes,
          keyDeletes: plan.keyDeletes,
          keyDeleteCandidates: plan.keyDeleteCandidates,
          managedPlugins: plan.managedPlugins,
          droppedManagedKeys: plan.droppedManagedKeys,
          secretsReplaced: plan.secretsReplaced,
          baseUrlRewrites: plan.baseUrlRewrites,
          commentsWillBeLost: plan.commentsWillBeLost,
          shadowed: plan.shadowed,
          notes: plan.notes,
        },
        peerError,
      }
    },

    async syncConfig(id, syncOpts = {}) {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      const read = await ssh(instance, buildPeerConfigReadScript(), 45_000)
      if (read.code !== 0) {
        const detail = `failed to read the remote machine's config: ${cleanSshNoise(read.stderr || read.stdout).trim().split('\n').pop() ?? `exit ${read.code}`}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const peer = parsePeerConfigRead(read.stdout)
      applyInstanceIgnore(instance, local, peer)
      const diff = diffConfig(local, peer)
      // Panel path (no components passed) derives in place; hints must land in
      // both detail and pushLog.
      const resolution = syncOpts.componentResolution
        ?? await resolveComponentSources({ syncOnly: true, configDir: opts.localConfigDir })
      const component = await componentPluginsFor(instance, resolution)
      const plan = planConfigSync(local, peer, {
        diff,
        deletes: syncOpts.deletes,
        keyDeletes: syncOpts.keyDeletes,
        providerBaseUrl: instance.providerBaseUrl,
        preferCommentedTarget: syncOpts.preferCommentedTarget,
        componentPlugins: component.plugins,
        componentNames: component.names,
        componentSpecNames: component.specNames,
        localPluginDrops: resolution.excludedLocal,
      })
      plan.notes.push(...component.notes)
      // Hint placement: sync-config only returns detail — hints are written to
      // both detail and pushLog.
      const notes = [...new Set(component.notes)]
      const withNotes = (detail: string): string => (notes.length > 0 ? `${detail}; ${notes.join('; ')}` : detail)
      // The tree's checkboxes: narrow the push to the named entries — a file
      // path matches exactly, a directory path covers its subtree (the tree's
      // minimal cover sends whole directories when every file under them is
      // checked). The merged config doc is not a selectable file — when the
      // merge changed, it travels. `only` present but empty is a real choice
      // ("push nothing but the merged doc"), distinct from absent.
      let scopeExcluded = 0
      let scopeDocGated = false
      if (syncOpts.only !== undefined) {
        const only = syncOpts.only.filter(isSafeConfigRel)
        const covered = (rel: string) => only.some((entry) => rel === entry || rel.startsWith(`${entry}/`))
        plan.files = plan.files.filter((rel) => rel === plan.basename || covered(rel))
      } else {
        // No explicit selection: the record's syncScope is the standing
        // default (the panel's "Sync scope" card; `sync-config` without
        // `--only` and the bootstrap's sync step land here too). An explicit
        // selection above always wins — the scope never overrules a tree the
        // caller named.
        const scope = sanitizeSyncScope(instance.syncScope)
        if (scope) {
          const filter = pushScopeFileFilter(scope)
          if (filter) {
            const before = plan.files.length
            plan.files = plan.files.filter(filter)
            scopeExcluded = before - plan.files.length
            if (scopeExcluded > 0) {
              const note = `sync scope: ${scopeExcluded} file(s) are outside the default push scope and were not staged (an explicit --only overrides the scope)`
              plan.notes.push(note)
              notes.push(note)
            }
          }
          // The config document obeys the scope like any entry: when the
          // target layer's entry is push-excluded, the merged document is not
          // written either — otherwise the card's "excluded" promise would be
          // broken by the one file that is not a tree leaf.
          const docEntry = syncEntryCovering(plan.basename)?.entry
          if (docEntry && !scopeAllowsPush(syncScopeDirection(scope, docEntry))) {
            plan.merged = undefined
            plan.configChanged = false
            scopeDocGated = true
            const note = `sync scope: ${docEntry} is outside the default push scope — the config document was left untouched`
            plan.notes.push(note)
            notes.push(note)
          }
        }
      }
      const scopeSuppressed = scopeExcluded > 0 || scopeDocGated
      const nothing = plan.files.length === 0 && plan.deletes.length === 0
      if (nothing) {
        // "No differences" must stay truthful under the scope: when the scope
        // is what removed the last actions, the differences still exist — they
        // are just outside the default push scope.
        if (scopeSuppressed) {
          pushLog(id, 'sync-config: every difference is outside the default push scope, nothing written to the remote machine')
          for (const note of notes) pushLog(id, note)
          return { ok: true, detail: withNotes('sync scope: every difference is outside the default push scope — nothing written (an explicit --only overrides the scope)') }
        }
        pushLog(id, 'sync-config: no differences, nothing written to the remote machine')
        for (const note of notes) pushLog(id, note)
        return { ok: true, detail: withNotes('no differences: the remote machine already matches local (no file written)') }
      }
      if (syncOpts.dryRun) {
        return {
          ok: true,
          detail: `dry run: would write ${plan.files.length} file(s)${plan.deletes.length ? `, delete ${plan.deletes.length}` : ''}${configDocNote(plan, local, scopeDocGated)}; ${plan.notes.join('; ')}`,
        }
      }
      // Staging, not a copy of the local dir: the peer's config file must receive
      // the MERGED document (peer-only keys preserved), not our bytes. Exactly
      // the files the plan named are staged — the ignore table and the tree's
      // checkboxes can both carve holes a whole-directory copy would fill back in.
      const staging = mkdtempSync(join(tmpdir(), 'ocrc-cfgsync-'))
      try {
        const content = plan.merged && plan.configChanged ? renderConfig(plan.merged) : undefined
        const staged = stageConfigFiles({
          sourceDir: local.dir,
          destDir: staging,
          files: plan.files,
          // Plan-A source map: source-mapped entries (skills) stage from their
          // localSource root, not from the config dir — which keeps zero links
          // and zero shadow copies.
          sources: syncEntrySources(),
          mergedConfig: content ? { basename: plan.basename, content } : undefined,
        })
        if (staged.length === 0 && plan.deletes.length === 0) {
          pushLog(id, 'sync-config: no differences, nothing written to the remote machine')
          return { ok: true, detail: 'no differences: the remote machine already matches local (no file written)' }
        }
        pushLog(id, `$ sync-config ${staged.join(' ')}${plan.deletes.length ? ` (delete ${plan.deletes.join(' ')})` : ''}`)
        const result = await pipeTarToSsh(instance, staging, buildConfigApplyScript(plan.deletes), 120_000)
        for (const line of result.stdout.split('\n')) if (line.trim()) pushLog(id, line.trim())
        if (result.code !== 0) {
          const detail = `sync-config failed (exit ${result.code}): ${cleanSshNoise(result.stderr || result.stdout).trim().split('\n').pop() ?? ''}`
          pushLog(id, detail)
          return { ok: false, detail }
        }
        const written = result.stdout.split('\n').filter((l) => l.startsWith('new:') || l.startsWith('backup:')).length
        const backedUp = result.stdout.split('\n').filter((l) => l.startsWith('backup:')).length
        const deleted = result.stdout.split('\n').filter((l) => l.startsWith('deleted:')).length
        // After bootstrap pushes everything, a plain sync's diff is often only
        // skills — the detail must not just say "synced N files" or the user
        // reads "providers/openchamber were not synced". The config-document
        // side's verdict must be named: merged and written, or no differences
        // and not rewritten.
        const detail = withNotes(`synced ${written} file(s)${backedUp ? ` (${backedUp} old file(s) backed up first)` : ''}${deleted ? `, deleted ${deleted} (also backed up before deletion)` : ''}${configDocNote(plan, local, scopeDocGated)}`
          + (plan.droppedManagedKeys.length ? `; skipped ${plan.droppedManagedKeys.join('/')} (the remote machine's own plugin layer)` : ''))
        pushLog(id, detail)
        for (const note of notes) pushLog(id, note)
        if (plan.secretsReplaced.length > 0) pushLog(id, `secrets rewritten to {env:…}: ${plan.secretsReplaced.map((s) => s.env).join(', ')} (values never land in remote files)`)
        return { ok: true, detail }
      } finally {
        discardStaging(staging)
      }
    },

    async pullFiles(id, pullOpts = {}) {
      const instance = need(id)
      const paths = [...new Set((pullOpts.paths ?? []).filter(isSafeConfigRel))]
      if (paths.length === 0) return { ok: false, detail: 'pull list is empty (no acceptable paths)' }
      // Plan-A source map: entries with a localSource (skills → ~/.agents/skills)
      // are control-authoritative — pulling them back would recreate a shadow
      // copy in the config dir and restart the multi-copy drift this map exists
      // to kill. Refuse up front, with the way out: edit the control side, sync.
      const sourceMapped = paths.filter((p) => syncEntryCovering(p)?.localSource !== undefined)
      if (sourceMapped.length > 0) {
        const detail = `skills are control-authoritative; these entries are not pulled back: ${sourceMapped.join(', ')} (the control-side entities live in ~/.agents/skills) — edit the control side and sync down`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      // The scope's direction governs pulls too: a push-only (or excluded)
      // entry never travels peer → control side, whatever the pull list names
      // — that is what "push only" means. Paths outside the whitelist are not
      // governed by the scope. Refusing (not filtering) keeps the two-stage
      // arm→confirm flow honest: a dry run reports the refusal before the real
      // pull would run.
      const scope = sanitizeSyncScope(instance.syncScope)
      if (scope) {
        const blocked = [...new Set(paths
          .map((p) => syncEntryCovering(p)?.entry)
          .filter((e): e is string => e !== undefined && !scopeAllowsPull(syncScopeDirection(scope, e))))]
        if (blocked.length > 0) {
          const detail = `sync scope: these entries do not take part in pulls (push-only or excluded): ${blocked.join(', ')} — adjust the scope in the panel's Sync scope card or pull entries that participate`
          pushLog(id, detail)
          return { ok: false, detail }
        }
      }
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      // The pull list has to come from a live diff: only "remote-only" (zero
      // conflict, plain create) and "differs on both sides" (overwrite, snapshot
      // first) are pullable — anything else is a request to fetch state we
      // cannot vouch for.
      const read = await ssh(instance, buildPeerConfigReadScript(), 45_000)
      if (read.code !== 0) {
        const detail = `failed to read the remote machine's config: ${cleanSshNoise(read.stderr || read.stdout).trim().split('\n').pop() ?? `exit ${read.code}`}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const peer = parsePeerConfigRead(read.stdout)
      applyInstanceIgnore(instance, local, peer)
      const ignore = instanceIgnore(instance)
      const diff = diffConfig(local, peer)
      const known = [...diff.peerOnly, ...diff.change]
      // A tree selection names directories; a directory is pullable when any
      // known file lives under it.
      const pullable = (p: string) => known.some((rel) => rel === p || rel.startsWith(`${p}/`))
      const rejected = paths.filter((p) => !pullable(p))
      if (rejected.length > 0) {
        const detail = `these paths are not in "remote-only / differs on both sides", not pulling: ${rejected.join(', ')}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      const fmt = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`)
      const res = await sshCaptureBinary(instance, buildPeerPullScript(paths, { dryRun: pullOpts.dryRun }), 180_000)
      if (res.code !== 0) {
        const detail = `pull failed (exit ${res.code}): ${parsePullFailures(cleanSshNoise(res.stderr || res.stdoutBuf.toString('utf-8')).trim())}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      let preamble: { bytes: number; gzip: Buffer }
      try {
        preamble = parsePullSize(res.stdoutBuf)
      } catch (err) {
        const detail = `pull failed: ${(err as Error).message}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      if (preamble.bytes > MAX_PULL_BYTES) {
        const detail = `pending pull ${fmt(preamble.bytes)} exceeds the 512MB cap; refused (pull less at once)`
        pushLog(id, detail)
        return { ok: false, detail, bytes: preamble.bytes }
      }
      if (pullOpts.dryRun) {
        return {
          ok: true,
          bytes: preamble.bytes,
          detail: `dry run: would pull ${paths.length} path(s), about ${fmt(preamble.bytes)}; overwritten local files are snapshotted to ~/.ocrc/pull-backup-<timestamp>/ first`,
        }
      }
      let tarBuf: Buffer
      try {
        tarBuf = gunzipCapped(preamble.gzip)
      } catch (err) {
        const detail = `unpack failed (corrupt or over the 512MB cap): ${(err as Error).message}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      let extracted: ReturnType<typeof extractConfigTar>
      try {
        extracted = extractConfigTar(tarBuf, paths)
      } catch (err) {
        const detail = `failed to parse the remote machine's tar: ${(err as Error).message}`
        pushLog(id, detail)
        return { ok: false, detail }
      }
      // A pulled directory arrives whole: the ignore table applies to what lands
      // on the control side too, or `__pycache__` junk would ride back in.
      if (ignore.patterns.length > 0) {
        const kept = extracted.files.filter((f) => !ignore.matcher(f.rel))
        const dropped = extracted.files.length - kept.length
        if (dropped > 0) extracted.skipped.push({ name: `${dropped} filtered by the ignore table`, type: 'ignored' })
        extracted.files = kept
      }
      if (extracted.files.length === 0) {
        const detail = 'no landable files in the remote machine\'s bundle (all rejected by scope/safety filtering)'
        pushLog(id, detail)
        return { ok: false, detail, skipped: extracted.skipped }
      }
      // Overwrites snapshot first: the pulled tree lands in the control side's
      // config dir — since plan A a plain directory (zero links, source-mapped
      // skills refused above and never landing here), no longer a git working
      // tree — so the ~/.ocrc/pull-backup snapshot is the only way back.
      const ts = new Date().toISOString().replace(/[:.]/g, '-')
      const backupRoot = join(opts.home ?? ocrcHome(), `pull-backup-${ts}`, instance.id)
      const backedUp: string[] = []
      const pulled: string[] = []
      for (const f of extracted.files) {
        const dest = join(local.dir, f.rel)
        if (existsSync(dest)) {
          const bak = join(backupRoot, f.rel)
          mkdirSync(dirname(bak), { recursive: true })
          copyFileSync(dest, bak)
          backedUp.push(f.rel)
        }
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, f.content)
        pulled.push(f.rel)
      }
      const skippedNote = extracted.skipped.length > 0 ? `; skipped ${extracted.skipped.length} non-regular-file/out-of-scope entries` : ''
      const backupNote = backedUp.length > 0 ? `, ${backedUp.length} local previous files snapshotted at ${backupRoot}` : ''
      const detail = `pulled back ${pulled.length} file(s) (about ${fmt(preamble.bytes)})${backupNote}${skippedNote} — they land in the config dir and become the official declaration after commit`
      pushLog(id, detail)
      return { ok: true, detail, bytes: preamble.bytes, pulled, backedUp, backupRoot: backedUp.length > 0 ? backupRoot : undefined, skipped: extracted.skipped }
    },

    // ── OpenChamber extensions + preference carry ────────────────────────────

    async extensionsList(id) {
      const instance = need(id)
      const local = readLocalOpenchamberExtensions(openchamberDir)
      if (!instance.uiPassword) {
        return {
          ok: false,
          entries: buildExtensionListEntries(local.extensions, null),
          notes: local.notes,
          detail: 'this record has no UI password — remote extension state unavailable',
        }
      }
      const read = await runGuestList(instance)
      if (!read.ok) {
        return { ok: false, entries: buildExtensionListEntries(local.extensions, null), notes: local.notes, detail: read.detail }
      }
      return {
        ok: true,
        entries: buildExtensionListEntries(local.extensions, read.guests),
        notes: local.notes,
        detail: `${local.extensions.length} local extension(s), ${read.guests.length} on the remote`,
      }
    },

    async syncExtensions(id, syncOpts = {}) {
      const instance = need(id)
      const local = readLocalOpenchamberExtensions(openchamberDir)
      const notes = [...local.notes]
      const addNote = (note: string): void => {
        if (!notes.includes(note)) notes.push(note)
      }
      const localById = new Map(local.extensions.map((ext) => [ext.id, ext]))
      let selected: LocalOpenchamberExtension[]
      if (syncOpts.ids === undefined) {
        selected = local.extensions.filter((ext) => ext.defaultSelected)
        if (selected.length === 0) {
          return {
            ok: true,
            detail: 'nothing to sync: no default-selected local extension (ocrc is skipped unless named with --only)',
            results: [],
            notes,
          }
        }
      } else {
        if (syncOpts.ids.length === 0) return { ok: false, detail: 'no extensions selected', results: [], notes }
        const ids = [...new Set(syncOpts.ids)]
        const unknown = ids.filter((extId) => !isSafeExtensionId(extId) || !localById.has(extId))
        if (unknown.length > 0) {
          return { ok: false, detail: `unknown extension ids: ${unknown.join(', ')}`, results: [], notes }
        }
        selected = ids.map((extId) => localById.get(extId)!)
      }
      if (!instance.uiPassword) {
        return { ok: false, detail: 'this record has no UI password — remote extension state unavailable', results: [], notes }
      }
      const read = await runGuestList(instance)
      if (!read.ok) {
        return {
          ok: false,
          detail: read.detail,
          results: selected.map((ext) => ({ id: ext.id, version: ext.version, action: 'skipped' as const, detail: 'remote state unreadable' })),
          notes,
        }
      }
      const homeRes = await ssh(instance, 'printf %s "$HOME"', 20_000)
      const home = (homeRes.stdout ?? '').trim()
      if (homeRes.code !== 0 || home === '' || !home.startsWith('/')) {
        const reason = homeRes.code !== 0
          ? (lastOutputLine(homeRes.stderr) ?? `exit ${homeRes.code}`)
          : home === '' ? 'empty HOME' : `non-absolute HOME: ${home}`
        return {
          ok: false,
          detail: `failed to read the remote home directory: ${reason}`,
          results: selected.map((ext) => ({ id: ext.id, version: ext.version, action: 'skipped' as const, detail: 'remote home unreadable' })),
          notes,
        }
      }
      const cleanHome = home.replace(/\/+$/, '')
      const targetPathOf = (extId: string): string => `${cleanHome}/.ocrc/extensions/${extId}`
      const remoteById = new Map(read.guests.map((guest) => [guest.id, guest]))
      const carryGrants = syncOpts.carryGrants === true
      const toCarry = (ext: LocalOpenchamberExtension): string[] => (carryGrants ? ext.grants : [])
      const disabledNote = 'remote guest is disabled — enable it in the remote OpenChamber UI'
      const isUnchanged = (ext: LocalOpenchamberExtension, guest: RemoteGuest | undefined): boolean => {
        if (!guest) return false
        if (guest.version !== ext.version) return false
        if (guest.path != null && guest.path !== targetPathOf(ext.id)) return false
        const granted = guest.capabilities?.granted ?? []
        return toCarry(ext).every((entry) => granted.includes(entry))
      }

      if (syncOpts.dryRun) {
        const results: ExtensionSyncResult[] = selected.map((ext) => {
          const guest = remoteById.get(ext.id)
          if (isUnchanged(ext, guest)) {
            if (guest?.enabled === false) {
              addNote(disabledNote)
              return { id: ext.id, version: ext.version, action: 'unchanged', detail: disabledNote }
            }
            return { id: ext.id, version: ext.version, action: 'unchanged' }
          }
          const parts: string[] = []
          if (!guest) {
            parts.push(`would install v${ext.version}`)
          } else {
            if (guest.version !== ext.version) parts.push(`would update v${guest.version ?? '?'} -> v${ext.version}`)
            if (guest.path != null && guest.path !== targetPathOf(ext.id)) parts.push(`would install to ${targetPathOf(ext.id)}`)
            const missing = toCarry(ext).filter((entry) => !(guest.capabilities?.granted ?? []).includes(entry))
            if (missing.length > 0) parts.push(`would grant ${missing.join(', ')}`)
            if (parts.length === 0) parts.push(`would install v${ext.version}`)
          }
          return { id: ext.id, version: ext.version, action: 'dry-run', detail: parts.join('; ') }
        })
        const summary = results.map((result) => `${result.id} ${result.action === 'unchanged' ? 'unchanged' : (result.detail ?? result.action)}`)
        return { ok: true, detail: `dry run: ${summary.join('; ')}`, results, notes }
      }

      const say = (line: string): void => {
        pushLog(id, line)
        syncOpts.onLog?.(line)
      }
      say(`$ sync-extensions ${selected.map((ext) => ext.id).join(' ')}`)
      const resultById = new Map<string, ExtensionSyncResult>()
      const toInstall: LocalOpenchamberExtension[] = []
      // Byte progress is cumulative across the whole job: every extension push
      // counts from 0 internally, so each callback adds the bytes already sent
      // by the pushes before it (the job's one open progress segment would
      // otherwise jump backwards at every extension boundary).
      let sentBase = 0
      for (let index = 0; index < selected.length; index += 1) {
        const ext = selected[index]
        const guest = remoteById.get(ext.id)
        if (isUnchanged(ext, guest)) {
          if (guest?.enabled === false) {
            addNote(disabledNote)
            resultById.set(ext.id, { id: ext.id, version: ext.version, action: 'unchanged', detail: disabledNote })
          } else {
            resultById.set(ext.id, { id: ext.id, version: ext.version, action: 'unchanged' })
          }
          continue
        }
        let pushSent = 0
        const push = await pipeTarOverSsh(instance, ext.path, buildExtensionPushScript(ext.id), 120_000, {
          exclude: ['.git'],
          // The hook rides opts only when someone listens (the push layer's
          // opts shape stays byte-identical for callers without progress).
          ...(syncOpts.onProgress ? {
            onProgress: (sent: number) => { pushSent = sent; syncOpts.onProgress?.(sentBase + sent) },
          } : {}),
        })
        sentBase += pushSent
        if (push.code !== 0 || !push.stdout.includes('OCRC_EXT_PUSHED')) {
          const reason = lastOutputLine(push.stderr) ?? (push.code === 0 ? 'missing OCRC_EXT_PUSHED marker' : `exit ${push.code}`)
          resultById.set(ext.id, { id: ext.id, version: ext.version, action: 'failed', detail: `push failed: ${reason}` })
          say(`extension push failed: ${ext.id}: ${reason}`)
          for (const rest of selected.slice(index + 1)) {
            resultById.set(rest.id, { id: rest.id, version: rest.version, action: 'skipped', detail: 'not attempted after a previous push failed' })
          }
          break
        }
        say(`extension pushed: ${ext.id}@${ext.version}`)
        toInstall.push(ext)
      }

      if (toInstall.length > 0) {
        const steps: Array<{ tag: string; method: 'POST' | 'PUT'; urlPath: string; bodyB64: string }> = []
        const meta = new Map<string, { guest?: RemoteGuest; target: string; granted: string[] }>()
        for (const ext of toInstall) {
          const guest = remoteById.get(ext.id)
          const target = targetPathOf(ext.id)
          steps.push({
            tag: `install:${ext.id}`,
            method: 'POST',
            urlPath: '/api/guests',
            bodyB64: Buffer.from(JSON.stringify({ path: target, replace: true }), 'utf8').toString('base64'),
          })
          let granted = [...new Set([...(guest?.capabilities?.granted ?? []), ...toCarry(ext)])]
          const requested = guest?.capabilities?.requested ?? []
          if (requested.length > 0) granted = granted.filter((entry) => requested.includes(entry))
          if (granted.length > 0) {
            steps.push({
              tag: `caps:${ext.id}`,
              method: 'PUT',
              urlPath: `/api/guests/${encodeURIComponent(ext.id)}/capabilities`,
              bodyB64: Buffer.from(JSON.stringify({ granted }), 'utf8').toString('base64'),
            })
          }
          meta.set(ext.id, { guest, target, granted })
        }
        const installScript = buildGuestInstallScript({ port: instance.instancePort, loginB64: loginBodyB64(instance.uiPassword), steps })
        const res = await runStdinScript(instance, installScript, 120_000)
        const failAll = (detail: string): void => {
          for (const ext of toInstall) {
            resultById.set(ext.id, { id: ext.id, version: ext.version, action: 'failed', detail })
            say(`install failed: ${ext.id}: ${detail}`)
          }
        }
        const loginCurlFail = /^OCRC_CURL_FAIL\s+login\s+(\d+)\s*$/m.exec(res.stdout)
        const transport = guestTransportFailure(instance, res, loginCurlFail ? Number(loginCurlFail[1]) : undefined)
        const loginCode = /^OCRC_LOGIN\s+(\d+)\s*$/m.exec(res.stdout)
        if (transport) {
          failAll(transport)
        } else if (loginCode && loginCode[1] !== '200') {
          failAll(`login to the remote OpenChamber failed (HTTP ${loginCode[1]})`)
        } else if (res.code !== 0 || !loginCode) {
          const stderrLine = lastOutputLine(res.stderr)
          failAll(`the remote OpenChamber did not answer on 127.0.0.1:${instance.instancePort} — is the remote instance running? (curl exit ${res.code ?? 'unknown'})${stderrLine ? `: ${stderrLine}` : ''}`)
        } else {
          const responses = new Map<string, { code: number; bodyB64: string }>()
          for (const match of res.stdout.matchAll(/^OCRC_RESP\s+(\S+)\s+(\d+)(?:\s+(\S*))?\s*$/gm)) {
            responses.set(match[1], { code: Number(match[2]), bodyB64: match[3] ?? '' })
          }
          const curlFailures = new Map<string, number>()
          for (const match of res.stdout.matchAll(/^OCRC_CURL_FAIL\s+(\S+)\s+(\d+)\s*$/gm)) {
            curlFailures.set(match[1], Number(match[2]))
          }
          const bodySummary = (bodyB64: string): string => {
            try {
              return Buffer.from(bodyB64, 'base64').toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 300)
            } catch {
              return ''
            }
          }
          const guestsCode = /^OCRC_GUESTS\s+(\d+)\s*$/m.exec(res.stdout)
          const guestsRead = guestsCode && guestsCode[1] === '200'
            ? parseGuestBlock(res.stdout)
            : { ok: false as const }
          for (const ext of toInstall) {
            const info = meta.get(ext.id)!
            const missingDetail = (tag: string): string => {
              const curlCode = curlFailures.get(tag)
              return `no response for ${tag}` + (curlCode !== undefined ? ` (curl exit ${curlCode})` : '')
            }
            const failOne = (detail: string): void => {
              resultById.set(ext.id, { id: ext.id, version: ext.version, action: 'failed', detail })
              say(`install failed: ${ext.id}: ${detail}`)
            }
            const installResp = responses.get(`install:${ext.id}`)
            if (!installResp) {
              failOne(missingDetail(`install:${ext.id}`))
              continue
            }
            if (installResp.code !== 200 && installResp.code !== 201) {
              const body = bodySummary(installResp.bodyB64)
              let detail = `install failed: HTTP ${installResp.code}${body ? `: ${body}` : ''}`
              if (info.guest?.path) detail += `; remote lived at ${info.guest.path}`
              detail += `; target ${info.target}`
              failOne(detail)
              continue
            }
            if (info.granted.length > 0) {
              const capsResp = responses.get(`caps:${ext.id}`)
              if (!capsResp) {
                failOne(missingDetail(`caps:${ext.id}`))
                continue
              }
              if (capsResp.code !== 200) {
                const body = bodySummary(capsResp.bodyB64)
                failOne(`capabilities failed: HTTP ${capsResp.code}${body ? `: ${body}` : ''}`)
                continue
              }
            }
            if (!guestsRead.ok) {
              const code = guestsCode ? guestsCode[1] : 'none'
              failOne(code !== 'none'
                ? `readback failed: guest API read failed (HTTP ${code})`
                : 'readback failed: guest API returned an unexpected document')
              continue
            }
            const readback = guestsRead.guests.find((candidate) => candidate.id === ext.id)
            if (!readback) {
              failOne('readback: guest missing after install')
              continue
            }
            if (readback.version !== ext.version) {
              failOne(`readback: version ${readback.version ?? '(none)'} != ${ext.version}`)
              continue
            }
            const missingGrants = toCarry(ext).filter((entry) => !(readback.capabilities?.granted ?? []).includes(entry))
            if (missingGrants.length > 0) {
              failOne(`readback: granted [${missingGrants.join(', ')}] missing`)
              continue
            }
            const detailParts: string[] = []
            if (readback.enabled === false) {
              addNote(disabledNote)
              detailParts.push(disabledNote)
            }
            if (readback.path && readback.path !== info.target) {
              detailParts.push(`remote guest lived at ${readback.path}; installed to ${info.target}`)
            }
            const action = info.guest ? 'updated' : 'installed'
            resultById.set(ext.id, {
              id: ext.id,
              version: ext.version,
              action,
              ...(detailParts.length > 0 ? { detail: detailParts.join('; ') } : {}),
            })
            say(action === 'installed'
              ? `installed ${ext.id} v${ext.version}`
              : `updated ${ext.id} v${info.guest?.version ?? '?'} -> v${ext.version}`)
            if (info.granted.length > 0) say(`granted: ${info.granted.join(', ')}`)
          }
        }
      }

      const results = selected.map((ext) => resultById.get(ext.id) ?? { id: ext.id, version: ext.version, action: 'skipped' as const, detail: 'not attempted' })
      const counts: string[] = []
      for (const action of ['installed', 'updated', 'unchanged', 'failed', 'skipped'] as const) {
        const count = results.filter((result) => result.action === action).length
        if (count > 0) counts.push(`${count} ${action}`)
      }
      const ok = !results.some((result) => result.action === 'failed')
      const detail = `sync-extensions: ${counts.length > 0 ? counts.join(', ') : 'nothing done'}`
      say(detail)
      return { ok, detail, notes, results }
    },

    async prefsInfo(id) {
      const instance = need(id)
      const local = readLocalPrefsDir(openchamberDir)
      const notes: string[] = []
      const remote = await readRemotePrefs(instance)
      const plan = planPrefsCarry({ local: local.files, remote: remote.ok ? remote.files : {}, remoteUnreadable: !remote.ok })
      if (!remote.ok) {
        return { ok: false, detail: remote.detail, files: plan.plans, notes }
      }
      if (plan.errors.length > 0) {
        return { ok: false, detail: plan.errors.map((error) => error.message).join('; '), files: plan.plans, notes }
      }
      return { ok: true, detail: `${plan.plans.length} preference file(s) checked`, files: plan.plans, notes: [...plan.notes, ...notes] }
    },

    async syncPrefs(id, syncOpts = {}) {
      const instance = need(id)
      const notes: string[] = []
      const say = (line: string): void => {
        pushLog(id, line)
        syncOpts.onLog?.(line)
      }
      const local = readLocalPrefsDir(openchamberDir)
      const localPresent = (file: PrefsCarryFile): boolean => typeof local.files[file] === 'string'
      let selected: PrefsCarryFile[]
      if (syncOpts.files !== undefined) {
        const requested = [...new Set(syncOpts.files as string[])]
        const unknown = requested.filter((file) => !(PREFS_CARRY_FILES as readonly string[]).includes(file))
        if (unknown.length > 0) {
          return { ok: false, detail: `unknown preference files: ${unknown.join(', ')}`, wrote: [], notes }
        }
        if (requested.length === 0) {
          return { ok: false, detail: 'no preference files selected', wrote: [], notes }
        }
        const missing = requested.filter((file) => !localPresent(file as PrefsCarryFile))
        if (missing.length > 0) {
          return { ok: false, detail: `control-side preference files missing: ${missing.join(', ')}`, wrote: [], notes }
        }
        selected = PREFS_CARRY_FILES.filter((file) => requested.includes(file))
      } else {
        selected = PREFS_CARRY_FILES.filter((file) => localPresent(file))
        if (selected.length === 0) {
          return { ok: true, detail: 'nothing to sync: no control-side openchamber preference files', wrote: [], notes: [] }
        }
        for (const file of PREFS_CARRY_FILES) {
          if (!localPresent(file)) notes.push(`control-side ${file} is missing — skipped`)
        }
      }

      const localParsed = new Map<PrefsCarryFile, Record<string, unknown>>()
      for (const file of selected) {
        const parsed = parsePrefsJson(local.files[file] as string, file)
        if (!parsed.ok) {
          return {
            ok: false,
            detail: `control-side ${file} is not valid JSON or not an object — refusing with zero writes; fix the local file first`,
            wrote: [], notes,
          }
        }
        localParsed.set(file, parsed.value)
      }
      if (selected.includes('plugin-switches.json') && local.lastGood !== undefined) {
        const parsed = parsePrefsJson(local.lastGood, PREFS_LAST_GOOD_FILE)
        if (!parsed.ok) {
          return {
            ok: false,
            detail: 'control-side plugin-switches.json.last-good is not valid JSON — refusing with zero writes; fix the local file first',
            wrote: [], notes,
          }
        }
      }

      const remoteRead = await readRemotePrefs(instance)
      if (!remoteRead.ok) {
        return { ok: false, detail: remoteRead.detail, wrote: [], notes }
      }
      const remoteFiles = remoteRead.files
      const remoteParsed = new Map<PrefsCarryFile, Record<string, unknown>>()
      for (const file of selected) {
        const text = remoteFiles[file]
        if (text === undefined) continue
        const parsed = parsePrefsJson(text, file)
        if (!parsed.ok) {
          return { ok: false, detail: `remote ${file} is not valid JSON — refusing with zero writes`, wrote: [], notes }
        }
        remoteParsed.set(file, parsed.value)
      }
      const planResult = planPrefsCarry({ local: local.files, remote: remoteFiles })
      const selectedErrors = planResult.errors.filter((error) => selected.includes(error.file))
      if (selectedErrors.length > 0) {
        return { ok: false, detail: selectedErrors.map((error) => error.message).join('; '), wrote: [], notes }
      }
      const plans = planResult.plans
      const applyFiles = prefsApplyOrder(selected)
      if (syncOpts.dryRun) {
        return { ok: true, detail: prefsDryRunDetail(plans, selected), wrote: [], plan: plans, notes }
      }

      const content = new Map<PrefsRemoteFile, string>()
      const expected: Partial<Record<PrefsRemoteFile, Record<string, unknown>>> = {}
      if (selected.includes('settings.json')) {
        const mergedSettings = mergeSettings(remoteParsed.get('settings.json') ?? {}, filterCarriedSettings(localParsed.get('settings.json')))
        content.set('settings.json', JSON.stringify(mergedSettings, null, 2) + '\n')
        expected['settings.json'] = mergedSettings
      }
      if (selected.includes('preferences.json')) {
        const mergedPrefs = mergePreferences(remoteParsed.get('preferences.json') ?? {}, localParsed.get('preferences.json'))
        content.set('preferences.json', JSON.stringify(mergedPrefs, null, 2) + '\n')
        expected['preferences.json'] = mergedPrefs
      }
      if (selected.includes('routing.json')) {
        content.set('routing.json', local.files['routing.json'] as string)
        expected['routing.json'] = localParsed.get('routing.json')!
      }
      if (selected.includes('plugin-switches.json')) {
        const switchesText = local.files['plugin-switches.json'] as string
        content.set('plugin-switches.json', switchesText)
        expected['plugin-switches.json'] = localParsed.get('plugin-switches.json')!
        const lastGoodText = local.lastGood ?? switchesText
        content.set(PREFS_LAST_GOOD_FILE, lastGoodText)
        expected[PREFS_LAST_GOOD_FILE] = local.lastGood !== undefined
          ? (parsePrefsJson(lastGoodText, PREFS_LAST_GOOD_FILE) as { ok: true; value: Record<string, unknown> }).value
          : localParsed.get('plugin-switches.json')!
      }

      const staging = mkdtempSync(join(tmpdir(), 'ocrc-prefsync-'))
      const backupTag = new Date().toISOString().replace(/[:.]/g, '-')
      say(`$ sync-prefs ${selected.join(' ')}`)
      try {
        for (const file of applyFiles) writeFileSync(join(staging, file), content.get(file) ?? '', 'utf8')
        const res = await pipeTarOverSsh(instance, staging, buildPrefsApplyScript({ applyFiles, backupTag }), 120_000, { onProgress: syncOpts.onProgress })
        const echoed = res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        const wroteAll = echoed.filter((line) => line.startsWith('wrote: ')).map((line) => line.slice('wrote: '.length).trim())
        const wrote = wroteAll.filter((file): file is PrefsCarryFile => (PREFS_CARRY_FILES as readonly string[]).includes(file))
        const backupLine = echoed.find((line) => line.startsWith('backup: '))
        const backup = backupLine ? backupLine.slice('backup: '.length).trim() : undefined
        for (const line of echoed) if (line.startsWith('wrote: ') || line.startsWith('backup: ')) say(line)
        const backupRef = backup ?? '<backup>'
        if (res.code !== 0) {
          const reason = lastOutputLine(res.stderr || res.stdout) ?? `exit ${res.code}`
          const detail = `sync-prefs failed (exit ${res.code}): ${reason}; backup: ${backup ?? 'unknown'}; ${prefsRestoreLine(backupRef, wroteAll.length > 0 ? wroteAll : applyFiles)}`
          say(detail)
          return { ok: false, detail, wrote, ...(backup ? { backup } : {}), plan: plans, notes }
        }
        if (wroteAll.includes('plugin-switches.json') || selected.includes('plugin-switches.json')) {
          notes.push('plugin-switches.json denials take effect after the instance refreshes or restarts')
        }
        await new Promise((resolve) => setTimeout(resolve, 2000))
        const readback = await readRemotePrefs(instance)
        if (!readback.ok) {
          const detail = `read-back verification failed: ${readback.detail}; backup: ${backup ?? 'unknown'}; ${prefsRestoreLine(backupRef, applyFiles)}`
          say(detail)
          return { ok: false, detail, wrote, ...(backup ? { backup } : {}), plan: plans, notes }
        }
        const problems: string[] = []
        for (const file of applyFiles) {
          const text = readback.files[file]
          if (text === undefined) {
            problems.push(`${file} missing after write`)
            continue
          }
          if (file === 'preferences.json') {
            const parsed = parsePrefsJson(text, file)
            if (!parsed.ok) {
              problems.push(`${file} unreadable after write`)
              continue
            }
            const localFieldsRaw = localParsed.get('preferences.json')?.fields
            const localFieldsObj = isPlainRecord(localFieldsRaw) ? localFieldsRaw : {}
            const readStripped = stripPreferenceUpdatedAt(parsed.value)
            const localStripped = stripPreferenceUpdatedAt({ fields: localFieldsObj })
            const readFields = isPlainRecord(readStripped.fields) ? readStripped.fields : {}
            const localFields = isPlainRecord(localStripped.fields) ? localStripped.fields : {}
            let differing: string | undefined
            for (const [key, value] of Object.entries(localFields)) {
              if (!(key in readFields)) {
                differing = key
                break
              }
              if (!isDeepStrictEqual(readFields[key], value)) {
                differing = key
                break
              }
            }
            if (differing) problems.push(`${file} field ${differing} differs after write`)
            const extra = Object.keys(readFields).filter((key) => !(key in localFields)).length
            if (extra > 0) notes.push(`preferences.json has ${extra} remote-only field(s) kept (not overwritten)`)
            continue
          }
          const parsed = parsePrefsJson(text, file)
          if (!parsed.ok) {
            problems.push(`${file} unreadable after write`)
            continue
          }
          if (!isDeepStrictEqual(parsed.value, expected[file])) problems.push(`${file} differs after write`)
        }
        if (problems.length > 0) {
          const detail = `read-back verification failed (${problems.join('; ')}); backup: ${backup ?? 'unknown'}; ${prefsRestoreLine(backupRef, applyFiles)}`
          say(detail)
          return { ok: false, detail, wrote, ...(backup ? { backup } : {}), plan: plans, notes }
        }
        const detail = `synced ${wroteAll.length} file(s): ${wroteAll.join(', ')}; backup: ${backup ?? 'unknown'}`
        say(detail)
        return { ok: true, detail, wrote, ...(backup ? { backup } : {}), plan: plans, notes }
      } finally {
        rmSync(staging, { recursive: true, force: true })
      }
    },

    /** sync-auth (explicit sync): binding → read credentials → generation
     *  re-check → submit → post-write read-back → generation re-check again,
     *  all inside **one ssh program**. A binding failure is rejected before any
     *  change (the remote program does not consume the payload; zero POSTs); no
     *  reconnect-and-resend; a lost receipt after submit or a generation change
     *  at submit time → "result cannot be confirmed" (unknown), never a claim
     *  of zero writes or a completed rollback. The auth.json whitelist merge
     *  write is retired from this flow (a shared file is not a write target); a
     *  stopped instance is always refused with "start the target instance
     *  first". */
    async syncAuth(id: string): Promise<SyncAuthOutcome> {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      if (!local.authPresent) {
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail: `no ${local.authPath} on this machine — log in to the provider locally first (opencode auth login)` }
      }
      // ── Pre-write validation (refuse with zero ssh) ────────────────────────
      // Bad JSON never extrapolates original bytes; a pure-OAuth/empty set
      // triggers no ssh/engine request at all.
      const raw = readFileSync(local.authPath)
      let doc: unknown
      try {
        doc = JSON.parse(raw.toString('utf8'))
      } catch (err) {
        const detail = `control-side auth.json is not valid JSON (${(err as Error).message}) — refusing with zero writes; fix the local file first`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail }
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        const detail = 'control-side auth.json top level is not an object — refusing with zero writes'
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail }
      }
      const entries = enginePushEntries(JSON.stringify(doc))
      if (entries.providers.length === 0) {
        const named = entries.skippedOauth.length ? ` (skipping oauth-type: ${entries.skippedOauth.join(', ')})` : ''
        const detail = `the control side has no pushable api credentials${named} — refusing with zero writes (oauth credentials are not in the sync surface)`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail }
      }
      // Frozen metadata: per-id key fingerprint of this submit payload
      // (in-memory only; never on disk, never in logs)
      const pushedFp: Record<string, string> = {}
      for (const p of entries.providers) pushedFp[p.id] = fp12(p.key)
      const total = entries.providers.length
      const skippedNote = entries.skippedOauth.length ? `; skipped oauth-type: ${entries.skippedOauth.join(', ')}` : ''
      // ── Bind + submit + read-back: one remote program, one connection (zero
      // reconnect/resend) ──
      let reply: SshResult
      try {
        // The submit surface travels in the same stdin payload — program body
        // and submit payload both go over ssh stdin only.
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: 'sync',
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: false,
          providersJson: JSON.stringify({ providers: entries.providers }),
        })
        reply = await sshRunWithStdin(
          instance,
          run.command,
          run.payload,
          { timeoutMs: 45_000 },
        )
      } catch (err) {
        const detail = `credential result cannot be confirmed: connection error (${(err as Error).message}) — the submit result is unknown; rerun sync-auth to settle it`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail }
      }
      const view = parseAuthSyncRun(reply.stdout)
      // Lost receipt (ssh failure / program did not finish / no RUN_DONE in the
      // output) → result cannot be confirmed.
      if (reply.code !== 0 || !view.runDone) {
        const why = reply.code === 0 ? 'the remote program did not finish (no RUN_DONE)' : `connection interrupted (exit ${reply.code ?? '?'})`
        const detail = `credential result cannot be confirmed: ${why} — the submit result is unknown; rerun sync-auth to settle it`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail }
      }
      // Binding verdict: the remote embedded judge cross-checked against the
      // control side's same-source judge.
      const bind = judgeBindConsistent(view, instance)
      if (!bind.ok) {
        const detail = `credentials not synced: target binding failed (${bind.reason}) — start the target instance before syncing; nothing was submitted this run`
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail }
      }
      if (view.engine === 'no-password') {
        const detail = 'credentials not synced: the engine is running but its API password is unreachable (external instance) — engine credentials cannot be written and the binding cannot be proven'
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail }
      }
      // A generation change at submit time (the remote pre re-check refused) →
      // result cannot be confirmed.
      if (view.gen?.pre === false || view.gen?.pre === undefined) {
        const detail = 'credential result cannot be confirmed: the pre-submit generation re-check did not pass — the submit did not happen or its result is unknown; rerun sync-auth to settle it'
        pushLog(id, `sync-auth: ${detail}`)
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail }
      }
      // ── Post-write evidence → six-state verdict ────────────────────────────
      // The (b) baseline = the control-side auth.json **after** the submit (a
      // rotation in between → (a)∧¬(b) → partial).
      const controlFp: Record<string, string> = {}
      try {
        for (const p of enginePushEntries(readFileSync(local.authPath, 'utf8')).providers) controlFp[p.id] = fp12(p.key)
      } catch { /* control file unreadable at this moment: treat (b) as unequal → partial/unknown, never fake verified */ }
      const c = classifyAuthSync({ replies: view.replies, post: view, pushedFp, controlFp })
      rt(id).lastCred = { state: c.credentialState, at: Date.now() }
      // Persisted drift vocabulary (three values; the six states and
      // providerState never enter the store)
      const live = opts.store.get(instance.id) ?? instance
      opts.store.update(instance.id, {
        observed: { ...live.observed, auth: { sync: decideAuthSyncV2({ local: Object.entries(controlFp).map(([pid, fp]) => ({ id: pid, fp })), probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail } }).sync, at: Date.now() } },
      })

      let detail: string
      switch (c.credentialState) {
        case 'verified':
          detail = `credentials verified ${c.effective.length}/${total} (submitted to the same instance at the same generation)${c.notes.length ? `; ${c.notes.join('; ')}` : ''}; fingerprint cross-check agrees${skippedNote}`
          break
        case 'partial':
          detail = `credentials partially effective ${c.effective.length}/${total}; ${[...c.notes].join('; ')}${skippedNote}`
          break
        case 'unknown':
          detail = `credential state cannot be confirmed: ${[...c.notes].join('; ') || 'read-back evidence unusable'} — rerun sync-auth to verify${skippedNote}`
          break
        default:
          detail = `credentials not synced: ${c.notes.join('; ') || 'not confirmed on the engine side'}${skippedNote}`
      }
      pushLog(id, `sync-auth: ${detail}`)
      const ok = c.credentialState === 'verified'
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: entries.skippedOauth, detail, pushedFp }
    },

    /** verify-auth (read-only re-check): **always read-only** — no push, no
     *  file write, no automatic retry, no catch-up push path. Entry parses the
     *  control-side expectation first: an invalid source config → refused, zero
     *  ssh, zero engine requests, zero writes. Then it runs through the **same
     *  bound runner** (mode=verify: binding + credential read-back +
     *  definition-surface read-only endpoints); the binding verdict is
     *  cross-checked between the remote embedded judge and the control side's
     *  same-source judge; missing items / ambiguity / parse failure / process
     *  change never trigger any write. */
    async verifyAuth(id: string, vopts: { pushed?: Record<string, string> } = {}): Promise<SyncAuthOutcome & { provider: ProviderVerifyOutcome }> {
      const instance = need(id)
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath })
      // ── Control-side expectation and baselines are all resolved up front
      // (refused → zero ssh / zero requests / zero writes) ──
      const expectation = extractProviderExpectation(local)
      const controlFp: Record<string, string> = {}
      let controlProviders: Array<{ id: string; key: string }> = []
      if (local.authPresent) {
        try {
          controlProviders = enginePushEntries(readFileSync(local.authPath, 'utf8')).providers
          for (const p of controlProviders) controlFp[p.id] = fp12(p.key)
        } catch { /* control side unreadable right now: baseline degrades to pushed */ }
      }
      const pushedFp = vopts.pushed && Object.keys(vopts.pushed).length > 0 ? { ...vopts.pushed } : controlFp
      const total = Object.keys(pushedFp).length
      const providerSkipped = (reason: string): ProviderVerifyOutcome => ({ state: 'unknown', checks: [], detail: reason })
      const refused = (detail: string, provider: ProviderVerifyOutcome): SyncAuthOutcome & { provider: ProviderVerifyOutcome } => ({
        ok: false, credentialState: 'refused', effective: [], failed: [], pending: [], skippedOauth: [], detail, provider,
      })
      if (expectation.state === 'refused') {
        return refused(`verify-auth: ${expectation.refusedReason ?? 'the control-side expectation cannot be formalized'} — zero ssh, zero engine requests, zero writes`, { state: 'refused', checks: [], detail: expectation.refusedReason ?? 'the definition-surface expectation cannot be formalized' })
      }
      if (total === 0) {
        return refused('verify-auth: no credential baseline to compare against (the first connect pushed none and the control side holds no api credentials) — zero ssh, zero engine requests, zero writes', providerSkipped('credential baseline missing — definition surface unverified'))
      }
      const hasProviders = expectation.state === 'ok'
      // ── The same bound runner (read-only mode): binding + credentials +
      // definition surface ──
      let reply: SshResult
      try {
        // Program body travels over ssh stdin (the win32 CreateProcess single-
        // argv 32,767-char cap).
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: 'verify',
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: hasProviders,
          expected: hasProviders && expectation.model
            ? { pairs: [[expectation.model.providerID, expectation.model.modelID]], providerIds: expectation.providerKeys }
            : { pairs: [], providerIds: hasProviders ? expectation.providerKeys : [] },
        })
        reply = await sshRunWithStdin(instance, run.command, run.payload, { timeoutMs: 45_000 })
      } catch (err) {
        // The outer pushLog already carries the "verify-auth: " prefix — the
        // detail does not repeat it.
        const detail = `failed to reach the remote machine (${(err as Error).message}) — read-back cannot be confirmed`
        pushLog(id, `verify-auth: ${detail}`)
        rt(id).lastCred = { state: 'unknown', at: Date.now() }
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail, provider: providerSkipped('read-back interrupted — definition surface unverified') }
      }
      const view = parseAuthSyncRun(reply.stdout)
      if (reply.code !== 0 || !view.runDone) {
        // Same as above: the outer pushLog carries the prefix; the inner detail
        // does not repeat it.
        const detail = `remote program did not finish (${reply.code === 0 ? 'no RUN_DONE' : `exit ${reply.code ?? '?'}`}) — read-back cannot be confirmed`
        pushLog(id, `verify-auth: ${detail}`)
        rt(id).lastCred = { state: 'unknown', at: Date.now() }
        return { ok: false, credentialState: 'unknown', effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail, provider: providerSkipped('read-back interrupted — definition surface unverified') }
      }
      const bind = judgeBindConsistent(view, instance)
      const c = classifyAuthReadback({ view, bindOk: bind.ok, bindReason: bind.reason, baselineFp: pushedFp, controlFp })
      // ── Definition surface (probed only by verifyAuth; n/a makes zero
      // definition-surface requests) ──
      let provider: ProviderVerifyOutcome
      if (expectation.state === 'n/a') {
        provider = classifyProviderVerify({
          expectation,
          probe: { docs: [], providers: [], models: [], endpoints: [], envFail: [] },
          effectiveIds: c.effective,
          credentialIds: controlProviders.map((p) => p.id),
        })
      } else if (!bind.ok) {
        provider = providerSkipped(`target binding failed (${bind.reason}) — definition surface unverified`)
      } else if (view.engine !== 'running') {
        provider = providerSkipped(view.engine === 'no-password' ? 'the engine is running but its API password is unreachable (external instance) — definition surface unverified' : 'engine state unavailable — definition surface unverified')
      } else {
        provider = classifyProviderVerify({
          expectation,
          probe: view.probe,
          effectiveIds: c.effective,
          credentialIds: controlProviders.map((p) => p.id),
        })
      }
      rt(id).lastCred = { state: c.credentialState, providerState: provider.state, at: Date.now() }
      const live = opts.store.get(instance.id) ?? instance
      opts.store.update(instance.id, {
        observed: { ...live.observed, auth: { sync: decideAuthSyncV2({ local: controlProviders.map((p) => ({ id: p.id, fp: controlFp[p.id]! })).filter((x) => x.fp), probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail } }).sync, at: Date.now() } },
      })
      let detail: string
      switch (c.credentialState) {
        case 'verified':
          detail = `credentials verified ${c.effective.length}/${total} (read-only re-check of the same instance at the same generation)${c.notes.length ? `; ${c.notes.join('; ')}` : ''}`
          break
        case 'partial':
          detail = `credentials partially effective ${c.effective.length}/${total}; ${[...c.notes].join('; ')}`
          break
        case 'refused':
          detail = `credentials not synced: ${c.notes.join('; ') || 'binding failed'}`
          break
        default:
          detail = `credential state cannot be confirmed: ${c.notes.join('; ') || 'read-back evidence unusable'}`
      }
      pushLog(id, `verify-auth: ${detail}; definition surface ${provider.state}`)
      const ok = c.credentialState === 'verified'
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: [], detail, pushedFp, provider }
    },

    logs(id) {
      return rt(id).logs.slice(-LOG_CAP)
    },

    async peerLogs(id, logOpts = {}) {
      const instance = need(id)
      const lines = logOpts.lines && logOpts.lines > 0 ? Math.min(logOpts.lines, 400) : 40
      const r = await ssh(instance, buildPeerLogCommand(instance.appVersion, instance.instancePort, lines), 30_000)
      const parsed = parsePeerLogs(r.stdout)
      if (r.code !== 0) {
        return { ...parsed, ok: false, error: cleanSshNoise(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}` }
      }
      return { ...parsed, ok: true }
    },

    /** The one sanctioned outside write path into the state table (see the
     *  interface note): the service layer's prune / delete+cleanup jobs
     *  announce `cleaning` so a remounted panel can re-attach. */
    announceState(id, state, detail) {
      setState(id, state, detail)
    },

    ensureAll() {
      for (const instance of opts.store.list()) {
        if (!instance.enabled) {
          setState(instance.id, 'disabled')
          continue
        }
        if (instance.restoreOnStart === false) {
          pushLog(instance.id, 'restoreOnStart off: not auto-starting')
          continue
        }
        // Boot restore is background: the host must come up even when a
        // controlled host is unreachable (its own reconnect loop takes over).
        void manager.up(instance.id).catch((err: unknown) => {
          setState(instance.id, 'error', `self-restore failed: ${(err as Error).message}`)
        })
      }
    },

    probeColdAll() {
      const now = Date.now()
      for (const instance of opts.store.list()) {
        if (!instance.enabled) continue
        if (!coldProbeDue(coldProbeAt.get(instance.id), now)) continue
        coldProbeAt.set(instance.id, now)
        // Fire-and-forget: the card turns from "not checked" to its measured
        // state on the next status read; a failure here is a state, not an
        // exception.
        void manager.probe(instance.id).catch((err: unknown) => {
          setState(instance.id, 'error', `cold probe failed: ${(err as Error).message}`)
        })
      }
    },

    dispose() {
      // Detached forwards belong to the machine, not to this process: `ocrc remote
      // down` is the only thing that stops them (a panel restart must not kill
      // tunnels someone still uses).
      if (!detachedForwards) {
        for (const id of runtimes.keys()) {
          const r = rt(id)
          r.stopping = true
          stopExternalMonitor(id)
          stopForward(id)
        }
      }
      for (const [port, proxy] of proxies) {
        void proxy.close().catch(() => { /* closing */ })
        proxies.delete(port)
      }
    },
  }

  // Terminal status on throw: the bodies above write their own verdict for
  // business failures (result.ok === false paths land 'error'/'offline'), but
  // a **thrown** one — the peer going unreachable mid-install is the observed
  // case (ssh timeout → the transport rejects) — escaped every status write
  // and left the runtime table stuck on "provisioning"/"starting". The card
  // badge (sourced from manager.status) then read "installing" forever while
  // the job had already failed. The wrapper lands the error message in the
  // table and rethrows unchanged: the job records the same failure as before,
  // only the badge now tells the truth too.
  const terminalOnThrow = <T,>(id: string, run: () => Promise<T>): Promise<T> =>
    run().catch((err: unknown) => {
      setState(id, 'error', (err as Error).message)
      throw err
    })
  const applyInner = manager.apply.bind(manager)
  manager.apply = (id, opts) => terminalOnThrow(id, () => applyInner(id, opts))
  const upgradeInner = manager.upgrade.bind(manager)
  manager.upgrade = (id, opts) => terminalOnThrow(id, () => upgradeInner(id, opts))
  const upInner = manager.up.bind(manager)
  manager.up = (id, opts) => terminalOnThrow(id, () => upInner(id, opts))
  // plan too: it writes 'checking' before its probes, and a transport throw
  // past the unreachable branch (a probe command rejecting) otherwise left the
  // card stuck on "checking" while the job was already terminal — the probe
  // path itself only corrects an 'online' state, never 'checking'.
  const planInner = manager.plan.bind(manager)
  manager.plan = (id) => terminalOnThrow(id, () => planInner(id))

  return manager
}
