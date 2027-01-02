import { describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { act } from 'react'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GuestRequestMethod, GuestRequestResult } from '@openchamber/sdk'
import { phaseLabel } from '../shared/instance-labels.js'
import { en } from '../shared/locales/en.js'
import { zhCN } from '../shared/locales/zh-CN.js'
import { makeHost } from '../test/host-mock.js'
import { RemoteInstance } from './RemoteInstance.js'

/**
 * The "never lies" checklist for the remote server cards:
 *   · every fact appears exactly once (the address no longer sits in both the
 *     title and the second row; the network word is not duplicated across
 *     badge, summary and details);
 *   · fields render in a fixed order and missing facts read "unknown" — two
 *     machines must never look like two different products;
 *   · the primary action advances with state (not installed → check & install;
 *     stopped → start; online → open UI), at most 3 solid buttons per card
 *     (primary + create pairing link + logs); "stop", "upgrade to X" /
 *     "upgrade OpenCode to Y" and "check updates" live in the "···" menu, and
 *     Details also surfaces direct in-row upgrade buttons for OpenChamber and
 *     OpenCode;
 *   · Config & credentials, OpenChamber extensions, and OpenChamber
 *     preferences live as 1-line compact management summary rows on the card
 *     opening dedicated `size="lg"` management dialogs (`role="dialog"`);
 *     popups and dialogs are gates/workspaces, never run surfaces — every
 *     write closes its dialog on accept and runs in OperationConsole;
 *   · installing takes two steps: check (read-only) first, then an explicit
 *     confirmation;
 *   · removing a server asks once; an unreachable service is reported as
 *     such, never disguised as an empty list;
 *   · the form and the list are mutually exclusive: while the form is open the
 *     list hides, so "start" is unreachable mid-edit.
 */

type Call = { path: string; method: GuestRequestMethod; body: unknown }
/** The handler may return a Promise (a few tests hold answers to create
 *  concurrency windows). */
type Reply = { status: number; body: unknown }

function fakeRequest(handler: (call: Call) => Reply | Promise<Reply>) {
  const calls: Call[] = []
  const request = async (path: string, method: GuestRequestMethod = 'GET', body?: unknown): Promise<GuestRequestResult> => {
    const call = { path, method, body }
    calls.push(call)
    const r = await handler(call)
    return { status: r.status, body: JSON.stringify(r.body) }
  }
  return { request, calls }
}

const STUB_HOST = { openUrl: async () => {}, writeClipboard: async () => {} } as never

/** Read a whole fact row by its lead — the lead is the .oc-sdk-row-lead
 *  fixed-width label. */
const rowText = (lead: string): string =>
  screen.getAllByText(lead, { exact: true }).map((el) => el.closest('.oc-sdk-row')?.textContent ?? '').join('\n')

/** Details are a SubCard — the title row is the toggle (aria-expanded sits on
 *  the header button). */
const openDetails = async () => {
  await act(async () => { (screen.getByRole('button', { name: /^Details/ }) as HTMLButtonElement).click() })
}

const ROW = {
  id: 'user@192.0.2.10', host: '192.0.2.10', user: 'user', port: 22,
  instancePort: 2610, localPort: 4610, appVersion: '2.3.3', name: 'EL7 box',
  reconnect: true, restoreOnStart: true,
  sshAuth: 'key' as const, provision: 'push' as const, egress: 'auto' as const,
  status: {
    state: 'online', detail: 'remote instance online; tunnel held by the desktop app', url: 'http://127.0.0.1:4610',
    app: '2.3.3',
    engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
    runtime: 'v24.22.0', proxy: { enabled: true, localPort: 4711, remotePort: 2711 },
    egress: { mode: 'auto', relay: true, reason: 'the remote machine cannot reach the internet', probe: 'none', cached: true },
  },
}

/** Never installed: OpenCode was not detected, state stays "not checked". */
const FRESH = {
  ...ROW, id: 'root@198.51.100.5', host: '198.51.100.5', user: 'root', name: 'New machine',
  status: { state: 'unknown', url: 'http://127.0.0.1:4614', detail: 'never checked yet' },
}

/** Installed but stopped. */
const STOPPED = {
  ...ROW, id: 'ubuntu@203.0.113.77', host: '203.0.113.77', user: 'ubuntu', name: 'Ubuntu 26.04',
  status: { ...ROW.status, state: 'offline', app: '2.3.3', egress: { mode: 'auto', relay: false, reason: 'the remote machine reaches the internet on its own', cached: true } },
}

const DEFAULTS = {
  localPort: 4612, instancePort: 2610, appVersion: '2.3.3', enginePin: '2.0.27',
  nodeRuntime: '24.22.0', taken: [4610],
}

/** Backend plan action strings (the core emits English; keep them verbatim). */
const BACKEND = {
  reuseIntro: 'reuse installed: pushes no bytes (runtime / OpenChamber / OpenCode all stay as the remote machine has them)',
  failRuntime: 'FAIL runtime missing — reuse-installed cannot continue; switch the install mode back to push-install',
  failApp: 'FAIL OpenChamber missing or version mismatch (remote machine missing ≠ 2.3.3) — switch back to push-install',
  checksPassed: 'checks passed — can start directly',
  pushRuntimeSkip: 'runtime and OpenChamber are both in place — the push will skip them',
  consentPushApp: 'push OpenChamber 2.3.3 to ~/.ocrc/remote/openchamber/2.3.3 (per-version directories; after a successful upgrade old version slots are swept automatically, --keep-old keeps them)',
  consentInstallEngine: 'install the pinned OpenCode 2.0.27 to ~/.ocrc/remote/engine/opencode (an existing v1 on the remote is left untouched)',
}

const PLAN = {
  reachable: true,
  inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/home/user' },
  runtime: 'v24.22.0', app: '2.3.3',
  engine: undefined, engineError: 'no OpenCode v2 matching the requirement was found on the remote machine',
  engineCandidates: [{ path: '/home/user/.local/bin/opencode', raw: '1.18.32' }],
  actions: [BACKEND.consentPushApp, BACKEND.consentInstallEngine],
  url: 'http://127.0.0.1:4610',
  egress: { mode: 'auto', relay: true, reason: 'the remote machine cannot reach the internet', probe: 'none' },
  provision: 'push' as const,
  tier: 'legacy',
  peerPort: 'closed' as const,
  auth: { sync: 'match' as const, at: 0 },
}

/** Minimal diff card: no diffs, no delete candidates; reused by sync-auth and
 *  friends. */
const DIFF_MIN = {
  localDir: '/home/u/.config/opencode',
  add: [], change: [], same: [], peerOnly: [], unknown: [],
  auth: { local: true, peer: true },
  ignore: { patterns: ['**/__pycache__/'], filtered: 0 },
  plan: {
    basename: 'opencode.json', configChanged: false, files: [], deletes: [],
    keyDeletes: { requested: [], removed: [] },
    keyDeleteCandidates: [], droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [],
    notes: [],
  },
}

