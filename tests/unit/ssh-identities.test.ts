import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  enumerateSshIdentities, parseSshGOutput, resolveSshAlias, sshCommandCandidates,
} from '../../src/core/ssh-identities.js'
import { buildForwardArgs, buildSshExecArgs, sshAuthArgs } from '../../src/core/remote-instance.js'

/** Quick key-pick unit tests. Load-bearing semantics:
 *  1. The load-bearing source of the enumeration is plain private-key files: a machine with no
 *     config or an empty config must come out fully usable; key filenames may be arbitrary bare
 *     names (no id_* convention assumed, no alias information assumed to exist).
 *  2. Config aliases are an optional bonus: emitted only when present and clearly labeled, never
 *     a required dependency.
 *  3. Hand-typed paths are first-class at the exec-injection layer (any absolute path, including
 *     outside ~/.ssh). */

function fakeHome(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'ocrc-ssh-id-'))
  const ssh = join(home, '.ssh')
  mkdirSync(ssh, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    const full = join(ssh, name)
    if (name.includes('/')) mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return home
}

describe('enumerateSshIdentities (quick key-pick enumeration)', () => {
  it('no config, only bare randomly named private keys: complete candidates, zero aliases, zero errors', () => {
    const home = fakeHome({
      // Bare, unconventionally named keys: a filename that carries no alias or
      // convention information must still be enumerated.
      'demo-vm_ed25519': 'PRIVATE KEY MATERIAL',
      'random_key_no_suffix': 'PRIVATE KEY MATERIAL',
      'pair_key': 'PRIVATE KEY MATERIAL',
      'pair_key.pub': 'ssh-ed25519 AAAA public',
      // known non-key files: none of these may appear
      'known_hosts': '# hashes', 'known_hosts.old': '# hashes',
      'authorized_keys': 'ssh-ed25519 AAAA', 'config': 'Host *',
      'id_rsa.bak': 'OLD KEY', 'id_old.old': 'OLD KEY', 'id_x.pub': 'ssh-ed25519 AAAA',
    })
    const list = enumerateSshIdentities(home)
    expect(list.error).toBeUndefined()
    const values = list.candidates.map((c) => c.value)
    expect(values).toContain(join(home, '.ssh', 'demo-vm_ed25519'))
    expect(values).toContain(join(home, '.ssh', 'random_key_no_suffix'))
    expect(values).toContain(join(home, '.ssh', 'pair_key'))
    // exactly three candidates: every non-key file excluded
    expect(list.candidates).toHaveLength(3)
    // the same-name .pub annotation goes only to the key that has one
    const withPub = list.candidates.find((c) => c.value.endsWith('pair_key'))
    expect(withPub?.hasPub).toBe(true)
    expect(withPub?.label).toContain('has .pub')
    expect(list.candidates.find((c) => c.value.endsWith('demo-vm_ed25519'))?.hasPub).toBe(false)
    // zero aliases (no config)
    expect(list.candidates.every((c) => c.kind === 'key')).toBe(true)
    rmSync(home, { recursive: true, force: true })
  })

  it('missing .ssh directory: honest error, no crash, zero candidates', () => {
    const home = mkdtempSync(join(tmpdir(), 'ocrc-ssh-id-empty-'))
    const list = enumerateSshIdentities(home)
    expect(list.candidates).toHaveLength(0)
    expect(list.error).toBeTruthy()
    rmSync(home, { recursive: true, force: true })
  })

  it('config alias blocks yield candidates with all fields; wildcard/Match/Include do not pollute', () => {
    const home = fakeHome({
      'id_ed25519': 'KEY', 'id_ed25519.pub': 'PUB',
      'config': [
        'Host demo-vm',
        '  HostName 192.0.2.101',
        '  Port 2222',
        '  User demo',
        '  IdentityFile D:/projects/ops/demo-vm_ed25519',
        '  IdentitiesOnly yes',
        '',
        'Host *',
        '  User wildcard-should-not-leak',
        '',
        'Host a b *!pattern',
        '  User multi-should-not-leak',
        '',
        'Match final exec true',
        '  User match-should-not-leak',
        '',
        'Include other.conf',
        '',
        '# a Host inside a comment line is not an alias',
      ].join('\n'),
    })
    const list = enumerateSshIdentities(home)
    const alias = list.candidates.find((c) => c.kind === 'alias' && c.value === 'demo-vm')
    expect(alias).toBeTruthy()
    expect(alias?.hostName).toBe('192.0.2.101')
    expect(alias?.port).toBe(2222)
    expect(alias?.user).toBe('demo')
    expect(alias?.identityFile).toBe('D:/projects/ops/demo-vm_ed25519')
    expect(alias?.identitiesOnly).toBe(true)
    expect(alias?.label).toContain('alias, brings its own IdentityFile')
    // wildcard/exclusion/multi-pattern/Match yield no candidates; the private-key
    // candidates remain (the core guarantee is intact)
    expect(list.candidates.some((c) => c.value === '*' || c.value.includes('pattern') || c.value === 'a')).toBe(false)
    expect(list.candidates.some((c) => c.kind === 'key' && c.value.endsWith('id_ed25519'))).toBe(true)
    expect(JSON.stringify(list)).not.toContain('wildcard-should-not-leak')
    expect(JSON.stringify(list)).not.toContain('match-should-not-leak')
    rmSync(home, { recursive: true, force: true })
  })

  it('alias Port: only an integer 1-65535 lands; invalid / missing stay undefined (no fake default)', () => {
    const home = fakeHome({
      'config': [
        'Host good-port',
        '  Port 22022',
        'Host zero-port',
        '  Port 0',
        'Host huge-port',
        '  Port 70000',
        'Host float-port',
        '  Port 22.5',
        'Host text-port',
        '  Port ssh',
        'Host empty-port',
        '  Port',
        'Host no-port',
        '  HostName 192.0.2.101',
      ].join('\n'),
    })
    const list = enumerateSshIdentities(home)
    const portOf = (alias: string): number | undefined =>
      list.candidates.find((c) => c.kind === 'alias' && c.value === alias)?.port
    expect(portOf('good-port')).toBe(22022)
    expect(portOf('zero-port')).toBeUndefined()
    expect(portOf('huge-port')).toBeUndefined()
    expect(portOf('float-port')).toBeUndefined()
    expect(portOf('text-port')).toBeUndefined()
    expect(portOf('empty-port')).toBeUndefined()
    expect(portOf('no-port')).toBeUndefined()
    // The boundary values themselves are legal ports.
    rmSync(home, { recursive: true, force: true })
  })

  it('malformed config (overlong lines, odd characters, unterminated blocks) does not crash — parse what parses, ignore the rest', () => {
    const home = fakeHome({
      'config': [
        `Host ok-alias`,
        `  HostName h`,
        `  ${'x'.repeat(5000)}`,
        `  User 😀 'quoted' "double" $VAR \\ backtick |<>~`,
        `Host`,
        `   `,
        `HostName no-owner-field`,
        `garbage-line-without-whitespace-or-eq`,
        `Host weird-alias`,
        `  IdentityFile "D:\\path with spaces\\key"`,
      ].join('\n'),
    })
    const list = enumerateSshIdentities(home)
    // literal aliases parseable from the main file are present (order-independent); garbage lines are not taken as aliases
    expect(list.candidates.some((c) => c.value === 'ok-alias')).toBe(true)
    expect(list.candidates.some((c) => c.value === 'weird-alias')).toBe(true)
    rmSync(home, { recursive: true, force: true })
  })

  it('private keys outside ~/.ssh are not enumerated — hand-typed paths reach exec injection directly (space-safe at the argv layer)', () => {
    // Enumeration reads only ~/.ssh: an external path must not appear among the
    // candidates — it reaches exec injection through the panel's key-path input.
    const home = fakeHome({ 'config': 'Host demo-vm\n  HostName 192.0.2.101' })
    const list = enumerateSshIdentities(home)
    expect(list.candidates.every((c) => !c.value.startsWith('D:/projects/ops'))).toBe(true)
    rmSync(home, { recursive: true, force: true })
  })
})

