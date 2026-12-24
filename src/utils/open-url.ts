/**
 * Hand a URL to the OS protocol handler — one implementation for every caller
 * that opens a link from the terminal: `remote pairlink --open`, bootstrap's
 * default auto-open, `connect --open`, `open`.
 *
 * The Windows spelling matters: `cmd /c start "" <url>` — the empty title
 * placeholder keeps the URL a bare argv token, so an `openchamber://` deep
 * link reaches the registry handler (HKCU\Software\Classes\openchamber\…
 * → OpenChamber.exe "%1") and the OpenChamber desktop pops its pair
 * confirmation page. macOS uses `open`, everything else `xdg-open`.
 *
 * Fire-and-forget by design (detached + unref): the CLI exits right after
 * printing the link and the handler lives on. Failure is deliberately not an
 * error path — the link is already on the terminal for a manual open, and the
 * command that generated it (bootstrap) must not be interrupted just because
 * this machine has no desktop or handler. Headless callers opt out with
 * `--no-open-pairlink` instead.
 *
 * 面板（扩展）侧不做这件事：宿主对扩展 open-url 载荷强制 http(s) 校验，
 * `openchamber://` 深链在面板侧永远被拒——自动调起只有 CLI 能递。
 */
import { spawn } from 'node:child_process'

/** Spawn-and-forget the OS opener. Returns `true` when the spawn went out;
 *  `false` (plus one stderr line) when the opener could not be launched. */
export function openUrlExternally(url: string): boolean {
  const cmd = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]]
  const giveUp = (why: string): boolean => {
    console.error(`（未能自动打开：${why}——请手动打开链接）`)
    return false
  }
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
