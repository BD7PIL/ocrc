import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, remoteHelp } from '../../src/cli/remote.js'
import { createRemoteInstancesStore, remoteInstancesPath } from '../../src/core/remote-instances.js'
import { ocrcHome } from '../../src/utils/paths.js'

/** CLI extension commands: flag forwarding, --json shape + exit codes, help. */

const peer = vi.hoisted(() => ({
  home: '/home/demo',
  listGuests: [] as Array<Record<string, unknown>>,
  remoteGuests: [] as Array<Record<string, unknown>>,
  versions: {} as Record<string, string>,
  requests: [] as Array<{ tag: string; method: string; urlPath: string; body: string }>,
  stdinScripts: [] as string[],
  tarCalls: [] as Array<{ dir: string; script: string; opts: unknown }>,
}))

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function guestDoc(guests: Array<Record<string, unknown>>): string {
  return `OCRC_LOGIN 200\nOCRC_GUESTS 200\nOCRC_GUESTS_BEGIN\n${b64(JSON.stringify({ guests }))}\nOCRC_GUESTS_END\n`
}

function parseSteps(script: string): Array<{ tag: string; method: string; urlPath: string; body: string }> {
  const bodies: string[] = []
  const methods: string[] = []
  const urls: string[] = []
  const tags: string[] = []
  for (const line of script.split('\n')) {
    const b = /^  printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d > "\$B"$/.exec(line)
    if (b) bodies.push(b[1])
    const c = /^  CODE=\$\(curl -sS .* -X (POST|PUT) "http:\/\/127\.0\.0\.1:\d+([^"]+)" /.exec(line)
    if (c) {
      methods.push(c[1])
      urls.push(c[2])
    }
    const t = /echo "OCRC_RESP (\S+) \$CODE/.exec(line)
    if (t) tags.push(t[1])
  }
  return tags.map((tag, i) => ({
    tag, method: methods[i] ?? '', urlPath: urls[i] ?? '',
    body: Buffer.from(bodies[i] ?? '', 'base64').toString('utf8'),
  }))
}

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async () => ({ code: 0, stdout: peer.home, stderr: '' }),
    sshRunWithStdin: async (_target: unknown, _command: string, input: string | Buffer) => {
      const payload = typeof input === 'string' ? input : input.toString('utf8')
      const script = Buffer.from(payload, 'base64').toString('utf8')
      peer.stdinScripts.push(script)
      if (!script.includes('OCRC_RESP')) return { code: 0, stdout: guestDoc(peer.listGuests), stderr: '' }
      const steps = parseSteps(script)
      const out = ['OCRC_LOGIN 200']
      for (const step of steps) {
        const [kind, id] = step.tag.split(':')
        if (kind === 'install') {
          const body = JSON.parse(step.body) as { path: string }
          peer.remoteGuests = peer.remoteGuests.filter((guest) => guest.id !== id)
          peer.remoteGuests.push({
            id, version: peer.versions[id] ?? '0.0.0', path: body.path, enabled: true,
            capabilities: { requested: [], granted: [] },
          })
          peer.requests.push({ tag: step.tag, method: step.method, urlPath: step.urlPath, body: step.body })
          out.push(`OCRC_RESP ${step.tag} 201 ${b64('{}')}`)
        } else if (kind === 'caps') {
          const body = JSON.parse(step.body) as { granted: string[] }
          const guest = peer.remoteGuests.find((g) => g.id === id)
          if (guest) guest.capabilities = { requested: body.granted, granted: body.granted }
          peer.requests.push({ tag: step.tag, method: step.method, urlPath: step.urlPath, body: step.body })
          out.push(`OCRC_RESP ${step.tag} 200 ${b64('{}')}`)
        }
      }
      out.push('OCRC_GUESTS 200', 'OCRC_GUESTS_BEGIN', b64(JSON.stringify({ guests: peer.remoteGuests })), 'OCRC_GUESTS_END')
      return { code: 0, stdout: out.join('\n') + '\n', stderr: '' }
    },
    pipeTarOverSsh: async (_target: unknown, dir: string, script: string, _timeoutMs?: number, opts?: unknown) => {
      peer.tarCalls.push({ dir, script, opts })
      return { code: 0, stdout: 'OCRC_EXT_PUSHED\n', stderr: '' }
    },
  }
})

