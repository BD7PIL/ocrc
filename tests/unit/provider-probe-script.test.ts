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
 * Provider probe **leak-proof whitelist** and **protocol robustness**, plus
 * the target binding judge.
 *
 * Layout:
 *   - providerProbeProgram is really executed against a **local fake engine**
 *     (all platforms, runs on win32);
 *   - judgeInstanceBinding is tested cross-platform on a **synthetic /proc
 *     transcript**;
 *   - authSyncRunProgram (binding + credential readback + push stage) runs
 *     for real against process-level fake engines on all platforms
 *     (GEN_B64/OC_PORT/OC_PW are pure test seams; LOC_B64/EXPECTED_B64 are
 *     also set by the production script and paired with the program by name,
 *     pinned by the env pairing audit);
 *   - the full shell locator is executed only on POSIX environments
 *     (skipped on win32);
 *   - env pipeline regression: a real sh pipe runs command+payload end to
 *     end and the expected values arrive byte-identical.
 */

const SECRET_KEY = 'demo-secret-a'
const SECRET_HEADER = 'Basic ZXhhbXBsZS1hdXRoLWhlYWRlcg=='
const SECRET_BODY = 'demo-secret-b'
const SECRET_INFO = 'demo-secret-c'
const SECRET_OLDROW = 'demo-secret-d'

let server: Server
let port = 0
let secondServer: Server | null = null
const routes = new Map<string, { code: number; body: string; delayMs?: number }>()
/** Per-fake-engine request log (endpoint level; asserts that only the target port receives requests). */
const requestLog = new Map<number, string[]>()
/** Model responses popped in order (model snapshot race seam: first read empty, re-read has rows). */
let modelQueue: string[] = []
/** Provider responses popped in order (provider warm-up seam: first read empty, delayed re-read has rows). */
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

/** Asynchronous spawn (**never spawnSync**): the child must reach the fake
 *  engine HTTP server living inside this test process; a synchronous wait
 *  would block the event loop and hang every child request until timeout. */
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

/** POSIX sh probe (one-shot `sh -c true`, never touches the fake engine —
 *  spawnSync here cannot block the event loop). The real-pipeline regression
 *  cases need a sh; win32 usually has none on PATH, so candidates are tried
 *  in order (including the sh bundled with Git for Windows) and the affected
 *  cases skip only when none exists — launcher length/shape assertions do
 *  not depend on sh and run on all platforms. OCRC_TEST_SH names one
 *  explicitly. */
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
    } catch { /* try the next candidate */ }
  }
  return null
})()
const HAS_POSIX_SH = POSIX_SH !== null

/** Real sh pipeline: the command is handed to `sh -c` as a **single argv
 *  element** (isomorphic to spawn('ssh', args) passing the remote command as
 *  one element), payload via stdin — a local equivalent replay of the
 *  transport contract. */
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
    child.stdin.on('error', () => { /* early exit = EPIPE; the exit code is the truth */ })
    child.stdin.end(payload)
  })
}

