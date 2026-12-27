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
 *     a component keeps exactly ONE entry on the peer, its directory
 *     entry: same-package npm specs and object entries fold into it;
 *   · deletions happen only when named, and are reversible (`.ocrc-bak`);
 *   · a hash we could not compute is "cannot tell", never "identical".
 */

type PlanOpts = Parameters<typeof planConfigSync>[2]

/** Fixture: the peer-side directory entry for the component reeve. */
const REEVE_DIR = '/home/demo/.ocrc/components/reeve/package'
/** Same-package identity of component reeve: directory entries take the component name, npm specs drop the version (scope preserved). */
const isReeve = (entry: unknown): boolean => {
  const pkg = pluginEntryPackage(entry)
  const n = pkg === null ? null : nameOf(pkg)
  return n === 'reeve' || n === '@bd7pil/reeve'
}
/** Number of entries resolving to @bd7pil/reeve — counted by package name, not by entry identity:
 *  the apply-registered object entry and the componentPlugins-generated object entry can be
 *  value-equal yet distinct references, which a Set dedup cannot collapse. */
const reeveCount = (plugins: unknown): number => (Array.isArray(plugins) ? plugins.filter(isReeve) : []).length

const tmp = () => mkdtempSync(join(tmpdir(), 'ocrc-cfg-'))

