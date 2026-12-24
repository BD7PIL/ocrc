import { describe, expect, it } from 'vitest'

import {
  extractProviderExpectation, classifyProviderVerify,
} from '../../src/core/remote-instance-bridge.js'
import {
  parseProviderProbe, type ProviderProbeView, type EnginePresence,
} from '../../src/core/instance-config.js'

/**
 * Provider/默认模型定义核验的**判定器**（规格 §4）——纯函数逐检查锁定：
 * P2 配置文档、P3 回退歧义、P4 package、P5/P13 挂接、P6 默认模型、
 * P7 端点 404/503/引擎未跑、P12 多文档/截断、P14 activation、P15 关键字段矩阵。
 */

function expectation(o: { providers?: string[]; npm?: Record<string, string>; model?: string; state?: 'ok' | 'n/a' | 'refused'; refusedReason?: string }) {
  return {
    state: o.state ?? 'ok' as const,
    providerKeys: o.providers ?? [],
    npmById: o.npm ?? {},
    model: o.model ? { raw: o.model, providerID: o.model.split('/')[0]!, modelID: o.model.slice(o.model.indexOf('/') + 1) } : undefined,
    refusedReason: o.refusedReason,
  }
}

function probe(o: {
  engine?: EnginePresence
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
}): ProviderProbeView {
  // 缺省语义用 `in` 判断：显式传 undefined（段落缺失）≠ 未传（按行数补）
  return {
    engine: o.engine ?? 'running',
    docs: o.docs ?? [],
    docsDone: 'docsDone' in o ? o.docsDone : (o.docsBad ? undefined : (o.docs ?? []).length),
    docsBad: o.docsBad,
    truncated: o.truncated,
    providers: o.providers ?? [],
    provDone: 'provDone' in o ? o.provDone : (o.provBad ? undefined : (o.providers ?? []).length),
    provBad: o.provBad,
    models: o.models ?? [],
    modelBad: o.modelBad,
    def: 'def' in o ? o.def : { providerID: 'synth-a', modelID: 'mx' },
    endpoints: o.endpoints ?? [],
  }
}

const DOC = (sha8: string, o: { model?: string; keys?: string[]; dir?: boolean }) => (
  o.dir
    ? { sha8, dir: true as const, hasModel: false, providerKeys: [] }
    : { sha8, dir: false as const, hasModel: o.model !== undefined, model: o.model, providerKeys: o.keys ?? [] }
)

describe('extractProviderExpectation', () => {
  it('model 形状：<p/m> 字符串接受；对象/无斜杠/空段 → refused 点名形状', () => {
    expect(extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: 'synth-a/mx' } }).model).toMatchObject({ raw: 'synth-a/mx', providerID: 'synth-a', modelID: 'mx' })
    for (const bad of [{}, 'noslash', 'a/', '/b', '/', 5]) {
      const e = extractProviderExpectation({ layers: [{}], layerErrors: [], effective: { model: bad as unknown as string } })
      expect(e.state).toBe('refused')
      expect(e.refusedReason).toContain('model 形状不支持')
    }
  })
  it('provider/providers 键并集 + npm 收集；两形状同 id 不重复', () => {
    const e = extractProviderExpectation({
      layers: [{}], layerErrors: [],
      effective: { provider: { a: { npm: '@x/a' } }, providers: { a: {}, b: {} } },
    })
    expect(e.state).toBe('ok')
    expect(e.providerKeys.sort()).toEqual(['a', 'b'])
    expect(e.npmById).toEqual({ a: '@x/a' })
  })
  it('配置层解析失败 → refused；无任何配置 → n/a', () => {
    expect(extractProviderExpectation({ layers: [{}], layerErrors: ['opencode.jsonc 解析失败'], effective: {} }).state).toBe('refused')
    expect(extractProviderExpectation({ layers: [], layerErrors: [], effective: {} }).state).toBe('n/a')
  })
})