describe('provider probe program (really executed against a local fake engine)', () => {
  it('whitelist: settings/headers/secret info fields/non-200 response bodies never appear in output; CFGDOC classification TARGET_SYNC; envelope directory lexically normalized', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/demo/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { npm: '@synth/pa' } }, apiKey: SECRET_INFO } },
      { type: 'document', path: '/home/demo/.config/openchamber/opencode.managed.json', info: {} },
      { type: 'document', path: '/home/demo/elsewhere/other.json', info: {} },
      { type: 'directory', path: '/home/demo/.config/opencode' },
    ]) })
    // location envelope: the directory carries lexical noise (/x/../); after normalization it must equal the expected home
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo/./noise/../' }, data: [
      { id: 'synth-a', activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a', available: true, settings: { apiKey: SECRET_KEY }, headers: { Authorization: SECRET_HEADER }, body: { z: SECRET_KEY } },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
      { id: 'm2', providerID: 'other', modelID: 'secret-model', name: 'X', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port),
      OC_PW: 'synth-engine-pw',
      OCRC_HOME_DIR: '/home/demo',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    })
    // whitelist rows all present, classification correct
    expect(stdout).toMatch(/^CFGDOC 1 TARGET_SYNC [0-9a-f]{8} 1 synth-a\/mx - synth-a$/m)
    expect(stdout).toMatch(/^CFGDOC 2 MANAGED_LAYER /m)
    expect(stdout).toMatch(/^CFGDOC 3 OTHER_LOADED /m)
    expect(stdout).toMatch(/^CFGDOC 4 DIR /m)
    expect(stdout).toContain('CFGDOC_DONE 3')
    expect(stdout).toMatch(/^PROV synth-a enabled @synth\/pa synth-a 1$/m)
    expect(stdout).toMatch(/^MODEL synth-a mx 1 ready$/m)
    expect(stdout).toMatch(/^DEF synth-a mx$/m)
    // no secret substring may appear anywhere (including non-200 response bodies — all routes return 200 here)
    expect(stdout).not.toContain(SECRET_KEY)
    expect(stdout).not.toContain(SECRET_HEADER)
    expect(stdout).not.toContain(SECRET_INFO)
    expect(stdout).not.toContain('secret-model')
    // MODEL reports only expected pairs: the other/secret-model row is not reported
    expect(stdout).not.toContain('other')
    expect(stdout).toContain('RUN_DONE')
  })

  it('missing or mismatched location envelope → ENVFAIL lines; parser-side envFail is non-empty', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ data: [] }) }) // no location envelope
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/elsewhere' }, data: null }) })
    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/demo',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: [] }), 'utf8').toString('base64'),
    })
    expect(stdout).toMatch(/^ENVFAIL \/api\/provider no-envelope$/m)
    expect(stdout).toMatch(/^ENVFAIL \/api\/model\/default env-mismatch$/m)
    const view = parseProviderProbe(stdout)
    expect(view.envFail).toContain('/api/provider:no-envelope')
    expect(view.envFail).toContain('/api/model/default:env-mismatch')
  })

  it('non-200 endpoints: ENDPROBE carries only the endpoint and status code; the response body (holding a secret) is never echoed back', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }) })
    routes.set('/api/model/default', { code: 503, body: JSON.stringify({ error: SECRET_BODY }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/demo',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: [] }), 'utf8').toString('base64'),
    })
    expect(stdout).toContain('ENDPROBE /api/model/default 503')
    expect(stdout).not.toContain(SECRET_BODY)
    expect(stdout).not.toContain('DEF ')
  })

  it('protocol robustness: modelID containing / stays one parseable column; whitespace-bearing fields project to ?; missing integrationID projects to -; activation values pass through verbatim', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'synth-a', activation: 'enabled', package: '@synth/pa', available: true }, // integrationID missing
      { id: 'synth-b', activation: 'in flight', package: 'p k', integrationID: 'synth-b', available: false }, // fields containing whitespace
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true }, // modelID contains /; status missing
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: { providerID: 'synth-a', modelID: 'org/deep/mx' } }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/demo',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'org/deep/mx']], providerIds: ['synth-a', 'synth-b'] }), 'utf8').toString('base64'),
    })
    // modelID containing /: single column, verbatim
    expect(stdout).toMatch(/^MODEL synth-a org\/deep\/mx 1 \?$/m)
    // whitespace-bearing fields project to ? (activation and package independently); available=false → 0
    expect(stdout).toMatch(/^PROV synth-b \? \? synth-b 0$/m)
    expect(stdout).toMatch(/^PROV synth-a enabled @synth\/pa - 1$/m)
    // parser side: missing integrationID → undefined (the hook fallback to entry.id is covered by the classifier tests)
    const view = parseProviderProbe(stdout)
    expect(view.providers.find((p) => p.id === 'synth-a')?.integrationID).toBeUndefined()
    expect(view.providers.find((p) => p.id === 'synth-b')?.integrationID).toBe('synth-b')
    expect(view.models[0]).toMatchObject({ providerID: 'synth-a', modelID: 'org/deep/mx', enabled: true, status: undefined })
  })

  it('truncation and empty-key lists: more than 16 documents → CFGDOC_TRUNC n; an empty providers list projects to -; DEF - is a legal missing default', async () => {
    const docs = Array.from({ length: 20 }, (_, i) => (
      { type: 'document', path: `/doc/${i}.json`, info: { providers: {} } }
    ))
    routes.set('/api/config', { code: 200, body: JSON.stringify(docs) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: null }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/demo',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    })
    expect(stdout).toContain('CFGDOC_TRUNC 20')
    expect(stdout).toContain('CFGDOC_DONE 20')
    const view = parseProviderProbe(stdout)
    expect(view.truncated).toBe(20)
    expect(view.docs.filter((d) => d.cls !== 'DIR')).toHaveLength(16)
    // empty key lists project to '-' (the mv/var/pk columns are all '-')
    expect(stdout).toMatch(/^CFGDOC \d+ OTHER_LOADED [0-9a-f]{8} 0 - - -$/m)
    // DEF -: data null is a legal missing default
    expect(view.def).toEqual({ missing: true })
  })

  it('model snapshot race seam: first read empty, delayed re-read has rows → DELAYRE 1 and exactly 2 /api/model requests', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }) })
    let modelHits = 0
    // responses arrive in order: first read empty, re-read has rows (modelQueue is popped by the main handler)
    modelQueue = [
      JSON.stringify({ location: { directory: '/home/demo' }, data: [] }),
      JSON.stringify({ location: { directory: '/home/demo' }, data: [{ providerID: 'synth-a', modelID: 'mx', enabled: true }] }),
    ]
    const countSrv = requestLog.get(port)!
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })

    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/demo', OC_DELAYRE_MS: '50',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: [] }), 'utf8').toString('base64'),
    })
    modelHits = countSrv.filter((l) => l === 'GET /api/model').length
    expect(stdout).toContain('DELAYRE 1')
    expect(stdout).toMatch(/^MODEL synth-a mx 1 \?$/m)
    expect(modelHits).toBe(2)
    const view = parseProviderProbe(stdout)
    expect(view.delayedReread).toBe(true)
  })

  it('budget: per-request timeout and overall deadline — later requests are cut off on expiry and the run is marked incomplete', async () => {
    routes.set('/api/config', { code: 200, body: '[]' })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [] }), delayMs: 400 })
    const { stdout } = await runProgram({
      OC_PORT: String(port), OC_PW: 'pw', OCRC_HOME_DIR: '/home/demo',
      OC_DEADLINE_MS: '700', OC_REQ_TIMEOUT_MS: '250', OC_DELAYRE_MS: '0',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [], providerIds: [] }), 'utf8').toString('base64'),
    })
    // per-request 250ms timeout (code 0) → ENDPROBE /api/provider 0; the 700ms overall budget sends nothing further
    expect(stdout).toMatch(/^ENDPROBE \/api\/provider 0$/m)
    expect(stdout).not.toContain('MODEL ')
    expect(stdout).toContain('RUN_DONE')
  })
})

// ── target binding judge (synthetic /proc transcript; runs on win32) ──────────────────────

const HOME = '/home/demo'
const ENGINE_PIN = `${HOME}/.ocrc/remote/engine/opencode`
const MANAGED = resolveManagedPaths({ appVersion: '2.11.0', home: HOME, enginePath: ENGINE_PIN })!

/** Synthetic transcript builder (same protocol lines as the emitter; paths
 *  use the real managed shapes — cmdline inside /proc is a real absolute
 *  path by nature). */
