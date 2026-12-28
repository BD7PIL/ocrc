import { createRoot } from 'react-dom/client'
import { RemoteInstance } from './RemoteInstance.js'
import { en } from '../shared/locales/en.js'
import { zhCN } from '../shared/locales/zh-CN.js'

/**
 * Preview entry for scripts/preview.mjs (dev tool): mounts the real
 * RemoteInstance card against in-memory fixtures — the same shapes the panel
 * tests use — with no host app and no network. ?scenario= drives the card to
 * the state under inspection (modal open, etc.) by replaying the same clicks
 * a user would make.
 */

const ROW = {
  id: 'user@192.0.2.10', host: '192.0.2.10', user: 'user', port: 22,
  instancePort: 2610, localPort: 4610, appVersion: '2.3.3', name: 'Demo box',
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

const PLAN = {
  reachable: true,
  inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/home/user' },
  runtime: 'v24.22.0', app: '2.3.3',
  engine: undefined, engineError: 'no OpenCode v2 matching the requirement was found on the remote machine',
  engineCandidates: [{ path: '/home/user/.local/bin/opencode', raw: '1.18.32' }],
  actions: [
    'push OpenChamber 2.3.3 to ~/.ocrc/remote/openchamber/2.3.3 (per-version directories)',
    'install the pinned OpenCode 2.0.27 to ~/.ocrc/remote/engine/opencode',
  ],
  url: 'http://127.0.0.1:4610',
  egress: { mode: 'auto', relay: true, reason: 'the remote machine cannot reach the internet', probe: 'none' },
  provision: 'push' as const,
  tier: 'legacy',
  peerPort: 'closed' as const,
  auth: { sync: 'match' as const, at: 0 },
}

/** Key quick-pick candidates for the edit-alias scenario (the same shapes the
 *  panel tests use): one recently used key, one plain key, one ~/.ssh/config
 *  alias — ≤5 total, so the candidates render as the chip button group. */
const SSH_CANDIDATES = [
  { kind: 'key', value: 'C:/keys/demo_key', label: 'demo_key', hasPub: true, recent: true },
  { kind: 'key', value: 'C:/keys/demo_vm_ed25519', label: 'demo_vm_ed25519' },
  { kind: 'alias', value: 'demo-vm', label: 'demo-vm', hostName: '192.0.2.101', user: 'demo', identityFile: 'D:/keys/vm_demo_ed25519', identitiesOnly: true },
]

const request = async (_path: string, _method = 'GET', body?: unknown) => {
  const op = (body as { op?: string } | undefined)?.op
  const payload = op === 'list' ? { instances: [ROW] }
    : op === 'plan' ? PLAN
    : op === 'sshidentities' ? { candidates: SSH_CANDIDATES }
    : op === 'defaults' ? { instancePort: 2610, localPort: 4610 }
    : {}
  return { status: 200, body: JSON.stringify(payload) }
}
const host = { openUrl: async () => {}, writeClipboard: async () => {} } as never

createRoot(document.getElementById('root')!).render(<RemoteInstance request={request} host={host} />)

// Click targets come from both wordlists (the panel's locale follows the
// host; in this detached preview it follows the browser) — the driver never
// embeds CJK literals, keeping the tree inside the hygiene baseline.
const labels = (pick: (w: typeof en | typeof zhCN) => string): string[] => [pick(en), pick(zhCN)]

const buttonByText = (texts: string[]): HTMLElement | null => {
  for (const t of texts) {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.includes(t))
    if (b) return b
  }
  return null
}

const click = (el: HTMLElement | null) => { el?.click() }

const scenario = new URLSearchParams(location.search).get('scenario') ?? ''
const theme = new URLSearchParams(location.search).get('theme') ?? ''
if (theme === 'dark') {
  document.documentElement.dataset.previewTheme = 'dark'
  // The SDK's own themed vars (--oc-sdk-float / --oc-sdk-float-edge …) key off
  // data-oc-theme; without it the dark preview would render the light float
  // shadow/edge on the popup layer.
  document.documentElement.dataset.ocTheme = 'dark'
}

if (scenario === 'remove-modal') {
  // "···" menu → Remove server → the alert dialog opens.
  setTimeout(() => {
    click(buttonByText(labels((w) => w.moreLabel)))
    setTimeout(() => {
      click(buttonByText(labels((w) => w.removeServer)))
      document.documentElement.dataset.previewReady = 'remove-modal'
    }, 250)
  }, 500)
}

if (scenario === 'upgrade-modal') {
  // Check (plan) first so the upgrade item exists, then "···" menu → upgrade
  // (the item carries the target version in its label in both locales).
  setTimeout(() => {
    click(buttonByText(labels((w) => w.checkAndInstall)))
    setTimeout(() => {
      click(buttonByText(labels((w) => w.moreLabel)))
      setTimeout(() => {
        click(buttonByText(['2.11.0']))
        document.documentElement.dataset.previewReady = 'upgrade-modal'
      }, 250)
    }, 900)
  }, 500)
}

if (scenario === 'edit-alias') {
  // Edit form → key quick-pick: press the alias candidate chip so the
  // alias-in-force marker (0.27.3) is the state under inspection — the path
  // input stays empty by design, the marker line names the alias.
  setTimeout(() => {
    click(buttonByText(labels((w) => w.moreLabel)))
    setTimeout(() => {
      click(buttonByText(labels((w) => w.editLabel)))
      setTimeout(() => {
        click(buttonByText(['demo-vm']))
        document.documentElement.dataset.previewReady = 'edit-alias'
      }, 400)
    }, 250)
  }, 500)
}
