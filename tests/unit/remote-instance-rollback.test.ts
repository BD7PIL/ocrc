import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertOfflineSafe, buildAppPushScript, buildListAppSlotsCommand, buildPruneAppSlotsCommand,
  parseAppSlots, pickRollbackTarget, pruneVictims, resolveEnginePinWithSource,
} from '../../src/core/remote-instance-push.js'

/**
 * Feature: upgrade keeps the old version directory and provides a rollback
 * command (no longer mutually exclusive).
 *
 * Simulated infrastructure (same tier as remote-instance-lan.test.ts, no new
 * dependencies, no real ssh):
 *   · ssh world = the sshRun of vi.mock(remote-instance-push) — returns canned
 *     answers by command shape and maintains a peer world (version slot table,
 *     app probe answers, /health result, serve/stop counts); prune's rm really
 *     mutates the slot table, so "was it deleted / was it kept" is assertable;
 *   · channel = the three discovery functions of vi.mock(app-pack-registry)
 *     (pack 2.11.0 / engine 2.6.4);
 *   · push = provisionOffline canned success (byte-level push behavior belongs
 *     to remote-app-pack.test.ts / accept-remote-instance.sh; only the upgrade
 *     orchestration matters here);
 *   · tunnel = peer-simulating HTTP on local 127.0.0.1 (/api/version,
 *     /auth/session, /api/opencode/compatibility) — up's finish probes localPort
 *     and the simulator stands exactly where that tunnel would be, zero spawn
 *     in the forward layer.
 *
 * upgrade's health-check seam: healthTimeoutMs (real runs do not pass it,
 * default 45s) — the failing-health cases cap it at 2.6s so waitHealthy closes
 * within two rounds and the test never waits 45s.
 */

const world = vi.hoisted(() => ({
  /** Slot table of `~/.ocrc/remote/openchamber/` (prune's rm mutates it). */
  slots: [] as string[],
  /** version → app probe (`cli.js --version`) answer; defaults to MISSING. */
  appVersions: new Map<string, string>(),
  /** buildRemoteHealthCommand's answer (what waitHealthy polls). */
  health: '000',
  /** What health becomes once serve has started (a bad instance = '000'). */
  nextServeHealth: '200',
  /** Exit code the prune rm script returns (used by the peer-failure case). */
  pruneRmCode: 0,
  /** Whether stderr is empty when prune fails (takes the r.stdout fallback branch). */
  pruneQuietFail: false,
  /** Switches for the channel gates and push results (upgrade/apply branch coverage). */
  packAvailable: true,
  packLatestVersion: '2.11.0',
  packLatestError: false,
  engineLatestVersion: '2.6.4',
  engineLatestError: false,
  packBustCalls: [] as Array<{ bust?: boolean } | undefined>,
  engineBustCalls: [] as Array<{ bust?: boolean } | undefined>,
  provisionOk: true,
  runtimeMissing: false,
  /** Egress proxy read from the instance process env (up egress-policy alignment branch). */
  instanceProxy: 'none' as string,
  /** The stop command cannot kill the instance (stopInstance's "still responding" branch). */
  stopIgnored: false,
  /** Peer instance port-probe answer (relayLive decision when up reuses an existing tunnel). */
  peerPort: 'open' as 'open' | 'closed',
  serveStarts: 0,
  stops: 0,
  /** Engine version provisionOffline was asked to install on each call (pin-precedence evidence lives here). */
  provisionEngineRequests: [] as (string | undefined)[],
  /** true = emulate the real provisionOffline contract "install the requested version" (echo); false = the old canned 2.6.4. */
  provisionEchoEngine: false,
  /** Answer of the engine-candidate probe (`for c in …`). Default = our own
   *  healthy v2 engine in place; tests override it to face the code with a
   *  v1-only peer (the realistic 0.12-era shape). */
  engineProbe: '$HOME/.ocrc/remote/engine/opencode\topencode v2.6.4\n',
  /** Every ssh command received this round (evidence that no old slot was ever deleted lives here). */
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
        return ok(world.engineProbe)
      }
      if (command.includes("path:'/health'")) return ok(`${world.health}\n`) // live /health probe
      if (command.includes("require('net')")) return ok(`${world.peerPort}\n`) // peer port probe (up's relayLive)
      if (command.includes('bin/cli.js --version')) {
        // App probe: the path embeds the version slot (the versioned prefix of instancePaths).
        const v = /openchamber\/(\d+\.\d+\.\d+)\//.exec(command)?.[1]
        const answer = v && world.appVersions.has(v) ? world.appVersions.get(v) : 'MISSING'
        return ok(`${answer}\n`)
      }
      if (command.includes('for d in /proc/[0-9]*')) {
        return ok(`PROXY=${world.instanceProxy}\n`) // egress proxy from the instance process env
      }
      if (command.includes('serve --hostname')) {
        world.serveStarts += 1
        world.health = world.nextServeHealth
        return ok('started\n')
      }
      if (command.includes('stop --port')) {
        world.stops += 1
        if (!world.stopIgnored) world.health = '000' // once stopped, /health is dead (except in the unkillable case)
        return ok('stopped\n')
      }
      if (command.includes('runtime/node-')) return ok(`${world.runtimeMissing ? 'MISSING' : 'v24.22.0'}\n`) // runtime probe
      if (command.startsWith('tail -n ')) return ok('') // tail of the peer log after a failed start
      if (command.includes('ls -1 "') && command.includes('/openchamber"')) {
        return ok(`${world.slots.join('\n')}${world.slots.length ? '\n' : ''}`)
      }
      if (command.includes('rm -rf -- "')) {
        const victims = [...command.matchAll(/openchamber\/([^"]+)"/g)].map((m) => m[1]!)
        world.slots = world.slots.filter((s) => !victims.includes(s))
        return {
          code: world.pruneRmCode,
          stdout: `${victims.map((v) => `pruned: ${v}`).join('\n')}\nPRUNE_DONE\n`,
          stderr: world.pruneRmCode === 0 || world.pruneQuietFail ? '' : 'rm: cannot remove\n',
        }
      }
      throw new Error(`unexpected ssh: ${command.slice(0, 120)}`)
    },
    sshRunWithStdin: async () => {
      throw new Error('unexpected sshRunWithStdin in these scenarios')
    },
    provisionOffline: async (_target: unknown, appVersion: string, opts: { engineVersion?: string; skipEngine?: boolean; onStep?: (key: 'runtime' | 'engine' | 'app', phase: 'start' | 'done' | 'failed') => void } = {}) => {
      world.provisionEngineRequests.push(opts.engineVersion)
      const deployed = world.provisionEchoEngine ? opts.engineVersion ?? '2.6.4' : '2.6.4'
      // Replay the real contract's event shape: start/done per deploy, and no
      // engine events at all when the deploy is skipped (the foreign-pin
      // verify branch owns that step in the bridge).
      opts.onStep?.('runtime', 'start')
      opts.onStep?.('runtime', 'done')
      if (!opts.skipEngine) {
        opts.onStep?.('engine', 'start')
        opts.onStep?.('engine', 'done')
      }
      opts.onStep?.('app', 'start')
      opts.onStep?.('app', world.provisionOk ? 'done' : 'failed')
      return {
        ok: world.provisionOk,
        runtime: { ok: true, detail: 'pushed v24.22.0 (simulated)' },
        engine: { ok: true, detail: `pushed opencode v${deployed} (simulated)`, version: deployed, path: '$HOME/.ocrc/remote/engine/opencode' },
        app: { ok: world.provisionOk, detail: world.provisionOk ? `pushed ${appVersion} (simulated)` : `app push failed (${appVersion})` },
      }
    },
  }
})

