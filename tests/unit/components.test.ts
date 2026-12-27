import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildArtifactProbeCommand, buildArtifactPushScript, buildComponentUnpackScript,
  buildExtensionInstallScript, componentDirName, fetchNpmSpec, mergePeerPluginEntries, nameOf, npmPackInvocation, parseComponentManifest, pluginEntryFor,
  prepareComponent, readManifestFromDir, readManifestFromTarball, resolveComponentSources, sourcesFromPlugins,
} from '../../src/core/components.js'

const base = {
  schema: 1,
  name: 'demo-component',
  version: '0.1.2',
  enginePlugin: { spec: '@example/demo@0.1.2', kind: 'package' as const },
}

describe('provision.json', () => {
  it('accepts the documented shape', () => {
    const m = parseComponentManifest({
      ...base,
      artifacts: [{
        id: 'bifrost', version: '2.3.0', url: 'https://example.test/bifrost', sha256: 'a'.repeat(64),
        size: 10, dest: '~/.demo-component/proxy/bifrost-http', mode: '0755',
      }],
      extension: { apiVersion: 1, id: 'demo-component', zip: 'https://example.test/demo-component.zip', capabilities: ['sessions'] },
      verify: [
        { kind: 'file', path: '~/.demo-component/proxy/bifrost-http', mode: '0755' },
        { kind: 'engine-plugin-loaded', spec: '@example/demo' },
        { kind: 'guest-installed', id: 'demo-component' },
      ],
    })
    expect(m.name).toBe('demo-component')
    expect(m.artifacts?.[0]?.dest).toBe('~/.demo-component/proxy/bifrost-http')
    expect(m.verify).toHaveLength(3)
  })

  it('rejects a wrong schema, a malformed digest and a non-zip extension', () => {
    expect(() => parseComponentManifest({ ...base, schema: 2 })).toThrow(/schema/)
    expect(() => parseComponentManifest({
      ...base,
      artifacts: [{ id: 'x', version: '1', url: 'https://e/x', sha256: 'nope', dest: '~/x' }],
    })).toThrow(/sha256/)
    expect(() => parseComponentManifest({
      ...base,
      extension: { apiVersion: 1, id: 'x', zip: 'https://e/x.tar.gz' },
    })).toThrow(/\.zip/)
  })

  it('requires an absolute or ~/ artifact destination (a relative path would land in cwd)', () => {
    expect(() => parseComponentManifest({
      ...base,
      artifacts: [{ id: 'x', version: '1', url: 'https://e/x', sha256: 'a'.repeat(64), dest: 'x' }],
    })).toThrow(/dest/)
  })
})

describe('plugin entry', () => {
  it('uses the package spec online and the installed directory offline', () => {
    const pkg = parseComponentManifest(base)
    expect(pluginEntryFor(pkg, '/home/user')).toBe('@example/demo@0.1.2')
    const dir = parseComponentManifest({ ...base, enginePlugin: { ...base.enginePlugin, kind: 'directory' } })
    expect(pluginEntryFor(dir, '/home/user')).toBe('/home/user/.ocrc/components/demo-component/package')
    // ocrc's own install always uses the directory it pushed, even when the
    // manifest's preferred shape is a registry package.
    expect(pluginEntryFor(pkg, '/home/user', 'directory')).toBe('/home/user/.ocrc/components/demo-component/package')
  })

  it('returns undefined for a component with no engine plugin', () => {
    expect(pluginEntryFor(parseComponentManifest({ schema: 1, name: 'x', version: '1' }), '/home/user')).toBeUndefined()
  })
})

