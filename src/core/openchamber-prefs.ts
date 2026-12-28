/**
 * OpenChamber preference carry — control side → remote `~/.config/openchamber`.
 *
 * The control side's openchamber files are read-only inputs; the remote copies
 * are backed up, replaced atomically and verified by reading them back. The
 * four files have distinct merge rules:
 *   · settings.json      remote ∪ filtered-local (local wins; machine-local
 *                        and credential keys never travel; a remote key that
 *                        already exists is preserved even if blocked);
 *   · preferences.json   fields-level merge (local fields win; remote-only
 *                        fields and unknown top-level keys survive);
 *   · routing.json       local text verbatim (strict remote schema);
 *   · plugin-switches.json local text verbatim + plugin-switches.json.last-good.
 */

import { isDeepStrictEqual } from 'node:util'

export const PREFS_CARRY_FILES = ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'] as const
export type PrefsCarryFile = (typeof PREFS_CARRY_FILES)[number]

/** Written right after plugin-switches.json when that file is selected. */
export const PREFS_LAST_GOOD_FILE = 'plugin-switches.json.last-good' as const
/** Fixed read/apply order on the remote (last-good appended after its main file). */
export const PREFS_REMOTE_FILES = [
  'settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json', PREFS_LAST_GOOD_FILE,
] as const
export type PrefsRemoteFile = (typeof PREFS_REMOTE_FILES)[number]

export type PrefsFileState = 'new' | 'same' | 'changed' | 'merged' | 'missing-local' | 'unknown'

export interface PrefsFilePlan {
  file: PrefsCarryFile
  local: boolean
  remote: boolean
  state: PrefsFileState
  detail?: string
  settings?: { changed: number; added: number; keptRemote: number }
}

export interface PrefsInfoOutcome {
  ok: boolean
  detail?: string
  files: PrefsFilePlan[]
  notes: string[]
}

export interface PrefsSyncOutcome {
  ok: boolean
  detail: string
  wrote: PrefsCarryFile[]
  backup?: string
  plan?: PrefsFilePlan[]
  notes: string[]
}

export interface PrefsPlanResult {
  plans: PrefsFilePlan[]
  notes: string[]
  errors: Array<{ file: PrefsCarryFile; message: string }>
}

// ── settings.json blacklists ─────────────────────────────────────────────────

/** Keys that must never leave the control side (credentials, machine identity,
 *  local paths/process choices). Prefix families cover whole credential blocks. */
export const SETTINGS_BLOCKED_KEYS: readonly string[] = [
  'desktopUiPassword', 'managedRemoteTunnelToken', 'managedRemoteTunnelPresetTokens', 'desktopLocalClientToken',
  'privateRelay', 'ghCliActive', 'ghCliDisabled', 'ghCliLogin', 'lastDirectory', 'homeDirectory', 'projects',
  'activeProjectId', 'pinnedDirectories', 'securityScopedBookmarks', 'opencodeBinary', 'useGlobalOpenCodeService',
  'skillCatalogs', 'defaultGitIdentityId', 'outboundProxyUrl', 'terminalShell', 'terminalLoginShells',
  'isolatedSpacesSshHost', 'openInAppId', 'nodeProjectsRoot', 'machinePreviewDomain', 'managedLocalTunnelConfigPath',
  'githubClientId', 'githubScopes', 'openCodeUpdateToastDismissedVersion', 'autoDeleteLastRunAt', 'autoDeleteEnabled',
  'autoDeleteAfterDays', 'mobileKeyboardMode', 'inputBarOffset',
]

export const SETTINGS_BLOCKED_PREFIXES: readonly string[] = [
  'desktop', 'auth', 'tunnel', 'managedRemoteTunnel', 'stt', 'sessionRetention',
]

/** Device-local UI state: real settings keys upstream defines, but per-machine
 *  window/sidebar/session state that should not follow a profile to a peer. */
export const SETTINGS_DEVICE_LOCAL_KEYS: readonly string[] = [
  'theme', 'isSidebarOpen', 'sidebarFoldedForExpandedZone', 'sidebarWidth', 'contextPanelByDirectory',
  'contextZoneSizes', 'contextZoneExpandedChatSizes', 'contextRailOrder', 'contextRailHiddenSurfaces',
  'mobileWorkspaceTabOrder', 'mobileWorkspaceHiddenTabs', 'mobileWorkStatusHiddenSections', 'contextSurfaceZones',
  'sharedContextPanels', 'contextEditorTreeVisible', 'contextEditorVisible', 'contextEditorTreeWidth',
  'gitSidebarWidth', 'gitShowAllRepositories', 'workflowsSidebarWidth', 'lastGitPanelScope',
  'workStatusExpandedSections', 'messageQueueExpanded', 'workStatusScrollTop', 'isSessionSwitcherOpen',
  'sidebarSection', 'settingsPage', 'settingsHasOpenedOnce', 'settingsProjectsSelectedId',
  'settingsRemoteInstancesSelectedId', 'isSessionCreateDialogOpen', 'autoDeleteLastRunAt', 'messageLimit',
  'walkthroughTocWidth', 'diffFileListMode', 'diffFileTreeWidth', 'showTerminalQuickKeysOnDesktop', 'dockBadgeEnabled',
  'alwaysShowScrollbars', 'mobileKeepScreenAwake', 'questionsInChat', 'agentMemoryViewedAt', 'lastSelectedModelOrigin',
]