function makeTranscript(o: {
  app?: { pid?: number; start?: number; uid?: number; ppid?: number; args?: string[]; exe?: string | null; bin?: string | null; listen?: string[] } | null
  serve?: { pid?: number; start?: number; uid?: number; args?: string[]; bin?: string | null; omit?: boolean } | null
  /** Second serve candidate (multi-candidate negative case). */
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
  // port hex follows the real emitter's rule: zero-padded to 4 digits (the /proc/net/tcp address column is always %04X).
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

describe('judgeInstanceBinding (synthetic /proc transcript)', () => {
  it('unique managed chain selected: a unique serve row + OPENCODE_BINARY match + engine is an app descendant holding a loopback listener → ok', () => {
    const v = judge(makeTranscript({ socks: GOOD_SOCKS }))
    expect(v).toMatchObject({ ok: true, app: { pid: 2000, start: 1000 }, serve: { pid: 1500, start: 900 }, engine: { pid: 3000, start: 1100, port: 40960 }, uid: 1000 })
  })

  it('app candidate whose exe is not a managed path → unknown, no fallback', () => {
    const v = judge(makeTranscript({ socks: GOOD_SOCKS, app: { exe: '/usr/bin/node' } }))
    expect(v).toMatchObject({ ok: false, reason: 'app-not-managed' })
  })

  it('multiple app-port candidates → multi-app-listener; zero candidates → no-app-listener; uid mismatch → uid-mismatch', () => {
    // serve row absent (nohup wrapper exited): the app process carries the correct bin and the chain is provable → app-descendant evidence; with no engine here either → no-engine
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, engines: [], app: { args: [MANAGED.runtimeNode, `${MANAGED.appPrefix}/server/index.js`, '--port', '2610', '-'], listen: ['900001'] }, chains: [{ of: 2000, rows: [[2000, 1500, 1000], [1500, 1400, 900], [1400, 1, 5]] }] }))).toMatchObject({ ok: false, reason: 'no-engine' })
    const multi = judge(makeTranscript({ socks: [...GOOD_SOCKS, { inode: '900003', port: 2610 }], app: { listen: ['900001'] }, engines: [{ pid: 3001, listen: ['900003'], args: ['/other/engine', 'serve'] }] }))
    expect(multi).toMatchObject({ ok: false, reason: 'multi-app-listener' })
    expect(judge(makeTranscript({ socks: [] }))).toMatchObject({ ok: false, reason: 'no-app-listener' })
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, selfUid: 1001 }))).toMatchObject({ ok: false, reason: 'uid-mismatch' })
  })

  it('OPENCODE_BINARY differing from the pin → bin-mismatch; no serve row but the app process carries the correct bin with a provable chain → allowed', () => {
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, serve: { bin: '/other/engine' } }))).toMatchObject({ ok: false, reason: 'bin-mismatch' })
    const noServe = judge(makeTranscript({ socks: GOOD_SOCKS, serve: { omit: true }, app: { bin: ENGINE_PIN } }))
    expect(noServe).toMatchObject({ ok: true, serve: { pid: 2000 } })
    const noServeNoBin = judge(makeTranscript({ socks: GOOD_SOCKS, serve: { omit: true }, app: { bin: null } }))
    expect(noServeNoBin).toMatchObject({ ok: false, reason: 'no-opencode-binary' })
  })

  it('legacy row-format compatibility: trailing-newline artifacts in base64 exe/bin fields (b64 carrying \\n) are stripped at the decode side; the whole binding verdict stays ok', () => {
    const text = makeTranscript({
      socks: GOOD_SOCKS,
      app: { pid: 2000, start: 987654321, listen: ['900001'] },
      serve: { start: 12345678 },
      engines: [{ pid: 3000, start: 9876543210, listen: ['900002'] }],
    })
    // Legacy row-format emission: the trailing \n of readlink/sed output gets
    // base64'd into the payload — swap the exe/bin field projections
    // wholesale to the trailing-newline artifact form (anchored on the
    // exe=/bin= field prefixes: a bare b64 replaceAll would hit 3-byte
    // aligned prefixes inside the args payload and shred it)
    const artifact = (v: string): string => Buffer.from(v + '\n', 'utf8').toString('base64')
    const clean = (v: string): string => Buffer.from(v, 'utf8').toString('base64')
    const withArtifact = text
      .replaceAll('exe=' + clean(MANAGED.runtimeNode), 'exe=' + artifact(MANAGED.runtimeNode))
      .replaceAll('bin=' + clean(ENGINE_PIN), 'bin=' + artifact(ENGINE_PIN))
    expect(withArtifact).not.toBe(text) // the artifact really landed (guards a no-op replace)
    expect(withArtifact).toContain(artifact(MANAGED.runtimeNode))
    // the decode side strips one trailing \n (legacy row-format compatibility): exe/bin equal the managed paths verbatim
    const t = parseLocatorTranscript(withArtifact)
    expect(t).toBeDefined()
    expect(t!.candidates.find((c) => c.kind === 'app')!.exe).toBe(MANAGED.runtimeNode)
    expect(t!.candidates.find((c) => c.kind === 'serve')!.bin).toBe(ENGINE_PIN)
    // the judge's whole chain (exeOk/appPathOk/serve binOk/chain) is green after artifact stripping
    expect(judgeInstanceBinding(t!, MANAGED)).toMatchObject({ ok: true })
  })

  it('multiple serve candidates → multi-serve; multiple engine candidates → multi-engine (no first-process fallback); no engine → no-engine', () => {
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, serve2: { pid: 1501 } }))).toMatchObject({ ok: false, reason: 'multi-serve' })
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, engines: [{ pid: 3000 }, { pid: 3001, start: 1101 }] }))).toMatchObject({ ok: false, reason: 'multi-engine' })
    expect(judge(makeTranscript({ socks: GOOD_SOCKS, engines: [] }))).toMatchObject({ ok: false, reason: 'no-engine' })
  })

  it('engine without a loopback listener → engine-no-listen; listener on a non-loopback address → engine-no-listen; port cannot be located → engine-port-unknown', () => {
    expect(judge(makeTranscript({ socks: [{ inode: '900001', port: 2610 }], engines: [{ listen: [] }] }))).toMatchObject({ ok: false, reason: 'engine-no-listen' })
    expect(judge(makeTranscript({ socks: [{ inode: '900001', port: 2610 }, { inode: '900002', addr: 'AABBCCDD', port: 40960 }] }))).toMatchObject({ ok: false, reason: 'engine-no-listen' })
    expect(judge(makeTranscript({ socks: [...GOOD_SOCKS, { inode: '900004', port: 3000 }], engines: [{ listen: ['900002', '900004'], args: [ENGINE_PIN, 'serve'] }] }))).toMatchObject({ ok: false, reason: 'engine-port-unknown' })
  })

  it('broken ancestor chain (missing/discontinuous rows) → chain-broken; malformed transcript → parseLocatorTranscript undefined', () => {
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

// ── binding run program (authSyncRunProgram): runs for real against fake engines on all platforms (win32 included) ────────

/** Two-fake-engine layout: the target (where the transcript points) plus a
 *  second engine (another port on the same host). Every case asserts that
 *  only the target port receives requests — the second engine's request and
 *  write logs stay empty. */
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

describe('authSyncRunProgram (end-to-end against two fake engines)', () => {
  it('valid binding within the same generation → POST submission; the second engine receives zero requests and zero writes', async () => {
    const target = await fakeEngine({ creds: [{ id: 'synth-a', active: false, integrationID: 'synth-a', value: { type: 'key', key: SECRET_OLDROW } }] })
    const other = await fakeEngine({})
    secondServer = other.srv
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1, 1, 1],
      targetPort: target.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'example-new-key-0001' }] }),
    })
    expect(stdout).toMatch(/^BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960$/m)
    expect(stdout).toMatch(/^GEN phase=bind ok=1$/m)
    expect(stdout).toMatch(/^GEN phase=pre ok=1$/m)
    expect(stdout).toMatch(/^REPLY ok synth-a$/m)
    expect(stdout).toMatch(/^CREDS phase=post$/m)
    expect(stdout).toContain('RUN_DONE')
    // only the target port receives requests; exactly one POST is submitted; the payload carries the new key plus activate
    expect(target.log).toContain('POST /api/credential')
    expect(target.posts).toHaveLength(1)
    expect(JSON.stringify(target.posts[0])).toContain('example-new-key-0001')
    expect(JSON.stringify(target.posts[0])).toContain('"activate":true')
    // second engine: zero requests, zero writes
    expect(other.log).toEqual([])
    expect(other.posts).toEqual([])
    // the plaintext key appears in no output
    expect(stdout).not.toContain('example-new-key-0001')
    await new Promise<void>((r) => target.srv.close(() => r()))
  })

  it('binding fails (transcript has no listener) → BIND=unknown + ENGINE=not-running, zero engine requests', async () => {
    const target = await fakeEngine({})
    const other = await fakeEngine({})
    secondServer = other.srv
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: [] }),
      targetPort: target.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'example-new-key-0001' }] }),
    })
    expect(stdout).toMatch(/^BIND=unknown reason=no-app-listener$/m)
    expect(stdout).toMatch(/^ENGINE=not-running$/m)
    expect(stdout).not.toContain('REPLY')
    expect(target.log).toEqual([])
    expect(other.log).toEqual([])
    await new Promise<void>((r) => target.srv.close(() => r()))
  })

  it('generation re-check failure (pre=0) → zero POSTs; GEN post=0 → REPLY already emitted but reports GEN phase=post ok=0', async () => {
    const target = await fakeEngine({})
    const { stdout } = await runSyncProgram({
      transcript: makeTranscript({ socks: GOOD_SOCKS }),
      gen: [1, 0, 0],
      targetPort: target.port,
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'example-new-key-0001' }] }),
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
      payload: JSON.stringify({ providers: [{ id: 'synth-a', key: 'example-new-key-0001' }] }),
    })
    // the submission did happen (the engine log holds the POST) but the post-submission generation check failed → ok=0 (the control side maps this to cannot-confirm)
    expect(out2).toMatch(/^GEN phase=post ok=0$/m)
    expect(out2).toMatch(/^REPLY ok synth-a$/m)
    expect(target2.posts).toHaveLength(1)
    await new Promise<void>((r) => target2.srv.close(() => r()))
  })

  it('credential readback: CRED rows carry the active bit; a genuinely missing integrationID falls back to the row id; unusable projects to ?', async () => {
    const target = await fakeEngine({ creds: [
      { id: 'row1', active: true, integrationID: 'synth-a', value: { type: 'key', key: SECRET_KEY } },
      { id: 'row2', active: false, integrationID: 'synth-b', value: { type: 'key', key: SECRET_OLDROW } },
      { id: 'row3', active: true, value: { type: 'key', key: SECRET_INFO } }, // integrationID genuinely missing → falls back to row3
      { id: 'row4', active: true, integrationID: '', value: { type: 'key', key: 'x' } }, // unusable → ?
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

  it('the remote-embedded judge matches the control-side TS judge (same transcript in, same verdict out)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-judge-'))
    const prog = join(dir, 'judge.cjs')
    // appended exports: reach the embedded judge and the transcript parser in one process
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

  it('expected-pairs pipeline regression: EXPECTED_B64 extracted from the real builder payload reaches the program so the expected MODEL rows appear (regression guard: with the feed misnamed the expected set stayed empty and MODEL rows never appeared)', async () => {
    // local fake engine with four endpoints (module-level routes server; beforeEach clears it per case)
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/demo/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { npm: '@synth/pa' } } } },
    ]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'synth-a', activation: 'enabled', package: '@synth/pa', integrationID: 'synth-a', available: true },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })
    routes.set('/api/credential', { code: 200, body: JSON.stringify({ data: [] }) })

    const expected = { pairs: [['synth-a', 'mx']] as Array<[string, string]>, providerIds: ['synth-a'] }
    // The expected pairs must be extracted from the **real
    // buildAuthSyncRunScript payload** (feeding the env directly would
    // re-walk the very defect guarded here: a builder↔program name mismatch
    // that direct env feeding bypasses)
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
    expect(m, 'the production script must set EXPECTED_B64 under the name the program reads (the retired OCRC_EXPECTED_B64 name must not come back)').toBeTruthy()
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
    // regression guard: with the expected set permanently empty there was no pair to match against /api/model → no MODEL rows ever, DEF missing
    expect(stdout).toMatch(/^MODEL synth-a mx 1 ready$/m)
    expect(stdout).toMatch(/^DEF synth-a mx$/m)
    expect(stdout).toMatch(/^GEN phase=post ok=1$/m)
    expect(stdout).toContain('RUN_DONE')
  })
})

