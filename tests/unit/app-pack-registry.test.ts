import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareSemver, decideEngineTarget, latestEngineVersion, latestPublishedPack, packReleaseAssets,
  packReleaseAvailable, parsePackReleases, planUpgradeRun,
} from '../../src/core/app-pack-registry.js'

const asJson = (v: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(v) }) as unknown as Response

function release(tag: string, assets: string[]) {
  return { tag_name: tag, assets: assets.map((name) => ({ name })) }
}

const full = (v: string) => release(`ocrc-openchamber-pack-${v}`, packReleaseAssets(v))

describe('parsePackReleases (pure parsing of the newest channel release)', () => {
  it('the asset list matches the real published naming (regression: the per-tier json carries no .tar.gz suffix)', () => {
    // Asset names copied verbatim from the published ocrc-openchamber-pack-2.5.1
    // release: deriving the expectation from packReleaseAssets itself would make the
    // check self-validating and blind to a naming regression.
    expect(packReleaseAssets('2.5.1')).toEqual([
      'ocrc-openchamber-pack-2.5.1-linux-x64-modern.tar.gz',
      'ocrc-openchamber-pack-2.5.1-linux-x64-modern.tar.gz.sha512',
      'ocrc-openchamber-pack-2.5.1-linux-x64-modern.json',
      'ocrc-openchamber-pack-2.5.1-linux-x64-legacy-glibc217.tar.gz',
      'ocrc-openchamber-pack-2.5.1-linux-x64-legacy-glibc217.tar.gz.sha512',
      'ocrc-openchamber-pack-2.5.1-linux-x64-legacy-glibc217.json',
      'ocrc-openchamber-pack-manifest.json',
    ])
  })

  it('picks the highest semver and stays stable on unordered input', () => {
    const out = parsePackReleases([full('2.5.0'), full('2.3.3'), full('2.4.0')])
    expect(out.map((p) => p.version)).toEqual(['2.3.3', '2.4.0', '2.5.0'])
  })

  it('a release missing any of its seven assets does not count as installable (the detect gate applies the same criterion)', () => {
    const incomplete = release('ocrc-openchamber-pack-9.9.9', packReleaseAssets('9.9.9').slice(1))
    const out = parsePackReleases([incomplete, full('2.5.0')])
    expect(out.map((p) => p.version)).toEqual(['2.5.0'])
  })

  it('non-pack releases are ignored entirely (extension zip, latest tag, legacy naming)', () => {
    const out = parsePackReleases([
      release('ocrc-0.9.4', ['ocrc.zip']),
      release('ocrc-latest', ['ocrc.zip']),
      release('ocrc-remote-pack-2.3.3', ['whatever']),
      release('ocrc-openchamber-pack-2.5.1-rc1', packReleaseAssets('2.5.1')), // not a pure semver tag
      full('2.5.1'),
    ])
    expect(out.map((p) => p.version)).toEqual(['2.5.1'])
  })

  it('garbage input returns an empty array instead of throwing', () => {
    expect(parsePackReleases(undefined)).toEqual([])
    expect(parsePackReleases('nope')).toEqual([])
    expect(parsePackReleases([null, 3, {}])).toEqual([])
  })
})

describe('compareSemver', () => {
  it('major/minor/patch compared segment by segment', () => {
    expect(compareSemver('2.3.3', '2.4.0')).toBe(-1)
    expect(compareSemver('2.10.0', '2.9.9')).toBe(1)
    expect(compareSemver('2.5.0', '2.5.0')).toBe(0)
  })

  it('a prerelease sorts below its stable release (a NaN-coercing implementation used to rank -beta higher)', () => {
    expect(compareSemver('1.0.0-beta', '1.0.0')).toBe(-1)
    expect(compareSemver('1.0.0', '1.0.0-beta')).toBe(1)
    expect(compareSemver('1.0.0-beta', '1.0.0-beta')).toBe(0)
    // 1.0.0-x with all-zero numeric segments must not get reordered by NaN coercion either
    expect(compareSemver('0.0.0-rc', '0.0.0')).toBe(-1)
  })

  it('prerelease identifiers compared pairwise: numerics by value, numerics < non-numerics, fewer identifiers sort lower', () => {
    expect(compareSemver('2.0.0-rc.2', '2.0.0-rc.10')).toBe(-1)
    expect(compareSemver('1.0.0-alpha', '1.0.0-beta')).toBe(-1)
    expect(compareSemver('1.0.0-1', '1.0.0-alpha')).toBe(-1)
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
    expect(compareSemver('1.0.0+build.5', '1.0.0')).toBe(0)
  })
})

