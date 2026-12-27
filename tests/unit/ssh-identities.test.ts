import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { enumerateSshIdentities } from '../../src/core/ssh-identities.js'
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
