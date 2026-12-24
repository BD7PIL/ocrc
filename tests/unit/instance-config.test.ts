import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  authMergeProgram, BINDING_REASON_TEXT, buildAuthPushScript, buildAuthSyncRunScript, buildConfigApplyScript, buildPeerConfigReadScript,
  buildPeerPullScript, decideAuthSyncV2, enginePushEntries, extractConfigTar, gunzipCapped, INSTANCE_SYNC_ENTRIES, isSafeConfigRel,
  parseAuthMergeResult, parseAuthSyncRun, parsePeerConfigRead, parsePullFailures, parsePullSize,
  diffConfig,
  findShadowedKeys, planConfigSync, readLocalConfig, stageConfigFiles, syncEntrySources,
} from '../../src/core/instance-config.js'
import type { LocalConfigState } from '../../src/core/instance-config.js'
import { mergeSticky, renderConfig, stripLiteralSecrets } from '../../src/core/config-merge.js'
import { nameOf, pluginEntryPackage } from '../../src/core/components.js'
import { compileIgnoreMatcher, sanitizeIgnorePaths } from '../../src/utils/ignore-patterns.js'

/**
 * C1–C4 — the rules a config sync to a peer has to keep, pinned where they can
 * be checked without a peer:
 *   · the peer's own keys survive (deep merge, never a whole-file overwrite);
 *   · v2 `plugins` is a union of peer + local + component entries, while the v1
 *     `plugin` key stays exactly as the peer's own openchamber left it — and
 *     (§2.3) a component keeps exactly ONE entry on the peer, its directory
 *     entry: same-package npm specs and object entries fold into it;
 *   · deletions happen only when named, and are reversible (`.ocrc-bak`);
 *   · a hash we could not compute is "cannot tell", never "identical".
 */

type PlanOpts = Parameters<typeof planConfigSync>[2]

/** §2.3 夹具：组件 reeve 在对端的目录条目。 */
const REEVE_DIR = '/home/demo/.ocrc/components/reeve/package'
/** 组件 reeve 的同包身份：目录条目取组件名、npm 串去版本（scope 保留）。 */
const isReeve = (entry: unknown): boolean => {
  const pkg = pluginEntryPackage(entry)
  const n = pkg === null ? null : nameOf(pkg)
  return n === 'reeve' || n === '@bd7pil/reeve'
}
/** "解析到 @bd7pil/reeve 的条目数"——按包名计数，不按条目同一性（advisor 残留 1）：
 *  §4.5 登记的对象条目与 componentPlugins 生成的对象条目同值不同引用，Set 去不掉。 */
const reeveCount = (plugins: unknown): number => (Array.isArray(plugins) ? plugins.filter(isReeve) : []).length

const tmp = () => mkdtempSync(join(tmpdir(), 'ocrc-cfg-'))

/** 方案 A：`~` 按 HOME/USERPROFILE 展开 —— 测试把 HOME 指到夹具目录，用完恢复。
 *  vitest 每个测试文件在独立 worker 里跑，这里的手工保存/恢复只管本文件内的顺序执行。 */
function withHome<T>(home: string, fn: () => T): T {
  const prev = process.env.HOME
  process.env.HOME = home
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.HOME
    else process.env.HOME = prev
  }
}

function localTree(files: Record<string, string>): { dir: string; authPath: string } {
  const dir = tmp()
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return { dir, authPath: join(dir, 'auth.json') }
}

const B64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64').replace(/(.{60})/g, '$1\n')

/** Build a peer state through the real parser (so the wire format is exercised). */
function peerRead(opts: { json?: string; jsonc?: string; auth?: boolean; files?: Array<[string, string]> } = {}) {
  const lines = ['B64_JSON_BEGIN', opts.json ? B64(opts.json) : '', 'B64_JSON_END',
    'B64_JSONC_BEGIN', opts.jsonc ? B64(opts.jsonc) : '', 'B64_JSONC_END',
    `AUTH=${opts.auth ? 'present' : 'missing'}`, 'LIST_BEGIN']
  for (const [hash, rel] of opts.files ?? []) lines.push(`${hash} ${rel}`)
  lines.push('LIST_END')
  return parsePeerConfigRead(lines.join('\n'))
}

/** A peer state for the diff-only tests (no config layers involved). */
function peerPlain(files: Array<[string, string]>, auth = false) {
  return {
    layers: [], effective: {}, layerErrors: [], targetBasename: 'opencode.json',
    authPresent: auth, files: files.map(([hash, rel]) => ({ hash, rel })),
  }
}

describe('peer config read', () => {
  it('parses both layers, the auth flag and the file hashes', () => {
    const state = peerRead({
      json: '{"model":"json-layer"}',
      jsonc: '{"theme":"jsonc-layer"}',
      auth: true,
      files: [['aaaaaaaaaaaaaaaa', 'opencode.json'], ['bbbbbbbbbbbbbbbb', 'skill/local.md'], ['?', 'agent/weird.md']],
    })
    expect(state.authPresent).toBe(true)
    expect(state.layers.map((l) => l.basename)).toEqual(['opencode.json', 'opencode.jsonc'])
    // Source-verified load order: the .jsonc overrides the .json.
    expect(state.effective).toEqual({ model: 'json-layer', theme: 'jsonc-layer' })
    // …and that is why the merged document must be written to the .jsonc.
    expect(state.targetBasename).toBe('opencode.jsonc')
    expect(state.files.map((f) => f.rel)).toEqual(['agent/weird.md', 'opencode.json', 'skill/local.md'])
  })

  it('targets the .json when the peer has no overriding .jsonc', () => {
    expect(peerRead({ json: '{}' }).targetBasename).toBe('opencode.json')
    expect(peerRead({ jsonc: '{}' }).targetBasename).toBe('opencode.jsonc')
  })

  it('reports a missing config and a missing auth file as missing, not as empty', () => {
    const state = peerRead()
    expect(state.layers).toEqual([])
    expect(state.effective).toEqual({})
    expect(state.authPresent).toBe(false)
    expect(state.files).toEqual([])
  })

  it('a layer that does not parse is reported, not silently dropped', () => {
    const state = peerRead({ json: '{oops', jsonc: '{"theme":"t"}' })
    expect(state.layerErrors.join('\n')).toContain('opencode.json')
    expect(state.effective).toEqual({ theme: 't' })
  })

  it('the read script is one round trip and hashes with coreutils', () => {
    const script = buildPeerConfigReadScript()
    expect(script).toContain('sha256sum')
    expect(script).toContain('base64')
    expect(script).toContain('opencode.jsonc')
    expect(script).toContain('B64_JSON_BEGIN')
    expect(script).toContain('B64_JSONC_BEGIN')
  })

  it('hashes in batched parallel form and keeps a per-file fallback', () => {
    const script = buildPeerConfigReadScript()
    // Fast path: one sha256sum per 50 files, 4 workers, joined back against the
    // find list so unreadable files still surface as `?` instead of vanishing.
    expect(script).toContain('xargs -0 -r -n50 -P4 sha256sum')
    expect(script).toContain('mktemp')
    expect(script).toContain('$0 in h')
    // Floor fallback: the original per-file loop survives for mktemp-less hosts.
    expect(script).toContain('while IFS= read -r rel')
  })

  it('tolerates any whitespace between hash and path (raw sha256sum lines)', () => {
    const state = parsePeerConfigRead(['LIST_BEGIN', `aaaaaaaaaaaaaaaa  skill/two spaces.md`, 'LIST_END'].join('\n'))
    expect(state.files).toEqual([{ hash: 'aaaaaaaaaaaaaaaa', rel: 'skill/two spaces.md' }])
  })
})

describe('diff', () => {
  const local = {
    dir: '/l', authPath: '/l/auth.json', authPresent: true,
    layers: [], effective: {}, layerErrors: [], warnings: [],
    files: [
      { rel: 'opencode.json', hash: '1111111111111111' },
      { rel: 'skill/new.md', hash: '2222222222222222' },
      { rel: 'skill/same.md', hash: '3333333333333333' },
    ],
  }

  it('classifies both directions and never guesses at an unknown hash', () => {
    const d = diffConfig(local, peerPlain([
      ['9999999999999999', 'opencode.json'],
      ['3333333333333333', 'skill/same.md'],
      ['4444444444444444', 'command/old.md'],
    ]))
    expect(d.add).toEqual(['skill/new.md'])
    expect(d.change).toEqual(['opencode.json'])
    expect(d.same).toEqual(['skill/same.md'])
    expect(d.peerOnly).toEqual(['command/old.md'])
    expect(d.auth).toEqual({ local: true, peer: false })
  })

  it('treats an uncomputable peer hash as unknown, not as identical', () => {
    const d = diffConfig(local, peerPlain([
      ['?', 'opencode.json'],
      ['?', 'skill/new.md'],
      ['3333333333333333', 'skill/same.md'],
    ], true))
    expect(d.unknown.sort()).toEqual(['opencode.json', 'skill/new.md'])
    expect(d.same).toEqual(['skill/same.md'])
    expect(d.change).toEqual([])
  })
})