describe('classifyProviderVerify（P2–P7/P12–P15）', () => {
  const GOOD_PROBE = probe({
    docs: [DOC('a1b2c3d4', { keys: ['synth-a', 'synth-b'] })],
    providers: [
      { id: 'synth-a', activation: 'active', package: '@synth/pa', integrationID: 'synth-a' },
      { id: 'synth-b', activation: 'active', package: undefined, integrationID: 'synth-b' },
    ],
    models: [{ providerID: 'synth-a', modelID: 'mx', enabled: true, status: 'ready' }],
    def: { providerID: 'synth-a', modelID: 'mx' },
  })

  it('P2/P9 基线：全部一致 → verified，checks 全 ok', () => {
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a', 'synth-b'], npm: { 'synth-a': '@synth/pa' }, model: 'synth-a/mx' }), probe: GOOD_PROBE, effectiveIds: ['synth-a', 'synth-b'], credentialIds: ['synth-a', 'synth-b'] })
    expect(r.state).toBe('verified')
    expect(r.checks.every((c) => c.ok)).toBe(true)
  })

  it('P2 配置文档 model 冲突 → partial 点名 sha8；providers 缺键 → partial', () => {
    const p = probe({ ...{}, docs: [DOC('a1b2c3d4', { model: 'other/other', keys: ['synth-a'] })], docsDone: 1, providers: GOOD_PROBE.providers, provDone: 2, models: GOOD_PROBE.models, def: GOOD_PROBE.def })
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a', 'synth-b'], model: 'synth-a/mx' }), probe: p, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('partial')
    expect(JSON.stringify(r.checks)).toContain('a1b2c3d4')
    expect(JSON.stringify(r.checks)).toContain('缺少期望键 synth-b')
  })

  it('P12 两文档声明不同 model → partial 点名两条 sha8；同值多文档 → 通过；DIR 条目不影响', () => {
    const p = probe({
      docs: [DOC('11111111', { model: 'x/1', keys: ['synth-a'] }), DOC('22222222', { model: 'y/2', keys: ['synth-a'] }), DOC('dddddddd', { dir: true })],
      docsDone: 3,
      providers: [{ id: 'synth-a', activation: 'active', integrationID: 'synth-a' }],
      provDone: 1,
      models: [],
      def: { missing: true },
    })
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: p, effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(r.state).toBe('partial')
    const reasons = r.checks.filter((c) => !c.ok).map((c) => c.reason ?? '')
    expect(reasons.join('；')).toContain('11111111')
    expect(reasons.join('；')).toContain('22222222')

    const same = probe({ docs: [DOC('11111111', { model: 'm/1', keys: ['synth-a'] }), DOC('22222222', { model: 'm/1', keys: ['synth-a'] }), DOC('dddddddd', { dir: true })], docsDone: 3, providers: [{ id: 'synth-a', activation: 'active', integrationID: 'synth-a' }], provDone: 1, models: [{ providerID: 'm', modelID: '1', enabled: true }], def: { providerID: 'm', modelID: '1' } })
    const r2 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'm/1' }), probe: same, effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(r2.state).toBe('verified')
  })

  it('P12 截断 → unknown（不判 verified/partial）', () => {
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: { ...GOOD_PROBE, truncated: 20 }, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('unknown')
    expect(JSON.stringify(r.checks)).toContain('CFGDOC_TRUNC')
  })

  it('P4 package：不一致 partial；一致 ok；未配 npm 且缺失 → 注记', () => {
    const npm = { 'synth-a': '@synth/other' }
    const bad = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], npm }), probe: GOOD_PROBE, effectiveIds: [], credentialIds: [] })
    expect(bad.state).toBe('partial')
    expect(JSON.stringify(bad.checks)).toContain('@synth/other')
    const ok = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], npm: { 'synth-a': '@synth/pa' } }), probe: GOOD_PROBE, effectiveIds: [], credentialIds: [] })
    expect(ok.state).toBe('verified')
    const noNpm = classifyProviderVerify({ expectation: expectation({ providers: ['synth-b'] }), probe: GOOD_PROBE, effectiveIds: [], credentialIds: [] })
    expect(noNpm.checks.find((c) => c.id === 'provider:synth-b')?.ok).toBe(true)
  })

  it('P14 activation：非 active → partial；缺失 → 注记；配 npm 而 package 缺失 → unknown', () => {
    const stale = probe({ ...GOOD_PROBE, providers: [{ id: 'synth-a', activation: 'stale', package: '@synth/pa' }] })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], npm: { 'synth-a': '@synth/pa' } }), probe: stale, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    const noAct = probe({ ...GOOD_PROBE, providers: [{ id: 'synth-a', package: '@synth/pa' }] })
    const noActR = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], npm: { 'synth-a': '@synth/pa' } }), probe: noAct, effectiveIds: [], credentialIds: [] })
    expect(noActR.state).toBe('verified')
    expect(noActR.checks.find((c) => c.id === 'provider:synth-a')?.reason).toContain('不阻断')
    const noPkg = probe({ ...GOOD_PROBE, providers: [{ id: 'synth-a', activation: 'active' }] })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], npm: { 'synth-a': '@synth/pa' } }), probe: noPkg, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
  })

  it('P5/P13 挂接：integrationID ∈ effective → ok；不在 → partial；无凭据型 provider → 注记；P19 缺 integrationID 回退 entry.id', () => {
    const ok = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: GOOD_PROBE, effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(ok.state).toBe('verified')
    const miss = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: GOOD_PROBE, effectiveIds: [], credentialIds: ['synth-a'] })
    expect(miss.state).toBe('partial')
    expect(JSON.stringify(miss.checks)).toContain('不在本次生效列表')
    // P13：synth-c 不在控制端凭据 id 集合 → 注记通过
    const p13 = classifyProviderVerify({
      expectation: expectation({ providers: ['synth-c'] }),
      probe: probe({
        docs: [DOC('cccccccc', { keys: ['synth-c'] })],
        docsDone: 1,
        providers: [{ id: 'synth-c', activation: 'active' }],
        provDone: 1,
      }),
      effectiveIds: [],
      credentialIds: ['synth-a'],
    })
    expect(p13.state).toBe('verified')
    expect(p13.checks.find((c) => c.id === 'hook:synth-c')?.reason).toContain('不适用')
    // P19：PROV 行缺 integrationID → 挂接键回退 id
    const noIid = probe({ ...GOOD_PROBE, providers: [{ id: 'synth-a', activation: 'active', package: '@synth/pa' }] })
    const r19 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: noIid, effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(r19.state).toBe('verified')
  })

  it('P6 默认模型：enabled=0 / DEF≠期望 / 200 无该行 → partial 点名', () => {
    const base = { docs: GOOD_PROBE.docs, docsDone: 1, providers: GOOD_PROBE.providers, provDone: 2, def: GOOD_PROBE.def }
    const disabled = probe({ ...base, models: [{ providerID: 'synth-a', modelID: 'mx', enabled: false }] })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: disabled, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    const defDiff = probe({ ...base, models: GOOD_PROBE.models, def: { providerID: 'synth-b', modelID: 'zz' } })
    const defDiffR = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: defDiff, effectiveIds: [], credentialIds: [] })
    expect(defDiffR.state).toBe('partial')
    expect(JSON.stringify(defDiffR.checks)).toContain('≠ 期望 synth-a/mx')
    const noRow = probe({ ...base, models: [], def: GOOD_PROBE.def })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: noRow, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
  })

  it('P15 关键字段矩阵：行缺 enabled → 降级 DEF+CFGDOC 联判通过（注记）；DEF - 合法但与期望不一致 → partial；DEF ? ? → unknown', () => {
    const noEnabled = probe({ docs: GOOD_PROBE.docs, docsDone: 1, providers: GOOD_PROBE.providers, provDone: 2, models: [{ providerID: 'synth-a', modelID: 'mx', enabled: undefined }], def: GOOD_PROBE.def })
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: noEnabled, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('verified')
    expect(r.checks.find((c) => c.id === 'default-model')?.reason).toContain('降级 DEF+CFGDOC 联判')
    const defMissing = probe({ ...GOOD_PROBE, def: { missing: true } })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: defMissing, effectiveIds: [], credentialIds: [] }).state).toBe('partial')
    const defUnusable = probe({ ...GOOD_PROBE, def: { unusable: true } })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'], model: 'synth-a/mx' }), probe: defUnusable, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
  })

  it('P3 控制端未配 model：CFGDOC 无声明 + DEF 有值 → 不构成冲突（verified）', () => {
    const r = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: GOOD_PROBE, effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('verified')
    expect(r.checks.find((c) => c.id === 'default-model')?.reason).toContain('不构成')
  })

  it('P7 端点 404/503 文案区分；引擎未跑 → unknown', () => {
    const e404 = probe({ ...GOOD_PROBE, endpoints: [{ endpoint: '/api/config', code: '404' }] })
    const r404 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: e404, effectiveIds: [], credentialIds: [] })
    expect(r404.state).toBe('unknown')
    expect(r404.detail).toContain('引擎版本无此自省端点')
    const e503 = probe({ ...GOOD_PROBE, endpoints: [{ endpoint: '/api/model', code: '503' }] })
    const r503 = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: e503, effectiveIds: [], credentialIds: [] })
    expect(r503.state).toBe('unknown')
    expect(r503.detail).toContain('引擎未就绪（HTTP 503），稍后重跑 verify-auth')
    const down = probe({ engine: 'not-running' })
    const rDown = classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: down, effectiveIds: [], credentialIds: [] })
    expect(rDown.state).toBe('unknown')
    expect(rDown.detail).toContain('引擎未运行')
  })

  it('P15 各端点关键字段缺失（BAD 标记 / 段落缺失）→ unknown', () => {
    const badDocs = probe({ ...GOOD_PROBE, docsBad: true })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: badDocs, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    const badProv = probe({ ...GOOD_PROBE, provBad: true })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: badProv, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    const badModel = probe({ ...GOOD_PROBE, modelBad: true })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: badModel, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
    const noSection = probe({ ...GOOD_PROBE, provDone: undefined })
    expect(classifyProviderVerify({ expectation: expectation({ providers: ['synth-a'] }), probe: noSection, effectiveIds: [], credentialIds: [] }).state).toBe('unknown')
  })

  it('P8 定义面空集：控制端无 provider/model → n/a（checks 空）', () => {
    const r = classifyProviderVerify({ expectation: expectation({ state: 'n/a' }), probe: probe({ engine: 'not-running' }), effectiveIds: [], credentialIds: [] })
    expect(r.state).toBe('n/a')
    expect(r.checks).toEqual([])
  })

  it('parseProviderProbe 端到端：文本行 → 结构化视图', () => {
    const view = parseProviderProbe([
      'ENGINE=running',
      'CFGDOC a1b2c3d4 1 synth-a/mx synth-a,synth-b',
      'CFGDOC eefeff01 DIR - -',
      'CFGDOC_DONE 2',
      'PROV synth-a active @synth/pa synth-a',
      'PROVDONE 1',
      'MODEL synth-a mx 1 ready',
      'DEF synth-a mx',
    ].join('\n'))
    expect(view.engine).toBe('running')
    expect(view.docs).toHaveLength(2)
    expect(view.docs[0]).toMatchObject({ sha8: 'a1b2c3d4', hasModel: true, model: 'synth-a/mx', providerKeys: ['synth-a', 'synth-b'] })
    expect(view.docs[1]).toMatchObject({ dir: true })
    expect(view.docsDone).toBe(2)
    expect(view.providers[0]).toEqual({ id: 'synth-a', activation: 'active', package: '@synth/pa', integrationID: 'synth-a' })
    expect(view.models[0]).toMatchObject({ enabled: true })
    expect(view.def).toEqual({ providerID: 'synth-a', modelID: 'mx' })
  })
})