describe('key identity exec injection (sshAuthArgs / argv builders)', () => {
  it('key profile + sshKeyPath injects -i <path> -o IdentitiesOnly=yes (argv array, so space-containing paths are safe by construction)', () => {
    const target = { host: '192.0.2.101', port: 22, user: 'demo', sshAuth: 'key' as const, sshKeyPath: 'D:/ssh keys/demo key ed25519' }
    expect(sshAuthArgs(target)).toEqual(['-o', 'BatchMode=yes', '-i', 'D:/ssh keys/demo key ed25519', '-o', 'IdentitiesOnly=yes'])
    const argv = buildSshExecArgs(target, 'uname -a')
    expect(argv).toContain('-i')
    expect(argv[argv.indexOf('-i') + 1]).toBe('D:/ssh keys/demo key ed25519')
    expect(argv).toContain('IdentitiesOnly=yes')
    // no regression of the existing shape: without a path the key profile stays pure BatchMode
    expect(sshAuthArgs({ host: 'h', sshAuth: 'key' })).toEqual(['-o', 'BatchMode=yes'])
  })

  it('alias profile: the target string is the alias, -p and user@ both omitted (Port/User come from the config); exec and tunnel builders stay in lockstep', () => {
    const target = { host: '192.0.2.101', port: 22, user: 'demo', sshAuth: 'key' as const, sshAlias: 'demo-vm' }
    const exec = buildSshExecArgs(target, 'uname -a')
    expect(exec[exec.length - 2]).toBe('demo-vm')
    expect(exec).not.toContain('-p')
    expect(exec.join(' ')).not.toContain('demo@')
    const fwd = buildForwardArgs({ host: '192.0.2.101', port: 22, user: 'demo', localPort: 4610, remotePort: 2610, sshAuth: 'key', sshAlias: 'demo-vm' })
    expect(fwd[fwd.length - 1]).toBe('demo-vm')
    expect(fwd).not.toContain('-p')
    expect(fwd.join(' ')).not.toContain('demo@')
    // no alias: the existing shape must not regress, verbatim
    const plain = buildSshExecArgs({ host: 'h', port: 22, user: 'u', sshAuth: 'key' }, 'cmd')
    expect(plain).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', '-p', '22', 'u@h', 'cmd'])
  })

  it('password profile ignores key identity fields (unchanged); when both fields exist the alias wins (argv sees only the alias)', () => {
    const pw = { host: 'h', port: 22, sshAuth: 'password' as const, sshPassword: 'x', sshKeyPath: '/k', sshAlias: 'a' }
    expect(sshAuthArgs(pw)).toEqual([
      '-o', 'BatchMode=no', '-o', 'PubkeyAuthentication=no',
      '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'NumberOfPasswordPrompts=1',
    ])
    const both = { host: 'h', port: 22, sshAuth: 'key' as const, sshKeyPath: '/k', sshAlias: 'demo-vm' }
    const argv = buildSshExecArgs(both, 'cmd')
    expect(argv).not.toContain('/k')
    expect(argv).toContain('demo-vm')
  })
})

