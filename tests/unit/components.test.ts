import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildArtifactProbeCommand, buildArtifactPushScript, buildComponentUnpackScript,
  buildExtensionInstallScript, componentDirName, mergePeerPluginEntries, nameOf, parseComponentManifest, pluginEntryFor,
  prepareComponent, readManifestFromDir, readManifestFromTarball, resolveComponentSources, sourcesFromPlugins,
} from '../../src/core/components.js'

const base = {
  schema: 1,
  name: 'reeve',
  version: '0.1.2',
  enginePlugin: { spec: '@bd7pil/reeve@0.1.2', kind: 'package' as const },
}

describe('provision.json', () => {
  it('accepts the documented shape', () => {
    const m = parseComponentManifest({
      ...base,
      artifacts: [{
        id: 'bifrost', version: '2.3.0', url: 'https://example.test/bifrost', sha256: 'a'.repeat(64),
        size: 10, dest: '~/.reeve/proxy/bifrost-http', mode: '0755',
      }],
      extension: { apiVersion: 1, id: 'reeve', zip: 'https://example.test/reeve.zip', capabilities: ['sessions'] },
      verify: [
        { kind: 'file', path: '~/.reeve/proxy/bifrost-http', mode: '0755' },
        { kind: 'engine-plugin-loaded', spec: '@bd7pil/reeve' },
        { kind: 'guest-installed', id: 'reeve' },
      ],
    })
    expect(m.name).toBe('reeve')
    expect(m.artifacts?.[0]?.dest).toBe('~/.reeve/proxy/bifrost-http')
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
    expect(pluginEntryFor(pkg, '/home/user')).toBe('@bd7pil/reeve@0.1.2')
    const dir = parseComponentManifest({ ...base, enginePlugin: { ...base.enginePlugin, kind: 'directory' } })
    expect(pluginEntryFor(dir, '/home/user')).toBe('/home/user/.ocrc/components/reeve/package')
    // ocrc's own install always uses the directory it pushed, even when the
    // manifest's preferred shape is a registry package.
    expect(pluginEntryFor(pkg, '/home/user', 'directory')).toBe('/home/user/.ocrc/components/reeve/package')
  })

  it('returns undefined for a component with no engine plugin', () => {
    expect(pluginEntryFor(parseComponentManifest({ schema: 1, name: 'x', version: '1' }), '/home/user')).toBeUndefined()
  })
})

describe('remote scripts', () => {
  it('unpack keeps the previous tree as .ocrc-bak', () => {
    const script = buildComponentUnpackScript(parseComponentManifest(base), 'reeve-0.1.2.tgz')
    expect(script).toContain('mv "$D" "$D.bak"')
    expect(script).toContain('tar xzf "$T" -C "$D.next"')
    expect(script.indexOf('mv "$D" "$D.bak"')).toBeLessThan(script.indexOf('mv "$D.next" "$D"'))
  })

  it('artifact push verifies the digest before and after the move', () => {
    const sha = 'b'.repeat(64)
    const script = buildArtifactPushScript('~/.reeve/proxy/bifrost-http', sha, '0755')
    expect(script).toContain('$HOME/.reeve/proxy/bifrost-http') // ~ expanded inside the remote shell
    expect(script.match(new RegExp(sha, 'g'))).toHaveLength(2)
    expect(script.indexOf('sha256sum -c')).toBeLessThan(script.indexOf('mv "$F.part" "$F"'))
    expect(script).toContain('chmod 0755')
    expect(script).toContain('.ocrc-bak')
  })

  it('artifact probe reports MISSING rather than failing', () => {
    expect(buildArtifactProbeCommand('~/.reeve/proxy/bifrost-http')).toContain('echo MISSING')
  })

  it('extension install logs in, then posts path + grants exactly the declared capabilities', () => {
    const script = buildExtensionInstallScript({ port: 2610, zipPath: '/home/user/.ocrc/components/reeve/reeve.zip', id: 'reeve', capabilities: ['sessions', 'filesystem'] })
    expect(script).toContain('/auth/session')
    expect(script).toContain('/home/user/.ocrc/components/reeve/reeve.zip')
    expect(script).toContain('"granted":["sessions","filesystem"]')
    expect(script).toContain('grep -q \'"id":"reeve"\'')
  })
})