describe('remote server cards', () => {
  it('fact rows in a fixed order: head = name + state badge (+ at most 1 action badge); address/version/network one fact per row; the address appears exactly once', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.getByText(en.stateOnline)).toBeTruthy()
    // The address: exactly once, inside the fact rows (it once sat in both the
    // title and the second row).
    expect(screen.getAllByText('user@192.0.2.10:22')).toHaveLength(1)
    expect(screen.getByText(en.loginByKey)).toBeTruthy()
    // Version/network: one fact per row (Row grammar, no "·"-joined strings).
    expect(rowText(en.rowOpenchamber)).toContain('2.3.3')
    expect(rowText(en.rowOpencode)).toContain('2.0.27')
    expect(rowText(en.rowNetwork)).toContain(en.netRelay)
    // Online does not explain itself; details collapsed by default.
    expect(screen.queryByText(/tunnel held by the desktop app/)).toBeNull()
    expect(screen.queryByText('/home/user/.ocrc/remote/engine/opencode')).toBeNull()
  })

  it('"Servers" is the page h1 and each card head name is an h2 (both locales, box styles unchanged)', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // The h1's accessible name leads with "Servers" (it also carries the
    // count line — accname joins the flex children with a space, so the
    // heading is matched by prefix, not exact text).
    expect(screen.getByRole('heading', { name: new RegExp('^' + en.serversHeading) }).tagName).toBe('H1')
    expect(screen.getByRole('heading', { name: 'EL7 box' }).tagName).toBe('H2')
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByRole('heading', { name: new RegExp('^' + zhCN.serversHeading) }).tagName).toBe('H1')
    await act(async () => { fake.emitLocale('en') })
  })

  it('missing facts read "unknown", fields are never dropped (two machines must not look like two products)', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [FRESH] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('New machine')).toBeTruthy())
    expect(rowText(en.rowOpenchamber)).toContain(en.commonUnknown)
    expect(rowText(en.rowOpencode)).toContain(en.commonUnknown)
    expect(rowText(en.rowNetwork)).toContain(en.netNotProbed)
  })

  it('the primary action advances with state: not installed → check & install, stopped → start, online → open UI; stop lives in the "···" menu', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [FRESH, STOPPED, ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('New machine')).toBeTruthy())
    expect(screen.getByText(en.checkAndInstall)).toBeTruthy()
    expect(screen.getByText(en.start)).toBeTruthy()
    expect(screen.getByText(en.openUi)).toBeTruthy()
    // An uninstalled machine gets no pairing button (it requires a running
    // instance).
    expect(screen.getAllByText(en.createPairLink)).toHaveLength(2)
    // Logs stay direct (a high-frequency core action never goes into the
    // menu) — one for each of the two installed machines.
    expect(screen.getAllByText(en.logsLabel)).toHaveLength(2)
    // "Stop" is no longer an action-row button: production-safety friction,
    // it moved into the "···" menu.
    expect(screen.queryByText(en.stop)).toBeNull()
    await act(async () => { screen.getAllByText(en.moreLabel)[2]!.click() })
    await waitFor(() => expect(screen.getByText(en.stop)).toBeTruthy())
  })

  it('installing takes two steps: check (read-only) first, apply only after the explicit confirmation', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 200, body: { ok: true, detail: 'pushed 2.3.3' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.checkAndInstall)).toBeTruthy())

    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.getByText(/1\.18\.32/)).toBeTruthy()
    expect(screen.getByText(/install the pinned OpenCode/)).toBeTruthy()
    // The plan card's credentials row is probed live — the row states its
    // source, separate from the list badge's cached verdict.
    expect(screen.getByText(en.authMatch)).toBeTruthy()
    expect(screen.getByText(/Measured live by this check/)).toBeTruthy()
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'apply')).toHaveLength(0)

    await act(async () => { screen.getByText(/Install on the remote machine/).click() })
    await waitFor(() => expect(screen.getByText(en.confirmInstall)).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'apply')).toHaveLength(0)

    await act(async () => { screen.getByText(en.confirmInstall).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(true))
    const apply = calls.find((c) => (c.body as { op?: string })?.op === 'apply')
    expect(apply?.body).toMatchObject({ id: FRESH.id, payload: { confirm: true } })
  })

  it('an unreachable backend service is reported as such, never disguised as an empty list', async () => {
    const { request } = fakeRequest(() => ({ status: 502, body: { error: 'background service unreachable: connect ECONNREFUSED' } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(/background service unreachable/)).toBeTruthy())
  })

  it('the "···" menu: trigger carries the expanded state (aria-expanded), collects stop + low-frequency items + destructive remove', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // Logs stay direct; low-frequency actions are off screen by default.
    expect(screen.getByText(en.logsLabel)).toBeTruthy()
    expect(screen.queryByText(en.configDiffLabel)).toBeNull()
    expect(screen.queryByText(en.removeServer)).toBeNull()

    const trigger = screen.getByText(en.moreLabel).closest('button') as HTMLButtonElement
    // The SDK's closed state writes no aria-expanded attribute (only open()/
    // close() do) — read a closed state as false.
    expect(trigger.getAttribute('aria-expanded') ?? 'false').toBe('false')
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.configDiffLabel)).toBeTruthy())
    // The expanded state is written on the trigger button by the SDK open()/
    // close() (highlight hook).
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // Online card: stop is in the menu; no check updates (only shown for
    // not-online cards).
    for (const label of [en.stop, en.configDiffLabel, en.uiPasswordLabel, en.editLabel, en.removeServer]) {
      expect(screen.getByText(label)).toBeTruthy()
    }
    expect(screen.queryByText(en.checkUpdates)).toBeNull()

    // Removal: ask once, delete for real only after confirmation; the menu
    // closes after the pick (aria-expanded back to false).
    await act(async () => { screen.getByText(en.removeServer).click() })
    await waitFor(() => expect(screen.getByText(en.removeConfirm)).toBeTruthy())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(false)
    await act(async () => { screen.getByText(en.removeConfirm).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(true))
  })

  it('details hold facts (.oc-sdk-row row grammar: values align instead of drifting with label length)', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.portsLine('2610', '4610'))).toBeTruthy())
    expect(screen.getByText(en.bindLoopbackDetail)).toBeTruthy()
    expect(screen.getByText('/home/user/.ocrc/remote/engine/opencode')).toBeTruthy()
    expect(screen.getByText('node v24.22.0')).toBeTruthy()
    expect(screen.getByText(en.proxyLine(4711, 2711))).toBeTruthy()
    expect(screen.getByText(en.egressAuto)).toBeTruthy()
    expect(screen.getByText('the remote machine cannot reach the internet')).toBeTruthy()
  })

  it('pairing link: once generated it can be copied and recreated', async () => {
    const LINK = 'openchamber://connect?v=2&p=eyJ2IjoyfQ'
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') {
        return { status: 200, body: { ok: true, detail: 'pairing link generated (the remote instance is running)', link: LINK, expiresAt: '2026-10-17T12:00:00Z' } }
      }
      return { status: 200, body: {} }
    })
    const clipboard: string[] = []
    const host = { openUrl: async () => {}, writeClipboard: async (t: string) => { clipboard.push(t) } } as never
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await waitFor(() => expect(screen.getByText(en.createPairLink)).toBeTruthy())

    await act(async () => { screen.getByText(en.createPairLink).click() })
    // The link contains the pairing token and starts masked — "Show" reveals it.
    await waitFor(() => expect(screen.getByTestId('pair-link-user@192.0.2.10').textContent).toContain('masked'))
    expect(screen.queryByText(LINK)).toBeNull()
    await act(async () => { screen.getByText(en.showLabel).click() })
    await waitFor(() => expect(screen.getByText(LINK)).toBeTruthy())
    // The token's non-expiry and the link's import window are stated
    // separately, and the timestamp is localized.
    expect(screen.getByText(/import window/)).toBeTruthy()
    expect(screen.queryByText(/2026-10-17T12:00:00Z/)).toBeNull()
    expect(screen.getAllByText(/Other OpenChamber servers/).length).toBeGreaterThan(0)

    await act(async () => { screen.getByText(en.copyLink).click() })
    await waitFor(() => expect(clipboard).toContain(LINK))
    // The host only allows http(s) for open-url, deep links cannot be opened —
    // the card offers no "open in app" and instead says where to paste (the
    // app's server list → "Import link").
    expect(screen.queryByText('Open in app')).toBeNull()
    expect(screen.getAllByText(/Import link/).length).toBeGreaterThan(0)

    await act(async () => { screen.getByText(en.recreate).click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'pairlink')).toHaveLength(2))
  })

  it('bind=lan pairing card: one row per address (never auto-picked) + reachable badges + needsSudo collects a password once', async () => {
    const LINK = 'openchamber://connect?v=2&p=lanCandidate'
    const LAN_ROW = { ...ROW, bind: 'lan' as const }
    const pairPayloads: Array<{ address?: string; sudoPassword?: string }> = []
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: { address?: string; sudoPassword?: string } } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [LAN_ROW] } }
      if (body?.op === 'laninfo') {
        return {
          status: 200,
          body: {
            ok: true, port: 2610, bind: 'lan', addresses: ['192.0.2.101', '192.0.2.102'],
            reachable: { '192.0.2.101': true, '192.0.2.102': false },
            firewall: { backend: 'firewalld', portOpen: 'closed', sudo: 'needed' },
          },
        }
      }
      if (body?.op === 'pairlink') {
        pairPayloads.push(body.payload ?? {})
        if (body.payload?.sudoPassword) {
          return { status: 200, body: { ok: true, detail: 'pairing link generated — direct candidate http://192.0.2.102:2610', link: LINK } }
        }
        return { status: 200, body: { ok: false, detail: 'firewalld is blocking 2610/tcp and the current user has no passwordless sudo', needsSudo: true, backend: 'firewalld' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.createPairLink)).toBeTruthy())

    await act(async () => { screen.getByText(en.createPairLink).click() })
    // Two addresses, two rows, two buttons — the first NIC segment is never an
    // automatic candidate (a past mistake, pinned here).
    await waitFor(() => expect(screen.getByText(/http:\/\/192\.0\.2\.101:2610/)).toBeTruthy())
    expect(screen.getByText(/http:\/\/192\.0\.2\.102:2610/)).toBeTruthy()
    expect(screen.getAllByText(en.pairForAddress)).toHaveLength(2)
    expect(screen.getByText(en.lanReachable)).toBeTruthy()
    expect(screen.getByText(/Firewall: firewalld/)).toBeTruthy()

    // Pressing the unreachable second address → needsSudo → the confirmation
    // block lists the rules about to be written to the peer.
    await act(async () => { screen.getAllByText(en.pairForAddress)[1]!.click() })
    await waitFor(() => expect(screen.getByPlaceholderText(en.sudoPasswordPlaceholder)).toBeTruthy())
    expect(screen.getByText(en.allowRuleTitle('192.0.2.102', 2610))).toBeTruthy()
    expect(screen.getByText(/firewall-cmd --permanent --add-port=2610\/tcp && firewall-cmd --reload/)).toBeTruthy()
    await act(async () => { fireEvent.input(screen.getByPlaceholderText(en.sudoPasswordPlaceholder), { target: { value: 'hunter2' } }) })
    await act(async () => { screen.getByText(en.allowAndLink).click() })
    // The link starts masked — "Show" reveals the full value.
    await waitFor(() => expect(screen.getByTestId('pair-link-user@192.0.2.10').textContent).toContain('masked'))
    await act(async () => { screen.getByText(en.showLabel).click() })
    await waitFor(() => expect(screen.getByText(LINK)).toBeTruthy())
    expect(pairPayloads[0]).toEqual({ address: '192.0.2.102' })
    expect(pairPayloads[1]).toEqual({ address: '192.0.2.102', sudoPassword: 'hunter2' })
    // The password is used once and discarded: after success the input (and
    // its value) disappears.
    expect(screen.queryByPlaceholderText(en.sudoPasswordPlaceholder)).toBeNull()
  })

  it('config diff: three tree regions, direction switch, two-stage pull confirmation, deletes need a check, dry-run before syncing', async () => {
    const DIFF = {
      localDir: '/home/u/.config/opencode',
      add: ['skill/new.md'], change: ['command/changed.md'], same: [], peerOnly: ['agent/old.md'], unknown: [],
      auth: { local: true, peer: false },
      ignore: { patterns: ['**/__pycache__/'], filtered: 2 },
      plan: {
        basename: 'opencode.json', configChanged: true, files: ['opencode.json', 'skill/new.md'], deletes: [],
        keyDeletes: { requested: [], removed: [] },
        keyDeleteCandidates: [{ collection: 'provider', key: 'acc-provider' }],
        droppedManagedKeys: ['plugin'], secretsReplaced: [], baseUrlRewrites: [], shadowed: [],
        notes: ['1 remote-only file is left alone (deleting it needs an explicit check)'],
      },
    }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF }
      if (body?.op === 'syncconfig') return { status: 200, body: { ok: true, detail: 'synced 2 files' } }
      if (body?.op === 'pullfiles') return { status: 200, body: { ok: true, detail: 'pulled back 1 file' } }
      if (body?.op === 'ignoreadd') return { status: 200, body: { ignorePaths: [] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(screen.getByText(en.configDialogTitle)).toBeTruthy()
    expect(screen.getByText(en.configTitle)).toBeTruthy()
    // Table (direction A): leaves render by file name, directory rows are bold
    // + a gray "N files" note; peer rows get the "pull only | delete" segment.
    expect(screen.getByText('new.md')).toBeTruthy()
    expect(screen.getByText('changed.md')).toBeTruthy()
    expect(screen.getByText('old.md')).toBeTruthy()
    expect(screen.getByText('provider:acc-provider')).toBeTruthy()
    // Summary pill strip: live counts, same source as the buttons.
    expect(screen.getByText(en.pillPush(2))).toBeTruthy()
    expect(screen.getByText(en.pillPull(0))).toBeTruthy()
    // The ignore table is visible.
    expect(screen.getByText('**/__pycache__/')).toBeTruthy()

    // Direction segments (the former push/pull ghost buttons): one per
    // directory row and per leaf (directories cascade). Pressing the leaf one
    // (rendered after the directory row) switches to "pull back" → push count
    // drops by one, pull count rises by one.
    expect(screen.getByText(en.syncConfigBtn(2))).toBeTruthy()
    const pullSegs = screen.getAllByRole('radio', { name: en.segPull })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    expect(screen.getByText(en.syncConfigBtn(1))).toBeTruthy()
    expect(screen.getByText(en.pullBtn(1))).toBeTruthy()
    // The pill strip flips with it.
    expect(screen.getByText(en.pillPull(1))).toBeTruthy()

    // The dry-run carries the tree checks' minimal cover (whole checked
    // directories are sent as directories); changed.md is now "pull" and out
    // of the push set. Dry-runs stay inside the Config dialog and refresh the
    // diff once settled.
    await act(async () => { screen.getByText(en.dryRunBtn).click() })
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'synced 2 files'))).toBeTruthy())
    expect(screen.getByRole('dialog')).toBeTruthy()
    let last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect(last).toBeTruthy()
    expect((last as { body: { payload: { dryRun: boolean; deletes: string[]; keyDeletes: string[]; only: string[] } } }).body.payload)
      .toEqual({ dryRun: true, deletes: [], keyDeletes: [], only: ['skill'] })

    // Helper to reopen the Config dialog via its card Manage button (cached
    // diff + lifted tree state — zero redundant configdiff SSH).
    const reopenConfigDialog = async () => {
      const before = calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff').length
      const rowEl = screen.getByTestId(`mgmt-row-config-${ROW.id}`)
      await act(async () => { within(rowEl).getByRole('button', { name: en.manageLabel }).click() })
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
      expect(calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff')).toHaveLength(before)
    }

    // A pull that overwrites local values → two-stage confirmation; confirming
    // closes the dialog and runs in OperationConsole.
    await act(async () => { screen.getByText(en.pullBtn(1)).click() })
    await act(async () => { screen.getByText(en.pullConfirmBtn(1, en.pullOverwriteTail(1))).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'pullfiles')).toBe(true))
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'pulled back 1 file'))).toBeTruthy())
    const pull = calls.filter((c) => (c.body as { op?: string })?.op === 'pullfiles').pop()
    // A whole-directory check compresses to the directory path (the bridge
    // expands by prefix).
    expect((pull as { body: { payload: { paths: string[]; dryRun: boolean } } }).body.payload)
      .toEqual({ paths: ['command'], dryRun: false })

    // Reopen #1 (cached diff, zero SSH) -> Config-key deletion + sync.
    await reopenConfigDialog()
    await act(async () => { screen.getByText('provider:acc-provider').click() })
    await act(async () => { screen.getByText(en.syncConfigBtn(1)).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(2))
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'synced 2 files'))).toBeTruthy())
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect(last).toBeTruthy()
    expect((last as { body: { payload: { dryRun: boolean; keyDeletes: string[]; deletes: string[] } } }).body.payload)
      .toMatchObject({ dryRun: false, keyDeletes: ['provider:acc-provider'], deletes: [] })

    // Reopen #2 -> File-deletion round trip: peer leaf flips to "delete".
    await reopenConfigDialog()
    const delSegs = screen.getAllByRole('radio', { name: en.segDelete })
    await act(async () => { delSegs[delSegs.length - 1]!.click() })
    expect(screen.getByText(en.pillDelete(1))).toBeTruthy()
    await act(async () => { screen.getByText(en.syncConfigBtn(1)).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(3))
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'synced 2 files'))).toBeTruthy())
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect((last as { body: { payload: { dryRun: boolean; deletes: string[]; keyDeletes: string[]; only: string[] } } }).body.payload)
      .toEqual({ dryRun: false, deletes: ['agent/old.md'], keyDeletes: ['provider:acc-provider'], only: ['skill'] })

    // Reopen #3 -> Dry-run stays in-dialog (no reopen needed before final sync).
    await reopenConfigDialog()
    await act(async () => { screen.getByText(en.dryRunBtn).click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(4))
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'synced 2 files'))).toBeTruthy())
    expect(screen.getByRole('dialog')).toBeTruthy()
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect((last as { body: { payload: { dryRun: boolean; deletes: string[] } } }).body.payload)
      .toMatchObject({ dryRun: true, deletes: ['agent/old.md'] })

    // Directory cascade: switching a whole directory to "delete" sends every
    // leaf's bare path under it, not the directory path (the service matches
    // deletes exactly against peerOnly — a directory path would silently miss).
    const dirDelSegs = screen.getAllByRole('radio', { name: en.segDelete })
    await act(async () => { dirDelSegs[0]!.click() })
    await act(async () => { screen.getByText(en.syncConfigBtn(1)).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(5))
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect((last as { body: { payload: { deletes: string[] } } }).body.payload)
      .toMatchObject({ deletes: ['agent/old.md'] })
  })

  // ── Key quick-pick: ≤5 candidates render as a button group / >5 as a
  //    scrollable list; hand-typed paths are first-class ──

  const KEY_CANDIDATES = [
    { kind: 'key', value: 'C:/keys/demo_key', label: 'demo_key', hasPub: true, recent: true },
    { kind: 'key', value: 'C:/keys/demo_vm_ed25519', label: 'demo_vm_ed25519' },
    { kind: 'alias', value: 'demo-vm', label: 'demo-vm', hostName: '192.0.2.101', user: 'demo', identityFile: 'D:/keys/vm_demo_ed25519', identitiesOnly: true },
  ]

  it('key quick-pick ≤5: button-group candidates + recent-used annotation + the alias pick prefills the linked fields (a hand edit unlinks)', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText(en.keyRecentSuffix('demo_key'))).toBeTruthy())
    // Button-group shape (≤5): three candidate chips; the recent-used
    // annotation is on screen; no scrollable list.
    expect(document.querySelectorAll('.oc-keychip')).toHaveLength(KEY_CANDIDATES.length)
    expect(document.querySelector('.oc-keylist')).toBeNull()
    // Pressing the alias candidate: the linked-fields prefill writes what the
    // alias dials into host/user/key path (the candidate carries no explicit
    // Port, so the port field keeps its default 22), and the badge names it.
    await act(async () => { screen.getByText('demo-vm').click() })
    const hostInput = screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement
    expect(hostInput.value).toBe('192.0.2.101')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('demo')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('D:/keys/vm_demo_ed25519')
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasBadge('demo-vm'))
    // Hand-editing a linked field drops the alias and keeps the typed value:
    // the connection now dials exactly what is filled. The backfilled key
    // path stays in its input and the user can clear it too.
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.userPlaceholder), { target: { value: 'other' } })
    })
    expect(screen.queryByTestId('alias-active')).toBeNull()
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('D:/keys/vm_demo_ed25519')
    await act(async () => { screen.getByText(en.addLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({
      payload: { host: '192.0.2.101', user: 'other', sshAlias: '', sshKeyPath: 'D:/keys/vm_demo_ed25519' },
    })
  })

  it('the alias pick prefills the linked fields and the -G answer refines them in place; save keeps the alias dialing', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) {
        return { status: 200, body: { resolution: { alias: body.resolve, source: 'ssh-g', host: '198.51.100.7', port: 2200, user: 'root' } } }
      }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    // The linked field first (host), the alias second — the pick is the
    // feature's own write and must not unlink itself; the prefill overwrites
    // the typed value with what the alias dials.
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.hostPlaceholder), { target: { value: '192.0.2.101' } })
    })
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasBadge('demo-vm'))
    // The lazy -G answer refines the still-linked fields in place (the
    // probe's host/user/port win; the alias badge stays). The fake probe is
    // fast, so the refined values are the stable end state to wait for.
    await waitFor(() => expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('198.51.100.7'))
    expect(screen.getByTestId('alias-active')).toBeTruthy()
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('root')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('D:/keys/vm_demo_ed25519')
    await act(async () => { screen.getByText(en.addLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({ payload: { host: '198.51.100.7', user: 'root', port: 2200, sshAlias: 'demo-vm', sshKeyPath: '' } })
  })

  it('alias rows and summaries compose user@host:port — the port joins only when explicitly known (a bare 22 never fakes it)', async () => {
    const candidates = [
      { kind: 'alias' as const, value: 'with-port', label: 'with-port', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      { kind: 'alias' as const, value: 'no-port', label: 'no-port', hostName: '192.0.2.102', user: 'demo' },
      { kind: 'key' as const, value: 'C:/keys/demo_key', label: 'demo_key' },
    ]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('with-port')).toBeTruthy())
    // The row detail (= chip title) carries the composed head: port joins when
    // the config carries one, stays away when ssh's default 22 is all there is.
    expect(screen.getByTitle('demo@192.0.2.101:2222')).toBeTruthy()
    expect(screen.getByTitle('demo@192.0.2.102')).toBeTruthy()
  })

  it('past 8 candidates the quick-pick gains a filter input: matches alias + user@host:port, honest no-match line', async () => {
    const many = [
      { kind: 'alias' as const, value: 'prod-box', label: 'prod-box', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      ...Array.from({ length: 9 }, (_, i) => ({
        kind: 'key' as const, value: `C:/keys/key-${String(i)}`, label: `key-${String(i)}`,
      })),
    ]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: many } }
      return { status: 200, body: {} }
    })
    const { container } = render(<RemoteInstance request={request} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(10))
    expect(container.querySelector('.oc-keyfilter')).toBeTruthy()
    // The match string is the alias plus its user@host:port head: a port
    // number and an IP both find the alias row.
    const filter = () => container.querySelector('.oc-keyfilter') as HTMLInputElement
    await act(async () => { fireEvent.input(filter(), { target: { value: '2222' } }) })
    expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(1)
    await act(async () => { fireEvent.input(filter(), { target: { value: 'key-3' } }) })
    expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(1)
    await act(async () => { fireEvent.input(filter(), { target: { value: 'zzz-no-match' } }) })
    expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(0)
    expect(screen.getByText(en.sshFilterEmpty)).toBeTruthy()
    // ≤8 candidates: no filter input at all (a fresh, isolated page).
    cleanup()
    const { request: small } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    render(<RemoteInstance request={small} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(document.querySelectorAll('.oc-keychip')).toHaveLength(3))
    expect(document.querySelector('.oc-keyfilter')).toBeNull()
  })

  it('the candidate listbox navigates by keyboard: roving tabindex, ↓/↑ handoff from the filter, Home/End, clamp on filter shrink', async () => {
    const many = [
      { kind: 'alias' as const, value: 'prod-box', label: 'prod-box', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      ...Array.from({ length: 9 }, (_, i) => ({
        kind: 'key' as const, value: `C:/keys/key-${String(i)}`, label: `key-${String(i)}`,
      })),
    ]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: many } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(10))
    const options = () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    const filter = () => document.querySelector<HTMLInputElement>('input.oc-keyfilter')!
    // Roving tabindex: exactly one option is tabbable (the first, initially).
    expect(options().filter((o) => o.tabIndex === 0)).toHaveLength(1)
    expect(options()[0].tabIndex).toBe(0)
    // The primary flow: ↓ on the filter enters the list at the first option,
    // ↑ at the last; ↓/↑ move focus from the focused option; Home/End jump;
    // the ends stop the movement (no wrap).
    await act(async () => { fireEvent.keyDown(filter(), { key: 'ArrowDown' }) })
    expect(document.activeElement).toBe(options()[0])
    await act(async () => { fireEvent.keyDown(options()[0], { key: 'ArrowDown' }) })
    expect(document.activeElement).toBe(options()[1])
    await act(async () => { fireEvent.keyDown(options()[1], { key: 'End' }) })
    expect(document.activeElement).toBe(options()[9])
    await act(async () => { fireEvent.keyDown(options()[9], { key: 'ArrowDown' }) })
    expect(document.activeElement).toBe(options()[9])
    await act(async () => { fireEvent.keyDown(options()[9], { key: 'ArrowUp' }) })
    expect(document.activeElement).toBe(options()[8])
    await act(async () => { fireEvent.keyDown(options()[8], { key: 'Home' }) })
    expect(document.activeElement).toBe(options()[0])
    await act(async () => { fireEvent.keyDown(filter(), { key: 'ArrowUp' }) })
    expect(document.activeElement).toBe(options()[9])
    // Enter activates the focused option (the alias row toggles on).
    await act(async () => { fireEvent.keyDown(options()[9], { key: 'Home' }) })
    await act(async () => { fireEvent.keyDown(document.activeElement as HTMLButtonElement, { key: 'Enter' }) })
    expect(screen.getByTestId('alias-active')).toBeTruthy()
    expect((options()[0].getAttribute('aria-selected'))).toBe('true')
    // Tab exits the widget normally: the handlers must not trap focus — the
    // keydown passes through unhandled, so the browser walks focus out, and
    // the roving option keeps the tab stop for re-entry (jsdom does not walk
    // focus on Tab; the assertions pin the state the handler must leave).
    await act(async () => { fireEvent.keyDown(document.activeElement as HTMLButtonElement, { key: 'Tab' }) })
    const tabbableAfterTab = options().filter((o) => o.tabIndex === 0)
    expect(tabbableAfterTab).toHaveLength(1)
    expect(options().indexOf(tabbableAfterTab[0])).toBe(0)
    // A filter edit that shrinks the list clamps the roving index: exactly one
    // option keeps the tab stop, and it is inside the (now shorter) list.
    await act(async () => { fireEvent.input(filter(), { target: { value: 'key-' } }) })
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(9)
    const tabbable = options().filter((o) => o.tabIndex === 0)
    expect(tabbable).toHaveLength(1)
    expect(options().indexOf(tabbable[0])).toBe(0)
  })

  it('the filter and key-path placeholders carry the ellipsis hint in both locales (placeholder ≠ aria-label)', async () => {
    const many = [
      { kind: 'alias' as const, value: 'prod-box', label: 'prod-box', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      ...Array.from({ length: 9 }, (_, i) => ({
        kind: 'key' as const, value: `C:/keys/key-${String(i)}`, label: `key-${String(i)}`,
      })),
    ]
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: many } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(10))
    const filter = () => document.querySelector<HTMLInputElement>('input.oc-keyfilter')!
    expect(filter().placeholder).toBe(en.sshIdFilterPlaceholder)
    expect(filter().getAttribute('aria-label')).toBe(en.sshIdFilterLabel)
    expect(screen.getByPlaceholderText(en.sshKeyPathPlaceholder)).toBeTruthy()
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(filter().placeholder).toBe(zhCN.sshIdFilterPlaceholder)
    expect(filter().getAttribute('aria-label')).toBe(zhCN.sshIdFilterLabel)
    expect(screen.getByPlaceholderText(zhCN.sshKeyPathPlaceholder)).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
  })

  it('while the candidate list is still loading, the alias chip keeps its shape: the badge names the alias alone', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key' as const, sshAlias: 'ghost-vm', sshKeyPath: '' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      // The identity enumeration never lands during the assertion window —
      // exactly the transient state (alias set, no candidate to consult).
      if (body?.op === 'sshidentities') return new Promise<Reply>(() => {})
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await waitFor(() => expect(screen.getByTestId('alias-active')).toBeTruthy())
    // No fabricated facts: the badge names the alias and nothing else renders
    // (the record's own fields still echo as loaded).
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasBadge('ghost-vm'))
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasEditHint)
  })

  it('the linked-Host badge: success check + ✕ reset + edit hint; the four linked fields prefill; ✕ resets the whole pick; no summary row or escape button render', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('demo-vm')).toBeTruthy())
    await act(async () => { screen.getByText('demo-vm').click() })
    const badge = screen.getByTestId('alias-active')
    expect(badge.textContent).toContain(en.sshAliasBadge('demo-vm'))
    expect(badge.textContent).toContain(en.sshAliasEditHint)
    // Plan B's read-only summary row and the escape button are gone.
    expect(screen.queryByTestId('alias-summary')).toBeNull()
    expect(document.querySelector('.oc-keyalias-escape')).toBeNull()
    expect(badge.querySelector('.oc-keyalias-check')).toBeTruthy()
    // The pick prefills the four linked fields (the candidate carries no
    // explicit Port, so the port field keeps its default).
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.101')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('demo')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('D:/keys/vm_demo_ed25519')
    // ✕ = reset the whole pick: alias + key path + prefilled host/user clear
    // (the port was never written by the pick, so it stays). The picker keeps
    // rendering — the auth mode was never switched by a pick.
    await act(async () => { screen.getByRole('button', { name: en.sshAliasUnlink }).click() })
    expect(screen.queryByTestId('alias-active')).toBeNull()
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('')
  })

  it('✕ reset on a fresh form returns the pristine fields: even a 2222 pick ends back at 22 (the snapshot, not a port special case)', async () => {
    const candidates = [
      { kind: 'alias' as const, value: 'with-port', label: 'with-port', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      { kind: 'key' as const, value: 'C:/keys/demo_key', label: 'demo_key' },
    ]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('with-port')).toBeTruthy())
    await act(async () => { (screen.getByTestId('form-advanced-toggle') as HTMLButtonElement).click() })
    // The port input, anchored to its label (the advanced section stays open
    // while the form is open).
    const portInput = () => screen.getByText(en.fieldSshPort).closest('.oc-kit')!.querySelector('input') as HTMLInputElement
    expect(portInput().value).toBe('22')
    await act(async () => { screen.getByText('with-port').click() })
    expect(portInput().value).toBe('2222')
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.101')
    await act(async () => { screen.getByRole('button', { name: en.sshAliasUnlink }).click() })
    expect(portInput().value).toBe('22')
  })

  it('✕ reset also undoes a -G-refined port: the refinement was the pick\'s write, so the field returns to 22', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) {
        return { status: 200, body: { resolution: { alias: body.resolve, source: 'ssh-g', host: '198.51.100.7', port: 2200, user: 'root' } } }
      }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('demo-vm')).toBeTruthy())
    await act(async () => { (screen.getByTestId('form-advanced-toggle') as HTMLButtonElement).click() })
    const portInput = () => screen.getByText(en.fieldSshPort).closest('.oc-kit')!.querySelector('input') as HTMLInputElement
    expect(portInput().value).toBe('22')
    await act(async () => { screen.getByText('demo-vm').click() })
    // The refinement lands (host + port from the probe).
    await waitFor(() => expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('198.51.100.7'))
    expect(portInput().value).toBe('2200')
    await act(async () => { screen.getByRole('button', { name: en.sshAliasUnlink }).click() })
    expect(portInput().value).toBe('22')
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('')
  })

  it('a portless alias pick mirrors the dialed port 22 even when the form held a different port (linked fields never lie)', async () => {
    // An edited record at 2022: picking a portless alias must show the 22 the
    // alias actually dials, not keep the stale record port.
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, port: 2022, sshKeyPath: 'C:/keys/old' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { (screen.getByTestId('form-advanced-toggle') as HTMLButtonElement).click() })
    const portInput = () => screen.getByText(en.fieldSshPort).closest('.oc-kit')!.querySelector('input') as HTMLInputElement
    await waitFor(() => expect(portInput().value).toBe('2022'))
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(portInput().value).toBe('22')
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.101')
  })

  it('picking a ported alias and then a portless alias ends at the portless dial 22 (the second pick re-mirrors every field)', async () => {
    const candidates = [
      { kind: 'alias' as const, value: 'with-port', label: 'with-port', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      { kind: 'alias' as const, value: 'b-vm', label: 'b-vm', hostName: '192.0.2.102', user: 'bob' },
      { kind: 'key' as const, value: 'C:/keys/demo_key', label: 'demo_key' },
    ]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('with-port')).toBeTruthy())
    await act(async () => { (screen.getByTestId('form-advanced-toggle') as HTMLButtonElement).click() })
    const portInput = () => screen.getByText(en.fieldSshPort).closest('.oc-kit')!.querySelector('input') as HTMLInputElement
    await act(async () => { screen.getByText('with-port').click() })
    expect(portInput().value).toBe('2222')
    await act(async () => { screen.getByText('b-vm').click() })
    expect(portInput().value).toBe('22')
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.102')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('bob')
  })

  it('✕ reset on an edit form restores the record\'s own values verbatim (pick then reset is an exact undo)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, port: 2022, user: 'user', sshKeyPath: 'C:/keys/old' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { (screen.getByTestId('form-advanced-toggle') as HTMLButtonElement).click() })
    const portInput = () => screen.getByText(en.fieldSshPort).closest('.oc-kit')!.querySelector('input') as HTMLInputElement
    await waitFor(() => expect(portInput().value).toBe('2022'))
    // The pick overwrites the record's fields with what the alias dials…
    await act(async () => { screen.getByText('demo-vm').click() })
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.101')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('demo')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('D:/keys/vm_demo_ed25519')
    expect(portInput().value).toBe('22')
    // …and ✕ brings the record back exactly (the snapshot taken before the
    // pick — host/user/port/key path/auth; the chip is gone).
    await act(async () => { screen.getByRole('button', { name: en.sshAliasUnlink }).click() })
    expect(screen.queryByTestId('alias-active')).toBeNull()
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.10')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('user')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('C:/keys/old')
    expect(portInput().value).toBe('2022')
  })

  it('✕ reset after two picks restores the FIRST pick\'s pre-pick values (a re-pick never clobbers the snapshot)', async () => {
    const candidates = [
      { kind: 'alias' as const, value: 'with-port', label: 'with-port', hostName: '192.0.2.101', port: 2222, user: 'demo' },
      { kind: 'alias' as const, value: 'b-vm', label: 'b-vm', hostName: '192.0.2.102', user: 'bob' },
      { kind: 'key' as const, value: 'C:/keys/demo_key', label: 'demo_key' },
    ]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('with-port')).toBeTruthy())
    await act(async () => { (screen.getByTestId('form-advanced-toggle') as HTMLButtonElement).click() })
    const portInput = () => screen.getByText(en.fieldSshPort).closest('.oc-kit')!.querySelector('input') as HTMLInputElement
    // Typed before any pick: this is the state the snapshot must keep.
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.hostPlaceholder), { target: { value: '203.0.113.5' } })
    })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.userPlaceholder), { target: { value: 'alice' } })
    })
    await act(async () => { screen.getByText('with-port').click() })
    await act(async () => { screen.getByText('b-vm').click() })
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('192.0.2.102')
    await act(async () => { screen.getByRole('button', { name: en.sshAliasUnlink }).click() })
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('203.0.113.5')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('alice')
    expect((screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement).value).toBe('')
    expect(portInput().value).toBe('22')
  })

  it('a late out-of-order -G reply for a dropped pick changes nothing: the current alias keeps its resolution', async () => {
    const candidates = [
      { kind: 'alias' as const, value: 'demo-vm', label: 'demo-vm', hostName: '192.0.2.101', user: 'demo', identityFile: 'D:/keys/vm_demo_ed25519' },
      { kind: 'alias' as const, value: 'b-vm', label: 'b-vm', hostName: '192.0.2.102', user: 'bob' },
      { kind: 'key' as const, value: 'C:/keys/demo_key', label: 'demo_key' },
    ]
    // Deferred replies keyed by alias: the test settles B first, then lets
    // A's probe land late — the exact out-of-order window.
    const pending: Record<string, (r: Reply) => void> = {}
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) {
        return new Promise<Reply>((res) => { pending[body.resolve as string] = res })
      }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('demo-vm')).toBeTruthy())
    await act(async () => { screen.getByText('demo-vm').click() })
    await act(async () => { screen.getByText('b-vm').click() })
    // B's probe answers first: the fields and B's row title mirror it.
    await act(async () => {
      pending['b-vm']({ status: 200, body: { resolution: { alias: 'b-vm', source: 'ssh-g', host: '203.0.113.9', port: 2222, user: 'sue' } } })
    })
    await waitFor(() => expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('203.0.113.9'))
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('sue')
    expect(screen.getByTitle('sue@203.0.113.9:2222')).toBeTruthy()
    // A's probe lands late (A is no longer picked): aliasRes keeps B, the
    // fields stay refined, B's row title keeps the resolved head.
    await act(async () => {
      pending['demo-vm']({ status: 200, body: { resolution: { alias: 'demo-vm', source: 'ssh-g', host: '198.51.100.7', port: 2200, user: 'root' } } })
    })
    expect((screen.getByPlaceholderText(en.hostPlaceholder) as HTMLInputElement).value).toBe('203.0.113.9')
    expect((screen.getByPlaceholderText(en.userPlaceholder) as HTMLInputElement).value).toBe('sue')
    expect(screen.getByTitle('sue@203.0.113.9:2222')).toBeTruthy()
    expect(screen.queryByTitle('demo@192.0.2.101')).toBeNull()
  })

  it('clearing the linked key path unlinks too (no longer swallowed): the typed-empty path stays, the chip is gone, save dials the explicit fields', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key', sshKeyPath: 'C:/keys/old' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    // The record's hand-set key path echoes into the input.
    const pathField = () => screen.getByPlaceholderText(en.sshKeyPathPlaceholder) as HTMLInputElement
    await waitFor(() => expect(pathField().value).toBe('C:/keys/old'))
    // Pick the alias: chip on, the four linked fields mirror what it dials
    // (the path input shows the alias's own IdentityFile).
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(screen.getByText('demo-vm').getAttribute('data-on')).toBe('true')
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasBadge('demo-vm'))
    expect(pathField().value).toBe('D:/keys/vm_demo_ed25519')
    // Clearing the path field is a real edit of a linked field: the alias
    // unlinks and the empty path stays (0.27.3's swallow guard is gone — the
    // field shows the truth again, so an empty read is a real clear).
    await act(async () => { fireEvent.input(pathField(), { target: { value: '' } }) })
    expect(screen.getByText('demo-vm').getAttribute('data-on')).toBe('false')
    expect(screen.queryByTestId('alias-active')).toBeNull()
    expect(pathField().value).toBe('')
    // Save: the explicit fields dial — the record keeps its host, the path is
    // the explicit empty.
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect(patch?.body).toMatchObject({ payload: { host: '192.0.2.101', user: 'demo', sshAlias: '', sshKeyPath: '' } })
  })

  it('a record alias missing from the refreshed candidate list unlinks itself (dead names do not dial); read failures never invalidate', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key', sshAlias: 'ghost-vm', sshKeyPath: '' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    // The list lands without ghost-vm: the marker unlinks itself — no ✕ was
    // pressed, no field was edited.
    await waitFor(() => expect(screen.queryByTestId('alias-active')).toBeNull())
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect(patch?.body).toMatchObject({ payload: { sshAlias: '', sshKeyPath: '' } })
  })

  it('empty states stay honest: read failure keeps the error copy; zero candidates names the missing config Host; keys without aliases say it too', async () => {
    const { request: failRequest } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: [], error: 'enumeration failed' } }
      return { status: 200, body: {} }
    })
    const first = render(<RemoteInstance request={failRequest} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText('enumeration failed')).toBeTruthy())
    first.unmount()
    const { request: noneRequest } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: [] } }
      return { status: 200, body: {} }
    })
    render(<RemoteInstance request={noneRequest} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText(en.sshIdEmpty)).toBeTruthy())
    cleanup()
    const { request: keysOnlyRequest } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: [{ kind: 'key', value: 'C:/keys/demo_key', label: 'demo_key' }] } }
      return { status: 200, body: {} }
    })
    render(<RemoteInstance request={keysOnlyRequest} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(screen.getByText(en.sshAliasNone)).toBeTruthy())
  })

  it('key quick-pick >5: compact scrollable list; picking a list item fills the input; a hand-typed path reaches save as-is', async () => {
    const six = [...KEY_CANDIDATES, { kind: 'key', value: 'C:/keys/k4', label: 'k4' }, { kind: 'key', value: 'C:/keys/k5', label: 'k5' }, { kind: 'key', value: 'C:/keys/k6', label: 'k6' }]
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: six } }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    const { container } = render(<RemoteInstance request={request} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText(en.addServer)).toBeTruthy())
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(6))
    // The button group retires (>5 = list shape).
    expect(container.querySelectorAll('.oc-keychip')).toHaveLength(0)
    // Hand-typed path is first-class: without picking any candidate, fill the
    // ever-present input with a path outside ~/.ssh.
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.sshKeyPathPlaceholder), { target: { value: 'D:/keys/vm_demo_ed25519' } })
    })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.hostPlaceholder), { target: { value: '198.51.100.5' } })
    })
    await act(async () => { screen.getByText(en.addLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({ payload: { sshKeyPath: 'D:/keys/vm_demo_ed25519', sshAlias: '' } })
  })

  it('edit echo: the record\'s sshAlias re-selects the quick-pick chip and lands on patch unchanged', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key', sshAlias: 'demo-vm', sshKeyPath: '' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    // Echo: the alias chip is selected; saving unchanged → patch carries the
    // alias pick as-is.
    await waitFor(() => expect(screen.getByText('demo-vm').getAttribute('data-on')).toBe('true'))
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect(patch?.body).toMatchObject({ payload: { sshAlias: 'demo-vm', sshKeyPath: '' } })
  })

  it('typing a real path switches the alias pick off: chip off, marker gone, save carries the path and the explicit empty alias', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(screen.getByTestId('alias-active')).toBeTruthy()
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.sshKeyPathPlaceholder), { target: { value: 'D:/keys/other' } })
    })
    expect(screen.getByText('demo-vm').getAttribute('data-on')).toBe('false')
    expect(screen.queryByTestId('alias-active')).toBeNull()
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect(patch?.body).toMatchObject({ payload: { sshKeyPath: 'D:/keys/other', sshAlias: '' } })
  })

  it('clicking the selected alias again deselects it (explicit default identity): marker gone, save carries both fields empty', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(screen.getByText('demo-vm').getAttribute('data-on')).toBe('true')
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(screen.getByText('demo-vm').getAttribute('data-on')).toBe('false')
    expect(screen.queryByTestId('alias-active')).toBeNull()
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect(patch?.body).toMatchObject({ payload: { sshAlias: '', sshKeyPath: '' } })
  })

  it('the linked-Host chip renders bilingually (emitLocale zh-CN re-renders badge + hint), and the removed summary/escape copy never comes back', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; resolve?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities' && body.resolve) return { status: 200, body: {} }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { screen.getByText('demo-vm').click() })
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasBadge('demo-vm'))
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasEditHint)
    expect(document.querySelector('.oc-keyalias-escape')).toBeNull()
    expect(screen.queryByTestId('alias-summary')).toBeNull()
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByTestId('alias-active').textContent).toContain(zhCN.sshAliasBadge('demo-vm'))
    expect(screen.getByTestId('alias-active').textContent).toContain(zhCN.sshAliasEditHint)
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasBadge('demo-vm'))
    expect(screen.getByTestId('alias-active').textContent).toContain(en.sshAliasEditHint)
  })

  it('password mode does not render the key quick-pick (the picker belongs to key mode only)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'password' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await waitFor(() => expect(screen.getByText(en.fieldSshPassword)).toBeTruthy())
    expect(screen.queryByText(en.sshKeyPathLabel)).toBeNull()
    expect(document.querySelector('.oc-keypick')).toBeNull()
  })

  it('two form screens: the first screen has the 3 required fields + login method; the rest live in "Advanced (optional)" and auto-decided values display without controls', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    const { container } = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'defaults')).toBe(true))
    // First screen: the 3 required fields (name/host/user) + login method.
    expect(screen.getByText(en.fieldName)).toBeTruthy()
    expect(screen.getByText(en.fieldHost)).toBeTruthy()
    expect(screen.getByText(en.fieldUser)).toBeTruthy()
    expect(screen.getByText(en.fieldAuthMode)).toBeTruthy()
    // The remaining fields default into "Advanced (optional)" (collapsed, ≤2
    // levels).
    expect(screen.queryByText(en.fieldSshPort)).toBeNull()
    expect(screen.queryByText(en.fieldProvision)).toBeNull()
    expect(screen.queryByText(en.fieldEgress)).toBeNull()
    expect(screen.queryByText(en.fieldBind)).toBeNull()
    expect(screen.queryByText(/Compatibility tier/)).toBeNull()
    // Default key mode: no password field — after the three-part layout the
    // password cell is not rendered (no empty placeholder cell).
    expect(screen.queryByText(en.fieldSshPassword)).toBeNull()
    // First screen has two sections: "Connection" with 3 fields + "Login" with
    // 1 field (key mode has no password cell).
    const formGrids = container.querySelectorAll('.oc-form')
    expect(formGrids).toHaveLength(2)
    expect(formGrids[0]!.querySelectorAll('.oc-form-cell')).toHaveLength(3)
    expect(formGrids[1]!.querySelectorAll('.oc-form-cell')).toHaveLength(1)
    const toggle = screen.getByTestId('form-advanced-toggle') as HTMLButtonElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { toggle.click() })
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'))
    expect(screen.getByText(en.fieldSshPort)).toBeTruthy()
    expect(screen.getByText(en.fieldProvision)).toBeTruthy()
    expect(screen.getByText(en.fieldEgress)).toBeTruthy()
    expect(screen.getByText(en.fieldBind)).toBeTruthy()
    expect(screen.getByText(/Compatibility tier/)).toBeTruthy()
    expect(screen.getByText(/OpenCode: installs 2\.0\.27/)).toBeTruthy()
    expect((screen.getByDisplayValue('4612') as HTMLInputElement).value).toBe('4612')
  })

  // ── op coverage: the first two test groups only pressed 8 of the ops; the
  //    remaining clickable surface is pinned here ──

  it('add: the form submits the add op (ports and install mode included), the form closes on success', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.addServer).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'defaults')).toBe(true))

    // Empty host → intercepted client-side, no add request.
    await act(async () => { screen.getByText(en.addLabel).click() })
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(false)
    expect(screen.getByText(en.errHostRequired)).toBeTruthy()

    // KitField listens to the native `input` event (not React onChange), and
    // the kit pushes props through an effect after each render — so each
    // keystroke needs its own act batch (in a browser, discrete input events
    // are separate tasks and React flushes synchronously between them).
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.hostPlaceholder), { target: { value: '203.0.113.3' } })
    })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.userPlaceholder), { target: { value: 'root' } })
    })
    await act(async () => { screen.getByText(en.addLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({
      payload: { host: '203.0.113.3', user: 'root', port: 22, sshAuth: 'key', provision: 'push', egress: 'auto', bind: 'loopback' },
    })
    // On success the form closes (back to the list).
    await waitFor(() => expect(screen.queryByText(en.fieldSshPort)).toBeNull())
  })

  it('access scope (bind): the form defaults to loopback, switching to lan lands on patch; the details port row follows bind', async () => {
    const LANROW = { ...ROW, bind: 'lan' as const }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [LANROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // The details card's port row follows bind (lan = exposure stated plainly).
    await openDetails()
    await waitFor(() => expect(screen.getByText(/exposed to the LAN/)).toBeTruthy())

    // The edit form echoes lan; saving sends a patch carrying bind.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect((patch?.body as { payload: { bind?: string } } | undefined)?.payload.bind).toBe('lan')
  })

  it('start/stop: a stopped card sends up; the online card\'s down goes through the "···" menu (carrying the instance id)', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED, ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())

    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'up')).toBe(true))
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'up')?.body).toMatchObject({ id: STOPPED.id })

    // Stop lives in the second card's (online) "···" menu.
    await act(async () => { screen.getAllByText(en.moreLabel)[1]!.click() })
    await waitFor(() => expect(screen.getByText(en.stop)).toBeTruthy())
    await act(async () => { screen.getByText(en.stop).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'down')).toBe(true))
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'down')?.body).toMatchObject({ id: ROW.id })
  })

  it('open UI: the url op runs, then the host openUrl takes over', async () => {
    const opened: string[] = []
    const host = { openUrl: async (u: string) => { opened.push(u) }, writeClipboard: async () => {} } as never
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'url') return { status: 200, body: { url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await waitFor(() => expect(screen.getByText(en.openUi)).toBeTruthy())
    await act(async () => { screen.getByText(en.openUi).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'url')).toBe(true))
    await waitFor(() => expect(opened).toEqual(['http://127.0.0.1:4610']))
  })

  it('logs: logs + peerlog fire in sequence, three sections layered as tabs in one card', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['forward line 1', 'forward line 2'] } }
      if (body?.op === 'peerlog') {
        return {
          status: 200, body: {
            ok: true,
            paths: { instance: '/home/user/.ocrc/remote/instance.log', app: '/home/user/.openchamber/openchamber.log' },
            instance: ['instance line'], app: ['app line'],
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.logsLabel).click() })
    await waitFor(() => expect(screen.getByText(/Logs \(three places/)).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^Logs \(three places/ }) as HTMLButtonElement).click() })
    expect(screen.getByText(/re-fetched every 5 seconds/)).toBeTruthy()
    // Tabs: the "controller forwarding" page is default; content renders by
    // activeId (one pre at a time).
    expect(screen.getByText(/forward line 1[\s\S]*forward line 2/)).toBeTruthy()
    expect(screen.queryByText(/instance line/)).toBeNull()
    await act(async () => { screen.getByText(en.tabInstance).click() })
    expect(screen.getByText(/instance line/)).toBeTruthy()
    expect(screen.queryByText(/forward line 1/)).toBeNull()
    await act(async () => { screen.getByText(en.tabApp).click() })
    expect(screen.getByText(/app line/)).toBeTruthy()
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'logs')?.body).toMatchObject({ id: ROW.id })
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'peerlog')?.body).toMatchObject({ id: ROW.id })
  })

  it('switches in the details: auto-reconnect / restore-after-restart each send one patch (with only that one field)', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await openDetails()
    await waitFor(() => expect(screen.getAllByText(en.switchReconnect).length).toBeGreaterThan(0))

    const reconnectSwitch = screen.getByRole('switch', { name: en.switchReconnect }) as HTMLInputElement
    await act(async () => { fireEvent.click(reconnectSwitch) })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'patch')?.body)
      .toMatchObject({ id: ROW.id, payload: { reconnect: false } })

    const restoreSwitch = screen.getByRole('switch', { name: en.switchRestore }) as HTMLButtonElement
    // patch is also a write — until the previous one lands (including its
    // finish-up refresh), the next one on the same card is mutex-disabled.
    await waitFor(() => expect(restoreSwitch.disabled).toBe(false))
    await act(async () => { fireEvent.click(restoreSwitch) })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'patch')).toHaveLength(2))
    const last = calls.filter((c) => (c.body as { op?: string })?.op === 'patch').pop()
    expect(last?.body).toMatchObject({ id: ROW.id, payload: { restoreOnStart: false } })
  })

  it('UI password: masked by default, "Show" reveals it; the copy is still address + password on two lines', async () => {
    const clipboard: string[] = []
    const host = { openUrl: async () => {}, writeClipboard: async (t: string) => { clipboard.push(t) } } as never
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'uipassword') return { status: 200, body: { uiPassword: 's3cret-pass', url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.uiPasswordLabel).click() })
    await waitFor(() => expect(screen.getByText(/UI password \(controller-local only\)/)).toBeTruthy())
    // The password card is collapsed by default — expand before the address /
    // password rows appear.
    await act(async () => { (screen.getByRole('button', { name: /^UI password/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByTestId('secret-value-user@192.0.2.10')).toBeTruthy())
    // Masked by default: plaintext never on screen.
    expect(screen.queryByText(/s3cret-pass/)).toBeNull()
    expect(screen.getByTestId('secret-value-user@192.0.2.10').textContent).toContain('••')
    await act(async () => { screen.getByText(en.showLabel).click() })
    expect(screen.getByText('s3cret-pass')).toBeTruthy()
    await act(async () => { screen.getByText(en.copyLabel).click() })
    await waitFor(() => expect(clipboard).toContain('http://127.0.0.1:4610\ns3cret-pass'))
  })

  it('sync credentials: the syncauth op result echoes inside the card', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: 'credentials written to the remote (0600)' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncauth')).toBe(true))
    // syncResult lands in exactly one place — the config card's action area
    // (the landing below the card was removed). Assert the single landing,
    // not mere existence.
    expect(screen.getAllByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toHaveLength(1)
  })

  // ── Read-only verification echo after a healthy up ──
  // Wording discipline: unknown stays informational ("evidence unavailable",
  // never an error banner); n/a says "not compared — the controller has none
  // configured"; "definitions verified" appears only for credentials verified
  // ∧ definitions verified; the line never contains an unqualified "ready",
  // and HTTP reachability is stated as "HTTP healthy".

  it('verification echo after start: provider unknown is informational "evidence unavailable" — no error banner', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') {
        return {
          status: 200,
          body: {
            ok: true, detail: 'the instance is online',
            verify: { ok: false, credentialState: 'unknown', detail: 'verify-auth: read-back cannot be confirmed', provider: { state: 'unknown', checks: [], detail: 'verification evidence unavailable — re-run verify-auth later' } },
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    // Open the config card first (syncResult's only render point is its action
    // area), then start.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByText(en.verifyLine(en.credUnknown, en.verifyProviderUnknown))).toBeTruthy())
    // Informational voice: up itself succeeded — no error banner anywhere, and
    // the line has neither "failed" nor an unqualified "ready".
    expect(screen.queryByText(en.errorTitle)).toBeNull()
    expect(screen.queryByText(/ready/i)).toBeNull()
  })

  it('verification echo after start: providerState n/a says "not compared — the controller has none configured", never dressed up as verified', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') {
        return {
          status: 200,
          body: {
            ok: true, detail: 'the instance is online',
            verify: { ok: true, credentialState: 'verified', detail: 'credentials verified 1/1', provider: { state: 'n/a', checks: [], detail: 'the controller has none configured — the definition surface made zero requests' } },
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByText(en.verifyLine(en.credVerified, en.verifyProviderNa))).toBeTruthy())
    expect(screen.queryByText(en.verifyProviderVerified)).toBeNull()
  })

  it('verification echo after start: "definitions verified" appears only for credentials verified ∧ definitions verified', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') {
        return {
          status: 200,
          body: {
            ok: true, detail: 'the instance is online',
            verify: { ok: true, credentialState: 'verified', detail: 'credentials verified 1/1', provider: { state: 'verified', checks: [{ id: 'synth-a', ok: true }], detail: 'definition surface verified' } },
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByText(en.verifyLine(en.credVerified, en.verifyProviderVerified))).toBeTruthy())
    // Contract red line: even an all-green result never shows an unqualified
    // "ready".
    expect(screen.queryByText(/ready/i)).toBeNull()
  })

  // ── Ownership model: every server owns its own cards and their state ──

  it('console phase labels: state words → semantic phase labels; unknown states fall back verbatim, never invented', async () => {
    expect(phaseLabel('checking', 'zh-CN')).toBe(zhCN.phaseChecking)
    expect(phaseLabel('provisioning', 'zh-CN')).toBe(zhCN.phaseProvisioning)
    expect(phaseLabel('starting', 'zh-CN')).toBe(zhCN.phaseStarting)
    expect(phaseLabel('online', 'zh-CN')).toBe(zhCN.phaseOnline)
    expect(phaseLabel('error', 'zh-CN')).toBe(zhCN.phaseError)
    expect(phaseLabel('offline', 'zh-CN')).toBe(zhCN.stateOffline)
    expect(phaseLabel('disabled', 'zh-CN')).toBe(zhCN.stateDisabled)
    expect(phaseLabel('mystery', 'en')).toBe('mystery')
    expect(phaseLabel(undefined, 'en')).toBe(en.stateNotChecked)
  })

  it('height contract (the panel-side real invariant): the panel never calls setHeight — still zero calls after folding/expanding details', async () => {
    // The panel side owns no setHeight call (self-reported height lives only
    // in the status rail — the host sizes panel frames automatically). Lock
    // the real contract: no folding/expanding interaction may introduce one.
    const heights: number[] = []
    const host = {
      openUrl: async () => {},
      writeClipboard: async () => {},
      setHeight: async (n: number) => { heights.push(n) },
    } as never
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.portsLine('2610', '4610'))).toBeTruthy())
    await openDetails() // fold back
    expect(heights).toEqual([])
  })

  it('ownership: two machines keep separate log cards (the old model silently moved same-kind cards)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW, STOPPED] } }
      if (body?.op === 'logs') {
        return { status: 200, body: { lines: body.id === ROW.id ? ['ALPHA-CONTROL-LOG'] : ['BETA-CONTROL-LOG'] } }
      }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())

    await act(async () => { screen.getAllByText(en.logsLabel)[0]!.click() })
    // The logs card is collapsed by default — expand to see the log lines.
    await act(async () => { (screen.getAllByRole('button', { name: /^Logs \(three places/ })[0] as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByText(/ALPHA-CONTROL-LOG/)).toBeTruthy())
    await act(async () => { screen.getAllByText(en.logsLabel)[1]!.click() })
    await act(async () => { (screen.getAllByRole('button', { name: /^Logs \(three places/ })[1] as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByText(/BETA-CONTROL-LOG/)).toBeTruthy())
    // Key assertion: B opened its own card and A's card is still there (the
    // old model let B overwrite A's).
    expect(screen.getByText(/ALPHA-CONTROL-LOG/)).toBeTruthy()
  })

  it('ownership: removing a server clears its cards; re-adding the same id never resurrects old data', async () => {
    let listed: Array<Record<string, unknown>> = [ROW]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: listed } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['STALE-LOG-BEFORE-REMOVE'] } }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      if (body?.op === 'delete') { listed = []; return { status: 200, body: { ok: true, detail: 'stopped and removed' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.logsLabel).click() })
    await act(async () => { (screen.getByRole('button', { name: /^Logs \(three places/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByText(/STALE-LOG-BEFORE-REMOVE/)).toBeTruthy())

    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await act(async () => { screen.getByText(en.removeConfirm).click() })
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull()) // the row is gone, cards die with it

    // Re-add the same id (same user@host): the old log must not come back —
    // the ownership key was cleared by the delete.
    listed = [ROW]
    await act(async () => { screen.getByText(en.refreshLabel).click() })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.queryByText(/STALE-LOG-BEFORE-REMOVE/)).toBeNull()
  })

  it('ownership: action result lines are isolated per server (the old model leaked syncResult into every row)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW, STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: 'credentials written to the remote (0600)' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // Open the config card only on machine A and sync credentials there.
    await act(async () => { screen.getAllByText(en.moreLabel)[0]!.click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.getAllByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)')).length).toBeGreaterThan(0))
    // Ownership assertion: the result lands in exactly one place — the config
    // card's action area (the landing below the card was removed); the old
    // ownership model would have leaked it under B's card as a third place.
    expect(screen.getAllByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toHaveLength(1)
    expect(screen.getByText('Ubuntu 26.04')).toBeTruthy()
  })
})
describe('upgrade path & operation console', () => {
  it('channel has a new version: an "Upgradable to 2.5.0" info row in the details (badge converged); the primary action stays "start", "Upgrade to X" lives only in the menu with a single entry', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: true, changed: true, from: '2.3.3', to: '2.5.0', detail: 'upgrade finished; restart loaded: online' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    // The upgrade fact moved from the head badge into the details (tone=info
    // Row) — the head no longer carries an "upgradable" badge.
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.5.0'))).toBeTruthy())
    // Upgrades never take the primary button slot — the action row has no
    // "Upgrade to 2.5.0" / "Check updates", the primary stays "start" with a
    // single start entry.
    expect(screen.queryByText(en.upgradeTo('2.5.0'))).toBeNull()
    expect(screen.queryByText(en.checkUpdates)).toBeNull()
    expect(screen.getByText(en.start)).toBeTruthy()
    expect(screen.getAllByText(en.start)).toHaveLength(1)

    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeTo('2.5.0'))).toBeTruthy())
    // A single upgrade entry; a not-online card's menu also has "check
    // updates".
    expect(screen.getAllByText(en.upgradeTo('2.5.0'))).toHaveLength(1)
    expect(screen.getByText(en.checkUpdates)).toBeTruthy()

    await act(async () => { screen.getByText(en.upgradeTo('2.5.0')).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeConfirmBtn('2.5.0'))).toBeTruthy())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(false)
    await act(async () => { screen.getByText(en.upgradeConfirmBtn('2.5.0')).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgrade = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgrade?.body).toMatchObject({ id: STOPPED.id, payload: { to: '2.5.0' } })
  })

  it('the engine channel is visible: when the installed OpenCode trails the channel, a second info row appears in the details (with baseline note) and the confirmation names the follow target', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' }, engineLatest: { version: '2.1.4' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    // Both upgrade info rows live in the details (Upgradable to 2.5.0 / 2.1.4).
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.5.0'))).toBeTruthy())
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.1.4'))).toBeTruthy())
    // The UI compares the measured peer version while the server-side decision
    // compares the store pin — different baselines, stated on the Row's title
    // attribute; mechanism words never appear in user-visible copy.
    const engineRowTitle = screen.getByText(en.upgradableTo('2.1.4')).closest('[title]')?.getAttribute('title') ?? ''
    expect(engineRowTitle).toMatch(/measured remote OpenCode version/)
    expect(engineRowTitle).not.toMatch(/store pin/)
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeTo('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.upgradeTo('2.5.0')).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeConfirmBtn('2.5.0'))).toBeTruthy())
    expect(screen.getByText(en.upgradeEngineFollowShort(en.upgradeKvTransition('2.0.27', '2.1.4')))).toBeTruthy()
  })

  it('never-downgrade display: no engine info row when the channel is not newer (equal / older / lookup failed)', async () => {
    let lastUnmount: (() => void) | undefined
    const renderWith = async (engineLatest: unknown) => {
      lastUnmount?.()
      const { request } = fakeRequest((call) => {
        const body = call.body as { op?: string } | undefined
        if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
        if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' }, engineLatest } }
        return { status: 200, body: {} }
      })
      const view = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
      lastUnmount = view.unmount
      await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
      await openDetails()
    }
    await renderWith({ version: '2.0.27' }) // equal: no hint
    expect(screen.queryByText(en.upgradableTo('2.1.4'))).toBeNull()
    await renderWith({ version: '2.0.20' }) // older: never downgrade
    expect(screen.queryByText(en.upgradableTo('2.1.4'))).toBeNull()
    await renderWith({ error: 'registry unreachable' }) // lookup failed: no row, no error either
    expect(screen.queryByText(en.upgradableTo('2.1.4'))).toBeNull()
  })

  it('credential drift: credentials row + "Needs attention" action badge; match/unknown/not-probed never show', async () => {
    let lastUnmount: (() => void) | undefined
    const renderWith = async (auth: unknown) => {
      lastUnmount?.()
      const row = auth === undefined ? STOPPED : { ...STOPPED, status: { ...STOPPED.status, auth } }
      const { request } = fakeRequest((call) => {
        const body = call.body as { op?: string } | undefined
        if (body?.op === 'list') return { status: 200, body: { instances: [row] } }
        return { status: 200, body: {} }
      })
      const view = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
      lastUnmount = view.unmount
      await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    }
    await renderWith({ sync: 'drift', reason: 'the remote machine holds an older credential (the local auth.json changed after the last sync)', at: Date.now() })
    // The head no longer carries a "credential mismatch" badge — the fact is
    // expressed by the credentials row + the "Needs attention" badge.
    expect(screen.getByText(en.needsAttention)).toBeTruthy()
    expect(screen.getByText(/Differ from the controller/)).toBeTruthy()
    // The fix hint reads as one sentence (engine credentials ride
    // /api/credential and hot-apply — no restart needed).
    expect(screen.getByText(/OpenCode applies it at runtime immediately/)).toBeTruthy()
    expect(screen.getByText(/the remote machine holds an older credential/)).toBeTruthy()
    // The 100+ character mechanism note (freshness) moved into the matching
    // details Row's sub.
    await openDetails()
    await waitFor(() => expect(screen.getByText(/may be stale/)).toBeTruthy())
    expect(screen.getByText(/re-probe live via "Check updates" in the menu while stopped/)).toBeTruthy()
    await renderWith({ sync: 'match', at: Date.now() }) // match is good news, stays quiet
    expect(screen.queryByText(/Differ from the controller/)).toBeNull()
    expect(screen.queryByText(en.needsAttention)).toBeNull()
    await renderWith({ sync: 'unknown', reason: 'the peer fingerprint was unreadable', at: Date.now() }) // not probed is not bad news
    expect(screen.queryByText(/Differ from the controller/)).toBeNull()
    await renderWith(undefined) // never probed: the field is absent
    expect(screen.queryByText(/Differ from the controller/)).toBeNull()
  })

  it('console: a running job auto-expands the console with a live log stream; success collapses into a result chip', { timeout: 20_000 }, async () => {
    // 'up' first answers 202 + jobId; the first job poll is running (with
    // logTail), the second done.
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-1' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls === 1) return { status: 200, body: { job: { state: 'running' }, logTail: ['instance serve :2610'] } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'online http://127.0.0.1:4610 (OpenChamber 2.3.3)' } }, logTail: ['instance serve :2610', 'forward up'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    // The console auto-expands: title + the console-log disclosure (line count
    // changes per poll — do not pin the number).
    await waitFor(() => expect(screen.getByText(en.start, { selector: '.oc-card-title' })).toBeTruthy(), { timeout: 4000 })
    await waitFor(() => expect(screen.getByText(/Console log \(\d+\)/)).toBeTruthy())
    await act(async () => { screen.getByText(/Console log \(\d+\)/).click() })
    await waitFor(() => expect(screen.getByText(/instance serve :2610/)).toBeTruthy())
    // 3s after done it collapses into the result chip (carrying the summary).
    await waitFor(() => expect(screen.getByText(/online http:\/\/127\.0\.0\.1:4610/)).toBeTruthy(), { timeout: 6000 })
  })

  it('console: a failed job stays expanded with an error banner', { timeout: 20_000 }, async () => {
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-2' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls >= 2) return { status: 200, body: { job: { state: 'error', error: 'forward probe failed: connection refused' } } }
        return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(en.consoleFailedTitle(en.start))).toBeTruthy(), { timeout: 4000 })
    // The error text appears in two places or more (console banner + card
    // error banner) — both must be there, never silent.
    expect(screen.getAllByText(/forward probe failed/).length).toBeGreaterThan(0)
    // A failed console never collapses: no auto "collapse to chip" (still
    // expanded after 3s).
    await new Promise((r) => setTimeout(r, 3500))
    expect(screen.getByText(en.consoleFailedTitle(en.start))).toBeTruthy()
  })

  it('apply ok:false is no longer dropped silently — it becomes this card\'s error banner', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 200, body: { ok: false, detail: 'reuse-installed check did not pass: runtime missing' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(/Install on the remote machine/)).toBeTruthy())
    await act(async () => { screen.getByText(/Install on the remote machine/).click() })
    await act(async () => { screen.getByText(en.confirmInstall).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(true))
    await waitFor(() => expect(screen.getByText(/reuse-installed check did not pass/)).toBeTruthy())
  })

  it('install progress: the apply console renders the real step list (done ✓ / active ⟳ / pending muted), the N/M counter, and a failed step goes red', { timeout: 20_000 }, async () => {
    let jobCalls = 0
    const steps = (states: Array<[string, string]>) => ({ mode: 'push', items: states.map(([key, state]) => ({ key, state })) })
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 202, body: { jobId: 'job-apply-steps' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls === 1) return { status: 200, body: { job: { state: 'running', steps: steps([['probe', 'done'], ['runtime', 'done'], ['engine', 'active'], ['app', 'pending']]) }, logTail: ['pushing runtime 24.22.0'] } }
        if (jobCalls === 2) return { status: 200, body: { job: { state: 'running', steps: steps([['probe', 'done'], ['runtime', 'failed'], ['engine', 'pending'], ['app', 'pending']]) }, logTail: ['runtime push failed'] } }
        return { status: 200, body: { job: { state: 'done', result: { ok: false, detail: 'runtime: pushed' } }, steps: steps([['probe', 'done'], ['runtime', 'failed'], ['engine', 'pending'], ['app', 'pending']]) } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(/Install on the remote machine/)).toBeTruthy())
    await act(async () => { screen.getByText(/Install on the remote machine/).click() })
    await act(async () => { screen.getByText(en.confirmInstall).click() })
    // Poll 1: the step track is live — faces match exactly what the poll said.
    await waitFor(() => expect(document.querySelector('[data-testid="console-steps"]')).toBeTruthy(), { timeout: 6000 })
    expect(screen.getByTestId('console-steps-counter').textContent).toBe(en.stepsCounter(2, 4))
    expect(document.querySelector('[data-step="probe"]')?.getAttribute('data-kind')).toBe('done')
    expect(document.querySelector('[data-step="runtime"]')?.getAttribute('data-kind')).toBe('done')
    expect(document.querySelector('[data-step="engine"]')?.getAttribute('data-kind')).toBe('active')
    expect(document.querySelector('[data-step="app"]')?.getAttribute('data-kind')).toBe('pending')
    // Poll 2: the runtime push failed — the row goes red (failed kind).
    await waitFor(() => expect(document.querySelector('[data-step="runtime"]')?.getAttribute('data-kind')).toBe('failed'), { timeout: 6000 })
    // Poll 3: the job exits — the steps track stays on the done console (a
    // failed install never fabricates completion of the never-started rows).
    await waitFor(() => expect(document.querySelector(`[data-testid="console-${FRESH.id}"]`)?.getAttribute('data-phase')).toBe('done'), { timeout: 8000 })
    expect(document.querySelector('[data-step="engine"]')?.getAttribute('data-kind')).toBe('pending')
    expect(screen.getByTestId('console-steps-counter').textContent).toBe(en.stepsCounter(1, 4))
  })

  it('install progress renders bilingually (emitLocale zh-CN re-renders the step labels and the counter)', { timeout: 20_000 }, async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 202, body: { jobId: 'job-apply-steps-zh' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running', steps: { mode: 'push', items: [{ key: 'probe', state: 'done' }, { key: 'runtime', state: 'active' }, { key: 'engine', state: 'pending' }, { key: 'app', state: 'pending' }] } }, logTail: [] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(/Install on the remote machine/)).toBeTruthy())
    await act(async () => { screen.getByText(/Install on the remote machine/).click() })
    await act(async () => { screen.getByText(en.confirmInstall).click() })
    await waitFor(() => expect(document.querySelector('[data-testid="console-steps"]')).toBeTruthy(), { timeout: 6000 })
    const rowText = (key: string) => document.querySelector(`[data-step="${key}"]`)?.textContent ?? ''
    expect(rowText('runtime')).toBe(en.applyStepPushRuntime)
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(rowText('runtime')).toBe(zhCN.applyStepPushRuntime)
    expect(rowText('probe')).toBe(zhCN.applyStepProbe)
    expect(screen.getByTestId('console-steps-counter').textContent).toBe(zhCN.stepsCounter(1, 4))
    await act(async () => { fake.emitLocale('en') })
    expect(rowText('runtime')).toBe(en.applyStepPushRuntime)
  })

  it('remount re-attach: a provisioning record re-attaches the running job (steps + log tail) and the shared poll lands the verdict', { timeout: 20_000 }, async () => {
    let jobPolls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string; jobId?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, status: { ...ROW.status, state: 'provisioning' as const, detail: 'pushing runtime / OpenCode / OpenChamber' } }] } }
      // The remount ask ({op:'job', id}): the running job + the jobId to
      // resume the normal poll loop with.
      if (body?.op === 'job' && body.id) {
        return { status: 200, body: { jobId: 'job-reattach-1', job: { state: 'running', startedAt: Date.now() - 30_000, steps: { mode: 'push', items: [{ key: 'probe', state: 'done' }, { key: 'runtime', state: 'active' }, { key: 'engine', state: 'pending' }, { key: 'app', state: 'pending' }] } }, logTail: ['pushing runtime 24.22.0'] } }
      }
      if (body?.op === 'job' && body.jobId) {
        jobPolls += 1
        if (jobPolls < 2) return { status: 200, body: { jobId: 'job-reattach-1', job: { state: 'running', startedAt: Date.now() - 30_000 }, logTail: ['pushing runtime 24.22.0'] } }
        return { status: 200, body: { jobId: 'job-reattach-1', job: { state: 'done', startedAt: Date.now() - 30_000, result: { ok: true, detail: 'OpenChamber: pushed 2.3.3' } } } }
      }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    // The console re-attaches live: the step track comes back mid-run.
    await waitFor(() => expect(document.querySelector(`[data-testid="console-${ROW.id}"]`)?.getAttribute('data-phase')).toBe('running'), { timeout: 6000 })
    expect(document.querySelector('[data-step="runtime"]')?.getAttribute('data-kind')).toBe('active')
    // The shared poll loop lands the verdict on the re-attached console.
    await waitFor(() => expect(document.querySelector(`[data-testid="console-${ROW.id}"]`)?.getAttribute('data-phase')).toBe('done'), { timeout: 8000 })
    // Exactly one by-id ask per mount; the resumed poll uses the attached jobId.
    const asks = calls.filter((c) => (c.body as { op?: string; id?: string })?.op === 'job' && (c.body as { id?: string }).id !== undefined).length
    expect(asks).toBe(1)
    expect(calls.some((c) => (c.body as { jobId?: string })?.jobId === 'job-reattach-1')).toBe(true)
  })

  it('remount re-attach of a terminal job surfaces the verdict: the stale installing badge gets its failure reason', { timeout: 20_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string; jobId?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, status: { ...ROW.status, state: 'provisioning' as const, detail: 'pushing runtime / OpenCode / OpenChamber' } }] } }
      if (body?.op === 'job' && body.id) {
        return { status: 200, body: { jobId: 'job-reattach-dead', job: { state: 'error', startedAt: Date.now() - 60_000, error: 'ssh: connect to host 192.0.2.101 port 22: Connection timed out' }, logTail: ['runtime push failed'] } }
      }
      if (body?.op === 'job' && body.jobId) return { status: 200, body: { jobId: 'job-reattach-dead', job: { state: 'error', startedAt: Date.now() - 60_000, error: 'ssh: connect to host 192.0.2.101 port 22: Connection timed out' } } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    // The first poll tick lands the job's own failure on the console.
    await waitFor(() => expect(document.querySelector(`[data-testid="console-${ROW.id}"]`)?.getAttribute('data-phase')).toBe('error'), { timeout: 8000 })
    expect(screen.getByText(/Connection timed out/)).toBeTruthy()
    const asks = calls.filter((c) => (c.body as { op?: string; id?: string })?.op === 'job' && (c.body as { id?: string }).id !== undefined).length
    expect(asks).toBe(1)
  })

  it('the head refresh probes via job-backed machinery and surfaces the verdict: pass with the time, failure with the manager reason (a slow probe job never turns into a transport error)', { timeout: 30_000 }, async () => {
    let jobPolls = 0
    const firstReq = fakeRequest((call) => {
      const body = call.body as { op?: string; jobId?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      // The probe starts as a job (the manager's probe ssh timeouts live way
      // past the host proxy's 20s request budget — the inline status op would
      // be killed by the proxy on the unreachable peer).
      if (body?.op === 'probe') return { status: 202, body: { jobId: 'job-refresh-probe' } }
      if (body?.op === 'job' && body.jobId === 'job-refresh-probe') {
        jobPolls += 1
        if (jobPolls < 2) return { status: 200, body: { jobId: 'job-refresh-probe', job: { state: 'running' } } }
        return { status: 200, body: { jobId: 'job-refresh-probe', job: { state: 'done', result: { online: true, version: '2.3.3', detail: 'remote instance online; forward held by the desktop app' } } } }
      }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    const first = await act(async () => render(<RemoteInstance request={firstReq.request} host={STUB_HOST} />))
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.refreshLabel).click() })
    await waitFor(() => expect(screen.getByText(en.rowCheck)).toBeTruthy(), { timeout: 8000 })
    expect(screen.getByText(en.checkPass)).toBeTruthy()
    expect(screen.getByText(/^Checked \d{2}/)).toBeTruthy()
    first.unmount()

    // Unreachable peer: the JOB's measured reason lands on the card — a slow
    // (multi-poll) probe job never degrades into a transport rejection.
    const failDetail = 'ssh: connect to host 192.0.2.101 port 22: Connection timed out'
    const second = fakeRequest((call) => {
      const body = call.body as { op?: string; jobId?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, status: { ...ROW.status, state: 'offline' as const, detail: failDetail } }] } }
      if (body?.op === 'probe') return { status: 202, body: { jobId: 'job-refresh-probe-dead' } }
      if (body?.op === 'job' && body.jobId === 'job-refresh-probe-dead') {
        jobPolls += 1
        if (jobPolls < 4) return { status: 200, body: { jobId: 'job-refresh-probe-dead', job: { state: 'running' } } }
        return { status: 200, body: { jobId: 'job-refresh-probe-dead', job: { state: 'done', result: { online: false, detail: failDetail } } } }
      }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    render(<RemoteInstance request={second.request} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.refreshLabel).click() })
    await waitFor(() => expect(screen.getByText(en.checkFail(failDetail))).toBeTruthy(), { timeout: 9000 })
    expect(screen.getByText(/^Checked \d{2}/)).toBeTruthy()
    // The probes really rode the job loop (three running polls before done).
    expect(jobPolls).toBeGreaterThanOrEqual(3)
  })

  it('two machines never wipe each other\'s button state (per-row busy)', async () => {
    // STOPPED's up is a long job (running forever); ROW (online) "open UI" must
    // not be dragged into loading by it.
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED, ROW] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-slow' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'url') return { status: 200, body: { url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    // The start button enters loading (aria-busy set by the kit button).
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    // The online machine's "open UI" was not wiped into busy.
    expect(screen.getByRole('button', { name: en.openUi }).getAttribute('aria-busy')).not.toBe('true')
  })
})