vi.mock('../../src/core/app-pack-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/app-pack-registry.js')>()
  return {
    ...actual,
    latestPublishedPack: async (opts?: { bust?: boolean }) => {
      world.packBustCalls.push(opts)
      if (world.packLatestError) return { ok: false as const, error: 'GitHub HTTP 503' }
      return { ok: true as const, pack: { version: world.packLatestVersion, tag: `ocrc-openchamber-pack-${world.packLatestVersion}` } }
    },
    latestEngineVersion: async (opts?: { bust?: boolean }) => {
      world.engineBustCalls.push(opts)
      return world.engineLatestError
        ? ({ ok: false as const, error: 'registry HTTP 503' })
        : ({ ok: true as const, version: world.engineLatestVersion })
    },
    packReleaseAvailable: async () => world.packAvailable,
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

let home = ''
let portSeq = 46401
let simulator: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ocrc-rollback-'))
  world.slots = []
  world.appVersions = new Map()
  world.health = '000'
  world.nextServeHealth = '200'
  world.pruneRmCode = 0
  world.pruneQuietFail = false
  world.packAvailable = true
  world.packLatestVersion = '2.11.0'
  world.packLatestError = false
  world.engineLatestVersion = '2.6.4'
  world.engineLatestError = false
  world.packBustCalls = []
  world.engineBustCalls = []
  world.provisionOk = true
  world.runtimeMissing = false
  world.instanceProxy = 'none'
  world.stopIgnored = false
  world.peerPort = 'open'
  world.serveStarts = 0
  world.stops = 0
  world.provisionEngineRequests = []
  world.provisionEchoEngine = false
  world.engineProbe = '$HOME/.ocrc/remote/engine/opencode\topencode v2.6.4\n'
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

/** A registered peer (egress=direct: ensureProxy uses 'off' and touches no real listener). */
function tempManager(appVersion: string, opts: { provision?: 'reuse'; egress?: 'direct' | 'relay' } = {}) {
  const store = createRemoteInstancesStore(join(home, 'remote-instances.json'), { flushOnExit: false })
  const rec = store.upsert({
    host: 'peer', user: 'demo', egress: opts.egress ?? 'direct',
    provision: opts.provision,
    appVersion, instancePort: 26101, localPort: portSeq++,
  })
  const m = createRemoteInstanceManager({ store })
  return { m, store, id: rec.id, localPort: rec.localPort }
}

/** Peer simulator: stands on localPort and answers the three probes of up's
 *  finish. version = the openchamber version the instance self-reports (after a
 *  rollback restart it should report the rolled-back version). */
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

describe('version slot pure functions', () => {
  it('parseAppSlots accepts only version-shaped entries (bare version + .ocrc-bak repair backup) and leaves the rest untouched', () => {
    expect(parseAppSlots(['2.3.0', '2.5.1.ocrc-bak', 'bifrost', '', '2.11.0', 'v2.4.0'].join('\n')))
      .toEqual(['2.3.0', '2.5.1.ocrc-bak', '2.11.0'])
  })

  it('pickRollbackTarget picks the highest version strictly below the current pin; .ocrc-bak does not count as a version; with none it returns undefined', () => {
    expect(pickRollbackTarget(['2.3.0', '2.5.1', '2.11.0'], '2.11.0')).toBe('2.5.1')
    expect(pickRollbackTarget(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'], '2.5.1')).toBe('2.3.0')
    expect(pickRollbackTarget(['2.11.0'], '2.11.0')).toBeUndefined()
    expect(pickRollbackTarget(['2.12.0'], '2.11.0')).toBeUndefined()
    expect(pickRollbackTarget([], '2.11.0')).toBeUndefined()
    expect(pickRollbackTarget(['2.3.0', '2.3.0'], '2.11.0')).toBe('2.3.0')
  })

  it('pruneVictims selects old slots for deletion; the running version, its repair backup and unrecognized names are never touched', () => {
    expect(pruneVictims(['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', 'junk-dir'], '2.11.0'))
      .toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'])
    expect(pruneVictims(['2.11.0', '2.11.0.ocrc-bak'], '2.11.0')).toEqual([])
  })

  it('the slot scripts stay fully offline; the app push script writes only the target version\'s own directory and never touches other version slots', () => {
    expect(() => assertOfflineSafe(buildListAppSlotsCommand(), 'slot list')).not.toThrow()
    expect(() => assertOfflineSafe(buildPruneAppSlotsCommand(['2.3.0', '2.5.1.ocrc-bak']), 'slot prune')).not.toThrow()
    const script = buildAppPushScript('2.11.0', 'ZGVhZGJlZWY=')
    expect(script).not.toContain('2.5.1') // no other version may appear anywhere
    const rms = script.split('\n').filter((l) => l.includes('rm -rf'))
    // Three deletions = two staging cleanups (before and after) + the rotation of
    // **this version's** .ocrc-bak repair backup; the upgrade path has no
    // "delete the old version" step (whether the health check passes or not, no
    // other version slot is affected).
    expect(rms).toHaveLength(3)
    expect(rms.every((l) => l.includes('"$S"') || l.includes('"$P.ocrc-bak"'))).toBe(true)
  })
})

describe('upgrade traversal across the 0.12 flat-layout boundary', () => {
  /**
   * The 0.12 legacy layout (stated assumption — reconstruction): the recreated
   * history and the E3 investigation archive both pin the 0.13+ layout (each
   * app version owns its own `~/.ocrc/remote/openchamber/<version>` directory,
   * instancePaths' versioned prefix) but predate the flat era, so the exact
   * 0.12 shape is not pinned anywhere in this repository. The fixture
   * reconstructs the only flat shape consistent with both sources: the app
   * tree sits directly at `~/.ocrc/remote/openchamber` (no version segment —
   * dropping the version axis from instancePaths), carrying the pack's
   * normalized npm prefix shape (entry `lib/node_modules/@openchamber/web/bin/cli.js`,
   * npm metadata at the top level). The tests below assert the CURRENT code's
   * contract facing such a peer — not a verified historical transcript.
   *
   * `ls -1` of that directory lists the tree's own entries, none of them
   * version-shaped — which is the whole boundary: the slot mechanism
   * (`APP_SLOT_NAME = /^\d+\.\d+\.\d+(\.ocrc-bak)?$/`) cannot see the flat
   * generation at all.
   */
  const FLAT_OPENCHAMBER_LS = ['lib', 'package.json', 'package-lock.json']

  it('a 0.12 flat tree lists no version-shaped names: invisible to the slot parser, never a rollback target, never a prune victim', () => {
    const flat = parseAppSlots(FLAT_OPENCHAMBER_LS.join('\n'))
    expect(flat).toEqual([])
    expect(pickRollbackTarget(flat, '2.3.3')).toBeUndefined()
    expect(pruneVictims(flat, '2.3.3')).toEqual([])
  })

  it('the push script lands the new version in its own slot beside a flat tree: only the target version prefix is written, the flat tree is never named', () => {
    const script = buildAppPushScript('2.11.0', 'ZGVhZGJlZWY=')
    // The versioned prefix (what makes the 0.13+ layout) plus the parent
    // creation that is a no-op on a peer where `openchamber/` already exists
    // as the flat tree.
    expect(script).toContain('P="$HOME/.ocrc/remote/openchamber/2.11.0"')
    expect(script).toContain('mkdir -p "$R/openchamber"')
    // The flat generation is never named: the script's only deletions are its
    // own staging area and this version's repair backup (same-version re-push).
    expect(script).not.toContain('openchamber/lib')
    const rms = script.split('\n').filter((l) => l.includes('rm -rf'))
    expect(rms.every((l) => l.includes('"$S"') || l.includes('"$P.ocrc-bak"'))).toBe(true)
  })

  it('plan over a 0.12 flat install says the stale engine record is superseded, and the versioned probe cannot see the flat tree', async () => {
    const { m, store, id } = tempManager('2.3.3')
    store.update(id, { engineVersion: '2.2.4' }) // the 0.12-era deployment record
    world.engineProbe = '$HOME/.ocrc/remote/engine/opencode\topencode v1.18.32\n' // a v1-only peer (the realistic flat-era shape)
    world.slots = [...FLAT_OPENCHAMBER_LS]
    try {
      const derived = resolveEnginePinWithSource().version
      expect(derived).not.toBe('2.2.4') // precondition: the old record really deviates from today's derivation
      const p = await m.plan(id)
      expect(p.reachable).toBe(true)
      // Layout gap made visible: the flat tree holds 2.3.3, but the probe asks
      // the versioned path openchamber/2.3.3/… — MISSING even though the peer
      // "has" the pinned version in flat form.
      expect(p.app).toBeUndefined()
      // The record supersession is announced before anything is pushed
      // (the plan-level half of "derivation wins; the record is written back").
      const install = p.actions.find((a) => a.includes('install the pinned OpenCode'))
      expect(install, p.actions.join('\n')).toBeTruthy()
      expect(install).toContain('the previous deployment record 2.2.4 will be superseded and written back')
    } finally { m.dispose() }
  })

  it('drive: upgrading a 0.12 flat install migrates the pin and the engine record into the per-version layout; the sweep deletes only version slots', async () => {
    const { m, store, id } = tempManager('2.3.3')
    store.update(id, { engineVersion: '2.2.4' }) // the 0.12-era deployment record
    world.slots = [...FLAT_OPENCHAMBER_LS]
    // world.health stays '000' → the instance was offline, so the upgrade
    // pushes and sweeps without a restart.
    try {
      const r = await m.upgrade(id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      // (a) The record now names a per-version slot; the push (script asserted
      // above) landed the new tree at openchamber/2.11.0 beside the flat tree.
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      // (d) The engine record migrated with the upgrade: the stale 0.12-era
      // record 2.2.4 is superseded by the channel follow (max(2.2.4, 2.6.4))
      // and apply writes the actually deployed version back into the record.
      expect(store.get(id)?.engineVersion).toBe('2.6.4')
      // (b) The default sweep ran — and found no version-shaped victims: the
      // flat entries are not slots, so nothing was deleted and the flat tree
      // is still exactly where it was.
      expect(r.detail).toContain('sweep')
      expect(world.slots).toEqual(FLAT_OPENCHAMBER_LS)
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
    } finally { m.dispose() }
  })

  it('drive: --keep-old retains the boundary-era version slot (and the flat residue) for rollback', async () => {
    const { m, store, id, localPort } = tempManager('2.5.3')
    // A peer that already crossed the boundary once: flat residue plus the
    // 0.13+ slot the previous upgrade created.
    world.slots = [...FLAT_OPENCHAMBER_LS, '2.5.3']
    world.appVersions.set('2.5.3', '2.5.3')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // online before the upgrade
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.upgrade(id, { to: '2.11.0', keepOld: true })
      expect(r.ok, r.detail).toBe(true)
      expect(r.detail).toContain('--keep-old')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      // (c) The old version slot is kept (rollback/prune stay available) and
      // the flat residue is untouched: not a single rm was sent.
      expect(world.slots).toEqual([...FLAT_OPENCHAMBER_LS, '2.5.3'])
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
    } finally { m.dispose() }
  })

  it('drive: the default sweep after a successful upgrade removes the boundary-era slot but never the flat residue', async () => {
    const { m, store, id, localPort } = tempManager('2.5.3')
    world.slots = [...FLAT_OPENCHAMBER_LS, '2.5.3']
    world.appVersions.set('2.5.3', '2.5.3')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200'
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.upgrade(id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      // (b) The old version slot was swept in place once the health check
      // passed; the flat generation is not the sweep's business.
      expect(r.detail).toContain('sweep')
      expect(world.slots).toEqual(FLAT_OPENCHAMBER_LS)
      const rmCmd = world.commands.find((c) => c.includes('rm -rf'))
      expect(rmCmd).toBeDefined()
      expect(rmCmd).toContain('openchamber/2.5.3"')
      expect(rmCmd).not.toContain('openchamber/lib')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })

  /**
   * Contract boundary (stated explicitly): rollback's promised scope is the
   * 0.13+ per-version slot layout — "the highest strictly-older version-shaped
   * slot that probes its own version". A cross-generation rollback from a
   * 0.13+ slot back into a 0.12 flat layout is NOT part of the contract and is
   * deliberately not invented here: the flat tree has no version-shaped name
   * (the slot parser never sees it) and cannot be verified by the probe
   * (buildAppProbeCommand always embeds the version segment), so the
   * verify-then-flip contract cannot consume it. Returning to a flat-era
   * install is a manual matter (reinstall via apply), and this suite asserts
   * only the refusal the code actually promises.
   */
  it('rollback boundary: a 0.12 flat tree is not a rollback target — the contract promises version slots only', async () => {
    const { m, store, id } = tempManager('2.11.0')
    // Post-boundary world after a default-swept upgrade: only the flat residue
    // remains beside the running version; no older version slot exists.
    world.slots = [...FLAT_OPENCHAMBER_LS]
    try {
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.changed).toBe(false)
      expect(rb.detail).toContain('no rollback target')
      // The flat entries are not merely rejected — the slot parser never saw
      // them, so the peer's kept list reports "(empty)".
      expect(rb.detail).toContain('(empty)')
      expect(store.get(id)?.appVersion).toBe('2.11.0') // pin untouched
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
    } finally { m.dispose() }
  })

  it('rollback on the 0.13+ layout beside flat residue: the highest strictly-older slot wins; the flat generation is neither target nor casualty', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = [...FLAT_OPENCHAMBER_LS, '2.5.3', '2.11.0']
    world.appVersions.set('2.5.3', '2.5.3')
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.from).toBe('2.11.0')
      expect(rb.to).toBe('2.5.3')
      expect(store.get(id)?.appVersion).toBe('2.5.3')
      // Rollback deletes nothing: slots and flat residue are all still there,
      // and the offline instance was not restarted (pin flip only).
      expect(world.slots).toEqual([...FLAT_OPENCHAMBER_LS, '2.5.3', '2.11.0'])
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
    } finally { m.dispose() }
  })
})