// ── §2.1：组件源 = 控制端 opencode.json(c) 的 plugins 数组 ──────────────────────
// ── §2.1：组件源 = 控制端 opencode.json(c) 的 plugins 数组 ──────────────────────
// 夹具目录测两步分类：第一步语法分类（sourcesFromPlugins，不联网），第二步
// 取件时判定（resolveComponentSources：A 带包 / B 只同步条目 / D 取件失败）。
// 带包与缓存类测试把 OCRC_HOME 指进夹具——绝不真连 npm registry（②的教训：
// 用 npm 串做"不带 provision.json"的夹具会真的联网；B 类离线化 = 预置缓存 tgz）。

function writeComponentDir(dir: string, manifest: Record<string, unknown> | null, pkg?: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true })
  if (manifest !== null) writeFileSync(join(dir, 'provision.json'), JSON.stringify(manifest))
  if (pkg !== undefined) writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
}

/** npm pack 布局的 tgz：staging 里是 package/ 前缀。 */
function packStaging(staging: Record<string, string>, out: string): string {
  const work = mkdtempSync(join(tmpdir(), 'ocrc-src21-stage-'))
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

describe('component sources from the control config (§2.1)', () => {
  let root: string
  let configDir: string
  const savedHome = process.env.OCRC_HOME

  const writeConfig = (files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(configDir, name), content)
  }
  const resolve = async (extra: Record<string, unknown> = {}) =>
    resolveComponentSources({ componentsFromConfig: true, configDir, ...extra })
  // 每个用例独立的 OCRC_HOME：取件写缓存只落夹具。
  const fresh = (): void => {
    root = mkdtempSync(join(tmpdir(), 'ocrc-src21-'))
    configDir = join(root, 'config')
    mkdirSync(configDir, { recursive: true })
    process.env.OCRC_HOME = mkdtempSync(join(tmpdir(), 'ocrc-src21-home-'))
  }
  const restore = (): void => {
    if (savedHome === undefined) delete process.env.OCRC_HOME
    else process.env.OCRC_HOME = savedHome
  }

  it('① 两条带 provision.json 的目录条目：源列表两件、顺序一致', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./comp-a', './comp-b'] }) })
      writeComponentDir(join(configDir, 'comp-a'), { schema: 1, name: 'reeve', version: '0.5.0', enginePlugin: { spec: '@bd7pil/reeve@0.5.0', kind: 'package' } }, { name: 'reeve', version: '0.5.0' })
      writeComponentDir(join(configDir, 'comp-b'), { schema: 1, name: 'widget', version: '1.0.0', enginePlugin: { spec: '@acme/widget@1.0.0', kind: 'package' } }, { name: 'widget', version: '1.0.0' })
      const r = await resolve()
      expect(r.components.map((c) => c.prepared.manifest.name)).toEqual(['reeve', 'widget'])
      expect(r.components.map((c) => c.sourceKind)).toEqual(['directory', 'directory'])
      expect(r.failures).toHaveLength(0)
    } finally { restore() }
  })

  it('② 目录夹具有 package.json、无 provision.json：不致命、不进源列表、提示含条目原文', async () => {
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

  it('③ 非 @bd7pil scope 的组件：恰好一条目录条目', async () => {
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

  it('④ nameOf 同包判定与负例：reeve-tools / @other/reeve 不与组件 reeve 同包、不被删', () => {
    expect(nameOf('@bd7pil/reeve@0.5.0')).toBe('@bd7pil/reeve')
    expect(nameOf('reeve@1.0.0')).toBe('reeve')
    expect(nameOf('/home/u/.ocrc/components/reeve/package')).toBe('reeve')
    expect(nameOf('reeve-tools@1.0.0')).toBe('reeve-tools')
    expect(nameOf('@other/reeve@1.0.0')).toBe('@other/reeve')
    expect(nameOf('-opencode-deep-memory')).toBeNull()
    expect(nameOf('https://example.com/x.git')).toBeNull()
    // 合并侧负例：mergePeerPluginEntries 对"我们的旧条目且无新条目"是删除——
    // 判定写宽会把对端用户自己的插件删掉。
    const stale = (pkg: string) => ['reeve', '@bd7pil/reeve'].includes(nameOf(pkg) ?? '')
    const { merged } = mergePeerPluginEntries(
      ['reeve-tools@1.0.0', '@other/reeve@1.0.0', '/home/u/.ocrc/components/reeve/package'],
      ['/home/u/.ocrc/components/reeve/package'],
      stale,
    )
    expect(merged).toEqual(['reeve-tools@1.0.0', '@other/reeve@1.0.0', '/home/u/.ocrc/components/reeve/package'])
  })

  it('④b componentDirName：只有目录条目形态才反推出组件名（§2.3 裸 sync 的组件名来源）', () => {
    expect(componentDirName('/home/u/.ocrc/components/reeve/package')).toBe('reeve')
    expect(componentDirName(' /home/u/.ocrc/components/opencode-deep-memory/package/ ')).toBe('opencode-deep-memory')
    // npm 串、URL、本地路径都不是"对端有该组件目录"的证据。
    expect(componentDirName('@bd7pil/reeve@0.5.0')).toBeNull()
    expect(componentDirName('reeve@1.0.0')).toBeNull()
    expect(componentDirName('https://example.com/x.git')).toBeNull()
    expect(componentDirName('./reeve/package')).toBeNull()
    expect(componentDirName('/home/u/.ocrc/components/reeve/package/package.json')).toBeNull()
    // nameOf 的目录分支走同一个函数。
    expect(nameOf('/home/u/.ocrc/components/reeve/package/')).toBe('reeve')
  })

  it('⑤ 无 plugins 段：空列表', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ model: 'x' }) })
      const r = await resolve()
      expect(r.components).toHaveLength(0)
      expect(r.syncEntries).toHaveLength(0)
      expect(r.excludedLocal).toHaveLength(0)
    } finally { restore() }
  })

  it('⑥ 坏 jsonc：strict 抛错含层名；syncOnly 只提示不杀整次操作', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.jsonc': '{ "plugins": [ BAD' })
      await expect(resolve()).rejects.toThrow(/opencode\.jsonc/)
      const r = await resolve({ syncOnly: true })
      expect(r.notes.join('\n')).toContain('opencode.jsonc')
      expect(r.components).toHaveLength(0)
    } finally { restore() }
  })

  it('⑥b 一层都没有：strict 抛错点名、syncOnly 提示未带组件（§2.1 致命类）', async () => {
    fresh()
    try {
      const empty = join(root, 'empty')
      mkdirSync(empty, { recursive: true })
      await expect(resolveComponentSources({ componentsFromConfig: true, configDir: empty })).rejects.toThrow(/没有 opencode\.json\/jsonc/)
      const r = await resolveComponentSources({ componentsFromConfig: true, configDir: empty, syncOnly: true })
      expect(r.notes.join('\n')).toContain('未带组件')
    } finally { restore() }
  })

  it('⑦ 本地路径不存在/不带 provision.json（含对象条目）：不写入对端、有提示', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./gone', { package: './no-prov', options: { a: 1 } }] }) })
      writeComponentDir(join(configDir, 'no-prov'), null, { name: 'no-prov', version: '1.0.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.excludedLocal).toEqual(['./gone', { package: './no-prov', options: { a: 1 } }])
      expect(r.notes.join('\n')).toContain('本地路径不存在')
      expect(r.notes.join('\n')).toContain('远程机器无此路径')
      expect(r.syncEntries).toHaveLength(0)
    } finally { restore() }
  })

  it('⑧ 一条 A 加一条 B（B 用预置缓存的无 provision tgz，离线）：只装 A', async () => {
    fresh()
    try {
      const cache = join(process.env.OCRC_HOME!, 'component-cache')
      mkdirSync(cache, { recursive: true })
      packStaging({ 'package.json': JSON.stringify({ name: 'plain', version: '1.0.0' }) }, join(cache, 'plain-1.0.0.tgz'))
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./comp-a', '@ocrc-test/plain@1.0.0'] }) })
      writeComponentDir(join(configDir, 'comp-a'), { schema: 1, name: 'reeve', version: '0.5.0', enginePlugin: { spec: '@bd7pil/reeve@0.5.0', kind: 'package' } }, { name: 'reeve', version: '0.5.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.components.map((c) => c.prepared.manifest.name)).toEqual(['reeve'])
      expect(r.syncEntries).toEqual(['@ocrc-test/plain@1.0.0'])
      expect(r.notes.join('\n')).toContain('只同步了条目，未带包')
    } finally { restore() }
  })

  it('⑨ 取件失败（tgz 损坏）不得判为 B：strict 抛错点名序号与原文，syncOnly 收集并排除条目', async () => {
    fresh()
    try {
      writeFileSync(join(configDir, 'broken.tgz'), 'not a tarball at all')
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: ['./broken.tgz'] }) })
      await expect(resolve()).rejects.toThrow(/第 1 条/)
      await expect(resolve()).rejects.toThrow(/broken\.tgz/)
      const r = await resolve({ syncOnly: true })
      expect(r.failures).toHaveLength(1)
      expect(r.syncEntries).toHaveLength(0)
      expect(r.excludedLocal).toContain('./broken.tgz')
      expect(r.notes.join('\n')).toContain('取件失败')
    } finally { restore() }
  })

  it('⑩ 显式 --component 源路径不受影响：无 provision.json 照旧硬失败，好源照常', async () => {
    fresh()
    try {
      const empty = join(root, 'empty-comp')
      mkdirSync(empty, { recursive: true })
      await expect(resolveComponentSources({ components: [empty] })).rejects.toThrow(/provision\.json/)
      const good = join(configDir, 'good-comp')
      writeComponentDir(good, { schema: 1, name: 'reeve', version: '0.5.0', enginePlugin: { spec: '@bd7pil/reeve@0.5.0', kind: 'package' } }, { name: 'reeve', version: '0.5.0' })
      const r = await resolveComponentSources({ components: [good] })
      expect(r.components).toHaveLength(1)
      expect(r.components[0]!.explicit).toBe(true)
      expect(r.names).toEqual(['reeve'])
    } finally { restore() }
  })

  it('⑪ npm spec 精确版本缓存短路：预置缓存直接用（离线不 pack）', async () => {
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

  it('⑫ 对象条目 {package, options}：按 package 分类、options 随条目走、不再被丢', async () => {
    fresh()
    try {
      writeConfig({ 'opencode.json': JSON.stringify({ plugins: [{ package: './comp-a', options: { agents: { hideBuiltins: false } } }] }) })
      writeComponentDir(join(configDir, 'comp-a'), {
        schema: 1, name: 'reeve', version: '0.5.0',
        enginePlugin: { spec: '@bd7pil/reeve@0.5.0', kind: 'package' },
        pluginOptions: { agents: { hideBuiltins: true } },
      }, { name: 'reeve', version: '0.5.0' })
      const r = await resolve({ syncOnly: true })
      expect(r.components).toHaveLength(1)
      expect(r.components[0]!.options).toEqual({ agents: { hideBuiltins: false } })
      // pass-through / URL 的对象条目原样保留（options 随条目走，①③口径）
      expect(sourcesFromPlugins([{ package: 'git+https://x/y.git', options: { z: 1 } }], { configDir }).keep)
        .toEqual([{ package: 'git+https://x/y.git', options: { z: 1 } }])
    } finally { restore() }
  })

  it('两层都有 plugins：以 jsonc 为准（叶级覆盖）并显式提示', async () => {
    fresh()
    try {
      writeConfig({
        'opencode.json': JSON.stringify({ plugins: ['./comp-a'] }),
        'opencode.jsonc': JSON.stringify({ plugins: ['./comp-b'] }),
      })
      writeComponentDir(join(configDir, 'comp-a'), { schema: 1, name: 'reeve', version: '0.5.0', enginePlugin: { spec: '@bd7pil/reeve@0.5.0', kind: 'package' } }, { name: 'reeve', version: '0.5.0' })
      writeComponentDir(join(configDir, 'comp-b'), { schema: 1, name: 'widget', version: '1.0.0', enginePlugin: { spec: '@acme/widget@1.0.0', kind: 'package' } }, { name: 'widget', version: '1.0.0' })
      const r = await resolve()
      expect(r.components.map((c) => c.prepared.manifest.name)).toEqual(['widget'])
      expect(r.notes.join('\n')).toContain('都有 plugins')
    } finally { restore() }
  })
})


