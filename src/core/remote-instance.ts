/**
 * Remote openchamber instances — the pure half.
 *
 * Why this exists: openchamber's project/file/git faces resolve **inside the
 * serving process** (`project-directory-runtime.validateDirectoryPath` is an
 * `fsPromises.stat`; `lib/fs/routes.js` reads the local disk). So "add a remote
 * machine to the instance list and connect the panel to its engine" is
 * satisfied by running the instance **on the controlled host** and looking at
 * its UI through a forwarded port — zero patches to openchamber. This module
 * owns the decisions and the shell lines; the ssh transport, store and the ops
 * layer live next door (`core/remote-instance-bridge.ts`,
 * `extensions/ocrc/src/service/`).
 *
 * Two hard rules encoded here:
 *   · **Engine must be opencode v2, major 2, >= 2.0.20** — never fall back to
 *     v1. The controlled host typically has a v1 (`~/.local/bin/opencode`
 *     1.18.x) sitting next to our v2, and openchamber refuses v1 outright
 *     (`Failed to start OpenCode: OpenCode 1.18.31 is installed…`).
 *   · **Paths are pinned absolute** — no PATH resolution anywhere.
 */
import { compareSemver } from './remote-common.js'
import type { SshAuthMode, SshAuthSpec } from './ssh-askpass.js'

export interface RemoteInstance extends SshAuthSpec {
  id: string
  /** Display name; defaults to host. */
  name?: string
  host: string
  /** SSH port. */
  port: number
  user?: string
  /** Auth profile: `key` uses the local key/agent; `password` feeds the secret
   *  through the askpass helper. Default = `key`. */
  sshAuth?: SshAuthMode
  /** The password-mode secret. It lives only in the 0600
   *  `~/.ocrc/remote-instances.json` store; after `redactInstance` no HTTP/CLI
   *  output contains it, and the ssh child receives it through
   *  `OPENCHAMBER_SSH_ASKPASS_VALUE` (the helper script itself holds no
   *  secret). */
  sshPassword?: string
  /** Instance port on the controlled host (loopback-bound). */
  instancePort: number
  /** Local forward port on the control side (`http://127.0.0.1:<localPort>`). */
  localPort: number
  /** UI password; generated if absent, never returned by APIs. */
  uiPassword?: string
  /** Pinned engine binary (absolute path ON THE REMOTE). Never re-resolved by PATH. */
  enginePath?: string
  /** Engine version observed when the path was pinned (for display/assert). */
  engineVersion?: string
  /** openchamber version pinned to the control side's (mirror, never "latest"). */
  appVersion: string
  /** The last **observed** running version (GET /api/version) and when. Coexists
   *  with the pin: the pin says "which tree we installed", observed says "which
   *  version is running now".
   *  `auth`: the last credential-drift verdict (sha256 comparison, only the
   *  three-value verdict + time is stored — never the hashes or credentials) —
   *  so the "credentials drifted" badge survives a service restart. */
  observed?: {
    app?: string
    at?: number
    auth?: { sync: 'match' | 'drift' | 'unknown'; at: number }
  }
  enabled: boolean
  /** R10 switches. Defaults: reconnect/resume on, restart-restore on, replay off. */
  reconnect?: boolean
  restoreOnStart?: boolean
  replayQueued?: boolean
  /** Egress relay: the engine's `HTTPS_PROXY` points at the controlled host's
   *  loopback (`127.0.0.1:<remotePort>`), which an `ssh -R` brings back to the
   *  control side's proxy on `<localPort>`. This is the path for a controlled
   *  host without public egress; `egress` decides whether it is used. */
  proxy?: InstanceProxyConfig
  /** Where this peer's egress goes; default `auto` (probe the peer, relay only
   *  if it cannot get out itself). */
  egress?: EgressMode
  /** The instance's bind surface on the **peer**: `loopback` (default) listens
   *  on 127.0.0.1 only and everything goes through the ssh forward / official
   *  relay; `lan` listens on 0.0.0.0 so devices on the peer's LAN can reach
   *  `http://<peer-ip>:<instancePort>` directly — at the cost of exposing a
   *  **single-factor UI password with no TLS** to that LAN. Explicit opt-in,
   *  never on by default. Takes effect on the next start. */
  bind?: BindMode
  /** Install mode:
   *   · `push` (default) — the control side pushes the parts: runtime + our
   *     pinned engine + the app; the peer needs zero internet. When the peer
   *     only has a v1 engine this is the only mode that can run.
   *   · `reuse` — push nothing at all. Only check (runtime/app in place, engine
   *     passes the v2 gate) and pin the engine; a missing part fails clearly so
   *     the user can switch back to push. */
  provision?: ProvisionMode
  /** The config-sync ignore list (noise control); pattern syntax in
   *  utils/ignore-patterns.ts. `undefined` = the default seed (runtime junk);
   *  `[]` = the user explicitly cleared it — normalize must not turn "cleared"
   *  back into the seed. diff/push/pull/CLI all filter with the same rule. */
  ignorePaths?: string[]
  /** C2b: per-peer provider `baseURL` rewrites, applied during a config sync.
   *  A peer without its own egress may only reach a provider through our relay or
   *  an internal gateway, so the URL the control side uses is not always the one
   *  the peer must use. Opt-in and explicit — we never guess a URL. */
  providerBaseUrl?: Record<string, string>
  /** Per-entry default sync scope (the panel's "Sync scope" card): a direction
   *  per whitelisted entry. Closed vocabulary: `push` = push only (never pulled
   *  back), `pull` = pull only (never pushed), `skip` = excluded from both
   *  directions. An entry absent from the map — or the whole field absent —
   *  means "both directions", which is exactly the behavior before this field
   *  existed. The standing default for every sync that carries no explicit
   *  selection (`sync-config` without `--only`, a panel sync whose tree is
   *  untouched); an explicit `--only`/tree selection always overrides it.
   *  sanitizeSyncScope drops unknown entry names and unknown values at
   *  normalize time, so a hand-edited record can never smuggle in an entry the
   *  whitelist does not own. */
  syncScope?: InstanceSyncScope
}

/** Direction of one whitelisted sync entry under a record's scope. */
export type SyncEntryDirection = 'push' | 'pull' | 'skip'

/** Per-entry scope map: whitelist entry name → direction. Entries absent from
 *  the map participate in both directions (the default). */
export type InstanceSyncScope = Record<string, SyncEntryDirection>

export type ProvisionMode = 'push' | 'reuse'

/** What `plan` knows about the peer when it writes the "what will happen" list. */
export interface ProvisionFacts {
  provision?: ProvisionMode
  /** Runtime version found on the peer (`undefined` = missing). */
  runtime?: string
  /** App version found on the peer (`undefined` = missing). */
  app?: string
  /** The app version we would install. */
  targetAppVersion: string
  engineOk: boolean
  engineError?: string
  /** Engine pin we deploy when the peer has none. */
  enginePin?: string
  /** Where this pin came from ("following the control machine's OpenChamber
   *  desktop embedded engine" etc.). Where a version comes from must be
   *  visible — if plan does not state the source, the user cannot discover
   *  what the default is following. */
  engineSourceNote?: string
}

/**
 * The action list for one provisioning mode. Pure, so the promise the user reads
 * before pressing anything is testable on its own — and so the push mode and the
 * reuse mode cannot describe the same peer differently.
 *
 * The reuse list is deliberately a checklist of what must already be true, with
 * `FAIL` prefixes: that mode writes **nothing**, so the only useful thing it can
 * say is which precondition is missing.
 */
/** A pickV2Engine error that already carries the version-gate prefix
 *  ("OpenCode … version … does not meet the requirement (v2 needed…)") is not
 *  wrapped a second time (the reuse-mode FAIL line, the bridge failure path and
 *  the up error all share this). */
export function engineErrorLine(reason?: string): string {
  const why = reason?.trim() || 'unknown reason'
  return /a v2 engine is required/.test(why) ? why : `OpenCode version does not meet the requirement (a v2 engine is required): ${why}`
}

