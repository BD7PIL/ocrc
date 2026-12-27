/**
 * Hand a URL to the OS protocol handler — one implementation for every caller
 * that opens a link from the terminal: `remote pairlink --open`, bootstrap's
 * default auto-open, `connect --open`, `open`.
 *
 * Scheme allowlist first: only what this CLI legitimately generates —
 * `http:`/`https:` (the panel URL) and `openchamber://` (the one-time pairing
 * deep link). `file:`/`javascript:` and everything else is refused before any
 * process spawns. The check is scheme-level ONLY — never a character filter:
 * query characters like `&` are legal in pairlink links and pass untouched
 * (refusing them would break the pairing deep link's query string).
 *
 * The Windows spelling matters: `rundll32 url.dll,FileProtocolHandler <url>`.
 * The URL is a separate argv token passed to a fixed entry point — no cmd.exe
 * second parse (the old `cmd /c start "" <url>` let `&`/`|` in a URL become
 * shell syntax), and `FileProtocolHandler` dispatches registered custom
 * protocols through the same ShellExecute path, so the `openchamber://`
 * registry handler (HKCU\Software\Classes\openchamber\… → OpenChamber.exe
 * "%1") still pops its pair confirmation page. The Windows deep-link popup is
 * re-validated in the real-machine acceptance pass.
 * macOS uses `open`, everything else `xdg-open`.
 *
 * Fire-and-forget by design (detached + unref): the CLI exits right after
 * printing the link and the handler lives on. Failure is deliberately not an
 * error path — the link is already on the terminal for a manual open, and the
 * command that generated it (bootstrap) must not be interrupted just because
 * this machine has no desktop or handler. Headless callers opt out with
 * `--no-open-pairlink` instead.
 *
 * The panel (extension) side deliberately does not use this: the host enforces
 * http(s) on extension open-url payloads, so an `openchamber://` deep link is
 * always refused there — only the CLI can hand over the auto-open.
 */
import { spawn } from 'node:child_process'

/** Schemes this CLI may hand the OS: the panel URL and the pairing deep link. */
const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'openchamber:'])

/** Leading scheme of a URL, lowercased **with its trailing colon** — `''` when there is none. */
export function urlSchemeOf(url: string): string {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url.trim())
  return m ? `${m[1]!.toLowerCase()}:` : ''
}

/** Spawn-and-forget the OS opener. Returns `true` when the spawn went out;
 *  `false` (plus one stderr line) when the URL is off the allowlist or the
 *  opener could not be launched. */
export function openUrlExternally(url: string): boolean {
  const giveUp = (why: string): boolean => {
    console.error(`(could not open automatically: ${why} — open the link manually)`)
    return false
  }
  const target = url.trim()
  const scheme = urlSchemeOf(target)
  if (!ALLOWED_SCHEMES.has(scheme)) {
    // Name the scheme only, never echo the whole link (a pairlink link
    // carries a one-time token).
    return giveUp(`link scheme not in the allowlist (only http/https/openchamber are allowed; got "${scheme || '(no scheme)'}")`)
  }
  const cmd = process.platform === 'win32'
    ? ['rundll32', ['url.dll,FileProtocolHandler', target]]
    : process.platform === 'darwin'
      ? ['open', [target]]
      : ['xdg-open', [target]]
  try {
    const child = spawn(cmd[0] as string, cmd[1] as string[], { stdio: 'ignore', detached: true })
    // A missing opener (xdg-open on a headless box) surfaces as an async
    // 'error' event, not a spawn throw — the one-line notice still lands here,
    // and nothing exits non-zero for it.
    child.once('error', (err: Error) => { giveUp(err.message) })
    child.unref()
    return true
  } catch (err) {
    return giveUp((err as Error).message)
  }
}