describe('sync plan', () => {
  it('deep-merges: the peer keeps keys we never mention', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ provider: { deepseek: { options: { baseURL: 'https://local' } } }, model: 'a/b' }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({
        provider: { deepseek: { options: { baseURL: 'https://peer', apiKey: 'peer-own' } }, ollama: { options: {} } },
        permission: { edit: 'ask' },
      }),
    })
    const plan = planConfigSync(local, peer)
    const merged = plan.merged as Record<string, any>
    expect(merged.model).toBe('a/b')
    expect(merged.permission).toEqual({ edit: 'ask' })            // peer-only key survives
    expect(merged.provider.ollama).toEqual({ options: {} })        // peer-only provider survives
    expect(merged.provider.deepseek.options.baseURL).toBe('https://local') // ours wins on conflict
    expect(merged.provider.deepseek.options.apiKey).toBe('peer-own')       // untouched by us
    expect(plan.configChanged).toBe(true)
    expect(plan.files[0]).toBe('opencode.json')
  })

  it('unions v2 plugins (peer + local + component) and preserves the peer v1 plugin key', () => {
    const managedPlugin = { '@openchamber/managed-tools': [{ tools: ['websearch'] }] }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: ['ours-npm@1.0.0'], theme: 'dark' }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: ['/peer'], plugin: managedPlugin, model: 'peer-model' }) })
    const plan = planConfigSync(local, peer, { componentPlugins: ['/component'] })
    const merged = plan.merged as Record<string, unknown>
    expect(plan.preservedPluginKey).toBe(true)
    expect(plan.managedPlugins).toEqual(['/component'])
    expect(merged.plugins).toEqual(['/peer', 'ours-npm@1.0.0', '/component'])
    expect(merged.plugin).toEqual(managedPlugin)
    expect(merged.theme).toBe('dark')
    expect(plan.notes.join('\n')).toContain('v1 plugin')
  })

  it('drops local package specs for components the peer loads from a directory', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        plugins: [
          '@bd7pil/reeve@0.1.2',
          '@bd7pil/opencode-deep-memory',
          '/home/dev/.ocrc/components/reeve/package',
          'plain@2.0.0',
        ],
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: ['/home/dev/.ocrc/components/reeve/package'] }) })
    const plan = planConfigSync(local, peer, {
      componentPlugins: ['/home/dev/.ocrc/components/reeve/package'],
      componentNames: ['reeve', 'opencode-deep-memory'],
      // §2.1：npm 串的同包剥离按 nameOf（scope 保留）——npm 名由调用方随组件身份
      // 一起给（manifest.enginePlugin.spec 去版本名），不再写死 `@bd7pil/`。
      componentSpecNames: ['@bd7pil/reeve', '@bd7pil/opencode-deep-memory'],
    })
    const merged = plan.merged as Record<string, unknown>
    // The peer can only resolve the directory entry: the package spec would be a
    // plugin that can never load on an air-gapped machine.
    expect(merged.plugins).toEqual(['/home/dev/.ocrc/components/reeve/package', 'plain@2.0.0'])
  })

  it('keeps object entries ({package, options}) in the merge (§2.1: asStrings used to drop them)', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        plugins: [{ package: 'some-npm-plugin@1.0.0', options: { a: 1 } }, 'plain@2.0.0'],
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: ['/home/dev/.ocrc/components/reeve/package'] }) })
    const plan = planConfigSync(local, peer, {
      componentPlugins: ['/home/dev/.ocrc/components/reeve/package'],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    const merged = plan.merged as Record<string, unknown>
    // 本地对象条目（package 不是组件的）原样并入 merged.plugins——"已同步"必须
    // 是真话（§2.1⑤：asStrings 曾把对象条目整条丢掉）。
    expect(merged.plugins).toEqual([
      '/home/dev/.ocrc/components/reeve/package',
      { package: 'some-npm-plugin@1.0.0', options: { a: 1 } },
      'plain@2.0.0',
    ])
  })

  it('drops local-path shaped plugin entries even on a bare sync (the peer cannot stat them)', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: ['./local/plugin', '/ours/other'] }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: ['/ours/other'] }) })
    // 裸 sync（没跑组件源推导，localPluginDrops 未传）：语法兜底仍不把本地路径写给对端。
    const plan = planConfigSync(local, peer, {})
    const merged = plan.merged as Record<string, unknown>
    expect(merged.plugins).toEqual(['/ours/other'])
    expect(plan.notes.join('\n')).toContain('本地路径插件条目不会同步到远程机器')
  })

  // ── §2.3 存活规则（计划 v2.7 §2.3，验收 ①–⑥）──────────────────────────────
  // 一个组件在对端只留**一条** plugins 条目，且是目录条目（…/.ocrc/components/<n>/
  // package）。前提：对端有该组件目录，或本次会安装它。前提成立时同包的其它形态
  // （本地 npm 串、{package, options} 对象、本次生成的目录条目）不单独成条，options
  // 深合并进那条；不成立（对端没有该目录）时本地 npm 串原样同步。
  // 旧断言"名单为空 = 一个条目都不动"已反转：名单为空 = 裸 sync，组件名从对端
  // plugins 里的目录条目按 nameOf 反推（见 ③）。
  it('① 对端含对象条目、裸 sync 后仍在（v1-B1）', () => {
    const peerObject = { package: 'some-npm-plugin@1.0.0', options: { a: 1, nested: { b: 2 } } }
    const reeveObject = { package: REEVE_DIR, options: { gate: { port: 18080 } } }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: ['@bd7pil/reeve@0.5.0', 'plain@2.0.0'] }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = () => peerRead({ json: JSON.stringify({ plugins: [peerObject, reeveObject] }) })
    // 两种裸 sync 的调用形态都要成立：没跑推导（localPluginDrops 未传）与推导一无所获
    // （CLI/面板实际传的是空名单）。
    for (const opts of [{}, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peer(), opts)
      const plugins = (plan.merged as Record<string, unknown>).plugins
      // 对端两条对象条目一字不差地原位存活；本地同包的 npm 串不单独成条（reeve 恰一条）；
      // 无关的 npm 串照常并进来。
      expect(plugins).toEqual([peerObject, reeveObject, 'plain@2.0.0'])
      expect(reeveCount(plugins)).toBe(1)
    }
  })

  it('② 跨形态去重：对端=对象条目+本地=npm 串，--with-components 合并后按包名恰一条（advisor B1）', () => {
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: ['@bd7pil/reeve@0.5.0', 'plain@2.0.0'] }) })
    const local = readLocalConfig({ dir, authPath })
    // §4.5 的 apply 登记进对端的对象条目：带一枚对端部署事实键。
    const peer = peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] }) })
    // 本次 componentPlugins 生成的对象条目：同包、同路径、不同引用，值也不同（包级默认键）。
    // 按 JSON 同值去重挡不住这一对——必须按包名只留一条。
    const componentEntry = { package: REEVE_DIR, options: { agents: { hideBuiltins: true } } }
    const plan = planConfigSync(local, peer, {
      componentPlugins: [componentEntry],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    const plugins = (plan.merged as Record<string, unknown>).plugins as unknown[]
    // 按"解析到 @bd7pil/reeve 的条目数"计数（npm 串解析名、对象条目按 package 路径），
    // 不按条目同一性去重——advisor 残留 1：同值不同引用，Set 去不掉。
    expect(reeveCount(plugins)).toBe(1)
    expect(plugins).toEqual([
      // 对端的目录条目存活（原位、同路径）；options 深合并：对端独有的键保留、新来的键并入。
      { package: REEVE_DIR, options: { gate: { port: 18080 }, agents: { hideBuiltins: true } } },
      'plain@2.0.0',
    ])
    expect(plan.managedPlugins).toEqual([componentEntry])
    // 带 manifest 身份的判定是精确的——提示里不该出现"没有 manifest"的免责说明。
    expect(plan.notes.join('\n')).toContain('只留一条目录条目')
    expect(plan.notes.join('\n')).not.toContain('去 scope 同名')
    // 同名键新来的赢（与安装通道 mergePeerPluginEntries 同一语义）；对端的字符串形态目录
    // 条目遇到 options 升为对象——仍然恰一条。
    const upgraded = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) }), {
      componentPlugins: [{ package: REEVE_DIR, options: { foo: 'component' } }],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    const upgradedPlugins = (upgraded.merged as Record<string, unknown>).plugins
    expect(upgradedPlugins).toEqual([{ package: REEVE_DIR, options: { foo: 'component' } }, 'plain@2.0.0'])
    const wins = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { foo: 'peer', only: 1 } }] }) }), {
      componentPlugins: [{ package: REEVE_DIR, options: { foo: 'component' } }],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    expect(reeveCount((wins.merged as Record<string, unknown>).plugins)).toBe(1)
    expect(((wins.merged as Record<string, unknown>).plugins as unknown[])[0]).toEqual({ package: REEVE_DIR, options: { foo: 'component', only: 1 } })
  })

  it('③ 不带 --with-components（componentNames 为空）时同样只剩目录条目（反转：旧断言"名单为空=一个条目都不动"）', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: ['@bd7pil/reeve@0.1.2', 'plain@2.0.0'] }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = () => peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) })
    // 名单为空 = 调用方没带组件（CLI 裸 sync / 面板推导一无所获）。对端 plugins 里有
    // reeve 的目录条目 = "对端有该组件目录"，存活规则的前提成立：组件名从目录条目按
    // nameOf 反推，本地同包的 npm 串不单独成条，对端那条目录条目存活。
    // 旧断言（"过滤必须是调用方显式给的，否则本机自己的包规格会被悄悄丢掉"）把
    // "对端装的是目录、对端又多出一条 npm 串"的双 reeve 钉成了正确行为。
    for (const opts of [{}, { componentPlugins: [REEVE_DIR] }, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peer(), opts)
      const plugins = (plan.merged as Record<string, unknown>).plugins
      expect(plugins).toEqual([REEVE_DIR, 'plain@2.0.0'])
      expect(reeveCount(plugins)).toBe(1)
      // 折并要说出来：本地的 npm 串为什么没出现在对端——并注明这是没有 manifest 的
      // "去 scope 同名"判定（裸 sync 手里只有对端的目录条目）。
      expect(plan.notes.join('\n')).toContain('`@bd7pil/reeve@0.1.2`')
      expect(plan.notes.join('\n')).toContain('要精确判定请带 --with-components')
    }
  })

  it('④ 幂等：以合并结果为新对端再 plan 一次，configChanged=false', () => {
    const make = (plugins: unknown[]) => readLocalConfig(localTree({ 'opencode.json': JSON.stringify({ theme: 'dark', plugins }) }))
    const withComponents = {
      componentPlugins: [{ package: REEVE_DIR, options: { agents: { hideBuiltins: true } } }],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    }
    const cases: Array<{ label: string; local: LocalConfigState; first: unknown; opts: PlanOpts }> = [
      {
        label: '带 --with-components：对端对象条目 + 本地 npm 串 + 本次生成的目录条目',
        local: make(['@bd7pil/reeve@0.5.0', 'plain@2.0.0']),
        first: { plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] },
        opts: withComponents,
      },
      {
        label: '裸 sync：本地对象条目的 options 并进对端目录条目',
        local: make([{ package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }, 'plain@2.0.0']),
        first: { plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] },
        opts: { localPluginDrops: [] },
      },
    ]
    for (const c of cases) {
      const first = planConfigSync(c.local, peerRead({ json: JSON.stringify(c.first) }), c.opts)
      expect(first.configChanged, c.label).toBe(true)
      // 把合并结果写成对端的新配置，再 plan 一次：什么都不该再改（否则每次 sync 都重写
      // 对端文件、留一个无意义的 .ocrc-bak）。
      const second = planConfigSync(c.local, peerRead({ json: JSON.stringify(first.merged) }), c.opts)
      expect(second.configChanged, c.label).toBe(false)
      expect(second.files, c.label).toEqual([])
      expect(reeveCount((second.merged as Record<string, unknown>).plugins), c.label).toBe(1)
    }
  })

  it('⑤ 对端没有该组件目录时 npm 串保留', () => {
    const make = (plugins: unknown[]) => readLocalConfig(localTree({ 'opencode.json': JSON.stringify({ plugins }) }))
    // (a) 裸 sync、对端 plugins 里没有 reeve 的目录条目 → 前提不成立，npm 串原样同步。
    const bare = planConfigSync(make(['@bd7pil/reeve@0.5.0']), peerRead({ json: JSON.stringify({ plugins: ['unrelated@1.0.0'] }) }), {})
    expect((bare.merged as Record<string, unknown>).plugins).toEqual(['unrelated@1.0.0', '@bd7pil/reeve@0.5.0'])
    // 对端一条 npm 串（哪怕同包同 scope）证明不了组件目录在对端——只有目录条目才算。
    const npmOnly = planConfigSync(make(['@bd7pil/reeve@0.5.0']), peerRead({ json: JSON.stringify({ plugins: ['@bd7pil/reeve@0.1.0'] }) }), {})
    expect((npmOnly.merged as Record<string, unknown>).plugins).toEqual(['@bd7pil/reeve@0.1.0', '@bd7pil/reeve@0.5.0'])
    // (b) 带 --with-components、探对端不中：调用方不给 reeve 的名单（§2.1 的对端探测），
    //     npm 串保留；同批探中的 widget 照常只剩目录条目。
    const probed = planConfigSync(
      make(['@bd7pil/reeve@0.5.0', '@acme/widget@1.0.0']),
      peerRead(),
      {
        componentPlugins: ['/home/demo/.ocrc/components/widget/package'],
        componentNames: ['widget'],
        componentSpecNames: ['@acme/widget'],
      },
    )
    expect((probed.merged as Record<string, unknown>).plugins).toEqual([
      '@bd7pil/reeve@0.5.0',
      '/home/demo/.ocrc/components/widget/package',
    ])
  })

  it('⑥ 本地对象条目被同步（package 不是组件的，原样并入 merged.plugins）', () => {
    const object = { package: 'some-npm-plugin@1.0.0', options: { a: 1, nested: { b: 2 } } }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: [object, 'plain@2.0.0'] }) })
    const local = readLocalConfig({ dir, authPath })
    for (const opts of [{}, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peerRead(), opts)
      // asStrings 曾把对象条目整条丢掉——"已同步"必须是真话。
      expect((plan.merged as Record<string, unknown>).plugins).toEqual([object, 'plain@2.0.0'])
      expect(plan.configChanged).toBe(true)
    }
  })

  it('§2.3 裸 sync：本地对象条目的 options 并进对端目录条目；对端字符串目录条目升为对象', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: [{ package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }] }),
    })
    const local = readLocalConfig({ dir, authPath })
    const fromObject = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] }) }), {})
    expect((fromObject.merged as Record<string, unknown>).plugins).toEqual([
      { package: REEVE_DIR, options: { gate: { port: 18080 }, foo: { a: 1 } } },
    ])
    // 对端独有的键保留、新来的同名键赢；字符串形态升为对象。
    const fromString = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) }), {})
    expect((fromString.merged as Record<string, unknown>).plugins).toEqual([{ package: REEVE_DIR, options: { foo: { a: 1 } } }])
    const wins = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { foo: { a: 0 }, only: 1 } }] }) }), {})
    expect((wins.merged as Record<string, unknown>).plugins).toEqual([{ package: REEVE_DIR, options: { foo: { a: 1 }, only: 1 } }])
  })

  it('§2.3 对端还没有目录条目时：本次写入的目录条目带上本地 options（先攒后并），且不改调用方传入的对象', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: [{ package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }] }),
    })
    const local = readLocalConfig({ dir, authPath })
    const componentEntry = { package: REEVE_DIR, options: { agents: { hideBuiltins: true } } }
    const plan = planConfigSync(local, peerRead(), {
      componentPlugins: [componentEntry],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    // "本次会安装它"同样是前提：本地 npm 串折并进**本次**写入的目录条目（本地条目排在
    // 组件条目前面，options 先攒着、目录条目出现时再并）。
    expect((plan.merged as Record<string, unknown>).plugins).toEqual([
      { package: REEVE_DIR, options: { agents: { hideBuiltins: true }, foo: { a: 1 } } },
    ])
    expect(plan.notes.join('\n')).toContain('options 已并入目录条目')
    // 调用方传入的组件条目对象本体不被改（managedPlugins 报告的就是它）。
    expect(componentEntry).toEqual({ package: REEVE_DIR, options: { agents: { hideBuiltins: true } } })
    expect(plan.managedPlugins).toEqual([componentEntry])
  })

  it('§2.3 同包判定的边界：裸 sync 手里没有 manifest（去 scope 同名、候选不唯一不猜）；带组件时按 manifest 身份精确', () => {
    const make = (plugins: unknown[]) => readLocalConfig(localTree({ 'opencode.json': JSON.stringify({ plugins }) }))
    const withDir = () => peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) })
    // reeve-tools 与组件 reeve 不同末段：任何路径都不折并。
    const tools = planConfigSync(make(['reeve-tools@1.0.0']), withDir(), {})
    expect((tools.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR, 'reeve-tools@1.0.0'])
    // 带 --with-components：manifest 身份是 `reeve` + `@bd7pil/reeve`，`@other/reeve` 不在
    // 名单里就不匹配（§2.1 负例在对端条目上照旧成立——它原样同步，对端条目一条不删）。
    const exact = planConfigSync(make(['@other/reeve@1.0.0', '@bd7pil/reeve@0.5.0']), withDir(), {
      componentPlugins: [REEVE_DIR], componentNames: ['reeve'], componentSpecNames: ['@bd7pil/reeve'],
    })
    expect((exact.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR, '@other/reeve@1.0.0'])
    // 裸 sync：组件名只能从目录条目反推，带 scope 的 npm 名去 scope 后同名即视为同包
    // （计划 §2.1 的同包判定字面：取末段）。它只决定"本地条目是否单独成条"—— lone 的
    // `@other/reeve` 会被折并，并明说这是没有 manifest 的判定；要精确带 --with-components。
    const lone = planConfigSync(make(['@other/reeve@1.0.0']), withDir(), {})
    expect((lone.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR])
    expect(lone.notes.join('\n')).toContain('按"去 scope 同名"判同包')
    // 去 scope 同名的不止一个 → 判不出哪条是组件的 npm 名：都原样同步并说明。
    const ambiguous = planConfigSync(make(['@bd7pil/reeve@0.5.0', '@other/reeve@1.0.0']), withDir(), {})
    expect((ambiguous.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR, '@bd7pil/reeve@0.5.0', '@other/reeve@1.0.0'])
    expect(ambiguous.notes.join('\n')).toContain('判不出哪条是组件 `reeve` 的 npm 名')
  })

  it('§2.3 本地路径条目不写给对端——即使调用方传的是空名单（CLI 裸 sync 的真实形态）', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: ['./local/plugin', { package: '/abs/thing', options: { a: 1 } }, 'plain@2.0.0'] }),
    })
    const local = readLocalConfig({ dir, authPath })
    // CLI 的 sync-config 不带 --with-components 时推导一无所获，桥端照样传 localPluginDrops
    // （空数组）——语法兜底不能因为"调用方跑过推导"就让步：本地路径对端永远解析不了。
    for (const opts of [{}, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peerRead(), opts)
      expect((plan.merged as Record<string, unknown>).plugins).toEqual(['plain@2.0.0'])
      expect(plan.notes.join('\n')).toContain('本地路径插件条目不会同步到远程机器')
      expect(plan.notes.join('\n')).toContain('./local/plugin')
    }
  })

  it('§2.3 折并不改对端与本地配置对象本体（peer.effective 还要参与 hasChanges 比较）', () => {
    const peerEntry = { package: REEVE_DIR, options: { gate: { port: 18080 } } }
    const localEntry = { package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: [localEntry] }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: [peerEntry] }) })
    const before = structuredClone({ peer: peer.effective.plugins, local: local.effective.plugins })
    const plan = planConfigSync(local, peer, { localPluginDrops: [] })
    // 合并结果里幸存条目带了并进来的 options，但两侧读进来的配置对象一个键都没被改。
    expect((plan.merged as Record<string, unknown>).plugins).toEqual([
      { package: REEVE_DIR, options: { gate: { port: 18080 }, foo: { a: 1 } } },
    ])
    expect({ peer: peer.effective.plugins, local: local.effective.plugins }).toEqual(before)
  })

  it('rewrites MCP env secrets to {env:…} and leaves provider keys alone', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        mcp: { servers: { gh: { command: 'x', environment: { GITHUB_TOKEN: 'ghp_secret' } } } },
        provider: { deepseek: { options: { apiKey: 'sk-literal' } } },
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()
    const plan = planConfigSync(local, peer)
    const merged = plan.merged as Record<string, any>
    expect(merged.mcp.servers.gh.environment.GITHUB_TOKEN).toBe('{env:GITHUB_TOKEN}')
    // Provider keys belong in auth.json (C3); rewriting them here would break a
    // working provider with a reference nobody defines.
    expect(merged.provider.deepseek.options.apiKey).toBe('sk-literal')
    expect(plan.secretsReplaced).toEqual([{ path: 'mcp.servers.gh.environment.GITHUB_TOKEN', env: 'GITHUB_TOKEN' }])
  })

  it('applies per-peer provider baseURL rewrites only when asked (C2b)', () => {
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ provider: { deepseek: { options: { baseURL: 'https://public' } } } }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()
    const untouched = planConfigSync(local, peer)
    expect((untouched.merged as Record<string, any>).provider.deepseek.options.baseURL).toBe('https://public')

    const rewritten = planConfigSync(local, peer, { providerBaseUrl: { deepseek: 'http://10.0.0.9:8080' } })
    expect((rewritten.merged as Record<string, any>).provider.deepseek.options.baseURL).toBe('http://10.0.0.9:8080')
    expect(rewritten.baseUrlRewrites).toEqual([{ provider: 'deepseek', from: 'https://public', to: 'http://10.0.0.9:8080' }])
  })

  it('rewrites the v2 plural shape too: providers.<id>.settings.baseURL (C2b)', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        providers: {
          reeve: { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'http://127.0.0.1:18080/v1' } },
          'lmuai-glm': { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'https://api.lmuai.com/v1' } },
        },
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()

    // 不点名就不动
    const untouched = planConfigSync(local, peer)
    const untouchedProviders = (untouched.merged as Record<string, any>).providers
    expect(untouchedProviders['lmuai-glm'].settings.baseURL).toBe('https://api.lmuai.com/v1')
    expect(untouched.baseUrlRewrites).toEqual([])

    // 点名只改指定的那一家，另一家（reeve 的本机回环端点）原样
    const rewritten = planConfigSync(local, peer, { providerBaseUrl: { 'lmuai-glm': 'http://10.0.0.9:8080/v1' } })
    const merged = (rewritten.merged as Record<string, any>).providers
    expect(merged['lmuai-glm'].settings.baseURL).toBe('http://10.0.0.9:8080/v1')
    expect(merged.reeve.settings.baseURL).toBe('http://127.0.0.1:18080/v1')
    expect(rewritten.baseUrlRewrites).toEqual([{ provider: 'lmuai-glm', from: 'https://api.lmuai.com/v1', to: 'http://10.0.0.9:8080/v1' }])
  })

  it('rewrites the same id in both shapes and reports each (mixed legacy + v2)', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        provider: { deepseek: { options: { baseURL: 'https://old.example' } } },
        providers: { deepseek: { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'https://new.example/v1' } } },
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()
    const rewritten = planConfigSync(local, peer, { providerBaseUrl: { deepseek: 'http://10.0.0.9:8080' } })
    const merged = rewritten.merged as Record<string, any>
    expect(merged.provider.deepseek.options.baseURL).toBe('http://10.0.0.9:8080')
    expect(merged.providers.deepseek.settings.baseURL).toBe('http://10.0.0.9:8080')
    expect(rewritten.baseUrlRewrites).toEqual([
      { provider: 'deepseek', from: 'https://new.example/v1', to: 'http://10.0.0.9:8080' },
      { provider: 'deepseek', from: 'https://old.example', to: 'http://10.0.0.9:8080' },
    ])
  })

  it('offers peer-only keys in the v2 providers collection for explicit deletion', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        providers: { reeve: { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'http://127.0.0.1:18080/v1' } } },
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({
        provider: { 'lmuai-glm': { options: { baseURL: 'https://api.lmuai.com/v1' } } },
        providers: { 'stale-relay': { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'http://10.9.9.9:1/v1' } } },
      }),
    })
    const plan = planConfigSync(local, peer)
    const offered = plan.keyDeleteCandidates.map((c) => `${c.collection}:${c.key}`)
    expect(offered).toContain('provider:lmuai-glm')
    expect(offered).toContain('providers:stale-relay')

    // 显式点名才删（C2）；删除后对端不再有这一条
    const merged = planConfigSync(local, peer, { keyDeletes: ['providers:stale-relay'] }).merged as Record<string, any>
    expect(merged.providers['stale-relay']).toBeUndefined()
    expect(merged.providers.reeve).toBeDefined()
  })

  it('prunes the whitelist: superseded names and Bifrost-era declarations do not travel (v1-B5)', () => {
    // §2.5 修剪：agent/skill/agents（被 skills/command 取代的旧名）、oh-my-opencode-slim.json、
    // reeve.jsonc 与 reeve/（Bifrost 时代 GATE 声明，reeve 0.5.0 内容插件后无此层）——
    // 即使还躺在配置目录里也不进 sync。运行态（~/.reeve/）从来不进，不变。
    const { dir, authPath } = localTree({
      'reeve/fallback.jsonc': '{ "schema": 1 }',
      'reeve.jsonc': '{}',
      'agent/a.md': 'a',
      'skill/s.md': 's',
      'agents/ag.md': 'ag',
      'oh-my-opencode-slim.json': '{}',
      '.reeve/gate.jsonl': '{"ts":"x"}',
    })
    const local = readLocalConfig({ dir, authPath })
    expect(local.files).toEqual([])
  })

  it('stages through links: a junctioned localSource travels as real files (dereference)', () => {
    // 方案 A 之后链接只可能出现在 localSource 一侧（如时代残留/§3.7 回退形态下
    // ~/.agents/skills 是链接）：walkEntry 走 statSync、stage 走 copyFileSync，
    // 都穿透链接 —— 对端拿到的必须是真目录内容，而 Windows 上照搬符号链接还要
    // 提权（EPERM，实测踩到）。
    const home = tmp()
    const cfg = tmp()
    const realDir = join(home, 'real-skills')
    mkdirSync(realDir, { recursive: true })
    writeFileSync(join(realDir, 'SKILL.md'), '{ real content }')
    mkdirSync(join(home, '.agents'), { recursive: true })
    try {
      symlinkSync(realDir, join(home, '.agents', 'skills'), 'junction')
    } catch (err) {
      // 少数环境（无权限/容器）建不了链接：跳过而不是红
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return
      throw err
    }
    withHome(home, () => {
      const local = readLocalConfig({ dir: cfg, authPath: join(cfg, 'auth.json') })
      expect(local.files.map((f) => f.rel)).toEqual(['skills/SKILL.md'])
      const staging = mkdtempSync(join(tmpdir(), 'ocrc-stage-'))
      const staged = stageConfigFiles({
        sourceDir: local.dir,
        destDir: staging,
        files: local.files.map((f) => f.rel),
        sources: syncEntrySources(),
      })
      expect(staged).toEqual(['skills/SKILL.md'])
      expect(readFileSync(join(staging, 'skills', 'SKILL.md'), 'utf-8')).toBe('{ real content }')
    })
  })

  it('only deletes peer-only files that were explicitly named', () => {
    const { dir, authPath } = localTree({ 'command/keep.md': 'k' })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerPlain([['x', 'command/gone.md'], [local.files[0]!.hash, 'command/keep.md']])
    const planned = planConfigSync(local, peer)
    expect(planned.deletes).toEqual([])
    expect(planned.notes.join('\n')).toContain('不会被动')

    const withDelete = planConfigSync(local, peer, { deletes: ['command/gone.md', 'command/never-existed.md'] })
    expect(withDelete.deletes).toEqual(['command/gone.md'])
  })

  it('says nothing will happen when the peer already matches', () => {
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ model: 'a/b' }), 'command/x.md': 'x' })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({ model: 'a/b' }),
      files: [
        [local.files.find((f) => f.rel === 'opencode.json')!.hash, 'opencode.json'],
        [local.files.find((f) => f.rel === 'command/x.md')!.hash, 'command/x.md'],
      ],
    })
    const plan = planConfigSync(local, peer)
    expect(plan.configChanged).toBe(false)
    expect(plan.files).toEqual([])
  })

  it('never rewrites a commented peer config by default, and names what will be shadowed', () => {
    // This peer's opencode.jsonc documents platform differences across three
    // machines — its comments are the user's own documentation. Writing JSON
    // over it would silently destroy them, so we land in opencode.json and say
    // which keys the commented layer will keep overriding.
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ model: 'local', theme: 'local-theme' }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({ permission: { edit: 'ask' } }),
      jsonc: '// 三端同步：WSL / VM / Windows\n{\n  "theme": "peer-theme"\n}',
      files: [['h1', 'opencode.json'], ['h2', 'opencode.jsonc']],
    })
    const plan = planConfigSync(local, peer)
    expect(plan.basename).toBe('opencode.json')
    expect(plan.commentsWillBeLost).toBeUndefined()
    expect(plan.shadowed).toEqual(['theme'])
    expect(plan.notes.join('\n')).toContain('注释是你的文档')
    expect(plan.notes.join('\n')).toContain('theme')

    // The explicit opt-in writes the commented file and says the comments go.
    const opted = planConfigSync(local, peer, { preferCommentedTarget: true })
    expect(opted.basename).toBe('opencode.jsonc')
    expect(opted.commentsWillBeLost).toBe(true)
    expect(opted.shadowed).toEqual([])
  })

  it('offers peer-only collection keys as delete candidates and removes only what was named', () => {
    // The panel has no provider delete (upstream ships add/edit/disable), so a
    // sync is the only way to express "remove it" — but never implicitly: the
    // diff offers the candidates, the caller names them.
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ provider: { mine: { options: {} } } }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({
        provider: { mine: { options: {} }, 'peer-only': { options: {} } },
        mcp: { servers: { acc: { type: 'local' } } },
      }),
    })
    const offered = planConfigSync(local, peer)
    expect(offered.keyDeleteCandidates).toEqual([
      { collection: 'mcp.servers', key: 'acc' },
      { collection: 'provider', key: 'peer-only' },
    ])
    expect(offered.keyDeletes.removed).toEqual([])
    expect((offered.merged as Record<string, any>).provider['peer-only']).toBeTruthy()
    expect(offered.notes.join('\n')).toContain('要删得显式勾选')

    const applied = planConfigSync(local, peer, { keyDeletes: ['provider:peer-only', 'provider:never-existed'] })
    expect(applied.keyDeletes.removed).toEqual(['provider:peer-only'])
    expect((applied.merged as Record<string, any>).provider['peer-only']).toBeUndefined()
    expect((applied.merged as Record<string, any>).provider.mine).toBeTruthy()
    expect((applied.merged as Record<string, any>).mcp.servers.acc).toBeTruthy() // not named → kept
    expect(applied.configChanged).toBe(true)
    expect(applied.notes.join('\n')).toContain('按你的选择删除')
    expect(applied.notes.join('\n')).toContain('没有对应项')
  })

  it('reports peer-only keys across the whole pushed surface, and deletes by any dot path', () => {
    // 起因（2026-10 实况）：v1 时代留在对端的两枚键（compaction.tail_turns、顶层
    // subagent_depth）不在任何集合里，于是每次 sync 都"看不见"地活着。报告面补齐到
    // 整份文档，但删除仍然**只报告、永远显式**（C2 不变）。
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ compaction: { auto: true }, nested: { a: { b: {} } }, theme: 'x' }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({
        compaction: { auto: true, tail_turns: 2 },
        nested: { a: { b: { c: 1 } } },
        subagent_depth: 1,
        peerBlock: { any: { thing: 1 } },
        theme: 'x',
      }),
    })
    const offered = planConfigSync(local, peer)
    // 深度 ≤ 2 才报（可操作的粒度）；只在远端的容器按容器本身报（删它 = 删整块）
    expect(offered.keyDeleteCandidates).toEqual([
      { collection: '', key: 'peerBlock' },
      { collection: '', key: 'subagent_depth' },
      { collection: 'compaction', key: 'tail_turns' },
    ])
    expect((offered.merged as Record<string, any>).compaction.tail_turns).toBe(2) // 默认只报告，不自动删

    // 显式点名才删；`:` 与 `.` 都是路径分隔符；没点名的一律留着
    const applied = planConfigSync(local, peer, {
      keyDeletes: ['compaction.tail_turns', 'subagent_depth', 'nested.a.b.c', 'nope.nothing'],
    })
    expect(applied.keyDeletes.removed).toEqual(['compaction.tail_turns', 'subagent_depth', 'nested.a.b.c'])
    expect((applied.merged as Record<string, any>).compaction.tail_turns).toBeUndefined()
    expect((applied.merged as Record<string, any>).compaction.auto).toBe(true) // 兄弟键不动
    expect((applied.merged as Record<string, any>).subagent_depth).toBeUndefined()
    expect((applied.merged as Record<string, any>).peerBlock).toBeTruthy() // 未点名 → 留着
    expect(applied.notes.join('\n')).toContain('没有对应项')
  })

  it('findShadowedKeys reports at a depth a person can act on', () => {
    const higher = { provider: { deepseek: { options: { baseURL: 'a' } }, ollama: {} }, model: 'x' }
    const merged = { provider: { deepseek: { options: { baseURL: 'b' } }, ollama: {} }, model: 'x', theme: 't' }
    expect(findShadowedKeys(higher, merged)).toEqual(['provider.deepseek'])
  })

  it('writes an uncommented peer .jsonc, which is the layer that wins', () => {
    // A peer-side opencode.jsonc overrides its opencode.json (source-verified
    // load order), so a merged document written to the .json would be silently
    // overridden. With no comments to lose, we write the .jsonc.
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ model: 'local' }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({
      json: JSON.stringify({ permission: { edit: 'ask' } }),
      jsonc: JSON.stringify({ theme: 'dark' }),
      files: [['h1', 'opencode.json'], ['h2', 'opencode.jsonc']],
    })
    const plan = planConfigSync(local, peer)
    expect(plan.basename).toBe('opencode.jsonc')
    expect(plan.files).toEqual(['opencode.jsonc'])
    expect(plan.merged).toMatchObject({ model: 'local', permission: { edit: 'ask' }, theme: 'dark' })
    expect(plan.notes.join('\n')).toContain('低优先级层')
  })
})

