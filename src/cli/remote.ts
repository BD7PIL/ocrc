import { createLogger } from '../utils/logger.js'
import { ocrcHome } from '../utils/paths.js'
import { join } from 'node:path'
import { createRemoteInstancesStore, redactInstance, remoteInstancesPath } from '../core/remote-instances.js'
import { createRemoteInstanceManager, cleanSshNoise, proxyConfig, type InstanceStatus } from '../core/remote-instance-bridge.js'
import { formatSyncScope } from '../core/instance-config.js'
import { DEFAULT_APP_VERSION, DEFAULT_INSTANCE_PORT, DEFAULT_LOCAL_PORT, PROXY_DEFAULTS, RECONNECT_DEFAULTS, buildDesktopHandoff, instanceIdFor, type RemoteInstance } from '../core/remote-instance.js'
import { appPayloadPath, buildOfflineGuardExports, ensureAppPayload, ensureEngineBinary, ensureRuntimePayload, runtimePayloadPath, sha512Base64, sha256Hex, appTreeDir } from '../core/remote-instance-push.js'
import { resolveComponentSources } from '../core/components.js'
import { PREFS_CARRY_FILES, type PrefsCarryFile } from '../core/openchamber-prefs.js'
import { bootstrapRemoteInstance, type BootstrapRecordInput, type BootstrapStep } from '../core/remote-instance-bootstrap.js'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { openUrlExternally } from '../utils/open-url.js'

const log = createLogger('remote-cli')

/** Where a detached relay records what it dialled. */
function relayLogPath(): string {
  return join(ocrcHome(), 'remote-relay.log')
}

function portAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    const done = (v: boolean) => { s.destroy(); resolve(v) }
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
    s.setTimeout(1_000, () => done(false))
  })
}

/** Make sure an egress relay is listening for this instance before we start it.
 *  Reuses whatever already listens (another instance's relay, or the panel's). */
async function ensureRelay(instance: RemoteInstance): Promise<'existing' | 'started' | 'off'> {
  const cfg = proxyConfig(instance)
  if (!cfg.enabled) return 'off'
  if (await portAccepts(cfg.localPort)) return 'existing'
  const logFile = relayLogPath()
  const entry = process.argv[1] ?? ''
  const allowArg = cfg.allow.length > 0 ? ['--allow', cfg.allow.join(',')] : []
  const child = spawn(process.execPath, [entry, 'remote', 'proxy-serve', '--port', String(cfg.localPort), '--log', logFile, ...allowArg], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  for (let i = 0; i < 20; i += 1) {
    if (await portAccepts(cfg.localPort)) {
      console.log(`egress relay listening on 127.0.0.1:${cfg.localPort} (log ${logFile})`)
      return 'started'
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  console.error(`warning: egress relay did not come up (127.0.0.1:${cfg.localPort}) — OpenCode on the peer will have no egress`)
  return 'off'
}

/**
 * `ocrc remote …` — the remote-instance line without the panel.
 *
 * Same store, same manager as the host process (`~/.ocrc/remote-instances.json`),
 * so a tunnel brought up here is the one the panel shows, and the desktop
 * openchamber's "external" entry can attach to it.
 */

const HELP = `
ocrc remote — remote OpenChamber instances (manage a machine over ssh)

USAGE:
  ocrc remote add --host H [--user U] [--port 22] [--name N]
                  [--ssh-auth key|password] [--ssh-password P]
                  [--egress auto|relay|direct] [--provision push|reuse] [--bind loopback|lan] [--provider-baseurl id=url,...]
                  [--instance-port ${DEFAULT_INSTANCE_PORT}] [--local-port ${DEFAULT_LOCAL_PORT}]
                  [--engine-path /abs/path] [--app-version ${DEFAULT_APP_VERSION}]
                  --ssh-auth password: with no --ssh-password, one line is read from the terminal (no echo) or stdin
                  --egress: auto (default, probe the peer) | relay (force via the control side) | direct (force direct)
                  --provision: push (default, push the payloads) | reuse (push no bytes; check + pin the engine version)
                  --bind: loopback (default, local forwarding / official relay only) | lan (the instance listens on 0.0.0.0, reachable
                          directly from the peer's LAN; single-factor password without TLS — trusted LANs only; applies on next up)
                  --provider-baseurl: rewrite these providers' baseURL during config sync (a peer without egress reaches them
                                  through the LAN gateway; sets both v2 providers.<id>.settings.baseURL and legacy provider.<id>.options.baseURL)
  ocrc remote set <id> [--bind loopback|lan] [--egress auto|relay|direct] [--enabled true|false]
                                   change a closed-set field (applies on next up; saved immediately); --enabled false disables (applies to the next request; no probing/auto-restore)
  OCRC_INSTANCE_ENV=TAVILY_API_KEY[,OTHER] environment variable
                   pass these control-side variables into the peer instance's serve line (so {env:…} references in the config resolve;
                   the secrets stay in the control-side process env only — never written into any config file)
  ocrc remote list [--json]
  ocrc remote plan <id>            read-only check: connectivity / environment / engine version / install steps; writes nothing on the peer
  ocrc remote apply <id> [--force] push runtime + engine (v2 pinned version) + app (control-side payloads; the peer needs no internet)
                  [--engine-version V] [--offline-guard] [--trace <strace output file>]
                  [--component <dir|tgz|npm-spec>]... [--with-components]
                                   components: --with-components reads the plugins array of the control-side opencode.json(c)
                                   (entries with provision.json install their package, the rest sync the entry only; a fetch failure fails hard);
                                   --component explicit sources work as before
  ocrc remote up <id> [--offline-guard] [--no-proxy] [--open] [--no-provision] [--yes]
                   start/reuse the instance + forwards + egress relay; when payloads (runtime/OpenChamber/engine) are missing
                   it first runs the same push as apply, then starts — an interactive terminal lists the plan for confirmation,
                   a non-interactive run needs --yes (without it: exit 2, print only, write nothing); --no-provision skips stocking and just starts
  ocrc remote relay-status <id>    relay port and log tail (did the peer really go through the egress proxy)
  ocrc remote down <id>            stop the instance + remove the forwards (keeps the record)
  ocrc remote status [id]          status (includes the peer's engine path and version)
  ocrc remote connect <id> [--json] [--open]
                                   the three reads (address / UI password / port) — the browser/manual path; to install into the official app use pairlink
  ocrc remote pairlink <id> [--json] [--open] [--lan <address>]
                                   ask upstream for a pairing link (one-time; exchanged for a per-device token, revocable, no expiry)
                                   --lan: LAN direct candidate — name one address of the peer (for multi-NIC hosts try them one by one;
                                          the panel has per-address buttons with measured badges); the address is probed and the
                                          instance port opened before the link is generated (sudo prompts once in the terminal,
                                          used and discarded, never in argv)
                                   --open: launches the desktop app to confirm; after confirmation the machine appears under "Other OpenChamber servers"
  ocrc remote laninfo <id>         the address menu for pairing (terminal form): all peer addresses + per-address reachability probe
                                   + firewall truth — picking the address is pairlink --lan's job
  ocrc remote lan-close <id>       retract the firewall rule previously opened for the instance port (the follow-up to switching bind
                                   back to loopback; closes only our instance port; prompts for the sudo password once if missing)
  ocrc remote config-diff <id> [--component <src>]... [--with-components]
                                   local vs peer config diff (both directions) + what one sync would do (read-only)
  ocrc remote sync-config <id> [--delete a,b] [--delete-key provider:x,mcp.servers:y] [--dry-run]
                  [--component <src>]... [--with-components]
                  [--prefer-commented-target] [--only <path>]...
                                   push the whitelisted config (merge opencode.json keeping peer-only keys, push diffs only, back up the old file first)
                                   --delete: peer-only files are deleted explicitly (backed up first too)
                                   --delete-key: delete peer-only config keys (providers:x / provider:x / mcp.servers:y)
                                   --only: push only the named files (terminal form of the panel tree; the config doc is unaffected).
                                   when absent, the record's per-entry sync scope is the default (the panel's "Sync scope" card,
                                   stored in ~/.ocrc/remote-instances.json; an explicit --only always overrides it)
                                   --prefer-commented-target: allow rewriting a commented peer config (comments are lost; default writes opencode.json)
  ocrc remote config-pull <id> <path>... [--dry-run]
                                   pull peer paths back to the control side (peerOnly is conflict-free; "differs on both sides" snapshots to
                                   ~/.ocrc/pull-backup-<timestamp>/ before overwriting; 512MB cap; paths relative to ~/.config/opencode)
  ocrc remote extensions <id> [--json]        control-side openchamber extensions + their state on the remote (read-only)
  ocrc remote sync-extensions <id> [--only <ext-id>]... [--grants] [--dry-run]
                                              push the selected extensions and install them via the remote openchamber's
                                              extension API (install only by default; --grants also carries the grants approved
                                              on this computer); no --only = every local extension except ocrc
  ocrc remote prefs <id> [--json]             control-side openchamber preference files + the carry plan (read-only)
  ocrc remote sync-prefs <id> [--only <file>]... [--dry-run]
                                              carry settings.json / preferences.json / routing.json / plugin-switches.json to the remote
                                              (~/.config/openchamber; remote files are backed up first; no --only = every file present locally)
  ocrc remote sync-auth <id>       write this machine's auth.json api credentials into the running engine
                                    (commits only when the target instance is bound; refuses for stopped instances — no pre-seeded shared auth.json)
  ocrc remote upgrade <id> [--to V] [--keep-old]
                                    upgrade to the control-side app's pinned version (no-op when already on it);
                                    old version slots are cleaned up automatically on success (--keep-old keeps them)
  ocrc remote rollback <id>        roll back to the retained old version directory and restart + health check;
                                    the fallback when an upgrade fails its health check (successful upgrades clear the old version, --keep-old excepted);
                                    with nothing to roll back to it errors clearly and changes nothing
  ocrc remote prune <id> [--dry-run]
                                    clear retained old version directories (the manual follow-up to the post-upgrade cleanup);
                                    deletes only old version directories — the running version and its same-version repair backups are untouched
                                    --dry-run: list what would be deleted, delete nothing
  ocrc remote open <id>            print the URL (and try to open it in the system browser)
  ocrc remote logs <id>            local tunnel / tunnel-reconnect log tail
  ocrc remote peerlog <id> [--lines N]  peer log tail (our instance.log + the peer's OpenChamber log)
  ocrc remote switches <id> [--reconnect on|off] [--restore on|off] [--replay on|off]
                                    persist the connection switches: 1) auto-reconnect on drop 2) self-restore after a control-side restart
                                    3) queue and replay operations made while offline (saved immediately; restarts keep following them)
  ocrc remote supervise             run tunnel supervision in the foreground (follows the recorded switches; Ctrl-C exits)
  ocrc remote guard-env             print the offline guard's environment exports (scripts reuse the exact same poisoning)
  ocrc remote payload-sha <file>    payload file size + sha512 (base64) / sha256 (hex) — one JSON line
  ocrc remote remove <id>          delete the record (touches nothing on the peer)
  ocrc remote proxy <id> on|off           toggle the peer engine's egress proxy (saved immediately)
  ocrc remote proxy <id> allow <a,b>      destination allowlist (suffix match at the boundary; empty = deny loopback only)
  ocrc remote proxy <id> allow-clear      clear the allowlist
  ocrc remote proxy-serve [--port 4711] [--log F]  run the egress relay in the foreground (up starts it automatically)
  ocrc remote proxy-log <file>            interpret the relay log: did the peer really use our proxy
  ocrc remote prepare [--app-version V] [--engine-version V] [--force]
                  [--component <dir|tgz|npm-spec>]... [--with-components]
                                   fetch and stage the payloads on the control side only: runtime + app + engine (warm-up before an offline deploy)
                                   with components, also fetches their npm tarballs into the local cache
  ocrc remote bootstrap [<id> | --target user@host[:port]]
                  [--host H --user U] [--port 22] [--name N]
                  [--ssh-auth key|password] [--ssh-password P]
                  [--egress auto|relay|direct] [--provision push|reuse] [--bind loopback|lan]
                  [--instance-port ${DEFAULT_INSTANCE_PORT}] [--local-port ${DEFAULT_LOCAL_PORT}]
                  [--app-version V] [--engine-path P]
                  [--component <dir|tgz|npm-spec>]... [--with-components]
                  [--no-sync-auth] [--no-sync-config] [--no-pairlink] [--no-open-pairlink]
                  [--dry-run] [--yes] [--force] [--open]
                                   one-command takeover: record → plan → apply → sync-config → up → sync-auth → verify-auth → pairlink
                                   only fields given explicitly are overwritten (uiPassword / ports / engine pin / existing password are kept);
                                   warn-level steps (sync-auth/sync-config/pairlink) do not abort; the peer's adopted engine is untouched; sync-auth runs only after the instance is up and bound (no pre-seeded credentials while stopped)
                                   --no-pairlink: skip the pairing-link step entirely; --no-open-pairlink: do not auto-launch the system opener
                                   (the link is handed to the OS deep-link handler as soon as it exists; the OpenChamber desktop app pops its pairing
                                   confirmation page; headless environments turn this off with --no-open-pairlink — a launch failure prints one line and does not abort the takeover)
                                   --dry-run: local registration + checks only, writes nothing on the peer
                                   --yes: non-interactive run (no TTY without --yes refuses to run)
  ocrc remote offline-proof       structural assertion: every remote script is free of egress commands
  ocrc remote trace-check <file>  interpret strace output: did the install really make zero outbound connections
  ocrc remote --help | -h          this text
`

/**
 * The full list of valueless boolean flags — aligned with each subcommand's
 * `flags.has(...)` checks. A hit is always `true` and never consumes the next
 * token as its value: otherwise the instance id in `up --yes <id>` would be
 * eaten as the value of `--yes`, leaving no positional argument and failing
 * with "an instance id or --target user@host[:port] is required" (boolean
 * flags only survived by luck when written after positionals).
 */
const BOOL_FLAGS: ReadonlySet<string> = new Set([
  'help', 'yes', 'dry-run', 'force', 'json', 'open',
  'no-proxy', 'no-provision', 'offline-guard', 'keep-old', 'allow-local',
  'no-sync-auth', 'no-sync-config', 'no-pairlink', 'no-open-pairlink', 'with-components',
  'prefer-commented-target', 'grants',
])

/** Exported for tests only (pure function, no side effects). */
export function parseFlags(args: string[], boolFlags: ReadonlySet<string> = BOOL_FLAGS): { _: string[]; flags: Map<string, string | true> } {
  const flags = new Map<string, string | true>()
  const rest: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a.startsWith('--')) {
      const body = a.slice(2)
      const eq = body.indexOf('=')
      const name = eq === -1 ? body : body.slice(0, eq)
      const inline = eq === -1 ? undefined : body.slice(eq + 1)
      if (boolFlags.has(name)) {
        // Boolean flags are always true: no next-token consumption, no inline
        // value (`--yes=false` still counts as true — these flags have no
        // negated spelling; to negate, omit the flag or use the no-* form).
        flags.set(name, true)
      } else if (inline !== undefined) {
        // Inline spelling for valued flags: `--app-version=2.11.2` equals `--app-version 2.11.2`.
        flags.set(name, inline)
      } else {
        const next = args[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(name, next)
          i += 1
        } else {
          flags.set(name, true)
        }
      }
    } else {
      rest.push(a)
    }
  }
  return { _: rest, flags }
}

function flagNum(flags: Map<string, string | true>, name: string, fallback: number): number {
  const v = flags.get(name)
  if (v === undefined || v === true) return fallback
  const n = Number(v)
  if (!Number.isFinite(n) || n < 1 || n > 65535) throw new Error(`--${name} is not a valid port: ${v}`)
  return n
}

function flagStr(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name)
  return v === undefined || v === true ? undefined : v
}

