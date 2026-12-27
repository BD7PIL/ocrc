import { describe, expect, it } from 'vitest'

import {
  extractProviderExpectation, projectModelDeclaration, classifyProviderVerify,
} from '../../src/core/remote-instance-bridge.js'
import {
  parseProviderProbe, type ProviderProbeView,
} from '../../src/core/instance-config.js'

/**
 * The **classifier** for the provider/default-model definition face — a pure
 * function with every check pinned individually:
 *   - config location: only TARGET_SYNC-classified rows can satisfy the
 *     declaration evidence; two TARGET documents claiming the same key are
 *     decided by the last one in the response (highest-priority seq); an
 *     envelope mismatch → unknown;
 *   - activation accepts only auto/enabled/disabled; the row must exist in
 *     the /api/provider returned list (pinned contract: the returned list
 *     is itself the filtered available list, with no available field) and
 *     be auto/enabled → pass, disabled → partial; 'active' and other
 *     unknown values, like '?', are always unknown; a genuinely missing
 *     value is annotated;
 *   - package compares exactly against the v2-native
 *     providers.<id>.package; the legacy npm key keeps unknown ("legacy
 *     package source unverified");
 *   - default model: provable only when enabled is explicitly true and DEF
 *     carries the same pair; enabled missing → unknown; providers-only →
 *     partial naming "the control side specifies no default model".
 */

function expectation(o: {
  providers?: string[]
  packages?: Record<string, string>
  legacyNpm?: Record<string, string>
  model?: string
  state?: 'ok' | 'n/a' | 'refused'
  refusedReason?: string
}) {
  const projected = o.model ? projectModelDeclaration(o.model) : undefined
  return {
    state: o.state ?? 'ok' as const,
    providerKeys: o.providers ?? [],
    packageById: o.packages ?? {},
    legacyNpmById: o.legacyNpm ?? {},
    model: projected ? { raw: o.model!, ...projected } : undefined,
    refusedReason: o.refusedReason,
  }
}

function probe(o: {
  docs?: ProviderProbeView['docs']
  docsDone?: number
  docsBad?: boolean
  truncated?: number
  providers?: ProviderProbeView['providers']
  provDone?: number
  provBad?: boolean
  models?: ProviderProbeView['models']
  modelBad?: boolean
  def?: ProviderProbeView['def']
  endpoints?: ProviderProbeView['endpoints']
  envFail?: string[]
  deadline?: boolean
  delayedReread?: boolean
  provDelayedReread?: boolean
}): ProviderProbeView {
  return {
    docs: o.docs ?? [],
    docsDone: 'docsDone' in o ? o.docsDone : (o.docsBad ? undefined : (o.docs ?? []).length),
    docsBad: o.docsBad,
    truncated: o.truncated,
    providers: o.providers ?? [],
    provDone: 'provDone' in o ? o.provDone : (o.provBad ? undefined : (o.providers ?? []).length),
    provBad: o.provBad,
    provDelayedReread: o.provDelayedReread,
    models: o.models ?? [],
    modelBad: o.modelBad,
    def: 'def' in o ? o.def : { providerID: 'synth-a', modelID: 'mx' },
    endpoints: o.endpoints ?? [],
    envFail: o.envFail ?? [],
    deadline: o.deadline,
    delayedReread: o.delayedReread,
  }
}

/** TARGET document row (defaults supply a target-path hash and an incrementing seq). */
let seqCounter = 0
const DOC = (o: {
  cls?: ProviderProbeView['docs'][number]['cls']
  model?: string
  modelUnusable?: boolean
  variant?: string
  keys?: string[]
  keysUnusable?: boolean
  seq?: number
  sha8?: string
}): ProviderProbeView['docs'][number] => ({
  seq: o.seq ?? ++seqCounter,
  cls: o.cls ?? 'TARGET_SYNC',
  sha8: o.sha8 ?? Math.random().toString(16).slice(2, 10).padEnd(8, '0'),
  hasModel: o.model !== undefined || !!o.modelUnusable,
  modelUnusable: o.modelUnusable,
  model: o.model,
  variant: o.variant,
  providerKeys: o.keys ?? [],
  providerKeysUnusable: o.keysUnusable,
})
const OTHER = (o: { cls: ProviderProbeView['docs'][number]['cls']; model?: string; keys?: string[]; sha8?: string }) => DOC({ cls: o.cls, model: o.model, keys: o.keys, sha8: o.sha8 })

