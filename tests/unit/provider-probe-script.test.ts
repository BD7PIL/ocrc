import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

import {
  buildAuthSyncRunScript, buildInstanceLocatorScript, judgeInstanceBinding, locatorScriptBody,
  parseLocatorTranscript, parseProviderProbe, providerProbeProgram, resolveManagedPaths,
  authSyncRunProgram, type LocatorTranscript,
} from '../../src/core/instance-config.js'
import { classifyProviderVerify } from '../../src/core/remote-instance-bridge.js'
import { NODE_RUNTIME } from '../../src/core/remote-instance.js'

/**
 * P1/P19 —— provider 探测的**白名单防泄漏**与**协议健壮性** + 目标绑定判定器
 * （核验修正规格 §1/§4）。
 *
 * 拆分：
 *   · providerProbeProgram 对**本地假引擎**真实执行（全平台，win32 可跑）；
 *   · judgeInstanceBinding 在**合成 /proc 转录**上跨平台测试；
 *   · authSyncRunProgram（绑定 + 凭据读 + 推杆）对进程级假引擎全平台实跑
 *     （GEN_B64/OC_PORT/OC_PW 是纯测试缝；LOC_B64/EXPECTED_B64 生产脚本也设，
 *      与程序逐名配对，配对审计钉死）；
 *   · 完整 shell 定位器在 POSIX 环境标注执行（win32 skip）；
 *   · F3 env 管道回归：真实 sh 管线把 command+payload 跑通，期望值字节级送达。
 */

const SECRET_KEY = 'sk-synth-SECRET-aaaaaaaaaaaaaaaa'
const SECRET_HEADER = 'Basic c2VjcmV0LWhlYWRlcg=='
const SECRET_BODY = 'sk-synth-SECRET-BODY-ffffffffffffffff'
const SECRET_INFO = 'sk-synth-SECRET-INFO-eeeeeeeeeeeeeeee'
const SECRET_OLDROW = 'sk-synth-SECRET-OLDROW-ddddddddddddddd'

let server: Server
let port = 0
let secondServer: Server | null = null
const routes = new Map<string, { code: number; body: string; delayMs?: number }>()
/** 每个假引擎的请求日志（端点级；断言「只有目标端口收到请求」）。 */
const requestLog = new Map<number, string[]>()
/** 依次弹出的模型应答（模型快照竞态缝：首查空、重读有行）。 */
let modelQueue: string[] = []
/** 依次弹出的 provider 应答（D-9 预热缝：首查空、延迟重查有行）。 */
let providerQueue: string[] = []

beforeEach(async () => {
  routes.clear()
  requestLog.clear()
  modelQueue = []
  providerQueue = []
  secondServer = null
  server = createServer((req, res) => {
    const log = requestLog.get(port) ?? []
    log.push(`${req.method} ${req.url?.split('?')[0]}`)
    requestLog.set(port, log)
    const base = req.url?.split('?')[0] ?? ''
    const hit = routes.get(base) ?? routes.get(req.url ?? '')
    const r = hit ?? { code: 500, body: SECRET_BODY }
    const finish = () => {
      res.writeHead(r.code, { 'content-type': 'application/json' })
      res.end(r.body)
    }
    if (base === '/api/model' && modelQueue.length > 0) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(modelQueue.shift())
      return
    }
    if (base === '/api/provider' && providerQueue.length > 0) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(providerQueue.shift())
      return
    }
    if (r.delayMs) setTimeout(finish, r.delayMs)
    else finish()
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port
      requestLog.set(port, [])
      resolve()
    })
  })
})
afterEach(async () => {
  server.close()
  if (secondServer) await new Promise<void>((r) => secondServer?.close(() => r()))
})

/** 异步 spawn（**绝不 spawnSync**）：子进程要打本测试进程里的假引擎 HTTP 服，
 *  同步等待会堵死事件循环，让子进程的每个请求都挂到超时。 */
function runProgram(env: Record<string, string>, input?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-provprobe-'))
  const prog = join(dir, 'provider-probe.cjs')
  writeFileSync(prog, providerProbeProgram())
  return runNode(prog, env, input).then((r) => { rmSync(dir, { recursive: true, force: true }); return r })
}

function runNode(prog: string, env: Record<string, string>, input?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const r = spawn(process.execPath, [prog], { env: { ...process.env, ...env } })
    let stdout = ''
    let stderr = ''
    r.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    r.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    if (input !== undefined) r.stdin.end(input)
    else r.stdin.end()
    r.on('close', (code) => resolve({ stdout, stderr, code }))
  })
}

/** POSIX sh 探测（一次性 `sh -c true`，不碰假引擎——spawnSync 不会堵事件循环）：
 *  有 sh 才跑 F3 真实管线回归；win32 通常 PATH 上没有 sh，按候选清单找（含
 *  Git for Windows 自带 sh），都没有才跳过该用例——启动器长度/形状断言不依赖
 *  sh，照常全平台执行。OCRC_TEST_SH 可显式点名。 */
const POSIX_SH: string | null = (() => {
  const candidates = [
    process.env.OCRC_TEST_SH,
    'sh',
    'C:/Program Files/Git/bin/sh.exe',
    'C:/Program Files/Git/usr/bin/sh.exe',
    'bash',
  ].filter((v): v is string => !!v)
  for (const candidate of candidates) {
    try {
      const r = spawnSync(candidate, ['-c', 'true'], { timeout: 5_000 })
      if (!r.error && r.status === 0) return candidate
    } catch { /* 试下一个候选 */ }
  }
  return null
})()
const HAS_POSIX_SH = POSIX_SH !== null

/** 真实 sh 管线：command 作为**单 argv 元素**交给 `sh -c`（与 spawn('ssh', args)
 *  把远端命令作为一个元素同构），payload 走 stdin——F1 传输的本机等价回放。 */
function runSh(command: string, payload: string, extraEnv: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(POSIX_SH!, ['-c', command], { env: { ...process.env, ...extraEnv } })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', () => { clearTimeout(timer); resolve({ stdout, stderr, code: null }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }) })
    child.stdin.on('error', () => { /* 早退 = EPIPE；exit code 才是真话 */ })
    child.stdin.end(payload)
  })
}

