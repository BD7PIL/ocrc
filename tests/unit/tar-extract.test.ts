import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildTarExtractArgs, detectTarDialect, extractTarArchive, parseTarVersionOutput,
  resetTarDialectCacheForTests,
} from '../../src/utils/tar.js'
import { extractBinary } from '../../src/core/bin-cache.js'

/**
 * Windows tar dialect compatibility (2026-12-24 实锤).
 *
 * The unpack path used to call `tar --force-local -xzf …` unconditionally on
 * Windows. `--force-local` is GNU tar only; the tar Windows ships is bsdtar
 * and aborts with "Option --force-local is not supported" — so `remote apply`
 * died in PowerShell/cmd contexts while Git Bash worked by accident (its PATH
 * resolves to GNU tar). These tests pin the three layers: the version-output
 * classifier, the per-dialect argv choice (probe failure → conservative
 * flag-less set), and a live extraction through the real tar on this machine.
 */

const dirs: string[] = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-tar-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  resetTarDialectCacheForTests()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('parseTarVersionOutput (dialect classifier)', () => {
  it('recognizes GNU tar', () => {
    expect(parseTarVersionOutput('tar (GNU tar) 1.35\nCopyright (C) 2023 Free Software Foundation, Inc.')).toBe('gnu')
    expect(parseTarVersionOutput('tar (GNU tar) 1.34')).toBe('gnu')
  })
  it('recognizes bsdtar (the tar Windows ships)', () => {
    expect(parseTarVersionOutput('bsdtar 3.5.2 - libarchive 3.5.2, zlib/1.2.11, liblzma/5.2.5, bz2lib/1.0.8')).toBe('bsd')
    expect(parseTarVersionOutput('bsdtar 3.7.5 - libarchive 3.7.5')).toBe('bsd')
  })
  it('calls anything else unknown — BusyBox, garbage, empty, absent output', () => {
    expect(parseTarVersionOutput('BusyBox v1.36.1 (2023-11-07) built-in shell')).toBe('unknown')
    expect(parseTarVersionOutput('')).toBe('unknown')
    expect(parseTarVersionOutput(undefined)).toBe('unknown')
  })
})

describe('buildTarExtractArgs (per-dialect argv)', () => {
  const tgz = 'D:\\cache\\cli-linux-x64-2.6.6.tgz'
  const dest = 'D:\\cache\\remote-engine\\2.6.6-linux-x64'
  const member = 'package/bin/opencode'

  it('GNU tar on Windows: --force-local + forward slashes (its colon rule needs both)', () => {
    expect(buildTarExtractArgs(tgz, dest, { dialect: 'gnu', platform: 'win32', members: [member] })).toEqual([
      '--force-local', '-xzf', 'D:/cache/cli-linux-x64-2.6.6.tgz', '-C', 'D:/cache/remote-engine/2.6.6-linux-x64', member,
    ])
  })
  it('bsdtar on Windows: forward slashes, never the flag it does not support', () => {
    expect(buildTarExtractArgs(tgz, dest, { dialect: 'bsd', platform: 'win32', members: [member] })).toEqual([
      '-xzf', 'D:/cache/cli-linux-x64-2.6.6.tgz', '-C', 'D:/cache/remote-engine/2.6.6-linux-x64', member,
    ])
  })
  it('probe failure falls back to the conservative flag-less set (Windows ships bsdtar)', () => {
    expect(buildTarExtractArgs(tgz, dest, { dialect: 'unknown', platform: 'win32', members: [member] })).not.toContain('--force-local')
    expect(buildTarExtractArgs(tgz, dest, { platform: 'win32', members: [member] })).not.toContain('--force-local')
    expect(buildTarExtractArgs(tgz, dest, { platform: 'win32', members: [member] })).toContain('D:/cache/cli-linux-x64-2.6.6.tgz')
  })
  it('POSIX never gets the flag and never gets path mangling', () => {
    const args = buildTarExtractArgs('/home/u/a.tgz', '/home/u/d', { dialect: 'gnu', platform: 'linux', members: [member] })
    expect(args).toEqual(['-xzf', '/home/u/a.tgz', '-C', '/home/u/d', member])
    expect(buildTarExtractArgs('/a.tgz', '/d', { dialect: 'bsd', platform: 'linux' })).not.toContain('--force-local')
    expect(buildTarExtractArgs('/a.tgz', '/d', { platform: 'linux' })).not.toContain('--force-local')
  })
  it('without members, extracts everything', () => {
    expect(buildTarExtractArgs('/a.tgz', '/d', { dialect: 'bsd', platform: 'linux' })).toEqual(['-xzf', '/a.tgz', '-C', '/d'])
  })
})

describe('detectTarDialect (probe + fallback)', () => {
  it('unclassifiable --version output → unknown (conservative fallback)', async () => {
    // node prints "v22.13.0" — a working binary we cannot classify → unknown.
    expect(await detectTarDialect(process.execPath)).toBe('unknown')
  })
  it('missing binary → unknown instead of throwing (the extract reports the real error)', async () => {
    expect(await detectTarDialect('ocrc-no-such-tar-binary')).toBe('unknown')
  })
})

// The live extraction half needs an actual tar; CI (GNU) and Windows
// (System32 bsdtar) both have one, but keep the suite honest on machines
// without any.
let tarAvailable = false
try {
  execFileSync('tar', ['--version'], { stdio: ['ignore', 'ignore', 'ignore'] })
  tarAvailable = true
} catch { /* no tar on PATH */ }
const itWithTar = tarAvailable ? it : it.skip

/** Build a real tgz with exactly the entry the production extract asks for,
 *  using the portable relative-name invocation (buildPackInvocation's rule). */
function makeFixtureTgz(root: string): string {
  const staging = join(root, 'staging', 'package', 'bin')
  mkdirSync(staging, { recursive: true })
  writeFileSync(join(staging, 'opencode'), '#!/bin/sh\necho opencode-fixture-2.6.6\n')
  execFileSync('tar', ['-czf', 'fixture.tgz', '-C', 'staging', 'package/bin/opencode'], { cwd: root, stdio: 'ignore' })
  return join(root, 'fixture.tgz')
}

describe('extractTarArchive / extractBinary (live tar)', () => {
  itWithTar('extracts a named member with the probed dialect', async () => {
    const root = tmp()
    const tgz = makeFixtureTgz(root)
    const dest = join(root, 'out')
    await extractTarArchive({ tgzPath: tgz, destDir: dest, members: ['package/bin/opencode'] })
    expect(readFileSync(join(dest, 'package', 'bin', 'opencode'), 'utf-8')).toContain('opencode-fixture-2.6.6')
  })

  itWithTar('extractBinary (the bin-cache production path) lands the binary even under bsdtar', async () => {
    const root = tmp()
    const tgz = makeFixtureTgz(root)
    const dest = join(root, 'engine-cache')
    const bin = await extractBinary(tgz, dest)
    expect(bin).toBe(join(dest, 'package', 'bin', 'opencode'))
    expect(readFileSync(bin, 'utf-8')).toContain('opencode-fixture-2.6.6')
  })

  itWithTar('a missing member is a rejected promise, not a silent empty extract', async () => {
    const root = tmp()
    const tgz = makeFixtureTgz(root)
    await expect(extractTarArchive({ tgzPath: tgz, destDir: join(root, 'out'), members: ['package/provision.json'] }))
      .rejects.toThrow(/tar extract failed|Not found in archive/)
  })
})
