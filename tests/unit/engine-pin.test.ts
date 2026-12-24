import { afterEach, describe, expect, it } from 'vitest'
import {
  controlDesktopEngineManifestPath, controlDesktopEnginePath, engineGlibcHintLine, enginePinLine, enginePinSourceNote,
  parseDesktopEngineManifestText, parseOpenCodeVersionOutput, probeControlEngineVersion, resolveEnginePinWithSource,
  resetControlEngineProbeCacheForTests,
  type ControlEngineProbeDeps,
} from '../../src/core/remote-instance-push.js'
import { DEFAULT_ENGINE_PIN } from '../../src/core/remote-instance.js'

/**
 * Engine pin derivation (2026-12-24 实锤的版本偏斜缺陷).
 *
 * The tail of the derivation chain was a frozen constant: the control machine's
 * OpenChamber desktop engine was already 2.6.6 while DEFAULT_ENGINE_PIN said
 * 2.6.4, and a fresh install pushed the stale pin onto a wiped controlled host.
 * The chain now follows the control machine's own opencode (desktop ≥ PATH),
 * with explicit/manifest pins above it and the constant as probe-failure
 * fallback only. Every world here is injected (fs/exec deps) — no test talks
 * to the real desktop binary, so the suite is machine-independent.
 */

afterEach(() => {
  delete process.env.OCRC_V2_PIN
  resetControlEngineProbeCacheForTests()
})

interface WorldOpts {
  platform?: string
  env?: Record<string, string | undefined>
  hasDesktop?: boolean
  /** 桌面内嵌引擎清单（resources/opencode-server/assets/manifest.json）的原文；
   *  undefined = 文件不存在。 */
  manifestText?: string
  /** 桌面/PATH 的 `--version` 输出；undefined = spawn 失败（缺二进制/非零退出）。 */
  desktopVersion?: string
  pathVersion?: string
}