/** Every value of a repeatable flag — both `--component a --component b` and
 *  `--component=a` spellings, so parseFlags accepting the inline form can't
 *  strand a component between the two scanners. */
export function flagAll(argv: string[], name: string): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === `--${name}` && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) {
      out.push(argv[i + 1]!)
      i += 1
    } else if (a.startsWith(`--${name}=`)) {
      out.push(a.slice(name.length + 3))
    }
  }
  return out
}

/**
 * The peer's SSH password, asked for rather than passed on the command line.
 *
 * `--ssh-password <p>` still works (a scripted run needs it), but the default is
 * to prompt: an argv value lands in the shell history and in every `ps` on the
 * control side, and this is a credential for someone else's machine. With no
 * TTY (a pipe) one line is read from stdin, so `echo "$PW" | ocrc remote add …`
 * never puts the secret in argv either.
 */
async function readSshPassword(flags: Map<string, string | true>): Promise<string> {
  const given = flagStr(flags, 'ssh-password')
  if (given) return given.trim()
  if (!process.stdin.isTTY) {
    const piped = readFileSync(0, 'utf-8').split('\n')[0] ?? ''
    if (!piped.trim()) throw new Error('--ssh-auth password needs a password: pass --ssh-password or pipe one line via stdin')
    return piped.trim()
  }
  const pw = await promptHidden('SSH password')
  if (!pw.trim()) throw new Error('empty password — the password store requires a non-empty password')
  return pw.trim()
}

/** Read one line without echo — used-and-discarded credentials such as a sudo
 *  password share the SSH password's discipline: never in argv (shell history
 *  + `ps` visibility), no echo on a TTY, one line piped otherwise. */
async function promptHidden(label: string): Promise<string> {
  return new Promise<string>((resolve) => {
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    stdin.setRawMode?.(true)
    stdin.resume()
    let buf = ''
    const onData = (chunk: Buffer) => {
      const s = chunk.toString('utf-8')
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode?.(wasRaw ?? false)
          stdin.pause()
          stdin.off('data', onData)
          process.stdout.write('\n')
          resolve(buf)
          return
        }
        if (ch === '\u0003') { // Ctrl-C: raw mode swallows the signal, so honour it here.
          stdin.setRawMode?.(wasRaw ?? false)
          process.stdout.write('\n')
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1)
        else buf += ch
      }
    }
    stdin.on('data', onData)
    process.stdout.write(`${label} (no echo): `)
  })
}

function store() {
  return createRemoteInstancesStore(remoteInstancesPath(ocrcHome()))
}

// Foreground supervision (supervise) must use the supervised manager: detached
// tunnels are not owned by this process and emit no exit events to watch —
// which is the whole reason supervise exists.
function supervisedManager() {
  return createRemoteInstanceManager({ store: store() })
}

function manager() {
  // The CLI's tunnels must outlive the command that created them (`up` then
  // `open` then exit); the panel host instead supervises them in-process.
  return createRemoteInstanceManager({ store: store(), forwards: 'detached' })
}

/** `--target user@host[:port]` → a record shape (ad-hoc, no store write). */
function targetFromFlags(flags: Map<string, string | true>): RemoteInstance | undefined {
  const target = flagStr(flags, 'target')
  if (!target) return undefined
  const [userhost, portPart] = target.split(':')
  const [user, host] = userhost.includes('@') ? userhost.split('@') : [undefined, userhost]
  return {
    id: instanceIdFor({ host, user }),
    host,
    user,
    port: portPart ? Number(portPart) : 22,
    instancePort: flagNum(flags, 'instance-port', DEFAULT_INSTANCE_PORT),
    localPort: flagNum(flags, 'local-port', DEFAULT_LOCAL_PORT),
    appVersion: flagStr(flags, 'app-version') ?? DEFAULT_APP_VERSION,
    enginePath: flagStr(flags, 'engine-path'),
    enabled: true,
  }
}