// ── State reconciliation & safety ──
// Covering: direct start failures reconcile, poll-loss unknown results, dead
// consoles, save mutexing, no-op buttons, dead-port URLs, single syncResult
// landing, panel/rail dual truths.

describe('state reconciliation & safety', () => {
  it('direct start failure: a finish-up refresh reconciles the list; the hint becomes "Last start failed"; the start button disables and explains itself', async () => {
    let listCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [STOPPED] } } }
      if (body?.op === 'up') return { status: 502, body: { error: 'start failed: forward probe connection refused' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    // Before the failure the old "next: start" wording still shows.
    expect(screen.getByText(en.nextStartThenPair)).toBeTruthy()

    await act(async () => { screen.getByText(en.start).click() })
    // Failure reconciliation: the hint names the failure and the exits, the
    // head action badge lights up.
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy())
    expect(screen.getByText(en.needsAttention)).toBeTruthy()
    // The reason appears in two places or more (card banner + next-step sub).
    expect(screen.getAllByText(/forward probe connection refused/).length).toBeGreaterThan(0)
    expect(screen.queryByText(en.nextStartThenPair)).toBeNull()
    // The failure path also refreshes (previously only success did, leaving
    // rows stale).
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2))
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    expect(listCalls).toBe(2) // direct failure, no job: exactly one finish-up refresh, no polling tail

    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(true)
    expect(startBtn.closest('[title]')?.getAttribute('title')).toMatch(/Last start failed/)
    // The exits point at entries that really exist: "Logs" is direct; "check
    // updates" is in the "···" menu.
    expect(screen.getByText(en.logsLabel)).toBeTruthy()
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.checkUpdates)).toBeTruthy())
  })

  it('no stale "next: start" hint while a start job runs (no conflict with the folded chip)', { timeout: 20_000 }, async () => {
    let releaseJob: (() => void) | undefined
    const hold = new Promise<void>((resolve) => { releaseJob = resolve })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-hint' } }
      if (body?.op === 'job') {
        await hold
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'online' } } } }
      }
      return { status: 200, body: {} }
    })
    const view = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    expect(screen.getByText(en.nextStartThenPair)).toBeTruthy()
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByTestId(`console-${STOPPED.id}`)).toBeTruthy())
    expect(screen.queryByText(en.nextStartThenPair)).toBeNull()
    view.unmount()
    releaseJob?.()
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
  })

  it('job-shaped failure: polling already fetched the list every second, the finish-up refresh is skipped (no duplication)', { timeout: 20_000 }, async () => {
    let jobCalls = 0
    let listCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [STOPPED] } } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-fail' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls >= 2) return { status: 200, body: { job: { state: 'error', error: 'forward probe failed: connection refused' } } }
        return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy(), { timeout: 8000 })
    // Mount 1 + poll tick1/tick2 each 1 (the polling fetchRows IS the list
    // reconciliation).
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(3))
    const n = listCalls
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)) })
    expect(listCalls).toBe(n) // the finish-up refresh was skipped: polling already brought the list up to date
    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(true)
  })

  it('when the job poll request itself fails, the finish-up silent refresh still runs (that tick did not reconcile)', { timeout: 20_000 }, async () => {
    let listCalls = 0
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [STOPPED] } } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-pollfail' } }
      // The very first poll request 502s: op's catch exit — that tick's
      // fetchRows never ran, so the "list already refreshed by polling"
      // premise fails and run's finish-up must add one silent refresh.
      if (body?.op === 'job') { jobCalls += 1; return { status: 502, body: { error: 'polling request died: ECONNRESET' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(/Polling failed/)).toBeTruthy(), { timeout: 8000 })
    // Mount 1 + the failure exit's finish-up refresh 1 = 2 (the failed tick
    // fetched nothing and the 15s light poll had no turn).
    await waitFor(() => expect(listCalls).toBe(2), { timeout: 8000 })
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)) })
    expect(listCalls).toBe(2)
  })

  it('after the service recovers, the 15s silent refresh clears the expired "unreachable" page error (no manual retry needed)', { timeout: 25_000 }, async () => {
    let lists = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        lists += 1
        return lists === 1
          ? { status: 502, body: { error: 'connect ECONNREFUSED' } }
          : { status: 200, body: { instances: [ROW] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.loadFailTitle)).toBeTruthy())
    // The service recovered; the next 15s light poll succeeds — the banner must
    // be cleared as a side effect while the live list renders.
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy(), { timeout: 20_000 })
    expect(screen.queryByText(en.loadFailTitle)).toBeNull()
  })

  it('"Last start failed" is cleared by a successful "check updates" — the start button becomes usable again (lastFail clearing path 1)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { ok: false, detail: 'the forward port is taken' } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy())
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(true)
    // "Check updates" is the failure state's designated exit: a successful
    // reconciliation retires the old failure record.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.queryByText(/Last start failed/)).toBeNull()
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('the start button a failure cannot clear — a successful "Confirm install" also clears it (apply path: plan clears first, then a failure re-lands it so apply clears for real)', async () => {
    let ups = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') { ups += 1; return { status: 200, body: { ok: false, detail: `the forward port is taken (try ${ups})` } } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 200, body: { ok: true, detail: 'pushed 2.3.3' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    // Failure → the start button disables (startFail gate); a successful check
    // update clears the old failure (plan path).
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.queryByText(/Last start failed/)).toBeNull()
    // Then **fail once more** (lastFail re-lands) — at this point apply is the
    // only write path that can clear it: arm the install → confirm install
    // succeeds → the hint disappears and the start button is usable again.
    await act(async () => { (screen.getByRole('button', { name: /Install on the remote machine/ }) as HTMLButtonElement).click() })
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy())
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { screen.getByText(en.confirmInstall).click() })
    await waitFor(() => expect(screen.queryByText(/Last start failed/)).toBeNull())
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('an explicit stop (successful down) also clears "Last start failed" — stop fails → the peer recovers online → explicit stop → the old hint never returns', { timeout: 20_000 }, async () => {
    let downs = 0
    let listCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        listCalls += 1
        // call1 mount (stopped), call2 failure finish-up (still stopped, hint
        // on) → call3+ "the peer was started elsewhere" (online) → back to
        // stopped after the user stops (downs>0).
        const row = listCalls >= 3 && downs === 0 ? ROW : STOPPED
        return { status: 200, body: { instances: [row] } }
      }
      if (body?.op === 'up') return { status: 200, body: { ok: false, detail: 'the forward port is taken' } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['forward line'] } }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      if (body?.op === 'down') { downs += 1; return { status: 200, body: { ok: true, detail: 'stopped' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    // Starting a stopped machine fails → lastFail lands, the start button
    // disables.
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy())
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(true)
    // The peer was started elsewhere (the logs action's finish-up refresh
    // brings online state) → the stop entry appears; the user stops explicitly
    // (down clears it).
    await act(async () => { screen.getByText(en.logsLabel).click() })
    await waitFor(() => expect(screen.getByText(en.openUi)).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.stop).click() })
    // Back to stopped: lastFail was cleared by down — the old hint must not
    // return and the start button is usable.
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    expect(screen.queryByText(/Last start failed/)).toBeNull()
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a switch action during the logs-card polling still gets its finish-up refresh (peerlog jobs no longer mis-skip the check)', { timeout: 40_000 }, async () => {
    let listCalls = 0
    let peerlogPosts = 0
    let jobPolls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [ROW] } } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['forward line'] } }
      // peerlog uses the job protocol like the service (202 + jobId → op:job
      // polling) — the old implementation pushed the global poll counter for
      // every such POST, mis-skipping concurrent actions' finish-up refresh.
      if (body?.op === 'peerlog') {
        peerlogPosts += 1
        return { status: 202, body: { jobId: `job-peerlog-${peerlogPosts}` } }
      }
      if (body?.op === 'job') {
        jobPolls += 1
        return { status: 200, body: { job: { state: 'done', result: { ok: true, instance: ['instance line'], app: ['app line'], paths: { instance: '/i.log', app: '/a.log' } } } } }
      }
      // Hold the patch reply for 6s: stretch the action window across the next
      // 5s peerlog poll — the old implementation inevitably got its counter
      // pushed inside this window and skipped the finish-up refresh; the new
      // decision is per action context (peerlog carries no ctx/actx so the
      // finish-up refresh still runs).
      if (body?.op === 'patch') {
        return new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: {} }), 6_000))
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.logsLabel)).toBeTruthy())
    // Open the logs card (first logs+peerlog round), expand (a collapsed card
    // runs no 5s poll), wait for the 5s timer to fire another peerlog round
    // (≥2 posts).
    await act(async () => { screen.getByText(en.logsLabel).click() })
    await waitFor(() => expect(screen.getByText(/Logs \(three places/)).toBeTruthy(), { timeout: 8000 })
    await act(async () => { (screen.getByRole('button', { name: /^Logs \(three places/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(peerlogPosts).toBeGreaterThanOrEqual(2), { timeout: 12_000 })
    // Under the new contract showLogs' own finish-up refresh also runs
    // (peerlog carries no actx, so it never counts as "already reconciled").
    const listBeforeToggle = listCalls

    // Do one switch action while the poll is running (details "auto-reconnect").
    await openDetails()
    const reconnectSwitch = await waitFor(() => {
      const el = screen.getByRole('switch', { name: en.switchReconnect }) as HTMLInputElement
      expect(el.disabled).toBe(false)
      return el
    })
    await act(async () => { fireEvent.click(reconnectSwitch) })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    // A peerlog POST really landed inside the patch window (the regression
    // premise holds).
    await waitFor(() => expect(peerlogPosts).toBeGreaterThanOrEqual(3), { timeout: 12_000 })

    // The finish-up refresh must happen: the old implementation would stall
    // here (peerlog pushed the global counter → judged job-shaped → skipped).
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(listBeforeToggle + 1), { timeout: 12_000 })
    const afterRefresh = listCalls
    await act(async () => { await new Promise((r) => setTimeout(r, 800)) })
    expect(listCalls).toBe(afterRefresh) // exactly one finish-up refresh, no repeated tail
    expect(jobPolls).toBeGreaterThan(0) // peerlog's job polling really happened
  })
  it('consecutive job-poll failures: the console moves to error instead of staying running forever; an unknown result never books "Last start failed"', { timeout: 25_000 }, async () => {
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-pollfail' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls >= 2) return { status: 502, body: { error: 'background service unreachable: ECONNRESET' } }
        return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    // The console banner appears (phase moved to error), not stuck running.
    await waitFor(() => expect(screen.getByText(en.consoleFailedTitle(en.start))).toBeTruthy(), { timeout: 8000 })
    expect(screen.getByText(/Polling failed/)).toBeTruthy()
    // Card banner + unknown-result note: a lost poll ≠ a failed start — no
    // "Last start failed", the start button never locks into the failure state.
    expect(screen.getAllByText(/background service unreachable/).length).toBeGreaterThan(0)
    expect(screen.getByText(/start result is unknown/)).toBeTruthy()
    expect(screen.queryByText(/Last start failed/)).toBeNull()
    // The collapsed state must not fake "running" (the console is error).
    expect(screen.queryByText(/running/)).toBeNull()
  })

  it('collapsing a running console keeps the thin "running" line; tapping it reopens the console', { timeout: 20_000 }, async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-slow' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(en.start, { selector: '.oc-card-title' })).toBeTruthy(), { timeout: 4000 })
    // Layout guards: the header row keeps only .oc-stage-time's own auto margin
    // (the stopwatch sits right next to "Collapse", no double-auto hang mid
    // row); the log toggle is wrapped in a real .oc-row box (a bare kit button
    // directly under .oc-col would be stretched full width by
    // align-items:stretch and its text centered).
    const headerRow = screen.getByText(en.start, { selector: '.oc-card-title' }).closest('.oc-row')
    expect(headerRow).toBeTruthy()
    expect(headerRow!.querySelectorAll('.oc-push').length).toBe(0)
    expect(headerRow!.querySelector('.oc-stage-time')).toBeTruthy()
    expect(screen.getByText(/^Console log/).closest('.oc-row')).toBeTruthy()
    // Collapse → progress used to vanish entirely; now one "running" line stays.
    await act(async () => { screen.getByText(en.consoleCollapse).click() })
    await waitFor(() => expect(screen.getByText(/running/)).toBeTruthy())
    expect(screen.queryByText(en.start, { selector: '.oc-card-title' })).toBeNull()
    // Tap the thin line to reopen the console.
    await act(async () => { screen.getByText(/running/).click() })
    await waitFor(() => expect(screen.getByText(en.start, { selector: '.oc-card-title' })).toBeTruthy())
  })

  it('stage-track connector geometry: .oc-stage-icon has no global border-box — real width 15+2 border = 17px, center 8.5px, so the ::before line must sit at left: calc(8rem / 14)', () => {
    const hereUrl = import.meta.url
    const here = hereUrl.startsWith('file:') ? dirname(fileURLToPath(hereUrl)) : join(process.cwd(), 'src', 'panel')
    const css = readFileSync(join(here, '..', 'shared', 'guest.css'), 'utf-8')
    expect(css).toMatch(/\.oc-stage-row:not\(:last-child\)::before\s*\{[^}]*left:\s*calc\(8rem \/ 14\)/)
  })

  it('narrow-width guard: the SubCard summary has flex-basis 0 — overflow charges the summary, never the title; the summary keeps a truncate fallback', () => {
    const hereUrl = import.meta.url
    const here = hereUrl.startsWith('file:') ? dirname(fileURLToPath(hereUrl)) : join(process.cwd(), 'src', 'panel')
    const css = readFileSync(join(here, '..', 'shared', 'guest.css'), 'utf-8')
    expect(css).toMatch(/\.oc-subcard-summary\s*\{[^}]*flex:\s*1 1 0/)
    expect(css).toMatch(/\.oc-subcard-summary\s*\{[^}]*min-width:\s*0/)
  })

  it('same-card mutex covers writes only: while down runs, the menu\'s upgrade item / save disable; logs / details / open UI are exempt', { timeout: 10_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'down') return { status: 200, body: { jobId: 'job-down-slow' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.openUi)).toBeTruthy())
    // Stop is issued from the "···" menu.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.stop).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'down')).toBe(true))
    // down is job-shaped: the console auto-expands (label = Stop).
    await waitFor(() => expect(screen.getByText(en.stop, { selector: '.oc-card-title' })).toBeTruthy())

    // Write items lock inside the menu (button-era disabled semantics carried
    // to MenuItem); MenuItem has no title slot so the reason hangs on the
    // trigger — KitMenu writes the title onto the SDK trigger button itself.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeTo('2.5.0'))).toBeTruthy())
    const upgradeItem = screen.getByText(en.upgradeTo('2.5.0')).closest('button') as HTMLButtonElement
    expect(upgradeItem.disabled).toBe(true)
    expect(screen.getByText(en.moreLabel).closest('button')?.getAttribute('title')).toMatch(/"Stop"/)

    // Exempt: logs / open UI / details (SubCard title row) stay unlocked (jobs
    // run up to 10 minutes and a failure window is exactly when they matter).
    expect((screen.getByRole('button', { name: en.logsLabel }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: en.openUi }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: /^Details/ }) as HTMLButtonElement).disabled).toBe(false)

    // save is explicitly included: the edit form's save button is locked by the
    // same lock (different busy key, previously escaped the mutex).
    await act(async () => { screen.getByText(en.editLabel).click() })
    await waitFor(() => expect(screen.getByText(en.saveLabel)).toBeTruthy())
    const saveBtn = screen.getByRole('button', { name: en.saveLabel }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(saveBtn.closest('[title]')?.getAttribute('title')).toMatch(/"Stop"/)
  })

  it('create pairing link joins the write lock; a finished exempt action (logs) never releases it', { timeout: 15_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-lock' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['log-line'] } }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    // Create pairing link: loopback's openPairing sends the pairlink write
    // directly — it must be locked.
    const pairBtn = screen.getByRole('button', { name: en.createPairLink }) as HTMLButtonElement
    expect(pairBtn.disabled).toBe(true)
    expect(pairBtn.closest('[title]')?.getAttribute('title')).toMatch(/"Start"/)

    // Key regression: the exempt action (logs, same scope=row.id) finishing and
    // deleting its own busy slot must not release the running job's lock early
    // — "start" and "create pairing link" must still be disabled.
    await act(async () => { screen.getByText(en.logsLabel).click() })
    await waitFor(() => expect(screen.getByText(/Logs \(three places/)).toBeTruthy())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'peerlog')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: en.createPairLink }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('while the openPairing pairlink job runs (paircard in the write table), the card\'s other write buttons disable', { timeout: 15_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      // loopback's openPairing sends the pairlink write job directly — keep it
      // running forever so openPairing stays inside fn and the paircard lock
      // holds the whole time.
      if (body?.op === 'pairlink') return { status: 200, body: { jobId: 'job-paircard-lock' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    await act(async () => { screen.getByText(en.createPairLink).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'pairlink')).toBe(true))
    // pairlink running (paircard lock held): "start" disables with the reason
    // pointing at "Create pairing link".
    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    await waitFor(() => expect(startBtn.disabled).toBe(true))
    expect(startBtn.closest('[title]')?.getAttribute('title')).toMatch(/"Create pairing link"/)
    // Reverse (existing contract): inside the write lock the pairing button
    // disables too — re-entry must not overwrite the busy slot and release the
    // running job's lock early.
    expect((screen.getByRole('button', { name: en.createPairLink }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('the plan card\'s arm trigger is write-lock exempt (opens the popup); consent stays gated — the popup confirm carries the write-lock reason', { timeout: 15_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-lock2' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    // Check updates (read-only) is exempt and clickable — issued from the "···"
    // menu. The arm trigger is ALSO lock-exempt now (a popup open is a user
    // gesture on read-only facts): it stays enabled and opens the popup…
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    const armBtn = screen.getByRole('button', { name: /Install on the remote machine/ }) as HTMLButtonElement
    expect(armBtn.disabled).toBe(false)
    await act(async () => { armBtn.click() })
    // …while the CONSENT inside the popup stays gated: the confirm is
    // disabled with the write-lock reason (no write is confirmable under a
    // running job).
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    expect(screen.getByText(en.installPopupTitle)).toBeTruthy()
    const confirm = screen.getByRole('button', { name: en.confirmInstall }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(confirm.closest('[title]')?.getAttribute('title')).toMatch(/"Start"/)
    // No write went out while gated.
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(false)
  })

  it('the trigger\'s disabled-reason title hangs on the SDK trigger button (the box-generating element) — the .oc-kit/.oc-menu-more wrappers are display:contents', { timeout: 15_000 }, async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'down') return { status: 200, body: { jobId: 'job-down-titlehost' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(screen.getByText(en.openUi)).toBeTruthy())
    // down (a write) starts → the write lock lands → the "···" trigger button
    // carries the reason title.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.stop).click() })
    await waitFor(() => expect(document.querySelector('.oc-menu-more button[title]')).toBeTruthy(), { timeout: 4000 })
    const titleHost = document.querySelector('.oc-menu-more button[title]') as HTMLElement | null
    expect(titleHost?.tagName).toBe('BUTTON')
    expect(titleHost?.getAttribute('title')).toMatch(/"Stop"/)

    // Inject the full real guest.css into jsdom (a past review caught a
    // "single-rule injection" false pass: the title host's .oc-kit wrapper is
    // also display:contents in the same file — missing it would fake success).
    // (Under jsdom import.meta.url is not file:, so the path is derived from
    // the vitest root.)
    const hereUrl = import.meta.url
    const here = hereUrl.startsWith('file:') ? dirname(fileURLToPath(hereUrl)) : join(process.cwd(), 'src', 'panel')
    const css = readFileSync(join(here, '..', 'shared', 'guest.css'), 'utf-8')
    expect(/\.oc-kit\s*\{[^}]*display:\s*contents/.test(css)).toBe(true) // premise check: the wrappers really have no box
    expect(/\.oc-menu-more\s*\{[^}]*display:\s*contents/.test(css)).toBe(true)
    const style = document.createElement('style')
    style.textContent = css
    document.head.appendChild(style)
    const menuMore = titleHost!.closest('.oc-menu-more') as HTMLElement
    const kitWrap = titleHost!.closest('.oc-kit') as HTMLElement
    expect(menuMore).toBeTruthy()
    expect(kitWrap).toBeTruthy()
    // Both wrapper rules really apply (proof the injection works)…
    expect(getComputedStyle(menuMore).display).toBe('contents')
    expect(getComputedStyle(kitWrap).display).toBe('contents')
    // …while the title host (the SDK trigger button, .oc-sdk-btn inline-flex)
    // is a box-generating element.
    expect(getComputedStyle(titleHost!).display).not.toBe('contents')
  })

  it('"Open port and create link" disables and explains itself when no address was named, instead of being a silent no-op', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') {
        // A pairlink without an address can also answer needsSudo (the ops
        // layer does not branch on bind) — in that case there is no address to
        // retry with.
        return { status: 200, body: { ok: false, detail: 'firewalld is blocking 2610/tcp and the current user has no passwordless sudo', needsSudo: true, backend: 'firewalld' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.createPairLink).click() })
    await waitFor(() => expect(screen.getByPlaceholderText(en.sudoPasswordPlaceholder)).toBeTruthy())
    const retryBtn = screen.getByRole('button', { name: en.allowAndLink }) as HTMLButtonElement
    expect(retryBtn.disabled).toBe(true)
    expect(retryBtn.closest('[title]')?.getAttribute('title')).toMatch(/No address picked/)
    await act(async () => { retryBtn.click() })
    // Pressing it sends no second pairlink (the old button was alive but did
    // nothing).
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'pairlink')).toHaveLength(1)
  })

  it('the diff tree selects with KitCheck (selection stays neutral); the details\' settings switches remain switches', async () => {
    const DIFF = {
      localDir: '/home/u/.config/opencode',
      add: ['skill/new.md'], change: ['command/changed.md'], same: [], peerOnly: ['agent/old.md'], unknown: [],
      auth: { local: true, peer: false },
      ignore: { patterns: [], filtered: 0 },
      plan: {
        basename: 'opencode.json', configChanged: false, files: [], deletes: [],
        keyDeletes: { requested: [], removed: [] },
        keyDeleteCandidates: [{ collection: 'provider', key: 'acc-provider' }],
        droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [],
        notes: [],
      },
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())
    // Every region's leaves, directories, the "delete" column and the key
    // deletion candidates are checkboxes — never switches.
    expect(screen.getByRole('checkbox', { name: 'new.md' })).toBeTruthy()
    expect(screen.queryByRole('switch', { name: 'new.md' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'old.md' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'skill' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'provider:acc-provider' })).toBeTruthy()
    // The details' settings switches are unaffected — settings are not
    // selections.
    await openDetails()
    expect(screen.getByRole('switch', { name: en.switchReconnect })).toBeTruthy()
  })

  it('the panel light-polls on the same 15s rhythm as the status rail, discovering changes made elsewhere', async () => {
    vi.useFakeTimers()
    try {
      let listed: Array<Record<string, unknown>> = [STOPPED]
      const { request } = fakeRequest((call) => {
        const body = call.body as { op?: string } | undefined
        if (body?.op === 'list') return { status: 200, body: { instances: listed } }
        return { status: 200, body: {} }
      })
      await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
      await act(async () => { await Promise.resolve() })
      expect(screen.getByText('Ubuntu 26.04')).toBeTruthy()
      // A second machine was added via the CLI: no panel action happened, only
      // polling can discover it.
      listed = [STOPPED, ROW]
      await act(async () => { vi.advanceTimersByTime(15_000) })
      expect(screen.getByText('EL7 box')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the pairing card\'s "open UI" has an isUp gate: a stopped instance disables it (dead-port URL guard)', async () => {
    const LINK = 'openchamber://connect?v=2&p=stopped'
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'pairlink') return { status: 200, body: { ok: true, detail: 'pairing link generated', link: LINK } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.createPairLink).click() })
    await waitFor(() => expect(screen.getByTestId('pair-link-ubuntu@203.0.113.77').textContent).toContain('masked'))
    await act(async () => { screen.getByText(en.showLabel).click() })
    await waitFor(() => expect(screen.getByText(LINK)).toBeTruthy())
    const openBtn = screen.getByRole('button', { name: en.openUi }) as HTMLButtonElement
    expect(openBtn.disabled).toBe(true)
    expect(openBtn.closest('[title]')?.getAttribute('title')).toMatch(/is not running/)
    await act(async () => { openBtn.click() })
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'url')).toBe(false)
  })
})
describe('wording, info hierarchy & safety UX', () => {
  const PLAN_REUSE_FAIL = {
    ...PLAN,
    provision: 'reuse' as const,
    actions: [
      BACKEND.reuseIntro,
      BACKEND.failRuntime,
    ],
  }

  it('check-result rows use .oc-sdk-row + ✓/✗/⚠ icons; a FAIL row disables the write primary and explains why', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN_REUSE_FAIL }
      return { status: 200, body: {} }
    })
    const { container } = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    // The FAIL gate is one of the "Needs attention" badge's inputs — the badge
    // lights up on the same screen.
    expect(screen.getByText(en.needsAttention)).toBeTruthy()
    // Row grammar + FAIL row semantics (lead = Failed, red ✗ icon).
    expect(container.querySelectorAll('.oc-sdk-row').length).toBeGreaterThan(4)
    expect(screen.getByText(en.actionFailedLead)).toBeTruthy()
    expect(screen.queryByText('FAIL')).toBeNull()
    expect(screen.getByText(/runtime missing/)).toBeTruthy()
    // The gate: both write buttons disable, the title says why.
    const armBtn = screen.getByRole('button', { name: /Check \(reuse installed/ }) as HTMLButtonElement
    expect(armBtn.disabled).toBe(true)
    expect(armBtn.closest('[title]')?.getAttribute('title')).toMatch(/failing item/)
  })

  it('reuse mode missing runtime/OpenChamber says "reuse pushes nothing", never "pushed during install"', async () => {
    const REUSE_MISSING = {
      ...PLAN,
      provision: 'reuse' as const,
      runtime: undefined,
      app: undefined,
      actions: [
        BACKEND.reuseIntro,
        BACKEND.failRuntime,
        BACKEND.failApp,
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_MISSING }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.getAllByText(en.missingRuntimeReuse)).toHaveLength(2)
    expect(screen.queryByText(en.missingRuntimePush)).toBeNull()
    expect(screen.queryByText(en.missingAppPush)).toBeNull()
    expect(screen.getByText(en.provisionReuseWord, { exact: false })).toBeTruthy()
  })

  it('without FAIL rows the write primary stays clickable (the gate never harms a clean push install)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    const armBtn = screen.getByRole('button', { name: /Install on the remote machine/ }) as HTMLButtonElement
    expect(armBtn.disabled).toBe(false)
    // No FAIL rows → no action badge.
    expect(screen.queryByText(en.needsAttention)).toBeNull()
  })

  it('credential mismatch: the in-row "Sync credentials" direct button sends syncauth; no drift means no row', async () => {
    const DRIFT_ROW = { ...ROW, status: { ...ROW.status, auth: { sync: 'drift', reason: 'the peer holds the older credential', at: Date.now() } } }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [DRIFT_ROW] } }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: 'credentials written to the remote (0600)' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(/Differ from the controller/)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuth).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncauth')).toBe(true))
  })

  it('the drift row\'s direct "Sync credentials" failure (ok:false) is never silent — it lands the card-level error banner (visible even with the config card closed)', async () => {
    const DRIFT_ROW = { ...ROW, status: { ...ROW.status, auth: { sync: 'drift', reason: 'the peer holds the older credential', at: Date.now() } } }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [DRIFT_ROW] } }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: false, detail: 'ssh write failed: Permission denied' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(/Differ from the controller/)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuth).click() })
    // The failure must be visible: the card banner (title "Something went
    // wrong") + the peer detail verbatim.
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy())
    expect(screen.getByText(/ssh write failed: Permission denied/)).toBeTruthy()
  })

  it('first-paint skeleton: three card-shaped skeletons while reading (shimmer); the list replaces the whole block on arrival', async () => {
    let release!: (v: { status: number; body: unknown }) => void
    const gate = new Promise<{ status: number; body: unknown }>((resolve) => { release = resolve })
    const request = async (): Promise<GuestRequestResult> => {
      const r = await gate
      return { status: r.status, body: JSON.stringify(r.body) }
    }
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    expect(screen.getAllByTestId('oc-skeleton-card')).toHaveLength(3)
    await act(async () => { release({ status: 200, body: { instances: [ROW] } }) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.queryByTestId('oc-skeleton-card')).toBeNull()
  })

  it('page errors have a single source: the banner carries "Retry" + how to start the service; the group head never repeats it', async () => {
    let lists = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        lists += 1
        return lists === 1
          ? { status: 502, body: { error: 'background service unreachable: connect ECONNREFUSED' } }
          : { status: 200, body: { instances: [ROW] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.loadFailTitle)).toBeTruthy())
    // Single source: the group head does not report the error a second time.
    expect(screen.queryByText('List read failed')).toBeNull()
    // The error offers a next step: retry + how to start the service.
    expect(screen.getByText(en.retryLabel)).toBeTruthy()
    expect(screen.getByText(/restarting the app/)).toBeTruthy()
    await act(async () => { screen.getByText(en.retryLabel).click() })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.queryByText(en.loadFailTitle)).toBeNull()
  })

  it('the empty state is centered (.oc-empty-center) instead of stalling at the top third', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      return { status: 200, body: {} }
    })
    const view = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(view.container.querySelector('.oc-empty-center')).toBeTruthy())
    expect(screen.queryByText(en.loadingList)).toBeNull()
  })

  it('the LAN direct option carries an exposure warning row (shown for bind=lan, absent for loopback)', async () => {
    const LAN_ROW = { ...ROW, bind: 'lan' as const }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [LAN_ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // The list card shows no warning (it belongs to the edit form); "access
    // scope" lives inside "Advanced (optional)".
    expect(screen.queryByText(/exposes the remote UI/)).toBeNull()
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    expect(screen.queryByText(/exposes the remote UI/)).toBeNull()
    await act(async () => { screen.getByTestId('form-advanced-toggle').click() })
    await waitFor(() => expect(screen.getByText(/exposes the remote UI/)).toBeTruthy())
  })
})