// ── script shape and the full shell locator (executed on POSIX environments) ──────────────────────

describe('script shape', () => {
  it('run script: the emitter sits before the node gate; mode/providers reach the environment; a missing pin is refused at script level with zero requests', () => {
    const run = buildAuthSyncRunScript('24.22.0', { mode: 'sync', appVersion: '2.11.0', instancePort: 2610, enginePath: ENGINE_PIN, providers: true })
    expect(run.command).toContain('OCRC-AUTHSYNC-RUN mode=sync')
    const script = Buffer.from(run.payload, 'base64').toString('utf8')
    const gateIdx = script.indexOf('ENGINE=runtime-missing')
    const callIdx = script.indexOf('"$N" "$PROG"')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(callIdx).toBeGreaterThan(gateIdx)
    expect(script).toContain("OCRC_PROVIDERS='1'")
    // the locator writes the transcript first; node consumes it afterwards
    expect(script.indexOf('APPPORT')).toBeGreaterThan(-1)
    // no pin: the script itself resolves to BIND=unknown with zero node invocations and zero stdin payloads
    const noPin = buildAuthSyncRunScript('24.22.0', { mode: 'sync', appVersion: '2.11.0', instancePort: 2610, enginePath: undefined, providers: true })
    expect(noPin.command).toContain('reason=no-managed-paths')
    expect(noPin.command).not.toContain('base64 -d')
    expect(noPin.payload).toBe('')
  })

  it('transport lock across all three modes: launcher under 2KB with zero program body; program body and options travel only via stdin; the sync payload is embedded in the stdin payload (credential plaintext never enters argv or the payload in plaintext)', () => {
    const providersJson = JSON.stringify({ providers: [{ id: 'synth-a', key: 'example-f1probe-0001' }] })
    for (const mode of ['verify', 'sync', 'creds'] as const) {
      const run = buildAuthSyncRunScript('24.22.0', {
        mode,
        appVersion: '2.11.0',
        instancePort: 2610,
        enginePath: ENGINE_PIN,
        providers: mode === 'verify',
        providersJson: mode === 'sync' ? providersJson : undefined,
      })
      // (1) The launcher (a single ssh argv element) is hard-capped at 2KB —
      //     structural insurance under win32's 32,767-char CreateProcess
      //     single-argv limit; the retired ~42KB form hit ENAMETOOLONG.
      expect(run.command.length).toBeLessThan(2048)
      // (2) The launcher contains only decode + execute: no program body, no locator, no options, no credentials.
      expect(run.command).toContain('base64 -d > "$T"')
      expect(run.command).toContain('sh "$T"')
      expect(run.command).not.toContain('APPPORT')
      expect(run.command).not.toContain('OCRC_PROVIDERS')
      expect(run.command).not.toContain('-e "$(echo')
      expect(run.command).not.toContain('example-')
      // (3) The program body (embedded base64) and all options live only in the stdin payload.
      const script = Buffer.from(run.payload, 'base64').toString('utf8')
      expect(script).toContain(`printf %s '${Buffer.from(authSyncRunProgram(), 'utf8').toString('base64')}'`)
      expect(script).toContain("OCRC_RUN_MODE='" + mode + "'")
      expect(script).toContain("OCRC_MANAGED_B64='")
      // Pinned regression guard: expected pairs go into the EXPECTED_B64 the
      // program actually reads (the retired OCRC_EXPECTED_B64 name was never
      // read by the program — the definition-face expectation stayed empty);
      // the dead name must not come back.
      expect(script).toContain("EXPECTED_B64='")
      expect(script).not.toContain('OCRC_EXPECTED_B64')
      // instancePort goes only into the locator (APPPORT), not the node env (the program never reads OCRC_PORT)
      expect(script).not.toContain('OCRC_PORT=')
      expect(script).toContain('"$N" "$PROG"')
      // node executes the program body from a file: argv holds only the temp file path, never the body (the peer's ps sees zero program text).
      expect(script).not.toContain('-e "$(echo')
      if (mode === 'sync') {
        // (4) The sync submission payload is embedded in the same stdin payload: after the remote decode it pipes straight into node stdin.
        const provB64 = Buffer.from(providersJson, 'utf8').toString('base64')
        expect(script).toContain(`printf %s '${provB64}' | base64 -d |`)
        // credential plaintext enters neither argv nor the payload script in plaintext (base64 only).
        expect(run.command).not.toContain('example-f1probe')
        expect(script).not.toContain('example-f1probe')
      } else {
        expect(script).not.toContain('| base64 -d |')
      }
    }
  })

  it('parse-level lock: multi-digit inode/starttime values pass through parser and judge verbatim ($10/$20 positional-parameter semantics)', () => {
    // the synthetic transcript uses multi-digit values directly (measured real-host shapes: 9-digit inodes, 9-10-digit starttimes)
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
    // CHAIN start values are the multi-digit originals from the CAND/ancestor
    // stat rows; the fixture's start time for init(1) may legitimately be a
    // small value (the last row [1400,1,5] is the fixture's own hard-coding)
    // — pin the two synthetic managed-chain rows plus that fixture tail row
    const appChain = t!.chains.find((r) => r.of === 2000)
    expect(appChain).toBeDefined()
    expect(t!.chains.filter((r) => r.of === 2000).map((r) => r.start)).toEqual([987654321, 12345678, 5])
    // on multi-digit start values the judge likewise returns a fully green managed-chain verdict
    expect(judgeInstanceBinding(t!, MANAGED)).toMatchObject({ ok: true })
  })

  it('real-execution regression (real sh runs the emitter): a simulated /proc with >=10-char inodes and >=20-field stat rows → SOCK/APPINODES/CAND start all emit genuine multi-digit values; the default port 2610 zero-pads to 0A32 for the port gate; skipped when no sh is available', { skip: !HAS_POSIX_SH }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-locator-exec-'))
    try {
      const home = join(dir, 'home')
      const procRoot = join(dir, 'proc')
      // /proc/net/tcp simulation. Fields: sl local rem st tx:rx tr:tm
      // retrnsmt uid timeout inode …
      // Row 1: default port 2610 (the address column always zero-pads to 4
      // hex digits → 0A32, never A32 — the padding defect guarded here),
      // LISTEN with a 9-digit inode; row 2: >=4096 port 26100 (65F4) LISTEN;
      // row 3: another port LISTEN; row 4: non-listening (st=01) — must not
      // be emitted.
      mkdirSync(join(procRoot, 'net'), { recursive: true })
      writeFileSync(join(procRoot, 'net', 'tcp'), [
        '  0: 0100007F:0A32 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123456789 1 0000000000000000',
        '  1: 0100007F:65F4 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 234567890 1 0000000000000000',
        '  2: 0100007F:A000 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 424242 1 0000000000000000',
        '  3: 0100007F:0A32 0100007F:BEEF 01 00000000:00000000 00:00000000 00000000 1000 0 555555 1 0000000000000000',
        '',
      ].join('\n'))
      writeFileSync(join(procRoot, 'net', 'tcp6'), '')
      // Fake process tree: app pid=2000 (its fds hold each app port's socket
      // inode; stat field 20 starttime=987654321 is multi-digit) plus the
      // ancestor chain 1500→1400→1 so CHAIN can walk
      const procStat = (pid: number, ppid: number, start: number): string =>
        `${pid} (proc) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 10 5 0 0 20 0 1 0 0 ${start} 12345678 18446744073709551615 1 0\n`
      for (const [pid, ppid, start] of [[2000, 1500, 987654321], [1500, 1400, 111111111], [1400, 1, 222222222], [1, 0, 333333333]] as const) {
        mkdirSync(join(procRoot, String(pid), 'fd'), { recursive: true })
        writeFileSync(join(procRoot, String(pid), 'stat'), procStat(pid, ppid, start))
      }
      writeFileSync(join(procRoot, '2000', 'cmdline'), 'node\0/app/lib/cli.js\0')
      writeFileSync(join(procRoot, '2000', 'environ'), 'OPENCODE_BINARY=/engine/bin\0HOME=/home/demo\0')
      writeFileSync(join(procRoot, '2000', 'fd', '3'), '')
      // The real emitter runs unmodified: only the /proc root is re-pointed
      // at the simulated tree (every other byte untouched — the defects live
      // in $10/$20 and port zero-padding, not in what is fed). Note: the fd
      // socket:[…] entries must be created via sh redirection — on Windows,
      // writeFileSync cannot write a filename containing colons (it degrades
      // into an NTFS ADS and ls only shows `socket`).
      const fdDir = join(procRoot, '2000', 'fd').replaceAll('\\', '/')
      // Each run mounts only the fd entry for the inode this port selects
      // (clearing the previous one first): the listen field therefore holds
      // exactly "the inode chosen by this port gate" — a wrong gate choice
      // is visible immediately.
      const execLocator = async (instancePort: number, inode: string): Promise<{ stdout: string; stderr: string; code: number | null }> => {
        const body = locatorScriptBody({ appVersion: '2.11.0', instancePort, enginePath: ENGINE_PIN })
        const prog = join(dir, `locator-exec-${instancePort}.sh`)
        writeFileSync(prog, body.replaceAll('/proc/', '"$PROCROOT"/'))
        // Linux execute bit: the sh -c below execs this script by path;
        // without +x it exits 126 (a Linux CI failure mode; Windows/Git Bash
        // has no execute-bit concept, which is why local runs stayed green).
        chmodSync(prog, 0o755)
        const fdSetup = `rm -f '${fdDir}'/socket:\\[*; : > '${fdDir}/socket:[${inode}]';`
        return runSh(`${fdSetup} '${prog.replaceAll('\\', '/')}'`, '', {
          PROCROOT: procRoot.replaceAll('\\', '/'),
          HOME: home.replaceAll('\\', '/'),
        })
      }

      // ── scenario 1: default port 2610 (address column 0A32) — the main
      // assertion for the zero-padding fix ────────────────────────────────
      // With unpadded PHEX='A32' the comparison against '0A32' never matched
      // → empty APPINODES → the CAND row never appeared.
      const a = await execLocator(2610, '123456789')
      expect(a.code).toBe(0)
      // APPPORT hex is zero-padded to the /proc format (not A32)
      expect(a.stdout).toContain('APPPORT 2610 0A32')
      expect(a.stdout).not.toContain('APPPORT 2610 A32')
      // SOCK row field 10 (the inode) keeps its multi-digit original — the $10 defect would emit "SOCK 0:0 <addr>"
      expect(a.stdout).toMatch(/^SOCK 123456789 0100007F:0A32$/m)
      expect(a.stdout).toMatch(/^SOCK 234567890 0100007F:65F4$/m)
      // listeners on other ports are emitted too (full whitelist output), but non-listening rows (st≠0A) are never emitted
      expect(a.stdout).toMatch(/^SOCK 424242 0100007F:A000$/m)
      expect(a.stdout).not.toContain('SOCK 555555')
      // The app-port gate selects exactly the inode behind 0A32; CAND start
      // is the stat field-20 original (the $20 defect concatenated ppid with
      // 0, e.g. 15000)
      expect(a.stdout).toMatch(/^CAND app pid=2000 start=987654321 uid=\d+ ppid=1500 listen=123456789 args=[A-Za-z0-9+/=]+ exe=- bin=[A-Za-z0-9+/=]+$/m)
      expect(a.stdout).not.toContain('listen=234567890')
      expect(a.stdout).toContain('CHAIN of=2000 pid=2000 ppid=1500 start=987654321')
      // the pipe ends at the parser: emit → parse works end to end (under the $10 defect this value is undefined)
      const ta = parseLocatorTranscript(a.stdout)
      expect(ta).toBeDefined()
      expect(ta!.socks.map((s) => s.inode)).toContain('123456789')
      expect(ta!.candidates.find((c) => c.kind === 'app')?.start).toBe(987654321)

      // ── scenario 2: >=4096 port 26100 (65F4, already 4 digits) — stays green ────────────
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

  it('real-execution regression of full launcher orchestration: the transcript lands whole in $LOC (zero transcript lines on stdout) and reaches the program byte-identical via LOC_B64 (skipped when no sh is available)', { skip: !HAS_POSIX_SH }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-redirect-'))
    try {
      const home = join(dir, 'home')
      const procRoot = join(dir, 'proc')
      // simulated /proc (same fixture family as the parse-level cases; default port 2610=0A32 — the real-host sandbox deployment shape)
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
      // Probe the real $HOME shape (Git sh translates a HOME under TEMP into
      // /tmp/…; the emitter's NODE_BIN/CLI_JS use that translated form) — the
      // fixture cmdline/environ match it and the judge's MANAGED paths are
      // built from it too: all three sources agree.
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
      // Fake node stub pinned on the managed path: decodes LOC_B64 into
      // LOC_DUMP (byte-level forensics) and prints only STUB_DONE on stdout —
      // any transcript leaking to stdout shows up right here
      const nodeBin = join(home, '.ocrc', 'remote', 'runtime', `node-v${NODE_RUNTIME.version}`, 'bin', 'node')
      mkdirSync(dirname(nodeBin), { recursive: true })
      writeFileSync(nodeBin, [
        '#!/bin/sh',
        'printf %s "$LOC_B64" | base64 -d > "$LOC_DUMP"',
        'echo "STUB_DONE"',
        'cat > /dev/null',
      ].join('\n'))
      chmodSync(nodeBin, 0o755)
      // rm stub: .ocrc-loc.* files are archived (copied to RM_DUMP) instead of deleted — $LOC survives for the assertions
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
      // Full launcher orchestration: the command (launcher) as a single argv
      // element + payload via stdin (isomorphic to spawn('ssh', args)); the
      // rm stub directory is prepended to PATH
      const stubDir = stubBin.replaceAll('\\', '/')
      const fdDir = join(procRoot, '2000', 'fd').replaceAll('\\', '/')
      // PATH entries must be MSYS-shaped (/c/…) — Windows-shaped entries (C:/…) do not participate in command lookup there
      const msys = (p: string): string => p.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
      // The fd socket:[…] entries are created via sh redirection (Windows
      // writeFileSync cannot write colon-bearing filenames — the same NTFS
      // ADS pitfall as above); then the launcher orchestrates the whole
      // chain: the launcher text is itself shell code (it must not be quoted
      // as a path), payload travels via stdin (isomorphic to
      // spawn('ssh', args)); the rm stub directory is prepended to PATH.
      const command = `: > '${fdDir}/socket:[123456789]'; : > '${procRoot.replaceAll('\\', '/')}/3000/fd/socket:[424242]'; PATH='${msys(stubDir)}':"$PATH"\nexport PATH\n${t.command}`
      // Payload travels via stdin with only a /proc-root shim applied (every
      // other byte untouched): t.payload is base64(script) — decode first,
      // apply the /proc-root shim, then re-encode per the transport contract
      // (a replaceAll on the base64 text itself would corrupt the '/' chars
      // of the base64 alphabet and decode to garbage).
      const script = Buffer.from(t.payload, 'base64').toString('utf8').replaceAll('/proc/', '"$PROCROOT"/')
      const out = await runSh(command, Buffer.from(script, 'utf8').toString('base64'), {
        PROCROOT: procRoot.replaceAll('\\', '/'),
        HOME: home.replaceAll('\\', '/'),
        RM_DUMP: rmDump.replaceAll('\\', '/'),
        RM_LOG: rmLog.replaceAll('\\', '/'),
        LOC_DUMP: locDump.replaceAll('\\', '/'),
      })
      expect(out.code).toBe(0)
      // stdout may carry only the stub status line — the guarded defect: the whole transcript leaking to stdout
      expect(out.stdout.trim()).toBe('STUB_DONE')
      expect(out.stdout).not.toContain('LOCBEGIN')
      expect(out.stdout).not.toContain('SOCK ')
      expect(out.stdout).not.toContain('APPPORT')
      // $LOC is read back through the rm stub's archive: every transcript segment is present (LOCBEGIN…APPPORT/SOCK/CAND/CHAIN…LOCEND)
      const locFiles = readdirSync(rmDump).filter((f) => f.startsWith('.ocrc-loc.'))
      expect(locFiles, `rm stub log: ${readFileSync(rmLog, 'utf8').slice(0, 800)}`).toHaveLength(1)
      const loc = readFileSync(join(rmDump, locFiles[0]!), 'utf8')
      expect(loc).toContain('LOCBEGIN')
      expect(loc).toContain('APPPORT 2610 0A32')
      expect(loc).toMatch(/^SOCK 123456789 0100007F:0A32$/m)
      expect(loc).toMatch(/^CAND app pid=2000 start=987654321 .* listen=123456789 /m)
      expect(loc).toContain('CHAIN of=2000')
      expect(loc.trim().endsWith('LOCEND')).toBe(true)
      // parse end to end: $LOC is a valid transcript (under the defect it held only LOCEND → undefined)
      const parsed = parseLocatorTranscript(loc)
      expect(parsed).toBeDefined()
      expect(parsed!.appPort).toBe(2610)
      expect(parsed!.candidates.find((c) => c.kind === 'app')?.start).toBe(987654321)
      // LOC_B64 reaches the program environment byte-identical: the stub's decoded transcript equals $LOC byte for byte
      expect(readFileSync(locDump, 'utf8')).toBe(loc)
      // ── real-execution assertion for artifact stripping: exe/bin carry no
      // trailing-newline artifact, the judge's whole chain is green ─────────
      // bin is projected by a real sed (whose output naturally ends with \n)
      // — with the artifact the decode kept the trailing newline, binOk
      // stayed false → ok:false. The strict verbatim equality is the main
      // assertion.
      const serveBin = parsed!.candidates.find((c) => c.kind === 'serve')?.bin
      expect(serveBin).toBe(ENGINE_PIN)
      // exe: this fixture's /proc/2000/exe is a plain file (no symlink), so
      // readlink fails → '-' → undefined → exeOk takes the args[0] fallback
      // branch (the exe projection itself is covered by the canned cases)
      expect(parsed!.candidates.find((c) => c.kind === 'app')!.exe).toBeUndefined()
      const judgeHome = parsed!.home
      const managedLive = resolveManagedPaths({ appVersion: '2.11.0', home: judgeHome, enginePath: ENGINE_PIN })!
      expect(judgeInstanceBinding(parsed!, managedLive)).toMatchObject({ ok: true, app: { pid: 2000 }, serve: { pid: 1500 }, engine: { pid: 3000 } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('source-level lock: the locator section redirects to disk as one whole brace group; the per-line trailing-append form must not come back', () => {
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
    // brace group: { opens before the emitter body and } > "$LOC" closes after it
    expect(braceIdx).toBeGreaterThan(-1)
    expect(redirectIdx).toBeGreaterThan(braceIdx)
    expect(lines[braceIdx + 1]).toMatch(/^PORT=/)
    // the retired per-line trailing-append form must not come back (it would shrink the redirect to the echo LOCEND line alone)
    expect(script).not.toMatch(/echo LOCEND > "/)
  })

  it('env pairing audit (regression guard): every variable the script sets is read by the program; every non-seam variable the program reads is set by the script', () => {
    const t = buildAuthSyncRunScript('24.22.0', {
      mode: 'verify',
      appVersion: '2.11.0',
      instancePort: 2610,
      enginePath: ENGINE_PIN,
      providers: true,
      expected: { pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] },
    })
    const script = Buffer.from(t.payload, 'base64').toString('utf8')
    // script side: the env prefix-assignment block before the node call (from LOC_B64= up to "$N" "$PROG")
    const lines = script.split('\n')
    const blockStart = lines.findIndex((l) => l.startsWith('LOC_B64='))
    const callIdx = lines.findIndex((l) => l === '"$N" "$PROG"')
    expect(blockStart).toBeGreaterThan(-1)
    expect(callIdx).toBeGreaterThan(blockStart)
    const setVars = lines.slice(blockStart, callIdx)
      .map((l) => /^([A-Z][A-Z0-9_]+)=/.exec(l)?.[1])
      .filter((v): v is string => !!v)
    // the set-side list is pinned (order-insensitive): one extra entry is a dead variable (the retired OCRC_PORT), one missing entry is a broken feed
    expect([...setVars].sort()).toEqual(['EXPECTED_B64', 'LOC_B64', 'OCRC_MANAGED_B64', 'OCRC_PROVIDERS', 'OCRC_RUN_MODE'])
    // program side: every process.env.X read site in authSyncRunProgram
    const prog = authSyncRunProgram()
    const readVars = [...new Set([...prog.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!))]
    // Seams and inheritance: GEN_B64/OC_PORT/OC_PW are not set by production
    // (fake-engine test seams); OC_DEADLINE_MS/OC_REQ_TIMEOUT_MS/
    // OC_DELAYRE_MS are request-budget tuning seams (the program has
    // defaults); HOME is inherited from the login shell
    const seams = new Set(['GEN_B64', 'OC_PORT', 'OC_PW', 'OC_DEADLINE_MS', 'OC_REQ_TIMEOUT_MS', 'OC_DELAYRE_MS', 'HOME'])
    for (const v of setVars) {
      expect(readVars, `every variable the script sets (${v}) must be read by the program (a set-but-unread variable is dead — the retired OCRC_PORT defect)`).toContain(v)
    }
    for (const v of readVars) {
      if (!seams.has(v)) {
        expect(setVars, `every variable the program reads (${v}) must be set by the production script (a read-but-unset variable starves the feed — the retired EXPECTED_B64 mismatch defect)`).toContain(v)
      }
    }
  })

  it('pipeline end-to-end over a real sh pipe: command+payload executed verbatim and the expected values reach the program environment byte-identical (skipped when no sh is available)', { skip: !HAS_POSIX_SH }, async () => {
    const expected = { pairs: [['synth-a', 'mx']] as Array<[string, string]>, providerIds: ['synth-a', 'synth-b'] }
    const expectedB64 = Buffer.from(JSON.stringify(expected), 'utf8').toString('base64')
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-envpipe-'))
    try {
      // fake node stub pinned on the managed path (HOME points at a temp dir): prints the env it received, then drains stdin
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
      // byte-level round trip: opts.expected → payload → sh pipe → program environment, lossless throughout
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

  it('full shell locator executes on POSIX (win32 skip): the transcript parses and the engine gate exits honestly', { skip: process.platform === 'win32' }, async () => {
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
    // Parse-level regression (the line of defense on POSIX CI): on a host
    // with a real /proc/net/tcp to read, SOCK rows must have the legal shape
    // (multi-digit decimal inodes) — the $10 defect emits "SOCK 0:0 <addr>",
    // which turns the shape and parse assertions below red immediately.
    expect(out).toMatch(/^SOCK [0-9]+ [0-9A-F]+:[0-9A-F]+$/m)
    // the transcript parses on this host (no managed instance present); the judge honestly reports no-app-listener
    const t = parseLocatorTranscript(out)
    expect(t).toBeDefined()
    expect(judgeInstanceBinding(t as LocatorTranscript, MANAGED)).toMatchObject({ ok: false, reason: 'no-app-listener' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('full pipeline with the pinned-engine row shape: /api/provider rows with 6 keys and no available field project av=- and still verify', async () => {
    // Pinned-engine measured row shape (v2.6.6 contract): 6 keys
    // id/integrationID/name/activation/package/settings — no available field
    // (the returned list is itself the filtered available list)
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/demo/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { package: '@synth/pa' } } } },
    ]) })
    routes.set('/api/provider', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'synth-a', integrationID: 'synth-a', name: 'Synth A', activation: 'enabled', package: '@synth/pa', settings: {} },
    ] }) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })
    routes.set('/api/credential', { code: 200, body: JSON.stringify({ data: [] }) })
    const { stdout } = await runProgram({
      OC_PORT: String(port),
      OC_PW: 'synth-engine-pw',
      OCRC_HOME_DIR: '/home/demo',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    })
    // the projection column is retained (zero protocol-line format change): pinned engines have no available → always '-' (diagnostic only)
    expect(stdout).toMatch(/^PROV synth-a enabled @synth\/pa synth-a -$/m)
    const view = parseProviderProbe(stdout)
    expect(view.providers[0]?.available).toBeUndefined()
    expect(view.provBad).toBeFalsy()
    // definition-face verdict (the classifier consumes the projection and no longer reads available) → verified end to end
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
    expect(JSON.stringify(verdict.checks)).toContain('in the available list')
  })

  it('provider warm-up delayed re-read (mirrors the model snapshot seam): empty then rows → verified with exactly 2 requests; empty twice → partial with exactly 2 requests; non-200 → unknown with exactly 1 request', async () => {
    routes.set('/api/config', { code: 200, body: JSON.stringify([
      { type: 'document', path: '/home/demo/.config/opencode/opencode.json', info: { model: 'synth-a/mx', providers: { 'synth-a': { package: '@synth/pa' } } } },
    ]) })
    routes.set('/api/model', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'm1', providerID: 'synth-a', modelID: 'mx', name: 'MX', status: 'ready', enabled: true },
    ] }) })
    routes.set('/api/model/default', { code: 200, body: JSON.stringify({ location: { directory: '/home/demo' }, data: { providerID: 'synth-a', modelID: 'mx' } }) })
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
      OCRC_HOME_DIR: '/home/demo',
      OC_DELAYRE_MS: '50',
      EXPECTED_B64: Buffer.from(JSON.stringify({ pairs: [['synth-a', 'mx']], providerIds: ['synth-a'] }), 'utf8').toString('base64'),
    }
    const provCount = (): number => (requestLog.get(port) ?? []).filter((l) => l === 'GET /api/provider').length
    const pinnedRow = JSON.stringify({ location: { directory: '/home/demo' }, data: [
      { id: 'synth-a', integrationID: 'synth-a', name: 'Synth A', activation: 'enabled', package: '@synth/pa', settings: {} },
    ] })

    // (a) First read empty (engine still warming up: legal envelope + empty
    //     list) → one <=2s delayed re-read finds rows → verified, exactly 2
    //     requests
    providerQueue = ['{"location":{"directory":"/home/demo"},"data":[]}', pinnedRow]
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

    // (b) Empty both times (the snapshot genuinely never came up: legal
    //     envelope + empty list) → partial, still exactly 2 requests (named
    //     in the provider context)
    providerQueue = ['{"location":{"directory":"/home/demo"},"data":[]}', '{"location":{"directory":"/home/demo"},"data":[]}']
    const before2 = provCount()
    const part = await runProgram(env)
    expect(part.stdout).toContain('PROV_DELAYRE 1')
    expect(provCount() - before2).toBe(2)
    const viewPart = parseProviderProbe(part.stdout)
    expect(viewPart.providers).toHaveLength(0)
    const verdictPart = classifyProviderVerify({ expectation, probe: viewPart, effectiveIds: [], credentialIds: ['synth-a'] })
    expect(verdictPart.state).toBe('partial')
    expect(JSON.stringify(verdictPart.checks)).toContain('still missing after delayed re-read')

    // (c) First read non-200 (error path) → no re-read, unknown, exactly 1 request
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

  it('locator emitter snippet: zero secret words, zero curl/ps first-process fallback', () => {
    const body = locatorScriptBody({ appVersion: '2.11.0', instancePort: 2610, enginePath: ENGINE_PIN })
    expect(body).not.toMatch(/OPENCODE_SERVER_PASSWORD/)
    expect(body).not.toMatch(/\bps -eo\b/)
    expect(body).not.toMatch(/curl/)
    expect(body).toContain('socket:')
  })
})
