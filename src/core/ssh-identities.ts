/**
 * Enumeration of the local ssh identity material (quick key picker).
 *
 * The panel's "key login" previously only used the default identity + agent —
 * custom-path keys and ~/.ssh/config aliases (which carry their own
 * HostName/User/IdentityFile) were completely unreachable, which is the root
 * of `Permission denied (publickey)` failures when the panel deployed while
 * the CLI, using an alias, worked all along.
 * This module is a READ-ONLY METADATA enumeration: private-key candidates
 * (contents are never read) + config alias blocks, for the panel's quick-pick
 * control to land as `sshKeyPath` / `sshAlias`.
 *
 * Known boundaries (stated honestly):
 *   · the config's `Include` directive is not expanded — only the main file is
 *     parsed; the lazy `ssh -G` correction below is what covers Include /
 *     Match / multi-level alias chains, one probe at selection time;
 *   · `Match` blocks are not parsed (only `Host`); Host lines with
 *     wildcard/exclusion patterns (`*` `?` `!`) are skipped wholesale — the
 *     quick picker offers only LITERAL aliases;
 *   · on Windows HOME can have a Git-Bash-style shape; this module only joins
 *     and read-only stats — it never rewrites or expands. IdentityFile is
 *     passed through as-is (`~`/env expansion is ssh's own semantics).
 */
import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export interface SshIdentityCandidate {
  /** `key` = a local private-key candidate (value = absolute path); `alias` =
   *  a config Host alias (value = the alias string, used as-is when dialing). */
  kind: 'key' | 'alias'
  value: string
  /** Display text on the quick-pick control. */
  label: string
  /** kind=key: whether a same-named `.pub` sits next to it (a public key being
   *  present is a strong signal this is a regular key pair). */
  hasPub?: boolean
  /** kind=alias: the alias block's fields (passed through as-is; `~`/env are
   *  expanded by ssh). */
  hostName?: string
  /** kind=alias: an explicit `Port` from the alias block (integer 1-65535;
   *  anything else is dropped — an absent port must never fake a default). */
  port?: number
  user?: string
  identityFile?: string
  identitiesOnly?: boolean
}

export interface SshIdentityList {
  candidates: SshIdentityCandidate[]
  /** Why a read failed (.ssh missing / config unreadable) — the panel shows it
   *  honestly instead of pretending there are no candidates. */
  error?: string
}

/** ~/.ssh residents that are NOT identity material: public keys, known_hosts,
 *  authorized_keys, the config itself, common backup suffixes. Every other
 *  file is treated as a private-key candidate. */
const NON_KEY = /(^|\.)(pub|bak|old)$|^(known_hosts|authorized_keys|config)/

