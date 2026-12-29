import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Terminal status on throw (the field incident): a long runner whose body
 * THROWS — the peer going unreachable mid-install (gateway pingable, peer 100%
 * packet loss), the ssh transport rejecting — used to escape every status
 * write and leave the runtime table on "provisioning". The card badge
 * (manager.status) then read "installing" forever next to an already-failed
 * job. Business failures keep writing their own verdicts; these tests pin the
 * throw path: the wrapper lands 'error' + the manager's own message, then the
 * error still propagates to the job layer unchanged.
 */

const sshScript = vi.hoisted(() => ({
  fail: null as null | Error,
}))
vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => {
      if (sshScript.fail) throw sshScript.fail
      throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
    },
    sshRunWithStdin: async (_target: unknown, command: string) => {
      if (sshScript.fail) throw sshScript.fail
      throw new Error(`unexpected ssh: ${command.slice(0, 100)}`)
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

describe('terminal status on throw', () => {
  it('a thrown apply lands error + the message (the badge never sticks on installing)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ocrc-terminal-'))
    try {
      const store = createRemoteInstancesStore(join(root, 'remote-instances.json'), { flushOnExit: false })
      const m = createRemoteInstanceManager({ store })
      const saved = store.upsert({
        host: 'peer', user: 'demo', provision: 'reuse', appVersion: '2.3.3',
        instancePort: 2610, egress: 'direct', enginePath: '/bin/opencode',
      })
      sshScript.fail = new Error('ssh: connect to host peer port 22: Connection timed out')
      await expect(m.apply(saved.id)).rejects.toThrow('Connection timed out')
      const st = m.status(saved.id)
      expect(st?.state).toBe('error')
      expect(st?.detail).toContain('Connection timed out')
    } finally {
      sshScript.fail = null
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a thrown upgrade lands error the same way (same wrapper, same honest badge)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ocrc-terminal-'))
    try {
      const store = createRemoteInstancesStore(join(root, 'remote-instances.json'), { flushOnExit: false })
      const m = createRemoteInstanceManager({ store })
      const saved = store.upsert({
        host: 'peer', user: 'demo', provision: 'reuse', appVersion: '2.3.3',
        instancePort: 2610, egress: 'direct', enginePath: '/bin/opencode',
      })
      sshScript.fail = new Error('ssh: connect to host peer port 22: Connection refused')
      await expect(m.upgrade(saved.id)).rejects.toThrow('Connection refused')
      const st = m.status(saved.id)
      expect(st?.state).toBe('error')
      expect(st?.detail).toContain('Connection refused')
    } finally {
      sshScript.fail = null
      rmSync(root, { recursive: true, force: true })
    }
  })
})

afterEach(() => {
  sshScript.fail = null
})
