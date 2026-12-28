/**
 * Public library boundary for the remote-instance capability.
 *
 * The openchamber extension service imports this module (esbuild inlines it
 * into one ESM bundle); the CLI uses the same functions directly. Keeping the
 * surface explicit here is what lets the service and the CLI share one
 * implementation without importing the whole host/transport stack.
 */

export {
  BIND_DEFAULT, DEFAULT_APP_VERSION, DEFAULT_ENGINE_PIN, DEFAULT_INSTANCE_PORT, DEFAULT_LOCAL_PORT,
  NODE_RUNTIME, PROXY_DEFAULTS, RECONNECT_DEFAULTS,
  buildDesktopHandoff, buildFirewallPortCommand, buildFirewallProbeCommand, buildForwardArgs,
  buildRelayForwardArgs, instanceIdFor, instancePaths, isLanAddress,
  judgeEngineCompat, normalizeEngineVersion, parseFirewallProbe, parseTerminalProbe, quoteRemotePath,
  redactInstance, relayHostFor,
} from '../core/remote-instance.js'
export type {
  BindMode, DesktopHandoff, EngineCompatPayload, FirewallBackend, FirewallState, ForwardSpec,
  InstanceProxyConfig, PortState, RemoteInstance, SudoMode, TerminalProbe,
} from '../core/remote-instance.js'

export { createRemoteInstancesStore, remoteInstancesPath } from '../core/remote-instances.js'
export type { RemoteInstancesStore } from '../core/remote-instances.js'

export { enumerateSshIdentities, parseSshGOutput, resolveSshAlias, sshCommandCandidates } from '../core/ssh-identities.js'
export type { SshAliasResolution, SshGValues, SshIdentityCandidate, SshIdentityList } from '../core/ssh-identities.js'

export { createRemoteInstanceManager, instanceUrl, proxyConfig } from '../core/remote-instance-bridge.js'
export type {
  ApplyStepKey, ApplyStepPhase, InstanceConfigDiff, InstanceConfigOutcome, InstanceOutcome, InstancePlan, InstancePullOutcome,
  InstanceState, InstanceStatus, RemoteInstanceManager,
} from '../core/remote-instance-bridge.js'

export { DEFAULT_IGNORE_PATHS, sanitizeIgnorePaths } from '../utils/ignore-patterns.js'

/** The sync scope surface the extension service validates (`patch` payloads):
 *  the whitelist entry set plus the closed direction vocabulary. */
export { INSTANCE_SYNC_ENTRIES, SYNC_ENTRY_DIRECTIONS, sanitizeSyncScope } from '../core/instance-config.js'
export type { InstanceSyncScope, SyncEntryDirection } from '../core/remote-instance.js'

export {
  OCRC_EXTENSION_ID, buildExtensionListEntries, buildExtensionPushScript, buildGuestInstallScript,
  buildGuestListScript, compareExtensionState, isSafeExtensionId, openchamberConfigDir,
  parseRemoteGuests, readLocalOpenchamberExtensions,
} from '../core/openchamber-extensions.js'
export type {
  ExtensionListEntry, ExtensionSyncOutcome, ExtensionSyncResult, ExtensionsListOutcome,
  GuestInstallStep, LocalOpenchamberExtension, RemoteGuest,
} from '../core/openchamber-extensions.js'

export {
  PREFS_CARRY_FILES, PREFS_LAST_GOOD_FILE, PREFS_REMOTE_FILES,
  SETTINGS_BLOCKED_KEYS, SETTINGS_BLOCKED_PREFIXES, SETTINGS_DEVICE_LOCAL_KEYS,
  buildPrefsApplyScript, buildPrefsReadScript, filterCarriedSettings, isCarriedSettingKey,
  mergePreferences, mergeSettings, parsePrefsReadOutput, planPrefsCarry, prefsApplyOrder,
  stripPreferenceUpdatedAt,
} from '../core/openchamber-prefs.js'
export type {
  PrefsCarryFile, PrefsFilePlan, PrefsFileState, PrefsInfoOutcome, PrefsPlanResult,
  PrefsRemoteFile, PrefsSyncOutcome,
} from '../core/openchamber-prefs.js'

export { createInstanceProxy } from '../core/remote-instance-proxy.js'
export type { InstanceProxy } from '../core/remote-instance-proxy.js'

export {
  defaultComponentSources, installPreparedComponent, nameOf, pluginEntryFor, prepareComponent, registerPeerPlugins,
  resolveComponentSources, sourcesFromPlugins,
} from '../core/components.js'
export type {
  ComponentManifest, ComponentSourceResolution, DerivedComponent, PreparedComponent,
} from '../core/components.js'

export {
  appPackManifestUrl, appPackName, appPackPath, appPackTierForGlibc,
  ensureAppPack, ensureAppPayload, ensureAppTree, parseAppPackManifest, provisionOffline, resolveEnginePin, sshRun,
} from '../core/remote-instance-push.js'
export type { AppPackManifest, AppPackTier } from '../core/remote-instance-push.js'

export {
  latestPublishedPack, latestEngineVersion, packReleaseAvailable, packReleaseAssets, parsePackReleases,
  compareSemver, decideEngineTarget, planUpgradeRun,
} from '../core/app-pack-registry.js'
export type { LatestPackResult, LatestEngineResult, PublishedPack, UpgradeRun } from '../core/app-pack-registry.js'
