import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildFirewallPortCommand, buildFirewallProbeCommand, isLanAddress, parseFirewallProbe,
} from '../../src/core/remote-instance.js'

/**
 * LAN direct-access suite: the firewall-probe closed set, the open/close command
 * shapes, address validation, and the bridge-side three-state outcome (reachable /
 * needs-sudo / no link when it cannot be fixed). Each of the two hard rules has a
 * regression pin:
 *   · addresses come only from explicit naming — the "first segment of hostname -I"
 *     guessing path must stay dead;
 *   · the sudo password travels only on stdin (sshRun with -S): never argv, never
 *     disk, never echoed back.
 */

// The bridge's ssh seam: sshRun/sshRunWithStdin answer with canned output keyed on
// the command content; everything else passes through unchanged.
// (The forward layer is not mocked — the path under test must gate before the
// forward starts; a real ssh connection would fail the test outright.)
const sshScript = vi.hoisted(() => ({
  reply: null as null | ((command: string) => { code: number | null; stdout: string; stderr: string }),
}))
const stdinCalls = vi.hoisted(() => [] as Array<{ command: string; input: string }>)
vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => {
      if (!sshScript.reply) throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      return sshScript.reply(command)
    },
    sshRunWithStdin: async (_target: unknown, command: string, input: string | Buffer) => {
      stdinCalls.push({ command, input: String(input) })
      if (!sshScript.reply) throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      return sshScript.reply(command)
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

const firewallBlock = (kv: Record<string, string>) =>
  `FIREWALL_BEGIN\n${Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('\n')}\nFIREWALL_END\n`

describe('isLanAddress', () => {
  it('accepts IPv4 and hostnames', () => {
    expect(isLanAddress('192.0.2.101')).toBe(true)
    expect(isLanAddress('demo-vm.example.net')).toBe(true)
    expect(isLanAddress('a.b-c_d.example')).toBe(true)
  })

  it('rejects shell metacharacters, whitespace and empty input', () => {
    expect(isLanAddress('')).toBe(false)
    expect(isLanAddress('192.0.2.5; rm -rf /')).toBe(false)
    expect(isLanAddress('a b')).toBe(false)
    expect(isLanAddress("$(hostname)'")).toBe(false)
    expect(isLanAddress('-lead')).toBe(false)
    expect(isLanAddress('trail.')).toBe(false)
    expect(isLanAddress('x'.repeat(254))).toBe(false)
  })
})

describe('buildFirewallProbeCommand', () => {
  it('checks both backends and the port, with a passwordless-sudo attempt', () => {
    const cmd = buildFirewallProbeCommand(2610)
    expect(cmd).toContain('command -v firewall-cmd')
    expect(cmd).toContain('command -v ufw')
    expect(cmd).toContain('sudo -n true')
    expect(cmd).toContain('--query-port=2610/tcp')
    expect(cmd).toContain('FIREWALL_BEGIN')
    expect(cmd).toContain('FIREWALL_END')
  })
})

describe('parseFirewallProbe', () => {
  it('reads firewalld verdict and sudo mode', () => {
    expect(parseFirewallProbe(firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'nopasswd', FW_STATE: 'running', PORT: 'open', UFW: 'inactive', UFW_PORT: 'closed' })))
      .toEqual({ backend: 'firewalld', portOpen: 'open', sudo: 'nopasswd' })
    expect(parseFirewallProbe(firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'closed' })))
      .toEqual({ backend: 'firewalld', portOpen: 'closed', sudo: 'needed' })
  })

  it('polkit denial is honest unknown, not closed', () => {
    // polkit denial: the unprivileged user's `firewall-cmd --state` fails with an authorization error, so no PORT field comes back.
    expect(parseFirewallProbe(firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed' })))
      .toEqual({ backend: 'firewalld', portOpen: 'unknown', sudo: 'needed' })
  })

  it('active ufw owns the verdict; installed-but-inactive ufw filters nothing', () => {
    expect(parseFirewallProbe(firewallBlock({ HAS_UFW: '1', UFW: 'active', UFW_PORT: 'open', SUDO: 'nopasswd' })))
      .toEqual({ backend: 'ufw', portOpen: 'open', sudo: 'nopasswd' })
    expect(parseFirewallProbe(firewallBlock({ HAS_UFW: '1', UFW: 'inactive', UFW_PORT: 'closed', SUDO: 'needed' })))
      .toEqual({ backend: 'none', portOpen: 'unknown', sudo: 'needed' })
  })

  it('no firewall tooling and garbage output both degrade to none/unknown', () => {
    expect(parseFirewallProbe(firewallBlock({ SUDO: 'needed' })))
      .toEqual({ backend: 'none', portOpen: 'unknown', sudo: 'needed' })
    expect(parseFirewallProbe('') as { backend: string }).toEqual({ backend: 'none', portOpen: 'unknown', sudo: 'needed' })
  })
})