const PROV_ROW = (id: string, o: { activation?: string; package?: string; integrationID?: string; available?: boolean | '?' } = {}): ProviderProbeView['providers'][number] => ({
  id,
  activation: o.activation,
  package: o.package,
  integrationID: o.integrationID,
  available: o.available,
})

describe('extractProviderExpectation', () => {
  it('model declaration shapes: `p/m` and `p/m#v` strings are accepted; object {providerID, model, variant?} is projected', () => {
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/mx' } }).model).toMatchObject({ raw: 'synth-a/mx', providerID: 'synth-a', modelID: 'mx' })
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/org/deep/mx' } }).model).toMatchObject({ providerID: 'synth-a', modelID: 'org/deep/mx' })
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/mx#fast' } }).model).toMatchObject({ providerID: 'synth-a', modelID: 'mx', variant: 'fast', raw: 'synth-a/mx#fast' })
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: { providerID: 'synth-a', model: 'mx', variant: 'fast' } } }).model).toMatchObject({ providerID: 'synth-a', modelID: 'mx', variant: 'fast' })
    // shape mismatch → refused with a named reason
    for (const bad of [{}, 'noslash', 'a/', '/b', '/', 5, { providerID: 'a' }, { providerID: 5, model: 'mx' }]) {
      const e = extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: bad as unknown as string } })
      expect(e.state).toBe('refused')
      expect(e.refusedReason).toContain('model shape unsupported')
    }
  })
  it('provider/providers keys are unioned; package comes from the v2-native providers.<id>.package; the legacy provider.<id>.npm goes only into legacyNpm', () => {
    const e = extractProviderExpectation({
      layers: [{}], layerErrors: [],
      effective: {
        provider: { a: { npm: '@x/a' } },
        providers: { a: {}, b: { package: '@synth/b' }, c: { npm: '@legacy/c' } },
      },
    })
    expect(e.state).toBe('ok')
    expect(e.providerKeys.sort()).toEqual(['a', 'b', 'c'])
    expect(e.packageById).toEqual({ b: '@synth/b' })
    expect(e.legacyNpmById).toEqual({ a: '@x/a', c: '@legacy/c' })
  })
  it('config-layer parse failure → refused; providers-only → ok (the missing model becomes partial at the classifier); no configuration at all → n/a', () => {
    expect(extractProviderExpectation({ layers: [{}], layerErrors: ['opencode.jsonc parse failed'], effective: {} }).state).toBe('refused')
    const onlyProviders = extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { providers: { a: {} } } })
    expect(onlyProviders.state).toBe('ok')
    expect(onlyProviders.model).toBeUndefined()
    expect(extractProviderExpectation({ layers: [], layerErrors: [], effective: {} }).state).toBe('n/a')
  })
})