// ── §2.5：白名单修剪 + 源映射（方案 A）────────────────────────────────────────

describe('sync whitelist: prune + source map (方案 A, 计划 §2.5)', () => {
  it('① 白名单快照：恰六项，仅 skills 带 localSource', () => {
    // 修剪是行为变更的锚点：多一项=修剪回流，少一项=误伤。skills 的源映射是
    // 方案 A 的全部机制（控制端零链接，清单明写来源）。
    expect(INSTANCE_SYNC_ENTRIES).toEqual([
      { entry: 'opencode.json' },
      { entry: 'opencode.jsonc' },
      { entry: 'AGENTS.md' },
      { entry: 'CLAUDE.md' },
      { entry: 'command' },
      { entry: 'skills', localSource: '~/.agents/skills' },
    ])
  })

  it('② skills 的字节在配置目录之外（localSource）：仍以 skills/… 进 plan.files', () => {
    const home = tmp()
    const cfg = tmp() // 配置目录里故意不放 skills/ —— 下面的断言只能来自源映射
    const skillMd = join(home, '.agents', 'skills', 'demo', 'SKILL.md')
    mkdirSync(dirname(skillMd), { recursive: true })
    writeFileSync(skillMd, 'outside body')
    writeFileSync(join(cfg, 'opencode.json'), JSON.stringify({ model: 'a/b' }))
    withHome(home, () => {
      const local = readLocalConfig({ dir: cfg, authPath: join(cfg, 'auth.json') })
      expect(existsSync(join(cfg, 'skills'))).toBe(false)
      expect(local.warnings).toEqual([])
      expect(local.files.map((f) => f.rel)).toEqual(['opencode.json', 'skills/demo/SKILL.md'])
      const plan = planConfigSync(local, peerPlain([]))
      expect(plan.files).toContain('skills/demo/SKILL.md')
    })
  })

  it('③ 全管线：readLocalConfig(源映射) → plan → stage 落盘 9 件且与外部源一致；apply 远端路径仍是相对 skills/', () => {
    const home = tmp()
    const cfg = tmp()
    const srcRoot = join(home, '.agents', 'skills')
    const wanted: string[] = []
    for (const skill of ['pdf', 'ppt-master', 'xlsx']) {
      for (const rel of [`${skill}/SKILL.md`, `${skill}/reference.md`, `${skill}/scripts/run.sh`]) {
        mkdirSync(dirname(join(srcRoot, rel)), { recursive: true })
        writeFileSync(join(srcRoot, rel), `body of ${rel}\n`)
        wanted.push(`skills/${rel}`)
      }
    }
    expect(wanted).toHaveLength(9)
    withHome(home, () => {
      const local = readLocalConfig({ dir: cfg, authPath: join(cfg, 'auth.json') })
      expect(local.files.map((f) => f.rel).sort()).toEqual([...wanted].sort())
      const plan = planConfigSync(local, peerPlain([]))
      expect(plan.files.sort()).toEqual([...wanted].sort())
      const staging = mkdtempSync(join(tmpdir(), 'ocrc-stage-'))
      const staged = stageConfigFiles({
        sourceDir: local.dir,
        destDir: staging,
        files: plan.files,
        sources: syncEntrySources(),
      })
      expect(staged.sort()).toEqual([...wanted].sort())
      // 内容与外部源逐字节一致（读的是 ~/.agents/skills，不是配置目录里的影子）
      for (const rel of wanted) {
        expect(readFileSync(join(staging, rel)))
          .toEqual(readFileSync(join(srcRoot, rel.slice('skills/'.length))))
      }
      // 远端路径不变：apply 脚本把 tar 里的相对名安到对端配置目录 $D 下；
      // 源路径（.agents）绝不进 apply 脚本 —— 对端只认相对名 skills/。
      const apply = buildConfigApplyScript()
      expect(apply).toContain('cd "$S"')
      expect(apply).toContain('tgt="$D/$rel"')
      expect(apply).not.toContain('.agents')
    })
  })

  it('④ 读取脚本内嵌名称清单：两条构建行都展开为 entry 名，绝无 [object Object]', () => {
    // 触点 :184 的兜底测试：条目是对象后，漏 .map(e => e.entry) 会静默产出
    // `[object Object] …`（TS 不报错）—— 对端 find 全失败、config-diff 永不零差异。
    const script = buildPeerConfigReadScript()
    const line = `for e in opencode.json opencode.jsonc AGENTS.md CLAUDE.md command skills; do`
    expect(script).toContain(line)
    expect(script.split(line)).toHaveLength(3) // 恰两处（快路径 + 兜底路径）
    expect(script).not.toContain('[object Object]')
  })

  it('⑤ localSource 缺目录 → 显式报警（readLocalConfig.warnings，并随 plan.notes 露出）', () => {
    const home = tmp() // 没有 .agents
    const cfg = tmp()
    withHome(home, () => {
      const local = readLocalConfig({ dir: cfg, authPath: join(cfg, 'auth.json') })
      expect(local.warnings).toHaveLength(1)
      expect(local.warnings[0]).toContain('skills')
      expect(local.warnings[0]).toContain('~/.agents/skills')
      // 报警不是空话：该条目确实没进比对面
      expect(local.files.every((f) => !f.rel.startsWith('skills/'))).toBe(true)
      const plan = planConfigSync(local, peerPlain([['aaaaaaaaaaaaaaaa', 'skills/peer-only.md']]))
      expect(plan.notes.join('\n')).toContain('~/.agents/skills')
      expect(plan.files).toEqual([])
    })
  })
})