describe('upgrade health-check failure: the old directory remains and the following rollback succeeds', () => {
  it('when /health never becomes ready after the upgrade restart, the upgrade fails, the old slot stays intact, and rollback flips the pin back', async () => {
    const { m, store, id } = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.appVersions.set('2.5.1', '2.5.1')
    world.health = '200' // online before the upgrade
    world.nextServeHealth = '000' // the new version cannot start: /health stays dead after serve
    try {
      const r = await m.upgrade(id, { to: '2.11.0', healthTimeoutMs: 2_600 })
      expect(r.ok, r.detail).toBe(false)
      expect(r.detail).toContain('health check failed')
      expect(r.detail).toContain('ocrc remote rollback')
      expect(r.detail).toContain('to go back to 2.5.1')
      // The pin already points at the new version (honest about which tree was
      // installed), but no step deleted the old version directory.
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      expect(world.slots).toContain('2.5.1')
      // Not a single rm was sent during the whole upgrade (old-slot deletion can
      // only come from prune; upgrade has none).
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])

      // Then roll back: the instance is no longer running (after the failed
      // health check), and the pin flips back to 2.5.1.
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.from).toBe('2.11.0')
      expect(rb.to).toBe('2.5.1')
      expect(rb.detail).toContain('not running')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      // The slot is still there (rollback does not delete either — the
      // rolled-away 2.11.0 directory is left to prune).
      expect(world.slots).toContain('2.5.1')
    } finally { m.dispose() }
  })
})

