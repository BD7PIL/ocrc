import { describe, expect, it } from 'vitest'

import {
  extractProviderExpectation, projectModelDeclaration, classifyProviderVerify,
} from '../../src/core/remote-instance-bridge.js'
import {
  parseProviderProbe, type ProviderProbeView,
} from '../../src/core/instance-config.js'

/**
 * Provider/默认模型定义核验的**判定器**（核验修正规格 §3–§4）——纯函数逐检查锁定：
 *   · 配置位置：只有 TARGET_SYNC 分类行可满足声明证据；两份 TARGET 文档同键按
 *     应答中最后（最高优先级 seq）文档裁决；信封不符 → unknown；
 *   · activation 只认 auto/enabled/disabled；行存在于 /api/provider 返回列表
 *     （钉版契约：返回列表即过滤后的可用列表，无 available 字段）∧
 *     auto/enabled → 通过，disabled → partial，'active' 等未知值与 '?'
 *     一律 unknown，真缺失注记；
 *   · package 用 v2 原生 providers.<id>.package 精确比对；旧 npm 键 =
 *     「旧格式包来源未核验」维持 unknown；
 *   · 默认模型：enabled 明确 true 且 DEF 同对才证明；enabled 缺失 unknown；
 *     providers-only partial 点名「控制端未指定默认模型」。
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

/** TARGET 文档行（默认提供目标路径哈希与递增 seq）。 */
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
  it('model 形状：`p/m` 与 `p/m#v` 字符串接受；对象 {providerID, model, variant?} 投影', () => {
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/mx' } }).model).toMatchObject({ raw: 'synth-a/mx', providerID: 'synth-a', modelID: 'mx' })
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/org/deep/mx' } }).model).toMatchObject({ providerID: 'synth-a', modelID: 'org/deep/mx' })
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/mx#fast' } }).model).toMatchObject({ providerID: 'synth-a', modelID: 'mx', variant: 'fast', raw: 'synth-a/mx#fast' })
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: { providerID: 'synth-a', model: 'mx', variant: 'fast' } } }).model).toMatchObject({ providerID: 'synth-a', modelID: 'mx', variant: 'fast' })
    // 形状不符 → refused 点名
    for (const bad of [{}, 'noslash', 'a/', '/b', '/', 5, { providerID: 'a' }, { providerID: 5, model: 'mx' }]) {
      const e = extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: bad as unknown as string } })
      expect(e.state).toBe('refused')
      expect(e.refusedReason).toContain('model 形状不支持')
    }
  })
  it('provider/providers 键并集；package 收 v2 原生 providers.<id>.package；旧 provider.<id>.npm 只进 legacyNpm', () => {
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
  it('配置层解析失败 → refused；providers-only → ok（缺模型由判定器 partial）；无任何配置 → n/a', () => {
    expect(extractProviderExpectation({ layers: [{}], layerErrors: ['opencode.jsonc 解析失败'], effective: {} }).state).toBe('refused')
    const onlyProviders = extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { providers: { a: {} } } })
    expect(onlyProviders.state).toBe('ok')
    expect(onlyProviders.model).toBeUndefined()
    expect(extractProviderExpectation({ layers: [], layerErrors: [], effective: {} }).state).toBe('n/a')
  })
})