const BLOCKED_KEY_SET = new Set(SETTINGS_BLOCKED_KEYS)
const DEVICE_LOCAL_KEY_SET = new Set(SETTINGS_DEVICE_LOCAL_KEYS)

/** Whether a settings.json key may be carried to the remote. Upstream additions
 *  of machine-local or credential keys must be added to the tables above (the
 *  unit tests pin the tables). */
export function isCarriedSettingKey(key: string): boolean {
  if (BLOCKED_KEY_SET.has(key)) return false
  if (SETTINGS_BLOCKED_PREFIXES.some((prefix) => key.startsWith(prefix))) return false
  if (DEVICE_LOCAL_KEY_SET.has(key)) return false
  return true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function filterCarriedSettings(doc: unknown): Record<string, unknown> {
  if (!isPlainObject(doc)) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(doc)) {
    if (isCarriedSettingKey(key)) out[key] = value
  }
  return out
}

/** Remote settings ∪ filtered local settings: local keys win, remote-only keys
 *  survive (including a blocked key the remote already holds — we never delete
 *  on the remote), and the blacklist is applied again here so no caller can
 *  sneak a blocked key through. */
export function mergeSettings(remote: unknown, localFiltered: unknown): Record<string, unknown> {
  const base = isPlainObject(remote) ? remote : {}
  const local = filterCarriedSettings(localFiltered)
  return { ...base, ...local }
}

/** Fields-level merge for preferences.json: remote unknown top-level keys and
 *  remote-only fields survive; local fields win; version is fixed at 1. */
export function mergePreferences(remote: unknown, local: unknown): Record<string, unknown> {
  const base = isPlainObject(remote) ? remote : {}
  const localDoc = isPlainObject(local) ? local : {}
  const remoteFields = isPlainObject(base.fields) ? base.fields : {}
  const localFields = isPlainObject(localDoc.fields) ? localDoc.fields : {}
  return { ...base, version: 1, fields: { ...remoteFields, ...localFields } }
}

/**
 * Strip updatedAt timestamps recursively from a preferences document (each
 * preference field object and each `surfaces.<name>` object). Two documents
 * that differ only in timestamps compare equal — so do read-backs after the
 * remote rewrites updatedAt.
 */
export function stripPreferenceUpdatedAt(doc: unknown): Record<string, unknown> {
  if (!isPlainObject(doc)) return {}
  const out: Record<string, unknown> = { ...doc }
  if (!isPlainObject(doc.fields)) {
    out.fields = {}
    return out
  }
  const fields: Record<string, unknown> = {}
  for (const [key, rawField] of Object.entries(doc.fields)) {
    if (!isPlainObject(rawField)) {
      fields[key] = rawField
      continue
    }
    const field: Record<string, unknown> = { ...rawField }
    delete field.updatedAt
    if (isPlainObject(field.surfaces)) {
      const surfaces: Record<string, unknown> = {}
      for (const [surfaceName, rawSurface] of Object.entries(field.surfaces)) {
        if (!isPlainObject(rawSurface)) {
          surfaces[surfaceName] = rawSurface
          continue
        }
        const surface: Record<string, unknown> = { ...rawSurface }
        delete surface.updatedAt
        surfaces[surfaceName] = surface
      }
      field.surfaces = surfaces
    }
    fields[key] = field
  }
  out.fields = fields
  return out
}

function deepEqual(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(a, b)
}

function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text)
    return isPlainObject(value) ? { ok: true, value } : { ok: false }
  } catch {
    return { ok: false }
  }
}

function parsePreferencesDoc(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const parsed = parseJsonObject(text)
  if (!parsed.ok) return parsed
  if (parsed.value.fields !== undefined && !isPlainObject(parsed.value.fields)) return { ok: false }
  return parsed
}

// ── Plan (shared by prefsInfo and syncPrefs dry-run) ─────────────────────────