describe('P1/P19 provider 探测程序（本地假引擎真实执行）', () => {
  it('P1 白名单：settings/headers/秘密 info 字段/非 200 应答体 绝不出现；CFGDOC 分类 TARGET_SYNC；信封 directory 词典规范化', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/u/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { npm: '@synth/pa' } }, apiKey: SECRET_INFO } },
      { type: 'document', path: '/home/u/.config/openchamber/opencode.managed.json', info: {} },
      { type: 'document', path: '/home/u/elsewhere/other.json', info: {} },
      { type: 'directory', path: '/home/u/.config/opencode' },
    ]) })
    // location 信封：directory 带词典噪音（/x/../），规范化后必须等于 HOME
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u/./noise/../' }, data: [
      { id: 'synth-a', activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a', available: true, settings: { apiKey: SECRET_KEY }, headers: { Authorization: SECRET_HEADER }, body: { z: SECRET_KEY } },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
      { id: 'm2', providerID: 'other', modelID: 'secret-model', name: 'X', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port),
      OC_PW: 'synth-engine-pw',
      OCRC_HOME_DIR: '/home/u',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    })
    // 白名单行齐全 + 分类正确
    expect(stdout).toMatch(/^CFGDOC 1 TARGET_SYNC [0-9a-f]{8} 1 synth-a\/mx - synth-a$/m)
    expect(stdout).toMatch(/^CFGDOC 2 MANAGED_LAYER /m)
    expect(stdout).toMatch(/^CFGDOC 3 OTHER_LOADED /m)
    expect(stdout).toMatch(/^CFGDOC 4 DIR /m)
    expect(stdout).toContain('CFGDOC_DONE 3')
    expect(stdout).toMatch(/^PROV synth-a enabled @synth\/pa synth-a 1$/m)
    expect(stdout).toMatch(/^MODEL synth-a mx 1 ready$/m)
    expect(stdout).toMatch(/^DEF synth-a mx$/m)
    // P1/P11：任何秘密子串不得出现（含非 200 应答体——这里全 200）
    expect(stdout).not.toContain(SECRET_KEY)
    expect(stdout).not.toContain(SECRET_HEADER)
    expect(stdout).not.toContain(SECRET_INFO)
    expect(stdout).not.toContain('secret-model')
    // MODEL 只回期望对：other/secret-model 不回
    expect(stdout).not.toContain('other')
    expect(stdout).toContain('RUN_DONE')
  })

  it('信封缺失/不符 → ENVFAIL 行；解析端 envFail 非空', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ data: [] }) }) // 无 location
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/elsewhere' }, data: null }) })
    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/u',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: [] }), 'utf8').toString('base64'),
    })
    expect(stdout).toMatch(/^ENVFAIL \/api\/provider no-envelope$/m)
    expect(stdout).toMatch(/^ENVFAIL \/api\/model\/default env-mismatch$/m)
    const view = parseProviderProbe(stdout)
    expect(view.envFail).toContain('/api/provider:no-envelope')
    expect(view.envFail).toContain('/api/model/default:env-mismatch')
  })

  it('P1 非 200：ENDPROBE 只有端点+状态码，应答体（含秘密）零回传', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }) })
    routes.set('/api/model/default', { code: 503, body: JSON.stringify({ error: SECRET_BODY }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/u',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: [] }), 'utf8').toString('base64'),
    })
    expect(stdout).toContain('ENDPROBE /api/model/default 503')
    expect(stdout).not.toContain(SECRET_BODY)
    expect(stdout).not.toContain('DEF ')
  })

  it('P19 协议健壮：modelID 含 / 单列可解析；含空白字段 → ?；缺 integrationID → -；activation 值域原样', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'synth-a', activation: 'enabled', package: '@synth/pa', available: true }, // 缺 integrationID
      { id: 'synth-b', activation: 'in flight', package: 'p k', integrationID: 'synth-b', available: false }, // 含空白字段
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true }, // modelID 含 /；缺 status
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: { providerID: 'synth-a', modelID: 'org/deep/mx' } }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/u',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'org/deep/mx']], providerIds: ['synth-a', 'synth-b'] }), 'utf8').toString('base64'),
    })
    // modelID 含 /：单列原样
    expect(stdout).toMatch(/^MODEL synth-a org\/deep\/mx 1 \?$/m)
    // 含空白字段 → ?（activation 与 package 各自独立）；available=false → 0
    expect(stdout).toMatch(/^PROV synth-b \? \? synth-b 0$/m)
    expect(stdout).toMatch(/^PROV synth-a enabled @synth\/pa - 1$/m)
    // 解析端：integrationID 缺失 → undefined（挂接回退 entry.id 由分类器测）
    const view = parseProviderProbe(stdout)
    expect(view.providers.find((p) => p.id === 'synth-a')?.integrationID).toBeUndefined()
    expect(view.providers.find((p) => p.id === 'synth-b')?.integrationID).toBe('synth-b')
    expect(view.models[0]).toMatchObject({ providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true, status: undefined })
  })

  it('P12/P19 截断与空键列表：>16 文档 → CFGDOC_TRUNC n；providers 空 → -；DEF - 合法缺省', async () => {
    const docs = Array.from({ length: 20 }, (_, i) => (
      { type: 'document', path: `/doc/${i}.json`, info: { providers: {} } }
    ))
    routes.set('/api/config', { code: 200, body: JSON.stringify(docs) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: null }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/u',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    })
    expect(stdout).toContain('CFGDOC_TRUNC 20')
    expect(stdout).toContain('CFGDOC_DONE 20')
    const view = parseProviderProbe(stdout)
    expect(view.truncated).toBe(20)
    expect(view.docs.filter((d) => d.cls !== 'DIR')).toHaveLength(16)
    // 空键列表 → '-'（mv/var/pk 三列全 '-'）
    expect(stdout).toMatch(/^CFGDOC \d+ OTHER_LOADED [0-9a-f]{8} 0 - - -$/m)
    // DEF -：data null → 合法缺省
    expect(view.def).toEqual({ missing: true })
  })

  it('模型快照竞态缝：首查空、延迟重读有行 → DELAYRE 1 且 /api/model 恰 2 次请求', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }) })
    let modelHits = 0
    // 依次应答：首查空、重读有行（modelQueue 由主 handler 弹出）
    modelQueue = [
      JSON.stringify({ location: { directory: '/home/u' }, data: [] }),
      JSON.stringify({ location: { directory: '/home/u' }, data: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }] }),
    ]
    const countSrv = requestLog.get(port)!
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/u', OC_DELAYRE_MS: '50',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: [] }), 'utf8').toString('base64'),
    })
    modelHits = countSrv.filter((l) => l === 'GET /api/model').length
    expect(stdout).toContain('DELAYRE 1')
    expect(stdout).toMatch(/^MODEL synth-a mx 1 \?$/m)
    expect(modelHits).toBe(2)
    const view = parseProviderProbe(stdout)
    expect(view.delayedReread).toBe(true)
  })

  it('预算：单请求超时与总 DEADLINE——到期终止后续并标记未完成', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [] }), delayMs: 400 })
    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/u',
      OC_DEADLINE_MS: '700', OC_REQ_TIMEOUT_MS: '250', OC_DELAYRE_MS: '0',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: [] }), 'utf8').toString('base64'),
    })
    // 单请求 250ms 超时（code 0）→ ENDPROBE /api/provider 0；总预算 700ms 不再发后续
    expect(stdout).toMatch(/^ENDPROBE \/api\/provider 0$/m)
    expect(stdout).not.toContain('MODEL ')
    expect(stdout).toContain('RUN_DONE')
  })
})

// ── 目标绑定判定器（合成 /proc 转录；win32 可跑）──────────────────────────────

const HOME = '/home/u'
const ENGINE_PIN = `${HOME}/.ocrc/remote/engine/opencode`
const MANAGED = resolveManagedPaths({ appVersion: '2.11.0', home: HOME, enginePath: ENGINE_PIN })!

/** 合成转录构造器（与发射器同协议行；路径用受管真实形状——/proc 里的 cmdline
 *  本来就是真实绝对路径）。 */
function makeTranscript(o: {
  app?: { pid?: number; start?: number; uid?: number; ppid?: number; args?: string[]; exe?: string | null; bin?: string | null; listen?: string[] } | null
  serve?: { pid?: number; start?: number; uid?: number; args?: string[]; bin?: string | null; omit?: boolean } | null
  /** 第二个 serve 候选（多候选负例）。 */
  serve2?: { pid: number; start?: number } | null
  engines?: Array<{ pid?: number; start?: number; uid?: number; ppid?: number; args?: string[]; listen?: string[] }>
  socks?: Array<{ inode: string; addr?: string; port: number }>
  chains?: Array<{ of: number; rows: Array<[number, number, number]> }>
  home?: string
  selfUid?: number
  appPort?: number
}): string {
  const p = MANAGED
  const b64 = (v: unknown) => Buffer.from(String(v), 'utf8').toString('base64')
  const appPort = o.appPort ?? 2610
  // 端口 hex 与真发射器同规则 4 位补零（/proc/net/tcp 地址列恒 %04X）。
  const hex4 = (p: number): string => p.toString(16).toUpperCase().padStart(4, '0')
  const lines: string[] = ['LOCBEGIN', `HOME ${o.home ?? HOME}`, `SELFUID ${o.selfUid ?? 1000}`, `APPPORT ${appPort} ${hex4(appPort)}`]
  for (const s of o.socks ?? []) lines.push(`SOCK ${s.inode} ${s.addr ?? '0100007F'}:${hex4(s.port)}`)
  const node = p.runtimeNode
  const cli = p.cliJs
  const appArgs = o.app === null ? [] : (o.app?.args ?? [node, `${p.appPrefix}/lib/node_modules/@openchamber/web/server/index.js`, '--port', String(appPort), '-'])
  const serveArgs = [node, cli, 'serve', '--hostname', '127.0.0.1', '--port', String(appPort)]
  if (o.app !== null) {
    const a = o.app ?? {}
    lines.push(`CAND app pid=${a.pid ?? 2000} start=${a.start ?? 1000} uid=${a.uid ?? 1000} ppid=${a.ppid ?? 1500} listen=${(a.listen ?? ['900001']).join(',')} args=${b64(appArgs.join('\n'))} exe=${a.exe === null ? '-' : b64(a.exe ?? node)} bin=${a.bin === null ? '-' : b64(a.bin ?? ENGINE_PIN)}`)
  }
  if (o.serve !== null && !o.serve?.omit) {
    const s = o.serve ?? {}
    lines.push(`CAND serve pid=${s.pid ?? 1500} start=${s.start ?? 900} uid=${s.uid ?? 1000} ppid=1400 listen=- args=${b64((s.args ?? serveArgs).join('\n'))} exe=${b64(node)} bin=${s.bin === null ? '-' : b64(s.bin ?? ENGINE_PIN)}`)
  }
  if (o.serve2) {
    lines.push(`CAND serve pid=${o.serve2.pid} start=${o.serve2.start ?? 901} uid=1000 ppid=1400 listen=- args=${b64(serveArgs.join('\n'))} exe=${b64(node)} bin=${b64(ENGINE_PIN)}`)
  }
  for (const e of o.engines ?? [{ pid: 3000 }]) {
    const listenTok = e.listen === undefined ? '900002' : e.listen.length ? e.listen.join(',') : '-'
    lines.push(`CAND engine pid=${e.pid ?? 3000} start=${e.start ?? 1100} uid=${e.uid ?? 1000} ppid=${e.ppid ?? 2000} listen=${listenTok} args=${b64((e.args ?? [ENGINE_PIN, 'serve', '--port', '40960']).join('\n'))} exe=${b64(ENGINE_PIN)} bin=${b64(ENGINE_PIN)}`)
  }
  const chains = o.chains ?? (o.app === null ? [] : [
    { of: o.app?.pid ?? 2000, rows: [[o.app?.pid ?? 2000, o.app?.ppid ?? 1500, o.app?.start ?? 1000], [o.app?.ppid ?? 1500, 1400, o.serve?.start ?? 900], [1400, 1, 5]] },
    ...(o.engines ?? [{ pid: 3000 }]).map((e) => ({ of: e.pid ?? 3000, rows: [[e.pid ?? 3000, e.ppid ?? 2000, e.start ?? 1100], [e.ppid ?? 2000, o.app?.ppid ?? 1500, o.app?.start ?? 1000], [o.app?.ppid ?? 1500, 1400, o.serve?.start ?? 900]] as Array<[number, number, number]> })),
  ])
  for (const c of chains) for (const [pid, ppid, start] of c.rows) lines.push(`CHAIN of=${c.of} pid=${pid} ppid=${ppid} start=${start}`)
  lines.push('LOCEND')
  return lines.join('\n')
}