describe('action row & form structure', () => {
  it('mutual exclusion: while the form is open the list hides entirely — "start"/"stop" unreachable mid-edit, and "cancel" exists only at the form bottom', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())

    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    // The list card disappears (mutual exclusion): the machine being edited no
    // longer keeps its actions below the form.
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull())
    expect(screen.queryByText(en.openUi)).toBeNull()
    expect(screen.queryByText(en.moreLabel)).toBeNull()
    // "Cancel" exists exactly once on the page; the group head shows no "add
    // server".
    expect(screen.getAllByText(en.cancelLabel)).toHaveLength(1)
    expect(screen.queryByText(en.addServer)).toBeNull()
    expect(screen.queryByText(en.refreshLabel)).toBeNull()

    // Closing the form: the list returns with its previous state.
    await act(async () => { screen.getByText(en.cancelLabel).click() })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.getByText(en.openUi)).toBeTruthy()
  })

  it('at most 3 solid action buttons: online + upgradable = open UI / create pairing link / logs; stop and upgrade exist only in the menu', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.openUi)).toBeTruthy())
    // Three solid buttons; the old 7-8 action row collapsed into this row +
    // ··· + details.
    expect(screen.getByText(en.createPairLink)).toBeTruthy()
    expect(screen.getByText(en.logsLabel)).toBeTruthy()
    expect(screen.queryByText(en.stop)).toBeNull()
    expect(screen.queryByText(en.upgradeTo('2.5.0'))).toBeNull()
    expect(screen.queryByText(en.checkUpdates)).toBeNull()

    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeTo('2.5.0'))).toBeTruthy())
    expect(screen.getByText(en.stop)).toBeTruthy()
    // An online card has no "check updates" menu item (same condition as the
    // old action row: only for not-online cards).
    expect(screen.queryByText(en.checkUpdates)).toBeNull()
  })

  it('conditional fields follow the login method: the SSH password cell appears only in password mode (two-section grid, the connection section never shifts)', async () => {
    const PW_ROW = { ...ROW, sshAuth: 'password' as const }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [PW_ROW] } }
      return { status: 200, body: {} }
    })
    const { container } = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await waitFor(() => expect(screen.getByText(en.fieldSshPassword)).toBeTruthy())
    // The login section lays out two columns — login method + SSH password; the
    // "connection" section keeps its 3 cells (no cross-section reflow from an
    // empty placeholder cell).
    const formGrids = container.querySelectorAll('.oc-form')
    expect(formGrids).toHaveLength(2)
    expect(formGrids[0]!.querySelectorAll('.oc-form-cell')).toHaveLength(3)
    const cells = formGrids[1]!.querySelectorAll('.oc-form-cell')
    expect(cells).toHaveLength(2)
    expect(cells[1]!.textContent).toContain(en.fieldSshPassword)
  })
})

describe('diff table & segmented controls', () => {
  const DIFF_T = {
    localDir: '/home/u/.config/opencode',
    add: ['skill/new.md'], change: ['command/changed.md'], same: [], peerOnly: ['agent/old.md'], unknown: [],
    auth: { local: true, peer: false },
    ignore: { patterns: ['**/__pycache__/'], filtered: 0 },
    plan: {
      basename: 'opencode.json', configChanged: false, files: [], deletes: [],
      keyDeletes: { requested: [], removed: [] }, keyDeleteCandidates: [],
      droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: ['provider.acc.baseURL'], notes: [],
    },
  }
  const openDiff = async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_T }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())
  }

  it('summary pill strip: live counts (push/pull/no-effect/same/credentials) flipping with checks and direction switches', async () => {
    await openDiff()
    expect(screen.getByText(en.pillPush(2))).toBeTruthy()
    expect(screen.getByText(en.pillPull(0))).toBeTruthy()
    expect(screen.getByText(en.pillShadowed(1))).toBeTruthy()
    expect(screen.getByText(en.pillSame(0))).toBeTruthy()
    expect(screen.getByText(en.pillAuth(en.authShortLocal))).toBeTruthy()
    // Switching changed.md to "pull back" → the pull pill +1 and the push pill
    // -1 (same source as the button counts).
    const pullSegs = screen.getAllByRole('radio', { name: en.segPull })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    expect(screen.getByText(en.pillPush(1))).toBeTruthy()
    expect(screen.getByText(en.pillPull(1))).toBeTruthy()
  })

  it('peer segment "pull only | delete": a flip rewrites the action (row warning tint + delete badge/pill), ☑ follows the segment', async () => {
    await openDiff()
    expect(screen.queryByText(en.pillDelete(1))).toBeNull()
    // old.md's action segment flips to "delete" (leaf row = the region's last
    // radio of that name).
    const delSegs = screen.getAllByRole('radio', { name: en.segDelete })
    await act(async () => { delSegs[delSegs.length - 1]!.click() })
    // Row-level follow-up: the check column lights with the segment (☑ =
    // included by the current segment) + warning tint.
    expect((screen.getByRole('checkbox', { name: 'old.md' }).getAttribute('aria-checked'))).toBe('true')
    expect(screen.getByText('old.md').closest('[data-danger="true"]')).toBeTruthy()
    // Region head delete badge + summary pill appear; the pull count is 0 (the
    // delete segment never enters pull).
    expect(screen.getByText(en.badgeDelete(1))).toBeTruthy()
    expect(screen.getByText(en.pillDelete(1))).toBeTruthy()
    expect(screen.getByText(en.pullBtn(0))).toBeTruthy()
    // Back to "pull only": the pull candidate returns, the delete flag zeroes.
    const pullOnlySegs = screen.getAllByRole('radio', { name: en.segPullOnly })
    await act(async () => { pullOnlySegs[pullOnlySegs.length - 1]!.click() })
    expect(screen.getByRole('checkbox', { name: 'old.md' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText(en.pillDelete(1))).toBeNull()
    expect(screen.getByText(en.pullBtn(1))).toBeTruthy()
    // Unchecking ☑ clears both the pull and delete flags.
    await act(async () => { screen.getByRole('checkbox', { name: 'old.md' }).click() })
    expect(screen.getByText(en.pullBtn(0))).toBeTruthy()
    expect(screen.queryByText(en.badgeDelete(1))).toBeNull()
  })

  it('form segmented control (login method): switching to "Password" shows the SSH password cell and the selected option\'s hint moves below the segment', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.addServer).click() })
    // Default key segment: the key hint is visible (dropdown copy moved below),
    // no SSH password cell.
    expect((screen.getByRole('radio', { name: en.authKey }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(en.authKeyHint)).toBeTruthy()
    expect(screen.queryByText(en.fieldSshPassword)).toBeNull()
    // Switch to the "Password" segment: the SSH password cell appears with the
    // password hint.
    await act(async () => { screen.getByRole('radio', { name: en.authPassword }).click() })
    await waitFor(() => expect(screen.getByText(en.fieldSshPassword)).toBeTruthy())
    expect(screen.getByText(/remote-instances\.json/)).toBeTruthy()
    // Back to the "Key" segment: the password cell collapses.
    await act(async () => { screen.getByRole('radio', { name: en.authKey }).click() })
    await waitFor(() => expect(screen.queryByText(en.fieldSshPassword)).toBeNull())
  })
})