describe('staging and the peer-side scripts', () => {
  it('stages only what changed, with the merged config in place of the local one', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ model: 'local' }),
      'skill/a.md': 'a',
      'agent/b.md': 'b',
      'command/c.md': 'c',
    })
    const local = readLocalConfig({ dir, authPath })
    const dest = tmp()
    const staged = stageConfigFiles({
      sourceDir: local.dir,
      destDir: dest,
      files: ['skill/a.md', 'opencode.json'],
      mergedConfig: { basename: 'opencode.json', content: renderConfig({ model: 'merged' }) },
    })
    expect(staged.sort()).toEqual(['opencode.json', 'skill/a.md'])
    expect(JSON.parse(readFileSync(join(dest, 'opencode.json'), 'utf-8')).model).toBe('merged')
    expect(readFileSync(join(dest, 'skill/a.md'), 'utf-8')).toBe('a')
    expect(() => readFileSync(join(dest, 'agent/b.md'), 'utf-8')).toThrow()
  })

  it('staging never copies the raw local config doc — only the merged one', () => {
    const { dir } = localTree({ 'opencode.json': JSON.stringify({ model: 'raw-local' }) })
    const dest = tmp()
    const staged = stageConfigFiles({
      sourceDir: dir,
      destDir: dest,
      files: ['opencode.json', 'skill/x.md'],
      mergedConfig: { basename: 'opencode.json', content: renderConfig({ model: 'merged' }) },
    })
    expect(staged).toEqual(['opencode.json'])
    expect(JSON.parse(readFileSync(join(dest, 'opencode.json'), 'utf-8')).model).toBe('merged')
  })

  it('the apply script backs up before overwriting and before deleting', () => {
    const script = buildConfigApplyScript(["agent/old file.md", "skill/o'brien.md"])
    expect(script).toContain('$tgt.ocrc-bak')
    expect(script).toContain('rm -f "$tgt"')
    // Names come from the peer's own listing: a space or a quote must not turn
    // into a second command.
    expect(script).toContain(`for rel in 'agent/old file.md' 'skill/o'\\''brien.md'; do`)
    const plain = buildConfigApplyScript()
    expect(plain).not.toContain('rm -f "$tgt"')
  })

  it('the auth push is a whitelist merge with in-script sha256 CAS (0600 + backup)', () => {
    const script = buildAuthPushScript('24.22.0', '1'.repeat(64))
    // CAS 期望指纹进脚本环境（全 sha 或 missing）；命令行不出现 key 形态
    expect(script).toContain(`CAS_EXPECT='${'1'.repeat(64)}'`)
    expect(script).not.toMatch(/sk-|apiKey/)
    // 对端 node 缺失 → 零写入回报，绝不退回整份覆盖
    expect(script.indexOf('NODE-MISSING')).toBeGreaterThan(-1)
    expect(script).not.toContain('cat >')
    // 合并程序本体 base64 内嵌：0600/备份/CAS 在程序源码里
    const prog = authMergeProgram()
    expect(prog).toContain('.ocrc-bak')
    expect(prog).toContain('0o600')
    expect(prog).toContain('CONFLICT')
    expect(parseAuthMergeResult('MERGED updated=2 kept=1')).toEqual({ kind: 'merged', updated: 2, kept: 1 })
    expect(parseAuthMergeResult('CONFLICT cafe')).toEqual({ kind: 'conflict' })
    expect(parseAuthMergeResult('NODE-MISSING')).toEqual({ kind: 'node-missing' })
    expect(parseAuthMergeResult('nothing')).toEqual({ kind: 'unknown' })
  })
})

