/**
 * English word list for the guest UI.
 *
 * Every user-visible string in the panel and the status rail lives here; the
 * zh-CN table (`./zh-CN.ts`) must carry exactly the same keys, which the
 * `Wordlist` type enforces at compile time. Parameterized copy is a function,
 * so word order can differ per language.
 *
 * House rules for both word-list files:
 * - string values use single or double quotes only — never backticks (the
 *   bundle CJK audit extracts quoted literals to build its allow-list);
 * - this file stays ASCII-only English; zh-CN.ts is the single CJK-exempt
 *   file in the repository.
 */
export const en = {
  // -- panel shell ----------------------------------------------------------
  /** Banner title when the guest bridge never came up (body = error detail). */
  panelBridgeErrorTitle: 'Panel could not reach the host',
  /** Placeholder while the host bridge is still connecting. */
  connectingToHost: 'Connecting to the host…',
  /** Error-channel sentinel for requests fired before the bridge exists. */
  bridgeNotReady: 'Host bridge is not ready',
  /** Runtime document title (the staged index.html ships this same English default). */
  docTitle: 'OCRC Remote',

  // -- status rail ----------------------------------------------------------
  /** Shown when the background service cannot be reached at all. */
  statusOfflineHint: 'Cannot reach the OCRC background service — restarting the OpenChamber desktop app starts it again',
  /** Empty rail: no servers registered. */
  statusNoServers: 'No servers yet',

  // -- shared state words (panel + status rail) -----------------------------
  stateOnline: 'Online',
  stateStarting: 'Starting',
  stateProvisioning: 'Installing',
  stateChecking: 'Checking',
  stateOffline: 'Stopped',
  stateDisabled: 'Disabled',
  stateNotChecked: 'Not checked',
  stateError: 'Error',
  /** Prune / delete+cleanup jobs announce this state while they run (an honest
   *  word for "deleting old version directories", never "installing"). */
  stateCleaning: 'Cleaning up',
  /** Fall-back noun for facts nobody observed (version, mode, …). */
  commonUnknown: 'unknown',

  // -- operation-console phase words ---------------------------------------
  phaseChecking: 'Checking',
  phaseProvisioning: 'Installing',
  phaseStarting: 'Starting',
  phaseCleaning: 'Cleaning up',
  phaseOnline: 'Done',
  phaseError: 'Failed',

  // -- network words --------------------------------------------------------
  netNotProbed: 'not probed',
  netRelay: 'relayed through this machine',
  netDirect: 'direct',

  // -- egress policy (human words for the enum) -----------------------------
  egressAuto: 'Automatic',
  egressRelay: 'Force relay through this machine',
  egressDirect: 'Force direct',

  // -- build tier -----------------------------------------------------------
  tierUndecided: 'Not determined',
  tierLegacy: 'Legacy compatibility build (terminal component rebuilt for older glibc)',
  tierModern: 'Standard build',

  // -- remote-instance panel -------------------------------------------------
  // Page shell + list
  pageIntro: 'Install OpenChamber on a remote machine, then use a pairing link to add it to the app.',
  serversHeading: 'Servers',
  loadingList: 'Reading…',
  serversCount: (n: number) => String(n) + (n === 1 ? ' server' : ' servers'),
  serversNone: 'None added yet',
  addServer: 'Add server',
  refreshLabel: 'Refresh',
  emptyTitle: 'No servers yet',
  emptyBody: 'One record per remote machine. Once installed, add it to the app with a pairing link and it appears under "Other OpenChamber servers".',
  loadFailTitle: 'Cannot reach the OCRC background service',
  loadFailBody: (msg: string) => msg + '. This background service starts with the OpenChamber desktop app: restarting the app (or re-enabling OCRC in the extension settings) brings it back.',
  retryLabel: 'Retry',
  errorTitle: 'Something went wrong',
  noHostOpenUi: 'OpenChamber desktop not connected — cannot open the UI',
  noHostClipboard: 'OpenChamber desktop not connected — cannot write the clipboard',

  // Card head + fact rows
  needsAttention: 'Needs attention',
  attentionStartFail: 'Last start failed — find the cause before starting again',
  attentionConsent: 'Start is missing pieces — waiting for confirmation',
  attentionAuthDrift: 'Credentials differ from the controller — "Sync credentials" on the card realigns them',
  attentionPlanFails: (n: number) => 'Check has ' + String(n) + ' failing item(s) — see the check results',
  rowAddress: 'Address',
  loginByKey: 'Key login',
  loginByPassword: 'Password login',
  rowOpenchamber: 'OpenChamber',
  rowOpencode: 'OpenCode',
  pinnedVersion: (v: string) => 'pinned to ' + v,
  rowNetwork: 'Network',
  rowState: 'State',
  rowCheck: 'Last check',
  checkPass: 'Pass',
  checkAt: (time: string) => `Checked ${time}`,
  checkFail: (detail: string) => `Check failed: ${detail}`,
  rowNext: 'Next step',
  nextAfterFail: 'Check "Logs" or "Check updates" first to find the cause',
  lastStartFailed: (msg: string) => 'Last start failed' + (msg ? ' — ' + msg : ''),
  nextReuseStart: 'Starting reuses the install without restarting',
  lastSeenOnline: (app: string, upgradeTail: string) => 'Was online (' + app + ')' + upgradeTail,
  upgradeTail: (v: string) => ' · upgradable to ' + v,
  nextStartOrUpgrade: (v: string) => 'Start the current version, or upgrade to ' + v,
  installedAt: (v: string) => 'Installed (' + v + ')',
  nextStartThenPair: 'Start → create pairing link',
  rowAuth: 'Credentials',
  authDriftTitle: (reason: string) => 'Differ from the controller' + (reason ? ' — ' + reason : ''),
  authDriftSub: '"Sync credentials" copies the local auth.json to the remote (owner-readable 0600); OpenCode applies it at runtime immediately.',
  syncAuth: 'Sync credentials',

  // Write locks (per-card mutual exclusion reasons) + busy words
  writeLockTitle: (busy: string) => '"' + busy + '" is running — writes to this machine are locked until it finishes',
  startLockTitle: (msg: string) => 'Last start failed — ' + msg + '; check "Logs" or "Check updates" in the "More" menu for the cause before starting again',
  busyUp: 'Start',
  busyDown: 'Stop',
  busyUpgrade: 'Upgrade',
  busyApply: 'Install',
  busyDelete: 'Remove',
  busySyncConfig: 'Sync config',
  busyDryRun: 'Sync dry-run',
  busyPullFiles: 'Pull selected',
  busyPullDry: 'Pull dry-run',
  busySyncAuth: 'Sync credentials',
  busyLanClose: 'Retract LAN port rule',
  busyPairlink: 'Create pairing link',
  busyPaircard: 'Create pairing link',
  busyIgnoreAdd: 'Add ignore rule',
  busyIgnoreRemove: 'Remove ignore rule',
  busyPatch: 'Edit instance settings',
  busySave: 'Save form',
  /** Real prune run (write): the "Clean up old versions" job's busy word. */
  busyPrune: 'Clean up old versions',
  /** Remove + cleanup job (one delete job carrying payload.cleanup). */
  busyDeleteCleanup: 'Remove + cleanup',
  /** Gate reads (ext/prefs sync buttons run a fresh dry-run before deciding):
   *  the trigger button's title while the read is in flight — inline and
   *  light, never a modal. */
  popupPreparing: 'Reading the plan…',
  /** A failed preparation read inside a popup: the popup's own banner title
   *  (the service's own message is the body) + a Retry action; the popup
   *  never closes itself on failure. */
  popupPrepFailed: 'Could not read the plan',
  popupRetry: 'Retry',
  maskLinkSuffix: '(masked — press Show to reveal)',

  // ssh identity picker
  sshIdLoading: 'Reading local ssh identities…',
  sshIdEmpty: 'No SSH config Host entries and no local keys found — type a key path below.',
  sshAliasNone: 'No SSH config Host entries found',
  sshIdListError: 'Local ssh identity enumeration failed — you can enter a key path directly',
  sshIdListLabel: 'Key identity candidates',
  sshIdFilterLabel: 'Search aliases or keys',
  /** The filter's placeholder (the visible hint); the aria-label stays
   *  sshIdFilterLabel — one string must not do both jobs. Ellipsis follows the
   *  in-repo loading/hint convention. */
  sshIdFilterPlaceholder: 'Search aliases or keys…',
  sshFilterEmpty: 'No candidates match',
  keyRecentSuffix: (name: string) => name + ' — recently used',
  sshKeyPathLabel: 'Key path',
  sshKeyPathPlaceholder: '~/.ssh/id_ed25519 or any absolute path…',
  sshKeyPathAliasHelper: 'An alias pick fills this path from ~/.ssh/config; typing any path by hand works too — a key may live anywhere.',
  sshAliasBadge: (name: string) => 'Linked to Host ' + name,
  sshAliasUnlink: 'Unlink',
  sshAliasEditHint: 'Editing any field unlinks the alias and dials exactly what is filled',

  // Diff tree rows
  diffTypeFile: 'File',
  diffTypeDir: 'Directory',
  diffFileCount: (n: number) => String(n) + (n === 1 ? ' file' : ' files'),
  segDirectionLabel: (name: string) => 'Which side wins: ' + name,
  segActionLabel: (name: string) => 'What happens: ' + name,
  segPush: 'Push over',
  segPull: 'Pull back',
  segPullOnly: 'Pull only',
  segDelete: 'Delete',
  diffIgnore: 'Ignore',
  /** The bare tree-caret button's accessible name (aria-expanded carries the
   *  state; the name carries the control). */
  treeCaretLabel: (name: string) => 'Expand or collapse ' + name,

  // Operation console
  consoleRunningTitle: 'Still running — open to watch live progress',
  /** The collapsed running chip: label · [segment-scoped percent] · stopwatch.
   *  The middle slot is the exact per-transfer readout (empty when the transfer's
   *  total is unknown — no fabricated percent). */
  consoleRunningChip: (label: string, segment: string, elapsed: string) => label + (segment ? ' · ' + segment : '') + ' · running ' + elapsed,
  consoleChipLine: (label: string, tail: string) => label + ': ' + tail,
  consoleCollapse: 'Collapse',
  consoleLogHide: (n: number) => 'Hide logs (' + String(n) + ')',
  consoleLogShow: (n: number) => 'Console log (' + String(n) + ')',
  consoleNoLogs: '(no logs yet — an operation that just started may wait for the first poll)',
  consoleCopyLogs: 'Copy logs',
  // Install step progress (apply jobs): labels come from the manager's real
  // step events; the reuse mode says "check" because it never pushes bytes.
  stepsTrackLabel: 'Install progress',
  stepsCounter: (n: number, total: number) => `${n}/${total} steps`,
  applyStepProbe: 'Probe environment',
  applyStepPushRuntime: 'Push Node runtime',
  applyStepInstallEngine: 'Install OpenCode',
  applyStepPushApp: 'Push OpenChamber',
  applyStepComponents: 'Install components',
  applyStepCheckRuntime: 'Check Node runtime',
  applyStepVerifyEngine: 'Verify OpenCode version',
  applyStepCheckApp: 'Check OpenChamber version',
  consoleFailedTitle: (label: string) => label + ' failed',

  // Post-start verification line
  credVerified: 'credentials verified',
  credStaged: 'credentials staged, pending verification',
  credPartial: 'credentials partially applied',
  credFailed: 'credential sync failed',
  credRefused: 'credentials not synced',
  credUnknown: 'credentials cannot be confirmed',
  verifyProviderNa: 'provider/default model not compared — the controller has none configured',
  verifyProviderPartial: 'provider/default model checks incomplete — re-run verify-auth',
  verifyProviderRefused: 'provider/default model expectations could not be formalized — fix the config and re-run',
  verifyProviderVerified: 'provider/default model definitions verified',
  verifyProviderDefOk: 'provider/default model checks passed — the credential side did not fully pass',
  verifyProviderUnknown: 'provider/default model evidence unavailable — re-run verify-auth later',
  verifyLine: (cred: string, def: string) => 'HTTP healthy; ' + cred + '; ' + def,

  // Add/edit form
  editServer: (name: string) => 'Edit ' + name,
  formSectionConnect: 'Connection',
  fieldName: 'Server name',
  namePlaceholder: 'server.example.net (empty → user@host)',
  fieldHost: 'Host',
  hostPlaceholder: '192.0.2.10 or hostname',
  fieldUser: 'Login user',
  userPlaceholder: 'demo (empty = current user)',
  formSectionLogin: 'Login',
  fieldAuthMode: 'Login method',
  authKey: 'Key',
  authKeyHint: 'Uses the local ~/.ssh keys and ssh-agent (no password prompt)',
  authPassword: 'Password',
  authPasswordHint: 'Stored only in the controller-local record ~/.ocrc/remote-instances.json (0600) and filled in automatically at login; never written to the remote machine and never echoed by the API',
  fieldSshPassword: 'SSH password',
  sshPasswordKeep: 'empty = keep current',
  sshPasswordNew: 'Remote account password',
  sshPasswordHelper: 'Password mode disables public-key auth: otherwise a passphrase-protected key is tried first and its error would look unrelated to the password.',
  advancedToggle: 'Advanced (optional)',
  fieldSshPort: 'SSH port',
  fieldProvision: 'Install method',
  provisionPush: 'Push install',
  provisionPushHint: 'The controller pushes the runtime + a pinned OpenCode + OpenChamber over; the remote machine needs no internet access',
  provisionReuse: 'Reuse installed',
  provisionReuseHint: 'Not a single byte is pushed: only the runtime/app/OpenCode are checked and OpenCode is pinned to the installed version',
  fieldEgress: 'Network mode',
  egressAutoForm: 'Automatic (probe the remote machine)',
  egressAutoHint: 'Recommended: direct when the remote machine can reach the internet on its own',
  egressRelayForm: 'Relay through this machine',
  egressRelayHint: 'For remote machines that cannot reach the internet at all',
  egressDirectForm: 'Direct',
  egressDirectHint: 'The remote machine has internet access; this machine does not relay',
  fieldBind: 'Access scope',
  bindLoopback: 'Forwarding only (default)',
  bindLoopbackHint: 'The instance listens only on the remote 127.0.0.1: port forwarding and the official relay, never exposed',
  bindLan: 'LAN direct',
  bindLanHint: 'The instance listens on 0.0.0.0: devices on the same LAN can connect directly at http://<remote-ip>:<port>',
  bindLanWarning: 'This exposes the remote UI to every device on the same LAN: no TLS, the UI password is the only gate; the firewall gains a permanent allow rule for it (retractable later with "Close LAN port"). Trusted internal networks only; takes effect at the next start.',
  fieldInstancePort: 'Remote port',
  instancePortHelper: (def: number) => 'The port OpenChamber uses on the remote machine, default ' + String(def) + '; occupancy is reported by the check (stated when observed, admitted when not)',
  fieldLocalPort: 'Local port',
  localPortHelper: (free: number, taken: string) => 'The port on this computer leading to it, measured free: ' + String(free) + '; taken: ' + taken,
  portTakenNone: 'none',
  formSectionBehavior: 'Connection behavior',
  switchReconnect: 'Auto-reconnect',
  switchRestore: 'Restore after service restart',
  formSectionAuto: 'Decided automatically (not options)',
  autoTierLine: (glibcNote: string, runtime: string) => 'Compatibility tier: decided by the remote machine glibc' + glibcNote + ' · Runtime: node v' + runtime,
  autoTierGlibcNote: ' (glibc < 2.31 → legacy compatibility build, terminal component rebuilt)',
  pinLineLatest: (v: string, pin: string, engineTail: string) => 'OpenChamber pinned version: channel latest ' + v + ' (installed on add; upgrades can always reach the channel latest) · OpenCode: installs ' + pin + engineTail,
  pinEngineFollowVer: (v: string) => ', upgrades follow the channel (current latest ' + v + ', never downgrades)',
  pinEngineFollow: ', upgrades follow the channel (never downgrades)',
  pinLineError: (err: string, app: string, pin: string) => 'OpenChamber pinned version: channel latest unknown (' + err + ') — add falls back to ' + app + ' · OpenCode: installs ' + pin,
  pinLinePlain: (app: string, pin: string) => 'OpenChamber pinned version: ' + app + ' · OpenCode: installs ' + pin,
  uiPasswordNote: 'UI password: generated on add and stored only on the controller; view and copy it in the card\'s "UI password" section (needed when opening the remote UI in a browser).',
  saveLabel: 'Save',
  addLabel: 'Add',
  cancelLabel: 'Cancel',
  saveLockTitle: (busy: string) => '"' + busy + '" is running — writes to this machine are locked until it finishes; save again later',
  errHostRequired: 'Host address is required',
  errInvalidPort: 'SSH port is invalid',

  // Card actions + "···" menu
  checkAndInstall: 'Check & install',
  openUi: 'Open UI',
  start: 'Start',
  stop: 'Stop',
  checkUpdates: 'Check updates',
  createPairLink: 'Create pairing link',
  logsLabel: 'Logs',
  moreLabel: 'More',
  editLabel: 'Edit',
  removeServer: 'Remove server',
  configDiffLabel: 'Config diff & sync',
  uiPasswordLabel: 'UI password',
  upgradeTo: (v: string) => 'Upgrade to ' + v,
  disabledHint: (id: string) => 'Instance disabled — run ocrc remote set ' + id + ' --enabled true first, then start or check',

  // Upgrade + remove confirmations
  upgradeAction: 'Upgrade',
  upgradeEngineAction: 'Upgrade OpenCode',
  upgradeEngineTo: (v: string) => 'Upgrade OpenCode to ' + v,
  upgradeConfirmTitle: (v: string) => 'Upgrade to ' + v + '?',
  upgradeEngineConfirmTitle: (v: string) => 'Upgrade OpenCode to ' + v + '?',
  upgradeConfirmBtn: (v: string) => 'Confirm upgrade to ' + v,
  upgradeEngineConfirmBtn: (v: string) => 'Confirm OpenCode upgrade to ' + v,
  upgradeLead: 'Writes to the remote machine; an online instance restarts automatically to load the new version.',
  upgradeLeadEngineOnly: 'Installs the newer OpenCode engine on the remote machine; an online instance restarts automatically to load it. OpenChamber version does not change and old version slots stay untouched.',
  upgradeKvTransition: (from: string, to: string) => from + ' -> ' + to,
  upgradeKvUnchanged: (v: string) => v + ' (unchanged)',
  upgradeKvSlot: 'Old version slot',
  upgradeSlotKeepShort: 'Kept — roll back to the old version if something breaks',
  upgradeSlotCleanShort: 'Cleaned up automatically after a successful upgrade',
  upgradeSlotNotTouched: 'Untouched (OpenChamber version does not change)',
  upgradeEngineLatestShort: 'Follows channel (unchanged when already latest)',
  upgradeEngineFollowShort: (v: string) => v + ' (follows channel, never downgrades)',
  upgradeOptionHead: 'Rollback option',
  keepOldSwitch: 'Keep old version slot',
  keepOldOn: 'After a successful upgrade the old version slot is kept — roll back to the old version if something breaks',
  keepOldOff: 'Off by default: after a successful upgrade the old version slot is cleaned up automatically; on keeps it (equivalent to CLI upgrade --keep-old)',
  removeTitle: 'Remove this server?',
  removeBody: 'Only deletes this controller-side record; the instance on the remote machine is stopped first (~/.ocrc/remote untouched).',
  removeKvInstance: 'Remote instance',
  removeConfirm: 'Confirm removal',
  /** Remove popup, optional remote-cleanup zone (checkbox enabled immediately,
   *  victims fetched lazily on first toggle-on). */
  removeCleanupSwitch: 'Also clean up old version directories on the remote machine',
  /** Probe failed (peer unreachable at that moment): cleanup is not offered,
   *  removal still is. */
  removeCleanupUnavailable: 'Could not read the remote — cleanup not offered; only the record is removed.',
  /** Standing rule, rendered before any fetch so consent covers it. */
  removeCleanupRule: 'If the remote machine cannot be reached, the record is still removed and the cleanup is reported as not performed — never as done.',
  /** Zone 1 (always): the stop's own reach — the itemized consent names it. */
  removeStopDetail: 'Stopping also tears down the forward tunnel and the egress relay leg for this instance.',
  /** Page-scoped verdict banner (the card dies with the record before any
   *  card-scoped verdict could render). */
  removeVerdictTitle: 'Removal result',
  removeVerdictDone: 'Done',
  /** One wording source, two surfaces (the confirming mount and the re-attach
   *  mount compose the same line from the same structured verdict). */
  deleteVerdictLine: (stopped: { ok: boolean; detail: string }, cleanup?: { ok: boolean; removed: string[]; verified: boolean; detail: string }): string => {
    const parts: string[] = ['Server removed.']
    const remoteDown = !stopped.ok
    if (remoteDown && cleanup !== undefined && !cleanup.verified) {
      // The merged honest line: both facts in one sentence (the doc example),
      // with the manager's own reason folded in.
      parts.push('Could not reach the remote machine — stop and cleanup not performed (' + cleanup.detail + ').')
    } else {
      if (remoteDown) parts.push('Could not reach the remote machine — the instance was not stopped.')
      else parts.push('Remote instance stopped.')
      if (cleanup) {
        if (cleanup.verified && cleanup.ok) {
          const n = cleanup.removed.length
          parts.push(n > 0 ? 'Old versions cleaned up (' + String(n) + (n === 1 ? ' directory' : ' directories') + ').' : 'No old version directories existed — nothing to clear.')
        } else {
          parts.push('Remote cleanup could not be performed: ' + cleanup.detail)
        }
      }
    }
    return parts.join(' ')
  },

  /** Standalone cleanup popup ("Clean up old versions", every provisioned
   *  card). Kept-list wording is record-faith: the anchor is the store
   *  record's last-installed version, never a live "running version" claim. */
  cleanupMenuLabel: 'Clean up old versions',
  cleanupPopupTitle: 'Clean up old version directories on the remote?',
  cleanupVictimsHead: 'Will be deleted:',
  cleanupKeptHead: 'Kept (the version this record last installed, and its repair backup):',
  cleanupNothing: 'Nothing to clear — no old version directories exist.',
  cleanupConfirmBtn: 'Delete listed directories',
  cleanupUnreachable: 'The remote machine could not be reached — its version directories could not be read, so nothing can be listed or deleted.',

  /** Install popup (the plan card's arm button opens it; the inline confirm
   *  row is gone). */
  installPopupTitle: 'Confirm install on this machine?',

  /** Inline destructive-plan confirmation inside the Extensions management
   *  dialog (safe plans close the dialog and run directly after the gate read;
   *  the confirmation panel never opens on a failed read). */
  extPopupTitle: (n: number) => 'Sync ' + String(n) + (n === 1 ? ' extension' : ' extensions') + ' to the remote?',
  extPopupHead: 'What this sync will do (read-only plan):',
  extPopupNeverRegistry: 'extensions.json is never copied.',

  /** Inline destructive-plan confirmation inside the Preferences management
   *  dialog (same gate rule). */
  prefsPopupTitle: (n: number) => 'Carry ' + String(n) + (n === 1 ? ' preference file' : ' preference files') + ' to the remote?',
  prefsPopupHead: 'What this carry will do (read-only plan):',
  prefsPopupBackupNote: 'Remote originals are backed up first; the write is atomic (staged, then renamed into place).',
  prefsPopupCorruptNote: 'If a remote file is not valid JSON the carry refuses with zero writes.',
  prefsPopupSwitchesNote: 'plugin-switches.json denials take effect after the instance refreshes or restarts.',

  /** Byte-weighted progress (§ the console readouts). Each label states its
   *  own basis: the aggregate covers only transfers already underway (a new
   *  segment joins the denominator and the raw ratio dips — honest, never
   *  clamped); the segment readout is exact per transfer. */
  progressJobPercent: (pct: number) => String(pct) + '% of the transfer bytes already underway',
  progressStepPercent: (label: string, pct: number) => label + ': ' + String(pct) + '% of this transfer',
  /** The collapsed running chip's middle slot — the short segment form
   *  ("Install · app pack 42% · running 18s"). */
  progressChipPercent: (label: string, pct: number) => label + ' ' + String(pct) + '%',
  progressBytes: (mb: string) => mb + ' MB transferred so far',
  progressBytesUnknownTotal: 'transferring… (total size unknown)',

  // Details SubCard
  detailsTitle: 'Details',
  detailsSummary: 'Ports · OpenCode · runtime · network · last result (with two connection switches)',
  upgradableTo: (v: string) => 'Upgradable to ' + v,
  upgradableSub: 'Channel latest — upgrade here or from the "···" menu',
  engineUpgradeSub: 'Judged by the measured remote version, never downgrades — upgrade here or from the "···" menu',
  engineUpgradeTitleAttr: (v: string) => 'Upgradability is judged by the measured remote OpenCode version (' + v + '); controller-side upgrades never downgrade',
  authConclusionTitle: 'Where the conclusion comes from and how fresh it is',
  authConclusionSub: 'The credentials row reads the most recent probe (the list does not re-contact the remote machine, so it may be stale; re-probe live via "Check updates" in the menu while stopped); "Sync credentials" copies the local auth.json to the remote (written owner-readable 0600) and OpenCode applies it at runtime immediately.',
  rowPorts: 'Ports',
  portsLine: (remote: string, local: string) => 'remote ' + remote + ' → local ' + local,
  bindLanDetail: 'bound to 0.0.0.0, exposed to the LAN',
  bindLoopbackDetail: 'bound to the remote 127.0.0.1 only',
  rowRuntime: 'Runtime',
  nodeVersion: (v: string) => 'node ' + v,
  rowProxy: 'Local relay',
  proxyLine: (local: number, remote: number) => ':' + String(local) + ' → :' + String(remote),
  rowMachine: 'Remote machine',
  glibcVersion: (v: string) => 'glibc ' + v,
  rowForwardRetries: 'Forward reconnects',
  timesCount: (n: number) => String(n) + (n === 1 ? ' time' : ' times'),
  rowHolders: 'Forward holders',
  rowLastResult: 'Last result',

  // LAN port cleanup
  lanCloseTitle: 'LAN port cleanup',
  lanCloseDone: 'Port rule retracted',
  lanCloseNothing: 'Nothing to do',
  lanCloseNotDone: 'Not retracted — sudo needed or another cause to find',
  lanClosePending: 'Firewall allow rule pending retraction',
  lanClosePendingBody: (port: number) => 'Access scope is back to "Forwarding only", but the firewall rule the remote machine opened for instance port ' + String(port) + '/tcp is still there — retract it below (touches only this one rule; the instance returns to 127.0.0.1 only after a restart).',
  lanCloseFailed: 'Not retracted',
  closeLanPort: 'Close LAN port',
  retractRule: 'Retract port rule',
  sudoPasswordLanClose: (backend: string) => 'sudo password (' + backend + ' uses it to retract the rule; discarded after use)',
  sudoPasswordPair: (backend: string) => 'sudo password (' + backend + ' uses it to open the port; discarded after use)',
  sudoPasswordPlaceholder: 'sudo password of the remote machine\'s login user',

  // Pairing link
  pairTitle: 'Pairing link',
  pairSummaryLink: 'Link generated (masked by default)',
  pairSummarySudo: 'sudo needed to open the port',
  pairSummaryPick: 'Pick an address or use controller forwarding',
  readingLan: 'Reading addresses and firewall state…',
  lanInfoHint: 'The address you pick becomes the link\'s direct candidate; it is probed and its port opened before generating.',
  lanNoAddresses: 'No address list — controller forwarding still works.',
  lanPickHead: 'LAN direct (the address you pick becomes the link\'s direct candidate)',
  lanDirectHead: 'LAN direct',
  lanReachable: 'port reachable',
  lanUnreachable: 'unreachable — the port is opened before generating',
  pairForAddress: 'Create pairing link for this address',
  firewallLine: (backend: string, port: number, portState: string, sudoState: string) => 'Firewall: ' + backend + ' · Port ' + String(port) + ' ' + portState + ' · sudo ' + sudoState,
  firewallNone: 'no firewalld/ufw detected',
  portOpen: 'open',
  portClosed: 'closed',
  portUnknown: 'state unknown',
  sudoNopasswd: 'passwordless',
  sudoNeeded: 'password needed',
  willWrite: 'Will write',
  theRemoteMachine: 'the remote machine',
  allowRuleTitle: (addr: string, port: number) => 'Allow ' + String(port) + '/tcp on ' + addr,
  ufwRule: (port: number) => 'ufw allow ' + String(port) + '/tcp (persistent)',
  firewalldRule: (port: number) => 'firewall-cmd --permanent --add-port=' + String(port) + '/tcp && firewall-cmd --reload (persistent)',
  impact: 'Impact',
  impactTitle: 'Any device on the same LAN can reach this port directly',
  impactSub: 'The rule survives instance restarts; retract it with "Close LAN port"',
  allowAndLink: 'Open port and create link',
  noAddressTitle: 'No address picked to open — go back to the address rows above and press "Create pairing link for this address"',
  noLinkTitle: 'No link',
  pairInstructions: 'Copy this link, open the desktop app\'s server list, press "Import link", paste and confirm — the machine then appears under "Other OpenChamber servers". One pairing token per device: the token itself never expires and can be revoked on the remote machine; we store no credentials.',
  pairExpires: (t: string) => 'This link\'s import window closes at ' + t + ' (local time).',
  copyLink: 'Copy link',
  pairCopiedToast: 'Pairing link copied — open the app\'s server list and press "Import link" to paste',
  openUiDeadPort: 'The instance is not running — the port behind this link is closed right now; start it first',
  recreate: 'Recreate',
  showLabel: 'Show',
  hideLabel: 'Hide',

  // UI password card
  secretTitle: 'UI password (controller-local only)',
  secretSummary: 'Masked — "Show" after expanding reveals the full value',
  passwordLead: 'Password',
  copyLabel: 'Copy',
  copySecretHint: 'Used when opening the remote UI in a browser; the copy is the address + password on two lines.',

  // Config diff + sync card & management dialog
  closeLabel: 'Close',
  manageLabel: 'Manage',
  configRowTitle: 'Config & credentials',
  configDialogTitle: 'Config diff & sync',
  configSummaryUnread: 'Diff & sync · ~/.config/opencode · auth.json',
  configLoading: 'Reading config diff from the remote machine…',
  configLoadFailed: 'Could not read config diff',
  configTitle: 'Config diff (controller ↔ the remote machine\'s ~/.config/opencode)',
  configSummary: (pushN: number, docTail: string, pullN: number, authWord: string) => 'Push ' + String(pushN) + docTail + ' · Pull ' + String(pullN) + ' · Credentials ' + authWord,
  configDocTail: ' + config document',
  authBoth: 'both sides present (the controller wins)',
  authLocalOnly: 'controller only',
  authPeerOnly: 'remote machine only',
  authNone: 'neither side',
  pillPush: (n: number) => '↑ Push ' + String(n),
  pillPull: (n: number) => '↓ Pull ' + String(n),
  pillDelete: (n: number) => String(n) + (n === 1 ? ' deletion' : ' deletions'),
  pillShadowed: (n: number) => String(n) + ' key(s) would have no effect when pushed',
  pillSame: (n: number) => 'Same on both sides ' + String(n),
  pillAuth: (word: string) => 'Credentials ' + word,
  authShortBoth: 'both sides',
  authShortLocal: 'controller only',
  authShortPeer: 'remote only',
  authShortNone: 'neither side',
  peerErrorTitle: 'Reading the remote machine failed',
  syncPreviewHead: 'What this sync will do',
  pushLead: 'Push',
  pullLead: 'Pull',
  configDeleteLead: 'Delete',
  configDeleteSummary: (files: number, keys: number): string => {
    const parts: string[] = []
    if (files > 0) parts.push(String(files) + (files === 1 ? ' remote file' : ' remote files'))
    if (keys > 0) parts.push(String(keys) + (keys === 1 ? ' config key' : ' config keys'))
    if (parts.length === 0) return 'Nothing queued for deletion'
    return parts.join(', ') + (files > 0 ? ' — remote files are backed up first' : ' — removed during config merge')
  },
  rowStep: 'Step',
  pushFilesTitle: (n: number, docTail: string) => String(n) + ' checked file(s)' + docTail,
  configDocNamed: (basename: string) => ' + config document ' + basename,
  pushNone: 'Nothing to push (sync credentials only, or check some diffs above first)',
  pushMerge: (basename: string) => 'Merged into the remote ' + basename + ' — remote-only keys are kept; replaced files are backed up first',
  pushNoDocChange: (basename: string) => 'The remote ' + basename + ' already matches the controller — only the checked files are pushed and the config document is not rewritten (keys like provider have no diffs)',
  pullNone: 'Nothing pulled back',
  pullCount: (n: number) => String(n) + (n === 1 ? ' item' : ' items'),
  pullOverwriteSub: (n: number) => String(n) + ' would overwrite local current values — backed up to ~/.ocrc/pull-backup-<time> first (the only way back)',
  pullNewOnlySub: 'All are remote-only new files; nothing local is overwritten',
  authPresence: (local: boolean, peer: boolean) => 'Controller auth.json: ' + (local ? 'present' : 'absent') + '; remote: ' + (peer ? 'present' : 'absent'),
  authSyncSub: (both: boolean) => '"Sync credentials" copies the controller\'s auth.json to the remote (written there owner-readable 0600, never echoed back)' + (both ? '; when both sides have one, the controller\'s copy wins' : ''),
  shadowedLead: 'No effect',
  shadowedTitle: (keys: string) => 'These keys would have no effect even when pushed: ' + keys,
  listJoiner: ', ',
  shadowedSub: 'The remote jsonc config (the opencode.jsonc layer) has higher priority and keeps its current values after the sync; edit that remote file to change them',
  diffSection: 'Diffs',
  localDirLine: (dir: string) => 'Controller config dir: ' + dir,
  ignoreLine: (n: number) => 'Ignore list (' + String(n) + ' filtered):',
  removeIgnoreRule: (pattern: string) => 'Remove ignore rule ' + pattern,
  regionAdd: 'Only on the controller',
  regionChange: 'Different on the two sides',
  regionPeer: 'Only on the remote machine',
  regionUnknown: 'Content unreadable',
  badgePush: (n: number) => 'Push ' + String(n),
  badgePull: (n: number) => 'Pull ' + String(n),
  badgeDelete: (n: number) => 'Delete ' + String(n),
  noteAddRegion: 'Check = push over (checking a directory pushes the whole directory)',
  noteChangeRegion: 'Check = include in this sync; "Push over" writes the local side\'s content over, "Pull back" pulls the remote side\'s content back',
  notePeerRegion: 'Check = include in this operation; "Pull only" copies back to this machine (remote-only new files, nothing local overwritten), "Delete" removes the remote copy during the sync (backed up first; the row is tinted as a warning)',
  noteUnknownRegion: 'The sync leaves them alone; the remote machine lacks the file-fingerprint tool (sha256sum) — install it and retry',
  keyDeleteHead: 'Config key deletions (checked = deleted)',
  notesHead: 'Notes',
  resultLine: (word: string, detail: string) => word + ': ' + detail,
  syncOk: 'OK',
  syncFail: 'Failed',
  dryRunBtn: 'Dry-run (writes nothing to the remote machine)',
  syncConfigBtn: (n: number) => 'Sync config (push ' + String(n) + ')',
  syncAuthBtn: 'Sync credentials (auth.json)',
  pullDryBtn: 'Dry-run pull',
  pullConfirmBtn: (n: number, overwriteTail: string) => 'Confirm pulling back ' + String(n) + (n === 1 ? ' item' : ' items') + overwriteTail,
  pullOverwriteTail: (n: number) => ' (overwrites ' + String(n) + ' local value(s); a snapshot is taken first)',
  pullBtn: (n: number) => 'Pull selected (' + String(n) + ')',

  // Sync scope (the standing per-entry default, inside the Config diff card)
  scopeSectionTitle: 'Sync scope',
  scopeSummary: (n: number) => n === 0
    ? 'Default — every entry syncs both ways'
    : String(n) + (n === 1 ? ' entry' : ' entries') + ' with a custom direction',
  scopeHint: 'The standing default for config syncs that carry no explicit selection: the CLI\'s sync-config without --only, and a panel sync whose diff tree above was left untouched. The tree itself stays the per-run override.',
  scopeApplyNote: 'Changes take effect on the next sync that uses the default scope (a CLI sync-config without --only, or a panel sync with an untouched tree); pulls follow the same directions.',
  scopeResetBtn: 'Reset to default',
  scopeEntryAriaLabel: (name: string) => 'Sync scope entry: ' + name,
  scopeDirectionAriaLabel: (name: string) => 'Sync direction for ' + name,
  scopeGroupEngineSettings: 'Engine config entries (~/.config/opencode)',
  scopeDirBoth: 'Both ways',
  scopeDirPush: 'Push only',
  scopeDirPull: 'Pull only',
  scopeDirSkip: 'Excluded',
  scopeBadge: 'sync scope customized',
  busyScope: 'Saving sync scope',

  // Logs card
  logsTitle: 'Logs (three places)',
  logSummaryController: (line: string) => 'Controller: ' + line,
  logSummaryInstance: (line: string) => 'Instance: ' + line,
  logSummaryApp: (line: string) => 'OpenChamber: ' + line,
  logEmpty: '(empty)',
  logsLiveHint: 'Live refresh · re-fetched every 5 seconds; collapsing pauses it.',
  peerLogFailTitle: 'Fetching the remote logs failed',
  tabForward: 'Controller forwarding',
  tabInstance: 'Remote instance',
  tabApp: 'Remote OpenChamber',
  logEmptyInstance: '(empty — the instance may never have started)',

  // Check-results card
  planTitle: 'Check results (read-only, writes nothing to the remote machine)',
  planSummaryUnreachable: 'Cannot reach the remote machine — it was not probed',
  planSummaryFails: (n: number) => String(n) + ' item(s) failed — install is locked',
  planSummaryPass: 'Check passed',
  failGateReuse: (n: number) => 'Check has ' + String(n) + ' failing item(s) (see the ✗ rows above) — fix them and check again; reuse-installed writes nothing to the remote machine (re-check after installing on the remote, or switch to "Push install")',
  failGatePush: (n: number) => 'Check has ' + String(n) + ' failing item(s) (see the ✗ rows above) — fix them and check again ("Check & install" / "Check updates"); install only once it passes',
  rowSystem: 'System',
  planUnreachable: (err: string) => 'Cannot reach the remote machine: ' + err,
  missingRuntimeReuse: 'Missing — reuse-installed pushes nothing; switch back to "Push install" to install one',
  missingRuntimePush: 'Missing — pushed along with the install',
  missingAppPush: 'Missing — pushed during the install',
  liveAppReports: (v: string) => 'the running instance self-reports ' + v,
  engineLine: (path: string, v: string) => path + ' → ' + v,
  engineMissing: 'version does not meet the requirement (a v2 engine is required)',
  rowTier: 'Compatibility tier',
  tierSub: (glibc: string, provisionWord: string) => 'Decided by glibc ' + glibc + ' · ' + provisionWord,
  provisionReuseWord: 'reuse installed (no bytes pushed)',
  provisionPushWord: 'push install',
  planBindLanTitle: (addresses: string) => 'LAN direct (bound to 0.0.0.0' + (addresses ? ': ' + addresses : '') + ')',
  planBindLanSub: 'The UI password is the only gate (no TLS) — trusted internal networks only',
  egressPolicyLine: (mode: string, reason: string) => 'Network policy: ' + mode + ' — ' + reason,
  rowChannelLatest: 'Channel latest',
  channelLookupFail: (err: string) => 'not found (' + err + ')',
  authMatch: 'Matches the controller',
  authDriftPlan: (reason: string) => 'Differ — ' + reason + '; "Sync credentials" realigns them (OpenCode applies it at runtime immediately)',
  authDriftDefaultReason: 'OpenCode holds the older credential',
  authUndecided: (reason: string) => reason === '' ? 'Undecided' : reason.endsWith(')') ? 'Undecided — ' + reason : 'Undecided (' + reason + ')',
  probeFailed: 'probe failed',
  authPlanSub: 'Measured live by this check (the list badge reads the most recent probe and may be stale)',
  rowCandidate: 'Candidate',
  versionUnknown: '(version unknown)',
  engineErrorTitle: 'OpenCode version requirement',
  planActionsHead: 'What will happen',
  actionFailedLead: 'Failed',
  actionPassLead: 'Passed',
  planUnreachableFoot: 'Cannot reach the remote machine — it was not probed, so this step has no executable checks.',
  confirmReuseText: 'Reuse-installed writes nothing to the remote machine — only the runtime/app/OpenCode are checked and the local record is updated to the check result. Confirm to continue?',
  confirmWriteText: 'Writes to the remote machine (existing files are backed up first) — confirm to continue?',
  confirmNoWriteText: 'Runtime, OpenChamber and OpenCode are all in place; nothing is written to the remote machine (only the local record updates) — confirm to continue?',
  confirmCheck: 'Confirm check',
  confirmInstall: 'Confirm install',
  armReuseBtn: 'Check (reuse installed: writes nothing to the remote machine)',
  armInstallBtn: (v: string) => 'Install on the remote machine (OpenChamber ' + v + ')',
  armUnreachableTitle: 'Cannot reach the remote machine — fix the connection first',

  // Start / consent / job plumbing
  startStageLabel: 'Start (stage first)',
  applyReuseLabel: 'Reuse check',
  readAddresses: 'Read addresses',
  pollLostStart: (msg: string) => 'Connection to the background service dropped: the start result is unknown (' + msg + ') — press "Check updates" to see the state first',
  pollLost: (msg: string) => 'Polling failed: ' + msg,
  opFailed: 'The operation failed',
  opTimeout: 'The operation timed out (10 minutes)',
  startFailed: 'Start did not succeed',
  consentTitle: 'Start is missing pieces — stage them first?',
  consentBody: 'The remote machine is missing pieces needed to start; nothing has been written yet. Confirm to first push the components listed below (the same write path as "Install"; existing files are backed up), then it starts automatically; cancel does nothing.',
  consentPreviewHead: 'Components to push',
  consentConfirm: 'Stage then start',
  consentConsoleSummary: 'Start is missing pieces — stage first, then start (waiting for confirmation)',
  syncAuthNoReason: 'Credential sync failed — the remote machine returned no reason',
  reuseCheckFailed: 'Reuse check did not pass',
  applyFailed: 'Install did not pass',
  upgradeFailed: 'Upgrade did not pass',
  stopFailed: 'Stop did not pass',

  // Extensions sync management row & dialog
  extTitle: 'OpenChamber extensions',
  extHint: 'Sync extensions installed on this machine to the remote OpenChamber through its own extension API (extensions.json is never copied).',
  extSummary: (local: number, installed: number) => String(local) + (local === 1 ? ' local extension, ' : ' local extensions, ') + String(installed) + ' installed on the remote',
  extLoading: 'Reading remote extensions…',
  extRefresh: 'Refresh list',
  extSyncBtn: (n: number) => 'Sync selected extensions (' + String(n) + ')',
  extConfirmArmBtn: (n: number) => 'Confirm sync (' + String(n) + ' changing)',
  extConfirmLockNote: 'Another write is running on this machine — wait for it to finish before confirming.',
  extCarryGrants: 'Carry the control side\'s approved grants',
  extGrants: (list: string) => 'grants: ' + list,
  extGrantsNotCarried: 'grants not carried',
  extNoGrants: 'no grants',
  extStateAbsent: 'not installed',
  extStateSame: (v: string) => 'installed v' + v,
  extStateDiffers: (remoteV: string, localV: string) => 'version differs (remote v' + remoteV + ', local v' + localV + ')',
  extStateDisabled: 'disabled on the remote',
  extOcrcNote: 'This is the control-side panel extension; skipped by default. Select it explicitly to push a copy to the remote.',
  extNone: 'No control-side extensions found in ~/.config/openchamber/extensions.json',
  extUnknown: 'Remote extension state unknown',
  /** Card management summary row text before the first read ("not read",
   *  never "unknown"): distinct from extUnknown, which stays the per-entry
   *  state word for an unrecognized state value. */
  extSummaryUnread: 'Remote extensions not read yet',
  busyExtSync: 'Sync extensions',

  // Preferences carry management row & dialog
  prefsTitle: 'OpenChamber preferences',
  prefsHint: 'Copy the control-side openchamber preference files to the remote (~/.config/openchamber). settings.json is merged with the remote and filtered through the credential list; preferences.json merges fields; routing.json and plugin-switches.json overwrite with the local copy. Remote files are backed up first.',
  prefsSummary: (n: number) => String(n) + (n === 1 ? ' control-side file' : ' control-side files'),
  prefsLoading: 'Reading remote preferences…',
  prefsRefresh: 'Refresh plan',
  prefsSyncBtn: (n: number) => 'Sync preferences (' + String(n) + ')',
  prefsConfirmArmBtn: (n: number) => 'Confirm sync (' + String(n) + (n === 1 ? ' overwrite)' : ' overwrites)'),
  prefsStateNew: 'new on the remote',
  prefsStateSame: 'same as the remote',
  prefsStateChanged: 'will overwrite',
  prefsStateMerged: (n: number) => 'settings will update ' + String(n) + (n === 1 ? ' key' : ' keys'),
  prefsStateMissing: 'missing locally',
  prefsStateUnknown: 'remote state unknown',
  /** Card management summary row text before the first read — see extSummaryUnread. */
  prefsSummaryUnread: 'Remote preferences not read yet',
  busyPrefs: 'Sync preferences',
} as const

/**
 * The contract every language table must fulfill: exactly the same keys as
 * `en` (a missing or extra key is a compile error). String values are widened
 * from the English literals — a translation may phrase things differently —
 * while parameterized entries keep the exact function signature, so call sites
 * cannot drift between locales.
 */
export type Wordlist = { [K in keyof typeof en]: (typeof en)[K] extends (...args: never[]) => string ? (typeof en)[K] : string }