describe('remote scripts', () => {
  it('unpack keeps the previous tree as .ocrc-bak', () => {
    const script = buildComponentUnpackScript(parseComponentManifest(base), 'demo-component-0.1.2.tgz')
    expect(script).toContain('mv "$D" "$D.bak"')
    expect(script).toContain('tar xzf "$T" -C "$D.next"')
    expect(script.indexOf('mv "$D" "$D.bak"')).toBeLessThan(script.indexOf('mv "$D.next" "$D"'))
  })

  it('artifact push verifies the digest before and after the move', () => {
    const sha = 'b'.repeat(64)
    const script = buildArtifactPushScript('~/.demo-component/proxy/bifrost-http', sha, '0755')
    expect(script).toContain('$HOME/.demo-component/proxy/bifrost-http') // ~ expanded inside the remote shell
    expect(script.match(new RegExp(sha, 'g'))).toHaveLength(2)
    expect(script.indexOf('sha256sum -c')).toBeLessThan(script.indexOf('mv "$F.part" "$F"'))
    expect(script).toContain('chmod 0755')
    expect(script).toContain('.ocrc-bak')
  })

  it('artifact probe reports MISSING rather than failing', () => {
    expect(buildArtifactProbeCommand('~/.demo-component/proxy/bifrost-http')).toContain('echo MISSING')
  })

  it('extension install logs in, then posts path + grants exactly the declared capabilities', () => {
    const script = buildExtensionInstallScript({ port: 2610, zipPath: '/home/user/.ocrc/components/demo-component/demo-component.zip', id: 'demo-component', capabilities: ['sessions', 'filesystem'] })
    expect(script).toContain('/auth/session')
    expect(script).toContain('/home/user/.ocrc/components/demo-component/demo-component.zip')
    expect(script).toContain('"granted":["sessions","filesystem"]')
    expect(script).toContain('grep -q \'"id":"demo-component"\'')
  })
})

// ── Component sources = the control side's opencode.json(c) `plugins` array ─────
// ── Component sources = the control side's opencode.json(c) `plugins` array ─────
// The fixture directories exercise the two-step classification: step one is the
// syntactic pass (sourcesFromPlugins, offline), step two the fetch-time decision
// (resolveComponentSources: A carries a package / B syncs the entry only /
// D fetch failed). The package-carrying and cache tests point OCRC_HOME into
// the fixture — the npm registry is never really contacted (a npm-spec string
// used as a "no provision.json" fixture would hit the network for real; class
// B is made offline via a pre-seeded cache tgz).

function writeComponentDir(dir: string, manifest: Record<string, unknown> | null, pkg?: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true })
  if (manifest !== null) writeFileSync(join(dir, 'provision.json'), JSON.stringify(manifest))
  if (pkg !== undefined) writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
}

