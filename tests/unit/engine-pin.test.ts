import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  controlDesktopEngineManifestPath, controlDesktopEnginePath, engineGlibcHintLine, enginePinLine, enginePinSourceNote,
  parseDesktopEngineManifestText, parseOpenCodeVersionOutput, probeControlEngineVersion, resolveEnginePinWithSource,
  resetControlEngineProbeCacheForTests,
  type ControlEngineProbeDeps,
} from '../../src/core/remote-instance-push.js'
import { DEFAULT_ENGINE_PIN } from '../../src/core/remote-instance.js'

/**
 * Engine pin derivation (regression coverage for the version-skew defect).
 *
 * The tail of the derivation chain was a frozen constant: the control machine's
 * OpenChamber desktop engine was already 2.6.6 while DEFAULT_ENGINE_PIN said
 * 2.6.4, and a fresh install pushed the stale pin onto a wiped controlled host.
 * The chain now follows the control machine's own opencode (desktop ≥ PATH),
 * with person-written declarations (CLI flag, OCRC_V2_PIN env) above it and the
 * constant as probe-failure fallback only. **Tool-written records never beat
 * inference**: the bin-cache manifest's opencodePin (a leftover from a previous
 * resolution) has been removed from the chain — the stale pin outranked fresh
 * probes while provision wrote each resolution back into the record, making the
 * leftover self-perpetuating. Every world here is injected (fs/exec deps) — no
 * test talks to the real desktop binary, so the suite is machine-independent.
 */

afterEach(() => {
  delete process.env.OCRC_V2_PIN
  if (originalOcrcHome === undefined) delete process.env.OCRC_HOME
  else process.env.OCRC_HOME = originalOcrcHome
  resetControlEngineProbeCacheForTests()
})

/** The OCRC_HOME value present at module load (the synthetic bin-cache manifest fixture overwrites it; restored after the test). */
const originalOcrcHome = process.env.OCRC_HOME

interface WorldOpts {
  platform?: string
  env?: Record<string, string | undefined>
  hasDesktop?: boolean
  /** Verbatim text of the desktop-embedded engine manifest (resources/opencode-server/assets/manifest.json);
   *  undefined = the file does not exist. */
  manifestText?: string
  /** The `--version` output of the desktop/PATH binary; undefined = spawn failed (missing binary / non-zero exit). */
  desktopVersion?: string
  pathVersion?: string
}

/** The injected "control-machine world": whether the desktop exe/manifest exist and what the two --version probes answer. */
function world(o: WorldOpts = {}): ControlEngineProbeDeps {
  const platform = o.platform ?? 'win32'
  const env = o.env ?? { LOCALAPPDATA: 'C:\\ocrc-fixture\\AppData\\Local' }
  const desktopPath = controlDesktopEnginePath({ platform, env })
  const manifestPath = controlDesktopEngineManifestPath({ platform, env })
  return {
    platform,
    env,
    exists: (p) => (desktopPath !== undefined && p === desktopPath && (o.hasDesktop ?? true))
      || (manifestPath !== undefined && p === manifestPath && o.manifestText !== undefined),
    readText: (p) => (manifestPath !== undefined && p === manifestPath && o.manifestText !== undefined ? o.manifestText : undefined),
    versionOut: (bin, via) => {
      if (via === 'desktop' && (o.hasDesktop ?? true) && desktopPath !== undefined && bin === desktopPath) return o.desktopVersion
      if (via === 'path') return o.pathVersion
      return undefined
    },
  }
}

const manifestWith = (version: string) => JSON.stringify({ version, platform: 'win32', arch: 'x64' })

