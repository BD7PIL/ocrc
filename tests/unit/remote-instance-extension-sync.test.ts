import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Extension sync bridge tests: the real manager against an intercepted ssh/tar
 * seam. The mocked remote answers from the same script shapes the builders
 * produce (login + guest API requests + read-back), so the manager's parsing,
 * ordering, grant union and failure mapping are exercised end to end.
 */

interface InstallRequest {
  tag: string
  method: string
  urlPath: string
  body: string
  code: number
}

const peer = vi.hoisted(() => ({
  localDir: '',
  home: '/home/demo',
  homeFail: false,
  listGuests: [] as Array<Record<string, unknown>>,
  remoteGuests: [] as Array<Record<string, unknown>>,
  readbackGuests: undefined as Array<Record<string, unknown>> | undefined,
  localVersions: {} as Record<string, string>,
  localGrants: {} as Record<string, string[]>,
  listOverride: undefined as undefined | ((script: string) => { code: number | null; stdout: string; stderr: string }),
  installOverride: undefined as undefined | ((script: string) => { code: number | null; stdout: string; stderr: string }),
  responseFor: undefined as undefined | ((step: { tag: string; method: string; urlPath: string; body: string }) => { code: number; body?: unknown } | undefined),
  postInstall: undefined as undefined | ((guest: Record<string, unknown>, id: string) => void),
  pushOverride: undefined as undefined | ((id: string) => { code: number | null; stdout: string; stderr: string }),
  /** Per-extension byte count the mocked tar push reports via onProgress (the
   *  accumulation test drives this instead of a real tar stream). */
  pushProgress: {} as Record<string, number>,
  calls: {
    sshRun: [] as string[],
    stdin: [] as Array<{ script: string; payload: string }>,
    tar: [] as Array<{ id: string; dir: string; script: string; opts: unknown }>,
  },
  requests: [] as InstallRequest[],
}))

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function parseInstallSteps(script: string): Array<{ tag: string; method: string; urlPath: string; body: string }> {
  const bodies: string[] = []
  const methods: string[] = []
  const urls: string[] = []
  const tags: string[] = []
  for (const line of script.split('\n')) {
    const body = /^  printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d > "\$B"$/.exec(line)
    if (body) bodies.push(body[1])
    const curl = /^  CODE=\$\(curl -sS .* -X (POST|PUT) "http:\/\/127\.0\.0\.1:\d+([^"]+)" /.exec(line)
    if (curl) {
      methods.push(curl[1])
      urls.push(curl[2])
    }
    const tag = /echo "OCRC_RESP (\S+) \$CODE/.exec(line)
    if (tag) tags.push(tag[1])
  }
  return tags.map((entry, i) => ({
    tag: entry,
    method: methods[i] ?? '',
    urlPath: urls[i] ?? '',
    body: Buffer.from(bodies[i] ?? '', 'base64').toString('utf8'),
  }))
}

function guestDoc(guests: Array<Record<string, unknown>>): string {
  return `OCRC_LOGIN 200\nOCRC_GUESTS 200\nOCRC_GUESTS_BEGIN\n${b64(JSON.stringify({ guests }))}\nOCRC_GUESTS_END\n`
}

