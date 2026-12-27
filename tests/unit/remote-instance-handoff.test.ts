import { describe, expect, it } from 'vitest'
import { buildDesktopHandoff, PROXY_DEFAULTS, RECONNECT_DEFAULTS, type RemoteInstance } from '../../src/core/remote-instance.js'

/** The shippable form of the one-click handoff to the desktop app: compute,
 *  validate, and hand over the three items the desktop side needs, once.
 *  What is measured here is what gets handed over — above all, the password
 *  appears only when the profile has one, and the online status is truthful. */

const base: RemoteInstance = {
  id: 'user@192.0.2.5',
  host: '192.0.2.5',
  user: 'user',
  port: 22,
  instancePort: 2610,
  localPort: 4610,
  uiPassword: 'pw-123',
  appVersion: '2.3.3',
  enabled: true,
  reconnect: RECONNECT_DEFAULTS.reconnect,
  restoreOnStart: RECONNECT_DEFAULTS.restoreOnStart,
  replayQueued: RECONNECT_DEFAULTS.replayQueued,
  proxy: PROXY_DEFAULTS,
}

describe('desktop handoff (buildDesktopHandoff)', () => {
  it('online: hands over address/password/ports and says it can be opened right away', () => {
    const h = buildDesktopHandoff(base, { state: 'online', engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' } })
    expect(h.url).toBe('http://127.0.0.1:4610')
    expect(h.port).toBe(4610)
    expect(h.instancePort).toBe(2610)
    expect(h.uiPassword).toBe('pw-123')
    expect(h.running).toBe(true)
    expect(h.engine?.version).toBe('2.0.27')
    expect(h.lines.join('\n')).toContain('address : http://127.0.0.1:4610')
    expect(h.lines.join('\n')).toContain('password : pw-123')
    expect(h.lines.join('\n')).toContain('online — ready to open')
  })

  it('offline: reports the status truthfully and points at up (never hands out an address that leads nowhere)', () => {
    const h = buildDesktopHandoff(base, { state: 'offline' })
    expect(h.running).toBe(false)
    expect(h.lines.join('\n')).toContain('offline')
    expect(h.lines.join('\n')).toContain('ocrc remote up user@192.0.2.5')
  })

  it('no blank password line when the profile has none (points at add); the port default comes from the profile, not a guess', () => {
    const h = buildDesktopHandoff({ ...base, uiPassword: undefined, localPort: 4699 }, undefined)
    expect(h.uiPassword).toBeUndefined()
    expect(h.lines.join('\n')).toContain('not in the profile')
    expect(h.port).toBe(4699)
    expect(h.url).toBe('http://127.0.0.1:4699')
    expect(h.running).toBe(false)
  })
})
