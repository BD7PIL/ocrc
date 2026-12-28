/**
 * OpenChamber extension sync — control side → remote OpenChamber.
 *
 * The desktop app's `~/.config/openchamber/extensions.json` is the source of
 * truth for what is installed on the control side, but it is never copied
 * literally to a peer: each extension directory is pushed and installed through
 * the remote OpenChamber's own guest extension API (POST /api/guests + PUT
 * /api/guests/<id>/capabilities). This module owns the pure parts — reading the
 * local registry, parsing the remote guest list, comparing versions and
 * building the remote shell scripts (kept pure so every byte can be unit
 * tested).
 */

import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface LocalOpenchamberExtension {
  id: string
  name: string
  version: string
  source: string
  path: string
  /** capabilityGrants[id] filtered to strings; missing = []. */
  grants: string[]
  /** The control-side panel extension itself is opt-in (never pushed by default). */
  defaultSelected: boolean
}

export interface RemoteGuest {
  id: string
  name?: string
  version?: string
  enabled?: boolean
  path?: string
  capabilities?: { requested?: string[]; granted?: string[] }
}

export interface ExtensionListEntry extends LocalOpenchamberExtension {
  remote?: RemoteGuest
  /** remote.capabilities?.granted ?? [] */
  remoteGrants: string[]
  /** remote?.enabled === false */
  disabled: boolean
  state: 'absent' | 'installed' | 'differs' | 'unknown'
}

export interface ExtensionsListOutcome {
  ok: boolean
  entries: ExtensionListEntry[]
  notes: string[]
  detail?: string
}

export interface ExtensionSyncResult {
  id: string
  version: string
  action: 'installed' | 'updated' | 'unchanged' | 'failed' | 'dry-run' | 'skipped'
  detail?: string
}

export interface ExtensionSyncOutcome {
  ok: boolean
  detail: string
  notes: string[]
  results: ExtensionSyncResult[]
}

/** The control-side panel extension: installed like any other, but skipped by
 *  default because pushing a copy of OCRC to the remote is rarely wanted. */
export const OCRC_EXTENSION_ID = 'ocrc'

export function openchamberConfigDir(): string {
  return join(homedir(), '.config', 'openchamber')
}

const SAFE_EXTENSION_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Extension ids become shell text, API URL segments and remote directory
 *  names — only this closed grammar may pass. */