describe('buildFirewallPortCommand', () => {
  it('firewalld: permanent change + reload, FW_DONE as the success marker', () => {
    const open = buildFirewallPortCommand('firewalld', 2610, true, false)
    expect(open).toContain('sudo -n firewall-cmd --permanent --add-port=2610/tcp')
    // the reload is a second sudo inside the same command (credentials already in the sudo cache window, hence passwordless).
    expect(open).toContain('&& sudo firewall-cmd --reload')
    expect(open.endsWith('&& echo FW_DONE')).toBe(true)
    const close = buildFirewallPortCommand('firewalld', 2610, false, false)
    expect(close).toContain('--remove-port=2610/tcp')
    expect(close).not.toContain('add-port')
  })

  it('ufw: allow / delete allow', () => {
    expect(buildFirewallPortCommand('ufw', 2610, true, false)).toContain('sudo -n ufw allow 2610/tcp')
    expect(buildFirewallPortCommand('ufw', 2610, false, false)).toContain('sudo -n ufw delete allow 2610/tcp')
  })

  it('password mode reads sudo credentials from stdin (-S), not argv', () => {
    const cmd = buildFirewallPortCommand('firewalld', 2610, true, true)
    expect(cmd).toContain("sudo -S -p '' firewall-cmd")
    expect(cmd).not.toContain('-n')
    expect(cmd).not.toContain('sudo -n')
    expect(cmd).toContain('&& sudo firewall-cmd --reload')
  })
})