export function provisionActions(f: ProvisionFacts): string[] {
  const appOk = !!f.app && f.app === f.targetAppVersion
  if (f.provision === 'reuse') {
    const out = ['reuse installed: pushes no bytes (runtime / OpenChamber / OpenCode all stay as the remote machine has them)']
    if (!f.runtime) out.push('FAIL runtime missing — reuse-installed cannot continue; switch the install mode back to push-install')
    if (!appOk) out.push(`FAIL OpenChamber missing or version mismatch (remote machine ${f.app ?? 'missing'} ≠ ${f.targetAppVersion}) — switch back to push-install`)
    if (!f.engineOk) out.push(`FAIL ${engineErrorLine(f.engineError)}`)
    if (f.runtime && appOk && f.engineOk) out.push('checks passed — can start directly')
    return out
  }
  const out: string[] = []
  if (!f.runtime) out.push(`push runtime node v${f.runtime ?? NODE_RUNTIME.version} (the control side has the payload staged; the remote machine stays offline)`)
  if (!appOk) out.push(`push OpenChamber ${f.targetAppVersion} to ~/.ocrc/remote/openchamber/${f.targetAppVersion} (per-version directories; after a successful upgrade old version slots are swept automatically, --keep-old keeps them)`)
  if (f.runtime && appOk) out.push('runtime and OpenChamber are both in place — the push will skip them')
  if (!f.engineOk) {
    const pin = f.enginePin ?? DEFAULT_ENGINE_PIN
    const tail = f.engineSourceNote ? ` (${f.engineSourceNote}; an existing v1 on the remote is left untouched)` : ' (an existing v1 on the remote is left untouched)'
    out.push(`install the pinned OpenCode ${pin} to ~/.ocrc/remote/engine/opencode${tail}`)
  }
  return out
}

export interface InstanceProxyConfig {
  enabled: boolean
  /** Target allowlist (empty = refuse loopback only, allow everything else).
   *  Dot-boundary suffix matching, see isTargetAllowed. */
  allow: string[]
  /** Control-side listener for the relay. */
  localPort: number
  /** Loopback port created ON the controlled host by `ssh -R`. */
  remotePort: number
}

/** Defaults; 4711/2711 keep clear of the instance (2610) and the panel's own
 *  tunnels (4096/4199). */
export const PROXY_DEFAULTS: InstanceProxyConfig = { enabled: true, localPort: 4711, remotePort: 2711, allow: [] }

/** Where the peer's egress goes. `auto` asks the peer and relays **only** when it
 *  cannot get out itself: a peer with its own internet must not be routed through
 *  the control side (it would pay a detour, and it would lose egress whenever the
 *  control machine is off). `proxy.enabled === false` still forces direct. */
export type EgressMode = 'auto' | 'relay' | 'direct'

export const EGRESS_DEFAULT: EgressMode = 'auto'

/** The peer's bind surface. `loopback` = only the forward/relay can reach it;
 *  `lan` = the peer's LAN can connect directly (single-factor password, no
 *  TLS). Closed set: an unrecognized value means unset (= loopback). */
export type BindMode = 'loopback' | 'lan'

export const BIND_DEFAULT: BindMode = 'loopback'

/** What the probe found. DNS and TCP are separated because they fail differently
 *  and the operator's fix differs — and because a host with a resolver but no
 *  route still cannot reach a model provider. */
export type EgressProbe = 'direct' | 'dns-only' | 'none' | 'unknown'

/**
 * The address that decides "has egress": **models.dev**, because that is the thing
 * the instance actually needs (openchamber fetches its provider/model catalogue
 * from `https://models.dev/api.json` — `server/lib/opencode/models-metadata.js`).
 * An empty catalogue is what "the peer has no internet" looks like from inside the
 * panel, so probing the install channel (npmjs) answered a different question: a
 * peer behind an allowlist that permits npm but not models.dev would have been
 * judged direct while its provider list stayed empty.
 */
export const EGRESS_PROBE_URL = 'https://models.dev/api.json'

/**
 * Controlled host: can it reach the internet on its own?
 *
 * The answer must be about the **consumer's** path, not about a packet, so the
 * implementation is a chain and the chain is family-aware:
 *   · `curl` first — it honours the peer's own `http_proxy`/`HTTPS_PROXY` by
 *     default, so a peer that gets out through its own proxy is correctly "direct"
 *     (measured on Ubuntu while it ran its own proxy: raw TCP failed, the peer
 *     itself got out fine).
 *   · **IPv4 before IPv6, and IPv6 only if IPv4 failed.** Measured on the same
 *     Ubuntu: it has a v6 default route but a broken v6 egress, its resolver hands
 *     back AAAA records first, and curl's 4 s connect budget was spent on the dead
 *     family — a plain `curl` reported a timeout while `curl -4` returned 200 in
 *     3.3 s. One family is not the peer.
 *   · `wget` next (same env semantics, different flags), then the pushed Node as a
 *     last resort — it can only test DNS+TCP and cannot see a proxy, so it is the
 *     weakest of the three (documented).
 *
 * Verdicts stay the same four words; only the method changed. Cost: ~3-4 s for a
 * peer that works, ~6-12 s for one that cannot get out (both attempts must fail
 * before "no egress" is a supported claim), cached for five minutes.
 */
export function buildEgressProbeCommand(o: { appVersion: string; url?: string; host?: string; timeoutMs?: number; deadlineMs?: number }): string {
  const p = instancePaths(o.appVersion)
  const url = o.url ?? EGRESS_PROBE_URL
  // The node fallback runs only when curl/wget are missing or were killed by the
  // outer cap, so its own budget is deliberately small: 1.5 s to learn whether the
  // resolver answers at all, 1.5 s per literal-IP connect, 6 s overall.
  const timeout = o.timeoutMs ?? 1_500
  const deadline = o.deadlineMs ?? 6_000
  // A dead resolver makes `getaddrinfo` sit on its own retry schedule (measured on
  // the offline EL7: the lookup outlived the whole budget), which would turn "DNS is
  // dead" into "could not measure". Racing it against a short timer and falling
  // through to a literal IP keeps the two apart: literal IP unreachable → `none`
  // (a supported claim), literal IP reachable → `dns-only`.
  const nodeProbe = [
    "const dns=require('dns'),net=require('net')",
    `const H=${JSON.stringify(o.host ?? 'models.dev')},T=${timeout}`,
    'const done=(v)=>{console.log(v);process.exit(0)}',
    `setTimeout(()=>done('unknown'),${deadline})`,
    'const tryList=(list,viaDns)=>{let i=0;const next=()=>{'
      + 'if(i>=list.length)return done(viaDns?"dns-only":"none");'
      + 'const a=list[i++];const s=net.connect({host:a.address,port:443,timeout:T},()=>{s.destroy();done("direct")});'
      + 's.on("error",()=>{s.destroy();next()});s.on("timeout",()=>{s.destroy();next()})};next()}',
    'let answered=false',
    'const fallback=()=>{if(answered)return;answered=true;tryList([{address:"1.1.1.1",family:4}],false)}',
    'setTimeout(fallback,1500)',
    `dns.lookup(H,{all:true},(e,all)=>{if(answered)return;answered=true;`
      + `if(e||!all||!all.length)return tryList([{address:'1.1.1.1',family:4}],false);`
      + 'tryList([...all].sort((x,y)=>x.family-y.family),true)})',
  ].join(';')
  const qq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  return [
    `U=${qq(url)}`,
    // `timeout` is the outer hard cap: curl's own `--max-time` cannot interrupt a
    // blocking `getaddrinfo`, so a peer with a *hanging* resolver (measured on the
    // offline EL7) kept curl busy for glibc's full retry schedule (~10 s per
    // family). A killed attempt (124) is **not** a verdict — it falls through to the
    // node probe, which bounds the resolver itself and can still separate "no
    // route" from "no resolver".
    'TMO=""; command -v timeout >/dev/null 2>&1 && TMO="timeout 5"',
    // curl: 0 = got a response (any status counts — a 401 from models.dev still
    // proves the route), 6 = could not resolve, 7 = could not connect, 28 = timeout.
    'if command -v curl >/dev/null 2>&1; then',
    '  $TMO curl -4 -sS -o /dev/null --connect-timeout 3 --max-time 5 "$U" >/dev/null 2>&1; r4=$?',
    '  [ "$r4" = 0 ] && { echo direct; exit 0; }',
    '  if [ "$r4" != 124 ]; then',
    '    $TMO curl -6 -sS -o /dev/null --connect-timeout 3 --max-time 5 "$U" >/dev/null 2>&1; r6=$?',
    '    [ "$r6" = 0 ] && { echo direct; exit 0; }',
    '    if [ "$r4" = 6 ] && [ "$r6" = 6 ]; then echo dns-only; exit 0; fi',
    '    for c in "$r4" "$r6"; do case "$c" in 6|7|28) ;; *) echo unknown; exit 0 ;; esac; done',
    '    echo none; exit 0',
    '  fi',
    'fi',
    // wget: 0 = fetched, 8 = the server answered with an error status (still a
    // route!), 4 = network failure, 6 = auth. So 8 counts as reachable.
    'if command -v wget >/dev/null 2>&1; then',
    '  $TMO wget -4 -q -T 4 -O /dev/null "$U" >/dev/null 2>&1; w4=$?',
    '  { [ "$w4" = 0 ] || [ "$w4" = 8 ]; } && { echo direct; exit 0; }',
    '  if [ "$w4" != 124 ]; then',
    '    $TMO wget -6 -q -T 4 -O /dev/null "$U" >/dev/null 2>&1; w6=$?',
    '    { [ "$w6" = 0 ] || [ "$w6" = 8 ]; } && { echo direct; exit 0; }',
    '    [ "$w4" = 4 ] && [ "$w6" = 4 ] && { echo none; exit 0; }',
    '    echo unknown; exit 0',
    '  fi',
    'fi',
    `${p.node} -e ${q(nodeProbe)}`,
  ].join('\n')
}