/** Apply file order on the remote: the four files in PREFS_CARRY_FILES order,
 *  with plugin-switches.json.last-good appended when plugin-switches.json is
 *  among them. */
export function prefsApplyOrder(files: readonly PrefsCarryFile[]): PrefsRemoteFile[] {
  const wanted = new Set<PrefsCarryFile>(files)
  const out: PrefsRemoteFile[] = []
  for (const file of PREFS_CARRY_FILES) {
    if (wanted.has(file)) out.push(file)
  }
  if (wanted.has('plugin-switches.json')) out.push(PREFS_LAST_GOOD_FILE)
  return out
}

function droppedKeysDetail(localObj: Record<string, unknown>, remoteObj: Record<string, unknown>): string | undefined {
  const dropped = Object.keys(remoteObj).filter((key) => !(key in localObj)).sort()
  return dropped.length > 0 ? `will be dropped: ${dropped.join(', ')}` : undefined
}

/**
 * Compute the carry plan for all four files.
 *
 * `remoteUnreadable` (ssh failure / unreachable) marks every file `unknown`
 * even when the local file is missing — an unreadable remote is never reported
 * as "missing locally" masquerading as a complete plan. Corrupt JSON yields an
 * `unknown` plan entry plus an error entry naming the file; the caller turns
 * errors into `ok:false`.
 */
export function planPrefsCarry(input: {
  local: Partial<Record<PrefsCarryFile, string>>
  remote: Partial<Record<PrefsCarryFile, string>>
  remoteUnreadable?: boolean
}): PrefsPlanResult {
  const plans: PrefsFilePlan[] = []
  const notes: string[] = []
  const errors: Array<{ file: PrefsCarryFile; message: string }> = []

  for (const file of PREFS_CARRY_FILES) {
    const localText = input.local[file]
    const remoteText = input.remote[file]
    const localPresent = typeof localText === 'string'
    const remotePresent = typeof remoteText === 'string'

    if (input.remoteUnreadable) {
      plans.push({ file, local: localPresent, remote: false, state: 'unknown', detail: 'remote preference files unreadable' })
      continue
    }
    if (!localPresent) {
      plans.push({ file, local: false, remote: remotePresent, state: 'missing-local' })
      continue
    }
    const localParsed = file === 'preferences.json' ? parsePreferencesDoc(localText) : parseJsonObject(localText)
    if (!localParsed.ok) {
      const message = `control-side ${file} is not valid JSON`
      errors.push({ file, message })
      plans.push({ file, local: true, remote: remotePresent, state: 'unknown', detail: message })
      continue
    }
    if (!remotePresent) {
      plans.push({ file, local: true, remote: false, state: 'new' })
      continue
    }
    const remoteParsed = file === 'preferences.json' ? parsePreferencesDoc(remoteText) : parseJsonObject(remoteText)
    if (!remoteParsed.ok) {
      const message = `remote ${file} is not valid JSON`
      errors.push({ file, message })
      plans.push({ file, local: true, remote: true, state: 'unknown', detail: message })
      continue
    }
    const localObj = localParsed.value
    const remoteObj = remoteParsed.value

    if (file === 'settings.json') {
      const filtered = filterCarriedSettings(localObj)
      const merged = mergeSettings(remoteObj, filtered)
      if (deepEqual(merged, remoteObj)) {
        plans.push({ file, local: true, remote: true, state: 'same' })
      } else {
        const remoteKeys = Object.keys(remoteObj)
        let changed = 0
        let added = 0
        for (const [key, value] of Object.entries(filtered)) {
          if (!(key in remoteObj)) added += 1
          else if (!deepEqual(value, remoteObj[key])) changed += 1
        }
        const keptRemote = remoteKeys.filter((key) => !(key in filtered)).length
        plans.push({
          file, local: true, remote: true, state: 'merged',
          detail: `changed ${changed}, added ${added}, keptRemote ${keptRemote}`,
          settings: { changed, added, keptRemote },
        })
      }
      continue
    }

    if (file === 'preferences.json') {
      const merged = mergePreferences(remoteObj, localObj)
      const same = deepEqual(stripPreferenceUpdatedAt(merged), stripPreferenceUpdatedAt(remoteObj))
      plans.push({ file, local: true, remote: true, state: same ? 'same' : 'changed' })
      continue
    }

    if (file === 'routing.json') {
      const same = deepEqual(localObj, remoteObj)
      const detail = droppedKeysDetail(localObj, remoteObj)
      plans.push({ file, local: true, remote: true, state: same ? 'same' : 'changed', ...(detail ? { detail } : {}) })
      continue
    }

    // plugin-switches.json
    const same = deepEqual(localObj, remoteObj)
    const parts: string[] = []
    const dropped = droppedKeysDetail(localObj, remoteObj)
    if (dropped) parts.push(dropped)
    if (!deepEqual(localObj.disabled, remoteObj.disabled)) {
      const localCount = Array.isArray(localObj.disabled) ? localObj.disabled.length : 0
      const remoteCount = Array.isArray(remoteObj.disabled) ? remoteObj.disabled.length : 0
      parts.push(`disabled differs: local state overrides (local ${localCount}, remote ${remoteCount})`)
    }
    plans.push({ file, local: true, remote: true, state: same ? 'same' : 'changed', ...(parts.length > 0 ? { detail: parts.join('; ') } : {}) })
  }

  return { plans, notes, errors }
}