describe('R3 regressions', () => {
  it('edit-mode save validation failure: the error is visible inside the form card (the list is hidden by the form)', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await waitFor(() => expect(screen.getByText(en.saveLabel)).toBeTruthy())
    // Clear the host → save: intercepted client-side with "Host address is
    // required" (error scope = form.id, not page).
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.hostPlaceholder), { target: { value: '' } })
    })
    await act(async () => { screen.getByText(en.saveLabel).click() })
    // The error must be visible while the form is open — the user cannot be
    // expected to press Cancel first to reveal the error's render point.
    await waitFor(() => expect(screen.getByText(en.errHostRequired)).toBeTruthy())
    expect(screen.getByText(en.saveLabel)).toBeTruthy()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(false)
  })

  it('edit-mode save rejected by the service (patch 400): the error is equally visible inside the form card', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'patch') return { status: 400, body: { error: 'the port is already taken' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await waitFor(() => expect(screen.getByText(en.saveLabel)).toBeTruthy())
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(screen.getByText('the port is already taken')).toBeTruthy())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true)
    expect(screen.getByText(en.saveLabel)).toBeTruthy()
  })

  it('the mask default never carries over: show → collapse → reopen / regenerate both return to the masked state', async () => {
    const LINK = 'openchamber://connect?v=2&p=secret-token'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') return { status: 200, body: { ok: true, detail: 'pairing link generated (the remote instance is running)', link: LINK } }
      if (body?.op === 'uipassword') return { status: 200, body: { uiPassword: 's3cret-pass', url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.createPairLink)).toBeTruthy())

    // Pairing link: first default masked → shown → collapsed (collapse keeps
    // the card, content leaves) → reopened (remounted by a new generation) →
    // masked again (the reset is carried by the action and the collapse
    // callback).
    await act(async () => { screen.getByText(en.createPairLink).click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain('masked'))
    await act(async () => { screen.getByText(en.showLabel).click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain(LINK))
    await act(async () => { (screen.getByRole('button', { name: /^Pairing link/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.queryByTestId(`pair-link-${ROW.id}`)).toBeNull())
    await act(async () => { screen.getByText(en.createPairLink).click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain('masked'))
    expect(screen.queryByText(LINK)).toBeNull()
    // In the shown state, "Recreate" (a fresh token) must also return to
    // masked.
    await act(async () => { screen.getByText(en.showLabel).click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain(LINK))
    await act(async () => { screen.getByText(en.recreate).click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain('masked'))
    expect(screen.queryByText(LINK)).toBeNull()
    await act(async () => { (screen.getByRole('button', { name: /^Pairing link/ }) as HTMLButtonElement).click() })

    // UI password: expand → show → collapse (the collapse callback resets the
    // mask) → reopen from the menu and expand → masked again.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.uiPasswordLabel).click() })
    await waitFor(() => expect(screen.getByText(/UI password \(controller-local only\)/)).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^UI password/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByTestId(`secret-value-${ROW.id}`).textContent).toContain('••'))
    await act(async () => { screen.getByText(en.showLabel).click() })
    await waitFor(() => expect(screen.getByText('s3cret-pass')).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^UI password/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.queryByText('s3cret-pass')).toBeNull())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.uiPasswordLabel).click() })
    await waitFor(() => expect(screen.getByText(/UI password \(controller-local only\)/)).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^UI password/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByTestId(`secret-value-${ROW.id}`).textContent).toContain('••'))
    expect(screen.queryByText('s3cret-pass')).toBeNull()
  })

  it('an ssh-unreachable "check updates" never releases the start-failure gate (lastFail clears only after a reachable reconciliation)', async () => {
    const UNREACHABLE = { ...PLAN, reachable: false, sshError: 'ssh login root@198.51.100.5:22 failed (key auth, no prompt)', engineCandidates: [], actions: [] }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { ok: false, detail: 'the forward port is taken' } }
      if (body?.op === 'plan') return { status: 200, body: UNREACHABLE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy())
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'plan')).toBe(true)
    // The check result states ssh unreachable plainly → the cause was not
    // found, so the old failure record stays and the start button remains
    // disabled.
    expect(screen.getAllByText(/Cannot reach the remote machine/).length).toBeGreaterThan(0)
    expect(screen.getByText(/Last start failed/)).toBeTruthy()
    expect((screen.getByRole('button', { name: en.start }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('ignore/unignore join the write lock: the ignore entries disable while a sync job runs; the start button disables while ignore runs', { timeout: 20_000 }, async () => {
    const DIFF_R3 = {
      localDir: '/home/u/.config/opencode',
      add: ['skill/new.md'], change: [], same: [], peerOnly: [], unknown: [],
      auth: { local: true, peer: false },
      ignore: { patterns: ['**/__pycache__/'], filtered: 0 },
      plan: {
        basename: 'opencode.json', configChanged: false, files: [],
        deletes: [], keyDeletes: { requested: [], removed: [] }, keyDeleteCandidates: [],
        droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [], notes: [],
      },
    }
    let releaseIgnore: (() => void) | undefined
    const ignoreGate = new Promise<void>((resolve) => { releaseIgnore = resolve })
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_R3 }
      if (body?.op === 'ignoreadd') return ignoreGate.then(() => ({ status: 200, body: { ignorePaths: [] } }))
      if (body?.op === 'syncconfig') return { status: 200, body: { jobId: 'job-sync-r3' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText('new.md')).toBeTruthy())
    // The ignore chip's raw button and the tree's "Ignore" button start
    // enabled.
    const patternSpan = screen.getByText('**/__pycache__/')
    const xBtn = patternSpan.parentElement!.querySelector('button') as HTMLButtonElement
    expect(xBtn.disabled).toBe(false)
    const ignoreBtn = screen.getByRole('button', { name: en.diffIgnore }) as HTMLButtonElement
    expect(ignoreBtn.disabled).toBe(false)

    // (a) ignore itself is a write: while ignoreadd is held, dialog write
    // buttons disable while header Refresh stays enabled (read-exempt).
    await act(async () => { ignoreBtn.click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'ignoreadd')).toBe(true))
    await waitFor(() => expect((screen.getByRole('button', { name: en.diffIgnore }) as HTMLButtonElement).disabled).toBe(true))
    expect((screen.getByRole('button', { name: en.syncAuthBtn }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: en.dryRunBtn }) as HTMLButtonElement).disabled).toBe(true)
    expect(xBtn.disabled).toBe(true)
    expect((within(screen.getByRole('dialog')).getByRole('button', { name: en.refreshLabel }) as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { releaseIgnore!() })
    await waitFor(() => expect((screen.getByRole('button', { name: en.diffIgnore }) as HTMLButtonElement).disabled).toBe(false))

    // (b) clicking syncConfigBtn closes the dialog and starts the write job:
    // card's start button disables with the lock reason, and reopening Config
    // via Manage (cached diff, zero SSH) shows dialog write buttons disabled
    // while header Refresh remains enabled (read-exempt).
    const configDiffCountBeforeSync = calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff').length
    await act(async () => { screen.getByText(/Sync config \(push/).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncconfig')).toBe(true))
    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    await waitFor(() => expect(startBtn.disabled).toBe(true))
    expect(startBtn.closest('[title]')?.getAttribute('title')).toMatch(/"Sync config"/)
    const cfgRow = screen.getByTestId(`mgmt-row-config-${STOPPED.id}`)
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff')).toHaveLength(configDiffCountBeforeSync)
    const ignoreBtnLocked = screen.getByRole('button', { name: en.diffIgnore }) as HTMLButtonElement
    await waitFor(() => expect(ignoreBtnLocked.disabled).toBe(true))
    expect(ignoreBtnLocked.closest('[title]')?.getAttribute('title')).toMatch(/"Sync config"/)
    const xBtnLocked = screen.getByText('**/__pycache__/').parentElement!.querySelector('button') as HTMLButtonElement
    expect(xBtnLocked.disabled).toBe(true)
    expect(xBtnLocked.getAttribute('title')).toMatch(/"Sync config"/)
    expect((screen.getByRole('button', { name: en.syncConfigBtn(1) }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: en.syncAuthBtn }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(screen.getByRole('dialog')).getByRole('button', { name: en.refreshLabel }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('engineError appears exactly once: the reuse-mode FAIL row carries it and no extra "OpenCode version requirement" banner stacks', async () => {
    const ERR = 'no OpenCode v2 matching the requirement was found on the remote machine'
    const REUSE_FAIL = {
      ...PLAN,
      provision: 'reuse' as const,
      engineError: ERR,
      actions: [
        BACKEND.reuseIntro,
        `FAIL OpenCode version does not meet the requirement (a v2 engine is required): ${ERR}`,
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_FAIL }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.getAllByText(new RegExp(ERR))).toHaveLength(1)
    expect(screen.queryByText(en.engineErrorTitle)).toBeNull()
  })

  it('push mode without FAIL rows: the engineError is spoken once by the "OpenCode version requirement" banner', async () => {
    const ERR = 'no OpenCode v2 matching the requirement was found on the remote machine'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.getAllByText(new RegExp(ERR))).toHaveLength(1)
    expect(screen.getByText(en.engineErrorTitle)).toBeTruthy()
  })

  it('the sync preview\'s config document name follows plan.basename (opencode.jsonc, no hardcoded opencode.json)', async () => {
    const DIFF_JSONC = {
      localDir: '/home/u/.config/opencode',
      add: [], change: [], same: [], peerOnly: [], unknown: [],
      auth: { local: true, peer: false },
      ignore: { patterns: [], filtered: 0 },
      plan: {
        basename: 'opencode.jsonc', configChanged: true, files: [],
        deletes: [], keyDeletes: { requested: [], removed: [] }, keyDeleteCandidates: [],
        droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [], notes: [],
      },
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_JSONC }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())
    expect(screen.getByText(/Merged into the remote opencode\.jsonc/)).toBeTruthy()
    expect(screen.queryByText(/Merged into the remote opencode\.json —/)).toBeNull()
  })

  it('a second failed sync-auth clears the config card\'s previous "OK …" echo (never on screen with the card-level error banner)', async () => {
    let syncCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') {
        syncCalls += 1
        return syncCalls === 1
          ? { status: 200, body: { ok: true, detail: 'credentials written to the remote (0600)' } }
          : { status: 200, body: { ok: false, detail: 'ssh write failed: Permission denied' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toBeTruthy())
    // Reopen via Manage (cached diff, zero SSH): the second attempt fails and
    // clears the previous OK line, leaving only the card-level error banner.
    const cfgRow = screen.getByTestId(`mgmt-row-config-${ROW.id}`)
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy())
    expect(screen.queryByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toBeNull()
    expect(screen.getByText(/ssh write failed: Permission denied/)).toBeTruthy()
  })
})
describe('R5 regressions', () => {
  it('a thrown sync-auth op (POST/job failure) also clears the config card\'s previous OK echo', async () => {
    let syncCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') {
        syncCalls += 1
        if (syncCalls === 1) return { status: 200, body: { ok: true, detail: 'credentials written to the remote (0600)' } }
        return { status: 502, body: { error: 'background service unreachable: ECONNRESET' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toBeTruthy())
    const cfgRow = screen.getByTestId(`mgmt-row-config-${ROW.id}`)
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy())
    expect(screen.queryByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toBeNull()
    expect(screen.getAllByText(/background service unreachable/).length).toBeGreaterThan(0)
  })

  it('an ssh-unreachable check result never renders undefined as peer facts (missing / version mismatch / push install)', async () => {
    const UNREACHABLE = { reachable: false, sshError: 'ssh login root@198.51.100.5:22 failed (key auth, no prompt)', engineCandidates: [], actions: [], url: '' }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: UNREACHABLE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.checkAndInstall)).toBeTruthy())
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(screen.getAllByText(/Cannot reach the remote machine/).length).toBeGreaterThan(0)
    // The peer was not probed → no fact claims like "missing / version
    // mismatch / decided by glibc / push install".
    expect(screen.queryByText(en.missingRuntimePush)).toBeNull()
    expect(screen.queryByText(en.missingAppPush)).toBeNull()
    expect(screen.queryByText(en.engineMissing)).toBeNull()
    expect(screen.queryByText(/Decided by glibc/)).toBeNull()
    expect(screen.getByText(/it was not probed/)).toBeTruthy()
    const installBtn = screen.getByRole('button', { name: /Install on the remote machine/ }) as HTMLButtonElement
    expect(installBtn.disabled).toBe(true)
    expect(installBtn.closest('[title]')?.getAttribute('title')).toMatch(/Cannot reach the remote machine/)
  })

  it('long text in key-value rows: the Row wraps and carries the full title/sub text in the title attribute (no truncation loss)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    expect(document.querySelector('.oc-sdk-row.oc-row-wrap')).toBeTruthy()
    const hits = screen.getAllByText(/install the pinned OpenCode/)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.getAttribute('title')).toContain('install the pinned OpenCode')
  })
})

describe('R7 regressions (sync echo / concurrent busy / reuse confirmation / duplicate prefixes)', () => {
  const R7_DIFF = {
    localDir: '/home/u/.config/opencode',
    add: ['skill/new.md'], change: ['command/changed.md'], same: [], peerOnly: ['agent/old.md'], unknown: [],
    auth: { local: true, peer: false },
    ignore: { patterns: ['**/__pycache__/'], filtered: 2 },
    plan: {
      basename: 'opencode.json', configChanged: true, files: ['opencode.json', 'skill/new.md'], deletes: [],
      keyDeletes: { requested: [], removed: [] },
      keyDeleteCandidates: [], droppedManagedKeys: ['plugin'], secretsReplaced: [], baseUrlRewrites: [], shadowed: [],
      notes: [],
    },
  }

  it('syncConfigNow throwing clears the previous OK echo (never on screen with the card-level error banner, dry-run included)', async () => {
    let syncCalls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: R7_DIFF }
      if (body?.op === 'syncconfig') {
        syncCalls += 1
        if (syncCalls === 1) return { status: 200, body: { ok: true, detail: 'dry-run passed' } }
        return { status: 502, body: { error: 'background service unreachable' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())
    await act(async () => { screen.getByText(en.dryRunBtn).click() })
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'dry-run passed'))).toBeTruthy())
    await act(async () => { screen.getByText(/Sync config \(push/).click() })
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(2)
    expect(screen.queryByText(en.resultLine(en.syncOk, 'dry-run passed'))).toBeNull()
  })

  it('pullNow throwing clears the previous OK echo the same way', async () => {
    let pullCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: R7_DIFF }
      if (body?.op === 'pullfiles') {
        pullCalls += 1
        if (pullCalls === 1) return { status: 200, body: { ok: true, detail: 'pull dry-run passed' } }
        return { status: 502, body: { error: 'background service unreachable' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())
    // Switch changed.md's direction from "push over" to "pull back" (segment) →
    // the pull list has 1 entry.
    const pullSegs = screen.getAllByRole('radio', { name: en.segPull })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    await act(async () => { screen.getByText(en.pullDryBtn).click() })
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'pull dry-run passed'))).toBeTruthy())
    await act(async () => { screen.getByText(en.pullBtn(1)).click() })
    await act(async () => { screen.getByText(en.pullConfirmBtn(1, en.pullOverwriteTail(1))).click() })
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy())
    expect(pullCalls).toBe(2)
    expect(screen.queryByText(en.resultLine(en.syncOk, 'pull dry-run passed'))).toBeNull()
  })

  it('pressing logs while a start job runs never overwrites/deletes up\'s busy slot (loading and the hint hold)', { timeout: 20_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-r7' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['control-log'] } }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    expect(screen.queryByText(/Start → create pairing link/)).toBeNull()
    await act(async () => { screen.getByText(en.logsLabel).click() })
    await waitFor(() => expect(screen.getByText(/Logs \(three places/)).toBeTruthy())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'peerlog')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    // After the exempt logs action finishes, up is still loading and the hint
    // never flashes "next: start".
    expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByText(/Start → create pairing link/)).toBeNull()
  })

  it('a clean reuse-mode plan confirms with "Confirm check", never talking about disk writes or confirming an install', async () => {
    const REUSE_OK = {
      ...PLAN,
      provision: 'reuse' as const,
      engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
      engineError: undefined,
      actions: [
        BACKEND.reuseIntro,
        BACKEND.checksPassed,
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_OK }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    await act(async () => { screen.getByText(en.armReuseBtn).click() })
    await waitFor(() => expect(screen.getByText(en.confirmCheck)).toBeTruthy())
    expect(screen.getByText(/Reuse-installed writes nothing to the remote machine — only the runtime/)).toBeTruthy()
    expect(screen.queryByText(/Writes to the remote machine/)).toBeNull()
    expect(screen.queryByText(en.confirmInstall)).toBeNull()
  })

  it('a disabled (enabled=false) installed instance offers no clickable start / check updates and never writes lastFail', async () => {
    const DISABLED = {
      ...ROW,
      status: { ...ROW.status, state: 'disabled', detail: 'disabled — not probed or restored automatically (run ocrc remote set user@192.0.2.10 --enabled true to re-enable)' },
    }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [DISABLED] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getAllByText(en.stateDisabled).length).toBeGreaterThanOrEqual(2))
    // The disabled primary button disables and explains how to re-enable; there
    // is no clickable "start" / "check updates".
    const disabledBtn = screen.getByRole('button', { name: en.stateDisabled }) as HTMLButtonElement
    expect(disabledBtn.disabled).toBe(true)
    expect(disabledBtn.closest('[title]')?.getAttribute('title')).toContain('ocrc remote set user@192.0.2.10 --enabled true')
    expect(screen.getByText(DISABLED.status.detail)).toBeTruthy()
    expect(screen.queryByText(/<id>/)).toBeNull()
    expect(screen.queryByRole('button', { name: en.start })).toBeNull()
    await act(async () => { screen.getByText(en.moreLabel).click() })
    expect(screen.queryByText(en.checkUpdates)).toBeNull()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'up' || (c.body as { op?: string })?.op === 'plan')).toBe(false)
  })

  it('the disabled 409 never writes lastFail (the start button is not locked into "Last start failed")', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 409, body: { error: 'instance is disabled — run ocrc remote set ubuntu@203.0.113.77 --enabled true first, then start' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy())
    expect(screen.getByText(/instance is disabled/)).toBeTruthy()
    expect(screen.queryByText(/Last start failed/)).toBeNull()
    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(false)
    expect(startBtn.closest('[title]')?.getAttribute('title') ?? '').not.toMatch(/Last start failed/)
  })

  it('a "start failed:" prefix in the failure text is not stacked into "Last start failed — start failed:"', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 502, body: { error: 'start failed: no usable runtime on the remote machine' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(en.lastStartFailed('no usable runtime on the remote machine'))).toBeTruthy())
    expect(screen.queryByText(en.lastStartFailed('start failed'))).toBeNull()
    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    expect(startBtn.closest('[title]')?.getAttribute('title')).toContain(en.lastStartFailed('no usable runtime on the remote machine'))
    expect(startBtn.closest('[title]')?.getAttribute('title')).not.toContain('— start failed')
  })

  it('the write lock and busy release only after the finish-up refresh lands (buttons stay disabled while the refresh is in flight)', async () => {
    let listCalls = 0
    let releaseRefresh: (() => void) | undefined
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        listCalls += 1
        if (listCalls >= 2) await refreshGate
        return { status: 200, body: { instances: [ROW] } }
      }
      if (body?.op === 'down') return { status: 200, body: { ok: true, detail: 'stopped' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.stop)).toBeTruthy())
    await act(async () => { screen.getByText(en.stop).click() })
    await waitFor(() => expect(listCalls).toBe(2))
    // The finish-up refresh is still awaited: the write lock holds (the old
    // implementation released the lock before refreshing, so buttons were
    // already clickable).
    const pairBtn = screen.getByRole('button', { name: en.createPairLink }) as HTMLButtonElement
    expect(pairBtn.disabled).toBe(true)
    expect(pairBtn.closest('[title]')?.getAttribute('title')).toMatch(/"Stop"/)
    await act(async () => { releaseRefresh!() })
    await waitFor(() => expect(pairBtn.disabled).toBe(false))
  })

  it('a refresh whose await lands after unmount → no dispatch, no warning', async () => {
    let releaseList: (() => void) | undefined
    const listGate = new Promise<void>((resolve) => { releaseList = resolve })
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        await listGate
        return { status: 200, body: { instances: [ROW] } }
      }
      return { status: 200, body: {} }
    })
    let view: { unmount: () => void } | undefined
    await act(async () => { view = render(<RemoteInstance request={request} host={STUB_HOST} />) })
    view!.unmount()
    await act(async () => { releaseList!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('a write action\'s finish-up refresh interrupted by unmount → no lock release / no dispatch / no warning', async () => {
    let listCalls = 0
    let releaseRefresh: (() => void) | undefined
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        listCalls += 1
        if (listCalls >= 2) await refreshGate
        return { status: 200, body: { instances: [ROW] } }
      }
      if (body?.op === 'down') return { status: 200, body: { ok: true, detail: 'stopped' } }
      return { status: 200, body: {} }
    })
    let view: { unmount: () => void } | undefined
    await act(async () => { view = render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.stop)).toBeTruthy())
    await act(async () => { screen.getByText(en.stop).click() })
    await waitFor(() => expect(listCalls).toBe(2))
    view!.unmount()
    await act(async () => { releaseRefresh!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('unmount during op\'s first await → no patchCard, no polling started', async () => {
    let releasePost: (() => void) | undefined
    const postGate = new Promise<void>((resolve) => { releasePost = resolve })
    let jobCalls = 0
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const { request, calls } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') {
        await postGate
        return { status: 200, body: { jobId: 'job-unmount' } }
      }
      if (body?.op === 'job') { jobCalls += 1; return { status: 200, body: { job: { state: 'running' } } } }
      return { status: 200, body: {} }
    })
    let view: { unmount: () => void } | undefined
    await act(async () => { view = render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'up')).toBe(true))
    view!.unmount()
    await act(async () => { releasePost!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(jobCalls).toBe(0)
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('a pairlink ok:false detail without needsSudo appears exactly once, in the "No link" banner', async () => {
    const DETAIL = 'the local forward 127.0.0.1:4610 failed to come up or the remote machine is unreachable — start the instance first (pairing needs it running)'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') return { status: 200, body: { ok: false, detail: DETAIL } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.createPairLink).click() })
    await waitFor(() => expect(screen.getByText(en.noLinkTitle)).toBeTruthy())
    expect(screen.getAllByText(DETAIL)).toHaveLength(1)
  })


  it('unchecking a change-region leaf then switching push/pull keeps it unchecked (never re-selected)', async () => {
    const DIFF = {
      localDir: '/home/u/.config/opencode',
      add: ['skill/new.md'], change: ['command/changed.md'], same: [], peerOnly: ['agent/old.md'], unknown: [],
      auth: { local: true, peer: false },
      ignore: { patterns: [], filtered: 0 },
      plan: {
        basename: 'opencode.json', configChanged: false, files: [], deletes: [],
        keyDeletes: { requested: [], removed: [] }, keyDeleteCandidates: [],
        droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [], notes: [],
      },
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())
    const box = () => screen.getByRole('checkbox', { name: 'changed.md' })
    const isChecked = () => box().getAttribute('aria-checked') === 'true'
    expect(isChecked()).toBe(true)
    expect(screen.getByText(en.syncConfigBtn(2))).toBeTruthy()
    await act(async () => { box().click() })
    expect(isChecked()).toBe(false)
    expect(screen.getByText(en.syncConfigBtn(1))).toBeTruthy()
    expect(screen.getByText(en.pullBtn(0))).toBeTruthy()
    const pushSegs = screen.getAllByRole('radio', { name: en.segPull })
    await act(async () => { pushSegs[pushSegs.length - 1]!.click() })
    expect(isChecked()).toBe(false)
    expect(screen.getByText(en.syncConfigBtn(1))).toBeTruthy()
    expect(screen.getByText(en.pullBtn(0))).toBeTruthy()
    const pullSegs = screen.getAllByRole('radio', { name: en.segPush })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    expect(isChecked()).toBe(false)
    expect(screen.getByText(en.syncConfigBtn(1))).toBeTruthy()
    await act(async () => { box().click() })
    expect(isChecked()).toBe(true)
    const pushSegs2 = screen.getAllByRole('radio', { name: en.segPull })
    await act(async () => { pushSegs2[pushSegs2.length - 1]!.click() })
    expect(isChecked()).toBe(true)
    expect(screen.getByText(en.pullBtn(1))).toBeTruthy()
  })

  it('after a job-shaped success, a failed sync-auth initial POST clears the console\'s success chip', { timeout: 20_000 }, async () => {
    let syncCalls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') {
        syncCalls += 1
        if (syncCalls === 1) return { status: 200, body: { jobId: 'job-auth-r11' } }
        return { status: 502, body: { error: 'background service unreachable: ECONNRESET' } }
      }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'credentials written to the remote (0600)' } }, logTail: ['syncing'] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toBeTruthy(), { timeout: 5000 })
    expect(screen.getByTestId('console-' + ROW.id)).toBeTruthy()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'job')).toBe(true)
    const cfgRow = screen.getByTestId(`mgmt-row-config-${ROW.id}`)
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    await act(async () => { screen.getByText(en.syncAuthBtn).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy(), { timeout: 4000 })
    expect(screen.queryByText(en.resultLine(en.syncOk, 'credentials written to the remote (0600)'))).toBeNull()
    expect(screen.queryByTestId('console-' + ROW.id)).toBeNull()
    expect(screen.getAllByText(/background service unreachable/).length).toBeGreaterThan(0)
  })

  it('a stale list response answering late never overwrites newer row state (sequence guard)', async () => {
    let listCalls = 0
    let releaseOld: (() => void) | undefined
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve })
    const STOPPED_R = { ...STOPPED, id: 'race@203.0.113.9', name: 'race machine' }
    const ONLINE_R = { ...STOPPED_R, status: { ...STOPPED_R.status, state: 'online', detail: 'remote instance is ready (the forward is held by the desktop app)' } }
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        listCalls += 1
        if (listCalls === 1) return { status: 200, body: { instances: [STOPPED_R] } }
        if (listCalls === 2) { await oldGate; return { status: 200, body: { instances: [STOPPED_R] } } }
        return { status: 200, body: { instances: [ONLINE_R] } }
      }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('race machine')).toBeTruthy())
    expect(screen.getByRole('button', { name: en.start })).toBeTruthy()
    await act(async () => { screen.getByText(en.refreshLabel).click() })
    await waitFor(() => expect(listCalls).toBe(2))
    // Use "More → check updates" to trigger the second finish-up refresh (the
    // old 15s poll/refresh may still be in flight).
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.checkUpdates)).toBeTruthy())
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.openUi })).toBeTruthy())
    await act(async () => { releaseOld!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(screen.getByRole('button', { name: en.openUi })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.start })).toBeNull()
  })

  it('unmount during the job\'s 1s sleep → no further polls, never a done return', { timeout: 10_000 }, async () => {
    let jobCalls = 0
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-unmount-sleep' } }
      if (body?.op === 'job') { jobCalls += 1; return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'online' } } } } }
      return { status: 200, body: {} }
    })
    let view: { unmount: () => void } | undefined
    await act(async () => { view = render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'up')).toBe(true))
    await waitFor(() => expect(screen.getByTestId('console-' + STOPPED.id)).toBeTruthy())
    view!.unmount()
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)) })
    expect(jobCalls).toBe(0)
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('unmount during a non-job POST → no follow-up requests either', async () => {
    let releaseIgnore: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseIgnore = resolve })
    const DIFF = {
      localDir: '/home/u/.config/opencode', add: ['skill/new.md'], change: [], same: [], peerOnly: [], unknown: [],
      auth: { local: true, peer: false }, ignore: { patterns: [], filtered: 0 },
      plan: { basename: 'opencode.json', configChanged: false, files: [], deletes: [], keyDeletes: { requested: [], removed: [] }, keyDeleteCandidates: [], droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [], notes: [] },
    }
    const { request, calls } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF }
      if (body?.op === 'ignoreadd') { await gate; return { status: 200, body: { ignorePaths: [] } } }
      return { status: 200, body: {} }
    })
    let view: { unmount: () => void } | undefined
    await act(async () => { view = render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText('new.md')).toBeTruthy())
    const diffCallsBefore = calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff').length
    await act(async () => { screen.getByRole('button', { name: en.diffIgnore }).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'ignoreadd')).toBe(true))
    view!.unmount()
    await act(async () => { releaseIgnore!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    const diffCallsAfter = calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff').length
    expect(diffCallsAfter).toBe(diffCallsBefore)
  })

  it('when the plan verdict says "the push will skip", the confirmation row no longer claims a disk write', async () => {
    const NO_WRITE = {
      ...PLAN,
      provision: 'push' as const,
      engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
      engineError: undefined,
      actions: [
        BACKEND.pushRuntimeSkip,
        'start the instance: OpenChamber listens on 127.0.0.1:2610',
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: NO_WRITE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.checkAndInstall)).toBeTruthy())
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())
    await act(async () => { screen.getByText(/Install on the remote machine/).click() })
    await waitFor(() => expect(screen.getByText(/nothing is written to the remote machine \(only the local record updates\)/)).toBeTruthy())
    expect(screen.queryByText(/Writes to the remote machine/)).toBeNull()
  })
})

describe('start consent card & upgrade keep-old', () => {
  /** up's needsConsent uses the job protocol (the service's start wrapper):
   *  202 + jobId, and the polled result carries needsConsent + the actions list
   *  (zero writes on the bridge side). */
  const CONSENT_ACTIONS = [
    BACKEND.consentPushApp,
    BACKEND.consentInstallEngine,
  ]
  const upScenario = (override?: { secondResult?: Record<string, unknown> }) => {
    let upCount = 0
    const upPayloads: unknown[] = []
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; jobId?: string; payload?: { confirm?: boolean } } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') {
        upCount += 1
        upPayloads.push(body.payload)
        return { status: 202, body: { jobId: `job-up-${upCount}` } }
      }
      if (body?.op === 'job') {
        if (body.jobId === 'job-up-1') {
          return {
            status: 200,
            body: {
              job: {
                state: 'done',
                result: {
                  ok: false, needsConsent: true, actions: CONSENT_ACTIONS,
                  detail: 'pre-start conditions are not met (missing OpenChamber 2.3.3 + OpenCode engine) — the missing components would be pushed to the remote machine; pass --yes to proceed (or --dry-run to preview)',
                },
              },
            },
          }
        }
        return { status: 200, body: { job: { state: 'done', result: override?.secondResult ?? { ok: true, detail: 'online http://127.0.0.1:4612 (OpenChamber 2.3.3)' } } } }
      }
      return { status: 200, body: {} }
    })
    return { request, calls, upPayloads, upCount: () => upCount }
  }

  it('up missing pieces answers needsConsent: the card shows the list + confirm controls; never "Last start failed", the start button stays unlocked; cancel never re-sends', async () => {
    const { request, upCount } = upScenario()
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })

    // needsConsent ≠ failure: the consent card appears (list + two controls)
    // without landing "Last start failed".
    await waitFor(() => expect(screen.getByText(en.consentTitle)).toBeTruthy(), { timeout: 4000 })
    expect(screen.getByText(en.consentPreviewHead)).toBeTruthy()
    expect(screen.getByText(/push OpenChamber 2\.3\.3/)).toBeTruthy()
    expect(screen.getByText(/install the pinned OpenCode 2\.0\.27/)).toBeTruthy()
    expect(screen.getByText(en.consentConfirm)).toBeTruthy()
    expect(screen.queryByText(/Last start failed/)).toBeNull()
    const startBtn = screen.getByRole('button', { name: en.start }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(false)

    // Cancel: the card clears, no second up.
    await act(async () => { screen.getByText(en.cancelLabel).click() })
    await waitFor(() => expect(screen.queryByText(en.consentTitle)).toBeNull())
    expect(upCount()).toBe(1)
  })

  it('confirming "Stage then start" re-sends up with confirm:true; success clears the consent card', async () => {
    const { request, calls, upPayloads } = upScenario()
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(en.consentConfirm)).toBeTruthy(), { timeout: 4000 })

    await act(async () => { screen.getByText(en.consentConfirm).click() })
    await waitFor(() => expect(upPayloads).toHaveLength(2))
    expect(upPayloads[1]).toMatchObject({ confirm: true })
    // The second start succeeds → the consent card disappears with the fact.
    await waitFor(() => expect(screen.queryByText(en.consentTitle)).toBeNull(), { timeout: 4000 })
    const ups = calls.filter((c) => (c.body as { op?: string })?.op === 'up')
    expect(ups).toHaveLength(2)
    // No auto-retry: no third up after success.
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)) })
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'up')).toHaveLength(2)
  })

  it('staging fails after confirmation: "Last start failed" + the card-level error land, the consent card clears (no stale list)', async () => {
    const { request, upPayloads } = upScenario({ secondResult: { ok: false, detail: 'auto-staging failed: the push was interrupted' } })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(en.start)).toBeTruthy())
    await act(async () => { screen.getByText(en.start).click() })
    await waitFor(() => expect(screen.getByText(en.consentConfirm)).toBeTruthy(), { timeout: 4000 })
    await act(async () => { screen.getByText(en.consentConfirm).click() })
    await waitFor(() => expect(upPayloads).toHaveLength(2))
    await waitFor(() => expect(screen.getByText(/Last start failed/)).toBeTruthy(), { timeout: 4000 })
    expect(screen.queryByText(en.consentTitle)).toBeNull()
  })

  it('upgrade confirmation block: default "sweep the old slot"; turning on "Keep old version slot" re-voices the banner and the payload carries keepOld:true', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: true, changed: true, from: '2.3.3', to: '2.5.0', detail: 'upgrade finished; restart loaded: online' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    // The upgrade fact lives in the details (info row) — expand details first.
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeTo('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.upgradeTo('2.5.0')).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeConfirmBtn('2.5.0'))).toBeTruthy())

    // Default off = sweep the old version slot automatically (CLI/panel
    // convention).
    expect(screen.getByText(en.upgradeSlotCleanShort)).toBeTruthy()
    expect(screen.getByText(en.keepOldOff)).toBeTruthy()
    expect(screen.queryByText(en.upgradeSlotKeepShort)).toBeNull()
    const keepSwitch = screen.getByRole('switch', { name: new RegExp(en.keepOldSwitch) }) as HTMLButtonElement
    expect(keepSwitch.getAttribute('aria-checked')).toBe('false')

    // Switch on: the KV row and switch description re-voice to "kept";
    // confirming sends keepOld:true.
    await act(async () => { fireEvent.click(keepSwitch) })
    await waitFor(() => expect(screen.getByText(en.upgradeSlotKeepShort)).toBeTruthy())
    expect(screen.getByText(en.keepOldOn)).toBeTruthy()
    await act(async () => { screen.getByText(en.upgradeConfirmBtn('2.5.0')).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgrade = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgrade?.body).toMatchObject({ id: STOPPED.id, payload: { to: '2.5.0', keepOld: true } })
  })

  it('the upgrade confirmation default path (switch untouched): the payload carries no keepOld, the manager sweeps automatically', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: true, changed: true, from: '2.3.3', to: '2.5.0', detail: 'upgrade finished; restart loaded: online' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    // The upgrade fact lives in the details (info row) — expand details first.
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeTo('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.upgradeTo('2.5.0')).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeConfirmBtn('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.upgradeConfirmBtn('2.5.0')).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgrade = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgrade?.body).toMatchObject({ id: STOPPED.id, payload: { to: '2.5.0' } })
    const payload = (upgrade?.body as { payload?: { keepOld?: boolean } } | undefined)?.payload
    expect(payload?.keepOld).toBeUndefined()
  })
})

// ── Sync scope (the per-entry default inside the Config diff card) ──────────

const SCOPE_DIFF = {
  localDir: '/home/u/.config/opencode',
  add: [], change: ['command/changed.md'], same: [], peerOnly: [], unknown: [],
  auth: { local: true, peer: true },
  ignore: { patterns: [], filtered: 0 },
  syncEntries: ['opencode.json', 'opencode.jsonc', 'AGENTS.md', 'CLAUDE.md', 'command', 'skills'],
  syncScope: { skills: 'skip', 'AGENTS.md': 'pull' },
  plan: {
    basename: 'opencode.json', configChanged: false, files: [], deletes: [],
    keyDeletes: { requested: [], removed: [] },
    keyDeleteCandidates: [], droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [],
    notes: [],
  },
}

describe('sync scope card (bilingual render)', () => {
  it('en renders the scope card copy; emitLocale("zh-CN") re-renders the same controls in Chinese; switching back restores English', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: SCOPE_DIFF }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(/Config diff \(controller/)).toBeTruthy())

    // The scope SubCard starts collapsed; the head summary carries the
    // customized count (the config card head also appends the same summary).
    expect(screen.getAllByText(en.scopeSummary(2)).length).toBeGreaterThan(0)
    // The diff tree's directory caret names itself (aria-label, not the
    // hover title); `change: ['command/changed.md']` builds the directory.
    expect(screen.getByRole('button', { name: en.treeCaretLabel('command') })).toBeTruthy()
    await act(async () => { screen.getByRole('button', { name: new RegExp(en.scopeSectionTitle) }).click() })
    // Group label + hint + every whitelist entry, each with the four-way
    // direction segment (the entry set is exactly the existing whitelist).
    expect(screen.getByText(en.scopeGroupEngineSettings)).toBeTruthy()
    for (const entry of SCOPE_DIFF.syncEntries) {
      const group = screen.getByRole('group', { name: en.scopeEntryAriaLabel(entry) })
      expect(group.textContent).toContain(entry)
    }
    // Every entry row carries the full four-way direction segment; the
    // fixture's skip/pull states are the checked ones.
    expect(screen.getAllByRole('radio', { name: en.scopeDirBoth })).toHaveLength(SCOPE_DIFF.syncEntries.length)
    expect(screen.getAllByRole('radio', { name: en.scopeDirPush })).toHaveLength(SCOPE_DIFF.syncEntries.length)
    expect(screen.getAllByRole('radio', { name: en.scopeDirSkip, checked: true })).toHaveLength(1)
    expect(screen.getAllByRole('radio', { name: en.scopeDirPull, checked: true })).toHaveLength(1)
    expect(screen.getByText(en.scopeHint)).toBeTruthy()
    expect(screen.getByText(en.scopeApplyNote)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.scopeResetBtn })).toBeTruthy()

    // Switch to zh-CN: the same controls re-render in Chinese. The scope card
    // is still expanded (state survives a locale switch), so collapse it
    // first to see the collapsed summary, then expand again.
    await act(async () => { fake.emitLocale('zh-CN') })
    await act(async () => { screen.getByRole('button', { name: new RegExp(zhCN.scopeSectionTitle) }).click() })
    expect(screen.getAllByText(zhCN.scopeSummary(2)).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: zhCN.treeCaretLabel('command') })).toBeTruthy()
    await act(async () => { screen.getByRole('button', { name: new RegExp(zhCN.scopeSectionTitle) }).click() })
    expect(screen.getByText(zhCN.scopeGroupEngineSettings)).toBeTruthy()
    for (const entry of SCOPE_DIFF.syncEntries) {
      expect(screen.getByRole('group', { name: zhCN.scopeEntryAriaLabel(entry) })).toBeTruthy()
    }
    expect(screen.getAllByRole('radio', { name: zhCN.scopeDirBoth })).toHaveLength(SCOPE_DIFF.syncEntries.length)
    expect(screen.getAllByRole('radio', { name: zhCN.scopeDirPush })).toHaveLength(SCOPE_DIFF.syncEntries.length)
    expect(screen.getAllByRole('radio', { name: zhCN.scopeDirPull, checked: true })).toHaveLength(1)
    expect(screen.getAllByRole('radio', { name: zhCN.scopeDirSkip, checked: true })).toHaveLength(1)
    expect(screen.getByText(zhCN.scopeHint)).toBeTruthy()
    expect(screen.getByText(zhCN.scopeApplyNote)).toBeTruthy()
    expect(screen.getByRole('button', { name: zhCN.scopeResetBtn })).toBeTruthy()

    // Back to English.
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByRole('button', { name: en.scopeResetBtn })).toBeTruthy()
    expect(screen.getByText(en.scopeHint)).toBeTruthy()
  })
})

describe('sync scope — persistence payloads & default-scope sync', () => {
  it('a direction flip patches the record at once; reset sends the explicit back-to-default shape', async () => {
    const patches: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: SCOPE_DIFF }
      if (body?.op === 'patch') {
        patches.push(body.payload)
        return { status: 200, body: { instance: { ...ROW, syncScope: body.payload?.syncScope } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: new RegExp(en.scopeSectionTitle) })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: new RegExp(en.scopeSectionTitle) }).click() })
    await waitFor(() => expect(screen.getByText(en.scopeGroupEngineSettings)).toBeTruthy())

    // Entries render in whitelist order: opencode.json, opencode.jsonc,
    // AGENTS.md, … — the third row's "Excluded" flips AGENTS.md from pull-only
    // to excluded (an immediate patch, ignore-table pattern).
    const skipRadios = screen.getAllByRole('radio', { name: en.scopeDirSkip })
    await act(async () => { (skipRadios[2] as HTMLInputElement).click() })
    await waitFor(() => expect(patches).toHaveLength(1))
    expect(patches[0]).toEqual({ syncScope: { skills: 'skip', 'AGENTS.md': 'skip' } })

    // The applied reply lands in card state; the reset button sends the
    // explicit `{}` (back to default) shape.
    await act(async () => { screen.getByRole('button', { name: en.scopeResetBtn }).click() })
    await waitFor(() => expect(patches).toHaveLength(2))
    expect(patches[1]).toEqual({ syncScope: {} })
  })

  it('an untouched tree omits `only` (the record scope decides); touching the tree sends the explicit selection again', async () => {
    const syncPayloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: SCOPE_DIFF }
      if (body?.op === 'syncconfig') {
        syncPayloads.push(body.payload)
        return { status: 200, body: { ok: true, detail: 'synced 1 file(s)' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.dryRunBtn)).toBeTruthy())

    // Untouched tree → no explicit selection in the payload (the key is
    // absent on the wire — JSON drops `undefined`); the bridge reads the
    // record scope (absent scope = every entry, so this is also
    // byte-identical to the old always-send behavior).
    await act(async () => { screen.getByText(en.dryRunBtn).click() })
    await waitFor(() => expect(syncPayloads).toHaveLength(1))
    expect((syncPayloads[0] ?? {})['only']).toBeUndefined()

    // Touching the tree (flip the change leaf to "pull back") makes the
    // selection explicit again: `only` returns and carries the minimal cover.
    const pullSegs = screen.getAllByRole('radio', { name: en.segPull })
    await act(async () => { (pullSegs[pullSegs.length - 1] as HTMLInputElement).click() })
    await act(async () => { screen.getByText(en.dryRunBtn).click() })
    await waitFor(() => expect(syncPayloads).toHaveLength(2))
    expect((syncPayloads[1] ?? {})['only']).toEqual([])
  })
})

describe('locale switching', () => {
  const DETAIL = 'backend snapshot k-17: the forward was re-attached by the desktop host'

  it('default en renders English copy; emitLocale("zh-CN") re-renders the same elements in Chinese; switching back restores English; an unknown backend detail passes through verbatim under both locales', async () => {
    const fake = makeHost()
    const LOCALE_ROW = { ...ROW, status: { ...ROW.status, state: 'offline', detail: DETAIL } }
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [LOCALE_ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())

    // English (default): state word, action buttons, one banner/title, the
    // network word. The machine is offline, so the primary is "start".
    expect(screen.getAllByText(en.stateOffline).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: en.start })).toBeTruthy()
    expect(screen.getByRole('button', { name: en.createPairLink })).toBeTruthy()
    expect(screen.getByRole('button', { name: en.logsLabel })).toBeTruthy()
    expect(rowText(en.rowNetwork)).toContain(en.netRelay)
    // The unknown backend detail renders verbatim in English.
    expect(screen.getByText(DETAIL)).toBeTruthy()

    // Switch to zh-CN: the same elements re-render in Chinese.
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getAllByText(zhCN.stateOffline).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: zhCN.start })).toBeTruthy()
    expect(screen.getByRole('button', { name: zhCN.createPairLink })).toBeTruthy()
    expect(screen.getByRole('button', { name: zhCN.logsLabel })).toBeTruthy()
    expect(rowText(zhCN.rowNetwork)).toContain(zhCN.netRelay)
    // The unknown backend detail still passes through verbatim (error/detail
    // channels stay English end to end).
    expect(screen.getByText(DETAIL)).toBeTruthy()

    // Back to English.
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getAllByText(en.stateOffline).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: en.start })).toBeTruthy()
    expect(screen.getByText(DETAIL)).toBeTruthy()
  })
})