describe('manifest version authority', () => {
  // 真实事故：reeve 0.2.9 的 provision.json 还写 0.2.8，ocrc 报"安装 0.2.8"而实际推
  // 0.2.9 —— 日志与缓存名说谎，运维反复重装。package.json 是 npm 的版本权威。
  it('takes the version from package.json when the contract drifted (directory)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-ver-dir-'))
    try {
      writeFileSync(join(dir, 'provision.json'), JSON.stringify({ ...base, version: '0.2.8' }))
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'reeve', version: '0.2.9' }))
      expect(readManifestFromDir(dir).version).toBe('0.2.9')
      // 没有 package.json 时沿用契约版本（老组件/裸目录）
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
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'reeve', version: '0.2.9' }))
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
  const STALE = (pkg: string) => pkg.includes('/.ocrc/components/reeve/')

  it('upgrades our string entry to an object entry with options (and back)', () => {
    const current = ['/home/u/.ocrc/components/reeve/package', '/home/u/.ocrc/components/opencode-deep-memory/package']
    const { merged, changed } = mergePeerPluginEntries(
      current,
      [{ package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: false } } }, '/home/u/.ocrc/components/opencode-deep-memory/package'],
      STALE,
    )
    expect(changed).toBe(true)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toEqual({ package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: false } } })
    expect(merged[1]).toBe('/home/u/.ocrc/components/opencode-deep-memory/package')

    // 幂等：再跑一次不再变化
    const again = mergePeerPluginEntries(merged, [{ package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: false } } }, '/home/u/.ocrc/components/opencode-deep-memory/package'], STALE)
    expect(again.changed).toBe(false)
    expect(again.merged).toEqual(merged)
  })

  it('never touches foreign entries, and replaces stale object entries with new options', () => {
    const foreign = [{ package: 'oh-my-openagent', options: { a: 1 } }, 'some-npm-spec']
    const { merged, changed } = mergePeerPluginEntries(
      [...foreign, { package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: true } } }],
      [{ package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: false } } }],
      STALE,
    )
    expect(changed).toBe(true)
    expect(merged).toEqual([...foreign, { package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: false } } }])
  })

  it('keeps peer-only options (deployment facts like gate.port) when the contract only carries package defaults', () => {
    // 真实事故面：provision.json 的 pluginOptions 只有 agents.hideBuiltins，
    // 而 ubuntu 的 gate 端口是 18080（部署事实）。整块替换会把 18080 抹成默认 8080，
    // 于是 GATE 监听 8080、providers.reeve.baseURL 指 18080 —— 代理全断。
    const peer = {
      package: '/home/u/.ocrc/components/reeve/package',
      options: { gate: { enabled: true, port: 18080 }, agents: { hideBuiltins: true } },
    }
    const { merged, changed } = mergePeerPluginEntries(
      [peer],
      [{ package: '/home/u/.ocrc/components/reeve/package', options: { agents: { hideBuiltins: false } } }],
      STALE,
    )
    expect(changed).toBe(true)
    expect(merged).toEqual([
      { package: '/home/u/.ocrc/components/reeve/package', options: { gate: { enabled: true, port: 18080 }, agents: { hideBuiltins: false } } },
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
      expect(fromDir.manifest.name).toBe('reeve')
      expect(fromDir.directory).toBe(dirInput)
      expect(existsSync(dirInput)).toBe(true)

      // A user tarball input: the file survives preparation (it is the
      // caller's, not ours to clean up).
      const fromTarball = await prepareComponent(userTarball)
      expect(fromTarball.manifest.version).toBe(base.version)
      expect(existsSync(userTarball)).toBe(true)

      // Both land in the cache under the manifest's name+version.
      const cached = join(ocrcHome, 'component-cache', `reeve-${base.version}.tgz`)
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