/**
 * Two family attempts → verdict, as a pure function so the mapping is testable
 * without a peer. `resolveFailure` is the code that means "could not resolve"
 * (curl 6, wget: none — wget folds DNS failures into 4), `unreachable` the codes
 * that mean "resolved but could not connect" (curl 7/28, wget 4).
 */
export function egressProbeFromAttempts(
  codes: readonly [number, number],
  opts: { reachable: readonly number[]; resolveFailure?: number; unreachable: readonly number[] },
): EgressProbe {
  if (codes.some((c) => opts.reachable.includes(c))) return 'direct'
  if (opts.resolveFailure !== undefined && codes.every((c) => c === opts.resolveFailure)) return 'dns-only'
  // Both families failed in a way we understand — that is a supported "no egress".
  if (codes.every((c) => opts.unreachable.includes(c) || c === opts.resolveFailure)) return 'none'
  return 'unknown'
}

/** curl's exit codes as the mapping above expects. */
export const CURL_EXIT_MAP = { reachable: [0], resolveFailure: 6, unreachable: [6, 7, 28] } as const
/** wget's: 8 is "server answered with an error status", which still proves a route. */
export const WGET_EXIT_MAP = { reachable: [0, 8], unreachable: [4] } as const

export function parseEgressProbe(stdout: string): EgressProbe {
  const last = stdout.trim().split(/\r?\n/).pop()?.trim()
  return last === 'direct' || last === 'dns-only' || last === 'none' ? last : 'unknown'
}

/** The policy, as a pure function so it is testable without a host: **only a
 *  probe that positively succeeded keeps us out of the peer's path**. Everything
 *  else — including a probe that could not run — relays, because silently losing
 *  egress is worse than an unnecessary detour. */
export function resolveEgressPolicy(o: {
  mode?: EgressMode
  relayAllowed: boolean
  probe?: EgressProbe
}): { relay: boolean; reason: string } {
  const mode = o.mode ?? EGRESS_DEFAULT
  if (!o.relayAllowed) return { relay: false, reason: 'relay disabled by config' }
  if (mode === 'direct') return { relay: false, reason: 'direct by config' }
  if (mode === 'relay') return { relay: true, reason: 'relayed through the control side by config' }
  switch (o.probe) {
    case 'direct': return { relay: false, reason: 'the remote machine can reach the internet on its own' }
    case 'dns-only': return { relay: true, reason: 'the remote has a route but DNS is broken' }
    case 'none': return { relay: true, reason: 'the remote machine has no egress' }
    default: return { relay: true, reason: 'probe inconclusive — relaying through the control side to be safe' }
  }
}

/** Default reconnect policy: all three toggles are on/off configurable. */
export const RECONNECT_DEFAULTS = { reconnect: true, restoreOnStart: true, replayQueued: false } as const

/** openchamber version we pin the instance to — a **mirror of what the control
 *  side runs**, never "latest" (the two ends must speak the same API; a panel
 *  and an instance on different majors is the failure this pin removes).
 *  This constant is a **floor and offline fallback only** — the default
 *  install/upgrade target is "the newest complete pack published on our
 *  release channel" (see app-pack-registry), so this value never decides how
 *  far an upgrade can go. */
export const DEFAULT_APP_VERSION = '2.11.0'

/** Pure upgrade-target decision. If any of the three gates fails, nothing is
 *  written to the remote: invalid version string / channel unreachable /
 *  already at the target. */
export type UpgradeDecision =
  | { action: 'upgrade'; to: string }
  | { action: 'noop'; to: string; detail: string }
  | { action: 'refuse'; to: string; detail: string }

export function decideUpgrade(o: {
  from: string
  /** Explicitly pinned version (--to / payload.to); empty = take the channel's latest. */
  to?: string
  /** Latest-version discovery result; not needed when `to` is given explicitly. */
  latest?: { version: string } | { error: string }
}): UpgradeDecision {
  const to = o.to?.trim()
  if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
    return { action: 'refuse', to: o.from, detail: `illegal target version: ${to} (x.y.z expected)` }
  }
  const target = to ?? (o.latest && 'version' in o.latest ? o.latest.version : undefined)
  if (!target) {
    const reason = o.latest && 'error' in o.latest ? o.latest.error : 'no channel information'
    return { action: 'refuse', to: o.from, detail: `cannot find the channel's latest pack (${reason}) — writing nothing; pass an explicit version to override` }
  }
  if (o.from === target) {
    return { action: 'noop', to: target, detail: `already on this version: ${target}` }
  }
  if (/^\d+\.\d+\.\d+$/.test(o.from) && /^\d+\.\d+\.\d+$/.test(target) && compareSemver(target, o.from) < 0) {
    return { action: 'refuse', to: o.from, detail: `cannot downgrade from ${o.from} to ${target} — writing nothing; use rollback to revert to an older version` }
  }
  return { action: 'upgrade', to: target }
}
/** Instance port on the controlled host; 2610 keeps clear of a user-run 4096. */
export const DEFAULT_INSTANCE_PORT = 2610
/** Local forward port on the control side; 4610 keeps clear of the user's own
 *  4096 tunnel (the one openchamber auto-probes). */
export const DEFAULT_LOCAL_PORT = 4610

/** Stable id for one controlled host. A machine appears **once** — several
 *  instances per host are out of scope for now. */
export function instanceIdFor(target: Pick<SshTargetRef, 'host' | 'user'>): string {
  const raw = `${target.user ? `${target.user}@` : ''}${target.host}`
  return raw.replace(/[^A-Za-z0-9._@-]/g, '-')
}

/** API/log-facing view: neither secret leaves the store. `sshPassword` is the
 *  one the panel must never echo — it is a credential for **someone else's
 *  machine**, so it is dropped the same way the UI password is, and the caller
 *  gets a boolean to render "set / not set" from. */
export type RedactedInstance = Omit<RemoteInstance, 'uiPassword' | 'sshPassword'> & {
  hasUiPassword: boolean
  hasSshPassword: boolean
}
export function redactInstance(i: RemoteInstance): RedactedInstance {
  const { uiPassword, sshPassword, ...rest } = i
  return { ...rest, hasUiPassword: !!uiPassword, hasSshPassword: !!sshPassword }
}

/** openchamber gate: `server/lib/opencode/compatibility.js`. */
export const MIN_ENGINE_VERSION = '2.0.20'
export const ENGINE_MAJOR = 2

/** Engine version we deploy to a controlled host (a **pin**, never "latest").
 *  Priority chain (resolveEnginePinWithSource):
 *  **explicit (the CLI can name one) > the `OCRC_V2_PIN` runtime env var (a
 *  declaration a person wrote down) > the control machine's own opencode
 *  (the OpenChamber desktop embedded engine ≥ the opencode on PATH) > this
 *  constant**. The bin-cache manifest.json `opencodePin` was removed from the
 *  chain: it is a record of the previous resolution, not a declaration, and
 *  letting a stale record outrank live probing let it perpetuate itself; the
 *  manifest is metadata about bin-cache contents only.
 *  The constant is the **fallback for when probing fails** (aligned by hand
 *  with major versions). The follow CI's bump-pin job only writes the GitHub
 *  repo variable `OCRC_V2_PIN` and never touches this constant, and the repo
 *  variable and the same-named runtime env var are not connected — expecting
 *  CI to update the constant is wrong.
 *  Upstream alignment: the engine floor tracks openchamber's own
 *  `MINIMUM_OPENCODE_VERSION` (upstream added `archived` semantics that judge
 *  older pinned engines incompatible; the gate correctly refuses them). */
export const DEFAULT_ENGINE_PIN = '2.6.4'

/** The runtime we ship to the controlled host: the unofficial glibc-2.17
 *  build — the ONLY 24.x line variant that runs on EL7. 24.14.0 has
 *  no glibc-217 artifact, so the floor comes from what actually exists. */