/** A tgz in npm pack layout: the staging tree sits under a package/ prefix. */
function packStaging(staging: Record<string, string>, out: string): string {
  const work = mkdtempSync(join(tmpdir(), 'ocrc-comp-stage-'))
  for (const [rel, content] of Object.entries(staging)) {
    const abs = join(work, 'package', rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  const tar = process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  execFileSync(tar, ['-czf', out, '-C', work, 'package'])
  rmSync(work, { recursive: true, force: true })
  return out
}

describe('component sources from the control config', () => {
  let root: string
  let configDir: string
  const savedHome = process.env.OCRC_HOME

  const writeConfig = (files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(configDir, name), content)
  }
  const resolve = async (extra: Record<string, unknown> = {}) =>
    resolveComponentSources({ componentsFromConfig: true, configDir, ...extra })
  // A fresh OCRC_HOME per case: fetch-time cache writes land inside the fixture.
  const fresh = (): void => {
    root = mkdtempSync(join(tmpdir(), 'ocrc-comp-src-'))
    configDir = join(root, 'config')
    mkdirSync(configDir, { recursive: true })
    process.env.OCRC_HOME = mkdtempSync(join(tmpdir(), 'ocrc-comp-home-'))
  }
  const restore = (): void => {
    if (savedHome === undefined) delete process.env.OCRC_HOME
    else process.env.OCRC_HOME = savedHome
  }

  it('two directory entries with provision.json: two sources in the list, order preserved', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./comp-a', './comp-b'] }) })
      writeComponentDir(join(configDir, 'comp-a'), { schema: 1, name: 'demo-component', version: '0.5.0', enginePlugin: { spec: '@example/demo@0.5.0', kind: 'package' } }, { name: 'demo-component', version: '0.5.0' })
      writeComponentDir(join(configDir, 'comp-b'), { schema: 1, name: 'widget', version: '1.0.0', enginePlugin: { spec: '@acme/widget@1.0.0', kind: 'package' } }, { name: 'widget', version: '1.0.0' })
      const r = await resolve()
      expect(r.components.map((c) => c.prepared.manifest.name)).toEqual(['demo-component', 'widget'])
      expect(r.components.map((c) => c.sourceKind)).toEqual(['directory', 'directory'])
      expect(r.failures).toHaveLength(0)
    } finally { restore() }
  })

  it('a directory fixture with package.json but no provision.json: not fatal, left out of the source list, the note quotes the entry verbatim', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./no-prov'] }) })
      writeComponentDir(join(configDir, 'no-prov'), null, { name: 'no-prov', version: '1.0.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.components).toHaveLength(0)
      expect(r.excludedLocal).toContain('./no-prov')
      expect(r.notes.join('\n')).toContain('./no-prov')
      expect(r.failures).toHaveLength(0)
    } finally { restore() }
  })

  it('a component outside our scope: exactly one directory entry', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./widget'] }) })
      writeComponentDir(join(configDir, 'widget'), { schema: 1, name: 'widget', version: '1.0.0', enginePlugin: { spec: '@acme/widget@1.0.0', kind: 'package' } }, { name: 'widget', version: '1.0.0' })
      const r = await resolve()
      expect(r.components).toHaveLength(1)
      expect(r.names).toEqual(['widget'])
      expect(pluginEntryFor(r.components[0]!.prepared.manifest, '/home/u', 'directory')).toBe('/home/u/.ocrc/components/widget/package')
    } finally { restore() }
  })

  it('nameOf same-package decision and negatives: demo-component-tools / @other/demo are not the same package as demo-component and are not deleted', () => {
    expect(nameOf('@example/demo@0.5.0')).toBe('@example/demo')
    expect(nameOf('demo-component@1.0.0')).toBe('demo-component')
    expect(nameOf('/home/u/.ocrc/components/demo-component/package')).toBe('demo-component')
    expect(nameOf('demo-component-tools@1.0.0')).toBe('demo-component-tools')
    expect(nameOf('@other/demo@1.0.0')).toBe('@other/demo')
    expect(nameOf('-example-memory')).toBeNull()
    expect(nameOf('https://example.com/x.git')).toBeNull()
    // Merge-side negative: mergePeerPluginEntries deletes "our stale entry with no
    // new entry" — a too-wide same-package predicate would delete the peer user's
    // own plugins.
    const stale = (pkg: string) => ['demo-component', '@example/demo'].includes(nameOf(pkg) ?? '')
    const { merged } = mergePeerPluginEntries(
      ['demo-component-tools@1.0.0', '@other/demo@1.0.0', '/home/u/.ocrc/components/demo-component/package'],
      ['/home/u/.ocrc/components/demo-component/package'],
      stale,
    )
    expect(merged).toEqual(['demo-component-tools@1.0.0', '@other/demo@1.0.0', '/home/u/.ocrc/components/demo-component/package'])
  })

  it('componentDirName: only the directory-entry shape yields the component name (the name source for a bare sync)', () => {
    expect(componentDirName('/home/u/.ocrc/components/demo-component/package')).toBe('demo-component')
    expect(componentDirName(' /home/u/.ocrc/components/example-memory/package/ ')).toBe('example-memory')
    // npm strings, URLs and local paths are not evidence that the peer has such
    // a component directory.
    expect(componentDirName('@example/demo@0.5.0')).toBeNull()
    expect(componentDirName('demo-component@1.0.0')).toBeNull()
    expect(componentDirName('https://example.com/x.git')).toBeNull()
    expect(componentDirName('./demo-component/package')).toBeNull()
    expect(componentDirName('/home/u/.ocrc/components/demo-component/package/package.json')).toBeNull()
    // nameOf's directory branch delegates to the same function.
    expect(nameOf('/home/u/.ocrc/components/demo-component/package/')).toBe('demo-component')
  })

  it('no plugins section: empty lists', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ model: 'x' }) })
      const r = await resolve()
      expect(r.components).toHaveLength(0)
      expect(r.syncEntries).toHaveLength(0)
      expect(r.excludedLocal).toHaveLength(0)
    } finally { restore() }
  })

  it('broken jsonc: strict throws naming the layer; syncOnly only notes it and does not kill the whole operation', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.jsonc': '{ "plugins": [ BAD' })
      await expect(resolve()).rejects.toThrow(/opencode\.jsonc/)
      const r = await resolve({ syncOnly: true })
      expect(r.notes.join('\n')).toContain('opencode.jsonc')
      expect(r.components).toHaveLength(0)
    } finally { restore() }
  })

  it('no config layer at all: strict throws naming it, syncOnly notes that no components were carried', async () => {
    fresh()
    try {
      const empty = join(root, 'empty')
      mkdirSync(empty, { recursive: true })
      await expect(resolveComponentSources({ componentsFromConfig: true, configDir: empty })).rejects.toThrow(/no opencode\.json\/jsonc/)
      const r = await resolveComponentSources({ componentsFromConfig: true, configDir: empty, syncOnly: true })
      expect(r.notes.join('\n')).toContain('no component sources carried')
    } finally { restore() }
  })

  it('local path missing or without provision.json (object entries included): nothing written to the peer, a note is emitted', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./gone', { package: './no-prov', options: { a: 1 } }] }) })
      writeComponentDir(join(configDir, 'no-prov'), null, { name: 'no-prov', version: '1.0.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.excludedLocal).toEqual(['./gone', { package: './no-prov', options: { a: 1 } }])
      expect(r.notes.join('\n')).toContain('local path does not exist')
      expect(r.notes.join('\n')).toContain('the remote machine has no such path')
      expect(r.syncEntries).toHaveLength(0)
    } finally { restore() }
  })

  it('one package-carrying source plus one entry-only npm spec (entry served from a pre-seeded cache tgz, offline): only the former installs', async () => {
    fresh()
    try {
      const cache = join(process.env.OCRC_HOME!, 'component-cache')
      mkdirSync(cache, { recursive: true })
      packStaging({ 'package.json': JSON.stringify({ name: 'plain', version: '1.0.0' }) }, join(cache, 'plain-1.0.0.tgz'))
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./comp-a', '@ocrc-test/plain@1.0.0'] }) })
      writeComponentDir(join(configDir, 'comp-a'), { schema: 1, name: 'demo-component', version: '0.5.0', enginePlugin: { spec: '@example/demo@0.5.0', kind: 'package' } }, { name: 'demo-component', version: '0.5.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.components.map((c) => c.prepared.manifest.name)).toEqual(['demo-component'])
      expect(r.syncEntries).toEqual(['@ocrc-test/plain@1.0.0'])
      expect(r.notes.join('\n')).toContain('synced the entry only, no package')
    } finally { restore() }
  })

  it('fetch failure (corrupt tgz) must not be judged entry-only: strict throws naming the index and the entry, syncOnly collects and excludes it', async () => {
    fresh()
    try {
      writeFileSync(join(configDir, 'broken.tgz'), 'not a tarball at all')
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./broken.tgz'] }) })
      await expect(resolve()).rejects.toThrow(/entry 1 /)
      await expect(resolve()).rejects.toThrow(/broken\.tgz/)
      const r = await resolve({ syncOnly: true })
      expect(r.failures).toHaveLength(1)
      expect(r.syncEntries).toHaveLength(0)
      expect(r.excludedLocal).toContain('./broken.tgz')
      expect(r.notes.join('\n')).toContain('failed to fetch')
    } finally { restore() }
  })

  it('explicit --component source paths are unaffected: a missing provision.json still hard-fails, a good source resolves as usual', async () => {
    fresh()
    try {
      const empty = join(root, 'empty-comp')
      mkdirSync(empty, { recursive: true })
      await expect(resolveComponentSources({ components: [empty] })).rejects.toThrow(/provision\.json/)
      const good = join(configDir, 'good-comp')
      writeComponentDir(good, { schema: 1, name: 'demo-component', version: '0.5.0', enginePlugin: { spec: '@example/demo@0.5.0', kind: 'package' } }, { name: 'demo-component', version: '0.5.0' })
      const r = await resolveComponentSources({ components: [good] })
      expect(r.components).toHaveLength(1)
      expect(r.components[0]!.explicit).toBe(true)
      expect(r.names).toEqual(['demo-component'])
    } finally { restore() }
  })

  it('exact-version npm spec short-circuits to the cache: the pre-seeded tarball is used directly (offline, no pack)', async () => {
    fresh()
    try {
      const cache = join(process.env.OCRC_HOME!, 'component-cache')
      mkdirSync(cache, { recursive: true })
      const cached = packStaging({
        'provision.json': JSON.stringify({ schema: 1, name: 'cached-comp', version: '9.9.9', enginePlugin: { spec: '@ocrc-test/cached-comp@9.9.9', kind: 'package' } }),
        'package.json': JSON.stringify({ name: '@ocrc-test/cached-comp', version: '9.9.9' }),
      }, join(cache, 'cached-comp-9.9.9.tgz'))
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['@ocrc-test/cached-comp@9.9.9'] }) })
      const r = await resolve({ syncOnly: true })
      expect(r.components).toHaveLength(1)
      expect(r.components[0]!.sourceKind).toBe('npm')
      expect(r.components[0]!.prepared.tarball).toBe(cached)
      expect(r.components[0]!.prepared.manifest.name).toBe('cached-comp')
    } finally { restore() }
  })

  it('object entries {package, options}: classified by package, options travel with the entry, no longer dropped', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: [{ package: './comp-a', options: { agents: { hideBuiltins: false } } }] }) })
      writeComponentDir(join(configDir, 'comp-a'), {
        schema: 1, name: 'demo-component', version: '0.5.0',
        enginePlugin: { spec: '@example/demo@0.5.0', kind: 'package' },
        pluginOptions: { agents: { hideBuiltins: true } },
      }, { name: 'demo-component', version: '0.5.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.components).toHaveLength(1)
      expect(r.components[0]!.options).toEqual({ agents: { hideBuiltins: false } })
      // Pass-through / URL object entries are kept verbatim (options travel with the entry).
      expect(sourcesFromPlugins([{ package: 'git+https://x/y.git', options: { z: 1 } }], { configDir }).keep)
        .toEqual([{ package: 'git+https://x/y.git', options: { z: 1 } }])
    } finally { restore() }
  })

  it('plugins present in both layers: the jsonc wins (leaf level overrides) and the note says so explicitly', async () => {
    fresh()
    try {
      writeConfig({
        'opencode.json': JSON.stringify({ plugins: ['./comp-a'] }),
        'opencode.jsonc': JSON.stringify({ plugins: ['./comp-b'] }),
      })
      writeComponentDir(join(configDir, 'comp-a'), { schema: 1, name: 'demo-component', version: '0.5.0', enginePlugin: { spec: '@example/demo@0.5.0', kind: 'package' } }, { name: 'demo-component', version: '0.5.0' })
      writeComponentDir(join(configDir, 'comp-b'), { schema: 1, name: 'widget', version: '1.0.0', enginePlugin: { spec: '@acme/widget@1.0.0', kind: 'package' } }, { name: 'widget', version: '1.0.0' })
      const r = await resolve()
      expect(r.components.map((c) => c.prepared.manifest.name)).toEqual(['widget'])
      expect(r.notes.join('\n')).toContain('declare plugins')
    } finally { restore() }
  })
})