const GOOD_SOCKS = [{ inode: '900001', port: 2610 }, { inode: '900002', port: 40960 }]

function judge(text: string, managed = MANAGED) {
  const t = parseLocatorTranscript(text)
  expect(t, text.slice(0, 400)).toBeDefined()
  return judgeInstanceBinding(t as LocatorTranscript, managed)
}

describe('judgeInstanceBinding（合成 /proc 转录）', () => {
  it('唯一受管链选中：serve 唯一 + OPENCODE_BINARY 匹配 + 引擎为应用后代且持有环回监听 → ok', () => {
    const v = judge(makeTranscript({ socks: GOOD_SOCKS }))
    expect(v).toMatchObject({ ok: true, app: { pid: 2000, start: 1000 }, serve: { pid: 1500, start: 900 }, engine: { pid: 3000, start: 1100, port: 40960 }, uid: 1000 })
  })

  it('删受管项（exe 不在受管路径）→ unknown 不回退', () => {
    const v = judge(makeTranscript({ socks: GOOD_SOCKS, app: { exe: '/usr/bin/node' } }))
    expect(v).toMatchObject({ ok: false, reason: 'app-not-managed' })
  })

  it('应用端口多候选 → multi-app-listener；零候选 → no-app-listener；uid 不一致 → uid-mismatch', () => {
    // serve 行缺席（nohup 壳退出）：应用进程携带正确 bin、链可证 → 走应用后代证据；这里引擎也没有 → no-engine
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, engines: [], app: { args: [MANAGED.runtimeNode, `${MANAGED.appPrefix}/server/index.js`, '--port', '2610', '-'], listen: ['900001'] }, chains: [{ of: 2000, rows: [[2000, 1500, 1000], [1500, 1400, 900], [1400, 1, 5]] }] }))).toMatchObject({ ok: false, reason: 'no-engine' })
    const multi = judge(makeTranscript({ socks: [...GOOD_SOCKS, { inode: '900003', port: 2610 }], app: { listen: ['900001'] }, engines: [{ pid: 3001, listen: ['900003'], args: ['/other/engine', 'serve'] }] }))
    expect(multi).toMatchObject({ ok: false, reason: 'multi-app-listener' })
    expect(judge(makeTranscript({ socks: [] }))).toMatchObject({ ok: false, reason: 'no-app-listener' })
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, selfUid: 1001 }))).toMatchObject({ ok: false, reason: 'uid-mismatch' })
  })

  it('OPENCODE_BINARY 与 pin 不一致 → bin-mismatch；无 serve 行但应用进程携带正确 bin 且链可证 → 允许', () => {
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, serve: { bin: '/other/engine' } }))).toMatchObject({ ok: false, reason: 'bin-mismatch' })
    const noServe = judge(makeTranscript({ socks: GOOD_SOCKS, serve: { omit: true }, app: { bin: ENGINE_PIN } }))
    expect(noServe).toMatchObject({ ok: true, serve: { pid: 2000 } })
    const noServeNoBin = judge(makeTranscript({ socks: GOOD_SOCKS, serve: { omit: true }, app: { bin: null } }))
    expect(noServeNoBin).toMatchObject({ ok: false, reason: 'no-opencode-binary' })
  })

  it('D-7 罐装兼容：旧行式输出的 exe/bin 尾换行伪影（b64 带 \\n）→ 解码端剥离，判定整链仍绿', () => {
    const text = makeTranscript({
      socks: GOOD_SOCKS,
      app: { pid: 2000, start: 987654321, listen: ['900001'] },
      serve: { start: 12345678 },
      engines: [{ pid: 3000, start: 9876543210, listen: ['900002'] }],
    })
    // 旧行式发射（修复前）：readlink/sed 输出的尾 \n 被 base64 进载荷——把
    // exe/bin 字段的投影整体换成带尾换行的伪影形态（exe=/bin= 字段锚定：
    // 裸 b64 replaceAll 会命中 args 载荷的 3 字节对齐前缀，把 args 打碎）
    const artifact = (v: string): string => Buffer.from(v + '\n', 'utf8').toString('base64')
    const clean = (v: string): string => Buffer.from(v, 'utf8').toString('base64')
    const withArtifact = text
      .replaceAll('exe=' + clean(MANAGED.runtimeNode), 'exe=' + artifact(MANAGED.runtimeNode))
      .replaceAll('bin=' + clean(ENGINE_PIN), 'bin=' + artifact(ENGINE_PIN))
    expect(withArtifact).not.toBe(text) // 伪影确实注入（防 replace 落空）
    expect(withArtifact).toContain(artifact(MANAGED.runtimeNode))
    // 解码端剥一个尾 \n（对旧行式输出的兼容）：exe/bin 与受管路径逐字相等
    const t = parseLocatorTranscript(withArtifact)
    expect(t).toBeDefined()
    expect(t!.candidates.find((c) => c.kind === 'app')!.exe).toBe(MANAGED.runtimeNode)
    expect(t!.candidates.find((c) => c.kind === 'serve')!.bin).toBe(ENGINE_PIN)
    // 判定器整链（exeOk/appPathOk/serve binOk/链）在伪影剥离后全绿
    expect(judgeInstanceBinding(t!, MANAGED)).toMatchObject({ ok: true })
  })

  it('serve 多候选 → multi-serve；引擎多候选 → multi-engine（不做首进程回退）；无引擎 → no-engine', () => {
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, serve2: { pid: 1501 } }))).toMatchObject({ ok: false, reason: 'multi-serve' })
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, engines: [{ pid: 3000 }, { pid: 3001, start: 1101 }] }))).toMatchObject({ ok: false, reason: 'multi-engine' })
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, engines: [] }))).toMatchObject({ ok: false, reason: 'no-engine' })
  })

  it('引擎未持有环回监听 → engine-no-listen；监听在非环回地址 → engine-no-listen；端口无法定位 → engine-port-unknown', () => {
    expect(judge(makeTranscript({ socks: [{ inode: '900001', port: 2610 }], engines: [{ listen: [] }] }))).toMatchObject({ ok: false, reason: 'engine-no-listen' })
    expect(judge(makeTranscript({ socks: [{ inode: '900001', port: 2610 }, { inode: '900002', addr: 'AABBCCDD', port: 40960 }] }))).toMatchObject({ ok: false, reason: 'engine-no-listen' })
    expect(judge(makeTranscript({ socks: [...GOOD_SOCKS, { inode: '900004', port: 3000 }], engines: [{ listen: ['900002', '900004'], args: [ENGINE_PIN, 'serve'] }] }))).toMatchObject({ ok: false, reason: 'engine-port-unknown' })
  })

  it('链路断（祖先缺行/不连续）→ chain-broken；转录畸形 → parseLocatorTranscript undefined', () => {
    expect(judge(makeTranscript({
      socks: GOOD_SOCKS,
      chains: [
        { of: 2000, rows: [[2000, 1500, 1000], [1500, 1400, 900], [1400, 1, 5]] },
        { of: 3000, rows: [[3000, 9999, 1100], [9999, 1, 5]] },
      ],
    }))).toMatchObject({ ok: false, reason: 'no-engine' })
    expect(judge(makeTranscript({
      socks: GOOD_SOCKS,
      chains: [
        { of: 2000, rows: [[2000, 1500, 1000], [1500, 1400, 900], [1400, 1, 5]] },
        { of: 3000, rows: [[3000, 2000, 1100], [2500, 1500, 1000]] },
      ],
    }))).toMatchObject({ ok: false, reason: 'chain-broken' })
    expect(parseLocatorTranscript('LOCBEGIN\nJUNK\nLOCEND')).toBeUndefined()
    expect(parseLocatorTranscript('no markers')).toBeUndefined()
  })
})

// ── 绑定运行程序（authSyncRunProgram）：假引擎全平台实跑（win32 可跑）────────

/** 双假引擎布局：目标（transcript 指向）+ 第二引擎（同机另一端口）。全程断言
 *  只有目标端口收到请求——第二引擎请求与写日志为空。 */
function fakeEngine(opts: { creds?: Array<Record<string, unknown>>, onPost?: (body: Record<string, unknown>) => number | object, postCode?: number } = {}): Promise<{ srv: Server; port: number; log: string[]; posts: Array<Record<string, unknown>> }> {
  const state = { log: [] as string[], posts: [] as Array<Record<string, unknown>> }
  const srv = createServer((req, res) => {
    state.log.push(`${req.method} ${req.url?.split('?')[0]}`)
    const base = req.url?.split('?')[0] ?? ''
    const auth = req.headers.authorization
    if (auth !== 'Basic ' + Buffer.from('opencode:synth-engine-pw').toString('base64')) {
      res.writeHead(401); res.end('{"error":"no"}'); return
    }
    if (req.method === 'GET' && base === '/api/credential') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: opts.creds ?? [] }))
      return
    }
    if (req.method === 'POST' && base === '/api/credential') {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        const parsed = JSON.parse(body) as Record<string, unknown>
        state.posts.push(parsed)
        const code = opts.postCode ?? 200
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: `row-${state.posts.length}` } }))
      })
      return
    }
    res.writeHead(404); res.end('{}')
  })
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, port: (srv.address() as { port: number }).port, log: state.log, posts: state.posts })
    })
  })
}