describe('pairLink address flow (bridge)', () => {
  function tempManager() {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-lan-'))
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store })
    return { m, store, cleanup: () => { m.dispose(); rmSync(dir, { recursive: true, force: true }) } }
  }

  afterEach(() => {
    sshScript.reply = null
    stdinCalls.length = 0
  })

  it('enabled=false gates everything before the probe: no ssh, no online flip; re-enabling clears a stale disabled', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', enabled: false })
      m.ensureAll() // simulates service startup: a disabled record is written as rt.state='disabled'
      expect(m.status('demo@peer')?.state).toBe('disabled')
      expect(m.status('demo@peer')?.detail).toContain('disabled')
      // the enable hint must carry an executable instance id, not an <id> placeholder
      expect(m.status('demo@peer')?.detail).toContain('ocrc remote set demo@peer --enabled true')
      expect(m.status('demo@peer')?.detail).not.toContain('<id>')
      // sshScript.reply is unset: if the probe still tried to ssh it would throw
      const live = await m.probe('demo@peer')
      expect(live.online).toBe(false)
      expect(live.detail).toContain('disabled')
      expect(live.detail).toContain('ocrc remote set demo@peer --enabled true')
      expect(live.detail).not.toContain('<id>')
      expect(m.status('demo@peer')?.state).toBe('disabled')
      // a CLI `set --enabled true` only updates the store: the status read clears the stale disabled → unknown
      store.update('demo@peer', { enabled: true })
      expect(m.status('demo@peer')?.state).toBe('unknown')
      expect(m.status('demo@peer')?.detail).toBeUndefined()
    } finally { cleanup() }
  })

  it('disabled instances refuse up/apply/upgrade/plan — no probe, no start', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', enabled: false })
      // sshScript.reply is unset: any path that really sshes would throw
      const up = await m.up('demo@peer')
      expect(up.ok).toBe(false)
      expect(up.detail).toContain('disabled')
      const apply = await m.apply('demo@peer')
      expect(apply.ok).toBe(false)
      expect(apply.detail).toContain('disabled')
      const upgrade = await m.upgrade('demo@peer', { to: '2.5.0' })
      expect(upgrade.ok).toBe(false)
      expect(upgrade.detail).toContain('disabled')
      const plan = await m.plan('demo@peer')
      expect(plan.reachable).toBe(false)
      expect(plan.sshError).toContain('disabled')
      expect(m.status('demo@peer')?.state).toBe('disabled')
    } finally { cleanup() }
  })

  it('never picks an address on its own: address without bind=lan is refused', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo' }) // bind unset = loopback
      const r = await m.pairLink('demo@peer', { address: '192.0.2.101' })
      expect(r.ok).toBe(false)
      expect(r.detail).toMatch(/access scope/)
      expect(r.needsSudo).toBeUndefined()
    } finally { cleanup() }
  })

  it('refuses an address that cannot be spoken safely', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', bind: 'lan' })
      const r = await m.pairLink('demo@peer', { address: '192.0.2.5; rm -rf /' })
      expect(r.ok).toBe(false)
      expect(r.detail).toMatch(/invalid address/)
    } finally { cleanup() }
  })

  it('firewalld blocking without passwordless sudo → needsSudo, password to stdin reopens', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', bind: 'lan', instancePort: 26100 })
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'closed' }), stderr: '' }
        }
        if (command.includes('--add-port') || command.includes('FW_DONE')) return { code: 0, stdout: 'FW_DONE\n', stderr: '' }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const first = await m.pairLink('demo@peer', { address: '127.0.0.2' })
      expect(first.ok).toBe(false)
      expect(first.needsSudo).toBe(true)
      expect(first.backend).toBe('firewalld')
      expect(stdinCalls).toHaveLength(0) // no password provided, so sudo must not be touched
      // the panel/CLI retries with the password: it travels on stdin (-S), never argv
      const second = await m.pairLink('demo@peer', { address: '127.0.0.2', sudoPassword: 'hunter2' })
      expect(second.ok).toBe(false) // the open succeeded, but nothing listens on 127.0.0.2 — still no link
      expect(second.needsSudo).toBeUndefined()
      expect(second.detail).toMatch(/still unreachable/)
      expect(stdinCalls).toHaveLength(1)
      expect(stdinCalls[0]!.input).toBe('hunter2\n')
      expect(stdinCalls[0]!.command).toContain("sudo -S -p ''")
      expect(stdinCalls[0]!.command).toContain('--add-port=26100/tcp')
      expect(JSON.stringify(second)).not.toContain('hunter2')
    } finally { cleanup() }
  })

  it('polkit-blinded probe (port unknown) still attempts the password-gated open — it is idempotent', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', bind: 'lan', instancePort: 26100 })
      // polkit-denied probe: even `firewall-cmd --query-port` is refused for the unprivileged user → PORT missing = unknown.
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed' }), stderr: '' }
        }
        if (command.includes('--add-port') || command.includes('FW_DONE')) return { code: 0, stdout: 'FW_DONE\n', stderr: '' }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const first = await m.pairLink('demo@peer', { address: '127.0.0.2' })
      expect(first.needsSudo).toBe(true) // unknown is not a reason to refuse the open — it only means ask for the password first
      const second = await m.pairLink('demo@peer', { address: '127.0.0.2', sudoPassword: 'hunter2' })
      expect(second.ok).toBe(false)
      expect(second.detail).toMatch(/still unreachable/)
      expect(stdinCalls).toHaveLength(1)
      expect(stdinCalls[0]!.command).toContain('--add-port=26100/tcp')
    } finally { cleanup() }
  })

  it('firewall already open but port unreachable → closed with the 0.0.0.0 hint, no sudo asked', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', bind: 'lan', instancePort: 26100 })
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'open' }), stderr: '' }
        }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const r = await m.pairLink('demo@peer', { address: '127.0.0.2' })
      expect(r.ok).toBe(false)
      expect(r.needsSudo).toBeUndefined()
      expect(r.detail).toMatch(/confirm the instance listens on 0\.0\.0\.0|restart/)
      expect(stdinCalls).toHaveLength(0)
    } finally { cleanup() }
  })

  it('no firewall backend → closed and honest, not a fake link', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', bind: 'lan', instancePort: 26100 })
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ SUDO: 'needed' }), stderr: '' }
        }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const r = await m.pairLink('demo@peer', { address: '127.0.0.2' })
      expect(r.ok).toBe(false)
      expect(r.detail).toMatch(/open 26100\/tcp manually|cannot be determined/)
    } finally { cleanup() }
  })
})