export const NODE_RUNTIME = {
  version: '24.22.0',
  /** Directory name inside the tarball. */
  unpackedDir: 'node-v24.22.0-linux-x64-glibc-217',
  tarball: 'node-v24.22.0-linux-x64-glibc-217.tar.xz',
  base: 'https://unofficial-builds.nodejs.org/download/release/v24.22.0',
} as const

/** Where the app's entry point sits inside the prefix we push. Single source of
 *  truth: the offline push normalizes a foreign-platform install to exactly this
 *  shape (npm puts packages under `<prefix>/node_modules` on Windows and under
 *  `<prefix>/lib/node_modules` on Linux), so the remote never sees two layouts. */
export const APP_CLI_REL = 'lib/node_modules/@openchamber/web/bin/cli.js'

/** Remote layout — our own namespace, never touches what the user already has.
 *  The runtime dir is renamed to the short `node-v<version>` after unpacking
 *  (the acceptance script and every later builder use that short path). */
export function instancePaths(appVersion: string) {
  const root = '$HOME/.ocrc/remote'
  const runtimeDir = `${root}/runtime/node-v${NODE_RUNTIME.version}`
  const appPrefix = `${root}/openchamber/${appVersion}`
  return {
    root,
    staging: `${root}/.staging`,
    runtimeDir,
    node: `${runtimeDir}/bin/node`,
    appPrefix,
    cli: `${appPrefix}/${APP_CLI_REL}`,
    engineDir: `${root}/engine`,
    log: `${root}/instance.log`,
  }
}

/** `opencode v2.0.27` / `2.0.27` / `v2.0.27` → `2.0.27`. */
export function normalizeEngineVersion(raw: string): string {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(raw ?? '')
  return m?.[1] ?? ''
}

/** openchamber's own judgement, restated: major 2 and at least 2.0.20. */
export function isSupportedEngineVersion(version: string): boolean {
  const parts = normalizeEngineVersion(version).split(/[-+]/, 1)[0]?.split('.').map(Number) ?? []
  if (parts.length < 3 || parts.some((n) => !Number.isInteger(n))) return false
  if (parts[0] !== ENGINE_MAJOR) return false
  const floor = MIN_ENGINE_VERSION.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if (parts[i] !== floor[i]) return parts[i] > floor[i]
  }
  return true
}

/** Engine candidates, in preference order: our deployed copy first, then the
 *  usual install locations. `$HOME` is expanded by the remote shell. */
export const DEFAULT_ENGINE_CANDIDATES = [
  '$HOME/.ocrc/remote/engine/opencode',
  '$HOME/.opencode/bin/opencode',
  '$HOME/.local/bin/opencode',
  '/usr/local/bin/opencode',
  '/usr/bin/opencode',
]

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/** Quote a path for the remote **and** keep a leading `~`/`$HOME` expandable:
 *  `"$HOME"'/rest'` — the variable is expanded by the remote shell, everything
 *  after it cannot be re-read as shell syntax. Plain single-quoting would freeze
 *  `$HOME` into a literal path, and a `for` list needs quoting (see below). */
export function quoteRemotePath(path: string): string {
  if (path === '~') return '"$HOME"'
  if (path.startsWith('~/')) return `"$HOME"${q(path.slice(1))}`
  if (path.startsWith('$HOME/')) return `"$HOME"${q(path.slice('$HOME'.length))}`
  return q(path)
}

/** One ssh round: print `<path>\t<version>` for every existing candidate.
 *  Never trusts PATH, never runs a candidate twice. Candidates go through
 *  `quoteRemotePath` — a bare `for c in $HOME/...` would word-split, and a fully
 *  single-quoted one would silently test a literal `$HOME` path (which is how a
 *  host with a real v1 got reported as having no engine at all). */
export function buildEngineProbeCommand(candidates: readonly string[] = DEFAULT_ENGINE_CANDIDATES): string {
  return [
    'for c in ' + candidates.map(quoteRemotePath).join(' ') + '; do',
    '  if [ -x "$c" ]; then',
    '    v=$("$c" --version 2>/dev/null | head -1)',
    '    printf "%s\\t%s\\n" "$c" "$v"',
    '  fi',
    'done',
  ].join('\n')
}

export interface EngineCandidate {
  path: string
  version: string
  /** Raw line as printed by `--version` (kept for honest error messages). */
  raw: string
}

export function parseEngineProbe(stdout: string): EngineCandidate[] {
  const out: EngineCandidate[] = []
  for (const line of (stdout ?? '').split('\n')) {
    // Split BEFORE trimming: a candidate whose `--version` printed nothing ends
    // in a bare tab, and trimming first would swallow the separator and drop
    // the row — exactly the row a refusal message needs to show.
    const bare = line.replace(/\r$/, '')
    const tab = bare.indexOf('\t')
    if (tab <= 0) continue
    const path = bare.slice(0, tab).trim()
    const raw = bare.slice(tab + 1).trim()
    if (!path) continue
    out.push({ path, version: normalizeEngineVersion(raw), raw })
  }
  return out
}

export type EnginePick = { ok: true; candidate: EngineCandidate } | { ok: false; error: string; seen: EngineCandidate[] }

/** Pick the first candidate that satisfies the v2 gate. A host with only v1 is
 *  a **hard refusal** with the versions spelled out — the failure this rule
 *  exists for is silent: openchamber would start, then die on its own gate. */
export function pickV2Engine(candidates: EngineCandidate[]): EnginePick {
  for (const candidate of candidates) {
    if (isSupportedEngineVersion(candidate.version)) return { ok: true, candidate }
  }
  if (candidates.length === 0) {
    return { ok: false, error: `no acceptable OpenCode v2 was found on the remote machine (candidates: ${DEFAULT_ENGINE_CANDIDATES.join(', ')})`, seen: [] }
  }
  const seen = candidates.map((c) => `${c.path} → ${c.raw || 'unknown version'}`).join('; ')
  return {
    ok: false,
    error: `no OpenCode version on the remote machine meets the requirement (a v2 engine is required, and ≥ ${MIN_ENGINE_VERSION}): ${seen}`,
    seen: candidates,
  }
}

/** NOTE: the runtime fetch and the app `npm install` used to run *on the
 *  controlled host* (`curl … | sha256sum -c`, `npm -g --prefix …`). Both are
 *  gone: that host has no egress, so the control side prepares and pushes
 *  the bytes instead (`core/remote-instance-push.ts`). */

export interface InstanceServeOptions {
  appVersion: string
  port: number
  uiPassword?: string
  /** Absolute path on the remote; required (pin, never PATH). */
  enginePath: string
  proxy?: { httpProxy?: string; httpsProxy?: string; noProxy?: string; caPath?: string }
  /** The peer bind surface: with `lan` the serve listens on 0.0.0.0 (default
   *  loopback). `lan` without a UI password throws here — the app side refuses
   *  too, but we fail earlier, at construction. */
  bind?: BindMode
  /** The only accepted value of `OPENCHAMBER_RELAY_HOST`, `'off'` (never act as
   *  a passive relay host).
   *  **Conditional injection**: only `relayHostFor` may set it, and only when
   *  "the peer confirmed it cannot get out (none) and no relay proxy is
   *  configured". Injecting it unconditionally once left online peers falling
   *  back to standby on every reconnect with all relay terminals unreachable —
   *  for an online peer, being forced `off` costs far more than a few harmless
   *  extra dials cost an air-gapped one. */
  relayHost?: 'off'
  /** Build the log redirect + background `nohup` wrapper (CLI-style start). */
  detached?: boolean
  /** Extra env vars to export on the controlled host. The control side picks
   *  the names and supplies the values (see `OCRC_INSTANCE_ENV`); this is how a
   *  peer engine gets `{env:VAR}` references resolved without putting a secret
   *  in its config file. */
  extraEnv?: Record<string, string>
}

/**
 * The only criterion for injecting relay `off` (pure function, unit-tested):
 * **only when "the probe confirmed no egress (none) and no relay proxy is
 *  configured"**. When in doubt (unknown / dns-only / explicit direct), never
 *  inject — the cost is asymmetric: extra relay dials from an air-gapped peer
 *  are harmless retries, but an online peer forced `off` loses its whole relay.
 */
export function relayHostFor(probe: EgressProbe | undefined, relayInjected: boolean): 'off' | undefined {
  return !relayInjected && probe === 'none' ? 'off' : undefined
}

/** Controlled host: the `serve` line. Engine and runtime are absolute; the
 *  proxy block reuses `buildProxyExports` so NO_PROXY keeps 127.0.0.1 off the
 *  corporate proxy (reverse-forward territory). */
