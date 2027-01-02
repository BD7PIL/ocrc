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

/** Add-form fixtures (the ssh auto-fill preview batch): what the service's
 *  sshidentities op returns on a control machine with several ~/.ssh/config
 *  hosts. Hosts use RFC 5737 documentation ranges; 10.255.0.x is the repo's
 *  reserved synthetic private segment (hygiene: no real RFC1918 addresses).
 *  The default/picked/empty scenarios serve the first 6 candidates (list
 *  rendering past the 5-candidate threshold, below the 8-candidate filter
 *  threshold); the filter scenario serves the full 10 so the filter input
 *  and a typed mid-state render. */
const ADDFORM_SSH_CANDIDATES = [
  { kind: 'alias', value: 'V93000VM', label: 'V93000VM', hostName: '198.51.100.10', user: 'demo', identityFile: 'C:/Users/demo/.ssh/v93000vm_ed25519', identitiesOnly: true },
  { kind: 'alias', value: 'TE-Cloud', label: 'TE-Cloud', hostName: '198.51.100.10', user: 'ecs-user', port: 2222, identityFile: 'C:/Users/demo/.ssh/te_cloud_ecdsa', identitiesOnly: true },
  { kind: 'alias', value: 'Hicellux-NAS', label: 'Hicellux-NAS', hostName: '10.255.0.20', user: 'admin', identityFile: 'C:/Users/demo/.ssh/nas_ed25519' },
  { kind: 'key', value: 'C:/Users/demo/.ssh/id_ed25519', label: 'id_ed25519', hasPub: true, recent: true },
  { kind: 'key', value: 'C:/Users/demo/.ssh/id_rsa', label: 'id_rsa', hasPub: true },
  { kind: 'alias', value: 'docs-mirror', label: 'docs-mirror', hostName: '192.0.2.88', user: 'mirror' },
  { kind: 'alias', value: 'backup-vault', label: 'backup-vault', hostName: '198.51.100.77', user: 'root', port: 22022, identityFile: 'C:/Users/demo/.ssh/vault_ed25519', identitiesOnly: true },
  { kind: 'alias', value: 'gpu-box', label: 'gpu-box', hostName: '10.255.0.41', user: 'ops', identityFile: 'C:/Users/demo/.ssh/gpu_ed25519' },
  { kind: 'alias', value: 'legacy-pi', label: 'legacy-pi', hostName: '10.255.0.61', user: 'pi', identityFile: 'C:/Users/demo/.ssh/pi_rsa' },
  { kind: 'alias', value: 'staging-relay', label: 'staging-relay', hostName: '192.0.2.151', user: 'demo', identityFile: 'C:/Users/demo/.ssh/relay_ed25519' },
]

/** The lazy `ssh -G` answer for the add-form-picked scenario's probe: it
 *  refines the linked host/user/port fields while the alias stays dialing
 *  (port 22 is carried on purpose — ssh's default is a true refinement
 *  answer, and the field already shows 22). */
const ADDFORM_RESOLVE: Record<string, { alias: string; source: 'ssh-g' | 'static'; host?: string; port?: number; user?: string }> = {
  V93000VM: { alias: 'V93000VM', source: 'ssh-g', host: '198.51.100.10', port: 22, user: 'demo' },
}

/** The fake apply job's step list for the apply-progress scenarios: running =
 *  engine mid-install (2/4 done — probe and runtime finished, app waiting);
 *  the done scenario lands done on its second poll (screenshots must catch
 *  the full console before the 3s chip collapse). Shapes match what the real
 *  service seeds and flips (the ops test pins that). */
let applyJobPolls = 0
const applyStepsRunning = { mode: 'push' as const, items: [
  { key: 'probe', state: 'done' as const },
  { key: 'runtime', state: 'done' as const },
  { key: 'engine', state: 'active' as const },
  { key: 'app', state: 'pending' as const },
] }
const applyStepsDone = { mode: 'push' as const, items: applyStepsRunning.items.map((s) => ({ ...s, state: 'done' as const })) }
const applyJobReply = (landsDone: boolean) => {
  applyJobPolls += 1
  if (!landsDone || applyJobPolls <= 1) {
    return { job: { state: 'running', steps: applyStepsRunning }, logTail: ['pushing engine 2.6.4'] }
  }
  return { job: { state: 'done', result: { ok: true, detail: 'runtime: pushed; OpenCode: pushed 2.6.4; OpenChamber: pushed 2.11.0' }, steps: applyStepsDone }, logTail: ['install complete'] }
}

/** Extensions fixture: one installed (resource-monitor), one version-differs
 *  (prompt-palette), plus the control-side ocrc panel extension absent on the
 *  remote (default unchecked). Card shows "3 local extensions, 2 installed on
 *  the remote" and destructive dry-run covers multiple items. */