describe('classifyProviderVerify（配置位置 / activation / package / 默认模型）', () => {
  /** 全绿基线：TARGET 文档 + activation=enabled 可用 + 原生 package + 模型 enabled + DEF 同对。 */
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

  it('基线：TARGET 声明 + activation/enabled 可用 + package 一致 + 模型 enabled + DEF 同对 → verified', () => {
    const r = classifyProviderVerify({
      expectation: GREEN_EXP(),
      probe: green(),
      effectiveIds: ['synth-a'],
      credentialIds: ['synth-a'],
    })
    expect(r.state).toBe('verified')
    expect(r.checks.every((c) => c.ok)).toBe(true)
  })

  it('json 声明 A + jsonc 声明 B：期望 B → verified（点名以最后文档为准）；期望 A → partial 点名两文档', () => {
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
    expect(JSON.stringify(rB.checks)).toContain('最后文档')
    const expA = expectation({ providers: ['synth-a'], model: 'synth-a/json-a' })
    const rA = classifyProviderVerify({ expectation: expA, probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models, def }), effectiveIds: [], credentialIds: [] })
    expect(rA.state).toBe('partial')
    expect(JSON.stringify(rA.checks)).toContain('jsonc2222')
    expect(JSON.stringify(rA.checks)).toContain('json1111')
  })

  it('CFGDOC 无 TARGET 分类行 → 不作声明证据（partial 点名证据缺失）', () => {
    const docs = [OTHER({ cls: 'OTHER_LOADED', model: 'synth-a/mx', keys: ['synth-a'] }), OTHER({ cls: 'MANAGED_LAYER' })]
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models: [], def: { missing: true } }), effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('TARGET_SYNC')
    // managed 层同键声明不能替代 TARGET 证据
  })

  it('managed/来源不明层声明与 TARGET 裁决冲突且优先级不可建立 → unknown', () => {
    const docs = [DOC({ model: 'synth-a/mx', keys: ['synth-a'], seq: 1, sha8: 'target11' }), OTHER({ cls: 'MANAGED_LAYER', model: 'other/other', sha8: 'managed9' })]
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models: [], def: { missing: true } }), effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('unknown')
    expect(JSON.stringify(r.checks)).toContain('优先级不可建立')
  })

  it('location 信封不符 → unknown；预算 DEADLINE → unknown', () => {
    const r1 = classifyProviderVerify({ expectation: GREEN_EXP(), probe: green(), effectiveIds: [], credentialIds: [] })
    expect(r1.state).toBe('verified')
    const r2 = classifyProviderVerify({ expectation: GREEN_EXP(), probe: probe({ ...green(), envFail: ['/api/provider:no-envelope'] }), effectiveIds: [], credentialIds: [] })
    expect(r2.state).toBe('unknown')
    expect(r2.detail).toContain('location 信封')
    const r3 = classifyProviderVerify({ expectation: GREEN_EXP(), probe: probe({ ...green(), deadline: true }), effectiveIds: [], credentialIds: [] })
    expect(r3.state).toBe('unknown')
    expect(r3.detail).toContain('预算到期')
  })

  it('截断（>16 文档）→ unknown', () => {
    const r = classifyProviderVerify({ expectation: GREEN_EXP(), probe: { ...green(), truncated: 20 }, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('unknown')
    expect(JSON.stringify(r.checks)).toContain('CFGDOC_TRUNC')
  })

  /** 单变量夹具：TARGET 声明 + 模型 enabled + DEF 同对的绿文档，仅 provider 行变化。 */
  const expWithModel = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
  const withRow = (row: ProviderProbeView['providers'][number]): ProviderProbeView => probe({
    docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
    providers: [row],
    models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
    def: { providerID: 'synth-a', modelID: 'mx' },
  })

  it('activation 值域（钉版契约：返回列表即可用列表）：行存在 ∧ auto/enabled → 通过；disabled → partial；active/?/值域外 → unknown；缺失注记；available 不再作为判定输入', () => {
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'auto' })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
    // available 字段不在钉版契约里（v2.6.6 返回列表本身即过滤后的可用列表，
    // 26.101 R4 实测行键无它）——可读与否都不改变裁决
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: false })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
    expect(JSON.stringify(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'disabled' })), effectiveIds: [], credentialIds: [] }).checks)).toContain('disabled')
    const rActive = classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'active' })), effectiveIds: [], credentialIds: [] })
    expect(rActive.state).toBe('unknown')
    expect(JSON.stringify(rActive.checks)).toContain('值域外')
    const rQ = classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: '?' })), effectiveIds: [], credentialIds: [] })
    expect(rQ.state).toBe('unknown')
    const rMiss = classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { available: true })), effectiveIds: [], credentialIds: [] })
    expect(rMiss.state).toBe('verified')
    expect(rMiss.checks.find((c) => c.id === 'provider:synth-a')?.reason).toContain('注记')
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'auto' })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: '?' })), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
  })

  it('D-8 三态各钉（R4 真机行形状，无 available）：确定性不一致保 partial 不被压档；证据不可读才 unknown；enabled 行 → verified', () => {
    // R4 真机实测行形状（id/integrationID/name/activation/package/settings，
    // 无 available）投影后 available=undefined
    const r4Row = PROV_ROW('synth-a', { activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a' })
    // ③ 场景：DEF 与期望确定性不一致（failPartial）——旧 available 门把它压成
    // unknown；修复后 partial 保档
    const defDiff = probe({
      docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
      providers: [r4Row],
      models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
      def: { providerID: 'other', modelID: 'zz' },
    })
    const rDef = classifyProviderVerify({ expectation: expWithModel(), probe: defDiff, effectiveIds: [], credentialIds: [] })
    expect(rDef.state).toBe('partial')
    expect(JSON.stringify(rDef.checks)).toContain('≠ 期望')
    // 模型列表缺行（快照未定型）→ partial 保档
    const snapshot = probe({
      docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
      providers: [r4Row],
      models: [],
      def: { providerID: 'synth-a', modelID: 'mx' },
      delayedReread: true,
    })
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: snapshot, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    // 证据不可读（activation '?'）→ unknown（压档合法：证据不可得）
    const unreadable = probe({
      docs: [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })],
      providers: [PROV_ROW('synth-a', { activation: '?' })],
      models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }],
      def: { providerID: 'synth-a', modelID: 'mx' },
    })
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: unreadable, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    // R4 行形状 + enabled → verified（2.6.6 下 enabled provider 首次可 verified）
    expect(classifyProviderVerify({ expectation: expWithModel(), probe: withRow(r4Row), effectiveIds: [], credentialIds: [] }).state).toBe('verified')
  })

  it('package：v2 原生精确比对（配了缺失/不可用 unknown）；旧 npm 键 → 「旧格式包来源未核验」维持 unknown', () => {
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
    expect(JSON.stringify(legacy.checks)).toContain('旧格式包来源未核验')
  })

  it('挂接：integrationID 在生效列表 → ok；不在 → partial；不可用问号 → unknown 不回退 entry.id；真缺失回退 entry.id', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const ok = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, integrationID: 'synth-a' })), effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(ok.state).toBe('verified')
    const miss = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, integrationID: 'synth-a' })), effectiveIds: [], credentialIds: ['synth-a'] })
    expect(miss.state).toBe('partial')
    expect(JSON.stringify(miss.checks)).toContain('不在本次生效列表')
    const unusable = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true, integrationID: '?' })), effectiveIds: [], credentialIds: ['synth-a'] })
    expect(unusable.state).toBe('unknown')
    expect(JSON.stringify(unusable.checks)).toContain('不回退')
    // integrationID 真缺失 → 挂接键回退 entry.id
    const fallback = classifyProviderVerify({ expectation: exp(), probe: withRow(PROV_ROW('synth-a', { activation: 'enabled', available: true })), effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(fallback.state).toBe('verified')
    // 无凭据型 provider → 注记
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
    expect(nocred.checks.find((c) => c.id === 'hook:synth-c')?.reason).toContain('不适用')
  })

  it('D-9 provider 预热延迟重读仍缺 → partial 点名 provider 语境（provDelayedReread）；无标记沿用既有文案', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const docs = [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })]
    const models = [{ providerID: 'synth-a', modelID: 'mx', enabled: true }]
    const def = { providerID: 'synth-a', modelID: 'mx' }
    const re = probe({ docs, providers: [], models, def, provDelayedReread: true })
    const r = classifyProviderVerify({ expectation: exp(), probe: re, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('延迟重读后仍缺')
    const noRe = probe({ docs, providers: [], models, def })
    const r2 = classifyProviderVerify({ expectation: exp(), probe: noRe, effectiveIds: [], credentialIds: [] })
    expect(r2.state).toBe('partial')
    expect(JSON.stringify(r2.checks)).not.toContain('延迟重读')
  })

  it('默认模型：enabled 缺失 unknown（DEF 命中不算）；禁用/DEF - /不符 partial；DEF ? ? unknown', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const base = green()
    const noEnabled = probe({ ...base, models: [{ providerID: 'synth-a', modelID: 'mx', enabled: undefined }] })
    const r1 = classifyProviderVerify({ expectation: exp(), probe: noEnabled, effectiveIds: [], credentialIds: [] })
    expect(r1.state).toBe('unknown')
    expect(JSON.stringify(r1.checks)).toContain('DEF 命中不构成证明')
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

  it('模型列表缺行但 TARGET 声明与 DEF 均匹配 → partial 点名「引擎模型快照可能未定型」', () => {
    const exp = () => expectation({ providers: ['synth-a'], model: 'synth-a/mx' })
    const docs = [DOC({ model: 'synth-a/mx', keys: ['synth-a'] })]
    const p = probe({ docs, providers: [PROV_ROW('synth-a', { activation: 'enabled', available: true })], models: [], def: { providerID: 'synth-a', modelID: 'mx' }, delayedReread: true })
    const r = classifyProviderVerify({ expectation: exp(), probe: p, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('引擎模型快照可能未定型')
  })

  it('providers-only（未指定模型）→ partial 点名「默认模型未比对——控制端未指定默认模型」', () => {
    const exp = expectation({ providers: ['synth-a'] })
    const r = classifyProviderVerify({
      expectation: exp,
      probe: green({ model: undefined }),
      effectiveIds: [],
      credentialIds: [],
    })
    expect(r.state).toBe('partial')
    expect(r.detail).toContain('控制端未指定默认模型')
  })

  it('模型形状：带 / 的 ID、对象形、变体声明各形状经投影比对；变体不符 partial；DEF 只比模型对', () => {
    const exp = expectation({ providers: ['synth-a'], model: 'synth-a/org/deep/mx#fast' })
    // 协议面：mv 列是投影 pid/mid，变体单列 var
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
    // DEF 只比较模型对 → DEF 不产生变体失败；变体只在文档声明面比较
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('变体不符')
    // 对象形期望：投影后与 mv 列同语义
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

  it('端点 404/503 文案区分；n/a 空集；providers 键并集缺键 partial', () => {
    const e404 = probe({ ...green(), endpoints: [{ endpoint: '/api/config', code: '404' }] })
    const r404 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: e404, effectiveIds: [], credentialIds: [] })
    expect(r404.state).toBe('unknown')
    expect(r404.detail).toContain('引擎版本无此自省端点')
    const e503 = probe({ ...green(), endpoints: [{ endpoint: '/api/model', code: '503' }] })
    const r503 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: e503, effectiveIds: [], credentialIds: [] })
    expect(r503.state).toBe('unknown')
    expect(r503.detail).toContain('引擎未就绪（HTTP 503），稍后重跑 verify-auth')
    const na = classifyProviderVerify({ expectation: expectation({ state: 'n/a' }), probe: probe({ docsBad: true }), effectiveIds: [], credentialIds: [] })
    expect(na.state).toBe('n/a')
    expect(na.checks).toEqual([])
    const missKey = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a', 'synth-b'] }), probe: green(), effectiveIds: [], credentialIds: [] })
    expect(missKey.state).toBe('partial')
    expect(JSON.stringify(missKey.checks)).toContain('缺少期望键 synth-b')
  })

  it('BAD 标记 / 段落缺失 → unknown', () => {
    const exp = expectation({ providers: ['synth-a'] })
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), docsBad: true }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), provBad: true }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), modelBad: true }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    expect(classifyProviderVerify({ expectation: exp, probe: probe({ ...green(), provDone: undefined }), effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
  })
})

describe('parseProviderProbe（协议完整性：计数核对 / 同 id 矛盾 / 同对矛盾）', () => {
  it('文本行 → 结构化视图（新列形：seq/分类/available/active）', () => {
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

  it('CFGDOC_DONE/PROVDONE 计数与行数不符 → docsBad/provBad（unknown 面）', () => {
    const v1 = parseProviderProbe(['CFGDOC 1 TARGET_SYNC aa 0 - - -', 'CFGDOC_DONE 2'].join('\n'))
    expect(v1.docsBad).toBe(true)
    const v2 = parseProviderProbe(['PROV a enabled - - 1', 'PROVDONE 2'].join('\n'))
    expect(v2.provBad).toBe(true)
  })

  it('同 id PROV 矛盾 / 同模型对 MODEL 矛盾 → provBad/modelBad；- 真缺失与 ? 不可用分列', () => {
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

  it('ENVFAIL/DEADLINE/DELAYRE 行解析；pk=? → providerKeysUnusable；mv=? → modelUnusable', () => {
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