describe('lanInfo (bridge)', () => {
  it('lists every address from the peer (no first-segment pick) with per-address reachability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-laninfo-'))
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    store.upsert({ host: 'peer', user: 'demo', bind: 'lan', instancePort: 26100 })
    // 127.0.0.1:26100 really has a listener; 127.0.0.2 is refused immediately — one true, one false, and both lines must come back.
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(26100, '127.0.0.1', resolve))
    sshScript.reply = (command) => {
      if (command.includes('FIREWALL_BEGIN')) {
        return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'closed' }), stderr: '' }
      }
      if (command.includes('IPS=')) return { code: 0, stdout: 'UNAME=Linux\nIPS=127.0.0.1 127.0.0.2\n', stderr: '' }
      throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
    }
    try {
      const m = createRemoteInstanceManager({ store })
      const r = await m.lanInfo('demo@peer')
      m.dispose()
      expect(r.ok).toBe(true)
      expect(r.addresses).toEqual(['127.0.0.1', '127.0.0.2'])
      expect(r.reachable).toEqual({ '127.0.0.1': true, '127.0.0.2': false })
      expect(r.port).toBe(26100)
      expect(r.bind).toBe('lan')
      expect(r.firewall).toEqual({ backend: 'firewalld', portOpen: 'closed', sudo: 'needed' })
    } finally {
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('closeLanPort (bridge, bind→loopback teardown)', () => {
  function tempManager() {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-lanclose-'))
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store })
    return { m, store, cleanup: () => { m.dispose(); rmSync(dir, { recursive: true, force: true }) } }
  }

  afterEach(() => {
    sshScript.reply = null
    stdinCalls.length = 0
  })

  it('opens→removes the rule with the password on stdin and verifies by re-probe', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', instancePort: 26100 })
      let probes = 0
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          probes += 1
          // first probe: the rule is still there; the re-probe after withdrawal: gone.
          const block = probes === 1
            ? firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'open' })
            : firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'closed' })
          return { code: 0, stdout: block, stderr: '' }
        }
        if (command.includes('--remove-port') || command.includes('FW_DONE')) return { code: 0, stdout: 'FW_DONE\n', stderr: '' }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const r = await m.closeLanPort('demo@peer', { sudoPassword: 'hunter2' })
      expect(r.ok).toBe(true)
      expect(r.changed).toBe(true)
      expect(r.detail).toMatch(/withdrew 26100/)
      expect(stdinCalls).toHaveLength(1)
      expect(stdinCalls[0]!.input).toBe('hunter2\n')
      expect(stdinCalls[0]!.command).toContain('--remove-port=26100/tcp')
      expect(JSON.stringify(r)).not.toContain('hunter2')
    } finally { cleanup() }
  })

  it('nothing to do when the rule is already gone; honest failure when the command errors', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', instancePort: 26100 })
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'nopasswd', PORT: 'closed' }), stderr: '' }
        }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const idle = await m.closeLanPort('demo@peer')
      expect(idle.ok).toBe(true)
      expect(idle.changed).toBeUndefined()
      expect(idle.detail).toMatch(/nothing to do/)
      expect(stdinCalls).toHaveLength(0)

      // the rule is present and passwordless sudo works, but the remove command itself fails (e.g. NOT_ENABLED) → ok:false with the original error text
      let flip = false
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'nopasswd', PORT: 'open' }), stderr: '' }
        }
        if (command.includes('--remove-port')) {
          flip = true
          return { code: 1, stdout: '', stderr: 'Error: NOT_ENABLED\n' }
        }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const failed = await m.closeLanPort('demo@peer')
      expect(failed.ok).toBe(false)
      expect(failed.detail).toMatch(/NOT_ENABLED/)
      expect(flip).toBe(true)
    } finally { cleanup() }
  })

  it('asks for sudo first (needsSudo handshake), same as pairing', async () => {
    const { m, store, cleanup } = tempManager()
    try {
      store.upsert({ host: 'peer', user: 'demo', instancePort: 26100 })
      sshScript.reply = (command) => {
        if (command.includes('FIREWALL_BEGIN')) {
          return { code: 0, stdout: firewallBlock({ HAS_FIREWALLD: '1', SUDO: 'needed', PORT: 'open' }), stderr: '' }
        }
        throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
      }
      const r = await m.closeLanPort('demo@peer')
      expect(r.ok).toBe(false)
      expect(r.needsSudo).toBe(true)
      expect(r.backend).toBe('firewalld')
      expect(stdinCalls).toHaveLength(0)
    } finally { cleanup() }
  })
})