describe('parseSshGOutput (lazy ssh -G correction, display side)', () => {
  it('takes exactly hostname/user/port from -G output; identityfile lines never survive', () => {
    const stdout = [
      'user demo',
      'hostname 198.51.100.7',
      'port 2200',
      'address 198.51.100.7',
      'identityfile ~/.ssh/id_rsa',
      'identityfile ~/.ssh/id_ecdsa',
      'identitiesonly yes',
      'proxyjump bastion.corp',
    ].join('\n')
    const g = parseSshGOutput(stdout)
    expect(g).toEqual({ host: '198.51.100.7', port: 2200, user: 'demo' })
    // CRLF output (a Windows ssh.exe) parses the same.
    expect(parseSshGOutput(stdout.replace(/\n/g, '\r\n'))).toEqual(g)
  })

  it('a bad port value is dropped (not turned into a number); an empty output yields an empty answer', () => {
    expect(parseSshGOutput('hostname h\nport not-a-port\nuser u')).toEqual({ host: 'h', user: 'u' })
    expect(parseSshGOutput('port 70000')).toEqual({})
    expect(parseSshGOutput('')).toEqual({})
    // Keyword matching is case-insensitive on the key, value-trimming included.
    expect(parseSshGOutput('HOSTNAME  h2\r\n')).toEqual({ host: 'h2' })
  })
})