// ── Remote scripts ───────────────────────────────────────────────────────────

/** B1 — read the five remote files (four carry files + plugin-switches.json
 *  .last-good) in one read-only pass. Missing files are reported explicitly. */
export function buildPrefsReadScript(): string {
  const lines: string[] = ['D="$HOME/.config/openchamber"']
  for (const name of PREFS_REMOTE_FILES) {
    lines.push(`if [ -f "$D/${name}" ]; then echo "OCRC_FILE ${name} BEGIN"; base64 < "$D/${name}"; echo; echo "OCRC_FILE ${name} END"; else echo "OCRC_MISSING ${name}"; fi`)
  }
  return lines.join('\n') + '\n'
}

/** Parse B1's stdout into decoded file texts (registered names only). */
export function parsePrefsReadOutput(stdout: string): Partial<Record<PrefsRemoteFile, string>> {
  const known = new Set<string>(PREFS_REMOTE_FILES)
  const out: Partial<Record<PrefsRemoteFile, string>> = {}
  let current: PrefsRemoteFile | undefined
  let chunks: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (current === undefined) {
      const begin = /^OCRC_FILE (\S+) BEGIN$/.exec(line)
      if (begin && known.has(begin[1])) {
        current = begin[1] as PrefsRemoteFile
        chunks = []
        continue
      }
      const missing = /^OCRC_MISSING (\S+)$/.exec(line)
      if (missing && known.has(missing[1])) {
        delete out[missing[1] as PrefsRemoteFile]
      }
      continue
    }
    const end = /^OCRC_FILE (\S+) END$/.exec(line)
    if (end && end[1] === current) {
      out[current] = Buffer.from(chunks.join(''), 'base64').toString('utf8')
      current = undefined
      chunks = []
      continue
    }
    if (line !== '') chunks.push(line)
  }
  return out
}

const SAFE_BACKUP_TAG = /^[A-Za-z0-9._-]+$/

/** B2 — back up the remote files to `~/.ocrc/backups/openchamber-prefs/<tag>/`
 *  (0700/0600), then atomically move the staged files from the tar stdin into
 *  `~/.config/openchamber` (creating the directory when absent). */
export function buildPrefsApplyScript(o: { applyFiles: readonly PrefsRemoteFile[]; backupTag: string }): string {
  if (typeof o.backupTag !== 'string' || !SAFE_BACKUP_TAG.test(o.backupTag)) throw new Error(`unsafe backup tag: ${String(o.backupTag)}`)
  if (o.applyFiles.length === 0) throw new Error('applyFiles is empty')
  let previousIndex = -1
  for (const file of o.applyFiles) {
    const index = (PREFS_REMOTE_FILES as readonly string[]).indexOf(file)
    if (index < 0) throw new Error(`unsupported preference file: ${String(file)}`)
    if (index <= previousIndex) throw new Error(`applyFiles must be in remote order: ${String(file)}`)
    previousIndex = index
  }
  const list = o.applyFiles.join(' ')
  return [
    'set -eu',
    'umask 077',
    'D="$HOME/.config/openchamber"',
    `B="$HOME/.ocrc/backups/openchamber-prefs/${o.backupTag}"`,
    'S="$D/.ocrc-prefs-sync.$$"',
    'trap \'rm -rf "$S"\' EXIT',
    'mkdir -p "$D" "$B" "$S"',
    'tar -xzf - -C "$S"',
    `for f in ${list}; do`,
    '  if [ -f "$D/$f" ]; then cp -p "$D/$f" "$B/$f"; chmod 600 "$B/$f"; fi',
    'done',
    `for f in ${list}; do`,
    '  if [ -f "$S/$f" ]; then chmod 600 "$S/$f"; mv "$S/$f" "$D/$f"; echo "wrote: $f"; fi',
    'done',
    'echo "backup: $B"',
    'echo "ocrc-prefs: applied"',
  ].join('\n') + '\n'
}
