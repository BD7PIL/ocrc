import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildProviderProbeScript, parseProviderProbe, providerProbeProgram } from '../../src/core/instance-config.js'

/**
 * P1/P19 —— provider 探测的**白名单防泄漏**与**协议健壮性**。
 *
 * 对端程序（providerProbeProgram）在测试宿主的 node 上对**本地假引擎**真实
 * 执行：/api/provider 带 settings.apiKey、headers.Authorization，/api/config
 * info 里藏秘密字段，一个端点回 503 且应答体里带秘密——输出行只允许出现
 * 白名单字段与 ENDPROBE <端点> <状态码>，绝不出现任何秘密子串（P1/P11）。
 * P19：modelID 含 `/` 可解析、字段含空白 → `?`、缺 integrationID → `-`
 * （控制端挂接回退 entry.id）、截断标记、空键列表。
 */

const SECRET_KEY = 'sk-synth-SECRET-aaaaaaaaaaaaaaaa'
const SECRET_HEADER = 'Basic c2VjcmV0LWhlYWRlcg=='
const SECRET_BODY = 'sk-synth-SECRET-BODY-ffffffffffffffff'
const SECRET_INFO = 'sk-synth-SECRET-INFO-eeeeeeeeeeeeeeee'

let server: Server
let port = 0
const routes = new Map<string, { code: number; body: string }>()

beforeEach(async () => {
  routes.clear()
  server = createServer((req, res) => {
    const hit = routes.get(req.url ?? '')
    const r = hit ?? { code: 500, body: SECRET_BODY }
    res.writeHead(r.code, { 'content-type': 'application/json' })
    res.end(r.body)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port
      resolve()
    })
  })
})
afterEach(() => { server.close() })

/** 异步 spawn（**绝不 spawnSync**）：子进程要打本测试进程里的假引擎 HTTP 服，
 *  同步等待会堵死事件循环，让子进程的每个请求都挂到超时。 */
function runProgram(expected: { pairs: Array<[string, string]>; providerIds: string[] }): Promise<{ stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-provprobe-'))
  const prog = join(dir, 'provider-probe.cjs')
  writeFileSync(prog, providerProbeProgram())
  return new Promise((resolve) => {
    const r = spawn(process.execPath, [prog], {
      env: {
        ...process.env,
        OC_PORT: String(port),
        OC_PW: 'synth-engine-pw',
        EXPECTED_B64: Buffer.from(JSON.stringify(expected), 'utf8').toString('base64'),
      },
    })
    let stdout = ''
    let stderr = ''
    r.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    r.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    r.on('close', () => {
      rmSync(dir, { recursive: true, force: true })
      resolve({ stdout, stderr })
    })
  })
}