export function buildInstanceServeCommand(o: InstanceServeOptions): string {
  const p = instancePaths(o.appVersion)
  const host = o.bind === 'lan' ? '0.0.0.0' : '127.0.0.1'
  if (o.bind === 'lan' && !(o.uiPassword && o.uiPassword.trim())) {
    throw new Error('bind=lan exposes the instance to the remote machine\'s LAN — a UI password must be set first (no TLS; the password is the only gate)')
  }
  // Imported lazily to keep this module free of a hard dependency cycle.
  const exports = renderExports({
    HTTP_PROXY: o.proxy?.httpProxy,
    http_proxy: o.proxy?.httpProxy,
    HTTPS_PROXY: o.proxy?.httpsProxy,
    https_proxy: o.proxy?.httpsProxy,
    NO_PROXY: o.proxy?.httpProxy || o.proxy?.httpsProxy
      ? [o.proxy?.noProxy?.trim(), '127.0.0.1', 'localhost'].filter(Boolean).join(',')
      : o.proxy?.noProxy,
    NODE_EXTRA_CA_CERTS: o.proxy?.caPath,
  })
  const env = `${exports}${renderExports({
    ...o.extraEnv,
    OPENCODE_BINARY: o.enginePath,
    OPENCHAMBER_UI_PASSWORD: o.uiPassword,
    // renderExports drops undefined: when relayHost is unset not a single byte
    // is injected, and the app default applies (passive hosting stays allowed;
    // relay state survives restarts in its own config).
    OPENCHAMBER_RELAY_HOST: o.relayHost,
  })}`
  const line = `${env}${p.node} ${p.cli} serve --hostname ${host} --port ${o.port}`
  // Detached: log to our file, stdin from /dev/null so the backgrounded server
  // does not hold the ssh channel open after the command returns.
  return o.detached ? `nohup sh -c ${q(line)} >> ${p.log} 2>&1 < /dev/null & echo started` : line
}

/** Deterministic `export A='x' B='y'; ` prefix; blank values are dropped. */
export function renderExports(vars: Record<string, string | undefined>): string {
  const out = Object.keys(vars)
    .sort()
    .filter((k) => vars[k] !== undefined && vars[k] !== '')
    .map((k) => `${k}=${q(String(vars[k]))}`)
  return out.length ? `export ${out.join(' ')}; ` : ''
}

// ── peer firewall (closing the loop for bind=lan: once the switch is flipped,
//    the port must actually be reachable) ─────────────────────────────────────

export type FirewallBackend = 'firewalld' | 'ufw' | 'none' | 'unknown'
export type PortState = 'open' | 'closed' | 'unknown'
export type SudoMode = 'nopasswd' | 'needed'

export interface FirewallState {
  backend: FirewallBackend
  portOpen: PortState
  sudo: SudoMode
}

/** The LAN address the user specified (IP or hostname). Which address to pick
 *  on a multi-homed machine is the machine owner's decision — an earlier
 *  revision auto-picked the first `hostname -I` segment as a candidate (on EL7
 *  it picked 10.255.0.202 [synthetic address] while the user had given
 *  10.255.0.101), and that guessing path has been removed: the address comes
 *  only from explicit input. */
export function isLanAddress(s: string): boolean {
  return /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(s) && s.length <= 253
}

/**
 * Peer firewall probe: backend (firewalld/ufw/none), instance port state, sudo
 * shape. Without root the state read can fail (polkit denies it on EL7) — that
 * slot honestly says `unknown`, never a guess; when `sudo -n` works the probe
 * re-reads with sudo automatically.
 */
export function buildFirewallProbeCommand(port: number): string {
  return [
    'echo FIREWALL_BEGIN',
    'command -v firewall-cmd >/dev/null 2>&1 && echo HAS_FIREWALLD=1',
    'command -v ufw >/dev/null 2>&1 && echo HAS_UFW=1',
    'if sudo -n true 2>/dev/null; then echo SUDO=nopasswd; else echo SUDO=needed; fi',
    `st=$(firewall-cmd --state 2>/dev/null || sudo -n firewall-cmd --state 2>/dev/null)`,
    '[ -n "$st" ] && echo FW_STATE=$st || echo FW_STATE=unknown',
    `pq=$(firewall-cmd --query-port=${port}/tcp 2>/dev/null || sudo -n firewall-cmd --query-port=${port}/tcp 2>/dev/null)`,
    'if [ -n "$pq" ]; then [ "$pq" = yes ] && echo PORT=open || echo PORT=closed; else echo PORT=unknown; fi',
    `uf=$(ufw status 2>/dev/null)`,
    'echo "$uf" | grep -q "Status: active" && echo UFW=active || echo UFW=inactive',
    'echo "$uf" | grep -qE "^' + port + '/tcp[ \\t]" && echo UFW_PORT=open || echo UFW_PORT=closed',
    'echo FIREWALL_END',
  ].join('\n')
}

export function parseFirewallProbe(stdout: string): FirewallState {
  const block = /FIREWALL_BEGIN\r?\n([\s\S]*?)\r?\nFIREWALL_END/.exec(stdout)?.[1] ?? ''
  const kv = new Map<string, string>()
  for (const line of block.split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim())
  }
  let backend: FirewallBackend = 'none'
  if (kv.get('HAS_FIREWALLD')) backend = 'firewalld'
  else if (kv.get('HAS_UFW') && kv.get('UFW') === 'active') backend = 'ufw'
  // ufw installed but inactive: it filters nothing, which is `none`.
  else if (kv.get('HAS_UFW')) backend = 'none'
  const portOpen: PortState = backend === 'firewalld'
    ? (kv.get('PORT') as PortState) ?? 'unknown'
    : backend === 'ufw'
      ? (kv.get('UFW_PORT') as PortState) ?? 'unknown'
      : 'unknown'
  return { backend, portOpen, sudo: kv.get('SUDO') === 'nopasswd' ? 'nopasswd' : 'needed' }
}

/** Open/close the instance port: in password mode the first sudo reads the
 *  password from stdin via `-S` (later sudos run inside the credential-cache
 *  window); in passwordless mode everything uses `-n`. The password is fed by
 *  `sshRunWithStdin`. */
export function buildFirewallPortCommand(backend: FirewallBackend, port: number, open: boolean, useSudoPassword: boolean): string {
  const s = open ? 'add-port' : 'remove-port'
  const sudo = useSudoPassword ? 'sudo -S -p \'\' ' : 'sudo -n '
  if (backend === 'firewalld') {
    return `${sudo}firewall-cmd --permanent --${s}=${port}/tcp && sudo firewall-cmd --reload && echo FW_DONE`
  }
  return `${sudo}ufw ${open ? 'allow' : 'delete allow'} ${port}/tcp && echo FW_DONE`
}

/** Controlled host: ask the running instance for a single-use pairing link.
 *
 *  Identity is openchamber's job here — the link carries a one-time secret that
 *  the desktop app redeems for a per-device, revocable client token, so nothing
 *  of ours stores a password. `--server` is the address the *client* will dial,
 *  which is why it must be the forward the control side holds (openchamber calls
 *  that "this computer only"). The caller checks that a server is already
 *  listening: `connect-url` would otherwise start a second one. */
export function buildPairLinkCommand(o: {
  appVersion: string
  instancePort: number
  serverUrl: string
  label: string
  /** With bind=lan, appends `--lan` for the upstream CLI: the peer adds its own
   *  LAN address to the candidates (it knows its own IP); ocrc does not
   *  assemble it. `--server` (the control-side forward) stays unchanged — the
   *  control-side path is always among the candidates. */
  lan?: boolean
}): string {
  const p = instancePaths(o.appVersion)
  const lan = o.lan ? ' --lan' : ''
  return `${p.node} ${p.cli} connect-url --port ${o.instancePort} --server ${q(o.serverUrl)}${lan} --name ${q(o.label)}`
}

/** The `openchamber://connect?v=2&p=<base64url>` link out of `connect-url`'s boxed output. */
export function parsePairLink(output: string): string | undefined {
  return output.match(/openchamber:\/\/connect\?v=2&p=[A-Za-z0-9_-]+/)?.[0]
}

/** What the link says, for display: label, expiry, route count. Never the
 *  secret — that belongs to the app that redeems it. */
export function describePairLink(link: string): { label?: string; expiresAt?: string; candidates: number } | undefined {
  try {
    const payload = JSON.parse(Buffer.from(new URL(link).searchParams.get('p') ?? '', 'base64url').toString('utf8'))
    return {
      ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
      ...(typeof payload.expiresAt === 'string' ? { expiresAt: payload.expiresAt } : {}),
      candidates: Array.isArray(payload.candidates) ? payload.candidates.length : 0,
    }
  } catch {
    return undefined
  }
}

