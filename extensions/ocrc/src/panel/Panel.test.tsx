import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { makeHost, type FakeHost } from '../test/host-mock.js'
import { Panel } from './Panel.js'
import { zhCN } from '../shared/locales/zh-CN.js'

/** The host client is the one thing a guest cannot construct itself, so the
 *  module is mocked and the real kit primitives are left in place — the tests
 *  then read the DOM the SDK actually paints. */
const held = vi.hoisted(() => ({ host: null as unknown as FakeHost }))
vi.mock('@openchamber/sdk', async (original) => {
  const actual = await original<typeof import('@openchamber/sdk')>()
  return { ...actual, connectHost: () => held.host.client }
})

const ROW = {
  id: 'user@192.0.2.10', host: '192.0.2.10', user: 'user', port: 22,
  instancePort: 2610, localPort: 4610, appVersion: '2.3.3', name: 'EL7 box',
  enabled: true, reconnect: true, restoreOnStart: true, sshAuth: 'key',
  hasSshPassword: false, provision: 'push', egress: 'auto', hasUiPassword: true,
  status: { state: 'online', url: 'http://127.0.0.1:4610', app: '2.3.3', engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' }, egress: { mode: 'auto', relay: true, reason: 'peer has no direct egress', cached: true } },
}

beforeEach(() => {
  held.host = makeHost({ 'POST /remote-instance': { body: { instances: [ROW] } } })
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute('data-oc-surface')
})

describe('Panel — the server list, one thing', () => {
  it('paints the host theme onto the document root', async () => {
    render(<Panel />)
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--surface-background')).toBe('#0e0e10')
    })
    expect(document.documentElement.style.getPropertyValue('--oc-font')).toBe('system-ui, sans-serif')
    expect(document.documentElement.dataset.ocSurface).toBe('panel')
    expect(document.documentElement.style.colorScheme).toBe('dark')
  })

  it('shows the registered server and no tab bar', async () => {
    render(<Panel />)
    expect(await screen.findByText('EL7 box')).toBeTruthy()
    // The previous generation's four tabs (connection / remote workspaces /
    // config sync / remote instances) are gone: they either sat empty forever
    // or duplicated this card.
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
    for (const gone of ['Connection', 'Remote workspaces', 'Config sync']) {
      expect(screen.queryByText(gone)).toBeNull()
    }
  })

  it('renders every server it is told about', async () => {
    held.host = makeHost({
      'POST /remote-instance': {
        body: {
          instances: [
            ROW,
            { ...ROW, id: 'ubuntu@203.0.113.77', name: 'Ubuntu 26.04', status: { state: 'offline', url: 'http://127.0.0.1:4612', egress: { mode: 'auto', relay: false, reason: 'peer reaches the internet directly', cached: true } } },
          ],
        },
      },
    })
    render(<Panel />)
    expect(await screen.findByText('EL7 box')).toBeTruthy()
    expect(await screen.findByText('Ubuntu 26.04')).toBeTruthy()
  })

  it('sets the document title from the published locale, switching live', async () => {
    held.host = makeHost({}, { locale: 'zh-CN' })
    render(<Panel />)
    expect(document.title).toBe(zhCN.docTitle)
    await act(async () => { held.host.emitLocale('en') })
    expect(document.title).toBe('OCRC Remote')
    await act(async () => { held.host.emitLocale('zh-CN') })
    expect(document.title).toBe(zhCN.docTitle)
  })

  it('rewords the bridge-failure copy per the navigator locale (zh)', async () => {
    // A null client makes connectThemedHost throw synchronously: the panel
    // owns the "still connecting / could not connect" copy in that state, and
    // with no host there is no published locale — navigator carries it.
    held.host = null as unknown as FakeHost
    const nav = window.navigator as { language?: string }
    const original = nav.language
    Object.defineProperty(nav, 'language', { value: 'zh-CN', configurable: true })
    try {
      render(<Panel />)
      expect(await screen.findByText(zhCN.panelBridgeErrorTitle)).toBeTruthy()
      expect(screen.getByText(zhCN.connectingToHost)).toBeTruthy()
    } finally {
      Object.defineProperty(nav, 'language', { value: original, configurable: true })
    }
  })
})