export function enumerateSshIdentities(home: string): SshIdentityList {
  const sshDir = join(home, '.ssh')
  const candidates: SshIdentityCandidate[] = []
  let dirEntries: { name: string; isFile: boolean }[] = []
  try {
    dirEntries = readdirSync(sshDir, { withFileTypes: true }).map((e) => ({ name: e.name, isFile: e.isFile() }))
  } catch {
    return { candidates, error: `cannot read ${sshDir} (missing or unreadable)` }
  }
  for (const entry of dirEntries) {
    if (!entry.isFile || NON_KEY.test(entry.name)) continue
    // Overlong names / odd characters are carried out verbatim as candidate
    // values — not explained, not expanded.
    const full = join(sshDir, entry.name)
    try {
      if (!statSync(full).isFile()) continue
    } catch {
      continue
    }
    const hasPub = dirEntries.some((e) => e.isFile && e.name === `${entry.name}.pub`)
    candidates.push({
      kind: 'key',
      value: full,
      label: hasPub ? `${entry.name} (has .pub)` : entry.name,
      hasPub,
    })
  }

  let configText = ''
  try {
    // Defensive truncation on read: a malicious/oversized config must not blow
    // up — the parser scans by line and ignores overlong lines entirely.
    configText = readFileSync(join(sshDir, 'config'), 'utf-8')
  } catch {
    // config absent ≠ an error: without aliases there are only key candidates.
    return { candidates }
  }
  const lines = configText.split(/\r?\n/)
  // The alias candidate being accumulated: a Host line creates the candidate
  // object first, later fields write into it (the same object, by reference).
  let active: SshIdentityCandidate | null = null
  for (const raw of lines) {
    if (raw.length > 2000) continue
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (!line) continue
    const eq = line.indexOf('=')
    const sp = line.search(/\s/)
    const cut = eq !== -1 && (sp === -1 || eq < sp) ? eq : sp
    if (cut <= 0) continue
    const keyword = line.slice(0, cut).toLowerCase()
    const value = line.slice(cut + 1).trim()
    if (keyword === 'host') {
      // Multi-pattern Host lines (wildcards/exclusions) are skipped wholesale —
      // the quick picker only offers literal aliases. Multiple aliases on one
      // line (Host a b) take the first word: the dialing semantics are the
      // same.
      const names = value.split(/\s+/).filter(Boolean)
      const literal = names.length > 0 && names.every((n) => !/[*?!]/.test(n)) ? names[0] : undefined
      active = literal
        ? { kind: 'alias', value: literal, label: `${literal} (alias, brings its own IdentityFile)` }
        : null
      if (active) candidates.push(active)
      continue
    }
    // Match blocks are not parsed (conditional identities exceed the quick
    // picker's semantics) — fields inside such a block never land on the
    // previous alias.
    if (keyword === 'match') { active = null; continue }
    if (!active) continue
    if (keyword === 'hostname' && value) active.hostName = value
    else if (keyword === 'port' && value) active.port = parseConfigPort(value)
    else if (keyword === 'user' && value) active.user = value
    else if (keyword === 'identityfile' && value) active.identityFile ??= value
    else if (keyword === 'identitiesonly' && value) active.identitiesOnly = /^yes$/i.test(value)
  }
  return { candidates }
}

/** Config port fields: an integer 1-65535, anything else (0, 70000, `22.5`,
 *  non-numeric) is dropped — the caller sees `undefined`, never a bad number. */
function parseConfigPort(value: string): number | undefined {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const port = Number(trimmed)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

/** The lazy `ssh -G` correction for one selected alias: the answer only ever
 *  enriches a DISPLAY (the panel's alias summary) — dialing keeps going
 *  through the alias itself, so a wrong or missing answer cannot break a
 *  connection. Deliberately narrower than ZCode's (evidence: the ssh-import
 *  study): no cache (one probe per pick), no batch, and the key path is
 *  structurally absent from the result — see parseSshGOutput. */
export interface SshAliasResolution {
  alias: string
  /** `ssh-g` = the probe answered (Include / Match / alias chains resolved);
   *  `static` = the plain config parse alone (probe missing, failed or
   *  timed out). */
  source: 'ssh-g' | 'static'
  host?: string
  port?: number
  user?: string
  // NOTE: no identityFile, by construction. `ssh -G` prints default identity
  // files even for aliases configured without one — only the static parse
  // owns the key path.
}

const SSH_G_TIMEOUT_MS = 1500
const SSH_G_MAX_BUFFER = 128 * 1024

export interface SshGValues {
  host?: string
  port?: number
  user?: string
}

/** Parse `ssh -G` output down to the three fields a display may consume
 *  (hostname / user / port). Everything else — including every `identityfile`
 *  line — is dropped: those answers are either defaults or noise, and the key
 *  path must never travel through `-G`. */
export function parseSshGOutput(stdout: string): SshGValues {
  const out: SshGValues = {}
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const sp = line.indexOf(' ')
    if (sp <= 0) continue
    const key = line.slice(0, sp).toLowerCase()
    const value = line.slice(sp + 1).trim()
    if (key === 'hostname' && value) out.host = value
    else if (key === 'user' && value) out.user = value
    else if (key === 'port') {
      const port = parseConfigPort(value)
      if (port !== undefined) out.port = port
    }
  }
  return out
}