/** Controlled host: stop by port (openchamber's own CLI owns the daemon lifecycle). */
export function buildInstanceStopCommand(appVersion: string, port: number): string {
  const p = instancePaths(appVersion)
  return `${p.node} ${p.cli} stop --port ${port} || true`
}

/** Controlled host: machine-readable status; the caller parses `running`. */
export function buildInstanceStatusCommand(appVersion: string, port: number): string {
  const p = instancePaths(appVersion)
  return `${p.node} ${p.cli} status --port ${port} --json 2>/dev/null || true`
}

/** Anything that can be reached over ssh — `RemoteInstance` and `RemoteHost`
 *  both are; the provisioning/forward layers only need this much.
 *
 *  `sshAuth`/`sshPassword` are the two-mode auth choice. Absent
 *  `sshAuth` = `key`, which is what every existing record and caller means. */
export interface SshTargetRef extends SshAuthSpec {
  host: string
  port?: number
  user?: string
}

/** Host-key policy for every ssh we spawn: `accept-new` = trust on first use
 *  (the key is recorded on first contact), and a **changed** key afterwards is
 *  a hard failure — exactly the container-rebuild/re-imaged-peer case where
 *  `no` used to silently accept an impostor. Explicit pinning: `sshKnownHosts`
 *  (a `UserKnownHostsFile` path) narrows trust to a file the operator wrote. */
export function strictHostKeyArgs(spec: Pick<SshAuthSpec, 'sshKnownHosts'>): string[] {
  return [
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(spec.sshKnownHosts ? ['-o', `UserKnownHostsFile=${spec.sshKnownHosts}`] : []),
  ]
}

/** When ssh stderr says the host key changed / verification failed, the error
 *  must carry the fix (remove the stale key, or pin the trusted one) — never a
 *  bare exit code. Empty string when the failure is something else. */
export function hostKeyFailureHint(host: string, sshStderr: string): string {
  if (!/REMOTE HOST IDENTIFICATION HAS CHANGED|host key verification failed/i.test(sshStderr ?? '')) return ''
  return [
    'The host key does not match the local known_hosts (common after the peer was reinstalled / replaced). Fix:',
    `  ssh-keygen -R ${host}   # remove the stale key and retry (accept-new records the new one)`,
    'Or write the trusted host key into a known_hosts file and set sshKnownHosts on the instance record (UserKnownHostsFile pinning).',
  ].join('\n')
}

/**
 * Auth mode → ssh options. One function so the one-shot path and the
 * tunnel path cannot drift apart — a tunnel that authenticates differently from
 * the probe that just succeeded is a bug that only shows up as
 * "the dry run passed and the start failed".
 *
 *   · **key** (default): `BatchMode=yes`. A prompt nobody can answer is an
 *     error we want immediately, not a hang. With `sshKeyPath` (quick key
 *     select) adds `-i <path> -o IdentitiesOnly=yes`: an explicit identity and
 *     only that one — otherwise the default identity / agent goes first, which
 *     is the root cause of confusing `Permission denied (publickey)` failures
 *     (observed on a real deployment onto the target host). The argv array goes
 *     straight to spawn with no shell interpolation, so paths with spaces are
 *     naturally safe (local args never go through the remote q() string).
 *   · **password**: `BatchMode` must go off or ssh never consults the askpass
 *     helper. `PubkeyAuthentication=no` is not cosmetic: with a
 *     passphrase-protected key in `~/.ssh`, ssh would offer that key first, fail,
 *     and only then ask for a password — turning the user's own key into a
 *     source of confusing "wrong passphrase" failures for a peer we were told to
 *     reach with a password. `NumberOfPasswordPrompts=1` keeps one bad password
 *     from eating the whole 20 s host-proxy budget in retries.
 */
export function sshAuthArgs(target: SshTargetRef): string[] {
  if (target.sshAuth !== 'password') {
    // Alias first (enforcing the mutually exclusive semantics): an alias
    // profile must never carry -i/IdentitiesOnly — that would narrow the
    // config alias's identity to some unrelated key (the exact inverse of the
    // deployment case above).
    return target.sshKeyPath && !target.sshAlias
      ? ['-o', 'BatchMode=yes', '-i', target.sshKeyPath, '-o', 'IdentitiesOnly=yes']
      : ['-o', 'BatchMode=yes']
  }
  return [
    '-o', 'BatchMode=no',
    '-o', 'PubkeyAuthentication=no',
    '-o', 'PreferredAuthentications=password,keyboard-interactive',
    '-o', 'NumberOfPasswordPrompts=1',
  ]
}

/** Dial target and port (quick-key-select alias profile): when `sshAlias`
 *  exists the target string is just the alias, and `-p`/`user@` are omitted —
 *  HostName/User/Port come with the alias block in ~/.ssh/config; the record's
 *  host/user/port are bookkeeping only (the panel may keep them as-is; `-p`
 *  would override the config's Port, so an alias profile never sends it). */
export function sshDialArgs(target: SshTargetRef): string[] {
  if (target.sshAlias) return [target.sshAlias]
  return [target.user ? `${target.user}@${target.host}` : target.host]
}

/** ssh argv for a **one-shot** remote command (probes, provisioning scripts).
 *  No `-N`, no forward: the remote shell runs `command` and exits.
 *  Alias profile (quick key select): no `-p`/`user@`; the target string is the
 *  ~/.ssh/config alias (see sshDialArgs). */
export function buildSshExecArgs(target: SshTargetRef, command: string): string[] {
  return [
    ...sshAuthArgs(target),
    '-o', 'ConnectTimeout=10',
    ...strictHostKeyArgs(target),
    ...(target.sshAlias ? [] : ['-p', String(target.port || 22)]),
    ...sshDialArgs(target),
    command,
  ]
}

/** Remote: does a TCP port accept on the controlled host's loopback? Used to
 *  tell "the tunnel from an earlier run already carries the -R relay" (reuse it)
 *  from "something else holds the local port" (refuse loudly). */
export function buildRemotePortProbeCommand(appVersion: string, port: number): string {
  const node = instancePaths(appVersion).node
  const js = `const n=require('net');const s=n.connect(${port},'127.0.0.1',()=>{console.log('open');s.destroy();process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)});setTimeout(()=>{console.log('closed');s.destroy();process.exit(0)},3000)`
  return `if [ -x ${node} ]; then ${node} -e "${js}"; else echo closed; fi`
}

/** Remote: is a port already taken **on the peer**? A3 shows the answer next to
 *  the instance-port field, because a busy port is the most common start failure
 *  and the one the user can still fix before anything is written.
 *
 *  Three ways to answer, in order of trust: the runtime we push (an exact
 *  connect), then `ss`/`netstat` (a listening-socket listing), then **unknown**.
 *  `unknown` is a real answer and is reported as one — a fresh peer has neither
 *  our runtime nor necessarily `ss`, and "we could not tell" must never be shown
 *  as "free" (that is the shape of bug where the user is told a port is fine and
 *  the start then fails). */
export function buildPeerPortProbeCommand(appVersion: string, port: number): string {
  const node = instancePaths(appVersion).node
  const js = `const n=require('net');const s=n.connect(${port},'127.0.0.1',()=>{console.log('open');s.destroy();process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)});setTimeout(()=>{console.log('closed');s.destroy();process.exit(0)},2000)`
  return [
    `if [ -x ${node} ]; then ${node} -e "${js}";`,
    `elif command -v ss >/dev/null 2>&1; then ss -ltn 2>/dev/null | grep -q "[:.]${port} " && echo open || echo closed;`,
    `elif command -v netstat >/dev/null 2>&1; then netstat -ltn 2>/dev/null | grep -q "[:.]${port} " && echo open || echo closed;`,
    'else echo unknown; fi',
  ].join(' ')
}

/** `open` / `closed` / `unknown` — anything else is treated as unknown. */
export function parsePortProbe(stdout: string): 'open' | 'closed' | 'unknown' {
  const last = (stdout ?? '').trim().split('\n').pop()?.trim() ?? ''
  return last === 'open' || last === 'closed' ? last : 'unknown'
}

/**
 * Remote: which egress the **running** instance was started with.
 *
 * Why this exists: the relay env is decided when the instance starts, so a peer
 * whose internet disappears (or comes back) keeps running with the *old* decision
 * until it is restarted — and `up` used to answer "already serving, reusing, not
 * restarting" while the engine silently had no egress at all (measured on EL7
 * with its internet cut: policy flipped to relay, running instance carried zero
 * proxy variables, `up` still said online).
 *
 * Two details that only a live run reveals:
 *   · The instance port is the discriminator, **not** the command shape. Our serve
 *     line is `<node> <cli.js> serve --hostname <loopback|0.0.0.0> --port 2610`, but the
 *     process that ends up holding the listener is openchamber's own child,
 *     `.../server/index.js --port 2610 -`. Matching on `serve --hostname` found
 *     nothing (measured), so we match on `--port <instancePort>`.
 *   · The port travels as a **shell variable**: a `sh -c` script carries its own
 *     text in argv, so a literal `--port 2610` would match the probing shell and
 *     report the wrong process.
 */