describe('manifest version authority', () => {
  // provision.json can lag the package it ships in (contract drift): the
  // manifest claims 0.2.8 while the pushed tree is 0.2.9 — logs and cache names
  // would quote the stale version and installs get repeated pointlessly.
  // package.json is npm's version authority.
  it('takes the version from package.json when the contract drifted (directory)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-ver-dir-'))
    try {
      writeFileSync(join(dir, 'provision.json'), JSON.stringify({ ...base, version: '0.2.8' }))
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-component', version: '0.2.9' }))
      expect(readManifestFromDir(dir).version).toBe('0.2.9')
      // without a package.json the contract version stands (older components / bare directories)
      rmSync(join(dir, 'package.json'))
      expect(readManifestFromDir(dir).version).toBe('0.2.8')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('takes the version from package.json when the contract drifted (tarball)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ocrc-ver-tar-'))
    try {
      const staging = join(work, 'stage')
      const pkgDir = join(staging, 'package')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'provision.json'), JSON.stringify({ ...base, version: '0.2.8' }))
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'demo-component', version: '0.2.9' }))
      const tar = process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar'
      const { execFileSync } = await import('node:child_process')
      const tarball = join(work, 'packed.tgz')
      execFileSync(tar, ['-czf', tarball, '-C', staging, 'package'])
      expect(readManifestFromTarball(tarball).version).toBe('0.2.9')
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })
})