function runSyncProgram(o: { transcript: string; gen?: number[]; targetPort: number; payload?: string; mode?: string; managedHome?: string; providers?: boolean; expectedB64?: string }): Promise<{ stdout: string; code: number | null }> {
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-runprog-'))
  const prog = join(dir, 'authsync-run.cjs')
  writeFileSync(prog, authSyncRunProgram())
  const env: Record<string, string> = {
    OCRC_RUN_MODE: o.mode ?? 'sync',
    LOC_B64: Buffer.from(o.transcript, 'utf8').toString('base64'),
    OCRC_MANAGED_B64: Buffer.from(JSON.stringify(resolveManagedPaths({ appVersion: '2.11.0', home: '$HOME', enginePath: ENGINE_PIN })), 'utf8').toString('base64'),
    OC_PORT: String(o.targetPort),
    OC_PW: 'synth-engine-pw',
    OCRC_PROVIDERS: o.providers ? '1' : '0',
  }
  if (o.expectedB64) env.EXPECTED_B64 = o.expectedB64
  if (o.gen) env.GEN_B64 = Buffer.from(JSON.stringify(o.gen), 'utf8').toString('base64')
  return runNode(prog, env, o.payload ?? '').then((r) => { rmSync(dir, { recursive: true, force: true }); return { stdout: r.stdout, code: r.code } })
}

describe('authSyncRunProgram（双假引擎端到端）', () => {
  it('合法绑定同代际 → POST 提交；第二引擎零请求零写', async () => {
    const target = await fakeEngine({ creds: [{ id: 'synth-a', active: false, integrationID: 'synth-a', value: { type: 'key', key: SECRET_OLDROW } }] })
    const other = await fakeEngine({})
    secondServer = other.srv
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1, 1, 1],
      targetPort: target.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'sk-new-key-0001' }] }),
    })
    expect(stdout).toMatch(/^BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960$/m)
    expect(stdout).toMatch(/^GEN phase=bind ok=1$/m)
    expect(stdout).toMatch(/^GEN phase=pre ok=1$/m)
    expect(stdout).toMatch(/^REPLY ok synth-a$/m)
    expect(stdout).toMatch(/^CREDS phase=post$/m)
    expect(stdout).toContain('RUN_DONE')
    // 只有目标端口收到请求；提交恰好一次 POST；载荷含新 key 与 activate
    expect(target.log).toContain('POST /api/credential')
    expect(target.posts).toHaveLength(1)
    expect(JSON.stringify(target.posts[0])).toContain('sk-new-key-0001')
    expect(JSON.stringify(target.posts[0])).toContain('"activate":true')
    // 第二引擎：零请求零写
    expect(other.log).toEqual([])
    expect(other.posts).toEqual([])
    // 明文 key 不出现在任何输出
    expect(stdout).not.toContain('sk-new-key-0001')
    await new Promise<void>((r) => target.srv.close(() => r()))
  })

  it('绑定失败（转录无监听者）→ BIND=unknown + ENGINE=not-running，零引擎请求', async () => {
    const target = await fakeEngine({})
    const other = await fakeEngine({})
    secondServer = other.srv
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: [] }),
      targetPort: target.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'sk-new-key-0001' }] }),
    })
    expect(stdout).toMatch(/^BIND=unknown reason=no-app-listener$/m)
    expect(stdout).toMatch(/^ENGINE=not-running$/m)
    expect(stdout).not.toContain('REPLY')
    expect(target.log).toEqual([])
    expect(other.log).toEqual([])
    await new Promise<void>((r) => target.srv.close(() => r()))
  })

  it('代际复验失败（pre=0）→ 零 POST；GEN post=0 → REPLY 已发生但报 GEN phase=post ok=0', async () => {
    const target = await fakeEngine({})
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1, 0, 0],
      targetPort: target.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'sk-new-key-0001' }] }),
    })
    expect(stdout).toMatch(/^GEN phase=pre ok=0$/m)
    expect(stdout).toContain('GENFAIL pre')
    expect(stdout).not.toContain('REPLY')
    expect(target.posts).toEqual([])
    await new Promise<void>((r) => target.srv.close(() => r()))

    const target2 = await fakeEngine({})
    const { stdout: out2 } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1, 1, 0],
      targetPort: target2.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'sk-new-key-0001' }] }),
    })
    // 提交已发生（引擎日志有 POST），但代际 post 失败 → ok=0（控制端据此 cannot-confirm）
    expect(out2).toMatch(/^GEN phase=post ok=0$/m)
    expect(out2).toMatch(/^REPLY ok synth-a$/m)
    expect(target2.posts).toHaveLength(1)
    await new Promise<void>((r) => target2.srv.close(() => r()))
  })

  it('凭据读回：CRED 行带 active 位；integrationID 真缺失回退行 id；不可用 → ?', async () => {
    const target = await fakeEngine({ creds: [
      { id: 'row1', active: true, integrationID: 'synth-a', value: { type: 'key', key: SECRET_KEY } },
      { id: 'row2', active: false, integrationID: 'synth-b', value: { type: 'key', key: SECRET_OLDROW } },
      { id: 'row3', active: true, value: { type: 'key', key: SECRET_INFO } }, // 真缺失 integrationID → 回退 row3
      { id: 'row4', active: true, integrationID: '', value: { type: 'key', key: 'x' } }, // 不可用 → ?
    ] })
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1],
      mode: 'verify',
      targetPort: target.port,
    })
    expect(stdout).toMatch(/^CRED synth-a 1 [0-9a-f]{12} \d+ \S{1,8}$/m)
    expect(stdout).toMatch(/^CRED synth-b 0 /m)
    expect(stdout).toMatch(/^CRED row3 1 /m)
    expect(stdout).toMatch(/^CRED \? 1 /m)
    expect(stdout).not.toContain(SECRET_KEY)
    await new Promise<void>((r) => target.srv.close(() => r()))
  })

  it('远端内嵌判定器与控制端 TS 判定器同源（同转录同裁决）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-judge-'))
    const prog = join(dir, 'judge.cjs')
    // 追加导出：同一进程里拿内嵌判定器与转录解析器
    writeFileSync(prog, authSyncRunProgram() + '\nmodule.exports = { judge: judgeInstanceBinding, parse: parseLocatorTranscript };\n')
    const requireCjs = createRequire(join(dir, 'index.js'))
    const m = requireCjs(prog) as { judge: typeof judgeInstanceBinding, parse: typeof parseLocatorTranscript }
    const fixtures = [
      makeTranscript({ socks: GOOD_SOCKS }),
      makeTranscript({ socks: GOOD_SOCKS, serve: { bin: '/other/engine' } }),
      makeTranscript({ socks: [] }),
      makeTranscript({ socks: GOOD_SOCKS, engines: [{ pid: 3000 }, { pid: 3001 }] }),
    ]
    for (const f of fixtures) {
      const t = m.parse(f) as LocatorTranscript
      expect(t).toBeDefined()
      expect(m.judge(t, MANAGED)).toEqual(judgeInstanceBinding(t, MANAGED))
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it('F3 判定面管道回归：EXPECTED_B64 从真实 payload 提取送达程序 → 期望对的 MODEL 行出现（修复前恒「无行」）', async () => {
    // 本地假引擎四端点（模块级 routes 服务，beforeEach 每用例清空）
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/u/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { npm: '@synth/pa' } } } },
    ]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'synth-a', activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a', available: true },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })
    routes.set('/api/credential', { code: 200, body: JSON.stringify({ data: [] }) })

    const expected = { pairs: [['synth-a', 'mx']] as Array<[string, string]>, providerIds: ['synth-a'] }
    // 期望值必须从**真实 buildAuthSyncRunScript 载荷**里提取（直喂 env 会重蹈
    // 覆辙：旧缺陷正是 builder↔程序 名字错位，单测直喂绕过了它）
    const t = buildAuthSyncRunScript('24.22.0', {
      mode: 'verify',
      appVersion: '2.11.0',
      instancePort: 2610,
      enginePath: ENGINE_PIN,
      providers: true,
      expected,
    })
    const script = Buffer.from(t.payload, 'base64').toString('utf8')
    const m = /^EXPECTED_B64='([A-Za-z0-9+/=]+)' \\$/m.exec(script)
    expect(m, '生产脚本必须设程序在读的 EXPECTED_B64（旧名 OCRC_EXPECTED_B64 是死名）').toBeTruthy()
    const fromPayload = m![1]!
    expect(Buffer.from(fromPayload, 'base64').toString('utf8')).toBe(JSON.stringify(expected))

    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1, 1],
      targetPort: port,
      mode: 'verify',
      providers: true,
      expectedB64: fromPayload,
    })
    expect(stdout).toMatch(/^BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960$/m)
    expect(stdout).toMatch(/^CFGDOC 1 TARGET_SYNC [0-9a-f]{8} 1 synth-a\/mx - synth-a$/m)
    // 修复前：expected 恒空 → /api/model 无期望对可匹配 → MODEL 恒无行、DEF 缺失
    expect(stdout).toMatch(/^MODEL synth-a mx 1 ready$/m)
    expect(stdout).toMatch(/^DEF synth-a mx$/m)
    expect(stdout).toMatch(/^GEN phase=post ok=1$/m)
    expect(stdout).toContain('RUN_DONE')
  })
})