describe('auth 漂移探测 v2（引擎 DB 凭据为准，明文不出对端）', () => {
  const FP = 'a'.repeat(12)
  const FP2 = 'b'.repeat(12)

  it('绑定运行脚本：启动器极小（argv 只剩解码+执行）、编排（定位器→node 门→程序体）只经 stdin；引擎门早退路径如实', () => {
    const run = buildAuthSyncRunScript('24.22.0', { mode: 'creds', appVersion: '2.11.0', instancePort: 2610, enginePath: '/home/u/ocrc/remote/engine/opencode', providers: false })
    // F1（win32 结构性）：单条 ssh argv 在 Windows CreateProcess 有 32,767 上限——
    // 启动器必须极小；编排脚本（含内嵌 base64 程序体）整体走 stdin。
    expect(run.command.length).toBeLessThan(2048)
    expect(run.command).toContain('OCRC-AUTHSYNC-RUN mode=creds')
    expect(run.command).toContain('base64 -d > "$T"')
    expect(run.command).not.toContain('socket:')
    expect(run.command).not.toContain('OCRC_PROVIDERS')
    const s = Buffer.from(run.payload, 'base64').toString('utf8')
    expect(s).toContain('OCRC-AUTHSYNC-RUN mode=creds')
    expect(s).toContain('socket:')
    // 引擎没跑/没密码/缺 runtime 都要如实报，不许伪装成 drift
    expect(s).toContain("echo 'ENGINE=runtime-missing'")
    // 程序体 base64 内嵌进 stdin 载荷；node 按文件执行（argv 无程序体）
    expect(s).toContain('base64 -d > "$PROG"')
    expect(s).toContain('"$N" "$PROG"')
    expect(s).not.toContain('-e "$(echo')
    // 密码只在对端进程间流动；命令行与载荷均零秘密词
    expect(run.command).not.toMatch(/OPENCODE_SERVER_PASSWORD/)
    expect(s).not.toMatch(/OPENCODE_SERVER_PASSWORD/)
    expect(s).not.toMatch(/curl/)
  })

  it('运行输出解析：AUTHFILE/ENGINE/BIND/GEN/CRED（含 active 位）+ 容错', () => {
    const view = parseAuthSyncRun([
      'AUTHFILE 5a3f43f632ab' + '0'.repeat(52),
      '1770000000',
      'DB=present',
      'LOCBEGIN',
      'HOME /home/u',
      'SELFUID 1000',
      'APPPORT 2610 A32',
      'LOCEND',
      'BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960',
      'GEN phase=bind ok=1',
      'ENGINE=running',
      'CREDS phase=pre',
      `CRED deepseek 1 ${FP} 35 5499`,
      `CRED lmuai-glm 0 ${FP2} 67 0a9c`,
      'CRED wechat 1 no-key(oauth)',
      'GEN phase=post ok=1',
      'RUN_DONE',
    ].join('\n'))
    expect(view.authFile && view.authFile !== 'missing' ? view.authFile.sha : undefined).toHaveLength(64)
    expect(view.db).toBe('present')
    expect(view.engine).toBe('running')
    expect(view.bind).toMatchObject({ ok: true, engine: '3000:1100:40960' })
    expect(view.gen).toEqual({ bind: true, post: true })
    expect(view.transcript?.home).toBe('/home/u')
    expect(view.creds).toEqual([
      { id: 'deepseek', active: '1', fp: FP, len: 35, tail4: '5499' },
      { id: 'lmuai-glm', active: '0', fp: FP2, len: 67, tail4: '0a9c' },
      { id: 'wechat', active: '1' },
    ])
    expect(view.credsPre).toHaveLength(3)
    expect(view.runDone).toBe(true)
    const downView = parseAuthSyncRun('AUTHFILE=MISSING\nDB=missing\nBIND=unknown reason=no-app-listener\nENGINE=not-running\nRUN_DONE')
    expect(downView.authFile).toBe('missing')
    expect(downView.engine).toBe('not-running')
    expect(downView.bind).toEqual({ ok: false, reason: 'no-app-listener' })
    expect(parseAuthSyncRun('ENGINE=running\nCREDS parse-fail').credsParseFail).toBe(true)
    expect(parseAuthSyncRun('').engine).toBe('probe-fail')
    // 无 RUN_DONE → runDone false（回执丢失面）
    expect(parseAuthSyncRun('ENGINE=running').runDone).toBe(false)
  })

  it('绑定失败原因码 → 人读文案映射齐全（白名单）', () => {
    for (const code of ['no-managed-paths', 'no-app-listener', 'multi-app-listener', 'app-not-managed', 'uid-mismatch', 'no-opencode-binary', 'bin-mismatch', 'no-serve', 'multi-serve', 'chain-broken', 'no-engine', 'multi-engine', 'engine-no-listen', 'engine-port-unknown']) {
      expect(BINDING_REASON_TEXT[code]).toBeTruthy()
    }
  })

  it('v2 决策表：引擎没跑=unknown；旧 key/缺行=drift 点名；全等=match；对端多出不动；活动位规则', () => {
    const running = (creds: Array<{ id: string; active?: '0' | '1' | '?'; fp?: string; len?: number; tail4?: string }>) => ({ authFile: undefined, engine: 'running' as const, creds })
    const act = (c: { id: string; fp?: string; len?: number; tail4?: string }) => ({ ...c, active: '1' as const })
    // 引擎没跑：不是 drift 也不是 match
    for (const engine of ['not-running', 'no-password', 'runtime-missing', 'probe-fail'] as const) {
      const v = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: { authFile: undefined, engine, creds: [] } })
      expect(v.sync).toBe('unknown')
    }
    // 终审R9#7：用户可见 reason 用「运行时 node」，不夹 runtime node 内部词
    const rm = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: { authFile: undefined, engine: 'runtime-missing', creds: [] } })
    expect(rm.reason).toContain('运行时 node')
    expect(rm.reason).not.toContain('runtime node')
    expect(decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: { authFile: undefined, engine: 'running', creds: [], credsParseFail: true } }).sync).toBe('unknown')
    // 旧 key（EL7 实证形态）：fp 不等 → drift 且点名带尾号
    const stale = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'deepseek', fp: FP2, len: 35, tail4: '5499' })]) })
    expect(stale.sync).toBe('drift')
    expect(stale.reason).toContain('deepseek')
    expect(stale.reason).toContain('5499')
    // 引擎里没有该 provider（无活动行）→ drift
    const missing = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'other', fp: FP })]) })
    expect(missing.sync).toBe('drift')
    expect(missing.reason).toContain('引擎里没有')
    // 唯一性只数活动行：良性 inactive 历史（active='0'）不计
    const benign = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([{ id: 'deepseek', active: '0', fp: FP2, len: 35, tail4: '5499' }, act({ id: 'deepseek', fp: FP })]) })
    expect(benign.sync).toBe('match')
    // 多活动行 → unknown（同 id 两行活动凭据）
    const multi = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'deepseek', fp: FP }), act({ id: 'deepseek', fp: FP2 })]) })
    expect(multi.sync).toBe('unknown')
    expect(multi.reason).toContain('活动凭据')
    // 活动位不可读 → unknown；integrationID 不可用（?）→ unknown 不回退
    expect(decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([{ id: 'deepseek', active: '?', fp: FP }]) }).sync).toBe('unknown')
    expect(decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: '?', fp: FP })]) }).sync).toBe('unknown')
    // 全等 → match；引擎里多出的（对端自建）不算 drift，reason 报备
    const ok = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'deepseek', fp: FP }), act({ id: 'wawapi-glm', fp: FP2 })]) })
    expect(ok.sync).toBe('match')
    expect(ok.reason).toContain('1 个远程机器自建')
  })

  it('enginePushEntries：type=api 才推，oauth 跳过点名', () => {
    const raw = JSON.stringify({
      deepseek: { type: 'api', key: 'k1' },
      github: { type: 'oauth', access: 'x', refresh: 'y' },
      nokey: { type: 'api' },
    })
    const { providers, skippedOauth } = enginePushEntries(raw)
    expect(providers).toEqual([{ id: 'deepseek', key: 'k1' }])
    expect(skippedOauth).toEqual(['github', 'nokey'])
    expect(() => enginePushEntries('not-json')).toThrow()
  })
})