describe('latestPublishedPack (channel discovery and caching)', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('success: returns the highest version', async () => {
    const fetchImpl = vi.fn(async () => asJson([full('2.5.0'), full('2.4.0')]))
    const r = await latestPublishedPack({ fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r).toEqual({ ok: true, pack: { version: '2.5.0', tag: 'ocrc-openchamber-pack-2.5.0' } })
  })

  it('HTTP failure and an empty channel are honest errors — no version guessing', async () => {
    const http500 = vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response)
    expect((await latestPublishedPack({ fetchImpl: http500 as unknown as typeof fetch })).ok).toBe(false)
    const empty = vi.fn(async () => asJson([release('ocrc-0.9.4', ['ocrc.zip'])]))
    const r = await latestPublishedPack({ fetchImpl: empty as unknown as typeof fetch })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('no complete ocrc-openchamber-pack')
  })

  it('OCRC_PACK_API_BASE can point elsewhere (offline mirror / corporate proxy)', async () => {
    vi.stubEnv('OCRC_PACK_API_BASE', 'https://mirror.example.com/api/')
    const fetchImpl = vi.fn(async (url: unknown) => asJson([full('2.5.0')]))
    await latestPublishedPack({ fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://mirror.example.com/api/releases?per_page=100')
  })
})

describe('packReleaseAvailable (the honest gate before an upgrade)', () => {
  it('any tier of the version present under OCRC_PACK_DIR counts as available (offline mirror)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-packdir-'))
    writeFileSync(join(dir, 'ocrc-openchamber-pack-2.5.0-linux-x64-modern.tar.gz'), 'x')
    expect(await packReleaseAvailable('2.5.0', { packDir: dir })).toBe(true)
  })

  it('any tier in the manifest counts as available; a 404 means unavailable ("the pack is not published yet")', async () => {
    const ok = vi.fn(async (url: unknown) => asJson({
      tiers: { modern: { asset: 'ocrc-openchamber-pack-2.5.0-linux-x64-modern.tar.gz', sha512Base64: 'x' } },
    }))
    expect(await packReleaseAvailable('2.5.0', { fetchImpl: ok as unknown as typeof fetch })).toBe(true)
    const missing = vi.fn(async () => ({ ok: false, status: 404 }) as unknown as Response)
    expect(await packReleaseAvailable('9.9.9', { fetchImpl: missing as unknown as typeof fetch })).toBe(false)
  })
})