describe('P1/P19 provider 探测程序（本地假引擎真实执行）', () => {
  it('P1 白名单：settings/headers/秘密 info 字段/非 200 应答体 绝不出现；PROV 只四列', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/u/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { npm: '@synth/pa' } }, apiKey: SECRET_INFO } },
      { type: 'directory', path: '/home/u/.config/opencode' },
    ]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ data: [
      { id: 'synth-a', activation: 'active', package: '@synth/pa', integrationID: 'synth-a', settings: { apiKey: SECRET_KEY }, headers: { Authorization: SECRET_HEADER }, body: { z: SECRET_KEY } },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
      { id: 'm2', providerID: 'other', modelID: 'secret-model', name: 'X', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ data: { providerID: 'synth-a', modelID: 'mx' } }) })

    const { stdout } = await runProgram({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] })
    // 白名单行齐全
    expect(stdout).toContain('CFGDOC ')
    expect(stdout).toContain('CFGDOC_DONE 1')
    expect(stdout).toMatch(/^PROV synth-a active @synth\/pa synth-a$/m)
    expect(stdout).toMatch(/^MODEL synth-a mx 1 ready$/m)
    expect(stdout).toMatch(/^DEF synth-a mx$/m)
    // P1/P11：任何秘密子串不得出现（含非 200 应答体——这里全 200）
    expect(stdout).not.toContain(SECRET_KEY)
    expect(stdout).not.toContain(SECRET_HEADER)
    expect(stdout).not.toContain(SECRET_INFO)
    expect(stdout).not.toContain('secret-model')
    // MODEL 只回期望对：other/secret-model 不回
    expect(stdout).not.toContain('other')
  })

  it('P1 非 200：ENDPROBE 只有端点+状态码，应答体（含秘密）零回传', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ data: [] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ data: [] }) })
    routes.set('/api/model/default', { code: 503, body: JSON.stringify({ error: SECRET_BODY }) })

    const { stdout } = await runProgram({ pairs: [], providerIds: [] })
    expect(stdout).toContain('ENDPROBE /api/model/default 503')
    expect(stdout).not.toContain(SECRET_BODY)
    expect(stdout).not.toContain('DEF ')
  })

  it('P19 协议健壮：modelID 含 / 单列可解析；含空白字段 → ?；缺 integrationID → -', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ data: [
      { id: 'synth-a', activation: 'active', package: '@synth/pa' }, // 缺 integrationID
      { id: 'synth-b', activation: 'in flight', package: 'p k', integrationID: 'synth-b' }, // 含空白字段
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ data: [
      { providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true }, // modelID 含 /；缺 status
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ data: { providerID: 'synth-a', modelID: 'org/deep/mx' } }) })

    const { stdout } = await runProgram({
      pairs: [['synth-a', 'org/deep/mx']],
      providerIds: ['synth-a', 'synth-b'],
    })
    // modelID 含 /：单列原样
    expect(stdout).toMatch(/^MODEL synth-a org\/deep\/mx 1 \?$/m)
    // 含空白字段 → ?（activation 与 package 各自独立）
    expect(stdout).toMatch(/^PROV synth-b \? \? synth-b$/m)
    expect(stdout).toMatch(/^PROV synth-a active @synth\/pa -$/m)
    // 解析端：integrationID 缺失 → undefined（挂接回退 entry.id 由分类器测）
    const view = parseProviderProbe(stdout)
    expect(view.providers.find((p) => p.id === 'synth-a')?.integrationID).toBeUndefined()
    expect(view.providers.find((p) => p.id === 'synth-b')?.integrationID).toBe('synth-b')
    expect(view.models[0]).toMatchObject({ providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true, status: undefined })
  })

  it('P12/P19 截断与空键列表：>16 文档 → CFGDOC_TRUNC n；providers 空 → -', async () => {
    const docs = Array.from({ length: 20 }, (_, i) => (
      { type: 'document', path: `/doc/${i}.json`, info: { providers: {} } }
    ))
    routes.set('/api/config', { code: 200, body: JSON.stringify(docs) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ data: [] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ data: [] }) })
    routes.set('/api/model/default', { code: 200, body: 'null' })

    const { stdout } = await runProgram({ pairs: [], providerIds: ['synth-a'] })
    expect(stdout).toContain('CFGDOC_TRUNC 20')
    expect(stdout).toContain('CFGDOC_DONE 20')
    const view = parseProviderProbe(stdout)
    expect(view.truncated).toBe(20)
    expect(view.docs.filter((d) => !d.dir)).toHaveLength(16)
    // 空键列表 → '-'
    expect(stdout).toContain(' - -')
    // DEF -：data null → 合法缺省
    expect(view.def).toEqual({ missing: true })
  })

  it('脚本形态：只在 verifyAuth 用（标记存在；引擎门先于程序调用）', () => {
    const script = buildProviderProbeScript('24.22.0', { pairs: [['a', 'b']], providerIds: ['a'] })
    expect(script).toContain('OCRC-PROVIDER-PROBE')
    const gateIdx = script.indexOf('ENGINE=not-running')
    const callIdx = script.indexOf('-e "$(echo')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(callIdx).toBeGreaterThan(gateIdx)
  })
})