describe('rollback refuses a disabled instance even while it is online', () => {
  it('enabled=false refuses even while the remote instance is running: no SSH, no pin change, no stop', async () => {
    world.slots = ['2.3.3', '2.5.1']
    world.appVersions.set('2.3.3', '2.3.3')
    world.appVersions.set('2.5.1', '2.5.1')
    world.health = '200'
    world.nextServeHealth = '200'
    const { m, store, id, localPort } = tempManager('2.5.1')
    try {
      store.update(id, { enabled: false })
      simulator = await startPeerSimulator(localPort, '2.5.1')
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.changed).toBe(false)
      expect(rb.detail).toContain('the instance is disabled')
      expect(rb.detail).toContain('ocrc remote set demo@peer --enabled true')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      expect(world.commands).toEqual([])
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
      expect(m.status(id)?.state).toBe('disabled')
    } finally {
      m.dispose()
    }
  })
})

describe('rollback restores the previous pinned version', () => {
  it('with multiple slots it picks the highest version strictly below the current pin; when not running it only flips the pin without restarting', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.to).toBe('2.5.1')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
    } finally { m.dispose() }
  })

  it('with no older version to roll back to (only the current one remains) it reports a clear error and touches nothing', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.11.0']
    try {
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('no rollback target')
      // user-visible wording no longer uses the internal term "slot"
      expect(rb.detail).toContain('old version directories')
      expect(rb.detail).not.toContain('slot')
      expect(store.get(id)?.appVersion).toBe('2.11.0') // pin untouched
    } finally { m.dispose() }
  })

  it('a kept slot without a detectable CLI (probe MISSING) is rejected as a rollback target and the pin stays put', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0') // 2.5.1 deliberately probes MISSING
    try {
      const rb = await m.rollback(id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('2.5.1')
      expect(rb.detail).toContain('nothing was touched')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })
})

describe('rollback with the instance online: restart plus health check over the full peer simulation', () => {
  it('when online before the rollback, down + up restart from the kept slot and, once the health check passes, report online with the rolled-back version', async () => {
    const { m, store, id, localPort } = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // online
    simulator = await startPeerSimulator(localPort, '2.5.1') // after the restart it self-reports the rolled-back version
    try {
      const rb = await m.rollback(id)
      expect(rb.ok, rb.detail).toBe(true)
      expect(rb.to).toBe('2.5.1')
      expect(store.get(id)?.appVersion).toBe('2.5.1')
      expect(rb.detail).toContain('restart load')
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
      // The health check passed (only with health=200 after serve can the
      // forward probe run and report online).
      expect(world.health).toBe('200')
    } finally { m.dispose() }
  })
})

describe('prune clears kept slots without touching the running version', () => {
  it('--dry-run only reports the list and deletes nothing', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', 'junk-dir']
    try {
      const r = await m.prune(id, { dryRun: true })
      expect(r.ok).toBe(true)
      expect(r.dryRun).toBe(true)
      expect(r.removed).toEqual([])
      // The deletion plan lives in wouldRemove (the popups itemize consent
      // from this field — removed is what WAS deleted, empty on a dry-run).
      expect(r.wouldRemove).toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'])
      expect(r.detail).toContain('2.3.0')
      expect(r.detail).toContain('nothing was deleted')
      expect(world.slots).toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', 'junk-dir'])
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })

  it('a real run removes the old slots and repair backups; the running version, its backup and unrecognized names are all kept', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.5.1', '2.5.1.ocrc-bak', '2.11.0', '2.11.0.ocrc-bak', 'junk-dir']
    try {
      const r = await m.prune(id)
      expect(r.ok, r.detail).toBe(true)
      expect(r.removed).toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'])
      // A real run mirrors the actually-deleted set into wouldRemove.
      expect(r.wouldRemove).toEqual(['2.3.0', '2.5.1', '2.5.1.ocrc-bak'])
      // In the peer world only the running version and its repair backup really
      // remain (plus the non-version-shaped junk).
      expect(world.slots).toEqual(['2.11.0', '2.11.0.ocrc-bak', 'junk-dir'])
      // kept reports the **slot** list (junk-dir is not a slot — parseAppSlots
      // does not recognize it at all, which is exactly how "unrecognized names
      // are never touched" is implemented).
      expect(r.kept).toEqual(['2.11.0', '2.11.0.ocrc-bak'])
      expect(r.detail).toContain('running version 2.11.0 untouched')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      // The rm sent to the peer names only the three removed entries.
      const rmCmd = world.commands.find((c) => c.includes('rm -rf'))
      expect(rmCmd).toBeDefined()
      for (const v of r.removed) expect(rmCmd).toContain(`openchamber/${v}"`)
      expect(rmCmd).not.toContain('openchamber/2.11.0"')
    } finally { m.dispose() }
  })

  it('with no old versions it says so and sends no delete command', async () => {
    const { m, id } = tempManager('2.11.0')
    world.slots = ['2.11.0']
    try {
      const r = await m.prune(id)
      expect(r.ok).toBe(true)
      expect(r.removed).toEqual([])
      expect(r.detail).toContain('no old version directories to clear')
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
    } finally { m.dispose() }
  })

  it('when the peer rm fails it reports the failure honestly and counts the removed entries from the peer receipt', async () => {
    const { m, id } = tempManager('2.11.0')
    world.slots = ['2.3.0', '2.11.0']
    world.pruneRmCode = 1 // the peer's rm -rf failed
    try {
      const r = await m.prune(id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('failed to clear old version directories')
      expect(r.removed).toEqual([]) // the peer sent no pruned lines, so none are counted
    } finally { m.dispose() }
  })
})