describe('peer plugin entries (0.2.11)', () => {
  const STALE = (pkg: string) => pkg.includes('/.ocrc/components/demo-component/')

  it('upgrades our string entry to an object entry with options (and back)', () => {
    const current = ['/home/u/.ocrc/components/demo-component/package', '/home/u/.ocrc/components/example-memory/package']
    const { merged, changed } = mergePeerPluginEntries(
      current,
      [{ package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: false } } }, '/home/u/.ocrc/components/example-memory/package'],
      STALE,
    )
    expect(changed).toBe(true)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toEqual({ package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: false } } })
    expect(merged[1]).toBe('/home/u/.ocrc/components/example-memory/package')

    // idempotent: running it again changes nothing
    const again = mergePeerPluginEntries(merged, [{ package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: false } } }, '/home/u/.ocrc/components/example-memory/package'], STALE)
    expect(again.changed).toBe(false)
    expect(again.merged).toEqual(merged)
  })

  it('never touches foreign entries, and replaces stale object entries with new options', () => {
    const foreign = [{ package: 'oh-my-openagent', options: { a: 1 } }, 'some-npm-spec']
    const { merged, changed } = mergePeerPluginEntries(
      [...foreign, { package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: true } } }],
      [{ package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: false } } }],
      STALE,
    )
    expect(changed).toBe(true)
    expect(merged).toEqual([...foreign, { package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: false } } }])
  })

  it('keeps peer-only options (deployment facts like gate.port) when the contract only carries package defaults', () => {
    // A peer-side entry can carry deployment facts (a gate port like 18080)
    // that the contract's pluginOptions never carries. Replacing the whole
    // options object would reset that port to the default 8080 — the gate would
    // listen on 8080 while providers.demo-component.baseURL still points at the
    // configured port, breaking the proxy wiring.
    const peer = {
      package: '/home/u/.ocrc/components/demo-component/package',
      options: { gate: { enabled: true, port: 18080 }, agents: { hideBuiltins: true } },
    }
    const { merged, changed } = mergePeerPluginEntries(
      [peer],
      [{ package: '/home/u/.ocrc/components/demo-component/package', options: { agents: { hideBuiltins: false } } }],
      STALE,
    )
    expect(changed).toBe(true)
    expect(merged).toEqual([
      { package: '/home/u/.ocrc/components/demo-component/package', options: { gate: { enabled: true, port: 18080 }, agents: { hideBuiltins: false } } },
    ])
  })

  it('parses pluginOptions from the contract and requires it to be an object', () => {
    const m = parseComponentManifest({ schema: 1, name: 'x', version: '1', enginePlugin: { spec: 'x@1', kind: 'package' }, pluginOptions: { agents: { hideBuiltins: false } } })
    expect(m.pluginOptions).toEqual({ agents: { hideBuiltins: false } })
    expect(() => parseComponentManifest({ schema: 1, name: 'x', version: '1', pluginOptions: ['nope'] })).toThrow(/pluginOptions/)
  })
})