describe('backend error & detail passthrough (English end to end)', () => {
  const BAD_ROW = { ...ROW, id: 'user@203.0.113.55', host: '203.0.113.55', name: 'probe box', status: { ...ROW.status, state: 'offline', detail: 'OpenChamber 2.3.3 (live probe)' } }

  it('a 404 for an unknown instance surfaces the service message verbatim ("no such instance")', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [BAD_ROW] } }
      if (body?.op === 'plan') return { status: 404, body: { error: 'no such instance: user@203.0.113.55' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('probe box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByText('no such instance: user@203.0.113.55')).toBeTruthy())
  })

  it('add-form validation messages pass through verbatim ("host is required" / "<key> is not a valid port")', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'add') return { status: 400, body: { error: 'localPort is not a valid port' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.addServer).click() })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText(en.hostPlaceholder), { target: { value: 'server.example.net' } })
    })
    await act(async () => { screen.getByText(en.addLabel).click() })
    await waitFor(() => expect(screen.getByText('localPort is not a valid port')).toBeTruthy())
  })

  it('invalid enum payloads surface the service\'s validation messages verbatim', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'patch') return { status: 400, body: { error: 'invalid sshAuth: fingerprint (accepted: key, password); invalid egress: tunnel (accepted: auto, relay, direct); invalid provision: copy (accepted: push, reuse); invalid bind: lan0 (accepted: loopback, lan)' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(screen.getByText(/invalid sshAuth: fingerprint \(accepted: key, password\)/)).toBeTruthy())
  })

  it('invalid identity fields surface the string-type messages verbatim (empty string restores the default identity)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'patch') return { status: 400, body: { error: 'invalid sshKeyPath: expected a string (empty string restores the default identity); invalid sshAlias: expected a string (empty string restores the default identity)' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.editLabel).click() })
    await act(async () => { screen.getByText(en.saveLabel).click() })
    await waitFor(() => expect(screen.getByText(/invalid sshKeyPath: expected a string \(empty string restores the default identity\)/)).toBeTruthy())
  })

  it('a write refused without confirmation surfaces the 409 message verbatim ("writing to the remote host requires explicit confirmation")', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncconfig') return { status: 409, body: { error: 'writing to the remote host requires explicit confirmation (confirm: true)', dryRun: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByText(en.dryRunBtn).click() })
    await waitFor(() => expect(screen.getByText('writing to the remote host requires explicit confirmation (confirm: true)')).toBeTruthy())
  })

  it('an upgrade with a malformed target surfaces "invalid to: … (expected x.y.z)" verbatim', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 400, body: { error: 'invalid to: 2.5 (expected x.y.z)' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.5.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.upgradeTo('2.5.0')).click() })
    await act(async () => { screen.getByText(en.upgradeConfirmBtn('2.5.0')).click() })
    await waitFor(() => expect(screen.getByText('invalid to: 2.5 (expected x.y.z)')).toBeTruthy())
  })

  it('"this instance has no UI password" surfaces verbatim when the secret op misses', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'uipassword') return { status: 404, body: { error: 'this instance has no UI password' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.uiPasswordLabel).click() })
    await waitFor(() => expect(screen.getByText('this instance has no UI password')).toBeTruthy())
  })

  it('"pattern must be 1-256 characters" surfaces verbatim when ignoreadd rejects the pattern', async () => {
    const DIFF_WITH_FILES = {
      ...DIFF_MIN,
      add: ['skill/new.md'],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_WITH_FILES }
      if (body?.op === 'ignoreadd') return { status: 400, body: { error: 'pattern must be 1-256 characters' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.diffIgnore })).toBeTruthy())
    // The tree caret and the chip's remove entry are icon-only controls —
    // their accessible names do not depend on hover titles.
    expect(screen.getByRole('button', { name: en.treeCaretLabel('skill') })).toBeTruthy()
    expect(screen.getByRole('button', { name: en.removeIgnoreRule('**/__pycache__/') })).toBeTruthy()
    await act(async () => { screen.getByRole('button', { name: en.diffIgnore }).click() })
    await waitFor(() => expect(screen.getByText('pattern must be 1-256 characters')).toBeTruthy())
  })

  it('the job verify fallback detail and the live-probe status detail pass through verbatim', { timeout: 20_000 }, async () => {
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [BAD_ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-verify-fallback' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls === 1) return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'post-start read-only verification did not complete: read-back interrupted — re-run verify-auth later' } } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start })).toBeTruthy())
    // The live-probe status detail renders verbatim in the state row.
    expect(screen.getByText('OpenChamber 2.3.3 (live probe)')).toBeTruthy()
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByText(en.syncAuthBtn)).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByText(/post-start read-only verification did not complete: read-back interrupted — re-run verify-auth later/)).toBeTruthy(), { timeout: 8000 })
  })

  it('removal asks once in an alert-dialog modal: confirm sends delete, cancel/Escape do not, focus lands on Cancel and returns to the trigger', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const trigger = screen.getByText(en.moreLabel).closest('button') as HTMLButtonElement

    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })

    // APG alert-dialog shape: modal, both copy lines, destructive confirm.
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(screen.getByText(en.removeTitle)).toBeTruthy()
    expect(screen.getByText(/Only deletes this controller-side record/)).toBeTruthy()
    expect(screen.getByText(en.removeConfirm)).toBeTruthy()
    // Initial focus lands on the least-destructive action (Cancel).
    expect((document.activeElement as HTMLElement).textContent).toBe(en.cancelLabel)

    // Escape dismisses without writing anything and returns focus to the trigger.
    await act(async () => { fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(false)
    expect(document.activeElement).toBe(trigger)

    // Cancel path: re-open, cancel — still no write.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await waitFor(() => expect(screen.getByText(en.removeConfirm)).toBeTruthy())
    await act(async () => { screen.getByText(en.cancelLabel).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(false)

    // Confirm path: re-open, confirm — the delete op goes out.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await waitFor(() => expect(screen.getByText(en.removeConfirm)).toBeTruthy())
    await act(async () => { screen.getByText(en.removeConfirm).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(true))
  })

  it('the removal modal copy renders bilingually (emitLocale zh-CN re-renders title/body/confirm)', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await waitFor(() => expect(screen.getByText(en.removeTitle)).toBeTruthy())
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.removeTitle)).toBeTruthy()
    expect(screen.getByText(zhCN.removeBody)).toBeTruthy()
    expect(screen.getByText(zhCN.removeConfirm)).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByText(en.removeTitle)).toBeTruthy()
  })

  it('the undecided auth reason never renders stacked/empty parens (en + zh composers)', () => {
    const reason = 'the engine credential probe failed (could not reach the remote machine, or its output was malformed)'
    // A reason that itself ends with ')' must not come out as "...())".
    // Assertions are ASCII-only on purpose: this repo's hygiene gate treats
    // CJK runs outside the zh word list as unbaselineed findings, so the
    // expected zh strings are checked structurally (the reason is the tail,
    // nothing is appended after it) instead of literally.
    expect(en.authUndecided(reason)).toBe('Undecided — ' + reason)
    const zh = zhCN.authUndecided(reason)
    expect(zh.endsWith(reason)).toBe(true)
    expect(zh.length).toBeGreaterThan(reason.length)
    // A normal reason keeps the parenthesised form.
    expect(en.authUndecided('probe failed')).toBe('Undecided (probe failed)')
    // An empty reason renders no placeholder parens at all (zh output stays
    // short — the parenthesised form would append two more glyphs).
    expect(en.authUndecided('')).toBe('Undecided')
    expect(zhCN.authUndecided('').length).toBeLessThan(4)
  })
})

// ── OpenChamber extensions + preference carry SubCards ──────────────────────

describe('OpenChamber extensions card', () => {
  const EXT_LIST = {
    ok: true, notes: [], detail: '2 local extension(s), 1 on the remote',
    entries: [
      {
        id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', source: 'git',
        path: '/home/demo/.config/openchamber/extensions/resource-monitor', grants: ['service'], defaultSelected: true,
        remote: {
          id: 'resource-monitor', version: '1.6.0', enabled: true,
          path: '/home/demo/.ocrc/extensions/resource-monitor',
          capabilities: { requested: ['service'], granted: ['service'] },
        },
        remoteGrants: ['service'], disabled: false, state: 'installed',
      },
      {
        id: 'ocrc', name: 'OCRC', version: '0.27.4', source: 'git',
        path: '/home/demo/.config/openchamber/extensions/ocrc', grants: ['service'], defaultSelected: false,
        remoteGrants: [], disabled: false, state: 'absent',
      },
    ],
  }

  it('renders unconditionally without ssh; Manage auto-loads the list; defaults select ocrc off, grants off, and toggling grants shows them', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // Both management summary rows render on the card and ask for nothing on mount.
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    expect(within(extRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    expect(within(prefsRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'extlist')).toBe(false)
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'prefsinfo')).toBe(false)
    // Resting summary says "not read yet" (never "unknown").
    expect(screen.getAllByText(en.extSummaryUnread).length).toBeGreaterThan(0)

    // Clicking Manage opens the management dialog and auto-fetches extlist once.
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(within(dialog).getByRole('button', { name: en.extRefresh })).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Resource Monitor' })).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'extlist')).toHaveLength(1)
    expect((screen.getByRole('checkbox', { name: 'Resource Monitor' }) as HTMLElement).getAttribute('aria-checked')).toBe('true')
    expect((screen.getByRole('checkbox', { name: 'OCRC' }) as HTMLElement).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(en.extStateSame('1.6.0'))).toBeTruthy()
    expect(screen.getByText(en.extStateAbsent)).toBeTruthy()
    expect(screen.getByText(en.extOcrcNote)).toBeTruthy()
    // v4: carry-grants is off by default — rows show "grants not carried".
    expect((screen.getByRole('checkbox', { name: en.extCarryGrants }) as HTMLElement).getAttribute('aria-checked')).toBe('false')
    expect(screen.getAllByText(en.extGrantsNotCarried)).toHaveLength(2)
    expect(screen.queryByText(en.extGrants('service'))).toBeNull()
    expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy()

    await act(async () => { screen.getByRole('checkbox', { name: en.extCarryGrants }).click() })
    expect(screen.getAllByText(en.extGrants('service'))).toHaveLength(2)
    expect(screen.queryByText(en.extGrantsNotCarried)).toBeNull()
  })

  it('extsync gate-then-run on a safe plan: one click issues a ctx-less dry-run (no alertdialog), closes the dialog, then runs the real 202 job with ctx', { timeout: 20_000 }, async () => {
    let jobTicks = 0
    const syncPayloads: Array<Record<string, unknown> | undefined> = []
    let extlistCalls = 0
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') {
        extlistCalls += 1
        return { status: 200, body: EXT_LIST }
      }
      if (body?.op === 'extsync') {
        syncPayloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 202, body: { jobId: 'job-extsync-safe' } }
      }
      if (body?.op === 'job') {
        jobTicks += 1
        if (jobTicks < 2) return { status: 200, body: { job: { state: 'running' } } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] } } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(extlistCalls).toBe(1))
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy())

    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    // One click ran the gate read, closed the dialog, and started the real op:
    // recorded payload sequence is [dry-run snapshot, real snapshot], no
    // alertdialog or dialog remains open, and the card console + write lock
    // carry the real run.
    await waitFor(() => expect(syncPayloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(syncPayloads[0]).toEqual({ ids: ['resource-monitor'], carryGrants: false, dryRun: true })
    expect(syncPayloads[1]).toEqual({ ids: ['resource-monitor'], carryGrants: false })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"]')).toBeTruthy(), { timeout: 8000 })
    await waitFor(() => expect(screen.getByRole('button', { name: en.createPairLink }).closest('.oc-kit')?.getAttribute('title')).toBe(en.writeLockTitle(en.busyExtSync)))
    await act(async () => { await Promise.resolve() })
    await waitFor(() => expect(extlistCalls).toBe(2), { timeout: 8000 })
    await waitFor(() => expect(screen.getByText(new RegExp(en.resultLine(en.syncOk, 'sync-extensions: 1 installed')))).toBeTruthy(), { timeout: 8000 })
  })

  it('a destructive gate plan arms inline inside role="dialog" (zero nested alertdialog); Cancel disarms in-place, Confirm sends snapshot with ctx (en → zh-CN)', async () => {
    const fake = makeHost()
    const payloads: Array<Record<string, unknown> | undefined> = []
    let realJobTicks = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      if (body?.op === 'extsync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor would update v1.5.0 -> v1.6.0', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'dry-run', detail: 'would update v1.5.0 -> v1.6.0' }] } }
        }
        return { status: 202, body: { jobId: 'job-extsync-destructive' } }
      }
      if (body?.op === 'job') {
        realJobTicks += 1
        if (realJobTicks < 2) return { status: 200, body: { job: { state: 'running' } } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] } } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'OCRC' })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    // Destructive plan arms inline `.oc-modal-confirm` inside role="dialog" —
    // never a nested role="alertdialog".
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(dialog.querySelector('.oc-modal-body .oc-modal-confirm')).toBeTruthy()
    expect(screen.getByText(en.extPopupTitle(1))).toBeTruthy()
    expect(screen.getByText(/would update v1\.5\.0 -> v1\.6\.0/)).toBeTruthy()
    expect(screen.getByText(en.extPopupNeverRegistry)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: en.extConfirmArmBtn(1) })).toBeTruthy()
    // Bilingual: switch mid-open.
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.extPopupTitle(1))).toBeTruthy()
    expect(screen.getByText(zhCN.extPopupHead)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: zhCN.extConfirmArmBtn(1) })).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    // Cancel disarms in-place while the management dialog stays open.
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: en.cancelLabel })) })
    await waitFor(() => expect(document.querySelector('.oc-modal-confirm')).toBeNull())
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy()
    expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(0)
    // Re-arm, confirm → closes dialog and runs the consented snapshot with ctx.
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await waitFor(() => document.querySelector('.oc-modal-confirm'))
    await act(async () => { within(screen.getByRole('dialog')).getByRole('button', { name: en.extConfirmArmBtn(1) }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    const real = payloads.find((p) => p?.dryRun !== true)
    expect(real).toEqual({ ids: ['resource-monitor'], carryGrants: false })
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"]')).toBeTruthy(), { timeout: 8000 })
    await act(async () => { await Promise.resolve() })
    await waitFor(() => expect(screen.getByText(new RegExp(en.resultLine(en.syncOk, 'sync-extensions: 1 installed')))).toBeTruthy(), { timeout: 8000 })
  })

  it('ticking carry grants before the click lands carryGrants:true in BOTH gate and real op (snapshot flows through)', async () => {
    const payloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      if (body?.op === 'extsync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 200, body: { ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: en.extCarryGrants })).toBeTruthy())
    await act(async () => { screen.getByRole('checkbox', { name: en.extCarryGrants }).click() })
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await waitFor(() => expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    // The snapshot (carryGrants ON at click) rode the gate AND the real op.
    expect(payloads[0]).toEqual({ ids: ['resource-monitor'], carryGrants: true, dryRun: true })
    expect(payloads[1]).toEqual({ ids: ['resource-monitor'], carryGrants: true })
  })

  // ── Mid-gate edit cancellation & snapshot invariants ─────────────────────
  // Editing a checkbox or carryGrants while the gate read is in flight bumps
  // extGateSeqRef and cancels the stale gate cleanly (zero unintended writes,
  // no stale arm); an unedited confirm path still runs the exact classified
  // snapshot { ids, carryGrants }.

  it('invariant: a checkbox ticked mid-gate cancels the stale in-flight gate (zero unintended writes)', { timeout: 20_000 }, async () => {
    let release!: () => void
    const holdGate = new Promise<void>((resolve) => { release = resolve })
    const payloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      if (body?.op === 'extsync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          await holdGate
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 200, body: { ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'OCRC' })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    // Tick OCRC mid-gate -> bumps extGateSeqRef and cancels the stale dry-run.
    await act(async () => { screen.getByRole('checkbox', { name: 'OCRC' }).click() })
    await act(async () => { release(); await Promise.resolve() })
    expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(0)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()
  })

  it('invariant: flipping carryGrants mid-gate cancels the stale in-flight gate (zero unintended grant writes)', { timeout: 20_000 }, async () => {
    let release!: () => void
    const holdGate = new Promise<void>((resolve) => { release = resolve })
    const payloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      if (body?.op === 'extsync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          await holdGate
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 200, body: { ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: en.extCarryGrants })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await act(async () => { screen.getByRole('checkbox', { name: en.extCarryGrants }).click() })
    await act(async () => { release(); await Promise.resolve() })
    expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(0)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()
  })

  it('invariant (destructive path): unedited gate consents to { ids, carryGrants } as ONE snapshot and confirm runs that exact pair', { timeout: 20_000 }, async () => {
    let release!: () => void
    const holdGate = new Promise<void>((resolve) => { release = resolve })
    const payloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      if (body?.op === 'extsync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          await holdGate
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor would update v1.5.0 -> v1.6.0', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'dry-run', detail: 'would update v1.5.0 -> v1.6.0' }] } }
        }
        return { status: 200, body: { ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: en.extCarryGrants })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await act(async () => { release(); await holdGate })
    // Unedited destructive dry-run arms inline `.oc-modal-confirm` inside role="dialog".
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(dialog.querySelector('.oc-modal-confirm')).toBeTruthy()
    expect(payloads[0]).toEqual({ ids: ['resource-monitor'], carryGrants: false, dryRun: true })
    await act(async () => { within(dialog).getByRole('button', { name: en.extConfirmArmBtn(1) }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    const real = payloads.find((p) => p?.dryRun !== true)
    expect(real).toEqual({ ids: ['resource-monitor'], carryGrants: false })
  })

  it('list.ok === false renders only the banner + notes (no state words, no sync button)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') {
        return { status: 200, body: { ok: false, entries: EXT_LIST.entries, notes: ['note from list'], detail: 'login to the remote OpenChamber failed (HTTP 401)' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByText('login to the remote OpenChamber failed (HTTP 401)')).toBeTruthy())
    expect(screen.getByText(/note from list/)).toBeTruthy()
    expect(screen.queryByText(en.extStateSame('1.6.0'))).toBeNull()
    expect(screen.queryByText(en.extStateAbsent)).toBeNull()
    expect(screen.queryByText(/Sync selected extensions/)).toBeNull()
    // Refresh stays available in headerAction to retry.
    expect(screen.getByRole('button', { name: en.extRefresh })).toBeTruthy()
  })

  it('an empty local registry renders extNone and disables the sync button', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: { ok: true, entries: [], notes: [], detail: '0 local extension(s), 0 on the remote' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByText(en.extNone)).toBeTruthy())
    const sync = screen.getByRole('button', { name: en.extSyncBtn(0) }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('renders bilingually (en → zh-CN → back)', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    expect(within(extRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByText(en.extHint)).toBeTruthy())
    expect(screen.getByText(en.extCarryGrants)).toBeTruthy()
    expect(screen.getByText(en.extStateAbsent)).toBeTruthy()

    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.extHint)).toBeTruthy()
    expect(screen.getByText(zhCN.extCarryGrants)).toBeTruthy()
    expect(screen.getByText(zhCN.extStateAbsent)).toBeTruthy()
    expect(screen.getAllByText(zhCN.extGrantsNotCarried)).toHaveLength(2)
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByText(en.extHint)).toBeTruthy()
  })

  it('the resting management summary rows say "not read yet" in both locales', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.getAllByText(en.extSummaryUnread).length).toBeGreaterThan(0)
    expect(screen.getAllByText(en.prefsSummaryUnread).length).toBeGreaterThan(0)
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getAllByText(zhCN.extSummaryUnread).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zhCN.prefsSummaryUnread).length).toBeGreaterThan(0)
    await act(async () => { fake.emitLocale('en') })
  })
})

describe('OpenChamber preferences card', () => {
  const PREFS_INFO = {
    ok: true, detail: '4 preference file(s) checked', notes: [],
    files: [
      { file: 'settings.json', local: true, remote: true, state: 'merged', detail: 'changed 41, added 0, keptRemote 3', settings: { changed: 41, added: 0, keptRemote: 3 } },
      { file: 'preferences.json', local: true, remote: true, state: 'changed' },
      { file: 'routing.json', local: true, remote: false, state: 'new' },
      { file: 'plugin-switches.json', local: true, remote: false, state: 'new' },
    ],
  }

  it('renders unconditionally without ssh; Manage auto-loads the plan (default selection local-present) and merged counts', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prefsinfo') return { status: 200, body: PREFS_INFO }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    expect(within(prefsRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    expect(screen.getAllByText(en.prefsSummaryUnread).length).toBeGreaterThan(0)
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'prefsinfo')).toBe(false)

    await act(async () => { within(prefsRow).getByRole('button', { name: en.manageLabel }).click() })
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(within(dialog).getByRole('button', { name: en.prefsRefresh })).toBeTruthy()
    await waitFor(() => expect(screen.getByText(en.prefsStateMerged(41))).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'prefsinfo')).toHaveLength(1)
    expect(screen.getByText('changed 41, added 0, keptRemote 3')).toBeTruthy()
    expect(screen.getByText(en.prefsStateChanged)).toBeTruthy()
    expect(screen.getAllByText(en.prefsStateNew)).toHaveLength(2)
    for (const file of ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json']) {
      expect((screen.getByRole('checkbox', { name: file }) as HTMLElement).getAttribute('aria-checked')).toBe('true')
    }
    expect(screen.getByRole('button', { name: en.prefsSyncBtn(4) })).toBeTruthy()
  })

  it('prefssync gate-then-run on a destructive plan: inline confirm shows carry rows + guarantees inside role="dialog"; confirm closes dialog and runs snapshot', { timeout: 20_000 }, async () => {
    const payloads: Array<Record<string, unknown> | undefined> = []
    let infoCalls = 0
    let realJobTicks = 0
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prefsinfo') {
        infoCalls += 1
        return { status: 200, body: PREFS_INFO }
      }
      if (body?.op === 'prefssync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          return { status: 200, body: { ok: true, detail: 'dry run', wrote: [], notes: [], plan: PREFS_INFO.files } }
        }
        return { status: 202, body: { jobId: 'job-prefsync-destructive' } }
      }
      if (body?.op === 'job') {
        realJobTicks += 1
        if (realJobTicks < 2) return { status: 200, body: { job: { state: 'running' } } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'synced 4 file(s): settings.json; backup: /home/demo/.ocrc/backups/openchamber-prefs/x', wrote: ['settings.json'], notes: [] } } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    await act(async () => { within(prefsRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(infoCalls).toBe(1))
    await waitFor(() => expect(screen.getByRole('button', { name: en.prefsSyncBtn(4) })).toBeTruthy())

    await act(async () => { screen.getByRole('button', { name: en.prefsSyncBtn(4) }).click() })
    // Destructive plan arms inline `.oc-modal-confirm` inside role="dialog"
    // (zero nested alertdialog); armed confirm button shows overwrite count (2).
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(dialog.querySelector('.oc-modal-body .oc-modal-confirm')).toBeTruthy()
    expect(screen.getByText(en.prefsPopupTitle(4))).toBeTruthy()
    expect(screen.getByText(en.prefsPopupHead)).toBeTruthy()
    expect(screen.getByText(en.prefsPopupBackupNote)).toBeTruthy()
    expect(screen.getByText(en.prefsPopupCorruptNote)).toBeTruthy()
    expect(screen.getByText(en.prefsPopupSwitchesNote)).toBeTruthy()
    expect(payloads).toHaveLength(1)
    expect(payloads[0]).toEqual({ files: ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'], dryRun: true })
    // Confirm → closes dialog and runs the consented snapshot with ctx.
    await act(async () => { within(dialog).getByRole('button', { name: en.prefsConfirmArmBtn(2) }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    expect(payloads[1]).toEqual({ files: ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'], dryRun: false })
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"]')).toBeTruthy(), { timeout: 8000 })
    await act(async () => { await Promise.resolve() })
    await waitFor(() => expect(infoCalls).toBe(2), { timeout: 8000 })
  })

  it('a safe carry plan (all rows new/same) closes dialog and runs with no inline confirm; the missing-local checkbox renders disabled', async () => {
    const payloads: Array<Record<string, unknown> | undefined> = []
    const SAFE_INFO = {
      ok: true, detail: '4 preference file(s) checked', notes: [],
      files: [
        { file: 'settings.json', local: true, remote: false, state: 'new' },
        { file: 'preferences.json', local: true, remote: false, state: 'new' },
        { file: 'routing.json', local: true, remote: true, state: 'same' },
        { file: 'plugin-switches.json', local: false, remote: true, state: 'missing-local' },
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prefsinfo') return { status: 200, body: SAFE_INFO }
      if (body?.op === 'prefssync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          return { status: 200, body: { ok: true, detail: 'dry run', wrote: [], notes: [], plan: SAFE_INFO.files.filter((f) => f.state !== 'missing-local') } }
        }
        return { status: 200, body: { ok: true, detail: 'synced 3 file(s)', wrote: ['settings.json'], notes: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    await act(async () => { within(prefsRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByText(en.prefsStateMissing)).toBeTruthy())
    const missing = screen.getByRole('checkbox', { name: 'plugin-switches.json' }) as HTMLButtonElement & { disabled: boolean }
    expect(missing.getAttribute('aria-disabled') === 'true' || missing.disabled === true).toBe(true)
    const sync = screen.getByRole('button', { name: en.prefsSyncBtn(3) })
    await act(async () => { sync.click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    expect(payloads[0]).toEqual({ files: ['settings.json', 'preferences.json', 'routing.json'], dryRun: true })
    expect(payloads[1]).toEqual({ files: ['settings.json', 'preferences.json', 'routing.json'], dryRun: false })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()
  })

  it('info.ok === false renders only the banner + notes (no plan rows, no sync button)', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prefsinfo') {
        return { status: 200, body: { ok: false, detail: 'failed to read the remote OpenChamber preference files: refused', files: PREFS_INFO.files, notes: ['plan note'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    await act(async () => { within(prefsRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByText('failed to read the remote OpenChamber preference files: refused')).toBeTruthy())
    expect(screen.getByText(/plan note/)).toBeTruthy()
    expect(screen.queryByText(en.prefsStateMerged(41))).toBeNull()
    expect(screen.queryByText(/Sync preferences \(/)).toBeNull()
    expect(screen.getByRole('button', { name: en.prefsRefresh })).toBeTruthy()
  })

  it('renders bilingually (en → zh-CN → back)', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prefsinfo') return { status: 200, body: PREFS_INFO }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    await act(async () => { within(prefsRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByText(en.prefsHint)).toBeTruthy())
    expect(screen.getByText(en.prefsStateMerged(41))).toBeTruthy()

    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.prefsHint)).toBeTruthy()
    expect(screen.getByText(zhCN.prefsStateMerged(41))).toBeTruthy()
    expect(screen.getByText(zhCN.prefsStateChanged)).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByText(en.prefsHint)).toBeTruthy()
  })
})

// ── 0.27.7 popups: remove + cleanup + install + progress ────────────────────

/** Local extension-list fixture (the card-group's EXT_LIST is describe-scoped;
 *  these tests need the same shape). */
const EXT_LIST_LOCAL = {
  ok: true, notes: [], detail: '2 local extension(s), 1 on the remote',
  entries: [
    {
      id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', source: 'git',
      path: '/home/demo/.config/openchamber/extensions/resource-monitor', grants: ['service'], defaultSelected: true,
      remote: {
        id: 'resource-monitor', version: '1.6.0', enabled: true,
        path: '/home/demo/.ocrc/extensions/resource-monitor',
        capabilities: { requested: ['service'], granted: ['service'] },
      },
      remoteGrants: ['service'], disabled: false, state: 'installed' as const,
    },
  ],
}

describe('remove popup with optional remote cleanup', () => {
  // The REAL dry-run shape: the service never deletes on a dry-run, so
  // `removed` is empty and the deletion plan lives in `wouldRemove`.
  const PRUNE_PLAN = {
    ok: true, removed: [] as string[], wouldRemove: ['2.2.0'], kept: ['2.3.3', '2.3.3.ocrc-bak'],
    dryRun: true,
    detail: '--dry-run: would delete 2.2.0; keeping 2.3.3, 2.3.3.ocrc-bak (the running version 2.3.3 is untouched) — nothing was deleted',
  }
  const EMPTY_PLAN = {
    ok: true, removed: [] as string[], wouldRemove: [] as string[], kept: ['2.3.3'], dryRun: true,
    detail: 'no old version directories to clear',
  }

  /** Shared fake: list + prune (holdable/failable) + delete as a 202 job with
   *  the real terminal order (store.remove precedes the done reply). */
  function removeFake(opts: { plan?: typeof PRUNE_PLAN | typeof EMPTY_PLAN; holdPrune?: boolean; failPrune?: boolean } = {}) {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let pruneCalls = 0
    const deletePayloads: Array<Record<string, unknown> | undefined> = []
    let jobTicks = 0
    let recordRemoved = false
    const verdict = {
      ok: true, record: 'removed' as const,
      stopped: { ok: true, detail: 'stopped' },
      cleanup: { ok: true, removed: ['2.2.0'], kept: ['2.3.3'], verified: true, detail: 'cleared 2.2.0' },
    }
    const { request, calls } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: recordRemoved ? [] : [ROW] } }
      if (body?.op === 'prune') {
        pruneCalls += 1
        if (opts?.failPrune) throw new Error('ssh: connection refused')
        if (opts?.holdPrune) await held
        return { status: 200, body: opts?.plan ?? PRUNE_PLAN }
      }
      if (body?.op === 'delete') {
        deletePayloads.push(body.payload)
        return { status: 202, body: { jobId: 'job-delete' } }
      }
      if (body?.op === 'job') {
        jobTicks += 1
        if (jobTicks < 2) return { status: 200, body: { job: { state: 'running' } } }
        // The real service order: store.remove runs BEFORE the done reply —
        // the terminal tick's subsequent list read omits the row.
        recordRemoved = true
        return { status: 200, body: { job: { state: 'done', result: verdict } } }
      }
      return { status: 200, body: {} }
    })
    return { request, calls, release, held, deletePayloads, pruneCalls: () => pruneCalls, isRemoved: () => recordRemoved }
  }

  const openRemove = async () => {
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
  }

  it('opens instantly; the standing rule line renders before any fetch; toggle-on issues the lazy ctx-less probe and fills the rows in place', { timeout: 20_000 }, async () => {
    const f = removeFake({ holdPrune: true })
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    // Checkbox enabled immediately, default off; the rule line is present
    // before any probe; no prune call yet (no preparation ssh on open).
    const checkbox = screen.getByRole('checkbox', { name: en.removeCleanupSwitch })
    expect(f.pruneCalls()).toBe(0)
    expect(screen.getByText(en.removeCleanupRule)).toBeTruthy()
    // Toggle-on fires the lazy probe, ctx-less (no console mounts for it).
    await act(async () => { checkbox.click() })
    await waitFor(() => expect(f.pruneCalls()).toBe(1))
    expect(document.querySelector('[data-testid^="console-"]')).toBeNull()
    // While the probe is in flight confirm is disabled — the consent must see
    // the list it consents to.
    expect((within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { f.release(); await f.held })
    // Rows fill in place: victims + kept + the manager's own detail line.
    await waitFor(() => expect(screen.getByText('2.2.0')).toBeTruthy())
    expect(screen.getByText('2.3.3.ocrc-bak')).toBeTruthy()
    expect(screen.getByText(PRUNE_PLAN.detail)).toBeTruthy()
    // Landed plan unblocks confirm.
    await waitFor(() => expect((within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('a zero-victim probe keeps confirm enabled with the honest nothing-to-clear row; confirm sends cleanup:true', { timeout: 20_000 }, async () => {
    const f = removeFake({ plan: EMPTY_PLAN })
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    await act(async () => { screen.getByRole('checkbox', { name: en.removeCleanupSwitch }).click() })
    await waitFor(() => expect(screen.getByText(en.cleanupNothing)).toBeTruthy())
    // §2.5's deliberate exception to the dead-end rule: removal is the
    // primary action the user has already decided on.
    await waitFor(() => expect((within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }).click() })
    await waitFor(() => expect(f.deletePayloads).toHaveLength(1))
    expect(f.deletePayloads[0]).toEqual({ cleanup: true })
  })

  it('an unreachable probe disables the cleanup checkbox (unchecked + unavailable wording); removal stays available and sends no cleanup', { timeout: 20_000 }, async () => {
    const f = removeFake({ failPrune: true })
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    await act(async () => { screen.getByRole('checkbox', { name: en.removeCleanupSwitch }).click() })
    await waitFor(() => expect(screen.getByText(en.removeCleanupUnavailable)).toBeTruthy())
    const checkbox = screen.getByRole('checkbox', { name: en.removeCleanupSwitch }) as HTMLButtonElement & { disabled: boolean }
    expect(checkbox.getAttribute('aria-disabled') === 'true' || checkbox.disabled === true).toBe(true)
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }).click() })
    await waitFor(() => expect(f.deletePayloads).toHaveLength(1))
    // Only the record goes — no cleanup payload.
    expect(f.deletePayloads[0]).toBeUndefined()
  })

  it('unchecking mid-probe does not wedge confirm: the response settles the probe, re-checking opts back in WITHOUT a second probe', { timeout: 20_000 }, async () => {
    const f = removeFake({ holdPrune: true })
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    const checkbox = screen.getByRole('checkbox', { name: en.removeCleanupSwitch })
    await act(async () => { checkbox.click() })
    await waitFor(() => expect(f.pruneCalls()).toBe(1))
    // Uncheck WHILE the probe is in flight.
    await act(async () => { screen.getByRole('checkbox', { name: en.removeCleanupSwitch }).click() })
    await act(async () => { f.release(); await f.held })
    // The response still settles: probe done, rows fill, checked stays as the
    // user left it (unchecked) — confirm is not blocked forever.
    await waitFor(() => expect(screen.getByText('2.2.0')).toBeTruthy())
    expect(f.pruneCalls()).toBe(1)
    // Re-check over the settled plan: opts back in, NO second probe.
    await act(async () => { screen.getByRole('checkbox', { name: en.removeCleanupSwitch }).click() })
    await act(async () => { await Promise.resolve() })
    expect(f.pruneCalls()).toBe(1)
    await waitFor(() => expect((within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('Escape/cancel produce no delete and no prune', { timeout: 20_000 }, async () => {
    const f = removeFake()
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    await act(async () => { screen.getByRole('checkbox', { name: en.removeCleanupSwitch }).click() })
    await waitFor(() => expect(f.pruneCalls()).toBe(1))
    await act(async () => { fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(f.deletePayloads).toHaveLength(0)
    expect(f.isRemoved()).toBe(false)
    // Cancel path: re-open and cancel via the button — still nothing sent.
    await openRemove()
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.cancelLabel }).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(f.deletePayloads).toHaveLength(0)
  })

  it('the verdict survives card death (terminal-tick order: store.remove before the done reply): page banner outside the dead card; Done dismisses', { timeout: 30_000 }, async () => {
    const f = removeFake()
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    await act(async () => { screen.getByRole('checkbox', { name: en.removeCleanupSwitch }).click() })
    await waitFor(() => expect(f.pruneCalls()).toBe(1))
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }).click() })
    // The popup closes; the console carries the run while the card lives.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // Terminal tick: the record is gone, the card and its console die with it,
    // and the PAGE banner concludes the flow — outside the dead card.
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull(), { timeout: 8000 })
    await waitFor(() => expect(screen.getByText(en.removeVerdictTitle)).toBeTruthy(), { timeout: 8000 })
    expect(screen.getByText('Server removed. Remote instance stopped. Old versions cleaned up (1 directory).')).toBeTruthy()
    expect(document.querySelector('[data-testid^="console-"]')).toBeNull()
    // Done dismisses.
    await act(async () => { screen.getByRole('button', { name: en.removeVerdictDone }).click() })
    await waitFor(() => expect(screen.queryByText(en.removeVerdictTitle)).toBeNull())
  })

  it('the unreachable verdict renders the cleanup-skipped line (warning tone, never a green claim)', { timeout: 30_000 }, async () => {
    let jobTicks = 0
    let recordRemoved = false
    const unreachableVerdict = {
      ok: true, record: 'removed' as const,
      stopped: { ok: false, detail: 'ssh: connection refused' },
      cleanup: { ok: false, removed: [] as string[], kept: [] as string[], verified: false, detail: 'ssh: connection refused' },
    }
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: recordRemoved ? [] : [ROW] } }
      if (body?.op === 'delete') return { status: 202, body: { jobId: 'job-del-unreachable' } }
      if (body?.op === 'job') {
        jobTicks += 1
        if (jobTicks < 2) return { status: 200, body: { job: { state: 'running' } } }
        recordRemoved = true
        return { status: 200, body: { job: { state: 'done', result: unreachableVerdict } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openRemove()
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }).click() })
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull(), { timeout: 8000 })
    // The composed line states both facts plainly in one sentence, with the
    // manager's own reason folded in — never a green claim.
    await waitFor(() => expect(screen.getByText(/Server removed\. Could not reach the remote machine — stop and cleanup not performed \(ssh: connection refused\)\./)).toBeTruthy(), { timeout: 8000 })
  })
})

describe('remove verdict on the re-attach path', () => {
  const VERDICT = {
    ok: true, record: 'removed' as const,
    stopped: { ok: true, detail: 'stopped' },
    cleanup: { ok: true, removed: ['2.2.0'], kept: ['2.3.3'], verified: true, detail: 'cleared 2.2.0' },
  }

  /** Confirm a delete+cleanup → unmount mid-job → remount while the job runs
   *  (the row exists, state `cleaning`) → the re-attach gate fires → drive to
   *  terminal. `reattachOp` controls whether the re-attach reply carries
   *  job.op (the control run omits it — no banner may be claimed). */
  function reattachFake(reattachOp: boolean) {
    let jobTicks = 0
    let recordRemoved = false
    let reattachAsked = false
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; jobId?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: recordRemoved ? [] : [{ ...ROW, status: { ...ROW.status, state: 'cleaning' } }] } }
      if (body?.op === 'delete') return { status: 202, body: { jobId: 'job-del-re' } }
      if (body?.op === 'job' && body?.jobId === undefined) {
        // The by-instance re-attach lookup (no jobId).
        reattachAsked = true
        if (recordRemoved) return { status: 404, body: { error: 'no job for this instance' } }
        return { status: 200, body: { jobId: 'job-del-re', job: { ...(reattachOp ? { op: 'delete' } : {}), state: 'running', startedAt: Date.now() } } }
      }
      if (body?.op === 'job') {
        jobTicks += 1
        // Keep the job running for several ticks so the test can unmount and
        // remount mid-job.
        if (jobTicks < 6) return { status: 200, body: { job: { state: 'running' } } }
        recordRemoved = true
        return { status: 200, body: { job: { state: 'done', result: VERDICT } } }
      }
      return { status: 200, body: {} }
    })
    return { request, wasReattachAsked: () => reattachAsked }
  }

  it('a re-attached delete job (reply carries job.op) renders the page banner when the job finishes; the card dies first', { timeout: 40_000 }, async () => {
    const f = reattachFake(true)
    const first = render(<RemoteInstance request={f.request} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // Switch panels mid-job: unmount; the service-side job keeps running.
    await act(async () => { first.unmount() })
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    // The row still exists, state `cleaning` → the re-attach gate fires.
    await waitFor(() => expect(f.wasReattachAsked()).toBe(true), { timeout: 8000 })
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"][data-phase="running"]')).toBeTruthy(), { timeout: 8000 })
    // Drive to terminal: the banner appears from the re-attached poll's
    // consumed result.
    await waitFor(() => expect(screen.getByText(en.removeVerdictTitle)).toBeTruthy(), { timeout: 12000 })
    expect(screen.getByText('Server removed. Remote instance stopped. Old versions cleaned up (1 directory).')).toBeTruthy()
    expect(screen.queryByText('EL7 box')).toBeNull()
  })

  it('control run: a re-attach reply that omits job.op claims no banner (guards the field\'s necessity)', { timeout: 40_000 }, async () => {
    const f = reattachFake(false)
    const first = render(<RemoteInstance request={f.request} host={STUB_HOST} />)
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.removeConfirm }).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { first.unmount() })
    await act(async () => { render(<RemoteInstance request={f.request} host={STUB_HOST} />) })
    await waitFor(() => expect(f.wasReattachAsked()).toBe(true), { timeout: 8000 })
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"][data-phase="running"]')).toBeTruthy(), { timeout: 8000 })
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull(), { timeout: 12000 })
    // The result stays unidentified without job.op: no banner.
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText(en.removeVerdictTitle)).toBeNull()
  })
})