function printStatus(s: InstanceStatus): void {
  const engine = s.engine ? `${s.engine.path} (${s.engine.version})` : 'unknown'
  console.log(`  ${s.id}`)
  console.log(`    state   ${s.state}${s.detail ? ` — ${s.detail}` : ''}`)
  console.log(`    url     ${s.url}`)
  if (s.forwardPid) console.log(`    tunnel  pid ${s.forwardPid}${s.forwardAttempts ? ` (reconnected ${s.forwardAttempts}x)` : ''}`)
  for (const line of s.holders ?? []) console.log(`    holder  ${line}`)
  if (s.runtime) console.log(`    runtime ${s.runtime}`)
  if (s.app) console.log(`    app     ${s.app}`)
  // Credential drift: only reported once probed (not probed is not bad news);
  // the drift line must name the fix.
  if (s.auth) {
    const at = new Date(s.auth.at).toLocaleString()
    if (s.auth.sync === 'drift') console.log(`    credentials drifted (${s.auth.reason ?? 'engine credentials differ from the control side'}) · last checked ${at} — sync-auth realigns; effective on the running engine immediately`)
    // A matching fingerprint is only reported as "credentials verified"; the
    // provider/default-model definition wording comes from verify-auth's
    // providerState (the cred line below) — no unqualified claim here.
    else if (s.auth.sync === 'match') console.log(`    credentials verified (fingerprints match) · last checked ${at}${s.auth.reason ? ` (${s.auth.reason})` : ''}`)
    else console.log(`    credentials undetermined (${s.auth.reason ?? 'probe failed'}) · last checked ${at}`)
  }
  // Six states of the last credential sync/re-check (in-memory): a minimal
  // status line for staged/partial + providerState wording — same vocabulary
  // as the bootstrap completion line.
  if (s.cred) {
    const at = new Date(s.cred.at).toLocaleString()
    const pState = s.cred.providerState
    const pWord = pState === undefined ? 'unchecked'
      : pState === 'verified' ? 'definitions verified'
        : pState === 'n/a' ? 'not compared — nothing configured on the control side'
          : pState === 'partial' ? 'definitions incomplete — rerun verify-auth'
            : pState === 'refused' ? 'expectation not formalizable — fix the config and rerun'
              : 'evidence unavailable — rerun verify-auth later'
    const stateWord = s.cred.state === 'staged' ? 'staged pending verification — recheck once the instance starts; do not treat as ready'
      : s.cred.state === 'partial' ? 'partially applied — rerun sync-auth to complete'
        : s.cred.state === 'refused' ? 'refused — apply the fix named in the detail, then retry'
          : s.cred.state === 'failed' ? 'failed — handle the cause named in the detail'
            : s.cred.state === 'unknown' ? 'cannot confirm — rerun sync-auth/verify-auth'
              : 'verified'
    console.log(`    cred-sync ${s.cred.state} (${stateWord}) · provider/default-model definitions: ${pWord} · ${at}`)
  }
  console.log(`    engine  ${engine}`)
  if (s.inspected) console.log(`    host    ${s.inspected.uname ?? '?'} glibc ${s.inspected.glibc ?? '?'}`)
  // Egress is the decision, not just the relay config. "direct" for a peer
  // with its own internet is a result, not a missing relay, and the reason
  // says which.
  if (s.state === 'disabled') {
    console.log('    egress  disabled (not probed)')
  } else if (s.egress) {
    console.log(`    egress  ${s.egress.relay ? 'via local forward' : 'direct'} (policy ${s.egress.mode}${s.egress.probe ? `, probe ${s.egress.probe}` : ''}: ${s.egress.reason})`)
  }
  if (s.state !== 'disabled' && s.egress?.cached === false && s.proxy?.enabled) {
    console.log('            (not probed by this process yet; `ocrc remote plan <id>` will find out)')
  }
}

/** The record the command should act on: an id from the store, or `--target`. */
function resolveInstance(args: string[], flags: Map<string, string | true>): RemoteInstance {
  const id = args[0]
  if (id) {
    const found = store().get(id)
    if (!found) throw new Error(`no such instance: ${id} (try ocrc remote list)`)
    return found
  }
  const adhoc = targetFromFlags(flags)
  if (!adhoc) throw new Error('an instance id or --target user@host[:port] is required')
  return adhoc
}

/** A usage mistake (exit 2), as opposed to a step that failed (exit 1). */
class UsageError extends Error {}

function optNum(flags: Map<string, string | true>, name: string): number | undefined {
  if (!flags.has(name)) return undefined
  const v = flags.get(name)
  if (v === undefined || v === true) throw new UsageError(`--${name} requires a number`)
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError(`--${name} is not a valid port: ${v}`)
  return n
}

/** TTY confirmation for a command that writes someone else's machine. */
async function confirmTty(question: string): Promise<boolean> {
  process.stdout.write(`${question} [y/N] `)
  const answer = await new Promise<string>((resolve) => {
    process.stdin.resume()
    process.stdin.once('data', (chunk) => {
      process.stdin.pause()
      resolve(chunk.toString('utf-8').split('\n')[0] ?? '')
    })
  })
  return /^y(es)?$/i.test(answer.trim())
}

function stepMark(step: BootstrapStep): string {
  return step.status === 'ok' ? 'OK  '
    : step.status === 'warn' ? 'WARN'
      : step.status === 'failed' ? 'FAIL'
        : '--  '
}

/**
 * `ocrc remote bootstrap` — the seven steps a takeover actually needs, in order.
 *
 * The core sequence lives in `remote-instance-bootstrap.ts`; this function owns
 * argument interpretation, the one confirmation, and the terminal summary. The
 * exit code follows the same split the sequence does: a fatal step = 1, warnings
 * only = 0, a usage mistake = 2.
 */
async function runBootstrap(args: string[], flags: Map<string, string | true>, argv: string[]): Promise<void> {
  const id = args[0]
  const input: BootstrapRecordInput = {}
  if (id) input.id = id

  const target = flagStr(flags, 'target')
  if (target) {
    const m = /^(?:([^@]+)@)?([^:]+)(?::(\d+))?$/.exec(target.trim())
    if (!m) throw new UsageError(`--target must be user@host[:port] (got ${target})`)
    input.user = m[1]
    input.host = m[2]
    if (m[3]) input.port = Number(m[3])
  }
  const host = flagStr(flags, 'host')
  const user = flagStr(flags, 'user')
  if (host) input.host = host
  if (user) input.user = user
  const port = optNum(flags, 'port')
  if (port !== undefined) input.port = port
  const instancePort = optNum(flags, 'instance-port')
  if (instancePort !== undefined) input.instancePort = instancePort
  const localPort = optNum(flags, 'local-port')
  if (localPort !== undefined) input.localPort = localPort
  const name = flagStr(flags, 'name')
  if (name) input.name = name
  const appVersion = flagStr(flags, 'app-version')
  if (appVersion) input.appVersion = appVersion
  const enginePath = flagStr(flags, 'engine-path')
  if (enginePath) input.enginePath = enginePath
  const egress = flagStr(flags, 'egress')
  if (egress && !['auto', 'relay', 'direct'].includes(egress)) throw new UsageError('--egress only accepts auto / relay / direct')
  if (egress) input.egress = egress as 'auto' | 'relay' | 'direct'
  const provision = flagStr(flags, 'provision')
  if (provision && !['push', 'reuse'].includes(provision)) throw new UsageError('--provision only accepts push / reuse')
  if (provision) input.provision = provision as 'push' | 'reuse'
  const bind = flagStr(flags, 'bind')
  if (bind && !['loopback', 'lan'].includes(bind)) throw new UsageError('--bind only accepts loopback / lan')
  if (bind) input.bind = bind as 'loopback' | 'lan'
  const sshAuth = flagStr(flags, 'ssh-auth')
  if (sshAuth && sshAuth !== 'key' && sshAuth !== 'password') throw new UsageError('--ssh-auth only accepts key / password')
  if (sshAuth === 'password') {
    input.sshAuth = 'password'
    input.sshPassword = await readSshPassword(flags)
  } else if (sshAuth === 'key') {
    input.sshAuth = 'key'
  }

  if (!id && !input.host) throw new UsageError('an instance id, or --target user@host[:port] / --host H, is required')
  // The interactive gate is a usage question, answered before anything runs: a
  // non-TTY run without --yes is a caller mistake (exit 2), not a step that
  // failed part-way through.
  if (!flags.has('dry-run') && !flags.has('yes') && !process.stdin.isTTY) {
    throw new UsageError('non-interactive environment: pass --yes to write to the peer (or run --dry-run first for a read-only check)')
  }

  const dryRun = flags.has('dry-run')
  const s = store()
  // Same store object, not a second load: `apply/up` resolve the record through
  // the manager's store, and a fresh instance would not see the merge this run
  // just wrote (the write itself is debounced by 100 ms).
  const m = createRemoteInstanceManager({ store: s, forwards: 'detached' })
  let planShown = false
  const showPlan = (plan: NonNullable<Awaited<ReturnType<typeof m.plan>>>): void => {
    if (planShown) return
    planShown = true
    console.log(`will run on ${plan.target}:`)
    for (const action of plan.actions) console.log(`  · ${action}`)
  }

  try {
    const result = await bootstrapRemoteInstance({
      store: s,
      manager: m,
      input,
      opts: {
        components: flagAll(argv, 'component'),
        componentsFromConfig: flags.has('with-components'),
        syncAuth: !flags.has('no-sync-auth'),
        syncConfig: !flags.has('no-sync-config'),
        pairlink: !flags.has('no-pairlink'),
        force: flags.has('force'),
        engineVersion: flagStr(flags, 'engine-version'),
        dryRun,
        onLog: (line) => console.log(`  · ${line}`),
        onStep: (step) => console.log(`  ${stepMark(step)} ${step.name}${step.detail ? ` — ${step.detail}` : ''}`),
        confirm: async (plan) => {
          showPlan(plan)
          if (flags.has('yes')) return true
          if (!process.stdin.isTTY) {
            throw new UsageError('non-interactive environment: pass --yes to write to the peer (or run --dry-run first for a read-only check)')
          }
          return confirmTty('Proceed?')
        },
        // Belt and suspenders: the UsageError above is already rejected at arg
        // parsing; this copy catches a TTY that vanished between parse and here.
      },
    })
    if (result.plan && (result.dryRun || result.cancelled)) showPlan(result.plan)

    if (result.dryRun) {
      console.log(result.ok
        ? `dry run passed: ${result.id} (read-only; pass --yes to actually run)`
        : `dry run failed: ${result.id} — resolve the FAIL step above first`)
      if (!result.ok) process.exit(1)
      return
    }
    if (result.cancelled) {
      console.log('cancelled (the peer was not modified).')
      process.exit(1)
    }
    if (!result.ok) {
      const failed = result.steps.filter((step) => step.status === 'failed').map((step) => step.name)
      console.error(`FAIL takeover failed: ${result.id}${failed.length ? ` (${failed.join(', ')})` : ''}`)
      process.exit(1)
    }

    const warnings = result.steps.filter((step) => step.status === 'warn')
    console.log('')
    // Two completion-line shapes: ready is the four-value enum produced solely
    // by verify-auth. A verified credentialNote already carries its own
    // "credentials verified…" prefix (provider/default-model wording follows
    // the definition-face state; there is no fixed "unverified" copy).
    const credClause = result.ready === 'verified'
      ? result.credentialNote
      : `credentials unverified — do not treat as ready: ${result.credentialNote}`
    console.log(`done: ${result.id} (${credClause}${warnings.length ? `; ${warnings.length} warning(s) — see WARN above` : ''})`)
    if (result.link) {
      console.log('pairing link (one-time):')
      console.log(result.link)
      if (result.expiresAt) console.log(`valid until ${result.expiresAt}`)
      console.log('(open it in the OpenChamber desktop app; the machine will appear under "Other OpenChamber servers")')
      if (flags.has('no-open-pairlink')) {
        console.log('(auto-open skipped per --no-open-pairlink — in a headless environment, open the link manually)')
      } else {
        // Default auto-open: the link is handed to the OS protocol handler as
        // soon as it exists; the OpenChamber desktop app should pop its pairing
        // confirmation page (win32 = rundll32 FileProtocolHandler via the
        // openchamber:// registry handler, macOS = open, others = xdg-open).
        // A launch failure prints one line — the link is already printed above,
        // the manual path still works, and the takeover is not interrupted.
        openUrlExternally(result.link)
      }
    }
    const localUrl = result.record ? `http://127.0.0.1:${result.record.localPort}` : result.url
    if (localUrl) console.log(`open: ${localUrl}`)
    if (flags.has('open')) {
      // Explicit --open and the default auto-open are mutually exclusive — the
      // one-time link is not launched twice.
      const autoOpened = result.link !== undefined && !flags.has('no-open-pairlink')
      const toOpen = autoOpened ? localUrl : (result.link ?? localUrl)
      if (toOpen) await openUrl(toOpen)
    }
  } finally {
    m.dispose()
  }
}