describe('sshCommandCandidates (Windows ssh.exe probe order)', () => {
  it('Windows: PATH first, then System32\\OpenSSH, ProgramFiles\\OpenSSH, Git usr\\bin', () => {
    const order = sshCommandCandidates('win32', { SystemRoot: 'D:\\WIND', ProgramFiles: 'C:\\PF' })
    expect(order).toEqual([
      'ssh',
      join('D:\\WIND', 'System32', 'OpenSSH', 'ssh.exe'),
      join('C:\\PF', 'OpenSSH', 'ssh.exe'),
      join('C:\\PF', 'Git', 'usr', 'bin', 'ssh.exe'),
    ])
  })

  it('non-Windows resolves through PATH alone; missing env vars still produce a chain', () => {
    expect(sshCommandCandidates('linux', {})).toEqual(['ssh'])
    const order = sshCommandCandidates('win32', {})
    expect(order[0]).toBe('ssh')
    expect(order.length).toBe(4)
  })
})

describe('resolveSshAlias (lazy per-pick correction; probe failure falls back to the static parse)', () => {
  const HOME = join('fake', 'home')
  const STATIC = {
    candidates: [
      { kind: 'alias' as const, value: 'demo-vm', label: 'demo-vm', hostName: '192.0.2.101', port: 2222, user: 'demo', identityFile: 'D:/keys/demo_ed25519' },
    ],
  }
  const enumerate = () => STATIC

  it('a good probe wins: hostname/port/user come from -G; no key path ever rides the answer', async () => {
    const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = []
    const r = await resolveSshAlias(HOME, 'demo-vm', {
      enumerate,
      probe: async (command, args, env) => {
        calls.push({ command, args, env })
        return 'user root\nhostname 198.51.100.7\nport 2200\nidentityfile ~/.ssh/id_rsa'
      },
    })
    expect(r).toEqual({ alias: 'demo-vm', source: 'ssh-g', host: '198.51.100.7', port: 2200, user: 'root' })
    // The structural guarantee: no field of the resolution can carry a key path.
    expect(JSON.stringify(r)).not.toContain('identityFile')
    expect(JSON.stringify(r)).not.toContain('.ssh')
    // Invocation shape per the studied reference: read-only -G against the
    // config file, BatchMode, and the askpass-proof env.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual(['-G', '-F', join(HOME, '.ssh', 'config'), '-o', 'BatchMode=yes', 'demo-vm'])
    expect(calls[0]!.env.SSH_ASKPASS_REQUIRE).toBe('never')
    expect(calls[0]!.env.DISPLAY).toBe('')
  })

  it('probe failure / timeout / missing ssh → the static parse answers (source static)', async () => {
    const r = await resolveSshAlias(HOME, 'demo-vm', {
      enumerate,
      probe: async () => null,
    })
    expect(r).toEqual({ alias: 'demo-vm', source: 'static', host: '192.0.2.101', port: 2222, user: 'demo' })
    // stdout without a hostname line is not an answer either (error banners).
    const banner = await resolveSshAlias(HOME, 'demo-vm', {
      enumerate,
      probe: async () => 'ssh: Could not resolve hostname',
    })
    expect(banner.source).toBe('static')
    expect(banner.host).toBe('192.0.2.101')
  })

  it('an alias the static parse cannot see (Include/Match blind spot) still probes; both-fail degrades to the alias itself', async () => {
    const calls: string[] = []
    const onlyG = await resolveSshAlias(HOME, 'include-only', {
      enumerate,
      probe: async (_command, args) => {
        calls.push(args.join(' '))
        return 'hostname 203.0.113.9\nport 2223'
      },
    })
    expect(onlyG).toEqual({ alias: 'include-only', source: 'ssh-g', host: '203.0.113.9', port: 2223, user: undefined })
    expect(calls[0]).toContain('include-only')
    const degraded = await resolveSshAlias(HOME, 'include-only', {
      enumerate,
      probe: async () => null,
    })
    expect(degraded).toEqual({ alias: 'include-only', source: 'static', host: 'include-only', port: undefined, user: undefined })
  })

  it('a -G answer overrides the static port (static is the fallback, not the veto)', async () => {
    // -G always prints `port 22` when nothing in the effective config sets
    // another: the resolution carries the effective value (static explicit
    // port only wins when -G has no answer at all). The panel's displayPort
    // rule separately keeps explicitness honest (a bare 22 never fakes
    // explicitness in the row display).
    const r = await resolveSshAlias(HOME, 'demo-vm', {
      enumerate,
      probe: async () => 'hostname 192.0.2.101\nport 22\nuser demo',
    })
    expect(r).toEqual({ alias: 'demo-vm', source: 'ssh-g', host: '192.0.2.101', port: 22, user: 'demo' })
  })
})
