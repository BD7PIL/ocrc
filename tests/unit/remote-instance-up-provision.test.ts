import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * up's automatic provisioning decision.
 *
 * Background (a 2.11.2 field failure): after `add` on a fresh device, `up` had
 * to be directly usable — with runtime and engine both present but the target
 * OpenChamber slot not installed, the old path force-started anyway, and
 * instance.log held `Error: Cannot find module '…/2.11.2/…/cli.js'` while the
 * user watched /health never become ready. Now, when the instance is not
 * running, up first checks the spare parts and, if anything is missing, walks
 * the exact same provision path as apply (reusing provisionOffline, no parallel
 * mechanism); the consent gate follows bootstrap's three states: --yes goes
 * straight ahead / a confirm gate / neither = needsConsent (CLI exit code 2).
 *
 * Simulated infrastructure (same tier as remote-instance-rollback.test.ts, no
 * new dependencies, no real ssh):
 *   · ssh world = the sshRun of vi.mock(remote-instance-push) — canned answers
 *     by command shape;
 *   · push = provisionOffline canned success (and it really writes the slot /
 *     app probe into the peer world, so "provision first, then start" is an
 *     observable state transition, not a log slogan);
 *   · tunnel = peer-simulating HTTP on local 127.0.0.1 (the forward probe of
 *     up's finish stands on localPort).
 */

const world = vi.hoisted(() => ({
  /** version → app probe (`cli.js --version`) answer; defaults to MISSING. */
  appVersions: new Map<string, string>(),
  /** Slot table of `~/.ocrc/remote/openchamber/` (provision writes the target version into it). */
  slots: [] as string[],
  health: '000',
  nextServeHealth: '200',
  runtimeMissing: false,
  /** Answer of the terminal probe (pty.node). */
  terminalProbe: 'terminal-ok\n',
  /** Canned instance.log after a failed start (tailRemoteLog's raw material). */
  tailLog: '',
  /** How many times provisionOffline was called and with which appVersion (the evidence of "provision first"). */
  provisionCalls: [] as string[],
  serveStarts: 0,
  stops: 0,
  peerPort: 'open' as 'open' | 'closed',
  instanceProxy: 'none' as string,
  commands: [] as string[],
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => {
      world.commands.push(command)
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })
      // Match order matters: the health-check, port-probe and app-probe commands
      // all embed the runtime node path, so they must come before `runtime/node-`
      // (the runtime probe).
      if (command.includes('UNAME=$(uname')) {
        return ok('UNAME=Linux x86_64\nLDD=ldd (GNU libc) 2.17\nHOME=/home/demo\nIPS=\n')
      }
      if (command.includes('for c in')) {
        return ok('$HOME/.ocrc/remote/engine/opencode\topencode v2.6.4\n')
      }
      if (command.includes("path:'/health'")) return ok(`${world.health}\n`)
      if (command.includes("require('net')")) return ok(`${world.peerPort}\n`)
      if (command.includes('pty.node')) return ok(world.terminalProbe)
      if (command.includes('bin/cli.js --version')) {
        const v = /openchamber\/(\d+\.\d+\.\d+)\//.exec(command)?.[1]
        const answer = v && world.appVersions.has(v) ? world.appVersions.get(v) : 'MISSING'
        return ok(`${answer}\n`)
      }
      if (command.includes('for d in /proc/[0-9]*')) return ok(`PROXY=${world.instanceProxy}\n`)
      if (command.includes('serve --hostname')) {
        world.serveStarts += 1
        world.health = world.nextServeHealth
        return ok('started\n')
      }
      if (command.includes('stop --port')) {
        world.stops += 1
        world.health = '000'
        return ok('stopped\n')
      }
      if (command.includes('runtime/node-')) return ok(`${world.runtimeMissing ? 'MISSING' : 'v24.22.0'}\n`)
      if (command.startsWith('tail -n ')) return ok(world.tailLog)
      throw new Error(`unexpected ssh: ${command.slice(0, 120)}`)
    },
    sshRunWithStdin: async () => {
      throw new Error('unexpected sshRunWithStdin in up-provision scenarios')
    },
    provisionOffline: async (_target: unknown, appVersion: string) => {
      world.provisionCalls.push(appVersion)
      // The same peer effect as the real provisionOffline: the app slot is in
      // place and can self-report its version.
      world.slots.push(appVersion)
      world.appVersions.set(appVersion, appVersion)
      return {
        ok: true,
        runtime: { ok: true, detail: 'already in place v24.22.0 (simulated)' },
        engine: { ok: true, detail: 'pushed opencode v2.6.4 (simulated)', version: '2.6.4', path: '$HOME/.ocrc/remote/engine/opencode' },
        app: { ok: true, detail: `pushed ${appVersion} (simulated)` },
      }
    },
  }
})