describe('probeControlEngineVersion (desktop ≥ PATH, every layer behind the v2 gate)', () => {
  it('the desktop-embedded engine manifest is the authoritative source (as deployed: the manifest says 2.6.6 while the Electron shell --version stays silent)', () => {
    expect(probeControlEngineVersion(world({ manifestText: manifestWith('2.6.6'), desktopVersion: undefined, pathVersion: '1.18.31' })))
      .toEqual({ version: '2.6.6', via: 'control-desktop' })
  })
  it('manifest missing/corrupt → fall back to the Electron shell --version; then → PATH', () => {
    expect(probeControlEngineVersion(world({ desktopVersion: '2.6.6', pathVersion: '2.5.0' })))
      .toEqual({ version: '2.6.6', via: 'control-desktop' })
    expect(probeControlEngineVersion(world({ manifestText: '{not json', desktopVersion: '2.6.6' })))
      .toEqual({ version: '2.6.6', via: 'control-desktop' })
    expect(probeControlEngineVersion(world({ manifestText: manifestWith('garbage'), desktopVersion: undefined, pathVersion: '2.5.0' })))
      .toEqual({ version: '2.5.0', via: 'control-path' })
  })
  it('desktop path missing → PATH opencode answers → control-path', () => {
    expect(probeControlEngineVersion(world({ hasDesktop: false, pathVersion: '2.5.0' })))
      .toEqual({ version: '2.5.0', via: 'control-path' })
  })
  it('every layer passes the v2 gate: a legacy v1 on PATH (1.18.31 as observed on real machines) is not a follow target', () => {
    expect(probeControlEngineVersion(world({ hasDesktop: false, pathVersion: '1.18.31' }))).toBeUndefined()
    // a v1 reported by the shell or the manifest does not count either
    expect(probeControlEngineVersion(world({ manifestText: manifestWith('1.18.31'), desktopVersion: '1.18.32', pathVersion: '1.18.31' })))
      .toBeUndefined()
  })
  it('nothing answers → undefined (the caller falls back to the default pin; it never throws)', () => {
    expect(probeControlEngineVersion(world({ hasDesktop: false }))).toBeUndefined()
    expect(probeControlEngineVersion(world({}))).toBeUndefined()
  })
  it('non-Windows skips the desktop layer and asks PATH directly', () => {
    expect(probeControlEngineVersion(world({ platform: 'linux', pathVersion: '2.6.6' })))
      .toEqual({ version: '2.6.6', via: 'control-path' })
  })
})

describe('parseDesktopEngineManifestText (desktop manifest parse)', () => {
  it('parses the desktop engine manifest (the version field, tolerant of surrounding noise)', () => {
    expect(parseDesktopEngineManifestText(manifestWith('2.6.6'))).toBe('2.6.6')
    expect(parseDesktopEngineManifestText(JSON.stringify({ version: '2.6.6-beta.1', platform: 'win32' }))).toBe('2.6.6-beta.1')
  })
  it('a bad manifest is never guessed: non-JSON, missing version and non-string version all yield undefined (the gate lives in the probe layer)', () => {
    expect(parseDesktopEngineManifestText(undefined)).toBeUndefined()
    expect(parseDesktopEngineManifestText('')).toBeUndefined()
    expect(parseDesktopEngineManifestText('{not json')).toBeUndefined()
    expect(parseDesktopEngineManifestText('{"platform":"win32"}')).toBeUndefined()
    expect(parseDesktopEngineManifestText('{"version":266}')).toBeUndefined()
    // note: this layer only parses; a 1.x version is returned as-is — the v2 gate lives in probeControlEngineVersion.
    expect(parseDesktopEngineManifestText(manifestWith('1.18.31'))).toBe('1.18.31')
  })
})

describe('resolveEnginePinWithSource (the full derivation chain)', () => {
  it('an explicit pin wins (whitespace trimmed); env declarations and probes never outrank it', () => {
    process.env.OCRC_V2_PIN = '2.5.0'
    expect(resolveEnginePinWithSource('  2.0.30  ', world())).toEqual({ version: '2.0.30', source: 'explicit' })
  })
  it('the OCRC_V2_PIN env (an explicit human-written declaration) outranks control-machine probes', () => {
    process.env.OCRC_V2_PIN = '2.5.0'
    expect(resolveEnginePinWithSource(undefined, world({ desktopVersion: '2.6.6' })))
      .toEqual({ version: '2.5.0', source: 'env' })
  })
  it("the bin-cache manifest's opencodePin is no longer a pin source (a stale leftover must not outrank probes)", () => {
    // synthetic fixture: <OCRC_HOME>/bin-cache/manifest.json carrying a stale leftover pin (the real file is never touched).
    const fixtureHome = mkdtempSync(join(tmpdir(), 'ocrc-pin-fixture-'))
    process.env.OCRC_HOME = fixtureHome
    const dir = join(fixtureHome, 'bin-cache')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
      opencodePin: '2.6.4', // a stale leftover — the control machine is actually already running 2.6.6
      integrity: { 'linux-x64': 'sha512-xxx' },
      createdAt: new Date().toISOString(),
    }))
    // the probe still wins: the leftover 2.6.4 must not mask the control-desktop 2.6.6
    expect(resolveEnginePinWithSource(undefined, world({ desktopVersion: '2.6.6' })))
      .toEqual({ version: '2.6.6', source: 'control-desktop' })
    // with no probe answer the chain must not fall onto the leftover either — it goes to the fallback constant, never to the manifest
    expect(resolveEnginePinWithSource(undefined, world({ hasDesktop: false })))
      .toEqual({ version: DEFAULT_ENGINE_PIN, source: 'fallback' })
    rmSync(fixtureHome, { recursive: true, force: true })
  })
  it("no explicit pin and no env pin → follow the control machine's desktop-embedded engine", () => {
    expect(resolveEnginePinWithSource(undefined, world({ desktopVersion: '2.6.6' })))
      .toEqual({ version: '2.6.6', source: 'control-desktop' })
  })
  it('no probe answer → fall back to DEFAULT_ENGINE_PIN (probe-failure fallback semantics)', () => {
    expect(resolveEnginePinWithSource(undefined, world({ hasDesktop: false })))
      .toEqual({ version: DEFAULT_ENGINE_PIN, source: 'fallback' })
  })
})

