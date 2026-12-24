/**
 * Portable tar extraction for the control side.
 *
 * The bin-cache pull-unpack path used to call `tar --force-local -xzf …`
 * unconditionally on Windows. `--force-local` is a **GNU tar** option; the tar
 * Windows ships (`C:\Windows\System32\tar.exe`) is **bsdtar** and hard-fails
 * with "Option --force-local is not supported" — so `remote apply` aborted in
 * PowerShell/cmd contexts while Git Bash (whose PATH resolves to GNU tar)
 * worked by accident. Everything that unpacks a tgz now goes through
 * `extractTarArchive`: probe the dialect once, then speak it.
 *
 * Windows paths handed to tar need forward slashes: GNU tar reads a
 * `name:path` argument as a remote host ("Cannot connect to C:"), so absolute
 * Windows paths are mangled to forward slashes AND — for GNU only —
 * `--force-local` keeps them local. Verified against GNU tar 1.35 on Windows
 * by trying all four combinations: backslashes alone → "Cannot open
 * …\002.0.27-linux-x64"; backslashes with `--force-local` → MSYS escape
 * mangling; forward slashes without the flag → "Cannot connect to C:". Only
 * forward + flag works. bsdtar does no remote-host interpretation, so it wants
 * plain forward slashes and rejects the flag.
 */
import { mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'

/** Which tar we are talking to. `unknown` = probe failed or output unrecognized. */
export type TarDialect = 'gnu' | 'bsd' | 'unknown'

/** Classify `tar --version` output. GNU prints "tar (GNU tar) 1.35…"; bsdtar
 *  prints "bsdtar 3.5.2 - libarchive 3.5.2…". Anything else (BusyBox, garbage,
 *  empty) is `unknown` — callers fall back to the conservative flag-less
 *  argument set: the tar Windows ships is bsdtar, and a GNU tar that cannot
 *  even print its version is broken anyway. */
export function parseTarVersionOutput(output: string | undefined): TarDialect {
  const text = output ?? ''
  if (/gnu tar/i.test(text)) return 'gnu'
  if (/bsdtar|libarchive/i.test(text)) return 'bsd'
  return 'unknown'
}

/** Absolute Windows paths must reach tar as forward slashes; POSIX paths pass
 *  through unchanged (backslashes are only a Windows disease). */
function tarPath(p: string, platform: string): string {
  return platform === 'win32' ? p.replaceAll('\\', '/') : p
}

/** Build the `-xzf` extraction argv for a dialect. `dialect === undefined`
 *  (probe failed) → conservative: no `--force-local`. The flag itself is
 *  Windows-only: POSIX paths have no drive colon to misread as a remote host. */
export function buildTarExtractArgs(
  tgzPath: string,
  destDir: string,
  opts: { dialect?: TarDialect; platform?: string; members?: string[] } = {},
): string[] {
  const platform = opts.platform ?? process.platform
  const forceLocal = platform === 'win32' && opts.dialect === 'gnu' ? ['--force-local'] : []
  return [
    ...forceLocal,
    '-xzf', tarPath(tgzPath, platform),
    '-C', tarPath(destDir, platform),
    ...(opts.members ?? []),
  ]
}

const dialectCache = new Map<string, Promise<TarDialect>>()

/** Tests re-probe by clearing the memo (all of it, or one binary). */
export function resetTarDialectCacheForTests(bin?: string): void {
  if (bin === undefined) dialectCache.clear()
  else dialectCache.delete(bin)
}

/** Run `tar --version` once per binary and classify it. The memo is keyed by
 *  the binary so probe and extraction always resolve `tar` through the same
 *  PATH within one process. Spawn failure (missing binary) degrades to
 *  `unknown` — extraction then runs with the conservative argument set and the
 *  real error comes from tar itself. */
export function detectTarDialect(bin = 'tar'): Promise<TarDialect> {
  const hit = dialectCache.get(bin)
  if (hit) return hit
  const probe = new Promise<TarDialect>((resolve) => {
    const child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { out += d.toString() })
    child.on('error', () => resolve('unknown'))
    child.on('close', () => resolve(parseTarVersionOutput(out)))
  })
  dialectCache.set(bin, probe)
  return probe
}

export interface ExtractTarOptions {
  tgzPath: string
  destDir: string
  /** Members to extract (GNU and bsdtar both take named members). Default: everything. */
  members?: string[]
  /** Override the binary (tests); default `tar` from PATH. */
  bin?: string
}

/** The one funnel for control-side tar extraction. bin-cache's engine unpack
 *  goes through here; any future caller must too, so the dialect probe stays
 *  in exactly one place. Rejects with tar's stderr on a nonzero exit. */
export async function extractTarArchive(opts: ExtractTarOptions): Promise<void> {
  const bin = opts.bin ?? 'tar'
  const dialect = await detectTarDialect(bin)
  const args = buildTarExtractArgs(opts.tgzPath, opts.destDir, { dialect, members: opts.members })
  // tar refuses `-C` into a directory that does not exist ("could not chdir"),
  // and a caller should not need to know that — same rule as extractBinary.
  mkdirSync(opts.destDir, { recursive: true })
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr?.on('data', (d: Buffer) => { err += d.toString() })
    child.on('error', (e) => reject(e))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar extract failed: ${err.trim()}`))))
  })
}