describe('classifyProviderVerify (config location / activation / package / default model)', () => {
  /** All-green baseline: TARGET document + activation=enabled available row + native package + model enabled + DEF carrying the same pair. */
  function green(o: { model?: string; keys?: string[]; pkg?: string | undefined } = {}): ProviderProbeView {
    const keys = o.keys ?? ['synth-a']
    return probe({
      docs: [DOC({ model: o.model ?? 'synth-a/mx', keys })],
      providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true, package: o.pkg === undefined ? '@synth/pa' : o.pkg, integrationID: 'synth-a' })],
      models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true, status: 'ready' }],
      def: { providerID: 'synth-a', modelID: 'mx' },
    })
  }
  const GREEN_EXP = () => expectation({ providers: ['synth-a'], packages: { 'synth-a': '@synth/pa' }, model: 'synth-a/mx' })

  it('baseline: TARGET declaration + activation/enabled available row + matching package + model enabled + DEF carrying the same pair → verified', () => {
    const r = classifyProviderVerify({
      expectation: GREEN_EXP(),
      probe: green(),
      effectiveIds: ['synth-a'],
      credentialIds: ['synth-a'],
    })
    expect(r.state).toBe('verified')
    expect(r.checks.every((c) => c.ok)).toBe(true)
  })

  it('json declaration A + jsonc declaration B: expecting B → verified (naming that the last document wins); expecting A → partial naming both documents', () => {
    const docs = [
      DOC({ model: 'synth-a/json-a', keys: ['synth-a'], sha8: 'json1111', seq: 1 }),
      DOC({ model: 'synth-a/json-b', keys: ['synth-a'], sha8: 'jsonc2222', seq: 2 }),
    ]
    const models = [{ providerID: 'synth-a', modelID: 'json-b', enabled: true, status: 'ready' }]
    const def = { providerID: 'synth-a', modelID: 'json-b' }
    const expB = expectation({ providers: ['synth-a'], model: 'synth-a/json-b' })
    const rB = classifyProviderVerify({ expectation: expB, probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models, def }), effectiveIds: [], credentialIds: [] })
    expect(rB.state).toBe('verified')
    expect(JSON.stringify(rB.checks)).toContain('jsonc2222')
    expect(JSON.stringify(rB.checks)).toContain('last document')
    const expA = expectation({ providers: ['synth-a'], model: 'synth-a/json-a' })
    const rA = classifyProviderVerify({ expectation: expA, probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models, def }), effectiveIds: [], credentialIds: [] })
    expect(rA.state).toBe('partial')
    expect(JSON.stringify(rA.checks)).toContain('jsonc2222')
    expect(JSON.stringify(rA.checks)).toContain('json1111')
  })

  it('CFGDOC without a TARGET-classified row → no declaration evidence (partial names the missing evidence)', () => {
    const docs = [OTHER({ cls: 'OTHER_LOADED', model: 'synth-a/mx', keys: ['synth-a'] }), OTHER({ cls: 'MANAGED_LAYER' })]
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models: [], def: { missing: true } }), effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('TARGET_SYNC')
    // a managed-layer declaration of the same key cannot substitute for TARGET evidence
  })

  it('a managed/unknown-origin layer declaration conflicts with the TARGET verdict and priority cannot be established → unknown', () => {
    const docs = [DOC({ model: 'synth-a/mx', keys: ['synth-a'], seq: 1, sha8: 'target11' }), OTHER({ cls: 'MANAGED_LAYER', model: 'other/other', sha8: 'managed9' })]
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models: [], def: { missing: true } }), effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('unknown')
    expect(JSON.stringify(r.checks)).toContain('unestablishable priority')
  })

  it('location envelope mismatch → unknown; budget deadline → unknown', () => {
    const r1 = classifyProviderVerify({ expectation: GREEN_EXP(), probe: green(), effectiveIds: [], credentialIds: [] })
    expect(r1.state).toBe('verified')
    const r2 = classifyProviderVerify({ expectation: GREEN_EXP(), probe: probe({ ...green(), envFail: ['/api/provider:no-envelope'] }), effectiveIds: [], credentialIds: [] })
    expect(r2.state).toBe('unknown')
    expect(r2.detail).toContain('location envelope')
    const r3 = classifyProviderVerify({ expectation: GREEN_EXP(), probe: probe({ ...green(), deadline: true }), effectiveIds: [], credentialIds: [] })
    expect(r3.state).toBe('unknown')
    expect(r3.detail).toContain('budget expired')
  })

  it('truncation (more than 16 documents) → unknown', () => {
    const r = classifyProviderVerify({ expectation: GREEN_EXP(), probe: { ...green(), truncated: 20 }, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('unknown')
    expect(JSON.stringify(r.checks)).toContain('CFGDOC_TRUNC')
  })

  /** Single-variable fixture: a green document set (TARGET declaration + model enabled + DEF same pair) with only the provider row varying. */
  const expWithModel = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
  const withRow = (row: ProviderProbeView['providers'][number]): ProviderProbeView => probe({
    docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
    providers: [row],
    models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
    def: { providerID: 'synth-a', modelID: 'mx' },
  })

  it('activation value range (pinned contract: the returned list is the available list): row present and auto/enabled → pass; disabled → partial; active/?/out-of-range → unknown; missing annotated; available is no longer a decision input', () => {
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'auto' })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
    // the available field is not part of the pinned contract (under 2.6.6
    // the returned list is itself the filtered available list, and measured
    // row keys carry no such field) — readable or not, it does not change
    // the verdict
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: false })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
    expect(JSON.stringify(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'disabled' })), effectiveIds: [], credentialIds: [] }).checks)).toContain('disabled')
    const rActive = classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'active' })), effectiveIds: [], credentialIds: [] })
    expect(rActive.state).toBe('unknown')
    expect(JSON.stringify(rActive.checks)).toContain('out of range')
    const rQ = classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: '?' })), effectiveIds: [], credentialIds: [] })
    expect(rQ.state).toBe('unknown')
    const rMiss = classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { available: true })), effectiveIds: [], credentialIds: [] })
    expect(rMiss.state).toBe('verified')
    expect(rMiss.checks.find((c) => c.id === 'provider:synth-a')?.reason).toContain('annotated')
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'auto' })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: '?' })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
  })

  it('each of the three states pinned (pinned-engine row shape, no available field): a deterministic mismatch keeps partial instead of being crushed to unknown; only unreadable evidence yields unknown; an enabled row → verified', () => {
    // pinned-engine measured row shape (id/integrationID/name/activation/
    // package/settings, no available field) projects to available=undefined
    const pinnedRow = PROV_ROW('synth-a', { activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a' })
    // case: DEF deterministically differs from the expectation (failPartial)
    // — the retired available gate used to crush this to unknown; after the
    // fix partial keeps its band
    const defDiff = probe({
      docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
      providers: [pinnedRow],
      models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
      def: { providerID: 'other', modelID: 'zz' },
    })
    const rDef = classifyProviderVerify({ expectation: expWithModel(), probe: defDiff, effectiveIds: [], credentialIds: [] })
    expect(rDef.state).toBe('partial')
    expect(JSON.stringify(rDef.checks)).toContain('≠ expected')
    // model list missing rows (snapshot not settled) → partial keeps its band
    const snapshot = probe({
      docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
      providers: [pinnedRow],
      models: [],
      def: { providerID: 'synth-a', modelID: 'mx' },
      delayedReread: true,
    })
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: snapshot, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    // evidence unreadable (activation '?') → unknown (crushing is legal here: the evidence is unobtainable)
    const unreadable = probe({
      docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
      providers: [PROV_ROW('synth-a', { activation: '?' })],
      models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
      def: { providerID: 'synth-a', modelID: 'mx' },
    })
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: unreadable, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    // pinned row shape + enabled → verified (under 2.6.6 an enabled provider can verify for the first time)
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(pinnedRow), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
  })

  it('package: exact v2-native comparison (configured-but-missing or unusable → unknown); a legacy npm key → unknown with "legacy package source unverified"', () => {
    const exp = (o: { packages?: Record<string, string>; legacyNpm?: Record<string, string> }) => expectation({ providers: ['synth-a'], model: 'synth-a/mx', ...o })
    const ok = classifyProviderVerify({ expectation: exp({ packages: { 'synth-a': '@synth/pa' } }), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, package: '@synth/pa' })), effectiveIds: [], credentialIds: [] })
    expect(ok.state).toBe('verified')
    const bad = classifyProviderVerify({ expectation: exp({ packages: { 'synth-a': '@synth/other' } }), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, package: '@synth/pa' })), effectiveIds: [], credentialIds: [] })
    expect(bad.state).toBe('partial')
    expect(JSON.stringify(bad.checks)).toContain('@synth/other')
    const missing = classifyProviderVerify({ expectation: exp({ packages: { 'synth-a': '@synth/pa' } }), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true })), effectiveIds: [], credentialIds: [] })
    expect(missing.state).toBe('unknown')
    const unusable = classifyProviderVerify({ expectation: exp({ packages: { 'synth-a': '@synth/pa' } }), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, package: '?' })), effectiveIds: [], credentialIds: [] })
    expect(unusable.state).toBe('unknown')
    const legacy = classifyProviderVerify({ expectation: exp({ legacyNpm: { 'synth-a': '@legacy/x' } }), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true })), effectiveIds: [], credentialIds: [] })
    expect(legacy.state).toBe('unknown')
    expect(JSON.stringify(legacy.checks)).toContain('legacy package source unverified')
  })

  it('hooking: integrationID in the effective list → ok; not in → partial; an unusable "?" → unknown with no fallback to entry.id; genuinely missing falls back to entry.id', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const ok = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, integrationID: 'synth-a' })), effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(ok.state).toBe('verified')
    const miss = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, integrationID: 'synth-a' })), effectiveIds: [], credentialIds: ['synth-a'] })
    expect(miss.state).toBe('partial')
    expect(JSON.stringify(miss.checks)).toContain("not in this round's effective list")
    const unusable = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, integrationID: '?' })), effectiveIds: [], credentialIds: ['synth-a'] })
    expect(unusable.state).toBe('unknown')
    expect(JSON.stringify(unusable.checks)).toContain('no fallback')
    // integrationID genuinely missing → the hook key falls back to entry.id
    const fallback = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true })), effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(fallback.state).toBe('verified')
    // a provider with no credential type → annotated
    const nocred = classifyProviderVerify({
      expectation: expectation({ providers: ['synth-c'], model: 'synth-a/mx' }),
      probe: probe({
        docs: [DOC({ keys: ['synth-c'] })],
        providers: [PROV_ROW('synth-c', { activation: 'enabled', available: true })],
        models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
        def: { providerID: 'synth-a', modelID: 'mx' },
      }),
      effectiveIds: [], credentialIds: ['synth-a'],
    })
    expect(nocred.checks.find((c) => c.id === 'hook:synth-c')?.reason).toContain('not applicable')
  })

  it('provider warm-up delayed re-read still missing → partial naming the provider context (provDelayedReread); without the flag the existing wording is kept', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const docs = [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })]
    const models = [{ providerID: 'synth-a', modelID: 'mx', enabled: true }]
    const def = { providerID: 'synth-a', modelID: 'mx' }
    const re = probe({ docs, providers: [], models, def, provDelayedReread: true })
    const r = classifyProviderVerify({ expectation: exp(), probe: re, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('still missing after delayed re-read')
    const noRe = probe({ docs, providers: [], models, def })
    const r2 = classifyProviderVerify({ expectation: exp(), probe: noRe, effectiveIds: [], credentialIds: [] })
    expect(r2.state).toBe('partial')
    expect(JSON.stringify(r2.checks)).not.toContain('delayed re-read')
  })

  it('default model: enabled missing → unknown (a DEF hit is not proof); disabled / DEF missing / mismatch → partial; DEF ? ? → unknown', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const base = green()
    const noEnabled = probe({ ...base, models: [{ providerID: 'synth-a', modelID: 'mx', enabled: undefined }] })
    const r1 = classifyProviderVerify({ expectation: exp(), probe: noEnabled, effectiveIds: [], credentialIds: [] })
    expect(r1.state).toBe('unknown')
    expect(JSON.stringify(r1.checks)).toContain('a DEF hit is not proof')
    const disabled = probe({ ...base, models: [{ providerID: 'synth-a', modelID: 'mx', enabled: false }] })
    expect(classifyProviderVerify({ expectation: exp(), probe: disabled, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    const enabledQ = probe({ ...base, models: [{ providerID: 'synth-a', modelID: 'mx', enabled: '?' }] })
    expect(classifyProviderVerify({ expectation: exp(), probe: enabledQ, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    const defMissing = probe({ ...base, def: { missing: true } })
    expect(classifyProviderVerify({ expectation: exp(), probe: defMissing, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    const defUnusable = probe({ ...base, def: { unusable: true } })
    expect(classifyProviderVerify({ expectation: exp(), probe: defUnusable, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    const defDiff = probe({ ...base, def: { providerID: 'other', modelID: 'zz' } })
    expect(classifyProviderVerify({ expectation: exp(), probe: defDiff, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
  })

  it('model list missing rows while the TARGET declaration and DEF both match → partial naming "the engine model snapshot may not have settled"', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const docs = [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })]
    const p = probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models: [], def: { providerID: 'synth-a', modelID: 'mx' }, delayedReread: true })
    const r = classifyProviderVerify({ expectation: exp(), probe: p, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain("model snapshot may not have settled")
  })

  it('providers-only (no model specified) → partial naming "the control side specifies no default model"', () => {
    const exp = expectation({ providers: ['synth-a'] })
    const r = classifyProviderVerify({
      expectation: exp,
      probe: green({ model: undefined }),
      effectiveIds: [],
      credentialIds: [],
    })
    expect(r.state).toBe('partial')
    expect(r.detail).toContain('the control side specifies no default model')
  })

  it('model shapes: slash-bearing IDs, object form and variant declarations each compare via projection; a variant mismatch → partial; DEF compares the model pair only', () => {
    const exp = expectation({ providers: ['synth-a'], model: 'synth-a/org/deep/mx#fast' })
    // protocol face: the mv column is the projected pid/mid; the variant has its own var column
    const docs = [DOC({ model: 'synth-a/org/deep/mx', variant: 'slow', keys: ['synth-a'] })]
    const r = classifyProviderVerify({
      expectation: exp,
      probe: probe({
        docs,
        providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })],
        models: [{ providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true }],
        def: { providerID: 'synth-a', modelID: 'org/deep/mx' },
      }),
      effectiveIds: [], credentialIds: [],
    })
    // DEF compares the model pair only → DEF never produces a variant failure; variants are compared on the document-declaration face only
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('the variant differs')
    // object-form expectation: after projection it carries the same semantics as the mv column
    const projected = projectModelDeclaration({ providerID: 'synth-a', model: 'org/deep/mx', variant: 'fast' })
    const expObj = { ...expectation({ providers: ['synth-a'] }), model: projected ? { raw: 'synth-a/org/deep/mx#fast', ...projected } : undefined }
    const rObj = classifyProviderVerify({
      expectation: expObj,
      probe: probe({
        docs: [DOC({ model: 'synth-a/org/deep/mx', variant: 'fast', keys: ['synth-a'] })],
        providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })],
        models: [{ providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true }],
        def: { providerID: 'synth-a', modelID: 'org/deep/mx' },
      }),
      effectiveIds: [], credentialIds: [],
    })
    expect(rObj.state).toBe('verified')
  })

  it('endpoint 404/503 wording is distinguished; n/a yields an empty checks list; a missing key in the providers union → partial', () => {
    const e404 = probe({ ...green(), endpoints: [{ endpoint: '/api/config', code: '404' }] })
    const r404 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: e404, effectiveIds: [], credentialIds: [] })
    expect(r404.state).toBe('unknown')
    expect(r404.detail).toContain('no such introspection endpoint')
    const e503 = probe({ ...green(), endpoints: [{ endpoint: '/api/model', code: '503' }] })
    const r503 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: e503, effectiveIds: [], credentialIds: [] })
    expect(r503.state).toBe('unknown')
    expect(r503.detail).toContain('engine not ready yet (HTTP 503) — rerun verify-auth later')
    const na = classifyProviderVerify({ expectation: expectation({ state: 'n/a' }), probe: probe({ docsBad: true }), effectiveIds: [], credentialIds: [] })
    expect(na.state).toBe('n/a')
    expect(na.checks).toEqual([])
    const missKey = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a', 'synth-b'] }), probe: green(), effectiveIds: [], credentialIds: [] })
    expect(missKey.state).toBe('partial')
    expect(JSON.stringify(missKey.checks)).toContain('missing expected key synth-b')
  })

  it('BAD markers / missing section counts → unknown', () => {
    const exp = expectation({ providers: ['synth-a'] })
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), docsBad: true }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), provBad: true }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), modelBad: true }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), provDone: undefined }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
  })
})