/** Where ssh lives, in probe order (Windows first-fallback chain mirrors the
 *  studied implementation): PATH → `%WINDIR%\System32\OpenSSH` →
 *  `%ProgramFiles%\OpenSSH` → Git's bundled `usr\bin`. Non-Windows resolves
 *  `ssh` through PATH alone. Pure (platform + env in, list out) so tests pin
 *  the order without touching a real system. */
export function sshCommandCandidates(platform: string, env: NodeJS.ProcessEnv): string[] {
  if (platform !== 'win32') return ['ssh']
  const windir = env.SystemRoot ?? env.windir ?? 'C:\\Windows'
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
  return [
    'ssh',
    join(windir, 'System32', 'OpenSSH', 'ssh.exe'),
    join(programFiles, 'OpenSSH', 'ssh.exe'),
    join(programFiles, 'Git', 'usr', 'bin', 'ssh.exe'),
  ]
}

/** One real probe: `ssh -G -F <config> -o BatchMode=yes <alias>`. Read-only,
 *  no askpass, hard timeout, stdout capped; any failure (binary missing,
 *  nonzero exit, timeout) resolves `null` so the caller falls back to the
 *  static parse. Env hardening per the study: SSH_ASKPASS_REQUIRE=never and an
 *  empty DISPLAY so a locked/heads-up machine can never pop a prompt. */
async function probeSshG(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: SSH_G_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: SSH_G_MAX_BUFFER, env, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout ?? '')),
    )
  })
}

/** Resolve one alias at selection time: static config parse first (this
 *  module's enumeration), then one `ssh -G` probe whose hostname/port/user
 *  override the static values. The probe runs even when the static parse has
 *  no such alias — an alias defined inside an `Include` is exactly the blind
 *  spot the probe exists for. Fails soft: a missing ssh or a timeout yields a
 *  `static` resolution (host = the alias itself when nothing else is known). */
export async function resolveSshAlias(
  home: string,
  alias: string,
  opts?: {
    /** Test seam: enumeration source (defaults to this module's parse). */
    enumerate?: (home: string) => SshIdentityList
    /** Test seam: the probe (defaults to a real execFile call). Returns
     *  stdout, or null on any failure. */
    probe?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string | null>
    /** Test seam: platform + env for the ssh.exe search. */
    platform?: string
    env?: NodeJS.ProcessEnv
  },
): Promise<SshAliasResolution> {
  const trimmed = alias.trim()
  const enumerate = opts?.enumerate ?? enumerateSshIdentities
  const probe = opts?.probe ?? probeSshG
  const platform = opts?.platform ?? process.platform
  const env = opts?.env ?? process.env
  const staticAlias = enumerate(home).candidates.find((c) => c.kind === 'alias' && c.value === trimmed)
  const fallback: SshGValues = staticAlias
    ? {
        host: staticAlias.hostName?.trim() || trimmed,
        port: staticAlias.port,
        user: staticAlias.user?.trim() || undefined,
      }
    : { host: trimmed }
  const configPath = join(home, '.ssh', 'config')
  const args = ['-G', '-F', configPath, '-o', 'BatchMode=yes', trimmed]
  const probeEnv = { ...env, SSH_ASKPASS_REQUIRE: 'never', DISPLAY: '' }
  for (const command of sshCommandCandidates(platform, env)) {
    let stdout: string | null = null
    try {
      stdout = await probe(command, args, probeEnv)
    } catch {
      stdout = null
    }
    if (!stdout || !stdout.trim()) continue
    const g = parseSshGOutput(stdout)
    // A stdout without a hostname line is not an answer (an error banner can
    // also print); only a real -G output counts as the corrected source.
    if (g.host === undefined) continue
    return { alias: trimmed, source: 'ssh-g', host: g.host, port: g.port ?? fallback.port, user: g.user ?? fallback.user }
  }
  return { alias: trimmed, source: 'static', host: fallback.host, port: fallback.port, user: fallback.user }
}