class ExitError extends Error {
  constructor(readonly code: string | number | null) { super(`exit ${code}`) }
}

let exitMock: { mockRestore(): void } | undefined
let logs: string[] = []
let origLog: typeof console.log
let home = ''
let ctlDir = ''

function capture(): void {
  exitMock = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
    throw new ExitError(code ?? 0)
  }) as never)
  logs = []
  origLog = console.log
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
}
function restore(): void {
  exitMock?.mockRestore()
  exitMock = undefined
  if (origLog) console.log = origLog
}
async function run(argv: string[]): Promise<number> {
  try {
    await main(argv)
    return 0
  } catch (err) {
    if (err instanceof ExitError) return Number(err.code)
    throw err
  }
}

function writeLocalRegistry(): void {
  const exts = [
    { id: 'resource-monitor', version: '1.6.0', grants: ['service'] },
    { id: 'ocrc', version: '0.27.4', grants: ['service'] },
  ]
  const paths: string[] = []
  const installedIds: Record<string, string> = {}
  const capabilityGrants: Record<string, string[]> = {}
  for (const ext of exts) {
    const dir = join(ctlDir, 'extensions', ext.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: ext.id, version: ext.version,
      openchamber: { contributes: { panel: { id: ext.id, name: ext.id } } },
    }))
    paths.push(dir)
    installedIds[dir] = ext.id
    capabilityGrants[ext.id] = ext.grants
    peer.versions[ext.id] = ext.version
  }
  writeFileSync(join(ctlDir, 'extensions.json'), JSON.stringify({ paths, installedIds, capabilityGrants }))
}