describe('parseProviderProbe (protocol integrity: count cross-checks / same-id contradictions / same-pair contradictions)', () => {
  it('text lines → structured view (current column shapes: seq/classification/available/active)', () => {
    const view = parseProviderProbe([
      'CFGDOC 1 TARGET_SYNC a1b2c3d4 1 synth-a/mx - synth-a,synth-b',
      'CFGDOC 2 DIR eefeff01 - - - -',
      'CFGDOC_DONE 2',
      'PROV synth-a enabled @synth/pa synth-a 1',
      'PROVDONE 1',
      'MODEL synth-a mx 1 ready',
      'DEF synth-a mx',
    ].join('\n'))
    expect(view.docs).toHaveLength(2)
    expect(view.docs[0]).toMatchObject({ seq: 1, cls: 'TARGET_SYNC', hasModel: true, model: 'synth-a/mx', providerKeys: ['synth-a', 'synth-b'] })
    expect(view.docs[1]).toMatchObject({ cls: 'DIR' })
    expect(view.docsDone).toBe(2)
    expect(view.providers[0]).toMatchObject({ id: 'synth-a', activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a', available: true })
    expect(view.models[0]).toMatchObject({ enabled: true })
    expect(view.def).toEqual({ providerID: 'synth-a', modelID: 'mx' })
    expect(view.envFail).toEqual([])
  })

  it('CFGDOC_DONE/PROVDONE counts disagreeing with the row counts → docsBad/provBad (the unknown face)', () => {
    const v1 = parseProviderProbe(['CFGDOC 1 TARGET_SYNC aa 0 - - -', 'CFGDOC_DONE 2'].join('\n'))
    expect(v1.docsBad).toBe(true)
    const v2 = parseProviderProbe(['PROV a enabled - - 1', 'PROVDONE 2'].join('\n'))
    expect(v2.provBad).toBe(true)
  })

  it('contradictory PROV rows for one id / contradictory MODEL rows for one pair → provBad/modelBad; - (genuinely missing) and ? (unusable) stay distinct columns', () => {
    const v1 = parseProviderProbe(['PROV a enabled - - 1', 'PROV a auto - - 1', 'PROVDONE 2'].join('\n'))
    expect(v1.provBad).toBe(true)
    const v2 = parseProviderProbe(['MODEL a m 1 ready', 'MODEL a m - ready', 'MODEL a m - ?'].join('\n'))
    expect(v2.modelBad).toBe(true)
    const v3 = parseProviderProbe(['PROV a ? ? ? ?'].join('\n'))
    expect(v3.providers[0]).toMatchObject({ activation: '?', package: '?', integrationID: '?', available: '?' })
    const v4 = parseProviderProbe(['PROV a - - - -'].join('\n'))
    expect(v4.providers[0]).toMatchObject({ activation: undefined, package: undefined, integrationID: undefined, available: undefined })
    const v5 = parseProviderProbe(['MODEL a m - ?'].join('\n'))
    expect(v5.models[0]?.enabled).toBeUndefined()
    const v6 = parseProviderProbe(['MODEL a m ? ?'].join('\n'))
    expect(v6.models[0]?.enabled).toBe('?')
  })

  it('ENVFAIL/DEADLINE/DELAYRE line parsing; pk=? → providerKeysUnusable; mv=? → modelUnusable', () => {
    const v = parseProviderProbe([
      'CFGDOC 1 TARGET_SYNC aa 1 ? ? ?',
      'CFGDOC_DONE 1',
      'ENVFAIL /api/provider no-envelope',
      'DEADLINE /api/model',
      'DELAYRE 1',
    ].join('\n'))
    expect(v.docs[0]).toMatchObject({ modelUnusable: true, providerKeysUnusable: true, hasModel: true, model: undefined })
    expect(v.envFail).toEqual(['/api/provider:no-envelope'])
    expect(v.deadline).toBe(true)
    expect(v.delayedReread).toBe(true)
  })
})