describe('upgrade success path and rollback restart failure', () => {
  it('an online upgrade restart that passes the health check reports ok, no rollback hint, the pin on the new version, and the old slots swept automatically', async () => {
    const { m, store, id, localPort } = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // online before the upgrade
    world.nextServeHealth = '200' // the new version starts fine
    simulator = await startPeerSimulator(localPort, '2.11.0') // after the restart it self-reports the new version
    try {
      const r = await m.upgrade(id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(r.detail).not.toContain('rollback')
      expect(r.detail).toContain('sweep')
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
      // Old versions are not kept: once the health check passes the sweep
      // prunes the old slots in place.
      expect(world.slots).toEqual([])
    } finally { m.dispose() }
  })

  it('--keep-old keeps the old version slot explicitly (the exception to the automatic sweep)', async () => {
    const { m, store, id, localPort } = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200'
    world.nextServeHealth = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.upgrade(id, { to: '2.11.0', keepOld: true })
      expect(r.ok, r.detail).toBe(true)
      expect(r.detail).toContain('--keep-old')
      expect(world.slots).toEqual(['2.5.1']) // not a single rm was sent
      expect(world.commands.filter((c) => c.includes('rm -rf'))).toEqual([])
      expect(store.get(id)?.appVersion).toBe('2.11.0')
    } finally { m.dispose() }
  })

  it('an online rollback restart that fails the health check reports the failure honestly and leaves the pin on the rolled-back version', async () => {
    const { m, store, id } = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // online before the rollback
    world.nextServeHealth = '000' // the rolled-back version cannot start either (rare, but report it honestly)
    try {
      const rb = await m.rollback(id, { healthTimeoutMs: 2_600 })
      expect(rb.ok, rb.detail).toBe(false)
      expect(rb.detail).toContain('restart load')
      expect(store.get(id)?.appVersion).toBe('2.5.1') // the pin stays on the rollback target (that is what runs)
    } finally { m.dispose() }
  })
})

describe('adjacent branches: the upgrade gates, the apply reuse path, and probe', () => {
  it('the honest upgrade gates: an illegal target, already-on-target, and an unpublished target all leave the remote machine untouched', async () => {
    const { m, store, id } = tempManager('2.5.1')
    store.update(id, { engineVersion: '2.6.4' }) // the engine already matches → a pure noop (otherwise the engine-only path would trigger)
    world.slots = ['2.5.1']
    try {
      const bad = await m.upgrade(id, { to: 'latest' })
      expect(bad.ok).toBe(false)
      expect(bad.detail).toContain('illegal target version')
      const same = await m.upgrade(id, { to: '2.5.1' })
      expect(same.ok).toBe(true)
      expect(same.changed).toBe(false)
      expect(same.detail).toContain('already on this version')
      world.packAvailable = false
      const noPack = await m.upgrade(id, { to: '2.11.0' })
      expect(noPack.ok).toBe(false)
      expect(noPack.detail).toContain('is not published')
      expect(store.get(id)?.appVersion).toBe('2.5.1') // no gate wrote the pin
    } finally { m.dispose() }
  })

  it('upgrade defaults to the latest channel version (kind=app once the engine matches); engine-only fills in just the engine', async () => {
    const a = tempManager('2.3.3')
    world.slots = ['2.3.3']
    try {
      const r = await a.m.upgrade(a.id) // without --to: latest from the channel
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(a.store.get(a.id)?.appVersion).toBe('2.11.0')
    } finally { a.m.dispose() }

    const b = tempManager('2.11.0')
    b.store.update(b.id, { engineVersion: '2.0.32' }) // the app is already latest, the engine behind
    world.slots = ['2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const r = await b.m.upgrade(b.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(b.store.get(b.id)?.engineVersion).toBe('2.6.4') // only the engine was filled in
    } finally { b.m.dispose() }
  })

  it('when the apply push fails, upgrade reports the failure honestly with changed=false', async () => {
    const { m, store, id } = tempManager('2.5.1')
    world.provisionOk = false
    try {
      const r = await m.upgrade(id, { to: '2.11.0' })
      expect(r.ok).toBe(false)
      expect(r.changed).toBe(false)
      expect(r.detail).toContain('app push failed')
      expect(store.get(id)?.appVersion).toBe('2.11.0') // the pin already flipped (rerunning apply repairs it)
    } finally { m.dispose() }
  })

  it('the apply reuse path writes no bytes when the checks pass; a missing runtime fails explicitly', async () => {
    const a = tempManager('2.11.0', { provision: 'reuse' })
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const r = await a.m.apply(a.id)
      expect(r.ok, r.detail).toBe(true)
      expect(r.detail).toContain('reuse installed')
      expect(a.store.get(a.id)?.engineVersion).toBe('2.6.4') // the engine pin is persisted
    } finally { a.m.dispose() }

    const b = tempManager('2.11.0', { provision: 'reuse' })
    world.runtimeMissing = true
    try {
      const r = await b.m.apply(b.id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('writes no bytes')
    } finally { b.m.dispose() }
  })

  it('apply fires its real sub-step events (onStep): the push path walks probe → runtime → engine → app; reuse walks the three checks and never a probe', async () => {
    // Push path (the plain record, no external pin → the engine really deploys).
    const a = tempManager('2.11.0')
    world.provisionEchoEngine = true
    const pushEvents: Array<[string, string]> = []
    try {
      const r = await a.m.apply(a.id, { onStep: (key, phase) => pushEvents.push([key, phase]) })
      expect(r.ok, r.detail).toBe(true)
      const startedKeys = pushEvents.filter(([, p]) => p === 'start').map(([k]) => k)
      expect(startedKeys).toEqual(['probe', 'runtime', 'engine', 'app'])
      for (const key of startedKeys) {
        expect(pushEvents).toContainEqual([key, 'done'])
      }
      expect(pushEvents.some(([, p]) => p === 'failed')).toBe(false)
    } finally { a.m.dispose() }

    // Reuse-install checks the same three packages — no probe step (nothing
    // probes a pack tier when no bytes are pushed), and every step that starts
    // reaches its verdict.
    const b = tempManager('2.11.0', { provision: 'reuse' })
    world.appVersions.set('2.11.0', '2.11.0')
    const reuseEvents: Array<[string, string]> = []
    try {
      const r = await b.m.apply(b.id, { onStep: (key, phase) => reuseEvents.push([key, phase]) })
      expect(r.ok, r.detail).toBe(true)
      expect(reuseEvents).toEqual([
        ['runtime', 'start'], ['runtime', 'done'],
        ['app', 'start'], ['app', 'done'],
        ['engine', 'start'], ['engine', 'done'],
      ])
    } finally { b.m.dispose() }
  })

  it('probe: the peer /health decides the verdict — when the forward is not owned by this process an online remote is reported honestly (remote:true)', async () => {
    const a = tempManager('2.11.0')
    world.health = '000'
    try {
      const off = await a.m.probe(a.id)
      expect(off.online).toBe(false)
      expect(off.remote).toBeUndefined()
    } finally { a.m.dispose() }
    const b = tempManager('2.11.0')
    world.health = '200'
    try {
      const on = await b.m.probe(b.id)
      expect(on.online).toBe(false)
      expect(on.remote).toBe(true) // the remote is running; only the tunnel is not owned by this process
      expect(on.detail).toContain('the remote instance is online')
    } finally { b.m.dispose() }
  })

  it('up egress-policy alignment: an instance running direct while the policy is relay gets restarted so its env catches up', async () => {
    const { m, store, id, localPort } = tempManager('2.11.0', { egress: 'relay' })
    store.update(id, { proxy: { enabled: true, localPort: 47531, remotePort: 27531, allow: [] } })
    world.slots = ['2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200' // already running
    world.instanceProxy = 'none' // but the instance carries no proxy env
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok, r.detail).toBe(true)
      expect(world.stops).toBe(1) // restarted because the egress policy changed
      expect(world.serveStarts).toBe(1)
      expect(world.health).toBe('200')
    } finally { m.dispose() }
  })

  it('the empty-slot and silent-failure branches of rollback and prune', async () => {
    const a = tempManager('2.11.0')
    world.slots = [] // openchamber/ has no directories yet
    try {
      const rb = await a.m.rollback(a.id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('(empty)')
      const pr = await a.m.prune(a.id)
      expect(pr.ok).toBe(true)
      expect(pr.detail).toContain('(openchamber/ holds only: nothing)')
    } finally { a.m.dispose() }

    const b = tempManager('2.11.0')
    world.slots = ['2.9.9', '2.11.0']
    world.appVersions.set('2.9.9', '') // empty probe output → reported honestly as MISSING
    try {
      const rb = await b.m.rollback(b.id)
      expect(rb.ok).toBe(false)
      expect(rb.detail).toContain('MISSING')
    } finally { b.m.dispose() }

    const c = tempManager('2.11.0')
    world.slots = ['2.5.1', '2.11.0']
    world.pruneRmCode = 1
    world.pruneQuietFail = true // stderr is empty → the reason falls back to stdout
    try {
      const pr = await c.m.prune(c.id)
      expect(pr.ok).toBe(false)
      expect(pr.detail).toContain('failed to clear old version directories')
    } finally { c.m.dispose() }
  })
})