export async function main(argv: string[]): Promise<void> {
  const { _: args, flags } = parseFlags(argv)
  const cmd = args[0] ?? 'help'
  // `-h` does not go through the `--`-prefixed flag parse (it lands in the
  // positionals), so it is merged into help separately — otherwise
  // `ocrc remote -h` would fall into the "unknown subcommand" exit 2,
  // clashing with top-level `ocrc -h`.
  const sub = cmd === 'help' || flags.has('help') || cmd === '--help' || cmd === '-h' ? 'help' : cmd

  if (sub === 'help') {
    console.log(HELP)
    return
  }

  if (sub === 'offline-proof') {
    // Structural half of the offline guarantee: every script that would run on
    // the controlled host, asserted free of egress commands. The live half is
    // the acceptance script's poisoned-proxy run.
    const { offlineScriptInventory, findEgressCommands } = await import('../core/remote-instance-push.js')
    const appVersion = flagStr(flags, 'app-version') ?? DEFAULT_APP_VERSION
    let bad = 0
    for (const { what, script } of offlineScriptInventory(appVersion)) {
      const hits = findEgressCommands(script)
      console.log(`  ${hits.length === 0 ? 'OK  ' : 'FAIL'} ${what}${hits.length ? ` — egress commands: ${hits.join(', ')}` : ''}`)
      if (hits.length) bad += 1
    }
    if (bad > 0) {
      console.error(`FAIL: ${bad} remote script(s) contain egress commands (the peer must stay offline)`)
      process.exit(1)
    }
    console.log('OK: every remote script is free of egress commands (the remote machine can be installed fully offline)')
    return
  }

  if (sub === 'prepare') {
    const appVersion = flagStr(flags, 'app-version') ?? DEFAULT_APP_VERSION
    const force = flags.has('force')
    const say = (l: string) => console.log(`  ${l}`)
    const rt = await ensureRuntimePayload({ force, onLog: say })
    console.log(`  runtime: ${runtimePayloadPath()} ${(rt.bytes / 1e6).toFixed(1)}MB sha256 ${rt.sha.slice(0, 16)}…${rt.prepared ? ' (fetched)' : ' (cache hit)'}`)
    const app = await ensureAppPayload(appVersion, { force, onLog: say })
    console.log(`  app:     ${appPayloadPath(appVersion)} ${(app.bytes / 1e6).toFixed(1)}MB sha512 ${app.sha.slice(0, 16)}…${app.prepared ? ' (newly packed)' : ' (cache hit)'}`)
    console.log(`  tree:    ${appTreeDir(appVersion)}`)
    // The engine is the third payload and the one that used to be missing
    // here — a warmed cache without it still stops halfway through an offline
    // `apply`, because the peer cannot fetch it (that is the whole point).
    const engine = await ensureEngineBinary({ version: flagStr(flags, 'engine-version'), force, onLog: say })
    console.log(`  engine:  ${engine.file} OpenCode v${engine.version} ${(engine.bytes / 1e6).toFixed(1)}MB sha256 ${engine.sha.slice(0, 16)}…${engine.prepared ? ' (fetched)' : ' (cache hit)'} → ${engine.target}`)
    // Component sources: explicit --component plus the plugins array of the
    // control-side opencode.json(c) (--with-components). Strict resolution:
    // an unreadable config or failed fetch → throw (fatal for
    // prepare --with-components).
    const resolution = await resolveComponentSources({
      components: flagAll(argv, 'component'),
      componentsFromConfig: flags.has('with-components'),
    })
    for (const c of resolution.components) {
      const size = statSync(c.prepared.tarball).size / 1e6
      console.log(`  component: ${c.prepared.manifest.name} ${c.prepared.manifest.version} ${size.toFixed(1)}MB sha256 ${c.prepared.sha256.slice(0, 16)}… → ${c.prepared.tarball}`)
    }
    for (const n of resolution.notes) console.log(`  · ${n}`)
    console.log('  all payloads staged: an offline apply will not run out midway (the peer stays fully offline).')
    return
  }

  if (sub === 'bootstrap') {
    try {
      await runBootstrap(args.slice(1), flags, argv)
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`usage error: ${err.message}`)
        process.exit(2)
      }
      throw err
    }
    return
  }

  if (sub === 'add') {
    const host = flagStr(flags, 'host')
    if (!host) throw new Error('--host is required')
    const authFlag = flagStr(flags, 'ssh-auth')
    if (authFlag && authFlag !== 'key' && authFlag !== 'password') {
      throw new Error('--ssh-auth only accepts key / password')
    }
    const sshPassword = authFlag === 'password' ? await readSshPassword(flags) : undefined
    const egressFlag = flagStr(flags, 'egress')
    if (egressFlag && !['auto', 'relay', 'direct'].includes(egressFlag)) throw new Error('--egress only accepts auto / relay / direct')
    const provisionFlag = flagStr(flags, 'provision')
    if (provisionFlag && !['push', 'reuse'].includes(provisionFlag)) throw new Error('--provision only accepts push / reuse')
    const bindFlag = flagStr(flags, 'bind')
    if (bindFlag && !['loopback', 'lan'].includes(bindFlag)) throw new Error('--bind accepts only loopback / lan')
    // Per-peer provider URL rewrites, `id=url,id=url`. A peer without its
    // own egress may only reach a provider through our relay or an internal
    // gateway, so the URL the control side uses is not always the peer's.
    const baseUrlFlag = flagStr(flags, 'provider-baseurl')
    const providerBaseUrl = baseUrlFlag
      ? Object.fromEntries(baseUrlFlag.split(',').map((pair) => {
        const i = pair.indexOf('=')
        if (i <= 0) throw new Error(`--provider-baseurl must be id=url (got ${pair})`)
        return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()]
      }))
      : undefined
    const s = store()
    const saved = s.upsert({
      host,
      user: flagStr(flags, 'user'),
      port: flagNum(flags, 'port', 22),
      name: flagStr(flags, 'name'),
      sshAuth: authFlag === 'password' ? 'password' : undefined,
      sshPassword,
      egress: egressFlag as 'auto' | 'relay' | 'direct' | undefined,
      provision: provisionFlag as 'push' | 'reuse' | undefined,
      bind: bindFlag as 'loopback' | 'lan' | undefined,
      providerBaseUrl,
      instancePort: flagNum(flags, 'instance-port', DEFAULT_INSTANCE_PORT),
      localPort: flagNum(flags, 'local-port', DEFAULT_LOCAL_PORT),
      appVersion: flagStr(flags, 'app-version') ?? DEFAULT_APP_VERSION,
      enginePath: flagStr(flags, 'engine-path'),
      // Do not hard-write enabled:true here: the store defaults new records to
      // true, and re-running add on an existing record must preserve a
      // `set --enabled false` disable.
    })
    console.log(`registered: ${saved.id} → ${saved.user ? `${saved.user}@` : ''}${saved.host}:${saved.port} (instance port ${saved.instancePort}, local port ${saved.localPort})`)
    console.log(`login: ${saved.sshAuth === 'password' ? 'password (filled into the login flow by the control side; stored only in a 0600 file, never echoed by the API)' : 'key (no password prompt; uses the local ~/.ssh and agent)'}`)
    console.log(`egress: ${saved.egress ?? 'auto (probe: direct when possible, via the local forward only as a fallback)'}`)
    console.log(`install: ${saved.provision === 'reuse' ? 'reuse what is installed (pushes no bytes; check + pin the OpenCode version)' : 'push-install (control-side payloads pushed over; the peer needs no internet)'}`)
    console.log(`access scope: ${saved.bind === 'lan' ? 'LAN direct (binds 0.0.0.0; the UI password is the only gate — use only on a trusted intranet; takes effect on the next up)' : 'local forwards only (default; the local port forwards and the official relay reach it)'}`)
    console.log(`UI password: ${saved.uiPassword} (stored only in ~/.ocrc/remote-instances.json, 0600; never echoed by the API)`)
    console.log(`next step: ocrc remote plan ${saved.id}`)
    return
  }

  if (sub === 'list') {
    const list = store().list()
    if (flags.has('json')) {
      console.log(JSON.stringify({ instances: list.map(redactInstance) }, null, 2))
      return
    }
    if (list.length === 0) {
      console.log('(empty) run `ocrc remote add --host <host> --user <user>` to add one first')
      return
    }
    const m = manager()
    for (const i of list) {
      const st = m.status(i.id)
      console.log(`  ${i.id}  ${st?.state ?? 'unknown'}  ${st?.url ?? ''}`)
    }
    m.dispose()
    return
  }

  if (sub === 'plan') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const p = await m.plan(instance.id)
    console.log(`checking ${p.id} (${p.target})`)
    if (!p.reachable) {
      console.error(`  FAIL ${p.sshError}`)
      process.exit(1)
    }
    console.log(`  host     ${p.inspected?.uname ?? '?'} glibc ${p.inspected?.glibc ?? '?'} HOME=${p.inspected?.home ?? '?'}`)
    console.log(`  runtime  ${p.runtime ?? 'missing (will push)'}`)
    console.log(`  app      ${p.app ?? 'missing (will push)'} (target ${instance.appVersion})`)
    console.log(`  OpenCode ${p.engine ? `${p.engine.path} → ${p.engine.version}` : 'version does not qualify (v2 required)'}`)
    for (const c of p.engineCandidates) console.log(`           · ${c.path} → ${c.raw || ' (version unknown)'}`)
    if (p.engineError) console.error(`  FAIL ${p.engineError}`)
    console.log('  planned actions:')
    for (const a of p.actions) console.log(`    - ${a}`)
    console.log(`  open URL ${p.url}`)
    m.dispose()
    if (p.engineError) process.exit(1)
    return
  }

  if (sub === 'apply') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const r = await m.apply(instance.id, {
      force: flags.has('force'),
      engineVersion: flagStr(flags, 'engine-version'),
      guard: flags.has('offline-guard'),
      trace: flagStr(flags, 'trace'),
      components: flagAll(argv, 'component'),
      componentsFromConfig: flags.has('with-components'),
      onLog: (line) => console.log(`  ${line}`),
    })
    console.log(`${r.ok ? 'OK' : 'FAIL'}: ${r.detail}`)
    m.dispose()
    if (!r.ok) process.exit(1)
    console.log(`next step: ocrc remote up ${instance.id}`)
    return
  }

  if (sub === 'trace-check') {
    // The interpretation end of strace evidence: the install's "zero outbound"
    // is proven by connect() facts, not by proxy semantics.
    const file = args[1]
    if (!file || !existsSync(file)) throw new Error('a strace output file path is required')
    const { findOutboundConnects } = await import('../core/remote-instance-push.js')
    const offenders = findOutboundConnects(readFileSync(file, 'utf-8'))
    for (const line of offenders.slice(0, 10)) console.log(`  ${line}`)
    if (offenders.length > 0) {
      console.error(`FAIL: ${offenders.length} non-loopback connect() call(s) during install (the peer should make zero outbound connections)`)
      process.exit(1)
    }
    console.log(`OK: no non-loopback connect() in ${file} (the install made zero outbound connections)`)
    return
  }

  if (sub === 'up') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    // A disabled instance is stopped before any side effect (starting the
    // relay, opening forwards): the --target synthetic object always has
    // enabled=true, so the store record for the same id must be re-checked.
    const gate = store().get(instance.id) ?? instance
    if (gate.enabled === false) {
      m.dispose()
      console.log(`FAIL: instance is disabled — run ocrc remote set ${instance.id} --enabled true first, then start it again`)
      process.exit(1)
      return
    }
    // CLI lifetime ≠ instance lifetime: the relay must outlive this process, so
    // it runs as a detached `proxy-serve` (the panel host keeps it in-process).
    // Started before `up`, so the serve line's proxy URL is already live.
    if (flags.has('no-proxy')) {
      store().update(instance.id, { proxy: { ...(instance.proxy ?? PROXY_DEFAULTS), enabled: false } })
      console.log('(with --no-proxy) no egress proxy injected this time; an already-running remote instance must be restarted to drop the old env')
    } else {
      const relay = await ensureRelay(instance)
      if (relay === 'off') console.log('(proxy is off: `ocrc remote proxy <id> on` turns it on)')
    }
    const yes = flags.has('yes')
    const r = await m.up(instance.id, {
      guard: flags.has('offline-guard'),
      noProvision: flags.has('no-provision'),
      yes,
      // Interactive terminals reuse the bootstrap confirmation gate: list the
      // actions first, then ask. A non-interactive run without --yes passes no
      // confirm — the manager returns needsConsent and we exit 2 (usage tier).
      confirm: yes || !process.stdin.isTTY ? undefined : async (actions) => {
        console.log(`will stock payloads then start on ${instance.id}:`)
        for (const a of actions) console.log(`  · ${a}`)
        return confirmTty('Proceed?')
      },
    })
    console.log(`${r.ok ? 'OK' : 'FAIL'}: ${r.detail}`)
    if (r.needsConsent) {
      // Exit 2 = usage tier (same as bootstrap non-interactive without --yes):
      // exit without consent to write the peer, not one byte written; the
      // action list is printed so "what would be pushed" is visible.
      for (const a of r.actions ?? []) console.log(`  · ${a}`)
      m.dispose()
      process.exit(2)
      return
    }
    if (!r.ok) {
      for (const l of m.logs(instance.id).slice(-8)) console.log(`  · ${l}`)
      m.dispose()
      process.exit(1)
    }
    console.log(`open: ${`http://127.0.0.1:${instance.localPort}`}`)
    if (flags.has('open')) await openUrl(`http://127.0.0.1:${instance.localPort}`)
    m.dispose()
    return
  }

  if (sub === 'relay-status') {
    const instance = resolveInstance(args.slice(1), flags)
    const cfg = proxyConfig(instance)
    const alive = await portAccepts(cfg.localPort)
    console.log(`egress relay: ${cfg.enabled ? 'on' : 'off'} localPort=${cfg.localPort} remotePort=${cfg.remotePort} ${alive ? 'listening' : 'NOT listening'}`)
    const logFile = relayLogPath()
    if (existsSync(logFile)) {
      for (const l of readFileSync(logFile, 'utf-8').split('\n').filter(Boolean).slice(-5)) console.log(`  ${l}`)
    }
    if (!alive && cfg.enabled) process.exit(1)
    return
  }

  if (sub === 'down') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const r = await m.down(instance.id)
    console.log(`${r.ok ? 'OK' : 'FAIL'}: ${r.detail}`)
    m.dispose()
    if (!r.ok) process.exit(1)
    return
  }

  if (sub === 'status') {
    const id = args[1]
    const m = manager()
    // In-memory state lives only in the process that owns the tunnels; when
    // status runs in another process, one live probe makes it accurate.
    if (id) {
      // A disabled instance (enabled=false) short-circuits all probing — no
      // ssh, no relay — and status reports "disabled"; otherwise the
      // egress/auth probes below would still reach the peer.
      const pre = m.status(id)
      if (!pre) throw new Error(`no such instance: ${id}`)
      if (pre.state === 'disabled') {
        printStatus(pre)
        m.dispose()
        return
      }
      // Egress is a "decision", not an in-memory switch: probe it in a cold
      // process, otherwise the status page would forever say "not probed" and
      // never show the direct/via-control-side answer.
      await m.egress(id).catch(() => { /* a failed probe does not change the verdict; status still reports it */ })
      // Credential drift, same idea: a one-shot CLI process cache is always
      // empty, so probe here (one ssh fingerprint).
      await m.authSyncState(id).catch(() => { /* failure = unknown; printStatus reports it honestly */ })
      const live = await m.probe(id)
      const st = m.status(id)
      if (!st) throw new Error(`no such instance: ${id}`)
      if (live.online) printStatus({ ...st, state: 'online', detail: live.version ? `OpenChamber ${live.version} (live probe)` : live.detail ?? st.detail })
      else if (live.remote) printStatus({ ...st, state: 'unknown', detail: live.detail })
      else printStatus({ ...st, state: st.state === 'online' ? 'offline' : st.state, detail: live.detail ?? st.detail })
    } else {
      const all = m.statusAll()
      if (all.length === 0) console.log('(no registered instances)')
      for (const st of all) printStatus(st)
    }
    m.dispose()
    return
  }

  if (sub === 'logs') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    for (const l of m.logs(instance.id)) console.log(`  ${l}`)
    m.dispose()
    return
  }

  if (sub === 'config-diff') {
    // The terminal form of the config diff: show the differences (both
    // directions) first, then decide whether to push.
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    // Component sources are resolved once here (sync-only path — a derivation
    // failure must not sink the diff) and fed to the bridge together with any
    // explicit --component; notes are printed via plan.notes.
    const resolution = await resolveComponentSources({
      components: flagAll(argv, 'component'),
      componentsFromConfig: flags.has('with-components'),
      syncOnly: true,
    })
    const d = await m.configDiff(instance.id, { componentResolution: resolution })
    m.dispose()
    console.log(`local config ${d.localDir}`)
    if (d.peerError) console.error(`  FAIL failed to read the peer: ${d.peerError}`)
    const show = (label: string, list: string[]) => console.log(`  ${label} ${list.length}${list.length ? `: ${list.slice(0, 8).join(', ')}${list.length > 8 ? ' …' : ''}` : ''}`)
    show('local only (will be pushed)', d.add)
    show('differs on both sides (will overwrite; old file backed up first)', d.change)
    show('identical on both sides (untouched)', d.same)
    show('peer only (untouched; pull with config-pull, deleting requires explicit --delete)', d.peerOnly)
    show('peer fingerprint unknown (not treated as identical)', d.unknown)
    if (d.ignore.patterns.length > 0) console.log(`  ignore list (${d.ignore.filtered} file(s) filtered this run): ${d.ignore.patterns.join(', ')}`)
    console.log(`  credentials auth.json: control side ${d.auth.local ? 'yes' : 'no'}, peer ${d.auth.peer ? 'yes' : 'no'}`)
    // The standing default must be visible where a sync is planned: the scope
    // card's state is what `sync-config` without --only follows.
    console.log(`  sync scope: ${formatSyncScope(d.syncScope)}`)
    console.log(`  one sync would: write ${d.plan.files.length} file(s)${d.plan.deletes.length ? `, delete ${d.plan.deletes.length}` : ''}; config ${d.plan.configChanged ? `would change (write ${d.plan.basename})` : 'unchanged'}`)
    if (d.plan.keyDeleteCandidates.length > 0) {
      console.log(`  peer-only config keys (delete with --delete-key): ${d.plan.keyDeleteCandidates.map((c) => (c.collection ? `${c.collection}:${c.key}` : c.key)).join(', ')}`)
    }
    if (d.plan.shadowed.length > 0) console.log(`  keys shadowed by the peer overlay: ${d.plan.shadowed.join(', ')}`)
    if (d.plan.managedPlugins.length > 0) console.log(`  component plugin entries: ${d.plan.managedPlugins.map((e) => (typeof e === 'string' ? e : `${e.package} (with options)`)).join(', ')}`)
    for (const n of d.plan.notes) console.log(`  · ${n}`)
    return
  }

  if (sub === 'sync-config') {
    const instance = resolveInstance(args.slice(1), flags)
    const deletes = (flagStr(flags, 'delete') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const keyDeletes = (flagStr(flags, 'delete-key') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const only = flagAll(argv, 'only').map((s) => s.trim()).filter(Boolean)
    const m = manager()
    // Component sources are resolved once here (sync-only path) and fed to
    // the bridge together with any explicit --component; notes land in the
    // bridge's detail and pushLog.
    const resolution = await resolveComponentSources({
      components: flagAll(argv, 'component'),
      componentsFromConfig: flags.has('with-components'),
      syncOnly: true,
    })
    const r = await m.syncConfig(instance.id, {
      deletes,
      keyDeletes,
      only: only.length > 0 ? only : undefined,
      dryRun: flags.has('dry-run'),
      // Explicitly allow rewriting a commented peer config (comments are
      // lost) — the user's doc is untouched by default.
      preferCommentedTarget: flags.has('prefer-commented-target'),
      componentResolution: resolution,
    })
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (!r.ok) process.exit(1)
    return
  }

  if (sub === 'config-pull') {
    // Pull peer-only (or both-sides-differing) paths back to the control side.
    // peerOnly is conflict-free; a "differs on both sides" pull snapshots the
    // local old file first (~/.ocrc/pull-backup-<timestamp>/).
    const rest = args.slice(1)
    const positional = rest.filter((a) => !a.startsWith('-'))
    // `<id> <path...>` or `--target user@host <path...>`: if the first
    // positional is a registered id it is consumed as such; otherwise every
    // positional is a path (the ad-hoc form).
    const firstIsId = positional.length > 0 && !!store().get(positional[0])
    const instance = resolveInstance(firstIsId ? [positional[0]] : [], flags)
    const paths = (firstIsId ? positional.slice(1) : positional).map((s) => s.trim()).filter(Boolean)
    if (paths.length === 0) {
      console.error('FAIL config-pull needs at least one path (relative to ~/.config/opencode, directories allowed)')
      process.exit(2)
    }
    const m = manager()
    const r = await m.pullFiles(instance.id, { paths, dryRun: flags.has('dry-run') })
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (r.pulled?.length) console.log(`  pulled: ${r.pulled.join(', ')}`)
    if (r.backedUp?.length) console.log(`  snapshotted (copy back anytime): ${r.backupRoot}`)
    if (!r.ok) process.exit(1)
    return
  }

  if (sub === 'extensions') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const out = await m.extensionsList(instance.id)
    m.dispose()
    if (flags.has('json')) {
      console.log(JSON.stringify(out))
      if (!out.ok) process.exit(1)
      return
    }
    for (const entry of out.entries) {
      const stateWord = entry.state === 'absent' ? 'not installed'
        : entry.state === 'installed' ? `installed v${entry.remote?.version ?? entry.version}`
          : entry.state === 'differs' ? `differs (remote v${entry.remote?.version ?? '?'}, local v${entry.version})`
            : 'unknown'
      const grantsWord = entry.grants.length > 0 ? ` grants: ${entry.grants.join(', ')}` : ''
      const disabledWord = entry.disabled ? ' (disabled on the remote)' : ''
      const ocrcWord = entry.id === 'ocrc' ? ' (control-side panel extension)' : ''
      console.log(`  ${entry.id} v${entry.version} ${stateWord}${disabledWord}${grantsWord}${ocrcWord}`)
    }
    for (const note of out.notes) console.log(`  · ${note}`)
    console.log(`${out.ok ? 'OK  ' : 'FAIL'} ${out.detail ?? ''}`)
    if (!out.ok) process.exit(1)
    return
  }

  if (sub === 'sync-extensions') {
    const instance = resolveInstance(args.slice(1), flags)
    const only = flagAll(argv, 'only').map((value) => value.trim()).filter(Boolean)
    const m = manager()
    const r = await m.syncExtensions(instance.id, {
      ids: only.length > 0 ? only : undefined,
      carryGrants: flags.has('grants'),
      dryRun: flags.has('dry-run'),
    })
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    for (const result of r.results) {
      if (result.action === 'unchanged' || result.action === 'dry-run') continue
      console.log(`  ${result.id} v${result.version} ${result.action}${result.detail ? `: ${result.detail}` : ''}`)
    }
    for (const note of r.notes) console.log(`  · ${note}`)
    if (!r.ok) process.exit(1)
    return
  }

  if (sub === 'prefs') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const out = await m.prefsInfo(instance.id)
    m.dispose()
    if (flags.has('json')) {
      console.log(JSON.stringify(out))
      if (!out.ok) process.exit(1)
      return
    }
    for (const plan of out.files) {
      const stateWord = plan.state === 'merged' && plan.settings
        ? `merged (changed ${plan.settings.changed}, added ${plan.settings.added}, keptRemote ${plan.settings.keptRemote})`
        : plan.state
      const detail = plan.detail && plan.state !== 'merged' ? ` — ${plan.detail}` : ''
      console.log(`  ${plan.file} ${stateWord}${detail}`)
    }
    for (const note of out.notes) console.log(`  · ${note}`)
    console.log(`${out.ok ? 'OK  ' : 'FAIL'} ${out.detail ?? `${out.files.length} preference file(s)`}`)
    if (!out.ok) process.exit(1)
    return
  }

  if (sub === 'sync-prefs') {
    const instance = resolveInstance(args.slice(1), flags)
    const only = flagAll(argv, 'only').map((value) => value.trim()).filter(Boolean)
    const bad = only.filter((file) => !(PREFS_CARRY_FILES as readonly string[]).includes(file))
    if (bad.length > 0) {
      console.log(`FAIL unknown preference files: ${bad.join(', ')} (accepted: ${PREFS_CARRY_FILES.join(', ')})`)
      process.exit(1)
    }
    const m = manager()
    const r = await m.syncPrefs(instance.id, {
      files: only.length > 0 ? only as PrefsCarryFile[] : undefined,
      dryRun: flags.has('dry-run'),
    })
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    for (const note of r.notes) console.log(`  · ${note}`)
    if (!r.ok) process.exit(1)
    return
  }

  if (sub === 'sync-auth') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const r = await m.syncAuth(instance.id)
    m.dispose()
    // Single readiness exit: the prefix follows credentialState, not ok.
    if (r.credentialState === 'staged') {
      console.log('STAGED provisioned, pending verification — recheck once the instance starts; do not treat as ready')
      console.log(`  ${r.detail}`)
      return
    }
    console.log(`${r.credentialState === 'verified' ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (r.credentialState !== 'verified') process.exit(1)
    return
  }

  if (sub === 'pairlink') {
    // The upstream pairing path: the peer's own CLI issues a one-time link and
    // the desktop app exchanges it for a per-device token (revocable, no
    // expiry) on confirmation — we store no credentials and only guarantee the
    // URL in the link is reachable (forward + egress leg + guard), which is
    // exactly what the panel's button invokes.
    // `--lan <address>`: name a LAN direct candidate — the bridge first probes
    // and opens `address:port` (missing sudo returns needsSudo; retry once here
    // with a hidden password prompt; the password is used and discarded).
    const instance = resolveInstance(args.slice(1), flags)
    const lanAddress = flagStr(flags, 'lan')
    const m = manager()
    let r = await m.pairLink(instance.id, lanAddress ? { address: lanAddress } : {})
    if (!r.ok && r.needsSudo) {
      console.error(`sudo required: ${r.detail}`)
      const piped = process.stdin.isTTY ? null : (readFileSync(0, 'utf-8').split('\n')[0] ?? '')
      const pw = piped !== null ? piped.trim() : await promptHidden('peer sudo password')
      if (!pw) {
        console.error('FAIL no sudo password given — port not opened, link not generated')
        m.dispose()
        process.exit(1)
      }
      r = await m.pairLink(instance.id, { address: lanAddress, sudoPassword: pw })
    }
    m.dispose()
    if (!r.ok) {
      console.error(`FAIL ${r.detail}`)
      process.exit(1)
    }
    if (flags.has('json')) {
      console.log(JSON.stringify(r, null, 2))
      return
    }
    console.log(r.detail)
    if (r.link) console.log(r.link)
    if (r.expiresAt) console.log(`valid until ${r.expiresAt}`)
    console.log('(open this link in the OpenChamber desktop app and confirm; the machine appears under "Other OpenChamber servers", not under "Remote instances")')
    if (flags.has('open') && r.link) {
      // On Windows rundll32 FileProtocolHandler dispatches through the
      // openchamber:// registry handler; Linux/macOS use xdg-open/open.
      // Shares the same opener as bootstrap's default auto-open
      // (utils/open-url.ts); a failure prints one line.
      openUrlExternally(r.link)
    }
    return
  }

  if (sub === 'lan-close') {
    // The follow-up to switching bind back to loopback: retract the firewall
    // rule previously opened for the instance port. Only our instance port is
    // closed; the verdict comes from re-testing on the firewall side, not from
    // whether the control side can connect.
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    let r = await m.closeLanPort(instance.id)
    if (!r.ok && r.needsSudo) {
      console.error(`sudo required: ${r.detail}`)
      const piped = process.stdin.isTTY ? null : (readFileSync(0, 'utf-8').split('\n')[0] ?? '')
      const pw = piped !== null ? piped.trim() : await promptHidden('peer sudo password')
      if (!pw) {
        console.error('FAIL no sudo password given — rule not retracted')
        m.dispose()
        process.exit(1)
      }
      r = await m.closeLanPort(instance.id, { sudoPassword: pw })
    }
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (!r.ok) process.exit(1)
    return
  }

  if (sub === 'laninfo') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const r = await m.lanInfo(instance.id)
    m.dispose()
    if (!r.ok) {
      console.error(`FAIL ${r.detail}`)
      process.exit(1)
    }
    if (flags.has('json')) {
      console.log(JSON.stringify(r, null, 2))
      return
    }
    for (const a of r.addresses ?? []) {
      console.log(`${r.reachable?.[a] === true ? '✓' : '✗'} http://${a}:${r.port}  ${r.reachable?.[a] === true ? 'port reachable' : 'unreachable (pairlink --lan opens the port first)'}`)
    }
    if (r.firewall) console.log(`firewall: ${r.firewall.backend}  ·  port ${r.port} ${r.firewall.portOpen}  ·  sudo ${r.firewall.sudo}`)
    console.log('(which address to use for the link: ocrc remote pairlink <id> --lan <address>; the panel has per-address buttons)')
    return
  }

  if (sub === 'upgrade') {
    // Target = the newest pack published on the channel; --to pins an exact
    // version. An explicit command is its own confirmation (only the panel
    // path double-confirms). Failure uses exitCode so the process exits
    // naturally — with undici keep-alive sockets still open, process.exit can
    // trip a libuv assertion on Node 24/Windows (UV_HANDLE_CLOSING) and
    // observably exits 127.
    const instance = resolveInstance(args.slice(1), flags)
    const to = flagStr(flags, 'to')
    const keepOld = flags.has('keep-old')
    const m = manager()
    console.log(`upgrading ${instance.id}: ${instance.appVersion} → ${to || 'latest on the channel'}${keepOld ? ' (--keep-old: old version slots are kept)' : ' (old version slots are cleaned up automatically on success)'}`)
    const r = await m.upgrade(instance.id, { ...(to ? { to } : {}), ...(keepOld ? { keepOld: true } : {}) })
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (!r.ok) process.exitCode = 1
    return
  }

  if (sub === 'rollback') {
    // The fallback when an upgrade fails its health check: flip the pin back
    // to the retained slot and restart into it. Same exit discipline as
    // upgrade (exitCode, not process.exit).
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    console.log(`rolling back ${instance.id}: ${instance.appVersion} → retained old version directory`)
    const r = await m.rollback(instance.id)
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (!r.ok) process.exitCode = 1
    return
  }

  if (sub === 'prune') {
    // The post-upgrade cleanup once the upgrade has been accepted: delete the
    // retained old slots; the running version is untouched. --dry-run lists
    // only (the panel path double-confirms; an explicit CLI command is its own
    // confirmation, same as upgrade).
    const instance = resolveInstance(args.slice(1), flags)
    const dryRun = flags.has('dry-run')
    const m = manager()
    if (dryRun) console.log(`dry run prune ${instance.id} (--dry-run, deletes nothing)`)
    const r = await m.prune(instance.id, dryRun ? { dryRun: true } : {})
    m.dispose()
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}`)
    if (!r.ok) process.exitCode = 1
    return
  }

  if (sub === 'peerlog') {
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const r = await m.peerLogs(instance.id, { lines: flagNum(flags, 'lines', 40) })
    m.dispose()
    if (!r.ok) {
      console.error(`FAIL failed to fetch peer logs: ${r.error ?? 'unknown cause'}`)
      process.exit(1)
    }
    console.log(`remote instance log ${r.paths.instance}`)
    console.log(r.instance.length ? r.instance.join('\n') : '  (empty — the instance may never have started)')
    console.log(`peer OpenChamber log ${r.paths.app}`)
    console.log(r.app.length ? r.app.join('\n') : '  (empty)')
    return
  }

  if (sub === 'connect') {
    // "One-click external": the three items the desktop app's Remote Instances
    // needs, computed in one go; --json for scripts/panel, --open opens the
    // browser/PWA tier (the local UI serves on that URL).
    const instance = resolveInstance(args.slice(1), flags)
    const m = manager()
    const st = m.status(instance.id)
    // Live probe first: in-memory state is unknown in other processes — never
    // report "offline" from it alone.
    const live = await m.probe(instance.id)
    const handoff = buildDesktopHandoff(instance, {
      state: live.online ? 'online' : (st?.state === 'online' ? 'online' : (st?.state ?? 'unknown')),
      engine: st?.engine,
    })
    m.dispose()
    if (flags.has('json')) {
      const { lines: _lines, ...rest } = handoff
      console.log(JSON.stringify(rest, null, 2))
    } else {
      console.log(handoff.lines.join('\n'))
      if (handoff.engine) console.log(`OpenCode : ${handoff.engine.version} @ ${handoff.engine.path}`)
      console.log('(for the browser/manual path: fill in the address and password. To install into the official app use ocrc remote pairlink — identity lives upstream; we never write its settings.json)')
    }
    if (flags.has('open')) {
      if (!handoff.running) console.error(instance.enabled === false ? `note: the instance is disabled, opening will fail — run ocrc remote set ${instance.id} --enabled true first` : 'note: the instance is currently offline, opening will fail — run ocrc remote up first')
      await openUrl(handoff.url)
    }
    return
  }

  if (sub === 'open') {
    const instance = resolveInstance(args.slice(1), flags)
    const url = `http://127.0.0.1:${instance.localPort}`
    console.log(url)
    await openUrl(url)
    return
  }

  if (sub === 'set') {
    // The change channel for closed-set fields: saved immediately; the serve
    // line is re-read on the next up.
    const id = args[1]
    if (!id) throw new Error('usage: ocrc remote set <id> [--bind loopback|lan] [--egress auto|relay|direct] [--enabled true|false]')
    const bindFlag = flagStr(flags, 'bind')
    if (bindFlag && !['loopback', 'lan'].includes(bindFlag)) throw new Error('--bind only accepts loopback / lan')
    const egressFlag = flagStr(flags, 'egress')
    if (egressFlag && !['auto', 'relay', 'direct'].includes(egressFlag)) throw new Error('--egress only accepts auto / relay / direct')
    // enabled previously had no UI/CLI producer → the disabled state expresses
    // unreachability. `set --enabled false` is its producer: the bridge's
    // status checks enabled first (false → disabled), and the service reloads
    // the store on every request (a CLI write is visible to a running service).
    const enabledFlag = flagStr(flags, 'enabled')
    if (enabledFlag && !['true', 'false'].includes(enabledFlag)) throw new Error('--enabled accepts only true / false')
    if (!bindFlag && !egressFlag && !enabledFlag) throw new Error('set needs at least one field: --bind / --egress / --enabled')
    const s = store()
    const before = s.get(id)
    if (!before) throw new Error(`no such instance: ${id}`)
    const updated = s.update(id, {
      ...(bindFlag ? { bind: bindFlag as 'loopback' | 'lan' } : {}),
      ...(egressFlag ? { egress: egressFlag as 'auto' | 'relay' | 'direct' } : {}),
      ...(enabledFlag ? { enabled: enabledFlag === 'true' } : {}),
    })
    console.log(`updated ${id}:`)
    console.log(`  access scope: ${updated?.bind === 'lan' ? 'LAN direct (binds 0.0.0.0; the UI password is the only gate)' : 'local forwards only (default)'}`)
    console.log(`  egress: ${updated?.egress ?? 'auto'}`)
    console.log(`  enabled: ${updated?.enabled === false ? 'disabled (no automatic probing/recovery)' : 'enabled'}`)
    // --bind/--egress take effect when the instance (re)starts and reads its
    // serve line; --enabled applies to the next request (the service reloads
    // the store per request; bridge status/probe check enabled first) — no
    // "needs a restart" claim for enable-toggle-only changes.
    if (bindFlag || egressFlag) {
      console.log('takes effect when the instance (re)starts and reads its serve line — a running instance must be restarted: ocrc remote down <id> && ocrc remote up <id>')
    }
    if (enabledFlag) {
      console.log('takes effect on the next request (no automatic probing/recovery; after re-enabling, the next probe/check reports state)')
    }
    // When lan → loopback, the firewall rule opened earlier for the instance
    // port does not disappear on its own.
    if (before.bind === 'lan' && updated?.bind !== 'lan') {
      console.log(`note: the ${updated?.instancePort ?? 2610}/tcp rule opened for the instance port is still in the remote machine's firewall — retract it: ocrc remote lan-close ${id}`)
    }
    return
  }

  if (sub === 'switches') {
    // Three connection switches (default on/on/off). Persisted; restarts keep
    // following them.
    const id = args[1]
    if (!id) throw new Error('usage: ocrc remote switches <id> [--reconnect on|off] [--restore on|off] [--replay on|off]')
    const s = store()
    const cur = s.get(id)
    if (!cur) throw new Error(`no such instance: ${id}`)
    const tri = (name: string): boolean | undefined => {
      const v = flagStr(flags, name)
      if (v === undefined) return undefined
      if (v !== 'on' && v !== 'off') throw new Error(`--${name} only accepts on|off`)
      return v === 'on'
    }
    const patch = {
      reconnect: tri('reconnect') ?? cur.reconnect ?? RECONNECT_DEFAULTS.reconnect,
      restoreOnStart: tri('restore') ?? cur.restoreOnStart ?? RECONNECT_DEFAULTS.restoreOnStart,
      replayQueued: tri('replay') ?? cur.replayQueued ?? RECONNECT_DEFAULTS.replayQueued,
    }
    const updated = s.update(id, patch)
    console.log(`connection switches (${id}):`)
    console.log(`  1) auto-reconnect + resubscribe on drop: ${patch.reconnect ? 'on' : 'off'}${patch.reconnect ? ' (backoff 2s→60s)' : ' (stays down until you run up)'}`)
    console.log(`  2) self-restore after a control-side restart: ${patch.restoreOnStart ? 'on' : 'off'}${patch.restoreOnStart ? ' (the panel / ocrc remote supervise pulls the tunnels back)' : ' (not restored at startup)'}`)
    console.log(`  3) queue and replay operations made while offline: ${patch.replayQueued ? 'on' : 'off'} (the replay order is the instance queue's own; we only persist this switch)`)
    if (updated?.proxy) console.log(`  egress forward: ${updated.proxy.enabled ? 'on' : 'off'} localPort=${updated.proxy.localPort} remotePort=${updated.proxy.remotePort}`)
    return
  }

  if (sub === 'supervise') {
    // Run tunnel supervision in the foreground. The panel host process runs
    // the same implementation; this subcommand exists for machines without
    // the panel / pure CLI: Ctrl-C exits, and the tunnels are its watch.
    const m = supervisedManager()
    const lastState = new Map<string, string>()
    console.log('supervising forwards (following the recorded switches; Ctrl-C exits)')
    const ids = store().list().map((i) => i.id)
    for (const inst of store().list()) {
      const st = m.status(inst.id)
      console.log(`  ${inst.id}: ${st?.state ?? 'unknown'} reconnect=${inst.reconnect !== false ? 'on' : 'off'} restore=${inst.restoreOnStart !== false ? 'on' : 'off'}`)
    }
    m.ensureAll()
    // The point of supervision is "you can watch what it does": print new log
    // lines and state changes every second. (Manager logs live in memory;
    // without this, reconnects/backoff could only be reconstructed after the
    // fact from files.)
    const seen = new Map<string, number>()
    const ticker = setInterval(() => {
      for (const id of ids) {
        const lines = m.logs(id)
        const from = seen.get(id) ?? 0
        for (const line of lines.slice(from)) console.log(`  [${new Date().toISOString().slice(11, 19)}] ${line}`)
        seen.set(id, lines.length)
        const st = m.status(id)
        if (st && st.state !== lastState.get(id)) {
          lastState.set(id, st.state)
          console.log(`  [${new Date().toISOString().slice(11, 19)}] state=${st.state}${st.detail ? ` — ${st.detail}` : ''}`)
        }
      }
    }, 1_000)
    // Deliberately not unref'd: this ticker is the supervisor's heartbeat.
    // unref'ing it meant that when a tunnel died the event loop went empty and
    // the process exited exactly at the moment it should have reconnected.
    await new Promise<void>((resolve) => {
      const stop = () => {
        clearInterval(ticker)
        m.dispose()
        resolve()
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
    return
  }

  if (sub === 'remove') {
    const id = args[1]
    if (!id) throw new Error('an instance id is required')
    const s = store()
    if (!s.get(id)) throw new Error(`no such instance: ${id}`)
    const m = manager()
    await m.down(id).catch((err: unknown) => console.error(`error while stopping (removing the record anyway): ${cleanSshNoise((err as Error).message)}`))
    m.dispose()
    // Only the record: what we pushed to the host is the host's business —
    // removing it is an explicit `--purge` on the acceptance script's side.
    if (!s.remove(id)) throw new Error(`failed to remove: ${id}`)
    console.log(`removed server: ${id} (~/.ocrc/remote on the peer untouched)`)
    return
  }

  if (sub === 'guard-env') {
    // Printed so scripts can reuse the exact same poisoning the CLI uses.
    process.stdout.write(buildOfflineGuardExports())
    return
  }

  if (sub === 'proxy-serve') {
    // Long-lived egress relay. `up` spawns this detached so a CLI-launched
    // instance keeps its egress after the CLI exits; the panel host instead
    // runs the same server in-process (see core/remote-instance-bridge.ts).
    const port = flagNum(flags, 'port', 4711)
    const logFile = flagStr(flags, 'log')
    const { createInstanceProxy } = await import('../core/remote-instance-proxy.js')
    const proxy = await createInstanceProxy({
      port,
      allowLocal: flags.has('allow-local'),
      allow: (flagStr(flags, 'allow') ?? '').split(',').map((x) => x.trim()).filter(Boolean),
      onLog: (line) => {
        const stamped = `${new Date().toISOString()} ${line}`
        console.log(stamped)
        if (logFile) appendFileSync(logFile, `${stamped}\n`)
      },
    })
    console.log(`egress relay on 127.0.0.1:${proxy.port}${logFile ? ` (log ${logFile})` : ''}`)
    process.on('SIGINT', () => { void proxy.close().then(() => process.exit(0)) })
    process.on('SIGTERM', () => { void proxy.close().then(() => process.exit(0)) })
    return
  }

  if (sub === 'proxy') {
    // Persisted switch: after `proxy off`, the next up injects no proxy.
    const id = args[1]
    const mode = args[2]
    if (!id || (mode !== 'on' && mode !== 'off' && mode !== 'allow' && mode !== 'allow-clear')) {
      throw new Error('usage: ocrc remote proxy <id> on|off|allow <csv>|allow-clear')
    }
    const s = store()
    const cfg = s.get(id)
    if (!cfg) throw new Error(`no such instance: ${id}`)
    const base = { ...PROXY_DEFAULTS, ...(cfg.proxy ?? {}) }
    const allow = mode === 'allow'
      ? [...new Set((args[3] ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))]
      : mode === 'allow-clear' ? [] : base.allow
    if (mode === 'allow' && allow.length === 0) throw new Error('allow needs at least one domain, e.g.: ocrc remote proxy <id> allow api.example.com,*.example.net')
    const updated = s.update(id, { proxy: { ...base, enabled: mode === 'on' ? true : mode === 'off' ? false : base.enabled, allow } })
    const onoff = updated?.proxy?.enabled ? 'on' : 'off'
    const allowTxt = updated?.proxy?.allow?.length ? updated.proxy.allow.join(', ') : '(unrestricted, deny loopback only)'
    console.log(`egress forward: ${updated?.id} switch=${onoff} localPort=${updated?.proxy?.localPort} → peer 127.0.0.1:${updated?.proxy?.remotePort}`)
    console.log(`allowlist: ${allowTxt}`)
    console.log(mode === 'on' ? 're-injected on the next `ocrc remote up`; a running remote instance needs a restart to pick it up' : 'note: an already-running instance still carries the proxy env — restart to remove it')
    return
  }

  if (sub === 'proxy-log') {
    // Interpret the peer's egress evidence: the relay log should show
    // CONNECTs to the model hosts.
    const file = args[1]
    if (!file || !existsSync(file)) throw new Error('a relay log file path is required')
    const lines = readFileSync(file, 'utf-8').split('\n').filter((l) => l.includes('CONNECT ') || l.includes('GET '))
    for (const l of lines.slice(-10)) console.log(`  ${l}`)
    if (lines.length === 0) {
      console.error('FAIL: the forward log has no egress records (the peer did not use our proxy)')
      process.exit(1)
    }
    console.log(`OK: the relay recorded ${lines.length} egress connection(s)`)
    return
  }

  if (sub === 'payload-sha') {
    const file = args[1]
    if (!file || !existsSync(file)) throw new Error('a payload file path is required')
    const size = statSync(file).size
    console.log(JSON.stringify({ file, bytes: size, sha512: sha512Base64(file), sha256: sha256Hex(file) }))
    return
  }

  console.error(`unknown subcommand: ${cmd}`)
  console.log(HELP)
  process.exit(2)
}

async function openUrl(url: string): Promise<void> {
  openUrlExternally(url)
  log.info(`opened ${url}`)
}

export { HELP as remoteHelp }