export function buildInstanceProxyProbeCommand(_appVersion: string, port: number): string {
  return [
    `PORT=${port}`,
    'ME=$$',
    'FOUND=""',
    'for d in /proc/[0-9]*; do',
    '  pid=${d#/proc/}',
    '  [ "$pid" = "$ME" ] && continue',
    '  c=$(tr \'\\0\' \' \' < "$d/cmdline" 2>/dev/null) || continue',
    '  case "$c" in *"--port $PORT"*)',
    '    case "$c" in *".ocrc/remote"*) FOUND="$pid"; break ;; esac',
    '    [ -n "$FOUND" ] || FOUND="$pid"',
    '  ;; esac',
    'done',
    'if [ -z "$FOUND" ]; then echo "PROXY=unknown";',
    'elif tr \'\\0\' \'\\n\' < "/proc/$FOUND/environ" 2>/dev/null | grep -q "^HTTPS_PROXY="; then',
    '  tr \'\\0\' \'\\n\' < "/proc/$FOUND/environ" 2>/dev/null | sed -n "s/^HTTPS_PROXY=//p" | head -1 | sed "s/^/PROXY=/"',
    'else echo "PROXY=none"; fi',
  ].join('\n')
}

/** `none` (no proxy at all) / `unknown` (no serve process found) / the URL. */
export function parseInstanceProxyProbe(stdout: string): 'none' | 'unknown' | string {
  const line = (stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('PROXY=')).pop()
  if (!line) return 'unknown'
  const value = line.slice('PROXY='.length).trim()
  if (!value || value === 'unknown') return 'unknown'
  return value === 'none' ? 'none' : value
}

/** The relay URL the engine must carry when this peer goes through us. */
export function relayProxyUrl(remotePort: number): string {
  return `http://127.0.0.1:${remotePort}`
}

/** The two peer-side logs that explain a failure, in one round trip.
 *
 *  `instance.log` is **ours** (the `nohup` redirect of the serve line: startup
 *  errors, the engine's own complaints) and `~/.config/openchamber/logs/
 *  openchamber-<port>.log` is the instance's own (HTTP layer, guests, the
 *  desktop-facing bits). Diagnosing "it is running but nothing works" needs both,
 *  and asking for them separately would double the round trips for no reason.
 *
 *  The log name carries the **instance port** because that is how openchamber
 *  names it (one file per served port), and the glob is deliberately not used:
 *  a peer running two instances must not hand us the other one's log. */
export function buildPeerLogCommand(appVersion: string, port: number, lines = 40): string {
  const p = instancePaths(appVersion)
  const appLog = `$HOME/.config/openchamber/logs/openchamber-${port}.log`
  return [
    `echo "PATH_INSTANCE=${p.log}"`,
    `echo "PATH_APP=${appLog}"`,
    'echo "INSTANCE_BEGIN"',
    `tail -n ${lines} ${p.log} 2>/dev/null`,
    'echo "INSTANCE_END"',
    'echo "APP_BEGIN"',
    `tail -n ${lines} ${appLog} 2>/dev/null`,
    'echo "APP_END"',
    'echo "DONE=1"',
  ].join('\n')
}

export interface PeerLogs {
  instance: string[]
  app: string[]
  paths: { instance: string; app: string }
}

export function parsePeerLogs(stdout: string): PeerLogs {
  const section = (name: string): string[] => {
    const m = new RegExp(`${name}_BEGIN\\r?\\n([\\s\\S]*?)\\r?\\n${name}_END`).exec(stdout)
    if (!m) return []
    return m[1].split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim().length > 0)
  }
  return {
    instance: section('INSTANCE'),
    app: section('APP'),
    paths: {
      instance: /^PATH_INSTANCE=(.*)$/m.exec(stdout)?.[1]?.trim() ?? '',
      app: /^PATH_APP=(.*)$/m.exec(stdout)?.[1]?.trim() ?? '',
    },
  }
}

/**
 * Pick the human-readable line from the tail of a failed start's instance.log:
 * node crash logs end with stack traces and closing noise — `requireStack: []`,
 * `}`, `Node.js v24.22.0` — and the old implementation took the last 3 lines,
 * which filtered out the actual error line (`Error: Cannot find module '…'`)
 * and showed the user three lines of noise. This does the opposite: **prefer
 * the first Error/exception line**; without one, fall back to the first
 * non-noise lines (with a line or two of context); if it is all noise, return
 * empty honestly (the caller decides how to handle it).
 * Pure function, so a captured log can be fed straight back as a regression.
 */
export function errorLineFromLog(lines: readonly string[]): string {
  const clean = (lines ?? []).map((l) => l.replace(/\r$/, '').trim()).filter(Boolean)
  const isNoise = (l: string): boolean =>
    /^requireStack:/.test(l)
    || /^[{}]+$/.test(l)
    || /^Node\.js v\d/.test(l)
    || /^at /.test(l)
    || /^node:internal\//.test(l)
    || /^throw err;?$/.test(l)
    || /^-+$/.test(l)
    || /^\^+$/.test(l)
  const errLine = clean.find((l) => /^(?:[A-Za-z_$][\w$.]*)?(?:Error|Exception)\b:? /.test(l) || /^Error$/.test(l))
  if (errLine) return errLine
  return clean.filter((l) => !isNoise(l)).slice(0, 2).join(' | ')
}

/** Remote: can the instance's terminal actually load? node-pty ships prebuilt
 *  binaries an EL7 host cannot dlopen. Measured on the EL7 target:
 *  `pty.node` needs **GLIBC_2.28** *and* GLIBCXX_3.4.21/22, while the host has
 *  glibc 2.17 / GLIBCXX up to 3.4.19. The glibc requirement is why shipping a
 *  newer libstdc++ does **not** help — only "rebuild against the host glibc"
 *  or "use Bun's own pty" remain on the table.
 *
 *  The loader's own message is misleading ("Cannot find module
 *  ./prebuilds/linux-x64/pty.node" — the file is right there); requiring the
 *  .node directly surfaces the real error, which is what we want the user to
 *  read instead of a silently dead terminal button.
 *
 *  npm does not guarantee node-pty's directory position (same double lookup as
 *  build-app-pack.mjs and the two pty rebuild scripts): in the old layout it is
 *  nested under `@openchamber/web/node_modules/`, and `npm ci`'s tree
 *  **hoists** it to `lib/node_modules/`. Observed packages ship only the
 *  hoisted layout — checking only the nested path would misreport an installed
 *  machine as "Cannot find module …/web/node_modules/node-pty/prebuilds/
 *  linux-x64/pty.node" (the file is actually on the hoisted path, and the
 *  glibc-2.17 rebuild works there).
 *  Prints `terminal-ok` or `terminal-unavailable: <first line>`. */
export function buildTerminalProbeCommand(appVersion: string): string {
  const p = instancePaths(appVersion)
  const node = p.node
  const js = `const f=process.argv[1]+'/prebuilds/'+process.platform+'-'+process.arch+'/pty.node';try{require(f);console.log('terminal-ok')}catch(e){console.log('terminal-unavailable: '+String(e.message).split('\\n')[0])}`
  const nested = quoteRemotePath(`${p.appPrefix}/lib/node_modules/@openchamber/web/node_modules/node-pty`)
  const hoisted = quoteRemotePath(`${p.appPrefix}/lib/node_modules/node-pty`)
  return [
    `if [ ! -x ${node} ]; then echo terminal-unavailable: runtime not in place; exit 0; fi`,
    `for d in ${nested} ${hoisted}; do`,
    '  [ -d "$d" ] || continue',
    `  ${node} -e "${js}" "$d"`,
    '  exit 0',
    'done',
    'echo terminal-unavailable: no node-pty in the app tree',
  ].join('\n')
}

export type TerminalProbe = { ok: true } | { ok: false; reason: string }

