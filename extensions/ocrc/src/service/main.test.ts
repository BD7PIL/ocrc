import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// service/main.ts is a side-effecting entry (binds a port on import), so the
// unit face here boots it as a child process against a scratch store and
// exercises the HTTP contract directly: auth guard, route dispatch, error
// mapping. The two routes are the whole surface — `/health` and
// `/remote-instance` (the ssh faces behind the remote-instance ops are covered
// by remote-instance-ops.test.ts and scripts/accept-remote-instance.sh).

let ws: string
let port: number
let child: ReturnType<typeof spawn> | null = null
const TOK = 'unit-tok'

function waitHealth(p: number, headers: Record<string, string>, expected: number[], tries = 40): Promise<boolean> {
  return new Promise((resolve) => {
    const attempt = (n: number) => {
      fetch(`http://127.0.0.1:${p}/health`, { headers })
        .then((r) => resolve(expected.includes(r.status)))
        .catch(() => {
          if (n <= 0) resolve(false)
          else setTimeout(() => attempt(n - 1), 250)
        })
    }
    attempt(tries)
  })
}

/** Start the service and read back the **kernel-assigned real port**.
 *
 *  This used to be `4600 + random(80)`: a random pool of 80 ports plus one
 *  child process per case meant a parallel file run could collide with a port
 *  someone else held, or with the **previous case's service that had not
 *  exited yet** — so failures landed randomly on some case (as an assertion
 *  mismatch rather than a startup failure) and were miserable to debug. Now
 *  the test asks for port 0, which the kernel guarantees unique; the port is
 *  read back from the service's startup line. */
async function startService(extraEnv: Record<string, string> = {}): Promise<void> {
  // The two token-less modes decide what the health wait expects: fail-closed
  // (wait for 401) or explicit opt-in (wait for 200).
  const noToken = (extraEnv.OPENCHAMBER_SERVICE_TOKEN ?? TOK) === ''
  const insecure = noToken && ['1', 'true'].includes(extraEnv.OCRC_SERVICE_INSECURE_NO_AUTH ?? '')
  const proc = spawn(process.execPath, [join('service', 'main.js')], {
    cwd: join(__dirname, '..', '..'),
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: '0',
      OPENCHAMBER_SERVICE_TOKEN: TOK,
      // Keep the service-owned remote-instance store out of the real ~/.ocrc.
      OCRC_HOME: join(ws, 'ocrc-home'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child = proc
  const bound = await new Promise<number>((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error(`service did not report its port (stdout: ${buf.slice(-300)})`)), 15_000)
    proc.stdout?.on('data', (d: Buffer) => {
      buf += d.toString()
      const m = /service listening on 127\.0\.0\.1:(\d+)/.exec(buf)
      if (m) {
        clearTimeout(timer)
        resolve(Number(m[1]))
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`service exited before listening (code ${code}): ${buf.slice(-300)}`))
    })
  })
  port = bound
  const headers: Record<string, string> = noToken ? (insecure ? {} : { authorization: 'Bearer anything' }) : { authorization: `Bearer ${TOK}` }
  const expected = noToken && !insecure ? [401] : [200]
  if (!(await waitHealth(port, headers, expected))) throw new Error(`service did not come up as expected on ${port} (expected ${expected.join('/')})`)
}

function req(method: string, path: string, body?: unknown, auth = `Bearer ${TOK}`): Promise<{ status: number; json: any }> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }))
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'ocrc-svc-'))
})
afterEach(async () => {
  const proc = child
  child = null
  if (proc && proc.exitCode === null) {
    // Wait for the process to **really** exit before deleting the directory:
    // otherwise the next case can hit the old process still serving and read
    // a store that has already been deleted — exactly the source of the
    // earlier intermittent failures.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* gone */ }
        resolve()
      }, 3_000)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try { proc.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
    })
  }
  try { rmSync(ws, { recursive: true, force: true }) } catch { /* gone */ }
})