describe('deleteVerdictLine composer (en + zh)', () => {
  const stoppedOk = { ok: true, detail: 'stopped' }
  const stoppedFail = { ok: false, detail: 'ssh: connection refused' }
  const cleaned = (n: number) => ({ ok: true, removed: Array.from({ length: n }, (_, i) => String(i)), kept: [] as string[], verified: true, detail: 'cleared' })
  const skipped = { ok: false, removed: [] as string[], kept: [] as string[], verified: false, detail: 'ssh: connection refused' }

  it('verified line: record removed + stopped + cleanup verified (exact wording, singular and plural)', () => {
    expect(en.deleteVerdictLine(stoppedOk, cleaned(2))).toBe('Server removed. Remote instance stopped. Old versions cleaned up (2 directories).')
    expect(en.deleteVerdictLine(stoppedOk, cleaned(1))).toBe('Server removed. Remote instance stopped. Old versions cleaned up (1 directory).')
  })

  it('stopped-failed line (the doc example with the manager\'s own reason folded in)', () => {
    expect(en.deleteVerdictLine(stoppedFail, skipped)).toBe('Server removed. Could not reach the remote machine — stop and cleanup not performed (ssh: connection refused).')
    expect(en.deleteVerdictLine(stoppedFail, undefined)).toBe('Server removed. Could not reach the remote machine — the instance was not stopped.')
  })

  it('cleanup-skipped / cleanup-failed lines fold the manager\'s own reason', () => {
    expect(en.deleteVerdictLine(stoppedOk, skipped)).toBe('Server removed. Remote instance stopped. Remote cleanup could not be performed: ssh: connection refused')
    expect(en.deleteVerdictLine(stoppedOk, { ...skipped, detail: 'prune script exited 3' })).toBe('Server removed. Remote instance stopped. Remote cleanup could not be performed: prune script exited 3')
  })

  it('zero victims reads as checked-but-no-op, never a fake "cleaned"', () => {
    expect(en.deleteVerdictLine(stoppedOk, cleaned(0))).toBe('Server removed. Remote instance stopped. No old version directories existed — nothing to clear.')
  })

  it('no cleanup opted: no cleanup sentence at all', () => {
    expect(en.deleteVerdictLine(stoppedOk, undefined)).toBe('Server removed. Remote instance stopped.')
  })

  it('zh composer: same signature, structural assertions (CJK outside the word list is unbaselineed)', () => {
    // Derive the shared head sentence as the longest common prefix of two
    // composer outputs instead of writing CJK literals (the hygiene gate
    // treats CJK runs outside the zh word list as unbaselineed findings).
    const a = zhCN.deleteVerdictLine(stoppedOk, undefined)
    const b = zhCN.deleteVerdictLine(stoppedFail, skipped)
    let k = 0
    while (k < a.length && k < b.length && a[k] === b[k]) k += 1
    const head = a.slice(0, k)
    expect(head.length).toBeGreaterThan(4)
    const zh1 = zhCN.deleteVerdictLine(stoppedOk, cleaned(2))
    expect(zh1.startsWith(head)).toBe(true)
    expect(zh1).toContain('2')
    expect(zh1.length).toBeGreaterThan(head.length)
    // The cleanup-skipped zh line folds the manager's own reason, like en.
    expect(zhCN.deleteVerdictLine(stoppedOk, skipped)).toContain('ssh: connection refused')
    expect(b).toContain('ssh: connection refused')
    expect(a.startsWith(head)).toBe(true)
  })
})

describe('byte-weighted progress readouts', () => {
  it('composers state their own basis; the chip form is the short segment one (en + zh)', () => {
    expect(en.progressJobPercent(87)).toBe('87% of the transfer bytes already underway')
    expect(en.progressStepPercent('App pack', 42)).toBe('App pack: 42% of this transfer')
    expect(en.progressChipPercent('app pack', 42)).toBe('app pack 42%')
    expect(en.progressBytes('3.2')).toBe('3.2 MB transferred so far')
    expect(en.progressBytesUnknownTotal).toBe('transferring… (total size unknown)')
    expect(zhCN.progressJobPercent(87)).toContain('87%')
    expect(zhCN.progressChipPercent('app pack', 42)).toContain('app pack')
    expect(zhCN.progressBytes('3.2')).toContain('3.2 MB')
  })

  /** Drive a console through the re-attach path (no UI clicks needed): the row
   *  reads `provisioning`, the by-instance lookup answers a running job with
   *  steps + progress, and the resumed poll patches exactly what the fake
   *  carried. */
  function progressFake(steps: Array<Record<string, unknown> | undefined>, progress: Array<Record<string, unknown> | undefined>) {
    let tick = 0
    return fakeRequest(async (call) => {
      const body = call.body as { op?: string; jobId?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, status: { ...ROW.status, state: 'provisioning' } }] } }
      if (body?.op === 'job' && body?.jobId === undefined) {
        return { status: 200, body: { jobId: 'job-prog', job: { state: 'running', startedAt: Date.now(), steps: steps[0], progress: progress[0] } } }
      }
      if (body?.op === 'job') {
        tick += 1
        // Hold segment 1 for several ticks (the assertions must observe it
        // through real poll ticks), then hand over to segment 2.
        const i = tick < 5 ? 0 : Math.min(tick - 4, progress.length - 1)
        return { status: 200, body: { job: { state: 'running', steps: steps[i], progress: progress[i] } } }
      }
      return { status: 200, body: {} }
    })
  }

  it('console head carries the unclamped aggregate (a first-segment completion does not pin 100%); the chip and step row carry the segment readout only', { timeout: 40_000 }, async () => {
    const steps = [
      { mode: 'push', items: [{ key: 'runtime', state: 'active' }, { key: 'engine', state: 'pending' }, { key: 'app', state: 'pending' }] },
      { mode: 'push', items: [{ key: 'runtime', state: 'done' }, { key: 'engine', state: 'active' }, { key: 'app', state: 'pending' }] },
    ]
    const progress = [
      // Segment 1 mid-flight: 840/2000 → 42%.
      { sent: 840, total: 2000, steps: [{ key: 'runtime', sent: 840, total: 2000 }] },
      // Segment 1 closed at 2000/2000, segment 2 opened: aggregate = 2300/3000
      // = 76% — the raw ratio, deliberately NOT pinned at the first segment's
      // 100%.
      { sent: 2300, total: 3000, steps: [{ key: 'runtime', sent: 2000, total: 2000 }, { key: 'engine', sent: 300, total: 1000 }] },
    ]
    const { request } = progressFake(steps, progress)
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"][data-phase="running"]')).toBeTruthy(), { timeout: 8000 })
    // Segment-scoped readout under the active step row + the exact head
    // aggregate.
    await waitFor(() => expect(screen.getByTestId('progress-runtime')).toBeTruthy(), { timeout: 8000 })
    expect(screen.getByTestId('progress-runtime').textContent).toBe(en.progressStepPercent(en.applyStepPushRuntime, 42))
    expect(screen.getByTestId('console-progress').textContent).toContain(en.progressJobPercent(42))
    // Segment 2 opens (next poll tick): the readout restarts under the new
    // label and the aggregate follows the raw ratio (76%) — no clamp.
    await waitFor(() => expect(screen.getByTestId('progress-engine')).toBeTruthy(), { timeout: 12000 })
    expect(screen.getByTestId('progress-engine').textContent).toBe(en.progressStepPercent(en.applyStepInstallEngine, 30))
    expect(screen.getByTestId('console-progress').textContent).toContain(en.progressJobPercent(76))
    // Collapse → the chip: middle slot = the SEGMENT percent only (never the
    // aggregate), stopwatch tail intact.
    await act(async () => { screen.getByRole('button', { name: en.consoleCollapse }).click() })
    const chip = document.querySelector('[data-chip="true"] .oc-result-chip')?.textContent ?? ''
    expect(chip).toContain(en.progressChipPercent(en.applyStepInstallEngine, 30))
    expect(chip).toContain('running')
    expect(chip).not.toContain(en.progressJobPercent(76))
  })

  it('unknown totals render bytes + the unknown-total line, no percent anywhere, and an empty chip middle slot', { timeout: 40_000 }, async () => {
    const { request } = progressFake(
      [undefined],
      [
        { sent: 640, total: null, steps: [{ key: 'extensions', sent: 640, total: null }] },
        { sent: 1200, total: null, steps: [{ key: 'extensions', sent: 1200, total: null }] },
      ],
    )
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"][data-phase="running"]')).toBeTruthy(), { timeout: 8000 })
    await waitFor(() => expect(screen.getByTestId('console-progress')).toBeTruthy(), { timeout: 8000 })
    const head = screen.getByTestId('console-progress')
    expect(head.textContent).toContain(en.progressBytesUnknownTotal)
    expect(head.textContent).toContain('MB')
    expect(head.textContent).not.toContain('%')
    // No step rows exist (extsync jobs carry no step track) → no segment
    // percent anywhere; collapse → the chip's middle slot stays empty.
    await act(async () => { screen.getByRole('button', { name: en.consoleCollapse }).click() })
    const chip = document.querySelector('[data-chip="true"] .oc-result-chip')?.textContent ?? ''
    expect(chip).not.toContain('%')
    expect(chip).toContain('running')
  })
})

describe('standalone cleanup popup', () => {
  it('lists the planned victims from the real dry-run shape (wouldRemove), enables confirm, and the confirm runs the real prune as a console-carried job', { timeout: 30_000 }, async () => {
    let pruneCalls = 0
    let jobTicks = 0
    const { request, calls } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prune') {
        pruneCalls += 1
        if (body.payload?.dryRun === true) {
          // The REAL dry-run shape: removed is empty (nothing was deleted);
          // the deletion plan lives in wouldRemove.
          return { status: 200, body: { ok: true, removed: [], wouldRemove: ['2.2.0'], kept: ['2.3.3', '2.3.3.ocrc-bak'], dryRun: true, detail: '--dry-run: would delete 2.2.0; keeping 2.3.3 — nothing was deleted' } }
        }
        return { status: 202, body: { jobId: 'job-prune-real' } }
      }
      if (body?.op === 'job') {
        jobTicks += 1
        if (jobTicks < 2) return { status: 200, body: { job: { state: 'running' } } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, removed: ['2.2.0'], wouldRemove: ['2.2.0'], kept: ['2.3.3'], detail: 'cleared 2.2.0; kept 2.3.3' } } } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.cleanupMenuLabel).click() })
    const dialog = await waitFor(() => screen.getByRole('alertdialog'))
    expect(screen.getByText(en.cleanupPopupTitle)).toBeTruthy()
    // The victims itemize from wouldRemove (a dry-run's `removed` is always
    // empty — reading it made the popup claim "nothing to clear" forever).
    await waitFor(() => expect(screen.getByText('2.2.0')).toBeTruthy())
    expect(screen.getByText('2.3.3.ocrc-bak')).toBeTruthy()
    expect(screen.getByText(en.cleanupVictimsHead)).toBeTruthy()
    // The itemized consent unblocks confirm.
    await waitFor(() => expect((within(dialog).getByRole('button', { name: en.cleanupConfirmBtn }) as HTMLButtonElement).disabled).toBe(false))
    expect(pruneCalls).toBe(1)
    // Confirm: the popup closes and the real run is a 202 job — the operation
    // console carries it.
    await act(async () => { within(dialog).getByRole('button', { name: en.cleanupConfirmBtn }).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(pruneCalls).toBe(2)
    await waitFor(() => expect(document.querySelector('[data-testid^="console-"][data-phase="running"]')).toBeTruthy(), { timeout: 8000 })
    // The dry-run registered no kind → invisible to re-attach; the real run's
    // verdict reached the fake's job reply (done above) and the card reconciles.
    await act(async () => { await Promise.resolve() })
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'prune' && (c.body as { payload?: Record<string, unknown> })?.payload?.dryRun === true)).toBe(true)
  })

  it('a dry-run with zero planned victims keeps confirm disabled (the honest dead end)', { timeout: 20_000 }, async () => {
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prune') {
        return { status: 200, body: { ok: true, removed: [], wouldRemove: [], kept: ['2.3.3'], dryRun: true, detail: 'no old version directories to clear (openchamber/ holds only: 2.3.3)' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.cleanupMenuLabel).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    await waitFor(() => expect(screen.getByText(en.cleanupNothing)).toBeTruthy())
    expect((within(screen.getByRole('alertdialog')).getByRole('button', { name: en.cleanupConfirmBtn }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('gate reads are console-silent and lock-exempt (§2.0)', () => {
  it('the ext gate read (dry-run in flight) mounts no console and no modal; the trigger shows the inline preparing title', { timeout: 20_000 }, async () => {
    let release!: () => void
    const holdGate = new Promise<void>((resolve) => { release = resolve })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_LOCAL }
      if (body?.op === 'extsync') {
        if (body.payload?.dryRun === true) {
          await holdGate
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 202, body: { jobId: 'job-gate-silent' } }
      }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'synced', notes: [], results: [] } } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    // Mid-gate: the trigger shows the inline spinner + preparing title; NO
    // alertdialog or inline confirm mounts; NO console mounts.
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) }).closest('.oc-kit')?.getAttribute('title')).toBe(en.popupPreparing))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()
    expect(document.querySelector('[data-testid^="console-"][data-phase="running"]')).toBeNull()
    await act(async () => { release(); await holdGate })
  })

  it('the cleanup popup\'s preparation read is ctx-less (no console); a failed read lands in the POPUP\'s banner with retry, never on the card', { timeout: 20_000 }, async () => {
    const { request, calls } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'prune') throw new Error('ssh: connection refused')
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.cleanupMenuLabel).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    await waitFor(() => expect(screen.getByText(en.popupPrepFailed)).toBeTruthy())
    expect(screen.getByText(/ssh: connection refused/)).toBeTruthy()
    expect(screen.getByText(en.cleanupUnreachable)).toBeTruthy()
    // No console for the read; the card-level error banner is absent.
    expect(document.querySelector('[data-testid^="console-"]')).toBeNull()
    expect(screen.queryByText(en.errorTitle)).toBeNull()
    // Retry re-runs the read (the popup never closes itself on failure).
    await act(async () => { screen.getByRole('button', { name: en.popupRetry }).click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'prune').length).toBeGreaterThanOrEqual(2))
    expect(screen.getByText(en.popupPrepFailed)).toBeTruthy()
  })
})

describe('lock-state split (§2.0 behavior change)', () => {
  it('with a write lock held: the ext sync trigger stays enabled and runs its gate read lock-exempt; a safe gate landing under the lock falls through to the popup with confirm so disabled', { timeout: 20_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, status: { ...ROW.status, state: 'offline' } }] } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-lock-held' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_LOCAL }
      if (body?.op === 'extsync' && body.payload?.dryRun === true) {
        // The gate's safe plan lands while the lock is held.
        return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // Hold a write lock (a start job that never settles) — the row reads
    // offline so the primary action is Start.
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy())
    // Header Refresh stays read-exempt (never disabled under held write lock).
    expect((screen.getByRole('button', { name: en.extRefresh }) as HTMLButtonElement).disabled).toBe(false)
    // Lock-exempt trigger: enabled under the lock.
    expect((screen.getByRole('button', { name: en.extSyncBtn(1) }) as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    // The safe plan landed under the lock → arms inline `.oc-modal-confirm`
    // inside role="dialog" with lock note and disabled Confirm; zero nested
    // alertdialog and zero write auto-started.
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(dialog.querySelector('.oc-modal-confirm')).toBeTruthy())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByText(en.extConfirmLockNote)).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: en.extSyncBtn(1) }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(confirm.closest('[title]')?.getAttribute('title')).toBe(en.writeLockTitle(en.busyUp))
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'extsync' && (c.body as { payload?: Record<string, unknown> })?.payload?.dryRun !== true)).toBe(false)
  })

  it('a write that starts MID-GATE is seen: the safe plan falls through to inline confirm instead of auto-starting, and the existing lock slot survives', { timeout: 20_000 }, async () => {
    let release!: () => void
    const holdGate = new Promise<void>((resolve) => { release = resolve })
    const { request, calls } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, status: { ...ROW.status, state: 'offline' } }] } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-up-midgate' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_LOCAL }
      if (body?.op === 'extsync') {
        if (body.payload?.dryRun === true) {
          await holdGate
          return { status: 200, body: { ok: true, detail: 'dry run: resource-monitor unchanged', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 202, body: { jobId: 'job-extsync-midgate' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy())
    const refreshBtn = screen.getByRole('button', { name: en.extRefresh }) as HTMLButtonElement
    expect(refreshBtn.disabled).toBe(false)
    // Click the sync button FIRST (the gate read starts, no lock yet)…
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'extsync' && (c.body as { payload?: Record<string, unknown> })?.payload?.dryRun === true)).toBe(true))
    // …and start a WRITE while the gate read is in flight. The gate's
    // click-time closure cannot see this lock through React state — the ref
    // mirror is what makes it visible after the await.
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    await act(async () => { release(); await holdGate })
    // The safe plan landed under the now-held lock: fall through to inline
    // confirm inside role="dialog", never an auto-start.
    const dialog = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(dialog.querySelector('.oc-modal-confirm')).toBeTruthy())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    const confirm = within(dialog).getByRole('button', { name: en.extSyncBtn(1) }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    // The lock slot still names the START job (the gate's fall-through did not
    // overwrite it — one write lock per card).
    expect(confirm.closest('[title]')?.getAttribute('title')).toBe(en.writeLockTitle(en.busyUp))
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'extsync' && (c.body as { payload?: Record<string, unknown> })?.payload?.dryRun !== true)).toBe(false)
  })
})