describe('prepareComponent', () => {
  const manifestJson = JSON.stringify(base)

  it('keeps the caller\'s own tarball and deletes the packed one (temporary tracking)', async () => {
    const ocrcHome = mkdtempSync(join(tmpdir(), 'ocrc-comp-home-'))
    const saved = process.env.OCRC_HOME
    process.env.OCRC_HOME = ocrcHome
    const work = mkdtempSync(join(tmpdir(), 'ocrc-comp-work-'))
    // A directory input (provision.json at its root)…
    const dirInput = join(work, 'comp')
    mkdirSync(dirInput, { recursive: true })
    writeFileSync(join(dirInput, 'provision.json'), manifestJson)
    // …and an equivalent user tarball, laid out exactly like `npm pack` and
    // packDirectory both do it: a staging dir with `package/` holding the tree.
    const tar = process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
    const { execFileSync } = await import('node:child_process')
    const staging = join(work, 'stage')
    const pkgDir = join(staging, 'package')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'provision.json'), manifestJson)
    const userTarball = join(work, 'mine.tgz')
    execFileSync(tar, ['-czf', userTarball, '-C', staging, 'package'])
    try {
      // A directory input is packed (the pack is temporary — deleted), the
      // caller's directory stays.
      const fromDir = await prepareComponent(dirInput)
      expect(fromDir.manifest.name).toBe('demo-component')
      expect(fromDir.directory).toBe(dirInput)
      expect(existsSync(dirInput)).toBe(true)

      // A user tarball input: the file survives preparation (it is the
      // caller's, not ours to clean up).
      const fromTarball = await prepareComponent(userTarball)
      expect(fromTarball.manifest.version).toBe(base.version)
      expect(existsSync(userTarball)).toBe(true)

      // Both land in the cache under the manifest's name+version.
      const cached = join(ocrcHome, 'component-cache', `demo-component-${base.version}.tgz`)
      expect(existsSync(cached)).toBe(true)
      expect(fromDir.tarball).toBe(cached)
      expect(fromTarball.tarball).toBe(cached)
      expect(fromTarball.sha256).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      process.env.OCRC_HOME = saved
      rmSync(ocrcHome, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('rejects a directory without provision.json and a tarball without package/provision.json', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'ocrc-comp-empty-'))
    try {
      await expect(prepareComponent(empty)).rejects.toThrow(/provision\.json/)
      const junk = join(empty, 'junk.tgz')
      writeFileSync(junk, 'not a tarball')
      await expect(prepareComponent(junk)).rejects.toThrow(/provision\.json/)
      expect(existsSync(junk)).toBe(true)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

describe('npmPackInvocation (the argv-only npm pack invocation shape)', () => {
  it('win32 runs node <npm-cli.js> pack <spec> — argv passed straight through, no shell', () => {
    const inv = npmPackInvocation('@x/y@1.2.3', 'win32', 'C:/node/node.exe', 'C:/node/node_modules/npm/bin/npm-cli.js')
    expect(inv).toEqual({
      command: 'C:/node/node.exe',
      args: ['C:/node/node_modules/npm/bin/npm-cli.js', 'pack', '@x/y@1.2.3'],
    })
  })

  it('posix runs npm directly, arguments via argv', () => {
    expect(npmPackInvocation('@x/y@1.2.3', 'linux', '/usr/bin/node')).toEqual({ command: 'npm', args: ['pack', '@x/y@1.2.3'] })
  })

  it('a spec starting with "-" or an empty spec is rejected (npm would parse it as a flag = argument injection)', () => {
    expect(() => npmPackInvocation('--registry=https://evil.example', 'win32', 'node', 'cli.js')).toThrow(/invalid component npm spec/)
    expect(() => npmPackInvocation('-h', 'linux', 'node')).toThrow(/invalid component npm spec/)
    expect(() => npmPackInvocation('   ', 'linux', 'node')).toThrow(/invalid component npm spec/)
  })

  it('missing npm-cli.js on win32 fails closed (never falls back to shell:true)', () => {
    expect(() => npmPackInvocation('@x/y@1.2.3', 'win32', 'node', undefined)).toThrow(/npm-cli\.js/)
  })

  it('a spec with shell metacharacters is only data: it goes into argv, never into a shell command line', () => {
    const hostile = 'x@1 & calc | del %PATH%'
    const inv = npmPackInvocation(hostile, 'linux', 'node')
    expect(inv.args).toEqual(['pack', hostile])
  })
})

describe('fetchNpmSpec pack temp-directory cleanup (real npm pack)', () => {
  it('the ocrc-npm-<pid> temp directory leaves no residue once pack finishes (including failure exits)', () => {
    // Runs the real call chain (node npm-cli.js pack, no shell) to prove packing works on this machine.
    const work = mkdtempSync(join(tmpdir(), 'ocrc-comp-pack-'))
    const home = mkdtempSync(join(tmpdir(), 'ocrc-comp-home2-'))
    const saved = process.env.OCRC_HOME
    process.env.OCRC_HOME = home
    const leftovers = () => readdirSync(tmpdir()).filter((d) => d.startsWith(`ocrc-npm-${process.pid}-`))
    try {
      const pkgDir = join(work, 'ocrc-fixture-npmpack')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'ocrc-fixture-npmpack', version: '0.0.1-stub' }))
      expect(leftovers()).toEqual([])
      const r = fetchNpmSpec(pkgDir)
      expect(r.kind).toBe('plain')
      if (r.kind !== 'plain' || !r.tarball) throw new Error('fixture pack produced no tarball')
      // the artifact lands in component-cache, not in the pack temp directory
      expect(r.tarball.startsWith(home)).toBe(true)
      expect(existsSync(r.tarball)).toBe(true)
      // the pack temp directory is cleaned up
      expect(leftovers()).toEqual([])
    } finally {
      if (saved === undefined) delete process.env.OCRC_HOME
      else process.env.OCRC_HOME = saved
      rmSync(work, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})