function defaultInstall(script: string): { code: number; stdout: string; stderr: string } {
  const steps = parseInstallSteps(script)
  const out: string[] = ['OCRC_LOGIN 200']
  for (const step of steps) {
    const [kind, id] = step.tag.split(':')
    const decision = peer.responseFor?.(step)
    const code = decision?.code ?? (kind === 'install' ? 201 : 200)
    if (code === 200 || code === 201) {
      if (kind === 'install') {
        const body = JSON.parse(step.body) as { path: string }
        const existing = peer.remoteGuests.find((guest) => guest.id === id)
        const existingCaps = (existing?.capabilities ?? {}) as { requested?: string[]; granted?: string[] }
        const guest: Record<string, unknown> = {
          id,
          name: id,
          version: peer.localVersions[id] ?? '0.0.0',
          path: body.path,
          enabled: true,
          capabilities: {
            requested: existingCaps.requested ?? (peer.localGrants[id] ?? []),
            granted: [...(existingCaps.granted ?? [])],
          },
        }
        peer.postInstall?.(guest, id)
        peer.remoteGuests = peer.remoteGuests.filter((candidate) => candidate.id !== id)
        peer.remoteGuests.push(guest)
      } else if (kind === 'caps') {
        const body = JSON.parse(step.body) as { granted: string[] }
        const guest = peer.remoteGuests.find((candidate) => candidate.id === id)
        if (guest) {
          const caps = (guest.capabilities ?? {}) as Record<string, unknown>
          guest.capabilities = { ...caps, granted: body.granted }
        }
      }
    }
    peer.requests.push({ tag: step.tag, method: step.method, urlPath: step.urlPath, body: step.body, code })
    out.push(`OCRC_RESP ${step.tag} ${code} ${b64(JSON.stringify(decision?.body ?? { ok: code < 400 }))}`)
  }
  const readback = peer.readbackGuests ?? peer.remoteGuests
  out.push('OCRC_GUESTS 200', 'OCRC_GUESTS_BEGIN', b64(JSON.stringify({ guests: readback })), 'OCRC_GUESTS_END')
  return { code: 0, stdout: out.join('\n') + '\n', stderr: '' }
}

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => {
      peer.calls.sshRun.push(command)
      if (command.includes('$HOME')) {
        if (peer.homeFail) return { code: 1, stdout: '', stderr: 'cannot resolve home\n' }
        return { code: 0, stdout: peer.home, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    sshRunWithStdin: async (_target: unknown, _command: string, input: string | Buffer) => {
      const payload = typeof input === 'string' ? input : input.toString('utf8')
      const script = Buffer.from(payload, 'base64').toString('utf8')
      peer.calls.stdin.push({ script, payload })
      if (script.includes('OCRC_RESP')) {
        if (peer.installOverride) return peer.installOverride(script)
        return defaultInstall(script)
      }
      if (peer.listOverride) return peer.listOverride(script)
      return { code: 0, stdout: guestDoc(peer.listGuests), stderr: '' }
    },
    pipeTarOverSsh: async (_target: unknown, dir: string, script: string, _timeoutMs?: number, opts?: unknown) => {
      const id = /D="\$HOME\/\.ocrc\/extensions\/([^"]+)"/.exec(script)?.[1] ?? ''
      peer.calls.tar.push({ id, dir, script, opts })
      const progress = (opts as { onProgress?: (sent: number) => void } | undefined)?.onProgress
      if (peer.pushProgress[id] !== undefined) progress?.(peer.pushProgress[id])
      if (peer.pushOverride) return peer.pushOverride(id)
      return { code: 0, stdout: 'OCRC_EXT_PUSHED\n', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

const PASSWORD = 'pw-secret-123'
const LOGIN_B64 = b64(JSON.stringify({ password: PASSWORD }))

let root = ''

function writeLocalRegistry(exts: Array<{ id: string; version?: string; grants?: string[]; pkgName?: string }>): void {
  mkdirSync(peer.localDir, { recursive: true })
  const paths: string[] = []
  const installedIds: Record<string, string> = {}
  const capabilityGrants: Record<string, string[]> = {}
  for (const ext of exts) {
    const version = ext.version ?? '1.6.0'
    const dir = join(peer.localDir, 'extensions', ext.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: ext.pkgName ?? ext.id,
      version,
      openchamber: { contributes: { panel: { id: ext.id, name: ext.pkgName ?? ext.id } } },
    }))
    paths.push(dir)
    installedIds[dir] = ext.id
    if (ext.grants !== undefined) capabilityGrants[ext.id] = ext.grants
    peer.localVersions[ext.id] = version
    peer.localGrants[ext.id] = ext.grants ?? []
  }
  writeFileSync(join(peer.localDir, 'extensions.json'), JSON.stringify({ paths, installedIds, capabilityGrants }))
}

function setRemote(guests: Array<Record<string, unknown>>): void {
  peer.listGuests = guests.map((guest) => ({ ...guest }))
  peer.remoteGuests = guests.map((guest) => ({ ...guest }))
}

function manager(over: Record<string, unknown> = {}, opts: { noPassword?: boolean } = {}) {
  const store = createRemoteInstancesStore(join(root, 'remote-instances.json'), { flushOnExit: false })
  const instance = createRemoteInstanceManager({ store, localOpenchamberDir: peer.localDir })
  store.upsert({
    host: 'peer', user: 'demo', uiPassword: PASSWORD, instancePort: 2610,
    egress: 'direct', provision: 'reuse', appVersion: '2.3.3',
    enginePath: '/home/demo/.ocrc/remote/engine/opencode', ...over,
  })
  if (opts.noPassword) store.update('demo@peer', { uiPassword: undefined })
  return { m: instance, id: 'demo@peer' }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ocrc-extsync-'))
  peer.localDir = join(root, '.config', 'openchamber')
  mkdirSync(peer.localDir, { recursive: true })
  peer.home = '/home/demo'
  peer.homeFail = false
  peer.listGuests = []
  peer.remoteGuests = []
  peer.readbackGuests = undefined
  peer.localVersions = {}
  peer.localGrants = {}
  peer.listOverride = undefined
  peer.installOverride = undefined
  peer.responseFor = undefined
  peer.postInstall = undefined
  peer.pushOverride = undefined
  peer.pushProgress = {}
  peer.calls.sshRun = []
  peer.calls.stdin = []
  peer.calls.tar = []
  peer.requests = []
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('extensionsList', () => {
  it('merges local registry + remote guests (nested capabilities.granted); scripts carry loginB64, never plaintext password', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'], pkgName: 'Resource Monitor' }, { id: 'ocrc', version: '0.27.4', grants: ['service'] }])
    setRemote([{
      id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }, { id: 'remote-only', version: '9.9.9', enabled: true }])
    const { m, id } = manager()
    const out = await m.extensionsList(id)
    expect(out.ok).toBe(true)
    expect(out.detail).toBe('2 local extension(s), 2 on the remote')
    const rm = out.entries.find((e) => e.id === 'resource-monitor')!
    expect(rm).toMatchObject({ state: 'installed', remoteGrants: ['service'], disabled: false, defaultSelected: true })
    const ocrc = out.entries.find((e) => e.id === 'ocrc')!
    expect(ocrc).toMatchObject({ state: 'absent', remoteGrants: [], defaultSelected: false })
    expect(peer.calls.stdin).toHaveLength(1)
    expect(peer.calls.sshRun).toHaveLength(0)
    expect(peer.calls.stdin[0].script).toContain(LOGIN_B64)
    expect(peer.calls.stdin[0].script).not.toContain(PASSWORD)
  })

  it('no UI password → ok:false, zero ssh, every entry unknown', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    const { m, id } = manager({}, { noPassword: true })
    const out = await m.extensionsList(id)
    expect(out.ok).toBe(false)
    expect(out.detail).toContain('no UI password')
    expect(out.entries.every((e) => e.state === 'unknown')).toBe(true)
    expect(peer.calls.stdin).toHaveLength(0)
    expect(peer.calls.sshRun).toHaveLength(0)
  })

  it('maps every A1 failure to an honest detail and unknown entries (never absent)', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0' }])
    const cases: Array<{ override: () => { code: number | null; stdout: string; stderr: string }; expect: string }> = [
      { override: () => ({ code: 0, stdout: 'OCRC_CURL_FAIL login 7\n', stderr: '' }), expect: 'did not answer on 127.0.0.1:2610' },
      { override: () => ({ code: 127, stdout: '', stderr: 'sh: 1: curl: not found\n' }), expect: 'curl is missing on the remote machine' },
      { override: () => ({ code: 0, stdout: '', stderr: 'sh: curl: not found\n' }), expect: 'curl is missing on the remote machine' },
      { override: () => ({ code: 0, stdout: 'OCRC_LOGIN 401\n', stderr: '' }), expect: 'login to the remote OpenChamber failed (HTTP 401)' },
      { override: () => ({ code: 0, stdout: 'OCRC_LOGIN 200\nOCRC_GUESTS 404\n', stderr: '' }), expect: 'may predate the guest extension API (HTTP 404 on /api/guests)' },
      { override: () => ({ code: 0, stdout: 'OCRC_LOGIN 200\nOCRC_GUESTS 500\n', stderr: '' }), expect: 'guest API read failed (HTTP 500)' },
      { override: () => ({ code: 0, stdout: `OCRC_LOGIN 200\nOCRC_GUESTS 200\nOCRC_GUESTS_BEGIN\n${b64('not-json')}\nOCRC_GUESTS_END\n`, stderr: '' }), expect: 'guest API returned an unexpected document' },
    ]
    for (const testCase of cases) {
      peer.calls.stdin = []
      peer.listOverride = testCase.override
      const out = await manager().m.extensionsList('demo@peer')
      expect(out.ok).toBe(false)
      expect(out.detail).toContain(testCase.expect)
      expect(out.entries).toHaveLength(1)
      expect(out.entries[0].state).toBe('unknown')
    }
  })
})