export function parseTerminalProbe(stdout: string): TerminalProbe {
  const line = (stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? ''
  if (line === 'terminal-ok') return { ok: true }
  const reason = line.startsWith('terminal-unavailable:') ? line.slice('terminal-unavailable:'.length).trim() : line || '(no output)'
  return { ok: false, reason }
}

/** The **actionable** shape of "one-click external": the desktop app's Remote
 *  Instances list is owned by the desktop shell itself (the `desktopSshInstances`
 *  settings key, an owner=desktop-shell desktop-only surface) — an external
 *  writer guessing its shape would only corrupt user config. So this computes,
 *  verifies and hands over in one pass the three items the desktop dialog
 *  needs: the URL (already on the forward), the UI password (shown only in a
 *  local terminal, never echoed over HTTP) and the port (instance port matches
 *  the forward port). A person pastes along with it, a script reads the JSON —
 *  that is the whole of "one click" within the boundary we can be responsible
 *  for. */
export interface DesktopHandoff {
  id: string
  /** The URL for the desktop app's "Remote Instance" address field. */
  url: string
  /** The password the desktop app wants (also logs into the browser UI). */
  uiPassword?: string
  /** The port that goes with `url` (the other item in the desktop dialog). */
  port: number
  instancePort: number
  appVersion: string
  running: boolean
  engine?: { path: string; version: string }
  /** Instruction lines shown directly to the user (terminal/panel). */
  lines: string[]
}

/** Pure: build the handoff from the record + status (no network, unit-testable). */
export function buildDesktopHandoff(
  instance: RemoteInstance,
  status: { state?: string; engine?: { path: string; version: string } } | undefined,
): DesktopHandoff {
  const url = `http://127.0.0.1:${instance.localPort}`
  const running = status?.state === 'online'
  const lines = [
    `address : ${url}`,
    instance.uiPassword ? `password : ${instance.uiPassword}` : 'password : (not in the profile — run ocrc remote add first)',
    `port : ${instance.localPort} (instance port ${instance.instancePort})`,
    running ? 'state : online — ready to open' : status?.state === 'disabled' ? `state : disabled — run ocrc remote set ${instance.id} --enabled true first` : `state : ${status?.state ?? 'unknown'} — run ocrc remote up ${instance.id} first`,
  ]
  return {
    id: instance.id,
    url,
    uiPassword: instance.uiPassword,
    port: instance.localPort,
    instancePort: instance.instancePort,
    appVersion: instance.appVersion,
    running,
    engine: status?.engine,
    lines,
  }
}
export interface ForwardSpec extends SshAuthSpec {
  host: string
  port: number
  user?: string
  localPort: number
  remotePort: number
  /** Same ssh process, opposite direction — brings the control side's
   *  egress relay onto the controlled host's loopback (`-R`). One connection
   *  carries both directions, so a dropped tunnel loses egress and UI together
   *  and the reconnect logic only has one thing to watch. */
  reverse?: { remotePort: number; localPort: number }
}

/** Control side: the ONE connection — a local forward to the instance port, plus
 *  the reverse forward that gives the controlled host its egress.
 *  `ExitOnForwardFailure` so a busy local port surfaces instead of a silently
 *  unforwarded session; keepalives so a dead peer is noticed. */
export function buildForwardArgs(spec: ForwardSpec): string[] {
  return [
    ...sshAuthArgs(spec),
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    ...strictHostKeyArgs(spec),
    '-o', 'ExitOnForwardFailure=yes',
    ...(spec.sshAlias ? [] : ['-p', String(spec.port || 22)]),
    '-N',
    '-L', `127.0.0.1:${spec.localPort}:127.0.0.1:${spec.remotePort}`,
    ...(spec.reverse ? ['-R', `127.0.0.1:${spec.reverse.remotePort}:127.0.0.1:${spec.reverse.localPort}`] : []),
    ...sshDialArgs(spec),
  ]
}

/** Reverse-only forward for the external-tunnel mode: the desktop shell owns
 *  the UI's `-L`, this process owns the `-R` egress leg. Same ssh options, no
 *  `-L`, so the two processes cannot fight over the local port. */
export function buildRelayForwardArgs(spec: ForwardSpec): string[] {
  if (!spec.reverse) throw new Error('relay forward requires a reverse spec')
  const args = buildForwardArgs(spec)
  const i = args.indexOf('-L')
  if (i !== -1) args.splice(i, 2)
  return args
}

/** Health/identity probe targets on the forwarded URL, in checking order.
 *  `capabilities` must contain `api.runtime-url.v1` — that is the
 *  one openchamber's own host probe treats as a hard requirement. */
export const REQUIRED_INSTANCE_CAPABILITY = 'api.runtime-url.v1'

export interface InstanceVersionPayload {
  status?: string
  openchamberVersion?: string
  compatibility?: { apiVersion?: number; minClientApiVersion?: number; capabilities?: string[] }
  serverId?: string
}

export type InstanceProbe =
  | { ok: true; version: string; capabilities: string[]; serverId?: string }
  | { ok: false; error: string }

/** `GET /api/opencode/compatibility` — what the **running instance** actually
 *  launched. This is the only honest answer to "which engine is behind the
 *  panel": `up`'s own pick is what we *asked* for, this is what is serving. */
export interface EngineCompatPayload {
  state?: string
  version?: string
  binary?: string
  port?: number
}

export type CompatJudgement =
  | { ok: true; version: string; binary: string }
  | { ok: false; error: string; state?: string; terminal?: boolean }

/** Refuse anything that is not a v2 engine behind an absolute path. An
 *  instance that adopted a leftover process, or one whose `OPENCODE_BINARY`
 *  was ignored, shows up here — not in the user's face three clicks later. */
export function judgeEngineCompat(payload: EngineCompatPayload | undefined): CompatJudgement {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'the instance returned no OpenCode compatibility info' }
  const state = String(payload.state ?? '')
  const version = normalizeEngineVersion(String(payload.version ?? ''))
  const binary = String(payload.binary ?? '')
  if (state !== 'compatible') {
    // incompatible is the instance's explicit verdict, final on the spot;
    // checking/empty intermediate values go to withCompatRetry's window
    // (the engine child-process handshake is not settled yet).
    const terminal = state === 'incompatible'
    return { ok: false, error: `instance OpenCode compatibility state=${state || '(empty)'} (compatible required)`, state: state || undefined, terminal }
  }
  if (!isSupportedEngineVersion(version)) {
    return { ok: false, error: `the instance's OpenCode ${version || '(version unknown)'} does not meet the requirement (v2 needed, and ≥ ${MIN_ENGINE_VERSION})${binary ? `; binary ${binary}` : ''}`, terminal: true }
  }
  if (!binary.startsWith('/')) {
    return { ok: false, error: `the OpenCode path the instance reports is not an absolute path: ${binary || '(empty)'}`, terminal: true }
  }
  return { ok: true, version, binary }
}

/** Bounded retry around the compat probe (a real race seen in the field: same
 *  version combination, same engine, one host passes the gate and another does
 *  not — right after the instance starts, while the engine child-process
 *  handshake is unsettled, the compatibility endpoint can report a transient
 *  state or the fetch can fail outright, so a single shot misjudges). Policy:
 *  terminal states (success, a clear `incompatible`, and the deterministic
 *  failures judgeEngineCompat marks terminal) return on the spot; everything
 *  else (fetch failure / checking and other intermediates) is re-asked every 2 s
 *  within a ~10 s window, and the last result is returned honestly when the
 *  window closes. probe/sleep are injectable — timing tests do not really wait. */
export async function withCompatRetry(
  probe: () => Promise<CompatJudgement>,
  opts: { attempts?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CompatJudgement> {
  const attempts = opts.attempts ?? 6
  const intervalMs = opts.intervalMs ?? 2_000
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  let last = await probe()
  for (let i = 1; i < attempts; i++) {
    if (last.ok || last.terminal) return last
    await sleep(intervalMs)
    last = await probe()
  }
  return last
}

/** Judge `/api/version`. Missing capability or major < 2 = refuse (same rule as
 *  the desktop probe), so we fail here rather than inside the user's browser. */
export function judgeInstanceVersion(payload: InstanceVersionPayload | undefined): InstanceProbe {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'the instance returned no version info' }
  const version = String(payload.openchamberVersion ?? '')
  if (payload.status !== 'ok' || !version) {
    return { ok: false, error: `the instance's version response is not OpenChamber (got ${JSON.stringify(payload).slice(0, 120)})` }
  }
  const capabilities = payload.compatibility?.capabilities ?? []
  if (!capabilities.includes(REQUIRED_INSTANCE_CAPABILITY)) {
    return { ok: false, error: `the instance lacks capability ${REQUIRED_INSTANCE_CAPABILITY} (version ${version}) — upgrade the instance` }
  }
  if (Number(version.split('.')[0]) < 2) return { ok: false, error: `instance version ${version} is too old (major=2 required)` }
  return { ok: true, version, capabilities, serverId: payload.serverId }
}
