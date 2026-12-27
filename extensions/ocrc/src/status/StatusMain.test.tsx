import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { makeHost, type FakeHost } from '../test/host-mock.js'
import { zhCN } from '../shared/locales/zh-CN.js'

const held = vi.hoisted(() => ({ host: null as unknown as FakeHost }))
vi.mock('@openchamber/sdk', async (original) => {
  const actual = await original<typeof import('@openchamber/sdk')>()
  return { ...actual, connectHost: () => held.host.client }
})

/**
 * The status rail is **one read-only row of readings per server**
 * (name · state · OpenChamber version · direct / relayed).
 *
 * It once registered controls (dropdown + start/stop) and hung a badge on the
 * rail icon: the host gives this section one row, the three controls wrapped
 * into two rows with an orphaned button, and they duplicated the panel's own
 * buttons. The tests pin today's contract: **no registered controls, no
 * badges, no self-written title**, and unobserved facts render as
 * "unknown / not probed".
 */

const INSTANCE = (over: Record<string, unknown> = {}) => ({
  id: 'user@192.0.2.10', name: 'EL7 box', host: '192.0.2.10', user: 'user', localPort: 4610,
  status: { state: 'online', app: '2.3.3', url: 'http://127.0.0.1:4610', egress: { relay: true, reason: 'peer has no direct egress', cached: true } },
  ...over,
})

function instanceRoute(instances: unknown[], locale?: string) {
  held.host = makeHost({ 'POST /remote-instance': { body: { instances } } }, locale ? { locale } : {})
}

beforeEach(() => {
  instanceRoute([])
  document.documentElement.removeAttribute('style')
})

describe('StatusMain — read-only readings', () => {
  it('one row per server: name, state, OpenChamber version, network', async () => {
    instanceRoute([INSTANCE()])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('EL7 box')).toBeTruthy()
    expect(screen.getByText('Online')).toBeTruthy()
    expect(screen.getByText('OpenChamber 2.3.3 · relayed through this machine')).toBeTruthy()
  })

  it('a direct machine is not painted as a missing relay', async () => {
    instanceRoute([INSTANCE({ status: { state: 'online', app: '2.3.3', egress: { relay: false, reason: 'peer reaches the internet directly', cached: true } } })])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('OpenChamber 2.3.3 · direct')).toBeTruthy()
  })

  it('a customized sync scope shows the read-only badge (bilingual); a default record shows none', async () => {
    const { en } = await import('../shared/locales/en.js')
    instanceRoute([
      INSTANCE({ syncScope: { skills: 'skip', 'AGENTS.md': 'pull' } }),
      INSTANCE({ id: 'ubuntu@203.0.113.77', name: 'Ubuntu 26.04', status: { state: 'offline', app: '2.3.3' } }),
    ])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('EL7 box')).toBeTruthy()
    // Exactly one badge: the customized record only (an empty/absent scope is
    // the default and stays unbadged).
    expect(screen.getAllByText(en.scopeBadge)).toHaveLength(1)
    await act(async () => { held.host.emitLocale('zh-CN') })
    expect(screen.getAllByText(zhCN.scopeBadge)).toHaveLength(1)
    await act(async () => { held.host.emitLocale('en') })
  })

  it('never probed reads "not probed"; no version reads "unknown"', async () => {
    instanceRoute([INSTANCE({ status: { state: 'unknown' } })])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('OpenChamber unknown · not probed')).toBeTruthy()
    expect(screen.getByText('Not checked')).toBeTruthy()
  })

  it('two servers on screen, and no controls, badges, or self-written title', async () => {
    instanceRoute([INSTANCE(), INSTANCE({ id: 'ubuntu@203.0.113.77', name: 'Ubuntu 26.04', status: { state: 'offline', app: '2.3.3', egress: { relay: false, reason: 'direct', cached: true } } })])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('EL7 box')).toBeTruthy()
    expect(screen.getByText('Ubuntu 26.04')).toBeTruthy()
    expect(screen.getByText('Stopped')).toBeTruthy()
    // The host renders the manifest title; this frame never writes a second one.
    expect(screen.queryByText('OCRC Remote')).toBeNull()
    expect(held.host.controls.at(-1) ?? []).toHaveLength(0)
    expect(held.host.badges.filter((b) => b !== null)).toHaveLength(0)
  })

  it('says "no servers yet" when nothing is registered', async () => {
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('No servers yet')).toBeTruthy()
  })

  it('reports a dead service honestly with the fix, not as an empty list', async () => {
    held.host = makeHost({})
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText(/Cannot reach the OCRC background service/)).toBeTruthy()
    expect(screen.getByText(/restarting the OpenChamber desktop app/)).toBeTruthy()
  })

  it('switches every reading to zh-CN live when the host republishes the locale', async () => {
    instanceRoute([INSTANCE()], 'en')
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    expect(await screen.findByText('OpenChamber 2.3.3 · relayed through this machine')).toBeTruthy()
    await act(async () => { held.host.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.stateOnline)).toBeTruthy()
    expect(screen.getByText(`OpenChamber 2.3.3 · ${zhCN.netRelay}`)).toBeTruthy()
    expect(document.title).toBe(zhCN.docTitle)
    await act(async () => { held.host.emitLocale('en') })
    expect(screen.getByText('Online')).toBeTruthy()
    expect(screen.getByText('OpenChamber 2.3.3 · relayed through this machine')).toBeTruthy()
  })

  it('reports the height it needs', async () => {
    instanceRoute([INSTANCE()])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    await waitFor(() => { expect(held.host.heights.length).toBeGreaterThan(0) })
    expect(held.host.heights.at(-1)).toBeGreaterThan(0)
  })

  it('starting uses the info tone class (oc-info blue), never the warn amber', async () => {
    instanceRoute([INSTANCE({ status: { state: 'starting', app: '2.3.3' } })])
    const { StatusMain } = await import('./main.js')
    render(<StatusMain />)
    const word = await screen.findByText('Starting')
    expect(word.className).toContain('oc-info')
    expect(word.className).not.toContain('oc-warn')
  })

  it('pins the label tables: egress policy words, tier words, tone classes (en + zh-CN)', async () => {
    const labels = await import('../shared/instance-labels.js')
    expect(labels.egressModeLabel('auto', 'en')).toBe('Automatic')
    expect(labels.egressModeLabel('relay', 'en')).toBe('Force relay through this machine')
    expect(labels.egressModeLabel('direct', 'en')).toBe('Force direct')
    expect(labels.egressModeLabel(undefined, 'en')).toBe('unknown')
    expect(labels.egressModeLabel('auto', 'zh-CN')).toBe(zhCN.egressAuto)
    expect(labels.egressModeLabel('relay', 'zh-CN')).toBe(zhCN.egressRelay)
    expect(labels.egressModeLabel('direct', 'zh-CN')).toBe(zhCN.egressDirect)
    expect(labels.tierLabel('legacy-glibc217', 'en')).toBe('Legacy compatibility build (terminal component rebuilt for older glibc)')
    expect(labels.tierLabel('modern', 'en')).toBe('Standard build')
    expect(labels.tierLabel(undefined, 'en')).toBe('Not determined')
    expect(labels.tierLabel('legacy-glibc217', 'zh-CN')).toBe(zhCN.tierLegacy)
    expect(labels.tierLabel('modern', 'zh-CN')).toBe(zhCN.tierModern)
    expect(labels.TONE_CLASS.info).toBe('oc-info')
  })
})