describe('syncExtensions', () => {
  it('byte progress accumulates across extension pushes (never resets per extension)', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0' }, { id: 'ocrc', version: '0.27.4' }])
    setRemote([]) // both absent on the remote → both push
    peer.pushProgress = { 'resource-monitor': 500, ocrc: 700 }
    const { m, id } = manager()
    const seen: number[] = []
    const out = await m.syncExtensions(id, { ids: ['resource-monitor', 'ocrc'], onProgress: (sent) => seen.push(sent) })
    expect(out.ok).toBe(true)
    expect(peer.calls.tar).toHaveLength(2)
    // Per-push callbacks restart at 0 internally; the job-facing hook must be
    // cumulative across the whole job (one open progress segment): 500, then
    // 500 + 700 = 1200 — not 500 again.
    expect(seen).toEqual([500, 1200])
  })

  it('default flow installs without grants (carryGrants defaults to false): A1 → tar(exclude .git) → A2 install only → readback', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'], pkgName: 'Resource Monitor' }, { id: 'ocrc', version: '0.27.4', grants: ['service'] }])
    const logs: string[] = []
    const { m, id } = manager()
    const out = await m.syncExtensions(id, { onLog: (line) => logs.push(line) })
    expect(out.ok).toBe(true)
    expect(out.results).toEqual([{ id: 'resource-monitor', version: '1.6.0', action: 'installed' }])
    expect(out.detail).toBe('sync-extensions: 1 installed')
    // A1 once + A2 once; HOME fetched via sshRun; tar pushed with exclude ['.git'].
    expect(peer.calls.stdin).toHaveLength(2)
    expect(peer.calls.sshRun).toEqual(['printf %s "$HOME"'])
    expect(peer.calls.tar).toHaveLength(1)
    expect(peer.calls.tar[0].id).toBe('resource-monitor')
    expect(peer.calls.tar[0].opts).toEqual({ exclude: ['.git'] })
    expect(peer.calls.tar[0].dir).toBe(join(peer.localDir, 'extensions', 'resource-monitor'))
    // A2 carries install:resource-monitor only — no caps step under the default.
    expect(peer.requests.map((r) => r.tag)).toEqual(['install:resource-monitor'])
    expect(peer.requests[0]).toMatchObject({ method: 'POST', urlPath: '/api/guests' })
    expect(JSON.parse(peer.requests[0].body)).toEqual({ path: '/home/demo/.ocrc/extensions/resource-monitor', replace: true })
    for (const call of peer.calls.stdin) {
      expect(call.script).toContain(LOGIN_B64)
      expect(call.script).not.toContain(PASSWORD)
    }
    expect(logs).toContain('$ sync-extensions resource-monitor')
    expect(logs).toContain('extension pushed: resource-monitor@1.6.0')
    expect(logs).toContain('installed resource-monitor v1.6.0')
    expect(logs.some((line) => line.includes('granted:'))).toBe(false)
    expect(out.notes).toEqual([])
  })

  it('carryGrants:true generates the caps step with the approved grants', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    const logs: string[] = []
    const { m, id } = manager()
    const out = await m.syncExtensions(id, { ids: ['resource-monitor'], carryGrants: true, onLog: (line) => logs.push(line) })
    expect(out.ok).toBe(true)
    expect(peer.requests.map((r) => r.tag)).toEqual(['install:resource-monitor', 'caps:resource-monitor'])
    expect(peer.requests[1]).toMatchObject({ method: 'PUT', urlPath: '/api/guests/resource-monitor/capabilities' })
    expect(JSON.parse(peer.requests[1].body)).toEqual({ granted: ['service'] })
    expect(logs).toContain('granted: service')
    const guest = peer.remoteGuests.find((g) => g.id === 'resource-monitor') as { capabilities: { granted: string[] } }
    expect(guest.capabilities.granted).toEqual(['service'])
  })

  it('keeps remote-only grants on update (union) and filters to requested capabilities', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    setRemote([{
      id: 'resource-monitor', version: '1.5.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service', 'sessions'], granted: ['sessions'] },
    }])
    const out = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(out.ok).toBe(true)
    expect(out.results[0]).toMatchObject({ action: 'updated' })
    expect(out.detail).toBe('sync-extensions: 1 updated')
    const caps = peer.requests.find((r) => r.tag === 'caps:resource-monitor')!
    expect(JSON.parse(caps.body).granted.sort()).toEqual(['service', 'sessions'])
    const guest = peer.remoteGuests.find((g) => g.id === 'resource-monitor') as { capabilities: { granted: string[] } }
    expect(guest.capabilities.granted.sort()).toEqual(['service', 'sessions'])
  })

  it('local grants=[] + remote already granted service stays unchanged (no caps, no push), and a requested-filtered empty union sends no empty PUT', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: [] }])
    setRemote([{
      id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }])
    const unchanged = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(unchanged.ok).toBe(true)
    expect(unchanged.results[0].action).toBe('unchanged')
    expect(peer.calls.tar).toHaveLength(0)
    expect(peer.requests).toHaveLength(0)

    // Version differs + the old guest's requested list does not include its
    // granted capability → the union filters to empty: no caps step at all
    // (never a PUT with an empty granted array); read-back still sees service.
    peer.calls.stdin = []
    peer.calls.tar = []
    peer.requests = []
    setRemote([{
      id: 'resource-monitor', version: '1.5.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['sessions'], granted: ['service'] },
    }])
    const filtered = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(filtered.ok).toBe(true)
    expect(filtered.results[0].action).toBe('updated')
    expect(peer.requests.map((r) => r.tag)).toEqual(['install:resource-monitor'])
    const guest = peer.remoteGuests.find((g) => g.id === 'resource-monitor') as { capabilities: { granted: string[] } }
    expect(guest.capabilities.granted).toEqual(['service'])
  })

  it('same version + same path + same grants → unchanged without any push; disabled adds a note', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    setRemote([{
      id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }])
    const first = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(first.detail).toBe('sync-extensions: 1 unchanged')
    expect(peer.calls.tar).toHaveLength(0)
    expect(peer.requests).toHaveLength(0)

    setRemote([{
      id: 'resource-monitor', version: '1.6.0', enabled: false, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }])
    const disabled = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(disabled.ok).toBe(true)
    expect(disabled.results[0].action).toBe('unchanged')
    expect(disabled.results[0].detail).toContain('remote guest is disabled')
    expect(disabled.notes).toContain('remote guest is disabled — enable it in the remote OpenChamber UI')
    expect(peer.calls.tar).toHaveLength(0)
  })

  it('dry-run maps absent / same / differs / path change / missing grants and writes nothing', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }, { id: 'ocrc', version: '0.27.4', grants: ['service'] }])
    setRemote([{
      id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }])
    const first = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor', 'ocrc'], carryGrants: true, dryRun: true })
    expect(first.ok).toBe(true)
    expect(first.detail).toBe('dry run: resource-monitor unchanged; ocrc would install v0.27.4')
    expect(first.results.map((r) => r.action)).toEqual(['unchanged', 'dry-run'])
    expect(peer.calls.tar).toHaveLength(0)
    expect(peer.calls.stdin).toHaveLength(1)

    setRemote([{
      id: 'resource-monitor', version: '1.5.0', enabled: true, path: '/old/path',
      capabilities: { requested: ['service'], granted: [] },
    }])
    const second = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true, dryRun: true })
    expect(second.results[0].action).toBe('dry-run')
    expect(second.results[0].detail).toContain('would update v1.5.0 -> v1.6.0')
    expect(second.results[0].detail).toContain('would install to /home/demo/.ocrc/extensions/resource-monitor')
    expect(second.results[0].detail).toContain('would grant service')
    expect(second.ok).toBe(true)
    expect(peer.calls.tar).toHaveLength(0)

    // Default carryGrants=false never advertises grants.
    const third = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], dryRun: true })
    expect(third.results[0].detail).not.toContain('would grant')
  })

  it('early returns: unknown/illegal ids, empty ids, default selection empty (ocrc only), no UI password — all zero ssh', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    const unknown = await manager().m.syncExtensions('demo@peer', { ids: ['missing'] })
    expect(unknown).toMatchObject({ ok: false, detail: 'unknown extension ids: missing', results: [], notes: [] })
    const illegal = await manager().m.syncExtensions('demo@peer', { ids: ['../evil'] })
    expect(illegal.ok).toBe(false)
    expect(illegal.detail).toContain('unknown extension ids: ../evil')
    const empty = await manager().m.syncExtensions('demo@peer', { ids: [] })
    expect(empty).toMatchObject({ ok: false, detail: 'no extensions selected', results: [] })
    expect(peer.calls.stdin).toHaveLength(0)
    expect(peer.calls.sshRun).toHaveLength(0)

    writeLocalRegistry([{ id: 'ocrc', version: '0.27.4', grants: ['service'] }])
    const none = await manager().m.syncExtensions('demo@peer')
    expect(none.ok).toBe(true)
    expect(none.detail).toBe('nothing to sync: no default-selected local extension (ocrc is skipped unless named with --only)')
    expect(none.results).toEqual([])
    expect(peer.calls.stdin).toHaveLength(0)

    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    for (const dryRun of [false, true]) {
      const noPw = await manager({}, { noPassword: true }).m.syncExtensions('demo@peer', { ids: ['resource-monitor'], dryRun })
      expect(noPw.ok).toBe(false)
      expect(noPw.detail).toContain('no UI password')
      expect(noPw.results).toEqual([])
    }
    expect(peer.calls.stdin).toHaveLength(0)
  })

  it('A1 failure and HOME failure write nothing and mark every selected result skipped', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    peer.listOverride = () => ({ code: 0, stdout: 'OCRC_LOGIN 401\n', stderr: '' })
    const failed = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'] })
    expect(failed.ok).toBe(false)
    expect(failed.detail).toContain('login to the remote OpenChamber failed (HTTP 401)')
    expect(failed.results).toEqual([{ id: 'resource-monitor', version: '1.6.0', action: 'skipped', detail: 'remote state unreadable' }])
    expect(peer.calls.tar).toHaveLength(0)
    expect(peer.calls.stdin).toHaveLength(1)

    peer.listOverride = undefined
    peer.homeFail = true
    peer.calls.stdin = []
    const noHome = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'] })
    expect(noHome.ok).toBe(false)
    expect(noHome.detail).toContain('failed to read the remote home directory')
    expect(noHome.results[0]).toMatchObject({ action: 'skipped', detail: 'remote home unreadable' })
    expect(peer.calls.tar).toHaveLength(0)
    expect(peer.calls.stdin).toHaveLength(1)
  })

  it('a push failure still installs what was pushed before it, marks the rest skipped and returns ok:false', async () => {
    writeLocalRegistry([
      { id: 'ext-a', version: '1.0.0' },
      { id: 'ext-b', version: '2.0.0' },
      { id: 'ext-c', version: '3.0.0' },
    ])
    peer.pushOverride = (extId) => extId === 'ext-b'
      ? { code: 1, stdout: '', stderr: 'tar: disk full\n' }
      : { code: 0, stdout: 'OCRC_EXT_PUSHED\n', stderr: '' }
    const out = await manager().m.syncExtensions('demo@peer', { ids: ['ext-a', 'ext-b', 'ext-c'] })
    expect(out.ok).toBe(false)
    expect(out.results.map((r) => [r.id, r.action])).toEqual([['ext-a', 'installed'], ['ext-b', 'failed'], ['ext-c', 'skipped']])
    expect(out.results[1].detail).toContain('push failed: tar: disk full')
    expect(out.detail).toBe('sync-extensions: 1 installed, 1 failed, 1 skipped')
    expect(peer.requests.map((r) => r.tag)).toEqual(['install:ext-a'])
    expect(peer.calls.tar.map((t) => t.id)).toEqual(['ext-a', 'ext-b'])
  })

  it('A2 login failure, missing response + curl failure, install non-2xx (id-taken), caps non-2xx all fail honestly', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    const loginFail = await (() => {
      peer.installOverride = () => ({ code: 0, stdout: 'OCRC_LOGIN 401\n', stderr: '' })
      return manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    })()
    expect(loginFail.ok).toBe(false)
    expect(loginFail.results[0]).toMatchObject({ action: 'failed', detail: 'login to the remote OpenChamber failed (HTTP 401)' })

    peer.installOverride = () => ({
      code: 0,
      stdout: `OCRC_LOGIN 200\nOCRC_CURL_FAIL install:resource-monitor 7\nOCRC_GUESTS 200\nOCRC_GUESTS_BEGIN\n${b64('{"guests":[]}')}\nOCRC_GUESTS_END\n`,
      stderr: '',
    })
    const missing = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'] })
    expect(missing.ok).toBe(false)
    expect(missing.results[0].detail).toBe('no response for install:resource-monitor (curl exit 7)')

    peer.installOverride = undefined
    peer.requests = []
    setRemote([{
      id: 'resource-monitor', version: '1.5.0', enabled: true, path: '/old/path',
      capabilities: { requested: ['service'], granted: [] },
    }])
    peer.responseFor = (step) => step.tag === 'install:resource-monitor' ? { code: 409, body: { code: 'id-taken', error: 'already installed elsewhere' } } : undefined
    const taken = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(taken.ok).toBe(false)
    const takenDetail = taken.results[0].detail ?? ''
    expect(takenDetail).toContain('HTTP 409')
    expect(takenDetail).toContain('id-taken')
    expect(takenDetail).toContain('remote lived at /old/path')
    expect(takenDetail).toContain('target /home/demo/.ocrc/extensions/resource-monitor')
    expect(peer.requests[0].tag).toBe('install:resource-monitor')

    peer.responseFor = (step) => step.tag === 'caps:resource-monitor' ? { code: 500, body: { error: 'capabilities rejected' } } : undefined
    const capsFail = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(capsFail.ok).toBe(false)
    expect(capsFail.results[0].detail).toContain('capabilities failed: HTTP 500')
    expect(capsFail.results[0].detail).toContain('capabilities rejected')
  })

  it('read-back checks version and grants, reports path drift / disabled / missing grants', async () => {
    writeLocalRegistry([{ id: 'resource-monitor', version: '1.6.0', grants: ['service'] }])
    peer.responseFor = undefined
    peer.readbackGuests = [{
      id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: [] },
    }]
    const missingGrant = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(missingGrant.ok).toBe(false)
    expect(missingGrant.results[0]).toMatchObject({ action: 'failed', detail: 'readback: granted [service] missing' })

    peer.readbackGuests = [{
      id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/old/lived/path',
      capabilities: { requested: ['service'], granted: ['service'] },
    }]
    const moved = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(moved.ok).toBe(true)
    expect(moved.results[0].action).toBe('installed')
    expect(moved.results[0].detail).toContain('remote guest lived at /old/lived/path; installed to /home/demo/.ocrc/extensions/resource-monitor')

    peer.readbackGuests = [{
      id: 'resource-monitor', version: '1.6.0', enabled: false, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }]
    const disabled = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(disabled.ok).toBe(true)
    expect(disabled.results[0].detail).toContain('remote guest is disabled')
    expect(disabled.notes).toContain('remote guest is disabled — enable it in the remote OpenChamber UI')

    peer.readbackGuests = [{
      id: 'resource-monitor', version: '9.9.9', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }]
    const wrongVersion = await manager().m.syncExtensions('demo@peer', { ids: ['resource-monitor'], carryGrants: true })
    expect(wrongVersion.ok).toBe(false)
    expect(wrongVersion.results[0].detail).toContain('readback: version 9.9.9 != 1.6.0')
  })
})