vi.mock('../../src/core/app-pack-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/app-pack-registry.js')>()
  return {
    ...actual,
    latestPublishedPack: async () => ({ ok: true as const, pack: { version: '2.11.0', tag: 'ocrc-openchamber-pack-2.11.0' } }),
    latestEngineVersion: async () => ({ ok: true as const, version: '2.6.4' }),
    packReleaseAvailable: async () => true,
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

let home = ''
let portSeq = 46501
let simulator: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ocrc-up-provision-'))
  world.appVersions = new Map()
  world.slots = []
  world.health = '000'
  world.nextServeHealth = '200'
  world.runtimeMissing = false
  world.terminalProbe = 'terminal-ok\n'
  world.tailLog = ''
  world.provisionCalls = []
  world.serveStarts = 0
  world.stops = 0
  world.peerPort = 'open'
  world.instanceProxy = 'none'
  world.commands = []
})

afterEach(async () => {
  const sim = simulator
  simulator = undefined
  if (sim) {
    sim.closeAllConnections()
    await new Promise<void>((resolve) => sim.close(() => resolve()))
  }
  rmSync(home, { recursive: true, force: true })
})

/** A registered push-tier peer (egress=direct: ensureProxy uses 'off' and touches no real listener). */
function tempManager(appVersion: string, opts: { provision?: 'reuse' } = {}) {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({
    host: 'peer', user: 'demo', egress: 'direct',
    provision: opts.provision,
    appVersion, instancePort: 26101, localPort: portSeq++,
  })
  const m = createRemoteInstanceManager({ store, localAuthPath: join(home, 'auth.json') })
  return { m, store, id: rec.id, localPort: rec.localPort }
}

/** Peer simulator: stands on localPort and answers the forward probe and the
 *  compatibility endpoint of up's finish. */
async function startPeerSimulator(port: number, version: string): Promise<Server> {
  const server = createServer((req, res) => {
    const answer = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'POST' && req.url === '/auth/session') {
      res.writeHead(200, { 'set-cookie': 'ocrc-sim=1; Path=/' })
      res.end('{}')
      return
    }
    if (req.url === '/api/version') {
      answer({ status: 'ok', openchamberVersion: version, compatibility: { capabilities: ['api.runtime-url.v1'] }, serverId: 'sim' })
      return
    }
    if (req.url === '/api/opencode/compatibility') {
      answer({ state: 'compatible', version: 'opencode v2.6.4', binary: '/home/demo/.ocrc/remote/engine/opencode' })
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()))
  return server
}