/** "~" expands via HOME/USERPROFILE — tests point HOME at a fixture directory and restore it afterwards.
 *  Each vitest test file runs in its own worker, so this manual save/restore only has to cover
 *  sequential execution within this file. */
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
          '/home/demo/.ocrc/components/reeve/package',
          'plain@2.0.0',
        ],
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: ['/home/demo/.ocrc/components/reeve/package'] }) })
    const plan = planConfigSync(local, peer, {
      componentPlugins: ['/home/demo/.ocrc/components/reeve/package'],
      componentNames: ['reeve', 'opencode-deep-memory'],
      // Same-package stripping of npm specs keys off nameOf (scope preserved) — the npm name is
      // supplied by the caller together with the component identity (the manifest's engine plugin
      // spec minus its version), not hardcoded to a scope.
      componentSpecNames: ['@bd7pil/reeve', '@bd7pil/opencode-deep-memory'],
    })
    const merged = plan.merged as Record<string, unknown>
    // The peer can only resolve the directory entry: the package spec would be a
    // plugin that can never load on an air-gapped machine.
    expect(merged.plugins).toEqual(['/home/demo/.ocrc/components/reeve/package', 'plain@2.0.0'])
  })

  it('keeps object entries ({package, options}) in the merge', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        plugins: [{ package: 'some-npm-plugin@1.0.0', options: { a: 1 } }, 'plain@2.0.0'],
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: ['/home/demo/.ocrc/components/reeve/package'] }) })
    const plan = planConfigSync(local, peer, {
      componentPlugins: ['/home/demo/.ocrc/components/reeve/package'],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    const merged = plan.merged as Record<string, unknown>
    // Local object entries whose package is not a component are merged into merged.plugins
    // verbatim — a claimed "synced" must be the truth.
    expect(merged.plugins).toEqual([
      '/home/demo/.ocrc/components/reeve/package',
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
    // Bare sync (no component-source derivation ran, localPluginDrops not passed): the syntactic fallback still never hands local paths to the peer.
    const plan = planConfigSync(local, peer, {})
    const merged = plan.merged as Record<string, unknown>
    expect(merged.plugins).toEqual(['/ours/other'])
    expect(plan.notes.join('\n')).toContain('local-path plugin entries are not synced to the remote machine')
  })

  // ── Directory-entry survival rule ──────────────────────────────
  // A component keeps exactly ONE plugins entry on the peer, and that entry is the directory
  // entry (…/.ocrc/components/<n>/package). Premise: the peer already has that component
  // directory, or this run will install it. While the premise holds, other shapes of the same
  // package (a local npm spec, a {package, options} object, the directory entry generated this
  // run) do not become separate entries; their options deep-merge into the surviving one. When
  // the premise fails (the peer has no such directory), the local npm spec syncs verbatim.
  // An empty name list means a bare sync: component names are inferred from the peer's
  // directory entries via nameOf.
  it('peer-side object entries survive a bare sync unchanged', () => {
    const peerObject = { package: 'some-npm-plugin@1.0.0', options: { a: 1, nested: { b: 2 } } }
    const reeveObject = { package: REEVE_DIR, options: { gate: { port: 18080 } } }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: ['@bd7pil/reeve@0.5.0', 'plain@2.0.0'] }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = () => peerRead({ json: JSON.stringify({ plugins: [peerObject, reeveObject] }) })
    // Both bare-sync call shapes must hold: derivation never ran (localPluginDrops not passed)
    // and derivation produced nothing (CLI/panel pass an empty list).
    for (const opts of [{}, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peer(), opts)
      const plugins = (plan.merged as Record<string, unknown>).plugins
      // The peer's two object entries survive verbatim in place; the local same-package npm spec
      // does not become its own entry (exactly one reeve); unrelated npm specs merge in as usual.
      expect(plugins).toEqual([peerObject, reeveObject, 'plain@2.0.0'])
      expect(reeveCount(plugins)).toBe(1)
    }
  })

  it('cross-shape dedup: peer object entry + local npm spec collapse to exactly one entry by package name under --with-components', () => {
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: ['@bd7pil/reeve@0.5.0', 'plain@2.0.0'] }) })
    const local = readLocalConfig({ dir, authPath })
    // The object entry the apply step registered on the peer: it carries a peer-side deployment fact key.
    const peer = peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] }) })
    // The object entry componentPlugins generates this run: same package, same path, a distinct
    // reference and different values (package-level defaults). JSON value-equality dedup cannot
    // catch this pair — only counting by package name keeps exactly one entry.
    const componentEntry = { package: REEVE_DIR, options: { agents: { hideBuiltins: true } } }
    const plan = planConfigSync(local, peer, {
      componentPlugins: [componentEntry],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    })
    const plugins = (plan.merged as Record<string, unknown>).plugins as unknown[]
    // Count by "entries resolving to @bd7pil/reeve" (npm specs by resolved name, object entries
    // by package path), not by entry identity — value-equal distinct references defeat Set dedup.
    expect(reeveCount(plugins)).toBe(1)
    expect(plugins).toEqual([
      // The peer's directory entry survives (same position, same path); options deep-merge: peer-only keys are kept, incoming keys are folded in.
      { package: REEVE_DIR, options: { gate: { port: 18080 }, agents: { hideBuiltins: true } } },
      'plain@2.0.0',
    ])
    expect(plan.managedPlugins).toEqual([componentEntry])
    // With the manifest identity the match is exact — the notes must not carry the "no manifest" disclaimer.
    expect(plan.notes.join('\n')).toContain('keeps a single directory entry')
    // Same-package matching keeps the scope; the retired scope-stripping wording must never return.
    expect(plan.notes.join('\n')).not.toContain('strip the scope')
    // On a same-named key the incoming value wins (same semantics as the install path's
    // mergePeerPluginEntries); the peer's string-form directory entry is upgraded to an object
    // once options arrive — still exactly one entry.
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

  it('without --with-components (empty componentNames) the directory entry is still the only entry left', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: ['@bd7pil/reeve@0.1.2', 'plain@2.0.0'] }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = () => peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) })
    // An empty list = the caller brought no components (bare CLI sync / panel derivation found
    // nothing). A reeve directory entry among the peer's plugins means "the peer has the
    // component directory", so the premise of the survival rule holds: the component name is
    // inferred from the directory entry via nameOf, the local same-package npm spec does not
    // become its own entry, and the peer's directory entry survives.
    for (const opts of [{}, { componentPlugins: [REEVE_DIR] }, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peer(), opts)
      const plugins = (plan.merged as Record<string, unknown>).plugins
      expect(plugins).toEqual([REEVE_DIR, 'plain@2.0.0'])
      expect(reeveCount(plugins)).toBe(1)
      // The fold must be explained: why the local npm spec never reached the peer — and the
      // notes must say this is the no-manifest unscoped-name match (a bare sync only holds the
      // peer's directory entry).
      expect(plan.notes.join('\n')).toContain('`@bd7pil/reeve@0.1.2`')
      expect(plan.notes.join('\n')).toContain('pass --with-components for exact matching')
    }
  })

  it('idempotence: planning again with the merged result as the new peer yields configChanged=false', () => {
    const make = (plugins: unknown[]) => readLocalConfig(localTree({ 'opencode.json': JSON.stringify({ theme: 'dark', plugins }) }))
    const withComponents = {
      componentPlugins: [{ package: REEVE_DIR, options: { agents: { hideBuiltins: true } } }],
      componentNames: ['reeve'],
      componentSpecNames: ['@bd7pil/reeve'],
    }
    const cases: Array<{ label: string; local: LocalConfigState; first: unknown; opts: PlanOpts }> = [
      {
        label: 'with --with-components: peer object entry + local npm spec + directory entry generated this run',
        local: make(['@bd7pil/reeve@0.5.0', 'plain@2.0.0']),
        first: { plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] },
        opts: withComponents,
      },
      {
        label: 'bare sync: local object entry options fold into the peer directory entry',
        local: make([{ package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }, 'plain@2.0.0']),
        first: { plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] },
        opts: { localPluginDrops: [] },
      },
    ]
    for (const c of cases) {
      const first = planConfigSync(c.local, peerRead({ json: JSON.stringify(c.first) }), c.opts)
      expect(first.configChanged, c.label).toBe(true)
      // Write the merged result back as the peer's config and plan once more: nothing may change
      // any more (otherwise every sync would rewrite the peer file and leave a pointless .ocrc-bak).
      const second = planConfigSync(c.local, peerRead({ json: JSON.stringify(first.merged) }), c.opts)
      expect(second.configChanged, c.label).toBe(false)
      expect(second.files, c.label).toEqual([])
      expect(reeveCount((second.merged as Record<string, unknown>).plugins), c.label).toBe(1)
    }
  })

  it('the npm spec is kept when the peer lacks the component directory', () => {
    const make = (plugins: unknown[]) => readLocalConfig(localTree({ 'opencode.json': JSON.stringify({ plugins }) }))
    // (a) Bare sync with no reeve directory entry among the peer's plugins → the premise fails, the npm spec syncs verbatim.
    const bare = planConfigSync(make(['@bd7pil/reeve@0.5.0']), peerRead({ json: JSON.stringify({ plugins: ['unrelated@1.0.0'] }) }), {})
    expect((bare.merged as Record<string, unknown>).plugins).toEqual(['unrelated@1.0.0', '@bd7pil/reeve@0.5.0'])
    // A peer-side npm spec (even the same package and scope) does not prove the component directory exists there — only a directory entry counts.
    const npmOnly = planConfigSync(make(['@bd7pil/reeve@0.5.0']), peerRead({ json: JSON.stringify({ plugins: ['@bd7pil/reeve@0.1.0'] }) }), {})
    expect((npmOnly.merged as Record<string, unknown>).plugins).toEqual(['@bd7pil/reeve@0.1.0', '@bd7pil/reeve@0.5.0'])
    // (b) With --with-components the peer probe misses: the caller supplies no entry for reeve,
    //     so the npm spec is kept; widget, probed in the same batch, still collapses to its
    //     directory entry.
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

  it('local object entries are synced (package not a component: merged into merged.plugins verbatim)', () => {
    const object = { package: 'some-npm-plugin@1.0.0', options: { a: 1, nested: { b: 2 } } }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: [object, 'plain@2.0.0'] }) })
    const local = readLocalConfig({ dir, authPath })
    for (const opts of [{}, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peerRead(), opts)
      // Object entries must actually reach the merged output — the "synced" claim has to be true.
      expect((plan.merged as Record<string, unknown>).plugins).toEqual([object, 'plain@2.0.0'])
      expect(plan.configChanged).toBe(true)
    }
  })

  it('bare sync: local object entry options fold into the peer directory entry; the peer string-form directory entry is upgraded to an object', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: [{ package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }] }),
    })
    const local = readLocalConfig({ dir, authPath })
    const fromObject = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { gate: { port: 18080 } } }] }) }), {})
    expect((fromObject.merged as Record<string, unknown>).plugins).toEqual([
      { package: REEVE_DIR, options: { gate: { port: 18080 }, foo: { a: 1 } } },
    ])
    // Peer-only keys are kept, an incoming same-named key wins; the string form is upgraded to an object.
    const fromString = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) }), {})
    expect((fromString.merged as Record<string, unknown>).plugins).toEqual([{ package: REEVE_DIR, options: { foo: { a: 1 } } }])
    const wins = planConfigSync(local, peerRead({ json: JSON.stringify({ plugins: [{ package: REEVE_DIR, options: { foo: { a: 0 }, only: 1 } }] }) }), {})
    expect((wins.merged as Record<string, unknown>).plugins).toEqual([{ package: REEVE_DIR, options: { foo: { a: 1 }, only: 1 } }])
  })

  it('when the peer has no directory entry yet, the directory entry written this run carries the local options (accumulated, then merged) and the caller object is not mutated', () => {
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
    // "This run will install it" is the same premise: the local npm spec folds into the directory
    // entry written this run (the local entry precedes the component entry; its options
    // accumulate and merge once the directory entry appears).
    expect((plan.merged as Record<string, unknown>).plugins).toEqual([
      { package: REEVE_DIR, options: { agents: { hideBuiltins: true }, foo: { a: 1 } } },
    ])
    expect(plan.notes.join('\n')).toContain('options were merged into the directory entry')
    // The caller's component entry object must not be mutated (managedPlugins reports exactly it).
    expect(componentEntry).toEqual({ package: REEVE_DIR, options: { agents: { hideBuiltins: true } } })
    expect(plan.managedPlugins).toEqual([componentEntry])
  })

  it('same-package matching boundaries: a bare sync has no manifest (unscoped-name match; ambiguous candidates are never guessed); with components the manifest identity matches exactly', () => {
    const make = (plugins: unknown[]) => readLocalConfig(localTree({ 'opencode.json': JSON.stringify({ plugins }) }))
    const withDir = () => peerRead({ json: JSON.stringify({ plugins: [REEVE_DIR] }) })
    // reeve-tools ends in a different name than the component reeve: no code path folds it.
    const tools = planConfigSync(make(['reeve-tools@1.0.0']), withDir(), {})
    expect((tools.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR, 'reeve-tools@1.0.0'])
    // With --with-components the manifest identity is `reeve` + `@bd7pil/reeve`; `@other/reeve`
    // is not on that list so it does not match — the negative case holds on the peer entry too:
    // it syncs verbatim and no peer entry is deleted.
    const exact = planConfigSync(make(['@other/reeve@1.0.0', '@bd7pil/reeve@0.5.0']), withDir(), {
      componentPlugins: [REEVE_DIR], componentNames: ['reeve'], componentSpecNames: ['@bd7pil/reeve'],
    })
    expect((exact.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR, '@other/reeve@1.0.0'])
    // Bare sync: the component name can only be inferred from the directory entry; a scoped npm
    // name whose unscoped name matches counts as the same package (the match takes the final
    // path segment). It only decides whether the local entry becomes its own entry — a lone
    // `@other/reeve` is folded in, and the notes say this is the no-manifest match; pass
    // --with-components for an exact decision.
    const lone = planConfigSync(make(['@other/reeve@1.0.0']), withDir(), {})
    expect((lone.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR])
    expect(lone.notes.join('\n')).toContain('matched by its unscoped name')
    // More than one npm name matching the unscoped name → cannot tell which one is the component's: all sync verbatim, and the notes say so.
    const ambiguous = planConfigSync(make(['@bd7pil/reeve@0.5.0', '@other/reeve@1.0.0']), withDir(), {})
    expect((ambiguous.merged as Record<string, unknown>).plugins).toEqual([REEVE_DIR, '@bd7pil/reeve@0.5.0', '@other/reeve@1.0.0'])
    expect(ambiguous.notes.join('\n')).toContain("cannot tell which entry is component `reeve`'s npm name")
  })

  it('local-path entries are never written to the peer — even when the caller passes an empty list (the real CLI bare-sync shape)', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({ plugins: ['./local/plugin', { package: '/abs/thing', options: { a: 1 } }, 'plain@2.0.0'] }),
    })
    const local = readLocalConfig({ dir, authPath })
    // Without --with-components the CLI's sync-config derives nothing and the bridge still passes
    // localPluginDrops (an empty array) — the syntactic fallback must not relent just because
    // derivation ran: a local path can never resolve on the peer.
    for (const opts of [{}, { localPluginDrops: [] }]) {
      const plan = planConfigSync(local, peerRead(), opts)
      expect((plan.merged as Record<string, unknown>).plugins).toEqual(['plain@2.0.0'])
      expect(plan.notes.join('\n')).toContain('local-path plugin entries are not synced to the remote machine')
      expect(plan.notes.join('\n')).toContain('./local/plugin')
    }
  })

  it('folding does not mutate the peer or local config objects (peer.effective still feeds the hasChanges comparison)', () => {
    const peerEntry = { package: REEVE_DIR, options: { gate: { port: 18080 } } }
    const localEntry = { package: '@bd7pil/reeve@0.5.0', options: { foo: { a: 1 } } }
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ plugins: [localEntry] }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead({ json: JSON.stringify({ plugins: [peerEntry] }) })
    const before = structuredClone({ peer: peer.effective.plugins, local: local.effective.plugins })
    const plan = planConfigSync(local, peer, { localPluginDrops: [] })
    // The surviving entry in the merge carries the folded-in options, yet neither side's parsed config object has a single key changed.
    expect((plan.merged as Record<string, unknown>).plugins).toEqual([
      { package: REEVE_DIR, options: { gate: { port: 18080 }, foo: { a: 1 } } },
    ])
    expect({ peer: peer.effective.plugins, local: local.effective.plugins }).toEqual(before)
  })

  it('rewrites MCP env secrets to {env:…} and leaves provider keys alone', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        mcp: { servers: { gh: { command: 'x', environment: { GITHUB_TOKEN: 'example-token' } } } },
        provider: { deepseek: { options: { apiKey: 'example-secret' } } },
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()
    const plan = planConfigSync(local, peer)
    const merged = plan.merged as Record<string, any>
    expect(merged.mcp.servers.gh.environment.GITHUB_TOKEN).toBe('{env:GITHUB_TOKEN}')
    // Provider keys belong in auth.json (C3); rewriting them here would break a
    // working provider with a reference nobody defines.
    expect(merged.provider.deepseek.options.apiKey).toBe('example-secret')
    expect(plan.secretsReplaced).toEqual([{ path: 'mcp.servers.gh.environment.GITHUB_TOKEN', env: 'GITHUB_TOKEN' }])
  })

  it('applies per-peer provider baseURL rewrites only when asked (C2b)', () => {
    const { dir, authPath } = localTree({ 'opencode.json': JSON.stringify({ provider: { deepseek: { options: { baseURL: 'https://public' } } } }) })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()
    const untouched = planConfigSync(local, peer)
    expect((untouched.merged as Record<string, any>).provider.deepseek.options.baseURL).toBe('https://public')

    const rewritten = planConfigSync(local, peer, { providerBaseUrl: { deepseek: 'http://192.0.2.9:8080' } })
    expect((rewritten.merged as Record<string, any>).provider.deepseek.options.baseURL).toBe('http://192.0.2.9:8080')
    expect(rewritten.baseUrlRewrites).toEqual([{ provider: 'deepseek', from: 'https://public', to: 'http://192.0.2.9:8080' }])
  })

  it('rewrites the v2 plural shape too: providers.<id>.settings.baseURL (C2b)', () => {
    const { dir, authPath } = localTree({
      'opencode.json': JSON.stringify({
        providers: {
          reeve: { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'http://127.0.0.1:18080/v1' } },
          'glm-relay': { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'https://api.example.net/v1' } },
        },
      }),
    })
    const local = readLocalConfig({ dir, authPath })
    const peer = peerRead()

    // Unnamed providers are left untouched.
    const untouched = planConfigSync(local, peer)
    const untouchedProviders = (untouched.merged as Record<string, any>).providers
    expect(untouchedProviders['glm-relay'].settings.baseURL).toBe('https://api.example.net/v1')
    expect(untouched.baseUrlRewrites).toEqual([])

    // Naming a provider rewrites only that one; the other (reeve's local loopback endpoint) stays as-is.
    const rewritten = planConfigSync(local, peer, { providerBaseUrl: { 'glm-relay': 'http://192.0.2.9:8080/v1' } })
    const merged = (rewritten.merged as Record<string, any>).providers
    expect(merged['glm-relay'].settings.baseURL).toBe('http://192.0.2.9:8080/v1')
    expect(merged.reeve.settings.baseURL).toBe('http://127.0.0.1:18080/v1')
    expect(rewritten.baseUrlRewrites).toEqual([{ provider: 'glm-relay', from: 'https://api.example.net/v1', to: 'http://192.0.2.9:8080/v1' }])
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
    const rewritten = planConfigSync(local, peer, { providerBaseUrl: { deepseek: 'http://192.0.2.9:8080' } })
    const merged = rewritten.merged as Record<string, any>
    expect(merged.provider.deepseek.options.baseURL).toBe('http://192.0.2.9:8080')
    expect(merged.providers.deepseek.settings.baseURL).toBe('http://192.0.2.9:8080')
    expect(rewritten.baseUrlRewrites).toEqual([
      { provider: 'deepseek', from: 'https://new.example/v1', to: 'http://192.0.2.9:8080' },
      { provider: 'deepseek', from: 'https://old.example', to: 'http://192.0.2.9:8080' },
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
        provider: { 'glm-relay': { options: { baseURL: 'https://api.example.net/v1' } } },
        providers: { 'stale-relay': { package: '@ai-sdk/openai-compatible', settings: { baseURL: 'http://203.0.113.9:1/v1' } } },
      }),
    })
    const plan = planConfigSync(local, peer)
    const offered = plan.keyDeleteCandidates.map((c) => `${c.collection}:${c.key}`)
    expect(offered).toContain('provider:glm-relay')
    expect(offered).toContain('providers:stale-relay')

    // Only an explicitly named key is deleted (C2); afterwards the peer no longer has the entry.
    const merged = planConfigSync(local, peer, { keyDeletes: ['providers:stale-relay'] }).merged as Record<string, any>
    expect(merged.providers['stale-relay']).toBeUndefined()
    expect(merged.providers.reeve).toBeDefined()
  })

  it('prunes the whitelist: superseded names and legacy declarations do not travel', () => {
    // Pruned: agent/skill/agents (old names superseded by skills/command), oh-my-opencode-slim.json,
    // reeve.jsonc and reeve/ (declaration files from an earlier engine generation) — even when
    // they still sit in the config directory they never enter the sync. Runtime state (~/.reeve/)
    // has never been included; unchanged.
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
    // Links can only appear on the localSource side (e.g. ~/.agents/skills being a link in a
    // legacy or fallback layout): walkEntry stats and staging copies files, and both dereference
    // links — the peer must receive real directory contents, and copying symlinks verbatim on
    // Windows would additionally require elevation (EPERM).
    const home = tmp()
    const cfg = tmp()
    const realDir = join(home, 'real-skills')
    mkdirSync(realDir, { recursive: true })
    writeFileSync(join(realDir, 'SKILL.md'), '{ real content }')
    mkdirSync(join(home, '.agents'), { recursive: true })
    try {
      symlinkSync(realDir, join(home, '.agents', 'skills'), 'junction')
    } catch (err) {
      // Some environments (no permission / containers) cannot create links: skip rather than fail.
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
    expect(planned.notes.join('\n')).toContain('left alone')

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
      jsonc: '// sync notes across WSL / VM / Windows\n{\n  "theme": "peer-theme"\n}',
      files: [['h1', 'opencode.json'], ['h2', 'opencode.jsonc']],
    })
    const plan = planConfigSync(local, peer)
    expect(plan.basename).toBe('opencode.json')
    expect(plan.commentsWillBeLost).toBeUndefined()
    expect(plan.shadowed).toEqual(['theme'])
    expect(plan.notes.join('\n')).toContain('comments are your documentation')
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
    expect(offered.notes.join('\n')).toContain('removal requires an explicit selection')

    const applied = planConfigSync(local, peer, { keyDeletes: ['provider:peer-only', 'provider:never-existed'] })
    expect(applied.keyDeletes.removed).toEqual(['provider:peer-only'])
    expect((applied.merged as Record<string, any>).provider['peer-only']).toBeUndefined()
    expect((applied.merged as Record<string, any>).provider.mine).toBeTruthy()
    expect((applied.merged as Record<string, any>).mcp.servers.acc).toBeTruthy() // not named → kept
    expect(applied.configChanged).toBe(true)
    expect(applied.notes.join('\n')).toContain('removed as you chose')
    expect(applied.notes.join('\n')).toContain('had no matching entry')
  })

  it('reports peer-only keys across the whole pushed surface, and deletes by any dot path', () => {
    // Peer-only keys that belong to no known collection (e.g. compaction.tail_turns and a
    // top-level subagent_depth left by older versions) used to survive every sync invisibly.
    // The report now covers the whole document, but deletion stays report-only and always
    // explicit (C2).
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
    // Only depth ≤ 2 is reported (actionable granularity); a peer-only container is reported as the container itself (deleting it removes the whole block).
    expect(offered.keyDeleteCandidates).toEqual([
      { collection: '', key: 'peerBlock' },
      { collection: '', key: 'subagent_depth' },
      { collection: 'compaction', key: 'tail_turns' },
    ])
    expect((offered.merged as Record<string, any>).compaction.tail_turns).toBe(2) // report-only by default, no automatic deletion

    // Only explicitly named keys are deleted; both `:` and `.` are path separators; anything unnamed is kept.
    const applied = planConfigSync(local, peer, {
      keyDeletes: ['compaction.tail_turns', 'subagent_depth', 'nested.a.b.c', 'nope.nothing'],
    })
    expect(applied.keyDeletes.removed).toEqual(['compaction.tail_turns', 'subagent_depth', 'nested.a.b.c'])
    expect((applied.merged as Record<string, any>).compaction.tail_turns).toBeUndefined()
    expect((applied.merged as Record<string, any>).compaction.auto).toBe(true) // sibling keys untouched
    expect((applied.merged as Record<string, any>).subagent_depth).toBeUndefined()
    expect((applied.merged as Record<string, any>).peerBlock).toBeTruthy() // not named → kept
    expect(applied.notes.join('\n')).toContain('had no matching entry')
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
    expect(plan.notes.join('\n')).toContain('lower-priority layer')
  })
})