export function isSafeExtensionId(id: string): boolean {
  return typeof id === 'string' && SAFE_EXTENSION_ID.test(id)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/**
 * Read the control side's extension registry (`<dir>/extensions.json`).
 *
 * Never throws: a missing registry, malformed JSON or a malformed shape yields
 * an empty list plus notes. Entries whose id is missing/unsafe, whose
 * package.json cannot be read or lacks an openchamber section, whose version is
 * empty, or whose manifest panel id contradicts the registry are skipped with
 * a note. Duplicate ids keep the first entry in `paths` order.
 */
export function readLocalOpenchamberExtensions(dir: string): { extensions: LocalOpenchamberExtension[]; notes: string[] } {
  const extensions: LocalOpenchamberExtension[] = []
  const notes: string[] = []
  const registryPath = join(dir, 'extensions.json')
  let raw: string
  try {
    raw = readFileSync(registryPath, 'utf8')
  } catch {
    return { extensions, notes: [`no extensions.json in ${dir}`] }
  }
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch (err) {
    return { extensions, notes: [`extensions.json is not valid JSON: ${(err as Error).message}`] }
  }
  if (!isPlainObject(doc)) return { extensions, notes: ['extensions.json top level is not an object'] }
  if (!Array.isArray(doc.paths)) return { extensions, notes: ['extensions.json has no paths array'] }
  if (doc.installedIds !== undefined && !isPlainObject(doc.installedIds)) {
    return { extensions, notes: ['extensions.json installedIds is not an object'] }
  }
  const installedIds = isPlainObject(doc.installedIds) ? doc.installedIds : {}
  const capabilityGrants = isPlainObject(doc.capabilityGrants) ? doc.capabilityGrants : {}
  const sources = isPlainObject(doc.sources) ? doc.sources : {}
  const seen = new Set<string>()

  for (const entry of doc.paths) {
    if (typeof entry !== 'string' || entry === '') {
      notes.push('skipping a non-string path in extensions.json')
      continue
    }
    const rawId = installedIds[entry]
    if (typeof rawId !== 'string' || !isSafeExtensionId(rawId)) {
      notes.push(`skipping ${entry}: installed id is missing or unsafe`)
      continue
    }
    const id = rawId
    if (seen.has(id)) {
      notes.push(`skipping duplicate extension id ${id}`)
      continue
    }
    let pkg: unknown
    try {
      pkg = JSON.parse(readFileSync(join(entry, 'package.json'), 'utf8'))
    } catch (err) {
      notes.push(`skipping ${id}: package.json unreadable (${(err as Error).message})`)
      continue
    }
    if (!isPlainObject(pkg)) {
      notes.push(`skipping ${id}: package.json is not an object`)
      continue
    }
    const openchamber = pkg.openchamber
    if (!isPlainObject(openchamber)) {
      notes.push(`skipping ${id}: package.json has no openchamber section`)
      continue
    }
    const contributes = isPlainObject(openchamber.contributes) ? openchamber.contributes : {}
    const panel = isPlainObject(contributes.panel) ? contributes.panel : {}
    if (typeof panel.id === 'string' && panel.id !== id) {
      notes.push(`skipping ${id}: package.json panel id is ${panel.id}`)
      continue
    }
    const version = typeof pkg.version === 'string' ? pkg.version : ''
    if (version.trim() === '') {
      notes.push(`skipping ${id}: package.json has no version`)
      continue
    }
    const panelName = typeof panel.name === 'string' && panel.name.trim() !== '' ? panel.name : undefined
    const pkgName = typeof pkg.name === 'string' && pkg.name.trim() !== '' ? pkg.name : undefined
    const name = panelName ?? pkgName ?? id
    const grants = stringArray(capabilityGrants[id])
    const rawSource = sources[entry]
    const source = typeof rawSource === 'string' && rawSource !== '' ? rawSource : 'path'
    seen.add(id)
    extensions.push({
      id,
      name,
      version,
      source,
      path: entry,
      grants,
      defaultSelected: id !== OCRC_EXTENSION_ID,
    })
  }
  return { extensions, notes }
}

/** Normalize the remote guest API document (`{ guests: [...] }` or a bare
 *  array). Only known fields survive; malformed entries are dropped. */
export function parseRemoteGuests(json: unknown): RemoteGuest[] {
  let list: unknown[] = []
  if (Array.isArray(json)) list = json
  else if (isPlainObject(json) && Array.isArray(json.guests)) list = json.guests
  const out: RemoteGuest[] = []
  for (const item of list) {
    if (!isPlainObject(item)) continue
    if (typeof item.id !== 'string' || item.id === '') continue
    const guest: RemoteGuest = { id: item.id }
    if (typeof item.name === 'string') guest.name = item.name
    if (typeof item.version === 'string') guest.version = item.version
    if (typeof item.path === 'string') guest.path = item.path
    if (typeof item.enabled === 'boolean') guest.enabled = item.enabled
    const caps = isPlainObject(item.capabilities) ? item.capabilities : {}
    guest.capabilities = {
      requested: stringArray(caps.requested),
      granted: stringArray(caps.granted),
    }
    out.push(guest)
  }
  return out
}

export function compareExtensionState(local: LocalOpenchamberExtension, remote?: RemoteGuest): 'absent' | 'installed' | 'differs' {
  if (!remote) return 'absent'
  return remote.version === local.version ? 'installed' : 'differs'
}

/** Join the local registry with the remote guest list. `remote === null` means
 *  the remote state is unknown (no UI password, unreachable, API error): every
 *  entry stays `unknown` so the panel never mistakes "could not ask" for
 *  "not installed". */
export function buildExtensionListEntries(local: LocalOpenchamberExtension[], remote: RemoteGuest[] | null): ExtensionListEntry[] {
  if (remote === null) {
    return local.map((ext) => ({
      ...ext,
      remoteGrants: [],
      disabled: false,
      state: 'unknown' as const,
    }))
  }
  const byId = new Map(remote.map((guest) => [guest.id, guest]))
  return local.map((ext) => {
    const guest = byId.get(ext.id)
    const entry: ExtensionListEntry = {
      ...ext,
      ...(guest ? { remote: guest } : {}),
      remoteGrants: [...(guest?.capabilities?.granted ?? [])],
      disabled: guest?.enabled === false,
      state: compareExtensionState(ext, guest),
    }
    return entry
  })
}

// ── Remote script builders ────────────────────────────────────────────────────

function assertPort(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid instance port: ${String(port)}`)
  return String(port)
}

function assertBase64(value: string, what: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error(`${what} is not base64`)
  return value
}

const SAFE_TAG = /^[A-Za-z0-9._:-]{1,128}$/
const SAFE_URL_PATH = /^\/[A-Za-z0-9._~%/:-]*$/

/** A1 — read-only: log in with the base64 login body (never plaintext) and
 *  fetch GET /api/guests. curl failures are captured without `set -e` so the
 *  local parser can name what broke. */
export function buildGuestListScript(o: { port: number; loginB64: string }): string {
  const port = assertPort(o.port)
  const loginB64 = assertBase64(o.loginB64, 'loginB64')
  return [
    'C=$(mktemp); B=$(mktemp); O=$(mktemp)',
    'trap \'rm -f "$C" "$B" "$O"\' EXIT',
    `printf '%s' '${loginB64}' | base64 -d > "$B"`,
    `LCODE=$(curl -sS -o "$O" -w '%{http_code}' -c "$C" -X POST "http://127.0.0.1:${port}/auth/session" -H 'Content-Type: application/json' --data-binary @"$B"); CRC=$?`,
    'if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL login $CRC"; exit 0; fi',
    'echo "OCRC_LOGIN $LCODE"',
    'if [ "$LCODE" = "200" ]; then',
    `  GCODE=$(curl -sS -o "$O" -w '%{http_code}' -b "$C" "http://127.0.0.1:${port}/api/guests"); CRC=$?`,
    '  if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL guests $CRC"; exit 0; fi',
    '  echo "OCRC_GUESTS $GCODE"',
    '  if [ "$GCODE" = "200" ]; then echo OCRC_GUESTS_BEGIN; base64 < "$O"; echo; echo OCRC_GUESTS_END; fi',
    'fi',
  ].join('\n') + '\n'
}

export interface GuestInstallStep {
  /** `install:<id>` / `caps:<id>` — echoed back on the OCRC_RESP line. */
  tag: string
  method: 'POST' | 'PUT'
  urlPath: string
  bodyB64: string
}

/** A2 — one ssh round trip: log in, run every install/grant step (each judged
 *  independently, no `set -e` so a failed step does not hide the others), then
 *  read GET /api/guests back for verification. */
export function buildGuestInstallScript(o: { port: number; loginB64: string; steps: readonly GuestInstallStep[] }): string {
  const port = assertPort(o.port)
  const loginB64 = assertBase64(o.loginB64, 'loginB64')
  const lines: string[] = [
    'C=$(mktemp); B=$(mktemp); O=$(mktemp)',
    'trap \'rm -f "$C" "$B" "$O"\' EXIT',
    `printf '%s' '${loginB64}' | base64 -d > "$B"`,
    `LCODE=$(curl -sS -o "$O" -w '%{http_code}' -c "$C" -X POST "http://127.0.0.1:${port}/auth/session" -H 'Content-Type: application/json' --data-binary @"$B"); CRC=$?`,
    'if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL login $CRC"; exit 0; fi',
    'echo "OCRC_LOGIN $LCODE"',
    'if [ "$LCODE" = "200" ]; then',
  ]
  const seenTags = new Set<string>()
  for (const step of o.steps) {
    if (!SAFE_TAG.test(step.tag)) throw new Error(`unsafe extension step tag: ${step.tag}`)
    if (seenTags.has(step.tag)) throw new Error(`duplicate extension step tag: ${step.tag}`)
    seenTags.add(step.tag)
    if (step.method !== 'POST' && step.method !== 'PUT') throw new Error(`unsupported method: ${String(step.method)}`)
    if (!SAFE_URL_PATH.test(step.urlPath) || step.urlPath.includes('..')) throw new Error(`unsafe extension url path: ${step.urlPath}`)
    const bodyB64 = assertBase64(step.bodyB64, `bodyB64 for ${step.tag}`)
    lines.push(
      `  printf '%s' '${bodyB64}' | base64 -d > "$B"`,
      `  CODE=$(curl -sS -o "$O" -w '%{http_code}' -b "$C" -X ${step.method} "http://127.0.0.1:${port}${step.urlPath}" -H 'Content-Type: application/json' --data-binary @"$B"); CRC=$?`,
      `  if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL ${step.tag} $CRC"; else echo "OCRC_RESP ${step.tag} $CODE $(base64 < "$O" | tr -d '\\n')"; fi`,
    )
  }
  lines.push(
    `  GCODE=$(curl -sS -o "$O" -w '%{http_code}' -b "$C" "http://127.0.0.1:${port}/api/guests"); CRC=$?`,
    '  if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL guests $CRC"; else echo "OCRC_GUESTS $GCODE"; if [ "$GCODE" = "200" ]; then echo OCRC_GUESTS_BEGIN; base64 < "$O"; echo; echo OCRC_GUESTS_END; fi; fi',
    'fi',
  )
  return lines.join('\n') + '\n'
}

/** A3 — unpack the tar stream from stdin into a staging directory beside the
 *  target, swap it into place and keep the previous tree restored if the swap
 *  fails. The id is asserted against the closed grammar (no traversal/quotes). */
export function buildExtensionPushScript(id: string): string {
  if (!isSafeExtensionId(id)) throw new Error(`unsafe extension id: ${String(id)}`)
  return [
    'set -eu',
    `D="$HOME/.ocrc/extensions/${id}"`,
    `S="$HOME/.ocrc/extensions/.${id}.stage.$$"`,
    `O="$HOME/.ocrc/extensions/.${id}.old.$$"`,
    'trap \'rm -rf "$S"\' EXIT',
    'rm -rf "$S" "$O"',
    'mkdir -p "$S"',
    'tar -xzf - -C "$S"',
    'test -f "$S/package.json"',
    'if [ -d "$D" ]; then mv "$D" "$O"; fi',
    'if ! mv "$S" "$D"; then',
    '  if [ -d "$O" ]; then mv "$O" "$D"; echo "restore: $D (previous tree put back)" >&2; fi',
    '  exit 1',
    'fi',
    'rm -rf "$O"',
    'echo OCRC_EXT_PUSHED',
  ].join('\n') + '\n'
}