describe('the merge engine itself', () => {
  it('arrays and scalars are replaced whole, objects merge leaf-wise', () => {
    expect(mergeSticky({ a: [1, 2], b: { c: 1, d: 2 } }, { a: [3], b: { c: 9 } }))
      .toEqual({ a: [3], b: { c: 9, d: 2 } })
  })

  it('an undefined value means "leave it alone"', () => {
    expect(mergeSticky({ a: 1 }, { a: undefined as never })).toEqual({ a: 1 })
  })

  it('stripLiteralSecrets only touches MCP environment keys that look like credentials', () => {
    const { config, replaced } = stripLiteralSecrets({
      mcp: { servers: { s: { environment: { TOKEN: 'x', HOSTNAME: 'h', ALREADY: '{env:ALREADY}' } } } },
    })
    const env = (config.mcp as Record<string, any>).servers.s.environment
    expect(env.TOKEN).toBe('{env:TOKEN}')
    expect(env.HOSTNAME).toBe('h')
    expect(env.ALREADY).toBe('{env:ALREADY}')
    expect(replaced).toHaveLength(1)
  })
})

// ── 0.11: ignore table ────────────────────────────────────────────────────────

describe('ignore patterns', () => {
  it('matches directory rules at the root and at any depth with the leading **', () => {
    const m = compileIgnoreMatcher(['**/__pycache__/'])
    expect(m('skills/x/scripts/__pycache__/tml.pyc')).toBe(true)
    expect(m('__pycache__/a.pyc')).toBe(true)
    expect(m('skills/x/scripts/__pycache__')).toBe(false) // files only reach us
    expect(m('skills/x/SKILL.md')).toBe(false)
  })

  it('a slash-containing directory rule anchors at the root', () => {
    const m = compileIgnoreMatcher(['skills/ppt-master/'])
    expect(m('skills/ppt-master/SKILL.md')).toBe(true)
    expect(m('other/skills/ppt-master/SKILL.md')).toBe(false)
  })

  it('a bare directory name matches at any depth (gitignore semantics)', () => {
    const m = compileIgnoreMatcher(['__pycache__/'])
    expect(m('a/b/__pycache__/x.pyc')).toBe(true)
    expect(m('__pycache__/x.pyc')).toBe(true)
  })

  it('exact root files, any-depth names and single-segment wildcards', () => {
    const m = compileIgnoreMatcher(['AGENTS.md', '**/tokenscope.md', 'command/exact.md'])
    expect(m('AGENTS.md')).toBe(true)
    expect(m('command/AGENTS.md')).toBe(true) // no slash in the pattern → any depth
    expect(m('command/tokenscope.md')).toBe(true)
    expect(m('a/deep/tokenscope.md')).toBe(true)
    expect(m('command/exact.md')).toBe(true)
    expect(m('other/command/exact.md')).toBe(false) // interior slash → rooted
  })

  it('an empty table matches nothing', () => {
    const m = compileIgnoreMatcher([])
    expect(m('__pycache__/x.pyc')).toBe(false)
  })

  it('sanitize: posix separators, foo/** folds to the directory rule, junk dropped', () => {
    const windowsStyle = 'reeve' + String.fromCharCode(92) + 'fallback.jsonc'
    expect(sanitizeIgnorePaths([windowsStyle, 'skills/big/**', '/abs/path', 'a/../b', '**', '', 'skills/big/**']))
      .toEqual(['reeve/fallback.jsonc', 'skills/big/'])
  })
})