describe('latestEngineVersion (the newest engine channel version)', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('success: reads dist-tags.latest and strips the prerelease suffix', async () => {
    const fetchImpl = vi.fn(async () => asJson({ 'dist-tags': { latest: '2.1.4-beta.3' } }))
    const r = await latestEngineVersion({ fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r).toEqual({ ok: true, version: '2.1.4' })
  })

  it('the URL targets @opencode/cli-<target> (the same package bin-cache installs)', async () => {
    const fetchImpl = vi.fn(async (_url: unknown) => asJson({ 'dist-tags': { latest: '2.1.4' } }))
    await latestEngineVersion({ fetchImpl: fetchImpl as unknown as typeof fetch, npmTarget: 'linux-arm64' })
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain(encodeURIComponent('@opencode/cli-linux-arm64'))
  })

  it('a missing dist-tags.latest is an honest error — no version guessing', async () => {
    const fetchImpl = vi.fn(async () => asJson({ versions: {} }))
    const r = await latestEngineVersion({ fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('latest')
  })

  it('HTTP failure / a garbage latest fail honestly as well', async () => {
    const http500 = vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response)
    expect((await latestEngineVersion({ fetchImpl: http500 as unknown as typeof fetch })).ok).toBe(false)
    const garbage = vi.fn(async () => asJson({ 'dist-tags': { latest: 'not-a-version' } }))
    expect((await latestEngineVersion({ fetchImpl: garbage as unknown as typeof fetch })).ok).toBe(false)
  })

  it('OCRC_NPM_REGISTRY can point at a private mirror; a trailing slash is tolerated', async () => {
    vi.stubEnv('OCRC_NPM_REGISTRY', 'https://npm.example.net/')
    const fetchImpl = vi.fn(async (_url: unknown) => asJson({ 'dist-tags': { latest: '2.1.4' } }))
    await latestEngineVersion({ fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(`https://npm.example.net/${encodeURIComponent('@opencode/cli-linux-x64')}`)
    vi.unstubAllEnvs()
  })
})

describe('decideEngineTarget (upgrade-only, never a downgrade)', () => {
  it('picks max(installed, channel latest)', () => {
    expect(decideEngineTarget({ current: '2.0.32', latest: '2.1.4' })).toBe('2.1.4')
    expect(decideEngineTarget({ current: '2.2.0', latest: '2.1.4' })).toBe('2.2.0')
  })

  it('channel probe failure (no latest) → keep the installed version', () => {
    expect(decideEngineTarget({ current: '2.0.32' })).toBe('2.0.32')
  })

  it('garbage inputs are ignored; all-garbage returns undefined (the caller must not act on it)', () => {
    expect(decideEngineTarget({ current: 'v2.x', latest: 'garbage' })).toBeUndefined()
    expect(decideEngineTarget({})).toBeUndefined()
    expect(decideEngineTarget({ current: '2.1.4', latest: 'junk' })).toBe('2.1.4')
  })
})

describe('planUpgradeRun (app decision × engine-follow orchestration)', () => {
  const base = { enginePin: '2.1.4' }

  it('regression: an app no-op must not short-circuit engine following — app already at channel latest, engine behind → engine-only', () => {
    // Real-machine scenario: the app at 2.5.1 is already the channel latest, the engine at
    // 2.0.32 was blocked by the 2.5.1 gate, and the old upgrade returned "already on this
    // version" early — the engine never caught up.
    const run = planUpgradeRun({
      decision: { action: 'noop', to: '2.5.1', detail: 'already on this version: 2.5.1' },
      engineCurrent: '2.0.32',
      engineLatest: '2.1.4',
      ...base,
    })
    expect(run).toEqual({ kind: 'engine-only', to: '2.5.1', engineTo: '2.1.4' })
  })

  it('app and engine both already at channel latest → pure noop (no reinstall noise)', () => {
    const run = planUpgradeRun({
      decision: { action: 'noop', to: '2.5.1', detail: 'already on this version: 2.5.1' },
      engineCurrent: '2.1.4',
      engineLatest: '2.1.4',
      ...base,
    })
    expect(run.kind).toBe('noop')
  })

  it('app upgrade with the engine behind → app+engine (one apply carrying both targets)', () => {
    const run = planUpgradeRun({
      decision: { action: 'upgrade', to: '2.5.1' },
      engineCurrent: '2.0.32',
      engineLatest: '2.1.4',
      ...base,
    })
    expect(run).toEqual({ kind: 'app+engine', to: '2.5.1', engineTo: '2.1.4' })
  })

  it('app upgrade with the engine already latest / channel unreachable → upgrade the app only, engine stays as-is', () => {
    expect(planUpgradeRun({ decision: { action: 'upgrade', to: '2.5.1' }, engineCurrent: '2.1.4', engineLatest: '2.1.4', ...base }).kind).toBe('app')
    // engine channel probe failed: engineTo falls back to the installed pin → equals current → engine untouched
    expect(planUpgradeRun({ decision: { action: 'upgrade', to: '2.5.1' }, engineCurrent: '2.0.32', ...base }).kind).toBe('app')
  })

  it('refuse vetoes everything (nothing written when the channel is unreachable; the engine is not touched either)', () => {
    const run = planUpgradeRun({
      decision: { action: 'refuse', to: '2.3.3', detail: 'latest channel pack not found' },
      engineCurrent: '2.0.32',
      engineLatest: '2.1.4',
      ...base,
    })
    expect(run).toEqual({ kind: 'refuse', to: '2.3.3', detail: 'latest channel pack not found' })
  })

  it('a machine with no engine installed (engineCurrent empty): even an app no-op installs the engine at the effective pin', () => {
    const run = planUpgradeRun({
      decision: { action: 'noop', to: '2.5.1', detail: 'already on this version: 2.5.1' },
      engineLatest: '2.1.4',
      ...base,
    })
    expect(run).toEqual({ kind: 'engine-only', to: '2.5.1', engineTo: '2.1.4' })
  })

  it('the channel is older than installed (registry rollback) → upgrade-only keeps the installed engine', () => {
    const run = planUpgradeRun({
      decision: { action: 'upgrade', to: '2.5.1' },
      engineCurrent: '2.2.0',
      engineLatest: '2.1.4',
      ...base,
    })
    expect(run.kind).toBe('app')
  })
})