const EXT_LIST = {
  ok: true,
  notes: [],
  entries: [
    {
      id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', source: 'git',
      path: '/home/demo/.config/openchamber/extensions/resource-monitor', grants: ['service'], defaultSelected: true,
      remote: {
        id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', enabled: true,
        path: '/home/demo/.ocrc/extensions/resource-monitor',
        capabilities: { requested: ['service'], granted: ['service'] },
      },
      remoteGrants: ['service'], disabled: false, state: 'installed',
    },
    {
      id: 'prompt-palette', name: 'Prompt Palette', version: '0.9.2', source: 'git',
      path: '/home/demo/.config/openchamber/extensions/prompt-palette', grants: ['ui'], defaultSelected: true,
      remote: {
        id: 'prompt-palette', name: 'Prompt Palette', version: '0.8.0', enabled: true,
        path: '/home/demo/.ocrc/extensions/prompt-palette',
        capabilities: { requested: ['ui'], granted: [] },
      },
      remoteGrants: [], disabled: false, state: 'differs',
    },
    {
      id: 'ocrc', name: 'OCRC', version: '0.27.8', source: 'git',
      path: '/home/demo/.config/openchamber/extensions/ocrc', grants: ['service'], defaultSelected: false,
      remoteGrants: [], disabled: false, state: 'absent',
    },
  ],
}

const EXT_SYNC = {
  ok: true,
  detail: 'sync-extensions: 2 installed, 1 unchanged',
  notes: [],
  results: [
    { id: 'resource-monitor', version: '1.6.0', action: 'unchanged' },
    { id: 'prompt-palette', version: '0.9.2', action: 'updated', detail: 'would update 0.8.0 -> 0.9.2' },
    { id: 'ocrc', version: '0.27.8', action: 'installed' },
  ],
}

const EXT_SYNC_DRY_RUN = {
  ok: true,
  detail: 'dry run: 1 unchanged, 2 would install/update',
  notes: [],
  results: [
    { id: 'resource-monitor', version: '1.6.0', action: 'unchanged' },
    { id: 'prompt-palette', version: '0.9.2', action: 'updated', detail: 'would update 0.8.0 -> 0.9.2' },
    { id: 'ocrc', version: '0.27.8', action: 'installed', detail: 'would install v0.27.8' },
  ],
}

/** Config diff fixture covering add, change, peerOnly, key deletions,
 *  ignore rules, sync entries/scope, credentials, and configChanged plan. */
const CONFIG_DIFF = {
  localDir: '/home/demo/.config/opencode',
  add: ['skills/review-helper/SKILL.md', 'agents/reviewer.md'],
  change: ['opencode.json', 'skills/deploy-check/SKILL.md'],
  same: ['AGENTS.md', 'commands/release.md'],
  peerOnly: ['agents/legacy-helper.md', 'skills/old-playbook/check.md'],
  unknown: [],
  auth: { local: true, peer: false },
  ignore: { patterns: ['**/__pycache__/', '**/node_modules/**'], filtered: 3 },
  syncEntries: ['opencode.json', 'skills', 'agents', 'commands', 'plugins'],
  syncScope: { plugins: 'skip' },
  plan: {
    basename: 'opencode.json',
    configChanged: true,
    files: ['opencode.json', 'skills/review-helper/SKILL.md', 'agents/reviewer.md'],
    deletes: [],
    keyDeletes: { requested: [], removed: [] },
    keyDeleteCandidates: [{ collection: 'mcp', key: 'stale-local-bridge' }],
    managedPlugins: [],
    droppedManagedKeys: [],
    secretsReplaced: [],
    baseUrlRewrites: [],
    shadowed: ['model'],
    notes: ['Remote config is merged cleanly; provider credentials remain on the controller.'],
  },
}

/** Preferences fixture: settings merged (counts), preferences changed,
 *  routing and plugin-switches new on the remote. */
const PREFS_INFO = {
  ok: true,
  notes: [],
  files: [
    { file: 'settings.json', local: true, remote: true, state: 'merged', detail: 'changed 41, added 0, keptRemote 3', settings: { changed: 41, added: 0, keptRemote: 3 } },
    { file: 'preferences.json', local: true, remote: true, state: 'changed' },
    { file: 'routing.json', local: true, remote: false, state: 'new' },
    { file: 'plugin-switches.json', local: true, remote: false, state: 'new' },
  ],
}

const PREFS_SYNC_DRY_RUN = {
  ok: true,
  detail: 'dry run',
  wrote: [],
  notes: [],
  plan: PREFS_INFO.files,
}