// ── 0.11: pull (peer → control side) ─────────────────────────────────────────

describe('pull scripts and tar parsing', () => {
  it('isSafeConfigRel rejects everything that could walk out or smuggle a drive', () => {
    const backslash = 'a' + String.fromCharCode(92) + 'b'
    for (const bad of ['', '..', '../x', 'a/../../b', '/abs', 'C:/x', backslash, 'a//b', 'a/', 'a/.', './a']) {
      expect(isSafeConfigRel(bad), JSON.stringify(bad)).toBe(false)
    }
    for (const good of ['AGENTS.md', 'skills/a/b/c.md', 'skills/with space.md', '.directory']) {
      expect(isSafeConfigRel(good)).toBe(true)
    }
  })

  it('the pull script quotes paths, reports size first, and streams tar only when real', () => {
    const real = buildPeerPullScript(["skills/a b.md", "command/t'x.md"])
    expect(real).toContain('D="$HOME/.config/opencode"')
    expect(real).toContain("'skills/a b.md'")
    // A quote inside a path must not become a second command: shell-escaped as '\''.
    expect(real).toMatch(/'command\/t'\\''x\.md'/)
    expect(real).toContain('PULL_SIZE')
    expect(real).toContain('tar czf -')
    const dry = buildPeerPullScript(['AGENTS.md'], { dryRun: true })
    expect(dry).toContain('PULL_SIZE')
    expect(dry).not.toContain('tar czf -')
  })

  it('parsePullSize splits the preamble from the gzip body; failures name the missing paths', () => {
    const { bytes, gzip } = parsePullSize(Buffer.from(`PULL_SIZE 4096\nxxxxxxxx`, 'latin1'))
    expect(bytes).toBe(4096)
    expect(gzip.toString('latin1')).toBe('xxxxxxxx')
    expect(parsePullFailures('PULL_MISSING skills/gone.md\nPULL_ERR boom')).toBe('远程机器已不存在：skills/gone.md；boom')
  })

  /** Minimal GNU-tar writer: exactly the format the parser accepts (ustar
   *  header, GNU longname for >100-char names, 512 alignment, end blocks). */
  function tarOf(entries: Array<{ name: string; content?: Buffer; type?: string }>): Buffer {
    const blocks: Buffer[] = []
    const padTo512 = (data: Buffer): Buffer[] => {
      const p = (512 - (data.length % 512)) % 512
      return p > 0 ? [data, Buffer.alloc(p)] : [data]
    }
    const headerFor = (name: string, size: number, type: string): Buffer => {
      const h = Buffer.alloc(512)
      h.write(name.slice(0, 100), 0, 'utf-8')
      h.write('0000644\0', 100, 'ascii')
      h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
      h.write(type, 156, 'ascii')
      h.write('ustar ', 257, 'ascii')
      let sum = 0
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!
      h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
      return h
    }
    for (const e of entries) {
      let name = e.name
      if (name.length >= 100) {
        const data = Buffer.from(`${name}\0`, 'utf-8')
        blocks.push(headerFor('././@LongLink', data.length, 'L'), ...padTo512(data))
        name = name.slice(0, 99)
      }
      const content = e.content ?? Buffer.alloc(0)
      blocks.push(headerFor(name, e.type === '5' ? 0 : content.length, e.type ?? '0'))
      if (e.type !== '5') blocks.push(...padTo512(content))
    }
    blocks.push(Buffer.alloc(1024))
    return Buffer.concat(blocks)
  }

  it('extracts regular files, honors GNU longname, skips links and out-of-scope entries', () => {
    const longName = `skills/${'very/'.repeat(30)}deep.md`
    const tar = tarOf([
      { name: 'skills/a.md', content: Buffer.from('hello') },
      { name: longName, content: Buffer.from('deep!') },
      { name: 'skills/', type: '5' },
      { name: 'a/../../evil.md', content: Buffer.from('x') },
      { name: 'elsewhere/x.md', content: Buffer.from('y') },
    ])
    const r = extractConfigTar(tar, ['skills'])
    expect(r.files.map((f) => f.rel).sort()).toEqual([longName, 'skills/a.md'].sort())
    expect(r.files.find((f) => f.rel === 'skills/a.md')!.content.toString()).toBe('hello')
    expect(r.files.find((f) => f.rel === longName)!.content.toString()).toBe('deep!')
    expect(r.dirs).toContain('skills')
    const kinds = r.skipped.map((s) => s.type)
    expect(kinds).toContain('unsafe-name')
    expect(kinds).toContain('out-of-scope')
  })

  it('a corrupted header fails loudly instead of half-applying', () => {
    const tar = tarOf([{ name: 'skills/a.md', content: Buffer.from('hello') }])
    tar[10] = tar[10]! ^ 0xff
    expect(() => extractConfigTar(tar, ['skills'])).toThrow(/校验失败/)
  })

  it('gunzipCapped round-trips what gzipSync produced', () => {
    expect(gunzipCapped(gzipSync(Buffer.from('round-trip'))).toString()).toBe('round-trip')
  })
})