// ── 脚本形态与完整 shell 定位器（POSIX 环境标注执行）──────────────────────────

describe('脚本形态', () => {
  it('运行脚本：发射器在 node 门之前；mode/providers 进环境；无 pin 直接 refused 零请求', () => {
    const run = buildAuthSyncRunScript('24.22.0', { mode: 'sync', appVersion: '2.11.0', instancePort: 2610, enginePath: ENGINE_PIN, providers: true })
    expect(run.command).toContain('OCRC-AUTHSYNC-RUN mode=sync')
    const script = Buffer.from(run.payload, 'base64').toString('utf8')
    const gateIdx = script.indexOf('ENGINE=runtime-missing')
    const callIdx = script.indexOf('"$N" "$PROG"')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(callIdx).toBeGreaterThan(gateIdx)
    expect(script).toContain("OCRC_PROVIDERS='1'")
    // 定位器先写转录，node 才消费
    expect(script.indexOf('APPPORT')).toBeGreaterThan(-1)
    // 无 pin：脚本层面直接 BIND=unknown，零 node 调用、零 stdin 载荷
    const noPin = buildAuthSyncRunScript('24.22.0', { mode: 'sync', appVersion: '2.11.0', instancePort: 2610, enginePath: undefined, providers: true })
    expect(noPin.command).toContain('reason=no-managed-paths')
    expect(noPin.command).not.toContain('base64 -d')
    expect(noPin.payload).toBe('')
  })

  it('F1 传输钉死（三模式）：启动器 <2KB 且零程序体；程序体与选项只经 stdin；sync 载荷内嵌 stdin（凭据明文不进 argv/载荷明文）', () => {
    const providersJson = JSON.stringify({ providers: [{ id: 'synth-a', key: 'sk-synth-f1probe-0001' }] })
    for (const mode of ['verify', 'sync', 'creds'] as const) {
      const run = buildAuthSyncRunScript('24.22.0', {
        mode,
        appVersion: '2.11.0',
        instancePort: 2610,
        enginePath: ENGINE_PIN,
        providers: mode === 'verify',
        providersJson: mode === 'sync' ? providersJson : undefined,
      })
      // ① 启动器（ssh 单 argv 元素）硬上限 2KB——win32 CreateProcess 单 argv
      //    32,767 上限的结构性保险；旧形态 ~42KB 直接 ENAMETOOLONG。
      expect(run.command.length).toBeLessThan(2048)
      // ② 启动器里只有「解码 + 执行」：无程序体、无定位器、无选项、无凭据。
      expect(run.command).toContain('base64 -d > "$T"')
      expect(run.command).toContain('sh "$T"')
      expect(run.command).not.toContain('APPPORT')
      expect(run.command).not.toContain('OCRC_PROVIDERS')
      expect(run.command).not.toContain('-e "$(echo')
      expect(run.command).not.toContain('sk-synth-')
      // ③ 程序体（内嵌 base64）与全部选项只在 stdin 载荷里。
      const script = Buffer.from(run.payload, 'base64').toString('utf8')
      expect(script).toContain(`printf %s '${Buffer.from(authSyncRunProgram(), 'utf8').toString('base64')}'`)
      expect(script).toContain("OCRC_RUN_MODE='" + mode + "'")
      expect(script).toContain("OCRC_MANAGED_B64='")
      // F3 修复钉死：期望对进程序读的 EXPECTED_B64（旧名 OCRC_EXPECTED_B64 是
      // 程序从不读的死名——定义面期望恒空），死名不得复活。
      expect(script).toContain("EXPECTED_B64='")
      expect(script).not.toContain('OCRC_EXPECTED_B64')
      // instancePort 只进定位器（APPPORT），不进 node env（程序从不读 OCRC_PORT）
      expect(script).not.toContain('OCRC_PORT=')
      expect(script).toContain('"$N" "$PROG"')
      // node 按文件执行程序体：argv 里只有临时文件路径，无程序体（对端 ps 零程序文本）。
      expect(script).not.toContain('-e "$(echo')
      if (mode === 'sync') {
        // ④ sync 提交载荷内嵌进同一份 stdin 载荷：远端解码后直通 node stdin。
        const provB64 = Buffer.from(providersJson, 'utf8').toString('base64')
        expect(script).toContain(`printf %s '${provB64}' | base64 -d |`)
        // 凭据明文既不进 argv，也不以明文出现在载荷脚本里（只有 base64）。
        expect(run.command).not.toContain('sk-synth-f1probe')
        expect(script).not.toContain('sk-synth-f1probe')
      } else {
        expect(script).not.toContain('| base64 -d |')
      }
    }
  })

  it('D-1..D-4 解析级钉死：≥2 位 inode/starttime 原值过解析器与判定器（${10}/${20} 语义）', () => {
    // 合成转录直接用多位数值（真机实证形状：inode 9 位、starttime 9–10 位）
    const text = makeTranscript({
      appPort: 26100,
      socks: [{ inode: '123456789', port: 26100 }, { inode: '42424242', port: 40960 }],
      app: { pid: 2000, start: 987654321, listen: ['123456789'] },
      serve: { start: 12345678 },
      engines: [{ pid: 3000, start: 9876543210, listen: ['42424242'] }],
    })
    const t = parseLocatorTranscript(text)
    expect(t).toBeDefined()
    expect(t!.socks.map((s) => s.inode)).toEqual(['123456789', '42424242'])
    expect(t!.appPort).toBe(26100)
    expect(t!.candidates.find((c) => c.kind === 'app')).toMatchObject({ pid: 2000, start: 987654321, ppid: 1500, listen: ['123456789'] })
    expect(t!.candidates.find((c) => c.kind === 'engine')).toMatchObject({ pid: 3000, start: 9876543210 })
    // CHAIN 行的 start 是 CAND/祖先 stat 的多位原值；fixture 对 init(1) 的
    // 起始时刻本来就可以是小数值（末行 [1400,1,5] 是夹具自己的硬编码）——
    // 钉我们合成的受管链两行 + 夹具末行
    const appChain = t!.chains.find((r) => r.of === 2000)
    expect(appChain).toBeDefined()
    expect(t!.chains.filter((r) => r.of === 2000).map((r) => r.start)).toEqual([987654321, 12345678, 5])
    // 判定器在多位数 start 上同样给出受管链全绿裁决
    expect(judgeInstanceBinding(t!, MANAGED)).toMatchObject({ ok: true })
  })

  it('D-1..D-4 真执行回归（真实 sh 跑发射器）：≥10/≥20 字段仿真 /proc → SOCK/APPINODES/CAND start 全发射真实多位数值；默认端口 2610（0A32）补零选门（D-5）；无 sh 环境跳过', { skip: !HAS_POSIX_SH }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-locator-exec-'))
    try {
      const home = join(dir, 'home')
      const procRoot = join(dir, 'proc')
      // /proc/net/tcp 仿真。字段：sl local rem st tx:rx tr:tm retrnsmt uid timeout inode …
      // 行 1：默认端口 2610（地址列恒 4 位补零 → 0A32，不是 A32——D-5 之病即在此）
      // LISTEN，inode 9 位；行 2：≥4096 端口 26100（65F4）LISTEN；行 3：其他端口
      // LISTEN；行 4：非监听（st=01）——不得发射。
      mkdirSync(join(procRoot, 'net'), { recursive: true })
      writeFileSync(join(procRoot, 'net', 'tcp'), [
        '  0: 0100007F:0A32 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123456789 1 0000000000000000',
        '  1: 0100007F:65F4 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 234567890 1 0000000000000000',
        '  2: 0100007F:A000 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 424242 1 0000000000000000',
        '  3: 0100007F:0A32 0100007F:BEEF 01 00000000:00000000 00:00000000 00000000 1000 0 555555 1 0000000000000000',
        '',
      ].join('\n'))
      writeFileSync(join(procRoot, 'net', 'tcp6'), '')
      // 假进程树：app pid=2000（fd 同时挂两个应用端口各自的 socket inode；stat
      // 第 20 字段 starttime=987654321 多位）+ 祖先链 1500→1400→1 供 CHAIN 走通
      const procStat = (pid: number, ppid: number, start: number): string =>
        `${pid} (proc) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 10 5 0 0 20 0 1 0 0 ${start} 12345678 18446744073709551615 1 0\n`
      for (const [pid, ppid, start] of [[2000, 1500, 987654321], [1500, 1400, 111111111], [1400, 1, 222222222], [1, 0, 333333333]] as const) {
        mkdirSync(join(procRoot, String(pid), 'fd'), { recursive: true })
        writeFileSync(join(procRoot, String(pid), 'stat'), procStat(pid, ppid, start))
      }
      writeFileSync(join(procRoot, '2000', 'cmdline'), 'node\0/app/lib/cli.js\0')
      writeFileSync(join(procRoot, '2000', 'environ'), 'OPENCODE_BINARY=/engine/bin\0HOME=/home/u\0')
      writeFileSync(join(procRoot, '2000', 'fd', '3'), '')
      // 真发射器原样执行：仅把 /proc 根指到仿真目录（其余字节不动——病在
      // $10/$20/端口补零，不在喂什么）。注意：fd 的 socket:[…] 条目必须经 sh
      // 重定向创建——Windows 侧 writeFileSync 写不进带冒号的文件名（会退化成
      // NTFS ADS，ls 只见 `socket`）。
      const fdDir = join(procRoot, '2000', 'fd').replaceAll('\\', '/')
      // 每次运行只挂本端口选中 inode 的 fd 条目（先清上一个）：listen 字段
      // 因此恰为「该端口门选中的 inode」——端口门选错当场可见。
      const execLocator = async (instancePort: number, inode: string): Promise<{ stdout: string; stderr: string; code: number | null }> => {
        const body = locatorScriptBody({ appVersion: '2.11.0', instancePort, enginePath: ENGINE_PIN })
        const prog = join(dir, `locator-exec-${instancePort}.sh`)
        writeFileSync(prog, body.replaceAll('/proc/', '"$PROCROOT"/'))
        // Linux 执行位：下方 sh -c 按路径 exec 本脚本，无 +x 即退出码 126
        // （CI ubuntu 的失败根因；Windows/Git Bash 无执行位概念所以本地一直绿）。
        chmodSync(prog, 0o755)
        const fdSetup = `rm -f '${fdDir}'/socket:\\[*; : > '${fdDir}/socket:[${inode}]';`
        return runSh(`${fdSetup} '${prog.replaceAll('\\', '/')}'`, '', {
          PROCROOT: procRoot.replaceAll('\\', '/'),
          HOME: home.replaceAll('\\', '/'),
        })
      }

      // ── 场景一：默认端口 2610（地址列 0A32）——D-5 修复的主断言 ─────────
      // 修复前 PHEX='A32'（无补零）与 '0A32' 恒不等 → APPINODES 空 → CAND 永缺。
      const a = await execLocator(2610, '123456789')
      expect(a.code).toBe(0)
      // APPPORT hex 补零对齐 /proc 格式（不是 A32）
      expect(a.stdout).toContain('APPPORT 2610 0A32')
      expect(a.stdout).not.toContain('APPPORT 2610 A32')
      // D-1：SOCK 行第 10 字段（inode）多位原值——$10 之病会发射 "SOCK 0:0 <addr>"
      expect(a.stdout).toMatch(/^SOCK 123456789 0100007F:0A32$/m)
      expect(a.stdout).toMatch(/^SOCK 234567890 0100007F:65F4$/m)
      // 其他端口监听也发射（全量白名单吐），但非监听行（st≠0A）绝不发射
      expect(a.stdout).toMatch(/^SOCK 424242 0100007F:A000$/m)
      expect(a.stdout).not.toContain('SOCK 555555')
      // D-3/D-4 + D-5：应用端口门选中的恰是 0A32 的 inode；CAND start = stat
      // 第 20 字段原值（$20 之病 = ppid 拼 0，如 15000）
      expect(a.stdout).toMatch(/^CAND app pid=2000 start=987654321 uid=\d+ ppid=1500 listen=123456789 args=[A-Za-z0-9+/=]+ exe=- bin=[A-Za-z0-9+/=]+$/m)
      expect(a.stdout).not.toContain('listen=234567890')
      expect(a.stdout).toContain('CHAIN of=2000 pid=2000 ppid=1500 start=987654321')
      // 管道尽头是解析器：发射→解析全链路成（病态 $10 下此值为 undefined）
      const ta = parseLocatorTranscript(a.stdout)
      expect(ta).toBeDefined()
      expect(ta!.socks.map((s) => s.inode)).toContain('123456789')
      expect(ta!.candidates.find((c) => c.kind === 'app')?.start).toBe(987654321)

      // ── 场景二：≥4096 端口 26100（65F4，本就 4 位）——保持绿 ────────────
      const b = await execLocator(26100, '234567890')
      expect(b.code).toBe(0)
      expect(b.stdout).toContain('APPPORT 26100 65F4')
      expect(b.stdout).toMatch(/^SOCK 234567890 0100007F:65F4$/m)
      expect(b.stdout).toMatch(/^CAND app pid=2000 start=987654321 uid=\d+ ppid=1500 listen=234567890 /m)
      expect(b.stdout).not.toContain('listen=123456789')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('D-6 真执行回归（启动器编排全链路）：转录整段落盘 $LOC（stdout 零转录行）且经 LOC_B64 字节级送达程序（无 sh 环境跳过）', { skip: !HAS_POSIX_SH }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-redirect-'))
    try {
      const home = join(dir, 'home')
      const procRoot = join(dir, 'proc')
      // 仿真 /proc（同 D-1..D-5 夹具；默认端口 2610=0A32——真机沙箱部署形状）
      mkdirSync(join(procRoot, 'net'), { recursive: true })
      writeFileSync(join(procRoot, 'net', 'tcp'), [
        '  0: 0100007F:0A32 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123456789 1 0000000000000000',
        '  2: 0100007F:A000 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 424242 1 0000000000000000',
        '',
      ].join('\n'))
      writeFileSync(join(procRoot, 'net', 'tcp6'), '')
      const procStat = (pid: number, ppid: number, start: number): string =>
        `${pid} (proc) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 10 5 0 0 20 0 1 0 0 ${start} 12345678 18446744073709551615 1 0\n`
      for (const [pid, ppid, start] of [[2000, 1500, 987654321], [1500, 1400, 111111111], [1400, 1, 222222222], [1, 0, 333333333], [3000, 2000, 9876543210]] as const) {
        mkdirSync(join(procRoot, String(pid), 'fd'), { recursive: true })
        writeFileSync(join(procRoot, String(pid), 'stat'), procStat(pid, ppid, start))
      }
      // 真机 $HOME 形状探测（Git sh 会把 TEMP 下的 HOME 翻译成 /tmp/…；发射器
      // 的 NODE_BIN/CLI_JS 用的是这个翻译形）——夹具 cmdline/environ 与之一致，
      // 判定器 MANAGED 也用它构造，三方同源。
      const tHome = (await runSh('echo "$HOME"', '', { HOME: home.replaceAll('\\', '/') })).stdout.trim()
      const managedT = resolveManagedPaths({ appVersion: '2.11.0', home: tHome, enginePath: ENGINE_PIN })!
      const appCmdline = [managedT.runtimeNode, `${managedT.appPrefix}/lib/node_modules/@openchamber/web/server/index.js`, '--port', '2610', '-'].join('\0') + '\0'
      const serveCmdline = [managedT.runtimeNode, managedT.cliJs, 'serve', '--hostname', '127.0.0.1', '--port', '2610'].join('\0') + '\0'
      const engineCmdline = [ENGINE_PIN, 'serve', '--port', '40960'].join('\0') + '\0'
      const environ = `OPENCODE_BINARY=${ENGINE_PIN}\0HOME=${tHome}\0`
      writeFileSync(join(procRoot, '2000', 'cmdline'), appCmdline)
      writeFileSync(join(procRoot, '2000', 'environ'), environ)
      writeFileSync(join(procRoot, '1500', 'cmdline'), serveCmdline)
      writeFileSync(join(procRoot, '1500', 'environ'), environ)
      writeFileSync(join(procRoot, '3000', 'cmdline'), engineCmdline)
      writeFileSync(join(procRoot, '3000', 'environ'), environ)
      // 假 node 桩钉在受管路径：把 LOC_B64 解码落到 LOC_DUMP（字节级取证），
      // stdout 只吐 STUB_DONE——转录若漏 stdout 在此当场可见
      const nodeBin = join(home, '.ocrc', 'remote', 'runtime', `node-v${NODE_RUNTIME.version}`, 'bin', 'node')
      mkdirSync(dirname(nodeBin), { recursive: true })
      writeFileSync(nodeBin, [
        '#!/bin/sh',
        'printf %s "$LOC_B64" | base64 -d > "$LOC_DUMP"',
        'echo "STUB_DONE"',
        'cat > /dev/null',
      ].join('\n'))
      chmodSync(nodeBin, 0o755)
      // rm 桩：.ocrc-loc.* 只留档（cp 到 RM_DUMP）不真删——$LOC 得以存活供断言
      const stubBin = join(dir, 'stub-bin')
      mkdirSync(stubBin, { recursive: true })
      const rmDump = join(dir, 'rm-dump')
      mkdirSync(rmDump)
      const rmLog = join(dir, 'rm-log.txt')
      writeFileSync(join(stubBin, 'rm'), [
        '#!/bin/sh',
        'for a in "$@"; do',
        '  echo "RM-ARG: $a" >> "$RM_LOG"',
        '  case "$a" in */.ocrc-loc.*) cp "$a" "$RM_DUMP/${a##*/}" 2>>"$RM_LOG" ;; esac',
        'done',
        'exit 0',
      ].join('\n'))
      chmodSync(join(stubBin, 'rm'), 0o755)
      const locDump = join(dir, 'loc-dump.txt')

      const t = buildAuthSyncRunScript('24.22.0', {
        mode: 'verify',
        appVersion: '2.11.0',
        instancePort: 2610,
        enginePath: ENGINE_PIN,
        providers: false,
      })
      // 启动器编排全链路：command（launcher）作为单 argv 元素 + payload 走 stdin
      // （与 spawn('ssh', args) 同构）；PATH 前插 rm 桩目录
      const stubDir = stubBin.replaceAll('\\', '/')
      const fdDir = join(procRoot, '2000', 'fd').replaceAll('\\', '/')
      // PATH 条目必须 MSYS 形（/c/…）——Windows 形（C:/…）在该位不参与命令查找
      const msys = (p: string): string => p.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
      // fd 的 socket:[…] 条目经 sh 重定向创建（Windows writeFileSync 写不进带
      // 冒号文件名——同 D-1 的 ADS 坑）；随后启动器编排全链路：launcher 文本
      // 本身就是 shell 代码（不得加引号当路径），payload 走 stdin（与
      // spawn('ssh', args) 同构）；PATH 前插 rm 桩目录。
      const command = `: > '${fdDir}/socket:[123456789]'; : > '${procRoot.replaceAll('\\', '/')}/3000/fd/socket:[424242]'; PATH='${msys(stubDir)}':"$PATH"\nexport PATH\n${t.command}`
      // payload 走 stdin：仅做 /proc 根 shim（同 D-1；其余字节不动）
      // payload 走 stdin：t.payload 是 base64(script)——先解码做 /proc 根 shim
      // （同 D-1；其余字节不动）再按传输契约重新编码（直接对 base64 文本做
      // replaceAll 会破坏 base64 字母表里的 '/'，解码即垃圾）。
      const script = Buffer.from(t.payload, 'base64').toString('utf8').replaceAll('/proc/', '"$PROCROOT"/')
      const out = await runSh(command, Buffer.from(script, 'utf8').toString('base64'), {
        PROCROOT: procRoot.replaceAll('\\', '/'),
        HOME: home.replaceAll('\\', '/'),
        RM_DUMP: rmDump.replaceAll('\\', '/'),
        RM_LOG: rmLog.replaceAll('\\', '/'),
        LOC_DUMP: locDump.replaceAll('\\', '/'),
      })
      expect(out.code).toBe(0)
      // stdout 只允许桩状态行——D-6 之病：整份转录漏到 stdout
      expect(out.stdout.trim()).toBe('STUB_DONE')
      expect(out.stdout).not.toContain('LOCBEGIN')
      expect(out.stdout).not.toContain('SOCK ')
      expect(out.stdout).not.toContain('APPPORT')
      // $LOC 经 rm 桩留档读回：完整转录逐段在场（LOCBEGIN…APPPORT/SOCK/CAND/CHAIN…LOCEND）
      const locFiles = readdirSync(rmDump).filter((f) => f.startsWith('.ocrc-loc.'))
      expect(locFiles, `rm 桩日志：${readFileSync(rmLog, 'utf8').slice(0, 800)}`).toHaveLength(1)
      const loc = readFileSync(join(rmDump, locFiles[0]!), 'utf8')
      expect(loc).toContain('LOCBEGIN')
      expect(loc).toContain('APPPORT 2610 0A32')
      expect(loc).toMatch(/^SOCK 123456789 0100007F:0A32$/m)
      expect(loc).toMatch(/^CAND app pid=2000 start=987654321 .* listen=123456789 /m)
      expect(loc).toContain('CHAIN of=2000')
      expect(loc.trim().endsWith('LOCEND')).toBe(true)
      // 解析全链路：$LOC 即合法转录（病态下只有 LOCEND 一行 → undefined）
      const parsed = parseLocatorTranscript(loc)
      expect(parsed).toBeDefined()
      expect(parsed!.appPort).toBe(2610)
      expect(parsed!.candidates.find((c) => c.kind === 'app')?.start).toBe(987654321)
      // LOC_B64 字节级送达程序环境：桩解码出的转录与 $LOC 逐字节相等
      expect(readFileSync(locDump, 'utf8')).toBe(loc)
      // ── D-7 真执行断言：exe/bin 无尾换行伪影，判定器整链全绿 ───────────
      // bin 由真实 sed 投影（输出天然带尾 \n）——修复前解码含尾换行，
      // binOk 恒假 → ok:false。strict 逐字相等是本批主断言。
      const serveBin = parsed!.candidates.find((c) => c.kind === 'serve')?.bin
      expect(serveBin).toBe(ENGINE_PIN)
      // exe：本夹具 /proc/2000/exe 是普通文件（无符号链接），readlink 失败 →
      // '-' → undefined → exeOk 走 args[0] 回退分支（exe 投影由罐装用例覆盖）
      expect(parsed!.candidates.find((c) => c.kind === 'app')!.exe).toBeUndefined()
      const judgeHome = parsed!.home
      const managedLive = resolveManagedPaths({ appVersion: '2.11.0', home: judgeHome, enginePath: ENGINE_PIN })!
      expect(judgeInstanceBinding(parsed!, managedLive)).toMatchObject({ ok: true, app: { pid: 2000 }, serve: { pid: 1500 }, engine: { pid: 3000 } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('D-6 源码级钉死：定位器段以花括号组整段重定向落盘，行尾拼接不得复活', () => {
    const t = buildAuthSyncRunScript('24.22.0', {
      mode: 'verify',
      appVersion: '2.11.0',
      instancePort: 2610,
      enginePath: ENGINE_PIN,
      providers: false,
    })
    const script = Buffer.from(t.payload, 'base64').toString('utf8')
    const lines = script.split('\n')
    const braceIdx = lines.findIndex((l) => l === '{')
    const redirectIdx = lines.findIndex((l) => l === '} > "$LOC"')
    // 花括号组：{ 起于发射器本体之前，} > "$LOC" 收于其后
    expect(braceIdx).toBeGreaterThan(-1)
    expect(redirectIdx).toBeGreaterThan(braceIdx)
    expect(lines[braceIdx + 1]).toMatch(/^PORT=/)
    // 旧行尾拼接形态不得复活（那会把重定向缩到 echo LOCEND 一行）
    expect(script).not.toMatch(/echo LOCEND > "/)
  })

  it('F3 env 配对审计（防再犯）：脚本设置的每个变量程序都读；程序读的每个非缝变量脚本都设', () => {
    const t = buildAuthSyncRunScript('24.22.0', {
      mode: 'verify',
      appVersion: '2.11.0',
      instancePort: 2610,
      enginePath: ENGINE_PIN,
      providers: true,
      expected: { pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] },
    })
    const script = Buffer.from(t.payload, 'base64').toString('utf8')
    // 脚本侧：node 调用前的 env 前缀赋值块（LOC_B64= 起到 "$N" "$PROG" 止）
    const lines = script.split('\n')
    const blockStart = lines.findIndex((l) => l.startsWith('LOC_B64='))
    const callIdx = lines.findIndex((l) => l === '"$N" "$PROG"')
    expect(blockStart).toBeGreaterThan(-1)
    expect(callIdx).toBeGreaterThan(blockStart)
    const setVars = lines.slice(blockStart, callIdx)
      .map((l) => /^([A-Z][A-Z0-9_]+)=/.exec(l)?.[1])
      .filter((v): v is string => !!v)
    // 设置面清单钉死（顺序无关）：多一个 = 死变量（旧 OCRC_PORT），少一个 = 断喂
    expect([...setVars].sort()).toEqual(['EXPECTED_B64', 'LOC_B64', 'OCRC_MANAGED_B64', 'OCRC_PROVIDERS', 'OCRC_RUN_MODE'])
    // 程序侧：authSyncRunProgram 全部 process.env.X 读点
    const prog = authSyncRunProgram()
    const readVars = [...new Set([...prog.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!))]
    // 缝与继承：GEN_B64/OC_PORT/OC_PW 生产不设（假引擎测试缝）；OC_DEADLINE_MS/
    // OC_REQ_TIMEOUT_MS/OC_DELAYRE_MS 是请求预算调优缝（程序里有默认值）；
    // HOME 登录 shell 继承
    const seams = new Set(['GEN_B64', 'OC_PORT', 'OC_PW', 'OC_DEADLINE_MS', 'OC_REQ_TIMEOUT_MS', 'OC_DELAYRE_MS', 'HOME'])
    for (const v of setVars) {
      expect(readVars, `脚本设置的 ${v} 程序必须读（死变量即旧 OCRC_PORT 之病）`).toContain(v)
    }
    for (const v of readVars) {
      if (!seams.has(v)) {
        expect(setVars, `程序读的 ${v} 生产脚本必须设（断喂即旧 EXPECTED_B64 错位之病）`).toContain(v)
      }
    }
  })

  it('F3 管道端到端（真实 sh 管线）：command+payload 原样执行，期望值字节级到达程序环境（无 sh 环境跳过）', { skip: !HAS_POSIX_SH }, async () => {
    const expected = { pairs: [['synth-a', 'mx']] as Array<[string, string]>, providerIds: ['synth-a', 'synth-b'] }
    const expectedB64 = Buffer.from(JSON.stringify(expected), 'utf8').toString('base64')
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-envpipe-'))
    try {
      // 假 node 桩钉在受管路径上（HOME 指向临时目录）：打印收到的 env 后排空 stdin
      const home = join(dir, 'home')
      const nodeBin = join(home, '.ocrc', 'remote', 'runtime', `node-v${NODE_RUNTIME.version}`, 'bin', 'node')
      mkdirSync(dirname(nodeBin), { recursive: true })
      writeFileSync(nodeBin, [
        '#!/bin/sh',
        'echo "EXPECTED_B64=$EXPECTED_B64"',
        'echo "OCRC_RUN_MODE=$OCRC_RUN_MODE"',
        'echo "OCRC_PROVIDERS=$OCRC_PROVIDERS"',
        'echo "MANAGED_SET=$([ -n "$OCRC_MANAGED_B64" ] && echo 1 || echo 0)"',
        'echo "LOC_SET=$([ -n "$LOC_B64" ] && echo 1 || echo 0)"',
        'cat > /dev/null',
        'echo "STUB_DONE"',
      ].join('\n'))
      chmodSync(nodeBin, 0o755)
      const t = buildAuthSyncRunScript('24.22.0', {
        mode: 'verify',
        appVersion: '2.11.0',
        instancePort: 2610,
        enginePath: ENGINE_PIN,
        providers: true,
        expected,
      })
      const out = await runSh(t.command, t.payload, { HOME: home })
      expect(out.code).toBe(0)
      // 字节级还原：opts.expected → payload → sh 管线 → 程序环境，全程无损
      expect(out.stdout).toContain(`EXPECTED_B64=${expectedB64}`)
      expect(out.stdout).toContain('OCRC_RUN_MODE=verify')
      expect(out.stdout).toContain('OCRC_PROVIDERS=1')
      expect(out.stdout).toContain('MANAGED_SET=1')
      expect(out.stdout).toContain('LOC_SET=1')
      expect(out.stdout).toContain('STUB_DONE')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('完整 shell 定位器在 POSIX 环境执行（win32 skip）：转录可解析、引擎门早退如实', { skip: process.platform === 'win32' }, async () => {
    const { execFile } = await import('node:child_process')
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-loc-'))
    const prog = join(dir, 'locator.sh')
    writeFileSync(prog, buildInstanceLocatorScript({ appVersion: '2.11.0', instancePort: 59999, enginePath: ENGINE_PIN }))
    const out = await new Promise<string>((resolve) => {
      execFile('sh', [prog], {}, (_e, stdout) => resolve(String(stdout)))
    })
    expect(out).toContain('LOCBEGIN')
    expect(out).toContain(`APPPORT 59999 ${Number(59999).toString(16).toUpperCase().padStart(4, '0')}`)
    expect(out).toContain('SELFUID')
    expect(out).toContain('LOCEND')
    // D-1..D-4 回归（POSIX CI 上的防线）：真实 /proc/net/tcp 在读的机器上，
    // SOCK 行必须合法形状（inode 多位十进制）——$10 之病发射 "SOCK 0:0 <addr>"，
    // 下面的形状断言与解析断言当场红。
    expect(out).toMatch(/^SOCK [0-9]+ [0-9A-F]+:[0-9A-F]+$/m)
    // 转录在本机（无受管实例）可解析；判定如实报 no-app-listener
    const t = parseLocatorTranscript(out)
    expect(t).toBeDefined()
    expect(judgeInstanceBinding(t as LocatorTranscript, MANAGED)).toMatchObject({ ok: false, reason: 'no-app-listener' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('D-8 全链路（R4 真机行形状）：/api/provider 行 6 键无 available → 投影 av=- → 定义面 verified', async () => {
    // R4 真机实测行形状（v2.6.6 契约）：6 键 id/integrationID/name/activation/
    // package/settings——无 available（返回列表本身即过滤后的可用列表）
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/u/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { package: '@synth/pa' } } } },
    ]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'synth-a', integrationID: 'synth-a', name: 'Synth A', activation: 'enabled', package: '@synth/pa', settings: {} },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })
    routes.set('/api/credential', { code: 200, body: JSON.stringify({ data: [] }) })
    const { stdout } = await runProgram({
      OC_PORT: String(port),
      OC_PW: 'synth-engine-pw',
      OCRC_HOME_DIR: '/home/u',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    })
    // 投影列保留（协议行格式零变化）：钉版引擎无 available → 恒 '-'（仅诊断用）
    expect(stdout).toMatch(/^PROV synth-a enabled @synth\/pa synth-a -$/m)
    const view = parseProviderProbe(stdout)
    expect(view.providers[0]?.available).toBeUndefined()
    expect(view.provBad).toBeFalsy()
    // 定义面判定（分类器消费投影，不再读 available）→ verified 全链路
    const verdict = classifyProviderVerify({
      expectation: {
        state: 'ok',
        providerKeys: ['synth-a'],
        packageById: { 'synth-a': '@synth/pa' },
        legacyNpmById: {},
        model: { raw: 'synth-a/mx', providerID: 'synth-a', modelID: 'mx' },
      },
      probe: view,
      effectiveIds: ['synth-a'],
      credentialIds: ['synth-a'],
    })
    expect(verdict.state).toBe('verified')
    expect(verdict.checks.every((c) => c.ok)).toBe(true)
    expect(JSON.stringify(verdict.checks)).toContain('在可用列表')
  })

  it('D-9 provider 预热延迟重读（镜像 model 快照缝）：首查空重查有行 → verified 恰 2 次；两次空 → partial 恰 2 次；非 200 → unknown 恰 1 次', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/u/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { package: '@synth/pa' } } } },
    ]) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/u' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })
    routes.set('/api/credential', { code: 200, body: JSON.stringify({ data: [] }) })
    const expectation = {
      state: 'ok' as const,
      providerKeys: ['synth-a'],
      packageById: { 'synth-a': '@synth/pa' },
      legacyNpmById: {},
      model: { raw: 'synth-a/mx', providerID: 'synth-a', modelID: 'mx' },
    }
    const env = {
      OC_PORT: String(port),
      OC_PW: 'synth-engine-pw',
      OCRC_HOME_DIR: '/home/u',
      OC_DELAYRE_MS: '50',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    }
    const provCount = (): number => (requestLog.get(port) ?? []).filter((l) => l === 'GET /api/provider').length
    const r4Row = JSON.stringify({ location: { directory: '/home/u' }, data: [
      { id: 'synth-a', integrationID: 'synth-a', name: 'Synth A', activation: 'enabled', package: '@synth/pa', settings: {} },
    ] })

    // ① 首查空（引擎预热未完：合法信封 + 空列表）→ 一次 ≤2s 延迟重查有行 →
    //    verified，恰 2 次请求
    providerQueue = ['{"location":{"directory":"/home/u"},"data":[]}', r4Row]
    const before1 = provCount()
    const ok = await runProgram(env)
    expect(ok.stdout).toContain('PROV_DELAYRE 1')
    expect(ok.stdout).toMatch(/^PROV synth-a enabled @synth\/pa synth-a -$/m)
    expect(provCount() - before1).toBe(2)
    const viewOk = parseProviderProbe(ok.stdout)
    expect(viewOk.provDelayedReread).toBe(true)
    expect(viewOk.providers[0]?.activation).toBe('enabled')
    const verdictOk = classifyProviderVerify({ expectation, probe: viewOk, effectiveIds: ['synth-a'], credentialIds: ['synth-a'] })
    expect(verdictOk.state).toBe('verified')

    // ② 两次都空（快照真的没起来：合法信封 + 空列表）→ partial 仍恰 2 次请求
    //    （点名 provider 语境）
    providerQueue = ['{"location":{"directory":"/home/u"},"data":[]}', '{"location":{"directory":"/home/u"},"data":[]}']
    const before2 = provCount()
    const part = await runProgram(env)
    expect(part.stdout).toContain('PROV_DELAYRE 1')
    expect(provCount() - before2).toBe(2)
    const viewPart = parseProviderProbe(part.stdout)
    expect(viewPart.providers).toHaveLength(0)
    const verdictPart = classifyProviderVerify({ expectation, probe: viewPart, effectiveIds: [], credentialIds: ['synth-a'] })
    expect(verdictPart.state).toBe('partial')
    expect(JSON.stringify(verdictPart.checks)).toContain('延迟重读后仍缺')

    // ③ 首查非 200（错误路径）→ 不重查，unknown，恰 1 次请求
    providerQueue = []
    routes.set('/api/provider', { code: 503, body: '{}' })
    const before3 = provCount()
    const unk = await runProgram(env)
    expect(unk.stdout).toContain('ENDPROBE /api/provider 503')
    expect(unk.stdout).not.toContain('PROV_DELAYRE')
    expect(provCount() - before3).toBe(1)
    const viewUnk = parseProviderProbe(unk.stdout)
    const verdictUnk = classifyProviderVerify({ expectation, probe: viewUnk, effectiveIds: [], credentialIds: ['synth-a'] })
    expect(verdictUnk.state).toBe('unknown')
  })

  it('发射器片段：零秘密词、零 curl/ps 首进程回退', () => {
    const body = locatorScriptBody({ appVersion: '2.11.0', instancePort: 2610, enginePath: ENGINE_PIN })
    expect(body).not.toMatch(/OPENCODE_SERVER_PASSWORD/)
    expect(body).not.toMatch(/\bps -eo\b/)
    expect(body).not.toMatch(/curl/)
    expect(body).toContain('socket:')
  })
})
