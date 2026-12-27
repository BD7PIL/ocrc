import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * manager.plan's credential probe must be a **live** probe (`authSyncFor(...,
 * { bust: true })`, matching the panel plan card's "checked live this run"
 * wording) — before bust was passed, two plans within the 5-minute TTL really
 * sshed only on the first and the second reused the stale cache, the wording
 * and the behavior contradicting each other. Counted here at the ssh seam: two
 * consecutive plans must each send the credential probe command carrying
 * api/credential.
 */

const sshScript = vi.hoisted(() => ({ calls: [] as string[] }))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const reply = (command: string) => {
    sshScript.calls.push(command)
    if (command.includes('pty.node')) return { code: 0, stdout: 'terminal-ok\n', stderr: '' }
    if (command.includes('UNAME=')) {
      return { code: 0, stdout: 'UNAME=Linux x86_64\nLDD=ldd (GNU libc) 2.17\nHOME=/home/demo\nIPS=192.0.2.2\n', stderr: '' }
    }
    if (command.includes('printf "%s\\t%s\\n"')) {
      return { code: 0, stdout: '/usr/local/bin/opencode\topencode v2.0.27\n', stderr: '' }
    }
    if (command.includes('.ocrc/remote/openchamber/')) return { code: 0, stdout: '2.3.3\n', stderr: '' }
    if (command.includes('.ocrc/remote/runtime/')) return { code: 0, stdout: 'v24.22.0\n', stderr: '' }
    if (command.includes('ss -ltn')) return { code: 0, stdout: 'closed\n', stderr: '' }
    if (command.includes('OCRC-AUTHSYNC-RUN')) return { code: 0, stdout: 'AUTHFILE=MISSING\nENGINE=not-running\nRUN_DONE\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => reply(command),
    sshRunWithStdin: async (_target: unknown, command: string, _input: string | Buffer) => reply(command),
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

describe('manager.plan\'s credential probe is a live probe (busting the 5-minute cache)', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    vi.unstubAllGlobals()
    sshScript.calls.length = 0
    while (cleanups.length) cleanups.pop()!()
  })

  it('two consecutive plans each send one credential probe (without bust: true the second would hit the cache → only one)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-plan-auth-'))
    const localDir = join(dir, 'cfg')
    const authPath = join(dir, 'auth.json')
    mkdirSync(localDir, { recursive: true })
    writeFileSync(authPath, JSON.stringify({ prov: { type: 'api', key: 'example-secret' } }))
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const manager = createRemoteInstanceManager({ store, localConfigDir: localDir, localAuthPath: authPath })
    cleanups.push(() => {
      manager.dispose()
      rmSync(dir, { recursive: true, force: true })
    })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: '2.3.3' })
    // An unresolvable channel latest does not block plan: every fetch other than
    // /api/version fails immediately (and never touches the real network);
    // /api/version returns a live version so the plan's noteLiveApp really
    // writes store.observed.app.
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).endsWith('/api/version')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'ok',
            openchamberVersion: '2.5.1',
            compatibility: { capabilities: ['api.runtime-url.v1'] },
          }),
        } as Response
      }
      throw new Error('offline in test')
    })

    const first = await manager.plan('demo@peer')
    expect(first.reachable).toBe(true)
    expect(first.auth).toBeTruthy()
    expect(first.liveApp).toBe('2.5.1')
    // the reuse tier adds no push-install step; creating the forward uses
    // user-readable wording (no raw ssh command)
    expect(first.actions.some((a) => a.startsWith('reuse installed:'))).toBe(true)
    expect(first.actions.some((a) => a.startsWith('install the pinned OpenCode'))).toBe(false)
    expect(first.actions.some((a) => a.startsWith('create forward: local 127.0.0.1:'))).toBe(true)
    expect(first.actions.join('\n')).not.toContain('ssh -N -L')
    // authSyncFor's store.update must not clobber the observed.app that
    // noteLiveApp just wrote with the stale snapshot taken at plan start.
    expect(store.get('demo@peer')?.observed?.app).toBe('2.5.1')
    expect(store.get('demo@peer')?.observed?.auth).toBeTruthy()
    const afterFirst = sshScript.calls.filter((c) => c.includes('OCRC-AUTHSYNC-RUN')).length
    expect(afterFirst).toBe(1)

    const second = await manager.plan('demo@peer')
    expect(second.reachable).toBe(true)
    expect(store.get('demo@peer')?.observed?.app).toBe('2.5.1')
    expect(store.get('demo@peer')?.observed?.auth).toBeTruthy()
    const afterSecond = sshScript.calls.filter((c) => c.includes('OCRC-AUTHSYNC-RUN')).length
    // live = the second plan really sshes again instead of eating the 5-minute TTL cache
    expect(afterSecond).toBe(2)

    // after a plan, probe walks noteLiveApp again — it must merge observed
    // rather than overwrite the just-written observed.auth; after a service
    // restart (a new manager reading the same store) authView can still read
    // the verdict out of observed.auth.
    await manager.probe('demo@peer')
    expect(store.get('demo@peer')?.observed?.app).toBe('2.5.1')
    expect(store.get('demo@peer')?.observed?.auth).toBeTruthy()
    const persistedAuth = store.get('demo@peer')?.observed?.auth
    manager.dispose()
    const restarted = createRemoteInstanceManager({ store, localConfigDir: localDir, localAuthPath: authPath })
    cleanups.push(() => { restarted.dispose() })
    expect(restarted.status('demo@peer')?.auth).toEqual(persistedAuth)
    await restarted.probe('demo@peer')
    expect(store.get('demo@peer')?.observed?.auth).toEqual(persistedAuth)
  })
})