const PREFS_SYNC = {
  ok: true,
  detail: 'synced 4 file(s): settings.json, preferences.json, routing.json, plugin-switches.json; backup: /home/demo/.ocrc/backups/openchamber-prefs/2026-12-28T20-00-00-000Z',
  wrote: ['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'],
  backup: '/home/demo/.ocrc/backups/openchamber-prefs/2026-12-28T20-00-00-000Z',
  notes: [],
}

const request = async (_path: string, _method = 'GET', body?: unknown) => {
  const req = body as { op?: string; resolve?: string; payload?: { dryRun?: boolean } } | undefined
  const op = req?.op
  const resolve = req?.resolve
  const dryRun = req?.payload?.dryRun === true
  const applyScenario = scenario === 'apply-progress' || scenario === 'apply-progress-done'
  const engineOnlyScenario = scenario === 'upgrade-engine-modal'
  // The apply-progress scenarios need the never-installed card (the primary
  // button is "check & install" only on a machine without our engine); the
  // engine-only scenario keeps OpenChamber on channel latest while OpenCode lags;
  // the other scenarios keep the installed online row with both trailing.
  const row = applyScenario
    ? { ...ROW, status: { state: 'unknown', url: 'http://127.0.0.1:4610', detail: 'never checked yet' } }
    : engineOnlyScenario
      ? {
          ...ROW,
          appVersion: '2.11.0',
          status: { ...ROW.status, app: '2.11.0', engine: { ...ROW.status.engine, version: '2.0.27' } },
        }
      : ROW
  const payload = op === 'list' ? { instances: [row] }
    : op === 'plan' ? PLAN
    : op === 'sshidentities' && addFormScenario
      ? (resolve
          ? { resolution: ADDFORM_RESOLVE[resolve] }
          : {
              candidates: scenario === 'add-form-filter' ? ADDFORM_SSH_CANDIDATES
                : scenario === 'add-form-empty' ? [] : ADDFORM_SSH_CANDIDATES.slice(0, 6),
            })
      : op === 'sshidentities' ? { candidates: SSH_CANDIDATES }
    // latestPack + engineLatest are injected (the same shapes the ops tests inject).
    : op === 'defaults' ? { instancePort: 2610, localPort: 4610, latestPack: { version: '2.11.0' }, engineLatest: { version: '2.7.0' } }
    : op === 'configdiff' ? CONFIG_DIFF
    : op === 'apply' ? { jobId: 'job-apply-preview' }
    : op === 'job' && applyScenario ? applyJobReply(scenario === 'apply-progress-done')
    : op === 'extlist' ? EXT_LIST
    : op === 'extsync' ? (dryRun ? EXT_SYNC_DRY_RUN : EXT_SYNC)
    : op === 'prefsinfo' ? PREFS_INFO
    : op === 'prefssync' ? (dryRun ? PREFS_SYNC_DRY_RUN : PREFS_SYNC)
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

const buttonInTestId = (testId: string, texts: string[]): HTMLElement | null => {
  const container = document.querySelector(`[data-testid="${testId}"]`)
  if (!container) return null
  for (const t of texts) {
    const b = [...container.querySelectorAll('button')].find((x) => x.textContent?.includes(t))
    if (b) return b
  }
  return null
}

const click = (el: HTMLElement | null) => { el?.click() }

const scenario = new URLSearchParams(location.search).get('scenario') ?? ''
const theme = new URLSearchParams(location.search).get('theme') ?? ''
const addFormScenario = scenario === 'add-form-default' || scenario === 'add-form-picked'
  || scenario === 'add-form-filter' || scenario === 'add-form-empty'
if (theme === 'dark') {
  document.documentElement.dataset.previewTheme = 'dark'
  // The SDK's own themed vars (--oc-sdk-float / --oc-sdk-float-edge …) key off
  // data-oc-theme; without it the dark preview would render the light float
  // shadow/edge on the popup layer.
  document.documentElement.dataset.ocTheme = 'dark'
}

if (scenario === 'plain' || scenario === '') {
  setTimeout(() => {
    document.documentElement.dataset.previewReady = scenario || 'plain'
  }, 300)
}

if (scenario === 'upgrade-details') {
  setTimeout(() => {
    click(buttonByText(labels((w) => w.detailsTitle)))
    setTimeout(() => {
      document.documentElement.dataset.previewReady = 'upgrade-details'
    }, 250)
  }, 400)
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
  // Expand Details, then press the in-row OpenChamber Upgrade button.
  setTimeout(() => {
    click(buttonByText(labels((w) => w.detailsTitle)))
    setTimeout(() => {
      const exact = labels((w) => w.upgradeAction)
      const btn = [...document.querySelectorAll('button')].find((x) => exact.includes(x.textContent?.trim() ?? ''))
        ?? buttonByText(['2.11.0'])
      click(btn ?? null)
      document.documentElement.dataset.previewReady = 'upgrade-modal'
    }, 250)
  }, 400)
}

if (scenario === 'upgrade-engine-modal') {
  // Expand Details on the engine-only row variant, then press "Upgrade OpenCode".
  setTimeout(() => {
    click(buttonByText(labels((w) => w.detailsTitle)))
    setTimeout(() => {
      click(buttonByText(labels((w) => w.upgradeEngineAction)))
      document.documentElement.dataset.previewReady = 'upgrade-engine-modal'
    }, 250)
  }, 400)
}

if (scenario === 'configdiff-dialog') {
  setTimeout(() => {
    click(buttonInTestId(`mgmt-row-config-${ROW.id}`, labels((w) => w.manageLabel)))
    setTimeout(() => {
      document.documentElement.dataset.previewReady = 'configdiff-dialog'
    }, 350)
  }, 400)
}

if (scenario === 'extensions-dialog' || scenario === 'extensions-dialog-armed') {
  setTimeout(() => {
    click(buttonInTestId(`mgmt-row-ext-${ROW.id}`, labels((w) => w.manageLabel)))
    setTimeout(() => {
      if (scenario === 'extensions-dialog-armed') {
        click(buttonByText(labels((w) => w.extSyncBtn(2))))
        setTimeout(() => {
          document.documentElement.dataset.previewReady = 'extensions-dialog-armed'
        }, 350)
      } else {
        document.documentElement.dataset.previewReady = 'extensions-dialog'
      }
    }, 350)
  }, 400)
}

if (scenario === 'prefs-dialog' || scenario === 'prefs-dialog-armed') {
  setTimeout(() => {
    click(buttonInTestId(`mgmt-row-prefs-${ROW.id}`, labels((w) => w.manageLabel)))
    setTimeout(() => {
      if (scenario === 'prefs-dialog-armed') {
        click(buttonByText(labels((w) => w.prefsSyncBtn(4))))
        setTimeout(() => {
          document.documentElement.dataset.previewReady = 'prefs-dialog-armed'
        }, 350)
      } else {
        document.documentElement.dataset.previewReady = 'prefs-dialog'
      }
    }, 350)
  }, 400)
}

if (scenario === 'edit-alias') {
  // Edit form → key quick-pick: press the alias candidate chip so the linked
  // chip is the state under inspection — the host/user/port/key-path fields
  // mirror what the alias dials, the chip names the alias.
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

if (scenario === 'apply-progress' || scenario === 'apply-progress-done') {
  // Install with live step progress (0.27.4): check → arm → confirm; the
  // fake service answers the apply op with a job whose polls carry the step
  // list (applyJobReply above) — running (engine installing) for the
  // progress shot, and for the completion shot the job lands done on the
  // second poll (screenshots must catch the full console before the 3s chip
  // collapse).
  setTimeout(() => {
    click(buttonByText(labels((w) => w.checkAndInstall)))
    setTimeout(() => {
      // The arm button's label carries the PLAN fixture's version (2.3.3).
      click(buttonByText(labels((w) => w.armInstallBtn('2.3.3'))))
      setTimeout(() => {
        click(buttonByText(labels((w) => w.confirmInstall)))
        document.documentElement.dataset.previewReady = scenario
      }, 400)
    }, 500)
  }, 500)
}

if (addFormScenario) {
  // Add-server form (the ssh auto-fill preview batch): open the form like a
  // user (the head button) and let the quick-pick enumeration land; then —
  // picked: select the V93000VM alias row so the linked chip + the four
  // prefilled fields (host/user/port/key path) are the state under
  // inspection (the -G answer refines them in place); filter: the
  // 10-candidate stub renders the filter input, type a host substring so a
  // filtered mid-state is visible (the match string is alias + user@host:port);
  // empty: the stub answers no candidates, the honest no-config line shows.
  setTimeout(() => {
    click(buttonByText(labels((w) => w.addServer)))
    setTimeout(() => {
      if (scenario === 'add-form-picked') {
        click(buttonByText(['V93000VM']))
        setTimeout(() => {
          document.documentElement.dataset.previewReady = scenario
        }, 300)
      } else if (scenario === 'add-form-filter') {
        const input = document.querySelector<HTMLInputElement>('input.oc-keyfilter')
        const setter = input
          ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          : undefined
        if (input && setter) {
          // React owns the input's value: write through the native setter and
          // re-dispatch input, otherwise the element text changes but the
          // controlled state (and the row filter) never moves.
          setter.call(input, '198.51.100')
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        setTimeout(() => {
          document.documentElement.dataset.previewReady = scenario
        }, 150)
      } else {
        document.documentElement.dataset.previewReady = scenario
      }
    }, 600)
  }, 500)
}