describe('service main — auth + routing contract', () => {
  it('every route sits behind the bearer token (including /health)', async () => {
    await startService()
    for (const [method, path] of [['GET', '/health'], ['POST', '/remote-instance']] as const) {
      const r = await req(method, path, method === 'POST' ? { op: 'list' } : undefined, '')
      expect(r.status).toBe(401)
      const wrong = await req(method, path, method === 'POST' ? { op: 'list' } : undefined, 'Bearer nope')
      expect(wrong.status).toBe(401)
    }
  })

  it('GET /health with the token answers 200', async () => {
    await startService()
    const r = await req('GET', '/health')
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
  })

  it('/remote-instance without an op answers 400 (never guessing intent)', async () => {
    await startService()
    expect((await req('POST', '/remote-instance', {})).status).toBe(400)
  })

  it('list, add (password never echoed), apply needs confirm (409 + dryRun), unknown id 404', async () => {
    await startService()
    expect((await req('POST', '/remote-instance', { op: 'list' })).json.instances).toEqual([])

    const added = await req('POST', '/remote-instance', {
      op: 'add',
      payload: { host: '192.0.2.9', user: 'user', sshAuth: 'password', sshPassword: 'sekret', name: 'lab' },
    })
    expect(added.status).toBe(200)
    expect(added.json.instance.id).toBe('user@192.0.2.9')
    expect(added.json.instance.sshPassword).toBeUndefined()
    expect(added.json.instance.hasSshPassword).toBe(true)

    const listed = await req('POST', '/remote-instance', { op: 'list' })
    expect(listed.json.instances).toHaveLength(1)

    // Writing to the remote host requires one explicit confirmation first.
    const noConfirm = await req('POST', '/remote-instance', { op: 'apply', id: 'user@192.0.2.9' })
    expect(noConfirm.status).toBe(409)
    expect(noConfirm.json.dryRun).toBe(true)

    for (const op of ['plan', 'status', 'up', 'down', 'delete', 'pairlink', 'logs']) {
      const r = await req('POST', '/remote-instance', { op, id: 'nope@nowhere' })
      expect(r.status).toBe(404)
    }
  })

  it('closed-set fields reject typos (otherwise they silently fall back to key mode / auto)', async () => {
    await startService()
    for (const payload of [
      { host: 'h', sshAuth: 'Password' },
      { host: 'h', egress: 'directt' },
      { host: 'h', provision: 'pushing' },
      { host: 'h', bind: 'wan' },
    ]) {
      const r = await req('POST', '/remote-instance', { op: 'add', payload })
      expect(r.status).toBe(400)
    }
    // bind=lan is legal (the explicit opt-in exposure)
    const ok = await req('POST', '/remote-instance', { op: 'add', payload: { host: 'h', bind: 'lan' } })
    expect(ok.status).toBe(200)
  })

  it('instance records persist across a service restart (the panel does not re-add after a restart)', async () => {
    await startService()
    await req('POST', '/remote-instance', { op: 'add', payload: { host: '192.0.2.10', user: 'u', name: 'kept' } })
    // The store flushes with a 100 ms debounce (`remote-instances.ts`), and the
    // service registers no exit hook (`flushOnExit: false` — it is long-lived
    // and flushes itself on exit). On Windows `kill('SIGTERM')` is a direct
    // TerminateProcess that never reaches the SIGTERM handler — so the test
    // must wait the debounce out itself, otherwise it measures "power cut
    // right after the write".
    await new Promise((r) => setTimeout(r, 300))
    child?.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 500))
    await startService()
    const listed = await req('POST', '/remote-instance', { op: 'list' })
    expect(listed.json.instances.map((i: { id: string }) => i.id)).toEqual(['u@192.0.2.10'])
  })

  it('unknown route 404; malformed JSON body 500 (caught, service does not crash)', async () => {
    await startService()
    expect((await req('GET', '/nope')).status).toBe(404)
    const bad = await fetch(`http://127.0.0.1:${port}/remote-instance`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOK}`, 'content-type': 'application/json' },
      body: '{not json',
    })
    expect(bad.status).toBe(500)
  })
})

describe('service main — fail-closed auth and request-body hard limit', () => {
  it('without a token: every request answers 401 (including /health), the message names OPENCHAMBER_SERVICE_TOKEN, and any Authorization header is still rejected', async () => {
    await startService({ OPENCHAMBER_SERVICE_TOKEN: '' })
    const r = await req('GET', '/health', undefined, '')
    expect(r.status).toBe(401)
    expect(JSON.stringify(r.json)).toContain('OPENCHAMBER_SERVICE_TOKEN')
    expect(JSON.stringify(r.json)).toContain('OCRC_SERVICE_INSECURE_NO_AUTH')
    const post = await req('POST', '/remote-instance', { op: 'list' }, '')
    expect(post.status).toBe(401)
    const bogus = await req('GET', '/health', undefined, 'Bearer whatever')
    expect(bogus.status).toBe(401)
  })

  it('explicit OCRC_SERVICE_INSECURE_NO_AUTH=1 lets the token-less loopback through (dev/test escape hatch)', async () => {
    await startService({ OPENCHAMBER_SERVICE_TOKEN: '', OCRC_SERVICE_INSECURE_NO_AUTH: '1' })
    expect((await req('GET', '/health', undefined, '')).status).toBe(200)
    expect((await req('POST', '/remote-instance', { op: 'list' }, '')).status).toBe(200)
  })

  it('request-body hard limit: a POST over 1MiB answers 413, the connection is closed, and the service keeps serving (a later small request answers 200)', async () => {
    await startService()
    const big = { op: 'add', payload: { host: 'h', filler: 'x'.repeat(1024 * 1024 + 4096) } }
    const r = await req('POST', '/remote-instance', big)
    expect(r.status).toBe(413)
    const ok = await req('POST', '/remote-instance', { op: 'list' })
    expect(ok.status).toBe(200)
  })
})