describe('CLI extension commands', () => {
  let restoreEnv: (() => void) | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ocrc-cliext-'))
    const savedOcrc = process.env.OCRC_HOME
    const savedHome = process.env.HOME
    const savedProfile = process.env.USERPROFILE
    process.env.OCRC_HOME = home
    process.env.HOME = home
    process.env.USERPROFILE = home
    restoreEnv = () => {
      process.env.OCRC_HOME = savedOcrc
      process.env.HOME = savedHome
      process.env.USERPROFILE = savedProfile
    }
    ctlDir = join(home, '.config', 'openchamber')
    mkdirSync(ctlDir, { recursive: true })
    writeLocalRegistry()
    const store = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    store.upsert({
      host: 'peer', user: 'demo', uiPassword: 'pw-cli-test', instancePort: 2610,
      egress: 'direct', provision: 'reuse', appVersion: '2.3.3',
    })
    store.flush()
    peer.listGuests = []
    peer.remoteGuests = []
    peer.requests = []
    peer.stdinScripts = []
    peer.tarCalls = []
  })

  afterEach(() => {
    restore()
    restoreEnv?.()
    rmSync(home, { recursive: true, force: true })
  })

  it('extensions --json prints the outcome and exits 0 on ok, 1 on ok:false (text also fails loudly)', async () => {
    peer.listGuests = [{
      id: 'resource-monitor', version: '1.6.0', enabled: true,
      path: '/home/demo/.ocrc/extensions/resource-monitor',
      capabilities: { requested: ['service'], granted: ['service'] },
    }]
    capture()
    expect(await run(['extensions', 'demo@peer', '--json'])).toBe(0)
    const okOut = JSON.parse(logs.join('\n')) as { ok: boolean; entries: Array<{ id: string; state: string }>; detail: string }
    expect(okOut.ok).toBe(true)
    expect(okOut.entries.find((e) => e.id === 'resource-monitor')?.state).toBe('installed')
    expect(okOut.entries.find((e) => e.id === 'ocrc')?.state).toBe('absent')
    restore()

    capture()
    expect(await run(['extensions', 'demo@peer'])).toBe(0)
    expect(logs.join('\n')).toContain('resource-monitor v1.6.0 installed v1.6.0')
    expect(logs.join('\n')).toMatch(/^OK\s+2 local extension\(s\), 1 on the remote$/m)
    restore()

    // No UI password: --json still prints the outcome and exits 1 (zero ssh).
    peer.listGuests = []
    const realStore = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
    realStore.update('demo@peer', { uiPassword: undefined })
    realStore.flush()
    peer.stdinScripts = []
    capture()
    expect(await run(['extensions', 'demo@peer', '--json'])).toBe(1)
    const failOut = JSON.parse(logs.join('\n')) as { ok: boolean; entries: Array<{ state: string }> }
    expect(failOut.ok).toBe(false)
    expect(failOut.entries.every((entry) => entry.state === 'unknown')).toBe(true)
    expect(peer.stdinScripts).toHaveLength(0)
    restore()

    capture()
    expect(await run(['extensions', 'demo@peer'])).toBe(1)
    expect(logs.join('\n')).toMatch(/^FAIL this record has no UI password/m)
    restore()
  })

  it('sync-extensions defaults to install-only (no grants), --grants opts in, repeated --only selects ids, --dry-run writes nothing', async () => {
    capture()
    expect(await run(['sync-extensions', 'demo@peer'])).toBe(0)
    expect(logs.join('\n')).toMatch(/^OK\s+sync-extensions: 1 installed$/m)
    expect(peer.requests.map((r) => r.tag)).toEqual(['install:resource-monitor'])
    expect(peer.tarCalls).toHaveLength(1)
    expect(peer.tarCalls[0].opts).toEqual({ exclude: ['.git'] })
    restore()

    // Repeated --only + --grants: both extensions installed with caps steps.
    peer.listGuests = []
    peer.remoteGuests = []
    peer.requests = []
    peer.tarCalls = []
    capture()
    expect(await run(['sync-extensions', 'demo@peer', '--only', 'resource-monitor', '--only', 'ocrc', '--grants'])).toBe(0)
    expect(peer.requests.map((r) => r.tag)).toEqual([
      'install:resource-monitor', 'caps:resource-monitor', 'install:ocrc', 'caps:ocrc',
    ])
    expect(peer.requests.filter((r) => r.tag.startsWith('caps:')).map((r) => JSON.parse(r.body).granted)).toEqual([['service'], ['service']])
    restore()

    // --dry-run: enumerates the plan, zero writes (no tar, no install script).
    peer.listGuests = peer.remoteGuests.map((guest) => ({ ...guest }))
    peer.requests = []
    peer.tarCalls = []
    peer.stdinScripts = []
    capture()
    expect(await run(['sync-extensions', 'demo@peer', '--only', 'resource-monitor', '--only', 'ocrc', '--dry-run'])).toBe(0)
    expect(logs.join('\n')).toMatch(/^OK\s+dry run: resource-monitor unchanged; ocrc unchanged$/m)
    expect(peer.tarCalls).toHaveLength(0)
    expect(peer.requests).toHaveLength(0)
    expect(peer.stdinScripts).toHaveLength(1)
    restore()
  })

  it('help lists the extension commands and the --grants opt-in (never --no-grants)', () => {
    expect(remoteHelp).toContain('ocrc remote extensions <id> [--json]')
    expect(remoteHelp).toContain('ocrc remote sync-extensions <id> [--only <ext-id>]... [--grants] [--dry-run]')
    expect(remoteHelp).toContain('install only by default; --grants also carries the grants approved')
    expect(remoteHelp).not.toContain('--no-grants')
  })
})