describe('up automatic provisioning — decisions', () => {
  it('missing app → provision first, then start (yes:true; the push really writes the slot into the peer world)', async () => {
    const { m, id, localPort } = tempManager('2.11.0')
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id, { yes: true, healthTimeoutMs: 2_600 })
      expect(r.ok, r.detail).toBe(true)
      expect(r.needsConsent).toBeUndefined()
      // Provisioned exactly once, and the start happens after provisioning (by
      // the time serve runs, the app is already in place).
      expect(world.provisionCalls).toEqual(['2.11.0'])
      expect(world.serveStarts).toBe(1)
      expect(r.detail).toContain('2.11.0')
    } finally { m.dispose() }
  })

  it('all spare parts present → starts directly without provisioning (no consent needed)', async () => {
    const { m, id, localPort } = tempManager('2.11.0')
    world.appVersions.set('2.11.0', '2.11.0')
    world.slots = ['2.11.0']
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id, { healthTimeoutMs: 2_600 })
      expect(r.ok, r.detail).toBe(true)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(1)
    } finally { m.dispose() }
  })

  it('non-interactive without --yes or a confirm gate → needsConsent, the remote machine is untouched, and the exit decision belongs to the CLI', async () => {
    const { m, id } = tempManager('2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok).toBe(false)
      expect(r.needsConsent).toBe(true)
      expect(r.detail).toContain('OpenChamber 2.11.0 would be pushed to the remote machine')
      expect(r.detail).toContain('--yes')
      expect(r.actions?.some((a) => a.includes('push OpenChamber 2.11.0'))).toBe(true)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(0)
    } finally { m.dispose() }
  })

  it('a missing runtime triggers the provisioning decision too (the action list names the runtime)', async () => {
    const { m, id } = tempManager('2.11.0')
    world.runtimeMissing = true
    try {
      const r = await m.up(id)
      expect(r.needsConsent).toBe(true)
      expect(r.detail).toContain('missing runtime')
      expect(world.provisionCalls).toEqual([])
    } finally { m.dispose() }
  })

  it('the confirm gate: false cancels (remote machine untouched), true proceeds with provisioning and start', async () => {
    const a = tempManager('2.11.0')
    try {
      const refused = await a.m.up(a.id, { confirm: async () => false })
      expect(refused.ok).toBe(false)
      expect(refused.detail).toContain('cancelled')
      expect(refused.actions?.length).toBeGreaterThan(0)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(0)
    } finally { a.m.dispose() }

    world.health = '000'
    const b = tempManager('2.11.0')
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(b.localPort, '2.11.0')
    try {
      const approved = await b.m.up(b.id, { confirm: async (actions) => actions.length > 0 })
      expect(approved.ok, approved.detail).toBe(true)
      expect(world.provisionCalls).toEqual(['2.11.0'])
      expect(world.serveStarts).toBe(1)
    } finally { b.m.dispose() }
  })

  it('--no-provision skips provisioning and only starts: with a piece missing the start itself fails on the real error', async () => {
    const { m, id } = tempManager('2.11.0')
    world.nextServeHealth = '000' // the app is not installed, so serve dies even when it starts
    world.tailLog = [
      'node:internal/modules/cjs/loader:1221',
      '  throw err;',
      '  ^',
      "Error: Cannot find module '/home/demo/.ocrc/remote/openchamber/2.11.0/lib/node_modules/@openchamber/web/bin/cli.js'",
      '  requireStack: []',
      '}',
      'Node.js v24.22.0',
    ].join('\n')
    try {
      const r = await m.up(id, { noProvision: true, healthTimeoutMs: 2_600 })
      expect(r.ok).toBe(false)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(1) // the start is still attempted
      // The log tail yields the real Error line, not the requireStack/Node.js noise.
      expect(r.detail).toContain('remote log tail')
      expect(r.detail).toContain("Error: Cannot find module")
      expect(r.detail).not.toContain('requireStack')
      expect(r.detail).not.toContain('Node.js v')
    } finally { m.dispose() }
  })

  it('the reuse tier never auto-provisions (reuse writes no bytes; a missing piece lets the start fail honestly)', async () => {
    const { m, id } = tempManager('2.11.0', { provision: 'reuse' })
    world.nextServeHealth = '000'
    try {
      const r = await m.up(id, { yes: true, healthTimeoutMs: 2_600 })
      expect(r.ok).toBe(false)
      expect(world.provisionCalls).toEqual([])
      expect(world.serveStarts).toBe(1)
    } finally { m.dispose() }
  })
})

describe('plan — the terminal probe runs only against an in-place app tree', () => {
  it('missing app: no pty.node probe is sent; the action list contains only "will push" and no misleading Cannot find module', async () => {
    const { m, id } = tempManager('2.11.0')
    try {
      const p = await m.plan(id)
      expect(p.reachable).toBe(true)
      expect(p.app).toBeUndefined()
      expect(world.commands.some((c) => c.includes('pty.node'))).toBe(false)
      expect(p.actions.some((a) => a.includes('terminal is temporarily unavailable'))).toBe(false)
      expect(p.actions.some((a) => a.includes('push OpenChamber 2.11.0'))).toBe(true)
    } finally { m.dispose() }
  })

  it('app in place: the terminal is probed as usual; a broken compatibility tree reports "terminal is temporarily unavailable" honestly', async () => {
    const { m, id } = tempManager('2.11.0')
    world.appVersions.set('2.11.0', '2.11.0')
    world.terminalProbe = 'terminal-unavailable: /lib64/libc.so.6: version `GLIBC_2.28\' not found\n'
    try {
      const p = await m.plan(id)
      expect(p.app).toBe('2.11.0')
      expect(world.commands.some((c) => c.includes('pty.node'))).toBe(true)
      expect(p.actions.some((a) => a.includes('terminal is temporarily unavailable') && a.includes('GLIBC_2.28'))).toBe(true)
    } finally { m.dispose() }
  })
})