describe('visible derivation (source notes / lines / glibc hint)', () => {
  it('the source notes state what the default is following', () => {
    expect(enginePinSourceNote('control-desktop')).toBe('following the OpenChamber desktop-embedded engine on the control machine')
    expect(enginePinSourceNote('control-path')).toBe('following the opencode on the control machine\'s PATH')
    expect(enginePinSourceNote('fallback')).toContain('fallback')
    expect(enginePinSourceNote('env')).toContain('OCRC_V2_PIN')
    expect(enginePinSourceNote('explicit')).toContain('--engine-version')
    expect(enginePinLine('2.6.6', 'control-desktop')).toBe('engine version 2.6.6 (following the OpenChamber desktop-embedded engine on the control machine)')
  })
  it('glibc hint: appears only when the derived version ≠ the verified baseline and the target tier is legacy-glibc217', () => {
    expect(engineGlibcHintLine('2.6.6', 'legacy-glibc217')).toContain('needs on-target verification')
    expect(engineGlibcHintLine('2.6.6', 'legacy-glibc217')).toContain('2.6.6')
    expect(engineGlibcHintLine(DEFAULT_ENGINE_PIN, 'legacy-glibc217')).toBeUndefined() // the baseline itself gets no hint
    expect(engineGlibcHintLine('2.6.6', 'modern')).toBeUndefined() // the modern tier carries no glibc 2.17 concern
  })
})

describe('parseOpenCodeVersionOutput (tolerant --version parse)', () => {
  it('bare versions, prefixed output and prerelease strings all parse', () => {
    expect(parseOpenCodeVersionOutput('2.6.6')).toBe('2.6.6')
    expect(parseOpenCodeVersionOutput('opencode 2.6.6')).toBe('2.6.6')
    expect(parseOpenCodeVersionOutput('OpenCode v2.6.6-beta.1 (build 1234)')).toBe('2.6.6-beta.1')
    expect(parseOpenCodeVersionOutput('banner line\n2.10.0+rev1')).toBe('2.10.0+rev1')
  })
  it('unparseable input yields undefined (never guessed)', () => {
    expect(parseOpenCodeVersionOutput(undefined)).toBeUndefined()
    expect(parseOpenCodeVersionOutput('')).toBeUndefined()
    expect(parseOpenCodeVersionOutput('Diagnostics session started')).toBeUndefined()
    expect(parseOpenCodeVersionOutput('2.6')).toBeUndefined() // no patch segment does not count as a version
  })
})

describe('controlDesktopEnginePath (well-known desktop location)', () => {
  it('win32 + LOCALAPPDATA → %LOCALAPPDATA%\\Programs\\@openchamberelectron\\OpenCode.exe', () => {
    const p = controlDesktopEnginePath({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\ocrc-fixture\\AppData\\Local' } })
    expect(p).toBe('C:\\ocrc-fixture\\AppData\\Local\\Programs\\@openchamberelectron\\OpenCode.exe')
  })
  it('non-Windows or missing LOCALAPPDATA → undefined (falls through to the PATH layer)', () => {
    expect(controlDesktopEnginePath({ platform: 'linux', env: {} })).toBeUndefined()
    expect(controlDesktopEnginePath({ platform: 'win32', env: {} })).toBeUndefined()
  })
})