describe('adjacent branches, part two: up reuse alignment, forced apply push, stop that cannot kill', () => {
  it('up reuses without restarting when the egress already matches (both the relay and direct directions)', async () => {
    // Policy relay and the instance carries the proxy env → reuse, no restart.
    const a = tempManager('2.11.0', { egress: 'relay' })
    a.store.update(a.id, { proxy: { enabled: true, localPort: 47541, remotePort: 27541, allow: [] } })
    world.slots = ['2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200'
    world.instanceProxy = 'http://127.0.0.1:27541' // matches the expectation
    simulator = await startPeerSimulator(a.localPort, '2.11.0')
    try {
      const r = await a.m.up(a.id)
      expect(r.ok, r.detail).toBe(true)
      expect(world.stops).toBe(0)
      expect(world.serveStarts).toBe(0)
    } finally { a.m.dispose() }

    // Policy direct while the instance hangs on the forward → the reverse
    // mismatch also restarts.
    const b = tempManager('2.11.0', { egress: 'direct' })
    world.instanceProxy = 'http://127.0.0.1:2711'
    simulator = await startPeerSimulator(b.localPort, '2.11.0')
    try {
      const r = await b.m.up(b.id)
      expect(r.ok, r.detail).toBe(true)
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
    } finally { b.m.dispose() }
  })

  it('up with mismatched egress and a stop that cannot kill reports the failure honestly', async () => {
    const { m, id, localPort } = tempManager('2.11.0', { egress: 'relay' })
    world.health = '200'
    world.instanceProxy = 'none' // inconsistent with the relay policy
    world.stopIgnored = true // /health is still alive after stop
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('instance still responding')
    } finally { m.dispose() }
  })

  it('up refuses with an explanation when the local port is held by a listener without -R', async () => {
    const { m, id, localPort } = tempManager('2.11.0', { egress: 'direct' })
    world.health = '200' // already running (takes the reuse decision, no restart)
    world.instanceProxy = 'none' // consistent with the direct policy → no restart
    world.peerPort = 'closed' // the listener holding the local port has no -R (peer port probe is closed)
    // A listener stands on the local port (the peer simulator is exactly such a
    // listener).
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const r = await m.up(id)
      expect(r.ok).toBe(false)
      expect(r.detail).toContain('no -R egress forward')
    } finally { m.dispose() }
  })

  it('apply with a reuse record plus force takes the push path; the external pin is asserted to stay in place', async () => {
    const { m, store, id } = tempManager('2.11.0', { provision: 'reuse' })
    store.update(id, { enginePath: '/usr/local/bin/opencode', engineVersion: '2.6.4' }) // external pin
    world.appVersions.set('2.11.0', '2.11.0')
    try {
      const r = await m.apply(id, { force: true })
      expect(r.ok, r.detail).toBe(true) // force → skips the reuse check and takes the push path (mocked success)
      // The external pin is asserted to survive the gate unchanged (the engine
      // probe answers with our own path, and it is not written back to the store).
      expect(store.get(id)?.enginePath).toBe('/usr/local/bin/opencode')
    } finally { m.dispose() }
  })

  it('apply: when the record pin disagrees with the derivation, the derivation wins, is installed, and is written back to the record', async () => {
    const { m, store, id } = tempManager('2.11.0')
    store.update(id, { engineVersion: '2.0.0' }) // a stale fact left by the previous deployment (≠ any possible derived value)
    world.provisionEchoEngine = true // emulate "install exactly the requested version"
    const logs: string[] = []
    try {
      const r = await m.apply(id, { onLog: (l) => logs.push(l) })
      expect(r.ok, r.detail).toBe(true)
      const derived = resolveEnginePinWithSource().version // the same chain as apply (the same memo)
      expect(derived).not.toBe('2.0.0') // precondition: record and derivation really disagree
      expect(world.provisionEngineRequests.at(-1)).toBe(derived) // provision receives the derived value, not the record
      expect(store.get(id)?.engineVersion).toBe(derived) // on completion the record is written back with the actually deployed (derived) value
      expect(logs.some((l) => l.includes('previous deployment record was 2.0.0') && l.includes('the derivation wins'))).toBe(true) // the mismatch must be said out loud
    } finally { m.dispose() }
  })

  it('apply: an explicit --engine-version still wins — naming 2.0.30 installs 2.0.30', async () => {
    const { m, store, id } = tempManager('2.11.0')
    store.update(id, { engineVersion: '2.6.6' }) // existing record; the explicit naming overrides both derivation and record
    world.provisionEchoEngine = true
    const logs: string[] = []
    try {
      const r = await m.apply(id, { engineVersion: '2.0.30', onLog: (l) => logs.push(l) })
      expect(r.ok, r.detail).toBe(true)
      expect(world.provisionEngineRequests.at(-1)).toBe('2.0.30')
      expect(store.get(id)?.engineVersion).toBe('2.0.30') // the record follows the actually deployed (named) value
      expect(logs.some((l) => l.includes('2.0.30 (--engine-version explicitly given)'))).toBe(true)
      expect(logs.some((l) => l.includes('the derivation wins'))).toBe(false) // the named scenario has no record-mismatch line
    } finally { m.dispose() }
  })

  it('upgrade falls back to the installed engine pin when the engine channel probe fails (app+engine proceed as usual); when the engine already matches only the app is upgraded', async () => {
    const a = tempManager('2.5.1')
    world.slots = ['2.5.1']
    world.engineLatestError = true
    try {
      const r = await a.m.upgrade(a.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(a.store.get(a.id)?.engineVersion).toBe('2.6.4') // the fallback pin fills in
    } finally { a.m.dispose() }

    const b = tempManager('2.5.1')
    b.store.update(b.id, { engineVersion: '2.6.4' })
    world.slots = ['2.5.1']
    try {
      const r = await b.m.upgrade(b.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true) // kind=app: only the app is upgraded, the engine untouched
      expect(b.store.get(b.id)?.appVersion).toBe('2.11.0')
    } finally { b.m.dispose() }
  })

  it('probe/closeLanPort: an unknown id is refused honestly; probe through this process\'s tunnel reports the measured version', async () => {
    const { m, id, localPort } = tempManager('2.11.0')
    world.health = '200'
    simulator = await startPeerSimulator(localPort, '2.11.0')
    try {
      const ghost = await m.probe('nobody@nowhere')
      expect(ghost.online).toBe(false)
      expect(ghost.detail).toContain('no such instance')
      const cl = await m.closeLanPort('nobody@nowhere')
      expect(cl.ok).toBe(false)
      expect(cl.detail).toContain('no such instance')
      const live = await m.probe(id) // the tunnel is in this process (the simulator) → measured version
      expect(live.online).toBe(true)
      expect(live.version).toBe('2.11.0')
    } finally { m.dispose() }
  })

  it('engine-only upgrade never calls prune and leaves OpenChamber version slots untouched even when keepOld is falsy', async () => {
    // Offline path: old slot stays untouched and no prune rm command runs.
    const offline = tempManager('2.11.0')
    offline.store.update(offline.id, { engineVersion: '2.0.32' })
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    const pruneSpyOff = vi.spyOn(offline.m, 'prune')
    try {
      const r = await offline.m.upgrade(offline.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(r.detail).toContain('OpenChamber unchanged (old version slots untouched)')
      expect(pruneSpyOff).not.toHaveBeenCalled()
      expect(world.slots).toEqual(['2.5.1', '2.11.0'])
      expect(world.commands.some((c) => c.includes('rm -rf -- "'))).toBe(false)
      expect(offline.store.get(offline.id)?.appVersion).toBe('2.11.0')
      expect(offline.store.get(offline.id)?.engineVersion).toBe('2.6.4')
    } finally { pruneSpyOff.mockRestore(); offline.m.dispose() }

    // Online-restart path: restarts to load the engine and still never sweeps slots.
    const online = tempManager('2.11.0')
    online.store.update(online.id, { engineVersion: '2.0.32' })
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    world.health = '200'
    simulator = await startPeerSimulator(online.localPort, '2.11.0')
    const pruneSpyOn = vi.spyOn(online.m, 'prune')
    try {
      const r = await online.m.upgrade(online.id, { to: '2.11.0' })
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(r.detail).toContain('OpenChamber unchanged (old version slots untouched)')
      expect(world.stops).toBe(1)
      expect(world.serveStarts).toBe(1)
      expect(pruneSpyOn).not.toHaveBeenCalled()
      expect(world.slots).toEqual(['2.5.1', '2.11.0'])
      expect(world.commands.some((c) => c.includes('rm -rf -- "'))).toBe(false)
    } finally { pruneSpyOn.mockRestore(); online.m.dispose() }
  })

  it('engineOnly upgrade busts channel caches and refuses with zero writes when channel moved ahead of from or from is malformed', async () => {
    // Channel moved ahead of pinned appVersion: must bust pack cache and refuse before touching OpenChamber.
    const a = tempManager('2.10.0')
    a.store.update(a.id, { engineVersion: '2.0.32' })
    world.packLatestVersion = '2.11.0'
    world.engineLatestVersion = '2.6.4'
    world.slots = ['2.10.0']
    try {
      const moved = await a.m.upgrade(a.id, { engineOnly: true })
      expect(moved.ok).toBe(false)
      expect(moved.changed).toBe(false)
      expect(moved.detail).toContain('OpenChamber channel latest is 2.11.0')
      expect(moved.detail).toContain('pinned to 2.10.0')
      expect(moved.detail).toContain('writing nothing')
      expect(world.packBustCalls).toEqual([{ bust: true }])
      expect(world.provisionEngineRequests).toEqual([])
      expect(a.store.get(a.id)?.appVersion).toBe('2.10.0')
      expect(a.store.get(a.id)?.engineVersion).toBe('2.0.32')
    } finally { a.m.dispose() }

    // Malformed `from` with matching channel string: busts both caches, hits decideUpgrade({ from, to: from }), refuses with zero writes.
    world.packBustCalls = []
    world.engineBustCalls = []
    const b = tempManager('not-a-semver')
    b.store.update(b.id, { engineVersion: '2.0.32' })
    world.packLatestVersion = 'not-a-semver'
    world.engineLatestVersion = '2.6.4'
    try {
      const malformed = await b.m.upgrade(b.id, { engineOnly: true })
      expect(malformed.ok).toBe(false)
      expect(malformed.changed).toBe(false)
      expect(malformed.detail).toBe('illegal target version: not-a-semver (x.y.z expected)')
      expect(world.packBustCalls).toEqual([{ bust: true }])
      expect(world.engineBustCalls).toEqual([{ bust: true }])
      expect(world.provisionEngineRequests).toEqual([])
    } finally { b.m.dispose() }
  })

  it('engineOnly upgrade refuses store-pin noop, missing engineVersion, and incompatible to/keepOld options with zero writes', async () => {
    // Store pin already equals channel latest: must refuse explicitly rather than silent ok:true.
    const a = tempManager('2.11.0')
    a.store.update(a.id, { engineVersion: '2.6.4' })
    world.packLatestVersion = '2.11.0'
    world.engineLatestVersion = '2.6.4'
    try {
      const pinMatch = await a.m.upgrade(a.id, { engineOnly: true })
      expect(pinMatch.ok).toBe(false)
      expect(pinMatch.changed).toBe(false)
      expect(pinMatch.detail).toContain('OpenCode is already at channel latest (2.6.4) per the store pin (2.6.4)')
      expect(pinMatch.detail).toContain('Check updates')
      expect(world.provisionEngineRequests).toEqual([])
    } finally { a.m.dispose() }

    // Missing instance.engineVersion, explicit to, or keepOld: all refuse with zero writes.
    const b = tempManager('2.11.0')
    world.packLatestVersion = '2.11.0'
    world.engineLatestVersion = '2.6.4'
    world.packBustCalls = []
    world.engineBustCalls = []
    try {
      const missingPin = await b.m.upgrade(b.id, { engineOnly: true })
      expect(missingPin.ok).toBe(false)
      expect(missingPin.changed).toBe(false)
      expect(missingPin.detail).toContain('not recorded in the store pin')
      expect(missingPin.detail).toContain('writing nothing')

      const withTo = await b.m.upgrade(b.id, { engineOnly: true, to: '2.11.0' })
      expect(withTo.ok).toBe(false)
      expect(withTo.changed).toBe(false)
      expect(withTo.detail).toContain('cannot be combined with an explicit target version')

      const withKeepOld = await b.m.upgrade(b.id, { engineOnly: true, keepOld: true })
      expect(withKeepOld.ok).toBe(false)
      expect(withKeepOld.changed).toBe(false)
      expect(withKeepOld.detail).toContain('cannot be combined with keepOld')

      expect(world.provisionEngineRequests).toEqual([])
    } finally { b.m.dispose() }
  })

  it('engineOnly upgrade succeeds when channel matches appVersion and engine pin lags, leaving appVersion and slots untouched', async () => {
    const { m, store, id } = tempManager('2.11.0')
    store.update(id, { engineVersion: '2.0.27' })
    world.packLatestVersion = '2.11.0'
    world.engineLatestVersion = '2.6.4'
    world.provisionEchoEngine = true
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    const pruneSpy = vi.spyOn(m, 'prune')
    try {
      const r = await m.upgrade(id, { engineOnly: true })
      expect(r.ok, r.detail).toBe(true)
      expect(r.changed).toBe(true)
      expect(r.from).toBe('2.11.0')
      expect(r.to).toBe('2.11.0')
      expect(r.detail).toContain('OpenChamber unchanged (old version slots untouched)')
      expect(world.packBustCalls).toEqual([{ bust: true }])
      expect(world.engineBustCalls).toEqual([{ bust: true }])
      expect(world.provisionEngineRequests).toEqual(['2.6.4'])
      expect(pruneSpy).not.toHaveBeenCalled()
      expect(store.get(id)?.appVersion).toBe('2.11.0')
      expect(store.get(id)?.engineVersion).toBe('2.6.4')
      expect(world.slots).toEqual(['2.5.1', '2.11.0'])
    } finally { pruneSpy.mockRestore(); m.dispose() }
  })
})

describe('CLI subcommands over the same ssh world, offline path', () => {
  let cliHome = ''
  let savedOcrcHome: string | undefined
  let logs: string[] = []
  let errors: string[] = []
  let origLog: typeof console.log
  let origError: typeof console.error

  beforeEach(() => {
    cliHome = mkdtempSync(join(tmpdir(), 'ocrc-rollback-cli-'))
    savedOcrcHome = process.env.OCRC_HOME
    process.env.OCRC_HOME = cliHome
    origLog = console.log
    origError = console.error
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }
  })

  afterEach(() => {
    console.log = origLog
    console.error = origError
    process.env.OCRC_HOME = savedOcrcHome
    process.exitCode = 0
    rmSync(cliHome, { recursive: true, force: true })
  })

  /** Register a peer in the OCRC_HOME the CLI reads (the same ssh mock as the simulated world). */
  async function registerPeer(appVersion: string) {
    const { createRemoteInstancesStore, remoteInstancesPath } = await import('../../src/core/remote-instances.js')
    const { ocrcHome } = await import('../../src/utils/paths.js')
    const s = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    const rec = s.upsert({ host: 'peer', user: 'demo', egress: 'direct', appVersion, instancePort: 26201, localPort: 46501 })
    s.flush()
    return rec.id
  }

  it('prune: --dry-run rehearses only; a real run reports OK; a peer failure reports FAIL with exitCode=1', async () => {
    const { main } = await import('../../src/cli/remote.js')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.11.0', '2.11.0')
    const id = await registerPeer('2.11.0')
    await main(['prune', id, '--dry-run'])
    expect(logs.join('\n')).toContain('dry run prune')
    expect(logs.join('\n')).toContain('would delete 2.5.1')
    expect(world.slots).toEqual(['2.5.1', '2.11.0'])
    logs = []
    await main(['prune', id])
    expect(logs.join('\n')).toContain('OK')
    expect(world.slots).toEqual(['2.11.0'])
    // Peer rm failure: the CLI reports FAIL honestly (failure is exitCode; the
    // process exits naturally).
    logs = []
    world.slots = ['2.3.0', '2.11.0']
    world.pruneRmCode = 1
    await main(['prune', id])
    expect(logs.join('\n')).toContain('FAIL')
    expect(process.exitCode).toBe(1)
  })

  it('rollback: an offline rollback reports OK (success sets no failure code)', async () => {
    const { main } = await import('../../src/cli/remote.js')
    world.slots = ['2.5.1', '2.11.0']
    world.appVersions.set('2.5.1', '2.5.1')
    world.health = '000' // not running
    const id = await registerPeer('2.11.0')
    await main(['rollback', id])
    expect(logs.join('\n')).toContain('OK')
    expect(logs.join('\n')).toContain('not running')
    expect(process.exitCode).not.toBe(1) // success sets no failure code
  })

  it('rollback: no old version reports FAIL with exitCode=1 (the process exits naturally, no process.exit)', async () => {
    const { main } = await import('../../src/cli/remote.js')
    world.slots = ['2.5.1'] // only the current version remains
    const id = await registerPeer('2.5.1')
    await main(['rollback', id])
    expect(logs.join('\n')).toContain('FAIL')
    expect(logs.join('\n')).toContain('no rollback target')
    expect(logs.join('\n')).toContain('old version directories')
    expect(logs.join('\n')).not.toContain('slot')
    expect(process.exitCode).toBe(1)
  })
})