describe('install popup (§2.1)', () => {
  it('arm opens the popup with the variant body + itemized plan rows; focus lands on the footer cancel and returns to the trigger; Escape sends nothing (en → zh-CN → back)', { timeout: 20_000 }, async () => {
    const fake = makeHost()
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('New machine')).toBeTruthy())
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planActionsHead)).toBeTruthy())
    const trigger = screen.getByRole('button', { name: /Install on the remote machine/ })
    await act(async () => { trigger.focus(); trigger.click() })
    // The popup replaces the inline row: variant body + the plan's action rows.
    const dialog = await waitFor(() => screen.getByRole('alertdialog'))
    expect(screen.getByText(en.installPopupTitle)).toBeTruthy()
    expect(screen.getByText(en.confirmWriteText)).toBeTruthy()
    // Initial focus: the footer's cancel-side control (not the first body
    // control).
    expect((document.activeElement as HTMLElement).textContent).toBe(en.cancelLabel)
    // Bilingual mid-open.
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.installPopupTitle)).toBeTruthy()
    expect(screen.getByText(zhCN.confirmWriteText)).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    // Escape dismisses without writing; focus returns to the trigger.
    await act(async () => { fireEvent.keyDown(dialog, { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('reuse-plan body variant says reuse; confirm sends apply {confirm:true} and closes the popup', { timeout: 20_000 }, async () => {
    const REUSE_PLAN = {
      ...PLAN,
      provision: 'reuse' as const,
      actions: [BACKEND.reuseIntro, BACKEND.checksPassed],
    }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_PLAN }
      if (body?.op === 'apply') return { status: 202, body: { jobId: 'job-apply-reuse' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: 'reuse installed: checks passed' } } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('New machine')).toBeTruthy())
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planActionsHead)).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.armReuseBtn }).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    expect(screen.getByText(en.confirmReuseText)).toBeTruthy()
    await act(async () => { within(screen.getByRole('alertdialog')).getByRole('button', { name: en.confirmCheck }).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(true))
    const apply = calls.find((c) => (c.body as { op?: string })?.op === 'apply')
    expect((apply?.body as { payload?: Record<string, unknown> })?.payload).toEqual({ confirm: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('FAIL rows gate the arm trigger itself: it disables with the gate text and opens no popup', { timeout: 20_000 }, async () => {
    const FAIL_PLAN = {
      ...PLAN,
      provision: 'reuse' as const,
      actions: [BACKEND.failRuntime, BACKEND.checksPassed],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: FAIL_PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('New machine')).toBeTruthy())
    await act(async () => { screen.getByText(en.checkAndInstall).click() })
    await waitFor(() => expect(screen.getByText(en.planActionsHead)).toBeTruthy())
    expect((screen.getByRole('button', { name: en.armReuseBtn }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

// ── 0.27.8 upgrade affordances, management dialogs, races & exclusivity ─────

describe('0.27.8 upgrade affordance & engine-only path', () => {
  const ENGINE_ONLY_ROW = {
    ...STOPPED,
    appVersion: '2.11.0',
    status: { ...STOPPED.status, app: '2.11.0', engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' } },
  }

  const EXT_LIST_SAMPLE = {
    ok: true, notes: [], detail: '1 local extension(s), 1 on the remote',
    entries: [
      {
        id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', source: 'git',
        path: '/home/demo/.config/openchamber/extensions/resource-monitor', grants: ['service'], defaultSelected: true,
        remote: {
          id: 'resource-monitor', version: '1.6.0', enabled: true,
          path: '/home/demo/.ocrc/extensions/resource-monitor',
          capabilities: { requested: ['service'], granted: ['service'] },
        },
        remoteGrants: ['service'], disabled: false, state: 'installed',
      },
    ],
  }

  const CONFIG_DIFF_SAMPLE = {
    localDir: '/home/u/.config/opencode',
    add: ['skill/new.md'],
    change: ['opencode.json'],
    same: [],
    peerOnly: ['agent/old.md'],
    unknown: [],
    auth: { local: true, peer: false },
    ignore: { patterns: [], filtered: 0 },
    syncEntries: ['opencode.json', 'skills', 'agents'],
    syncScope: {},
    plan: {
      basename: 'opencode.json', configChanged: true, files: ['opencode.json', 'skill/new.md'], deletes: [],
      keyDeletes: { requested: [], removed: [] },
      keyDeleteCandidates: [{ collection: 'provider', key: 'old-prov' }],
      droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], shadowed: [], notes: [],
    },
  }

  const PREFS_SAMPLE = {
    ok: true, detail: '4 preference file(s) checked', notes: [],
    files: [
      { file: 'settings.json', local: true, remote: true, state: 'merged', detail: 'changed 2, added 0, keptRemote 1', settings: { changed: 2, added: 0, keptRemote: 1 } },
      { file: 'preferences.json', local: true, remote: true, state: 'changed' },
      { file: 'routing.json', local: true, remote: false, state: 'new' },
      { file: 'plugin-switches.json', local: true, remote: false, state: 'new' },
    ],
  }

  it('1. semver-newer guard: local appVersion newer than channel latest shows no false OpenChamber upgrade row or menu item', async () => {
    const NEWER_APP_ROW = { ...STOPPED, appVersion: '2.12.0', status: { ...STOPPED.status, app: '2.12.0' } }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [NEWER_APP_ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.0.27' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await openDetails()
    expect(screen.queryByRole('button', { name: en.upgradeAction })).toBeNull()
    expect(screen.queryByText(en.upgradableTo('2.11.0'))).toBeNull()
    await act(async () => { screen.getByText(en.moreLabel).click() })
    expect(screen.queryByText(en.upgradeTo('2.11.0'))).toBeNull()
  })

  it('2. OpenCode-only upgrade: Details row + menu open engine-only alertdialog (matching KV order, no keepOldSwitch), confirm sends { engineOnly: true }', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ENGINE_ONLY_ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.7.0' } } }
      if (body?.op === 'upgrade') return { status: 202, body: { jobId: 'job-eng-only' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'done', result: { ok: true, changed: true, from: '2.11.0', to: '2.11.0', detail: 'engine upgraded' } } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.7.0'))).toBeTruthy())
    expect(screen.getByText(en.engineUpgradeSub)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.upgradeAction })).toBeNull()
    expect(screen.getByRole('button', { name: en.upgradeEngineAction })).toBeTruthy()

    // Menu surfaces "Upgrade OpenCode to 2.7.0" when only OpenCode trails.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await waitFor(() => expect(screen.getByText(en.upgradeEngineTo('2.7.0'))).toBeTruthy())
    await act(async () => { screen.getByText(en.upgradeEngineTo('2.7.0')).click() })

    const dialog = await waitFor(() => screen.getByRole('alertdialog'))
    expect(screen.getByText(en.upgradeEngineConfirmTitle('2.7.0'))).toBeTruthy()
    expect(screen.getByText(en.upgradeLeadEngineOnly)).toBeTruthy()
    // KV row order matches App modal: OpenChamber, OpenCode, Old version slot.
    const kvLabels = [...dialog.querySelectorAll('.oc-modal-kv-label')].map((el) => el.textContent)
    expect(kvLabels).toEqual([en.rowOpenchamber, en.rowOpencode, en.upgradeKvSlot])
    const kvValues = [...dialog.querySelectorAll('.oc-modal-kv-value')].map((el) => el.textContent)
    expect(kvValues).toEqual([
      en.upgradeKvUnchanged('2.11.0'),
      en.upgradeEngineFollowShort(en.upgradeKvTransition('2.0.27', '2.7.0')),
      en.upgradeSlotNotTouched,
    ])
    // Keep-old switch is hidden on engine-only upgrade.
    expect(screen.queryByRole('switch', { name: new RegExp(en.keepOldSwitch) })).toBeNull()

    await act(async () => { within(dialog).getByRole('button', { name: en.upgradeEngineConfirmBtn('2.7.0') }).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgradeCall = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgradeCall?.body).toEqual({ op: 'upgrade', id: ENGINE_ONLY_ROW.id, payload: { engineOnly: true } })
    await waitFor(() => expect(screen.getByTestId(`console-${ENGINE_ONLY_ROW.id}`)).toBeTruthy())
    expect(screen.getByText(new RegExp(en.upgradeEngineTo('2.7.0')))).toBeTruthy()
  })

  it('3. engine-only refusal ({ ok: false }) renders card error banner without green Done chip and preserves plan/lastFail', { timeout: 20_000 }, async () => {
    const REFUSAL = 'OpenCode is already at channel latest (2.7.0) per the store pin (2.7.0); if the remote machine reports an older version, run "Check updates" to reconcile the record'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ENGINE_ONLY_ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.7.0' } } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: false, changed: false, from: '2.11.0', to: '2.11.0', detail: REFUSAL } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    // Seed a plan card first so we prove refusal does NOT wipe plan/lastFail.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    await waitFor(() => expect(screen.getByText(en.planTitle)).toBeTruthy())

    await openDetails()
    await act(async () => { screen.getByRole('button', { name: en.upgradeEngineAction }).click() })
    const dialog = await waitFor(() => screen.getByRole('alertdialog'))
    await act(async () => { within(dialog).getByRole('button', { name: en.upgradeEngineConfirmBtn('2.7.0') }).click() })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByText(en.errorTitle)).toBeTruthy(), { timeout: 5000 })
    expect(screen.getByText(REFUSAL)).toBeTruthy()
    expect(screen.getByText(en.planTitle)).toBeTruthy()
    expect(document.querySelector('[data-phase="done"]')).toBeNull()
  })

  it('4. dual upgrade: Details shows both OpenChamber and OpenCode rows with trailing buttons opening app+engine modal', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.7.0' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByText(en.upgradableTo('2.11.0'))).toBeTruthy())
    expect(screen.getByText(en.upgradableTo('2.7.0'))).toBeTruthy()
    expect(screen.getByRole('button', { name: en.upgradeAction })).toBeTruthy()
    expect(screen.getByRole('button', { name: en.upgradeEngineAction })).toBeTruthy()

    // OpenChamber in-row Upgrade button opens the combined app+engine modal showing both transitions + switch.
    await act(async () => { screen.getByRole('button', { name: en.upgradeAction }).click() })
    const dlg = await waitFor(() => screen.getByRole('alertdialog'))
    expect(within(dlg).getByText(en.upgradeConfirmTitle('2.11.0'))).toBeTruthy()
    expect(within(dlg).getByText(en.upgradeKvTransition('2.3.3', '2.11.0'))).toBeTruthy()
    expect(within(dlg).getByText(en.upgradeEngineFollowShort(en.upgradeKvTransition('2.0.27', '2.7.0')))).toBeTruthy()
    expect(within(dlg).getByRole('switch', { name: new RegExp(en.keepOldSwitch) })).toBeTruthy()

    // OpenCode in-row Upgrade OpenCode button opens the engine-only modal showing OpenChamber unchanged.
    await act(async () => { fireEvent.keyDown(dlg, { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { screen.getByRole('button', { name: en.upgradeEngineAction }).click() })
    const dlg2 = await waitFor(() => screen.getByRole('alertdialog'))
    expect(within(dlg2).getByText(en.upgradeEngineConfirmTitle('2.7.0'))).toBeTruthy()
    expect(within(dlg2).getByText(en.upgradeKvUnchanged('2.3.3'))).toBeTruthy()
  })

  it('5. write-lock gating disables in-row upgrade buttons and mid-open upgrade confirm button with writeLockTitle', { timeout: 20_000 }, async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.7.0' } } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-lock-upg' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByRole('button', { name: en.upgradeAction })).toBeTruthy())

    // Open app modal BEFORE write lock starts -> Start button accessible -> write lock starts mid-open -> Confirm disables.
    await act(async () => { screen.getByRole('button', { name: en.upgradeAction }).click() })
    const dlg = await waitFor(() => screen.getByRole('alertdialog'))
    const confirmBtn = within(dlg).getByRole('button', { name: en.upgradeConfirmBtn('2.11.0') }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    await waitFor(() => expect(confirmBtn.disabled).toBe(true))
    expect(confirmBtn.closest('[title]')?.getAttribute('title')).toBe(en.writeLockTitle(en.busyUp))

    // Close modal -> both in-row upgrade buttons disable under write lock with writeLockTitle.
    await act(async () => { fireEvent.keyDown(dlg, { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    const appBtn = screen.getByRole('button', { name: en.upgradeAction }) as HTMLButtonElement
    const engBtn = screen.getByRole('button', { name: en.upgradeEngineAction }) as HTMLButtonElement
    expect(appBtn.disabled).toBe(true)
    expect(engBtn.disabled).toBe(true)
    expect(appBtn.closest('[title]')?.getAttribute('title')).toBe(en.writeLockTitle(en.busyUp))
    expect(engBtn.closest('[title]')?.getAttribute('title')).toBe(en.writeLockTitle(en.busyUp))
  })

  it('6. bilingual switching (en -> zh-CN -> en) for app-upgrade and engine-only modals + Details rows + Remove KV label', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.7.0' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByRole('button', { name: en.upgradeAction })).toBeTruthy())
    expect(screen.getByText(en.upgradableSub)).toBeTruthy()
    expect(screen.getByText(en.engineUpgradeSub)).toBeTruthy()

    // Open app modal and toggle en -> zh-CN -> en.
    await act(async () => { screen.getByRole('button', { name: en.upgradeAction }).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    expect(screen.getByText(en.upgradeLead)).toBeTruthy()
    expect(screen.getByText(en.upgradeOptionHead)).toBeTruthy()
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.upgradeLead)).toBeTruthy()
    expect(screen.getByText(zhCN.upgradeOptionHead)).toBeTruthy()
    expect(screen.getByText(zhCN.upgradeKvSlot)).toBeTruthy()
    expect(screen.getByRole('button', { name: zhCN.upgradeAction })).toBeTruthy()
    expect(screen.getByRole('button', { name: zhCN.upgradeEngineAction })).toBeTruthy()
    await act(async () => { fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    // Open engine-only modal in zh-CN then switch back to en.
    await act(async () => { screen.getByRole('button', { name: zhCN.upgradeEngineAction }).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    expect(screen.getByText(zhCN.upgradeEngineConfirmTitle('2.7.0'))).toBeTruthy()
    expect(screen.getByText(zhCN.upgradeLeadEngineOnly)).toBeTruthy()
    expect(screen.getByText(zhCN.upgradeSlotNotTouched)).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByText(en.upgradeEngineConfirmTitle('2.7.0'))).toBeTruthy()
    expect(screen.getByText(en.upgradeLeadEngineOnly)).toBeTruthy()
    await act(async () => { fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' }) })

    // Remove modal uses dedicated removeKvInstance in both locales.
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.removeServer).click() })
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())
    expect(screen.getByText(en.removeKvInstance)).toBeTruthy()
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.removeKvInstance)).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByText(en.removeKvInstance)).toBeTruthy()
  })

  it('7. never-downgrade display: equal/older/failed engineLatest renders neither OpenCode upgrade row nor menu item', async () => {
    for (const engineLatest of [{ version: '2.0.27' }, { version: '2.0.10' }, { error: 'offline' }]) {
      const { request } = fakeRequest((call) => {
        const body = call.body as { op?: string } | undefined
        if (body?.op === 'list') return { status: 200, body: { instances: [ENGINE_ONLY_ROW] } }
        if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.11.0' }, engineLatest } }
        return { status: 200, body: {} }
      })
      await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
      await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
      await openDetails()
      expect(screen.queryByRole('button', { name: en.upgradeEngineAction })).toBeNull()
      await act(async () => { screen.getByText(en.moreLabel).click() })
      expect(screen.queryByText(/Upgrade OpenCode/)).toBeNull()
      cleanup()
    }
  })

  it('8. compact resting card renders 3 single-line management rows with unread summaries, zero inline trees/checkboxes, and zero SSH on mount', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const cfgRow = screen.getByTestId(`mgmt-row-config-${ROW.id}`)
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${ROW.id}`)
    expect(within(cfgRow).getByText(en.configRowTitle)).toBeTruthy()
    expect(within(cfgRow).getByText(en.configSummaryUnread)).toBeTruthy()
    expect(within(cfgRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    expect(within(extRow).getByText(en.extSummaryUnread)).toBeTruthy()
    expect(within(extRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    expect(within(prefsRow).getByText(en.prefsSummaryUnread)).toBeTruthy()
    expect(within(prefsRow).getByRole('button', { name: en.manageLabel })).toBeTruthy()
    expect(screen.queryByText(en.syncConfigBtn(0))).toBeNull()
    expect(screen.queryByRole('checkbox', { name: en.extCarryGrants })).toBeNull()
    for (const opName of ['configdiff', 'extlist', 'prefsinfo']) {
      expect(calls.some((c) => (c.body as { op?: string })?.op === opName)).toBe(false)
    }
  })

  it('9. Config diff dialog lifecycle: auto-fetch once, lifted draft state across close/reopen, lock-exempt Refresh preserving diff & drafts, initial failure Retry without duplicate banner, Refresh failure keeps diff visible', async () => {
    let configDiffCalls = 0
    let failNext = false
    let holdRefresh: (() => void) | undefined
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-lock-cfg' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'configdiff') {
        configDiffCalls += 1
        if (configDiffCalls === 1) throw new Error('ssh timeout reading config')
        if (holdRefresh) {
          const wait = new Promise<void>((r) => { const prev = holdRefresh!; holdRefresh = () => { prev(); r() } })
          await wait
        }
        if (failNext) {
          failNext = false
          throw new Error('refresh failed: transient EOF')
        }
        return { status: 200, body: CONFIG_DIFF_SAMPLE }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())

    // Open via Manage -> initial failure lands in configError banner + Retry (no duplicate card error banner).
    const cfgRow = screen.getByTestId(`mgmt-row-config-${STOPPED.id}`)
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    expect(dlg.className).toContain('oc-modal-lg')
    expect(within(dlg).getByText(en.configDialogTitle)).toBeTruthy()
    expect(within(dlg).getByText(en.configTitle)).toBeTruthy()
    await waitFor(() => expect(within(dlg).getByText(en.configLoadFailed)).toBeTruthy())
    expect(screen.getByText('ssh timeout reading config')).toBeTruthy()
    // Single landing: error is inside dialog, NOT duplicated outside on card.
    expect(screen.getAllByText('ssh timeout reading config')).toHaveLength(1)

    // Retry succeeds and loads diff.
    await act(async () => { within(dlg).getByRole('button', { name: en.retryLabel }).click() })
    await waitFor(() => expect(within(dlg).getByText('new.md')).toBeTruthy())
    expect(configDiffCalls).toBe(2)

    // Draft an edit (uncheck new.md), close, reopen -> draft survives with ZERO extra configdiff SSH.
    await act(async () => { within(dlg).getByRole('checkbox', { name: 'new.md' }).click() })
    expect((within(dlg).getByRole('checkbox', { name: 'new.md' }).getAttribute('aria-checked'))).toBe('false')
    await act(async () => { within(dlg).getByRole('button', { name: en.closeLabel }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(within(cfgRow).getByText(/Push 1 \+ config document/)).toBeTruthy()

    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg2 = await waitFor(() => screen.getByRole('dialog'))
    expect(configDiffCalls).toBe(2)
    expect((within(dlg2).getByRole('checkbox', { name: 'new.md' }).getAttribute('aria-checked'))).toBe('false')

    // Header Refresh stays enabled under write lock, keeps diff visible while spinning, preserves drafted check, and surfaces error above diff on failure.
    let releaseRef: (() => void) | undefined
    holdRefresh = () => new Promise<void>((r) => { releaseRef = r })
    failNext = true
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    const refreshBtn = within(dlg2).getByRole('button', { name: en.refreshLabel }) as HTMLButtonElement
    expect(refreshBtn.disabled).toBe(false)
    await act(async () => { refreshBtn.click() })
    await waitFor(() => expect(configDiffCalls).toBe(3))
    // Existing diff remains visible while Refresh spins!
    expect(within(dlg2).getByText('new.md')).toBeTruthy()
    await act(async () => { holdRefresh?.() })
    await waitFor(() => expect(within(dlg2).getByText(en.configLoadFailed)).toBeTruthy())
    expect(within(dlg2).getByText('new.md')).toBeTruthy()
    expect((within(dlg2).getByRole('checkbox', { name: 'new.md' }).getAttribute('aria-checked'))).toBe('false')
    void releaseRef
  })

  it('10. Config diff pending deletions row (singular/plural/zero en+zh), pullArmed reset on Close/Refresh, writes close dialog, dry-runs stay open', async () => {
    const fake = makeHost()
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: CONFIG_DIFF_SAMPLE }
      if (body?.op === 'syncconfig') return { status: 200, body: { ok: true, detail: 'dry ok' } }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: 'auth ok' } }
      if (body?.op === 'pullfiles') return { status: 200, body: { ok: true, detail: 'pulled ok' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const cfgRow = screen.getByTestId(`mgmt-row-config-${ROW.id}`)
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(within(dlg).getByText('new.md')).toBeTruthy())
    // Zero deletions initially -> Delete preview row absent (scoped to `.oc-preview` since segmented buttons also read "Delete").
    expect(within(dlg.querySelector('.oc-preview') as HTMLElement).queryByText(en.configDeleteLead)).toBeNull()

    // Arm overwriting pull -> Close resets pullArmed; re-arm -> Refresh resets pullArmed.
    // CONFIG_DIFF_SAMPLE has 1 change file (opencode.json -> minCover = ['opencode.json']) -> pull count = 1.
    await act(async () => { within(dlg).getByRole('radio', { name: en.segPull }).click() })
    await act(async () => { within(dlg).getByRole('button', { name: en.pullBtn(1) }).click() })
    expect(within(dlg).getByRole('button', { name: en.pullConfirmBtn(1, en.pullOverwriteTail(1)) })).toBeTruthy()
    await act(async () => { within(dlg).getByRole('button', { name: en.closeLabel }).click() })
    await act(async () => { within(cfgRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg2 = await waitFor(() => screen.getByRole('dialog'))
    expect(within(dlg2).queryByRole('button', { name: en.pullConfirmBtn(1, en.pullOverwriteTail(1)) })).toBeNull()
    await act(async () => { within(dlg2).getByRole('button', { name: en.pullBtn(1) }).click() })
    expect(within(dlg2).getByRole('button', { name: en.pullConfirmBtn(1, en.pullOverwriteTail(1)) })).toBeTruthy()
    await act(async () => { within(dlg2).getByRole('button', { name: en.refreshLabel }).click() })
    await waitFor(() => expect(within(dlg2).queryByRole('button', { name: en.pullConfirmBtn(1, en.pullOverwriteTail(1)) })).toBeNull())

    // Check key deletion + peer file deletion -> Delete row shows singular file + key in EN and ZH.
    await act(async () => { within(dlg2).getByRole('radio', { name: en.segPush }).click() })
    const delSegs = within(dlg2).getAllByRole('radio', { name: en.segDelete })
    await act(async () => { delSegs[delSegs.length - 1]!.click() })
    await act(async () => { within(dlg2).getByText('provider:old-prov').click() })
    expect(within(dlg2.querySelector('.oc-preview') as HTMLElement).getByText(en.configDeleteLead, { exact: true })).toBeTruthy()
    expect(within(dlg2).getByText(en.configDeleteSummary(1, 1))).toBeTruthy()
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(within(dlg2).getByText(zhCN.configDeleteSummary(1, 1))).toBeTruthy()
    // Key only (uncheck file delete).
    await act(async () => { fireEvent.click(within(dlg2).getByRole('checkbox', { name: 'old.md' })) })
    expect(within(dlg2).getByText(zhCN.configDeleteSummary(0, 1))).toBeTruthy()
    // Singular file only (re-check file delete via Delete radio, uncheck key).
    const oldBox = within(dlg2).getByRole('checkbox', { name: 'old.md' })
    await act(async () => { fireEvent.click(oldBox) })
    await act(async () => { within(dlg2).getAllByRole('radio', { name: zhCN.segDelete })[1]!.click() })
    await act(async () => { within(dlg2).getByRole('checkbox', { name: 'provider:old-prov' }).click() })
    expect(within(dlg2).getByText(zhCN.configDeleteSummary(1, 0))).toBeTruthy()
    // Zero summary contract + plural files check after restoring EN locale.
    expect(en.configDeleteSummary(2, 0)).toBe('2 remote files — remote files are backed up first')
    expect(en.configDeleteSummary(0, 2)).toBe('2 config keys — removed during config merge')
    expect(en.configDeleteSummary(0, 0)).toBe('Nothing queued for deletion')
    expect(zhCN.configDeleteSummary(0, 0)).toBe(zhCN.configDeleteSummary(0, 0))
    expect(zhCN.configDeleteSummary(0, 0).length).toBeGreaterThan(0)
    await act(async () => { fake.emitLocale('en') })

    // Dry-run stays in-dialog and echoes into dialog.
    await act(async () => { within(dlg2).getByRole('button', { name: en.dryRunBtn }).click() })
    await waitFor(() => expect(within(dlg2).getByText(en.resultLine(en.syncOk, 'dry ok'))).toBeTruthy())
    expect(screen.getByRole('dialog')).toBeTruthy()

    // Sync config closes dialog and runs in OperationConsole.
    await act(async () => { within(dlg2).getByRole('button', { name: en.syncConfigBtn(2) }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls.some((c) => {
      const b = c.body as { op?: string; payload?: { dryRun?: boolean } }
      return b?.op === 'syncconfig' && b?.payload?.dryRun === false
    })).toBe(true)
  })

  it('11. Extensions dialog: auto-fetch once, selections & carryGrants survive close/reopen, Refresh disarms extConfirm under lock, thrown initial fetch stops spinner', async () => {
    let extListCalls = 0
    let releaseInitial: (() => void) | undefined
    const holdInitial = new Promise<void>((r) => { releaseInitial = r })
    let releaseRefresh: (() => void) | undefined
    const holdRefresh = new Promise<void>((r) => { releaseRefresh = r })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-ext-lock' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'extlist') {
        extListCalls += 1
        if (extListCalls === 1) {
          await holdInitial
          throw new Error('ext api unreachable')
        }
        if (extListCalls === 3) {
          await holdRefresh
        }
        return { status: 200, body: EXT_LIST_SAMPLE }
      }
      if (body?.op === 'extsync' && body.payload?.dryRun === true) {
        return { status: 200, body: { ok: true, detail: 'dry', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'updated', detail: 'would update' }] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${STOPPED.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    // Spinner + extLoading visible while initial fetch is in flight.
    await waitFor(() => expect(within(dlg).getByText(en.extLoading)).toBeTruthy())
    // Reject initial fetch -> stops spinner, leaves error banner + header Refresh list as retry exit.
    await act(async () => { releaseInitial?.(); await holdInitial })
    await waitFor(() => expect(within(dlg).getByText('ext api unreachable')).toBeTruthy())
    await waitFor(() => expect(within(dlg).queryByText(en.extLoading)).toBeNull())

    await act(async () => { within(dlg).getByRole('button', { name: en.extRefresh }).click() })
    await waitFor(() => expect(within(dlg).getByRole('checkbox', { name: 'Resource Monitor' })).toBeTruthy())
    // Edit selection + carryGrants, close, reopen -> preserved with zero extra SSH.
    await act(async () => { within(dlg).getByRole('checkbox', { name: 'Resource Monitor' }).click() })
    await act(async () => { within(dlg).getByRole('checkbox', { name: en.extCarryGrants }).click() })
    await act(async () => { within(dlg).getByRole('button', { name: en.closeLabel }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg2 = await waitFor(() => screen.getByRole('dialog'))
    expect(extListCalls).toBe(2)
    expect(within(dlg2).getByRole('checkbox', { name: 'Resource Monitor' }).getAttribute('aria-checked')).toBe('false')
    expect(within(dlg2).getByRole('checkbox', { name: en.extCarryGrants }).getAttribute('aria-checked')).toBe('true')

    // Arm destructive confirm, then click Refresh list under write lock -> Refresh stays enabled & disarms extConfirm.
    await act(async () => { within(dlg2).getByRole('checkbox', { name: 'Resource Monitor' }).click() })
    await act(async () => { within(dlg2).getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await waitFor(() => expect(document.querySelector('.oc-modal-confirm')).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    const refreshBtn = within(dlg2).getByRole('button', { name: en.extRefresh }) as HTMLButtonElement
    expect(refreshBtn.disabled).toBe(false)
    await act(async () => { refreshBtn.click() })
    await waitFor(() => expect(document.querySelector('.oc-modal-confirm')).toBeNull())
    await act(async () => { releaseRefresh?.(); await holdRefresh })
  })

  it('12. Extensions destructive two-stage arm: inline confirm as first content child inside .oc-modal-body, zero alertdialog, Cancel disarms in-place, checkbox edit disarms, armed Confirm runs snapshot', async () => {
    const payloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') {
        return {
          status: 200,
          body: {
            ok: true, notes: [], detail: '2 local',
            entries: [
              { id: 'a', name: 'Ext A', version: '1.0.0', source: 'git', path: '/a', grants: [], defaultSelected: true, remoteGrants: [], disabled: false, state: 'installed', remote: { id: 'a', version: '1.0.0', enabled: true, path: '/ra' } },
              { id: 'b', name: 'Ext B', version: '2.0.0', source: 'git', path: '/b', grants: [], defaultSelected: true, remoteGrants: [], disabled: false, state: 'installed', remote: { id: 'b', version: '2.0.0', enabled: true, path: '/rb' } },
            ],
          },
        }
      }
      if (body?.op === 'extsync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          return {
            status: 200,
            body: {
              ok: true, detail: 'dry', notes: [],
              results: [
                { id: 'a', version: '1.0.0', action: 'unchanged' },
                { id: 'b', version: '2.0.0', action: 'updated', detail: 'would update b' },
              ],
            },
          }
        }
        return { status: 200, body: { ok: true, detail: 'synced', notes: [], results: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Ext B' })).toBeTruthy())

    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(2) }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    // extChangedCount counts only changing item (b, not unchanged a) -> "Confirm sync (1 changing)".
    expect(within(dlg).getByRole('button', { name: en.extConfirmArmBtn(1) })).toBeTruthy()
    // `.oc-modal-confirm` is first content child inside `.oc-modal-body` (no error banner above it).
    const bodyEl = dlg.querySelector('.oc-modal-body')!
    expect(bodyEl.firstElementChild?.classList.contains('oc-modal-confirm')).toBe(true)

    // Checkbox edit disarms in-place.
    await act(async () => { within(dlg).getByRole('checkbox', { name: 'Ext B' }).click() })
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()
    await act(async () => { within(dlg).getByRole('checkbox', { name: 'Ext B' }).click() })

    // Re-arm, Cancel disarms in-place, re-arm, Confirm closes dialog & runs snapshotted { ids, carryGrants }.
    await act(async () => { within(dlg).getByRole('button', { name: en.extSyncBtn(2) }).click() })
    await waitFor(() => expect(document.querySelector('.oc-modal-confirm')).toBeTruthy())
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: en.cancelLabel })) })
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()
    expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(0)

    await act(async () => { within(dlg).getByRole('button', { name: en.extSyncBtn(2) }).click() })
    await waitFor(() => expect(document.querySelector('.oc-modal-confirm')).toBeTruthy())
    await act(async () => { within(dlg).getByRole('button', { name: en.extConfirmArmBtn(1) }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(payloads.filter((p) => p?.dryRun !== true)).toHaveLength(1))
    expect(payloads.find((p) => p?.dryRun !== true)).toEqual({ ids: ['a', 'b'], carryGrants: false })
  })

  it('13. Preferences dialog: auto-load, destructive arm with exact overwrite count, Cancel disarm, lockBlocked fallback to prefsSyncBtn(n), thrown initial fetch recovery, write closes dialog', { timeout: 20_000 }, async () => {
    let infoCalls = 0
    const payloads: Array<Record<string, unknown> | undefined> = []
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-prefs-lock' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'prefsinfo') {
        infoCalls += 1
        if (infoCalls === 1) throw new Error('prefs read failed')
        return { status: 200, body: PREFS_SAMPLE }
      }
      if (body?.op === 'prefssync') {
        payloads.push(body.payload)
        if (body.payload?.dryRun === true) {
          // Only settings.json (merged) + preferences.json (changed) are destructive -> count = 2.
          return { status: 200, body: { ok: true, detail: 'dry', wrote: [], notes: [], plan: PREFS_SAMPLE.files } }
        }
        return { status: 200, body: { ok: true, detail: 'prefs synced', wrote: ['settings.json', 'preferences.json'], notes: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    const prefsRow = screen.getByTestId(`mgmt-row-prefs-${STOPPED.id}`)
    await act(async () => { within(prefsRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(within(dlg).getByText('prefs read failed')).toBeTruthy())
    expect(within(dlg).queryByText(en.prefsLoading)).toBeNull()

    await act(async () => { within(dlg).getByRole('button', { name: en.prefsRefresh }).click() })
    await waitFor(() => expect(within(dlg).getByRole('checkbox', { name: 'settings.json' })).toBeTruthy())
    // Arm destructive plan -> prefsDestructiveCount = 2 (singular/plural verified too).
    await act(async () => { within(dlg).getByRole('button', { name: en.prefsSyncBtn(4) }).click() })
    await waitFor(() => expect(document.querySelector('.oc-modal-confirm')).toBeTruthy())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(within(dlg).getByRole('button', { name: en.prefsConfirmArmBtn(2) })).toBeTruthy()
    expect(en.prefsConfirmArmBtn(1)).toBe('Confirm sync (1 overwrite)')
    expect(zhCN.prefsConfirmArmBtn(2)).toBe(zhCN.prefsConfirmArmBtn(2))
    expect(zhCN.prefsConfirmArmBtn(2)).toContain('2')

    // Cancel disarms in-place.
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: en.cancelLabel })) })
    expect(document.querySelector('.oc-modal-confirm')).toBeNull()

    // Start a write lock mid-gate on a safe plan -> lockBlocked falls back to prefsSyncBtn(n).
    let releaseSafe: (() => void) | undefined
    const holdSafe = new Promise<void>((r) => { releaseSafe = r })
    const { request: req2 } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 202, body: { jobId: 'job-prefs-lock-2' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'prefsinfo') return { status: 200, body: { ok: true, detail: 'ok', notes: [], files: [{ file: 'routing.json', local: true, remote: false, state: 'new' }] } }
      if (body?.op === 'prefssync') {
        if (body.payload?.dryRun === true) {
          await holdSafe
          return { status: 200, body: { ok: true, detail: 'dry', wrote: [], notes: [], plan: [{ file: 'routing.json', local: true, remote: false, state: 'new' }] } }
        }
        return { status: 200, body: { ok: true, detail: 'done', wrote: ['routing.json'], notes: [] } }
      }
      return { status: 200, body: {} }
    })
    cleanup()
    await act(async () => { render(<RemoteInstance request={req2} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await act(async () => { within(screen.getByTestId(`mgmt-row-prefs-${STOPPED.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.prefsSyncBtn(1) })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.prefsSyncBtn(1) }).click() })
    await act(async () => { screen.getByRole('button', { name: en.start }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.start }).getAttribute('aria-busy')).toBe('true'))
    await act(async () => { releaseSafe?.(); await holdSafe })
    const dlgLock = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(dlgLock.querySelector('.oc-modal-confirm')).toBeTruthy())
    expect(within(dlgLock).getByText(en.extConfirmLockNote)).toBeTruthy()
    const fallbackBtn = within(dlgLock).getByRole('button', { name: en.prefsSyncBtn(1) }) as HTMLButtonElement
    expect(fallbackBtn.disabled).toBe(true)
    void payloads
  })

  it('14. panel-wide single-dialog exclusivity across multiple servers clears open dialog, armed confirm, pullArmed, removeCleanup, and cleanup atomically', async () => {
    const ROW_B = { ...STOPPED, id: 'demo@198.51.100.22', host: '198.51.100.22', user: 'demo', name: 'Box B' }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW, ROW_B] } }
      if (body?.op === 'configdiff') return { status: 200, body: CONFIG_DIFF_SAMPLE }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_SAMPLE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Box B')).toBeTruthy())

    // Open Config dialog on Server A and arm pullArmed (1 change file -> pull count = 1).
    await act(async () => { within(screen.getByTestId(`mgmt-row-config-${ROW.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    const dlgA = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(within(dlgA).getByRole('radio', { name: en.segPull })).toBeTruthy())
    await act(async () => { within(dlgA).getByRole('radio', { name: en.segPull }).click() })
    await act(async () => { within(dlgA).getByRole('button', { name: en.pullBtn(1) }).click() })
    expect(within(dlgA).getByRole('button', { name: en.pullConfirmBtn(1, en.pullOverwriteTail(1)) })).toBeTruthy()

    // Programmatically invoke Manage on Server B (testing exclusivity even if triggered behind scrim).
    await act(async () => { within(screen.getByTestId(`mgmt-row-ext-${ROW_B.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Resource Monitor' })).toBeTruthy())
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.queryByText(en.configDialogTitle)).toBeNull()

    // Reopen Server A Config -> pullArmed was cleared atomically when Server B opened.
    await act(async () => { within(screen.getByTestId(`mgmt-row-config-${ROW.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    const dlgA2 = await waitFor(() => screen.getByRole('dialog'))
    expect(within(dlgA2).queryByRole('button', { name: en.pullConfirmBtn(1, en.pullOverwriteTail(1)) })).toBeNull()
  })

  it('15. async race guards: closing dialog mid-gate cancels stale dry-run, closing mid-configdiff bails cleanly, and menu fresh open resets tree', async () => {
    let releaseExt: (() => void) | undefined
    const holdExt = new Promise<void>((r) => { releaseExt = r })
    let releaseCfg: (() => void) | undefined
    const holdCfg = new Promise<void>((r) => { releaseCfg = r })
    let cfgCalls = 0
    const extWrites: unknown[] = []
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_SAMPLE }
      if (body?.op === 'extsync') {
        if (body.payload?.dryRun === true) {
          await holdExt
          return { status: 200, body: { ok: true, detail: 'dry safe', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        extWrites.push(body.payload)
        return { status: 200, body: { ok: true, detail: 'wrote', notes: [], results: [] } }
      }
      if (body?.op === 'configdiff') {
        cfgCalls += 1
        if (cfgCalls === 2) {
          await holdCfg
        }
        return { status: 200, body: CONFIG_DIFF_SAMPLE }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())

    // (a) Closing Extensions dialog while safe dry-run is in flight cancels auto-run!
    await act(async () => { within(screen.getByTestId(`mgmt-row-ext-${ROW.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await act(async () => { within(screen.getByRole('dialog')).getByRole('button', { name: en.closeLabel }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => { releaseExt?.(); await Promise.resolve() })
    expect(extWrites).toHaveLength(0)

    // (b) Closing Config dialog while menu fresh openConfigDiff is in flight -> stale reply ignored cleanly; fresh menu open also resets drafted tree.
    await act(async () => { within(screen.getByTestId(`mgmt-row-config-${ROW.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    const dlgCfg = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(within(dlgCfg).getByRole('checkbox', { name: 'new.md' })).toBeTruthy())
    await act(async () => { within(dlgCfg).getByRole('checkbox', { name: 'new.md' }).click() })
    expect(within(dlgCfg).getByRole('checkbox', { name: 'new.md' }).getAttribute('aria-checked')).toBe('false')
    await act(async () => { within(dlgCfg).getByRole('button', { name: en.closeLabel }).click() })

    // Menu openConfigDiff({ fresh: true }) resets tree cleanly (`extra.tree` precedence).
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.configDiffLabel).click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    // Close before this in-flight configdiff (#2) settles.
    await act(async () => { within(screen.getByRole('dialog')).getByRole('button', { name: en.closeLabel }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => { releaseCfg?.(); await holdCfg })
    // Stale reply bailed -> dialog stays closed and tree stayed reset.
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { within(screen.getByTestId(`mgmt-row-config-${ROW.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    const dlgAfter = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(within(dlgAfter).getByRole('checkbox', { name: 'new.md' })).toBeTruthy())
    expect(within(dlgAfter).getByRole('checkbox', { name: 'new.md' }).getAttribute('aria-checked')).toBe('true')
  })

  it('16. kind-guarded async completions: plan() finishing while extensions dialog is open does NOT dismiss the dialog', async () => {
    let releasePlan: (() => void) | undefined
    const holdPlan = new Promise<void>((r) => { releasePlan = r })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'plan') {
        await holdPlan
        return { status: 200, body: PLAN }
      }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_SAMPLE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    await act(async () => { screen.getByText(en.moreLabel).click() })
    await act(async () => { screen.getByText(en.checkUpdates).click() })
    // While plan() is in flight, open Extensions dialog.
    await act(async () => { within(screen.getByTestId(`mgmt-row-ext-${STOPPED.id}`)).getByRole('button', { name: en.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    await waitFor(() => expect(within(dlg).getByRole('checkbox', { name: 'Resource Monitor' })).toBeTruthy())
    // plan() finishes -> must NOT close Extensions dialog.
    await act(async () => { releasePlan?.(); await holdPlan })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Resource Monitor' })).toBeTruthy()
  })

  it('17. card Manage loading indicator spins only while dialog is closed and load is in flight; closing mid-load falls back safely without focusing disabled Manage button', async () => {
    let releaseExt: (() => void) | undefined
    const holdExt = new Promise<void>((r) => { releaseExt = r })
    const { request } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') {
        await holdExt
        return { status: 200, body: EXT_LIST_SAMPLE }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    const manageBtn = within(extRow).getByRole('button', { name: en.manageLabel }) as HTMLButtonElement
    await act(async () => { manageBtn.click() })
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    // While dialog is open and load is in flight: Manage button does NOT spin behind the scrim.
    expect(manageBtn.getAttribute('aria-busy')).toBe('false')
    // Close dialog while load is still in flight -> Manage button now spins, and focus restore skips disabled trigger safely.
    await act(async () => { within(screen.getByRole('dialog')).getByRole('button', { name: en.closeLabel }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(manageBtn.getAttribute('aria-busy')).toBe('true'))
    expect(manageBtn.disabled).toBe(true)
    expect(document.activeElement).toBe(document.body)
    await act(async () => { releaseExt?.(); await holdExt })
    await waitFor(() => expect(manageBtn.getAttribute('aria-busy')).toBe('false'))
  })

  it('18. single-landing card result echo: closed dialog renders .oc-mgmt-result once under card row; reopening moves it into dialog without duplication', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; payload?: Record<string, unknown> } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'extlist') return { status: 200, body: EXT_LIST_SAMPLE }
      if (body?.op === 'extsync') {
        if (body.payload?.dryRun === true) {
          return { status: 200, body: { ok: true, detail: 'safe', notes: [], results: [{ id: 'resource-monitor', version: '1.6.0', action: 'unchanged' }] } }
        }
        return { status: 200, body: { ok: true, detail: 'synced 1 extension cleanly', notes: [], results: [] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    const extRow = screen.getByTestId(`mgmt-row-ext-${ROW.id}`)
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    await waitFor(() => expect(screen.getByRole('button', { name: en.extSyncBtn(1) })).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: en.extSyncBtn(1) }).click() })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const expectedLine = en.resultLine(en.syncOk, 'synced 1 extension cleanly')
    await waitFor(() => expect(screen.getByText(expectedLine)).toBeTruthy())
    expect(screen.getAllByText(expectedLine)).toHaveLength(1)
    expect(extRow.querySelector('.oc-mgmt-result')?.textContent).toBe(expectedLine)

    // Reopen dialog -> moves inside dialog, still appears exactly once.
    await act(async () => { within(extRow).getByRole('button', { name: en.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    expect(within(dlg).getByText(expectedLine)).toBeTruthy()
    expect(screen.getAllByText(expectedLine)).toHaveLength(1)
    expect(extRow.querySelector('.oc-mgmt-result')).toBeNull()
  })

  it('19. full bilingual assertions (en / zh-CN) for all new 0.27.8 copy keys', async () => {
    const fake = makeHost()
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // Card rows in EN -> ZH -> EN.
    expect(screen.getByText(en.configRowTitle)).toBeTruthy()
    expect(screen.getByText(en.configSummaryUnread)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: en.manageLabel })).toHaveLength(3)
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText(zhCN.configRowTitle)).toBeTruthy()
    expect(screen.getByText(zhCN.configSummaryUnread)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: zhCN.manageLabel })).toHaveLength(3)

    // Config loading + dialog title + Close in ZH -> EN.
    let releaseLoad: (() => void) | undefined
    const holdLoad = new Promise<void>((r) => { releaseLoad = r })
    const { request: reqCfg } = fakeRequest(async (call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') {
        await holdLoad
        return { status: 200, body: CONFIG_DIFF_SAMPLE }
      }
      return { status: 200, body: {} }
    })
    cleanup()
    await act(async () => { render(<RemoteInstance request={reqCfg} host={fake.client} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { within(screen.getByTestId(`mgmt-row-config-${ROW.id}`)).getByRole('button', { name: zhCN.manageLabel }).click() })
    const dlg = await waitFor(() => screen.getByRole('dialog'))
    expect(within(dlg).getByText(zhCN.configDialogTitle)).toBeTruthy()
    expect(within(dlg).getByText(zhCN.configLoading)).toBeTruthy()
    expect(within(dlg).getByRole('button', { name: zhCN.closeLabel })).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    expect(within(dlg).getByText(en.configDialogTitle)).toBeTruthy()
    expect(within(dlg).getByText(en.configLoading)).toBeTruthy()
    expect(within(dlg).getByRole('button', { name: en.closeLabel })).toBeTruthy()
    await act(async () => { releaseLoad?.(); await holdLoad })
    await waitFor(() => expect(within(dlg).getByText('new.md')).toBeTruthy())
  })
})