/** 注入的「控制机世界」：桌面 exe/清单在不在、两个 --version 各说什么。 */
function world(o: WorldOpts = {}): ControlEngineProbeDeps {
  const platform = o.platform ?? 'win32'
  const env = o.env ?? { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }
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
  it('桌面内嵌引擎清单是权威源（实机形态：清单写 2.6.6，Electron 壳 --version 静默）', () => {
    expect(probeControlEngineVersion(world({ manifestText: manifestWith('2.6.6'), desktopVersion: undefined, pathVersion: '1.18.31' })))
      .toEqual({ version: '2.6.6', via: 'control-desktop' })
  })
  it('清单缺席/损坏 → 退到 Electron 壳 --version；再不行 → PATH', () => {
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
  it('每一层都过 v2 门：PATH 上的旧 v1（实机 1.18.31）不算「跟随对象」', () => {
    expect(probeControlEngineVersion(world({ hasDesktop: false, pathVersion: '1.18.31' }))).toBeUndefined()
    // 壳/清单报 v1 同样不算
    expect(probeControlEngineVersion(world({ manifestText: manifestWith('1.18.31'), desktopVersion: '1.18.32', pathVersion: '1.18.31' })))
      .toBeUndefined()
  })
  it('nothing answers → undefined（调用方落到兜底 pin，绝不抛）', () => {
    expect(probeControlEngineVersion(world({ hasDesktop: false }))).toBeUndefined()
    expect(probeControlEngineVersion(world({}))).toBeUndefined()
  })
  it('非 Windows 跳过桌面层，直接问 PATH', () => {
    expect(probeControlEngineVersion(world({ platform: 'linux', pathVersion: '2.6.6' })))
      .toEqual({ version: '2.6.6', via: 'control-path' })
  })
})

describe('parseDesktopEngineManifestText (desktop manifest parse)', () => {
  it('认得桌面的 engine manifest（version 字段，容忍前后杂讯）', () => {
    expect(parseDesktopEngineManifestText(manifestWith('2.6.6'))).toBe('2.6.6')
    expect(parseDesktopEngineManifestText(JSON.stringify({ version: '2.6.6-beta.1', platform: 'win32' }))).toBe('2.6.6-beta.1')
  })
  it('坏清单不猜：非 JSON、缺 version、非字符串 version 都 undefined（门禁在 probe 层）', () => {
    expect(parseDesktopEngineManifestText(undefined)).toBeUndefined()
    expect(parseDesktopEngineManifestText('')).toBeUndefined()
    expect(parseDesktopEngineManifestText('{not json')).toBeUndefined()
    expect(parseDesktopEngineManifestText('{"platform":"win32"}')).toBeUndefined()
    expect(parseDesktopEngineManifestText('{"version":266}')).toBeUndefined()
    // 注意：这里只负责解析，1.x 也会被原样返回——v2 门在 probeControlEngineVersion。
    expect(parseDesktopEngineManifestText(manifestWith('1.18.31'))).toBe('1.18.31')
  })
})

describe('resolveEnginePinWithSource (the full derivation chain)', () => {
  it('显式点名最高（含空白修剪），探测再多也不越权', () => {
    expect(resolveEnginePinWithSource('  2.0.30  ', world())).toEqual({ version: '2.0.30', source: 'explicit' })
  })
  it('manifest/OCRC_V2_PIN 钉版压过探测（CI 声明式契约不被运行时推断覆盖）', () => {
    process.env.OCRC_V2_PIN = '2.5.0'
    expect(resolveEnginePinWithSource(undefined, world({ desktopVersion: '2.6.6' })))
      .toEqual({ version: '2.5.0', source: 'manifest' })
  })
  it('无点名无钉版 → 跟随控制机桌面内嵌引擎', () => {
    expect(resolveEnginePinWithSource(undefined, world({ desktopVersion: '2.6.6' })))
      .toEqual({ version: '2.6.6', source: 'control-desktop' })
  })
  it('探测一无所获 → 兜底 DEFAULT_ENGINE_PIN（探测失败回退语义）', () => {
    expect(resolveEnginePinWithSource(undefined, world({ hasDesktop: false })))
      .toEqual({ version: DEFAULT_ENGINE_PIN, source: 'fallback' })
  })
})

describe('visible derivation (source notes / lines / glibc hint)', () => {
  it('来源注解把「默认值在跟随谁」说出口', () => {
    expect(enginePinSourceNote('control-desktop')).toBe('跟随控制机 OpenChamber 桌面内嵌引擎')
    expect(enginePinSourceNote('control-path')).toBe('跟随控制机 PATH 上的 opencode')
    expect(enginePinSourceNote('fallback')).toContain('兜底')
    expect(enginePinSourceNote('manifest')).toContain('OCRC_V2_PIN')
    expect(enginePinSourceNote('explicit')).toContain('--engine-version')
    expect(enginePinLine('2.6.6', 'control-desktop')).toBe('引擎版本 2.6.6（跟随控制机 OpenChamber 桌面内嵌引擎）')
  })
  it('glibc 提醒：只在推导版本 ≠ 已验证基线且目标走 legacy-glibc217 档时出现', () => {
    expect(engineGlibcHintLine('2.6.6', 'legacy-glibc217')).toContain('需目标机验证')
    expect(engineGlibcHintLine('2.6.6', 'legacy-glibc217')).toContain('2.6.6')
    expect(engineGlibcHintLine(DEFAULT_ENGINE_PIN, 'legacy-glibc217')).toBeUndefined() // 基线本身不提醒
    expect(engineGlibcHintLine('2.6.6', 'modern')).toBeUndefined() // modern 档没有 glibc 2.17 顾虑
  })
})

describe('parseOpenCodeVersionOutput (tolerant --version parse)', () => {
  it('裸版本、带前缀、预发布都能取到', () => {
    expect(parseOpenCodeVersionOutput('2.6.6')).toBe('2.6.6')
    expect(parseOpenCodeVersionOutput('opencode 2.6.6')).toBe('2.6.6')
    expect(parseOpenCodeVersionOutput('OpenCode v2.6.6-beta.1 (build 1234)')).toBe('2.6.6-beta.1')
    expect(parseOpenCodeVersionOutput('banner line\n2.10.0+rev1')).toBe('2.10.0+rev1')
  })
  it('解析不出就 undefined（不猜）', () => {
    expect(parseOpenCodeVersionOutput(undefined)).toBeUndefined()
    expect(parseOpenCodeVersionOutput('')).toBeUndefined()
    expect(parseOpenCodeVersionOutput('Diagnostics session started')).toBeUndefined()
    expect(parseOpenCodeVersionOutput('2.6')).toBeUndefined() // 没有 patch 段不算版本
  })
})

describe('controlDesktopEnginePath (well-known desktop location)', () => {
  it('win32 + LOCALAPPDATA → %LOCALAPPDATA%\\Programs\\@openchamberelectron\\OpenCode.exe', () => {
    const p = controlDesktopEnginePath({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } })
    expect(p).toBe('C:\\Users\\u\\AppData\\Local\\Programs\\@openchamberelectron\\OpenCode.exe')
  })
  it('非 Windows 或没有 LOCALAPPDATA → undefined（跳到 PATH 层）', () => {
    expect(controlDesktopEnginePath({ platform: 'linux', env: {} })).toBeUndefined()
    expect(controlDesktopEnginePath({ platform: 'win32', env: {} })).toBeUndefined()
  })
})
