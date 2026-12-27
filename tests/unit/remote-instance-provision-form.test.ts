import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPeerPortProbeCommand, parsePortProbe, provisionActions, DEFAULT_ENGINE_PIN } from '../../src/core/remote-instance.js'
import { createRemoteInstancesStore } from '../../src/core/remote-instances.js'

/**
 * The form is the provisioning input, and the three fields it adds each
 * answer a question the peer's reality decides:
 *   · install mode (`provision`): push-install writes bytes, reuse writes none;
 *   · egress policy (`egress`): auto/relay/direct, where auto is decided by a probe;
 *   · ports: the local port is probed free, the peer's port gets the one honest
 *     answer we can produce (`unknown` when neither our runtime nor ss can tell).
 * All three used to be unsettable or unpersisted — a form field that does not
 * survive `add` is a setting the user thinks they made.
 */

describe('provisionActions', () => {
  it('push mode describes the bytes it would write', () => {
    const lines = provisionActions({ provision: 'push', targetAppVersion: '2.3.3', engineOk: false })
    expect(lines.join('\n')).toContain('push runtime node')
    expect(lines.join('\n')).toContain('push OpenChamber 2.3.3')
    expect(lines.join('\n')).toContain(`OpenCode ${DEFAULT_ENGINE_PIN}`)
  })

  it('push mode says when nothing would be written', () => {
    const lines = provisionActions({ provision: 'push', runtime: 'v24.22.0', app: '2.3.3', targetAppVersion: '2.3.3', engineOk: true })
    expect(lines).toEqual(['runtime and OpenChamber are both in place — the push will skip them'])
  })

  it('reuse mode promises zero bytes and lists what is missing', () => {
    const lines = provisionActions({ provision: 'reuse', targetAppVersion: '2.3.3', engineOk: false, engineError: 'only v1 available' })
    expect(lines[0]).toContain('pushes no bytes')
    expect(lines.filter((l) => l.startsWith('FAIL'))).toHaveLength(3) // runtime + app + engine
    expect(lines.join('\n')).toContain('switch the install mode back to push-install')
    expect(lines.join('\n')).not.toContain('push OpenChamber')
  })

  it('reuse mode passes when the peer already has everything', () => {
    const lines = provisionActions({ provision: 'reuse', runtime: 'v24.22.0', app: '2.3.3', targetAppVersion: '2.3.3', engineOk: true })
    expect(lines.some((l) => l.includes('checks passed'))).toBe(true)
    expect(lines.some((l) => l.startsWith('FAIL'))).toBe(false)
  })

  it('an app of the wrong version is a failure in reuse mode, not a push', () => {
    const lines = provisionActions({ provision: 'reuse', runtime: 'v24.22.0', app: '2.2.0', targetAppVersion: '2.3.3', engineOk: true })
    expect(lines.join('\n')).toContain('2.2.0 ≠ 2.3.3')
    expect(lines.some((l) => l.startsWith('FAIL'))).toBe(true)
  })
})

describe('peer port probe', () => {
  it('prefers the runtime we push, then ss/netstat, and admits when it cannot tell', () => {
    const cmd = buildPeerPortProbeCommand('2.3.3', 2610)
    expect(cmd.indexOf('-x ')).toBeLessThan(cmd.indexOf('command -v ss'))
    expect(cmd.indexOf('command -v ss')).toBeLessThan(cmd.indexOf('command -v netstat'))
    expect(cmd).toContain('echo unknown')
    // The old probe answered "closed" whenever the runtime was absent — a peer
    // that had never been provisioned was told its port was free.
    expect(cmd).toContain('[:.]2610 ')
  })

  it('parses open/closed and treats everything else as unknown', () => {
    expect(parsePortProbe('open\n')).toBe('open')
    expect(parsePortProbe('closed\n')).toBe('closed')
    expect(parsePortProbe('')).toBe('unknown')
    expect(parsePortProbe('MISSING')).toBe('unknown')
    expect(parsePortProbe('grep: not found\nopen')).toBe('open')
  })
})

describe('the form fields survive the store', () => {
  it('keeps provision and egress on a fresh record (they used to be dropped)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-provision-form-'))
    try {
      const path = join(dir, 'remote-instances.json')
      const store = createRemoteInstancesStore(path, { flushOnExit: false })
      const saved = store.upsert({ host: 'peer', user: 'user', provision: 'reuse', egress: 'direct' })
      expect(saved.provision).toBe('reuse')
      expect(saved.egress).toBe('direct')
      store.flush()
      const onDisk = JSON.parse(readFileSync(path, 'utf-8')).instances[0]
      expect(onDisk.provision).toBe('reuse')
      expect(onDisk.egress).toBe('direct')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes the closed-set fields: an unrecognized value is "not set", never a surprise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-provision-form-'))
    try {
      const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
      const saved = store.upsert({ host: 'peer', provision: 'whatever' as never, egress: 'sideways' as never })
      // `undefined` is what the arg builders read as push-install / auto — the defaults,
      // not a value nobody implemented.
      expect(saved.provision).toBeUndefined()
      expect(saved.egress).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('update(): patches an existing id, returns undefined for an unknown one, and erases the password when sshAuth leaves password mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-provision-form-'))
    try {
      const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
      const saved = store.upsert({ host: 'peer', user: 'dev', sshAuth: 'password', sshPassword: 'hunter2' })
      expect(saved.sshPassword).toBe('hunter2')

      const patched = store.update(saved.id, { name: 'renamed' })
      expect(patched?.name).toBe('renamed')
      expect(patched?.sshPassword).toBe('hunter2') // untouched patch keeps the secret

      expect(store.update('no-such-id', { name: 'x' })).toBeUndefined()

      const keyed = store.update(saved.id, { sshAuth: 'key' })
      expect(keyed?.sshAuth).toBeUndefined()
      expect(keyed?.sshPassword).toBeUndefined() // a mode switch erases the secret, never parks it
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('remove(): true for an existing id, false afterwards and for an unknown one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-provision-form-'))
    try {
      const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
      const saved = store.upsert({ host: 'peer' })
      expect(store.remove(saved.id)).toBe(true)
      expect(store.get(saved.id)).toBeUndefined()
      expect(store.remove(saved.id)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reload() picks up another process\'s write and get() returns a copy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-provision-form-'))
    try {
      const path = join(dir, 'remote-instances.json')
      const first = createRemoteInstancesStore(path, { flushOnExit: false })
      first.upsert({ host: 'peer', name: 'from-first' })
      first.flush()

      const second = createRemoteInstancesStore(path, { flushOnExit: false })
      expect(second.list()).toHaveLength(1)
      expect(second.get(first.list()[0]!.id)?.name).toBe('from-first')

      // get() hands out copies: mutating the reply must not touch the store.
      const got = second.get(first.list()[0]!.id)!
      got.name = 'mutated'
      expect(second.get(first.list()[0]!.id)?.name).toBe('from-first')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
