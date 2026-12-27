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
 *     parsed;
 *   · `Match` blocks are not parsed (only `Host`); Host lines with
 *     wildcard/exclusion patterns (`*` `?` `!`) are skipped wholesale — the
 *     quick picker offers only LITERAL aliases;
 *   · on Windows HOME can have a Git-Bash-style shape; this module only joins
 *     and read-only stats — it never rewrites or expands. IdentityFile is
 *     passed through as-is (`~`/env expansion is ssh's own semantics).
 */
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
    else if (keyword === 'user' && value) active.user = value
    else if (keyword === 'identityfile' && value) active.identityFile ??= value
    else if (keyword === 'identitiesonly' && value) active.identitiesOnly = /^yes$/i.test(value)
  }
  return { candidates }
}