// ── sync whitelist: pruning + source mapping ────────────────────────────────────────

describe('sync whitelist: prune + source map', () => {
  it('whitelist snapshot: exactly six entries, only skills carries a localSource', () => {
    // This snapshot anchors pruning behavior: an extra entry means pruning regressed, a missing
    // one means over-pruning. The skills source mapping is the whole mechanism: zero links on
    // the control side, and the manifest states the source explicitly.
    expect(INSTANCE_SYNC_ENTRIES).toEqual([
      { entry: 'opencode.json' },
      { entry: 'opencode.jsonc' },
      { entry: 'AGENTS.md' },
      { entry: 'CLAUDE.md' },
      { entry: 'command' },
      { entry: 'skills', localSource: '~/.agents/skills' },
    ])
  })

  it('skills bytes live outside the config directory (localSource): they still enter plan.files as skills/…', () => {
    const home = tmp()
    const cfg = tmp() // deliberately no skills/ inside the config directory — the assertion below can only come from the source map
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

  it('full pipeline: readLocalConfig (source map) → plan → stage writes 9 files matching the external source; apply keeps peer-side paths relative to skills/', () => {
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
      // Content matches the external source byte for byte (read from ~/.agents/skills, not a shadow copy inside the config directory)
      for (const rel of wanted) {
        expect(readFileSync(join(staging, rel)))
          .toEqual(readFileSync(join(srcRoot, rel.slice('skills/'.length))))
      }
      // Peer-side paths are unchanged: the apply script lands the tar's relative names under the
      // peer config directory $D; the source path (.agents) never enters the apply script — the
      // peer only knows the relative skills/ names.
      const apply = buildConfigApplyScript()
      expect(apply).toContain('cd "$S"')
      expect(apply).toContain('tgt="$D/$rel"')
      expect(apply).not.toContain('.agents')
    })
  })

  it("the read script's embedded name list: both build lines expand to entry names, never [object Object]", () => {
    // Regression guard: once entries are objects, a missing .map(e => e.entry) silently produces
    // `[object Object] …` (TypeScript will not complain) — every peer-side find would fail and
    // config-diff would never reach zero differences.
    const script = buildPeerConfigReadScript()
    const line = `for e in opencode.json opencode.jsonc AGENTS.md CLAUDE.md command skills; do`
    expect(script).toContain(line)
    expect(script.split(line)).toHaveLength(3) // exactly two occurrences (fast path + fallback path)
    expect(script).not.toContain('[object Object]')
  })

  it('a missing localSource directory → an explicit warning (readLocalConfig.warnings, surfaced through plan.notes)', () => {
    const home = tmp() // no .agents here
    const cfg = tmp()
    withHome(home, () => {
      const local = readLocalConfig({ dir: cfg, authPath: join(cfg, 'auth.json') })
      expect(local.warnings).toHaveLength(1)
      expect(local.warnings[0]).toContain('skills')
      expect(local.warnings[0]).toContain('~/.agents/skills')
      // The warning has teeth: the entry really is excluded from the diff surface.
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
    // The expected CAS fingerprint travels in the script environment (full sha or missing); no key-shaped string appears on the command line.
    expect(script).toContain(`CAS_EXPECT='${'1'.repeat(64)}'`)
    expect(script).not.toMatch(/sk-|apiKey/)
    // Peer node missing → a zero-write report; never a fallback to a whole-file overwrite.
    expect(script.indexOf('NODE-MISSING')).toBeGreaterThan(-1)
    expect(script).not.toContain('cat >')
    // The merge program body is base64-embedded: 0600/backup/CAS live in the program source.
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

describe('auth drift probe v2 (engine DB credentials are the source of truth; plaintext never leaves the peer)', () => {
  const FP = 'a'.repeat(12)
  const FP2 = 'b'.repeat(12)

  it('auth-sync run script: a minimal launcher (argv reduced to decode+execute), orchestration (locator → node gate → program body) travels entirely via stdin; engine-gate early exits are reported faithfully', () => {
    const run = buildAuthSyncRunScript('24.22.0', { mode: 'creds', appVersion: '2.11.0', instancePort: 2610, enginePath: '/home/demo/ocrc/remote/engine/opencode', providers: false })
    // Structural win32 constraint: a single ssh argv has a 32,767-character limit under Windows
    // CreateProcess — the launcher must stay tiny; the orchestration script (with the embedded
    // base64 program body) travels entirely via stdin.
    expect(run.command.length).toBeLessThan(2048)
    expect(run.command).toContain('OCRC-AUTHSYNC-RUN mode=creds')
    expect(run.command).toContain('base64 -d > "$T"')
    expect(run.command).not.toContain('socket:')
    expect(run.command).not.toContain('OCRC_PROVIDERS')
    const s = Buffer.from(run.payload, 'base64').toString('utf8')
    expect(s).toContain('OCRC-AUTHSYNC-RUN mode=creds')
    expect(s).toContain('socket:')
    // Engine not running / no password / missing runtime must be reported faithfully, never disguised as drift.
    expect(s).toContain("echo 'ENGINE=runtime-missing'")
    // The program body is base64-embedded into the stdin payload; node executes it from a file (no body in argv).
    expect(s).toContain('base64 -d > "$PROG"')
    expect(s).toContain('"$N" "$PROG"')
    expect(s).not.toContain('-e "$(echo')
    // The password flows only between peer-side processes; neither the command line nor the payload contains a secret word.
    expect(run.command).not.toMatch(/OPENCODE_SERVER_PASSWORD/)
    expect(s).not.toMatch(/OPENCODE_SERVER_PASSWORD/)
    expect(s).not.toMatch(/curl/)
  })

  it('run output parsing: AUTHFILE/ENGINE/BIND/GEN/CRED (including the active flag) plus fault tolerance', () => {
    const view = parseAuthSyncRun([
      'AUTHFILE 5a3f43f632ab' + '0'.repeat(52),
      '1770000000',
      'DB=present',
      'LOCBEGIN',
      'HOME /home/demo',
      'SELFUID 1000',
      'APPPORT 2610 A32',
      'LOCEND',
      'BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960',
      'GEN phase=bind ok=1',
      'ENGINE=running',
      'CREDS phase=pre',
      `CRED deepseek 1 ${FP} 35 demo`,
      `CRED glm-relay 0 ${FP2} 67 fake`,
      'CRED wechat 1 no-key(oauth)',
      'GEN phase=post ok=1',
      'RUN_DONE',
    ].join('\n'))
    expect(view.authFile && view.authFile !== 'missing' ? view.authFile.sha : undefined).toHaveLength(64)
    expect(view.db).toBe('present')
    expect(view.engine).toBe('running')
    expect(view.bind).toMatchObject({ ok: true, engine: '3000:1100:40960' })
    expect(view.gen).toEqual({ bind: true, post: true })
    expect(view.transcript?.home).toBe('/home/demo')
    expect(view.creds).toEqual([
      { id: 'deepseek', active: '1', fp: FP, len: 35, tail4: 'demo' },
      { id: 'glm-relay', active: '0', fp: FP2, len: 67, tail4: 'fake' },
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
    // No RUN_DONE → runDone false (the lost-receipt surface).
    expect(parseAuthSyncRun('ENGINE=running').runDone).toBe(false)
  })

  it('every binding failure reason code maps to human-readable text (whitelist)', () => {
    for (const code of ['no-managed-paths', 'no-app-listener', 'multi-app-listener', 'app-not-managed', 'uid-mismatch', 'no-opencode-binary', 'bin-mismatch', 'no-serve', 'multi-serve', 'chain-broken', 'no-engine', 'multi-engine', 'engine-no-listen', 'engine-port-unknown']) {
      expect(BINDING_REASON_TEXT[code]).toBeTruthy()
    }
  })

  it('v2 decision table: engine not running=unknown; stale key or missing row=drift naming the credential; full equality=match; peer-created extras stay; active-flag rules', () => {
    const running = (creds: Array<{ id: string; active?: '0' | '1' | '?'; fp?: string; len?: number; tail4?: string }>) => ({ authFile: undefined, engine: 'running' as const, creds })
    const act = (c: { id: string; fp?: string; len?: number; tail4?: string }) => ({ ...c, active: '1' as const })
    // Engine not running: neither drift nor match.
    for (const engine of ['not-running', 'no-password', 'runtime-missing', 'probe-fail'] as const) {
      const v = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: { authFile: undefined, engine, creds: [] } })
      expect(v.sync).toBe('unknown')
    }
    // The user-visible reason names the missing runtime node in plain words.
    const rm = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: { authFile: undefined, engine: 'runtime-missing', creds: [] } })
    expect(rm.reason).toContain('runtime node')
    expect(decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: { authFile: undefined, engine: 'running', creds: [], credsParseFail: true } }).sync).toBe('unknown')
    // Stale key: a different fingerprint → drift, with the reason naming the credential and its tail.
    const stale = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'deepseek', fp: FP2, len: 35, tail4: 'demo' })]) })
    expect(stale.sync).toBe('drift')
    expect(stale.reason).toContain('deepseek')
    expect(stale.reason).toContain('demo')
    // The engine has no row for this provider (no active row) → drift.
    const missing = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'other', fp: FP })]) })
    expect(missing.sync).toBe('drift')
    expect(missing.reason).toContain('no active credential in the engine')
    // Uniqueness counts only active rows: a benign inactive history (active='0') does not count.
    const benign = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([{ id: 'deepseek', active: '0', fp: FP2, len: 35, tail4: 'demo' }, act({ id: 'deepseek', fp: FP })]) })
    expect(benign.sync).toBe('match')
    // Multiple active rows → unknown (two active credential rows with the same id).
    const multi = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'deepseek', fp: FP }), act({ id: 'deepseek', fp: FP2 })]) })
    expect(multi.sync).toBe('unknown')
    expect(multi.reason).toContain('active credential rows')
    // Unreadable active flag → unknown; unusable integrationID (?) → unknown, no fallback.
    expect(decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([{ id: 'deepseek', active: '?', fp: FP }]) }).sync).toBe('unknown')
    expect(decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: '?', fp: FP })]) }).sync).toBe('unknown')
    // Full equality → match; extras in the engine (created on the peer itself) are not drift, the reason reports them.
    const ok = decideAuthSyncV2({ local: [{ id: 'deepseek', fp: FP }], probe: running([act({ id: 'deepseek', fp: FP }), act({ id: 'peer-relay', fp: FP2 })]) })
    expect(ok.sync).toBe('match')
    expect(ok.reason).toContain('created on the remote machine itself')
  })

  it('enginePushEntries: only type=api entries are pushed; oauth entries are skipped by name', () => {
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

// ── ignore table  ────────────────────────────────────────────────────────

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


// ── pull (peer → control side)  ─────────────────────────────────────────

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
    expect(parsePullFailures('PULL_MISSING skills/gone.md\nPULL_ERR boom')).toBe('no longer present on the remote machine: skills/gone.md; boom')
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
    expect(() => extractConfigTar(tar, ['skills'])).toThrow(/checksum failed/)
  })

  it('gunzipCapped round-trips what gzipSync produced', () => {
    expect(gunzipCapped(gzipSync(Buffer.from('round-trip'))).toString()).toBe('round-trip')
  })
})
