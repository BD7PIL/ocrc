import type { HostTheme } from '@openchamber/sdk'

/**
 * 预览用场景：面板与状态区在几种真实状态下长什么样。
 *
 * 这些形状和 `RemoteInstance.test.tsx` 里的一致——预览不是另造一套数据，
 * 否则"看着没问题"就只是预览没问题。
 */

export interface PreviewRow {
  id: string
  host: string
  user?: string
  port: number
  instancePort: number
  localPort: number
  appVersion: string
  name?: string
  enabled: boolean
  reconnect?: boolean
  restoreOnStart?: boolean
  sshAuth?: 'key' | 'password'
  provision?: 'push' | 'reuse'
  egress?: 'auto' | 'relay' | 'direct'
  bind?: 'loopback' | 'lan'
  /** 最近一次实测：observed.app 在 → 冷识别的「此前在线」提示（0.11）。 */
  observed?: { app?: string; at?: number }
  status: Record<string, unknown> | null
}

const base = {
  port: 22, appVersion: '2.3.3', enabled: true, reconnect: true, restoreOnStart: true,
  sshAuth: 'key' as const, provision: 'push' as const, egress: 'auto' as const,
}

export const ONLINE: PreviewRow = {
  ...base,
  id: 'user@192.0.2.10', host: '192.0.2.10', user: 'user', name: 'EL7 box',
  instancePort: 2610, localPort: 4610,
  status: {
    state: 'online', app: '2.3.3', url: 'http://127.0.0.1:4610',
    engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
    runtime: 'v24.22.0',
    proxy: { enabled: true, localPort: 4711, remotePort: 2711 },
    egress: { mode: 'auto', relay: true, reason: '远程机器出不了网', probe: 'none', cached: true },
    inspected: { uname: 'Linux x86_64', glibc: '2.17' },
    detail: '远程实例已就绪（转发由桌面应用持有）',
  },
}

export const STOPPED: PreviewRow = {
  ...base,
  provision: 'reuse' as const,
  // 终审R7#8：detail 说「已关闭自动重连」——记录本身也必须 reconnect:false，不能矛盾。
  reconnect: false,
  id: 'ubuntu@100.100.69.3', host: '100.100.69.3', user: 'ubuntu', name: 'Ubuntu 26.04',
  instancePort: 2612, localPort: 4612,
  status: {
    state: 'offline', app: '2.3.3', url: 'http://127.0.0.1:4612',
    engine: { path: '/home/ubuntu/.ocrc/remote/engine/opencode', version: '2.0.27' },
    runtime: 'v24.22.0',
    egress: { mode: 'auto', relay: false, reason: '远程机器自己能出网', probe: 'direct', cached: true },
    detail: '远程实例没有响应——已关闭「自动重连」，不会自动重启',
  },
}

export const FRESH: PreviewRow = {
  ...base,
  provision: 'reuse' as const,
  id: 'root@10.0.0.5', host: '10.0.0.5', user: 'root', name: '新机器',
  instancePort: 2614, localPort: 4614,
  status: { state: 'unknown', url: 'http://127.0.0.1:4614', detail: '还没有检查过这台机器' },
}

/** 状态区状态词变体（audit 50，H5§6.2#14）：已停用（enabled=false）与启动中
 *  （starting，job 在跑）——instance-labels.ts 的 STATE 表里这两个词此前
 *  从未有任何 audit 场景画出来。 */
export const DISABLED: PreviewRow = {
  ...STOPPED,
  id: 'ops@10.0.0.9', host: '10.0.0.9', user: 'ops', name: '维护窗机器', enabled: false,
  status: {
    state: 'disabled', app: '2.3.3', url: 'http://127.0.0.1:4619',
    detail: '已停用——面板与状态区不再自动处理它',
  },
}
export const STARTING: PreviewRow = {
  ...STOPPED,
  id: 'root@10.0.0.8', host: '10.0.0.8', user: 'root', name: '启动中机器',
  status: {
    state: 'starting', app: '2.3.3', url: 'http://127.0.0.1:4618',
    detail: '正在启动——稍等片刻，状态会自动更新',
  },
}

/** planok 干净推送档的服务器记录（push 档与 FRESH 的 reuse 记录分开——终审R5#8）。 */
export const FRESH_PUSH: PreviewRow = { ...FRESH, provision: 'push' as const }

export const SCENARIOS: Record<string, PreviewRow[]> = {
  empty: [],
  one: [ONLINE],
  two: [ONLINE, STOPPED],
  mixed: [ONLINE, STOPPED, FRESH],
  fresh: [FRESH],
  /** 升级发现：已停机器 + 渠道有 2.5.0（defaults 由 sdk-shim 注入 latestPack）。 */
  upgrade: [STOPPED],
  /** 凭据漂移：status.auth = drift → 「凭据不一致」徽章 + 修法 hint（2026-10-24）。 */
  authdrift: [{
    ...STOPPED,
    status: {
      ...STOPPED.status,
      auth: { sync: 'drift' as const, reason: '远程机器是旧凭据（本机 auth.json 在上次同步后改过）', at: Date.parse('2026-10-24T21:30:00+08:00') },
    },
  }],
  /** 冷状态识别（0.11）：service 重启后未检查，但 observed 有实测——
   *  提示说「此前在线——启动会复用不重启」，不再吓人地说「下一步：启动」。 */
  cold: [{
    ...STOPPED,
    observed: { app: '2.3.3', at: Date.parse('2026-10-24T20:12:00+08:00') },
    status: {
      ...STOPPED.status,
      state: 'unknown',
      detail: '还没有检查过（控制端重启后状态会重置；自动重新探测后会更新）',
    },
  }],
  /** 访问范围 bind=lan（0.11.1）：表单 select + 详情/检查卡把暴露面连对端 IP 说清。 */
  bindlan: [{
    ...ONLINE,
    bind: 'lan' as const,
  }],
  /** LAN 配对成套（0.11.2）：同 bindlan 的记录；laninfo/pairlink 应答在 sdk-shim。 */
  lanpair: [{
    ...ONLINE,
    bind: 'lan' as const,
  }],
  /** ── H7 U4③：H5§6.2 缺口场景 ────────────────────────────────────────────── */
  /** LAN 端口收尾（audit 38/39，H5§6.2#1）：bind=lan 记录编辑改回 loopback →
   *  0.11.3 的收尾卡（整卡此前无任何场景入镜）。lanclose/patch 应答在 sdk-shim。 */
  lanclose: [{ ...ONLINE, bind: 'lan' as const }],
  /** 防火墙 backend 变体（audit 40，H5§6.2#3）：ufw + 已放行 + 免密——35 号
   *  只有 firewalld+closed+needed 一档。 */
  lanufw: [{ ...ONLINE, bind: 'lan' as const }],
  /** 防火墙 backend 变体（audit 41，H5§6.2#3）：none（未识别）+ 端口状态未知。 */
  lannone: [{ ...ONLINE, bind: 'lan' as const }],
  /** 配对失败（audit 42，H5§6.2#2）：已停止记录（STOPPED）+ pairlink ok:false →
   *  「没拿到链接」横幅；失败文案说「实例没在跑」，记录与画面一致（终审R9#5）。 */
  pairfail: [STOPPED],
  /** plan 降级分支（audit 43，H5§6.2#5）：连不上远程机器（reachable:false + sshError +
   *  空 actions，与 core `!env` 早退同形；没有 provision/latestPack/auth 字段）。
   *  应答在 sdk-shim（opRoutes 的 plan 是可达档）。 */
  plandegraded: [FRESH],
  /** plan 干净档（评审二轮，audit 13）：无 FAIL 行 → 安装键可点，才拍得到
   *  「安装到远程机器 → 确认安装」的确认态（fresh 档的 plan 带 FAIL 行，13 号
   *  此前第二步点在 FAIL 闸禁用键上，13 与 12 拍成同一张图）。应答在 sdk-shim。 */
  planok: [FRESH_PUSH],
  /** 复用档干净 plan（终审R7#6，audit 55）：不写远程机器 → 确认行是「确认检查」。
   *  应答在 sdk-shim（覆盖 opRoutes 的 reuse FAIL 档）。 */
  reuseok: [FRESH],
  /** 启动缺备件同意卡（audit 56，0ec0540c 面板补齐）：push 档已装记录、up 回
   *  needsConsent（零写入）→「将推送的组件」清单 +「先备货再启动」。needsConsent
   *  只在 push 档出现（复用档不推送），所以记录的 provision 覆写为 push。
   *  应答在 sdk-shim。 */
  upconsent: [{ ...STOPPED, provision: 'push' as const }],
  /** 远程机器日志失败（audit 44，H5§6.2#4）：peerlog ok:false + 控制端日志空 →
   *  失败横幅与「（空）」占位。 */
  logpeerfail: [ONLINE],
  /** 头部「刷新」点击（audit 46，H5§6.2#12）：第二次 list 起 1.5s 慢应答——
   *  默认应答太快，按钮 loading 一闪而过拍不到。 */
  refresh: [ONLINE],
  /** 状态区独立卡态（audit 50，H5§6.2#14）：enabled=false「已停用」与 starting
   *  「启动中」——此前这两个状态词从未入镜。 */
  states: [DISABLED, STARTING],
}

export const rows = (scenario: string): PreviewRow[] =>
  scenario === 'upfail' ? [STOPPED]
    : scenario === 'pw' ? [{ ...STOPPED, sshAuth: 'password' as const, provision: 'reuse' as const }]
      : SCENARIOS[scenario] ?? []

/**
 * 每个 op 的固定应答——**没有这些，面板里那些卡片根本打不开**，
 * 而"看过每个组件"要求它们都能打开。
 */
export const opRoutes = () => ({
  'POST /remote-instance#defaults': {
    body: { localPort: 4614, instancePort: 2610, appVersion: '2.3.3', enginePin: '2.0.27', nodeRuntime: '24.22.0', taken: [4610, 4612] },
  },
  'POST /remote-instance#plan': {
    body: {
      reachable: true,
      // 终审R8#9：FRESH 记录是 root@10.0.0.5（instancePort 2614 / localPort 4614）——
      // 默认 plan 的 HOME/候选路径/端口/动作必须取自同一记录，不再混用 2610/4610 与
      // /home/user（12/53 与 49 的实拍曾同屏矛盾）。
      inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/root' },
      runtime: 'v24.22.0',
      app: '2.3.3',
      // 终审R7#9：候选非空 → pickV2Engine 走第二分支（不再手写无候选文案）；文案与
      // core engineErrorLine/provisionActions 同形（复用档只留这条 FAIL，不承诺推送安装）。
      engineError: '远程机器上的 OpenCode 版本都不符合要求（需要 v2，且 ≥ 2.0.20）：/root/.local/bin/opencode → 1.18.32；/usr/local/bin/opencode → （版本未知）',
      engineCandidates: [
        { path: '/root/.local/bin/opencode', raw: '1.18.32' },
        { path: '/usr/local/bin/opencode', raw: '（版本未知）' },
      ],
      actions: [
        // FAIL 行只在 reuse 档出现（provisionActions 契约：push 档不产 FAIL 行）——
        // 12 号要展示真实可达的 FAIL 闸，夹具必须是 reuse 档 + 引擎 FAIL（终审R2#5）。
        // 终审R6#9：补 runtime（运行时在位，reuse 不会产 FAIL 运行时缺失）——与 core
        // provisionActions 同形，缺失的只有 OpenCode v2。
        // 终审R7#5：复用档不写远程机器，不追加「启动实例前先装 OpenCode」推送步骤。
        '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
        'FAIL 远程机器上的 OpenCode 版本都不符合要求（需要 v2，且 ≥ 2.0.20）：/root/.local/bin/opencode → 1.18.32；/usr/local/bin/opencode → （版本未知）',
        '建转发：本机 127.0.0.1:4614 → 远程机器 127.0.0.1:2614（打开 http://127.0.0.1:4614）',
        '联网方式：经本机转发（远程机器出不了网）',
        '注意：实例端口 2614 在远程机器已被占用——换个实例端口，或确认那是上一次的实例（启动会复用）',
      ],
      url: 'http://127.0.0.1:4614',
      egress: { mode: 'auto', relay: true, reason: '远程机器出不了网', probe: 'none' },
      provision: 'reuse',
      tier: 'legacy-glibc217',
      peerPort: 'open',
      auth: { sync: 'match', at: Date.parse('2026-12-22T10:00:00+08:00') },
      // 终审R7#9：记录未启动/未检查 → probeThroughForward 失败，core 必不返回 liveApp；
      // 不再在「未检查/已停止」卡上显示「正在跑的实例自报 2.5.1」。
      latestPack: { version: '2.5.0' },
    },
  },
  'POST /remote-instance#pairlink': {
    body: {
      ok: true,
      detail: '配对链接已生成（远程实例在跑）',
      link: 'openchamber://connect?v=2&p=eyJ2IjoyLCJyZWxheSI6IndzczovL3JlbGF5Lm9wZW5jaGFtYmVyLmRldiIsImtleSI6Ik1IUU5aSUxFT2EzWU1KcUcifQ',
      expiresAt: '2026-10-18T12:34:56Z',
      url: 'http://127.0.0.1:4610',
    },
  },
  'POST /remote-instance#logs': {
    body: {
      lines: [
        '[2026-10-18T10:01:02Z] forward: ssh -N -L 127.0.0.1:4610:127.0.0.1:2610 -R 127.0.0.1:2711:127.0.0.1:4711 user@192.0.2.10',
        '[2026-10-18T10:01:03Z] forward: connected',
        '[2026-10-18T10:01:05Z] relay: listening on 127.0.0.1:4711',
        '[2026-10-18T10:01:06Z] probe: GET http://127.0.0.1:4610/api/system/info → 200 (OpenChamber 2.3.3)',
        '[2026-10-18T10:01:06Z] instance user@192.0.2.10: online',
      ],
    },
  },
  'POST /remote-instance#peerlog': {
    body: {
      ok: true,
      instance: [
        '2026-10-18T10:01:04Z serve: listening 127.0.0.1:2610',
        '2026-10-18T10:01:04Z engine: /home/user/.ocrc/remote/engine/opencode (2.0.27)',
      ],
      app: [
        '2026-10-18T10:01:05Z OpenChamber 2.3.3 started on 127.0.0.1:2610',
        '2026-10-18T10:01:07Z provider: 13 configured, 1 builtin',
      ],
      paths: { instance: '/home/user/.ocrc/remote/instance.log', app: '/home/user/.config/openchamber/logs/openchamber-2610.log' },
    },
  },
  'POST /remote-instance#uipassword': {
    body: { uiPassword: 'b3qGkbFTm3CuiGdVcKIBMu43', url: 'http://127.0.0.1:4610' },
  },
  'POST /remote-instance#configdiff': {
    body: {
      localDir: 'C:/Users/u/.config/opencode',
      add: ['skill/new-skill/SKILL.md', 'skill/new-skill/scripts/run.sh', 'agents/reviewer.md',
        // 视觉返工批（双语验证）：超长 Latin 路径——树行/区头必须折行不截断不溢出。
        'skills/a-very-long-directory-segment-for-wrap-check/another-deep-level/an-extremely-long-ascii-file-name-that-must-wrap.md'],
      change: ['command/relay.md', 'agents/x/deep/a.md', 'agents/x/deep/a-quite-long-ascii-changed-file-name-for-wrap-check.md'],
      same: ['skill/existing.md', 'command/keep.md'],
      peerOnly: ['agent/old-agent/SKILL.md', 'command/tokenscope.md'],
      unknown: ['skill/中文目录名/「全角括号」文件名.md'],
      auth: { local: true, peer: false },
      ignore: { patterns: ['**/__pycache__/', 'agents/a-very-long-ignored-directory-name-for-chip-wrap-check/'], filtered: 3 },
      plan: {
        basename: 'opencode.jsonc',
        configChanged: true,
        files: ['opencode.jsonc', 'skill/new-skill/SKILL.md', 'agents/reviewer.md'],
        deletes: [],
        keyDeletes: { requested: [], removed: [] },
        keyDeleteCandidates: [{ collection: 'provider', key: 'acc-provider' }, { collection: 'mcp.servers', key: 'acc' }],
        droppedManagedKeys: ['plugin'],
        secretsReplaced: [{ path: 'mcp.servers.acc.environment.ACC_TOKEN', env: 'ACC_TOKEN' }],
        baseUrlRewrites: [],
        shadowed: ['provider.acc.baseURL'],
        // 终审R8#8：与 core planConfigSync 的 notes 输出逐字同形（顺序也同）。
        notes: [
          '远程机器的 v1 plugin 键由它自己的 OpenChamber 管理，原样保留',
          '远程机器独有的 2 个文件不会被动（要删得显式勾选）',
          '远程机器独有、本地没有的配置项不会被动（要删得显式勾选）：provider:acc-provider、mcp.servers:acc',
        ],
      },
    },
  },
  'POST /remote-instance#syncconfig': {
    body: { ok: true, detail: '同步 4 个文件；旧文件已先备份' },
  },
  'POST /remote-instance#pullfiles': {
    body: { ok: true, detail: '拉回 2 个文件（约 12KB），1 个本机旧件快照在 ~/.ocrc/pull-backup-2026-10-24/', pulled: ['command/relay.md'], backedUp: ['agents/x/deep/a.md'] },
  },
  'POST /remote-instance#ignoreadd': {
    body: { ignorePaths: ['**/__pycache__/', 'agents/x/'] },
  },
  'POST /remote-instance#ignoreremove': {
    body: { ignorePaths: ['**/__pycache__/'] },
  },
  'POST /remote-instance#syncauth': {
    body: { ok: true, detail: 'auth.json 已写到远程机器 0600（旧文件已先备份）' },
  },
  'POST /remote-instance#up': { body: { ok: true, detail: '远程实例在线（OpenChamber 2.3.3）' } },
  'POST /remote-instance#down': { body: { ok: true, detail: '已停' } },
  'POST /remote-instance#url': { body: { url: 'http://127.0.0.1:4610', online: true } },
})

/** 宿主主题：浅色/深色两套，和 app 里的观感对齐（`?theme=light|dark`）。 */
const LIGHT: HostTheme = {
  mode: 'light',
  tokens: {
    background: '#ffffff', elevated: '#ffffff', foreground: '#1b1b1f', muted: '#6a6a74',
    subtle: '#ececef', border: '#e2e2e6', hover: '#f4f4f6', selection: '#fde8d5',
    focus: '#e2761f', primary: '#e2761f', mutedSurface: '#f4f4f6', elevatedForeground: '#1b1b1f',
    active: '#e8e8ec', selectionForeground: '#8a4a10', primaryForeground: '#ffffff',
    primaryText: '#b35c12', successText: '#1a7f4b', warningText: '#8a6100', errorText: '#c0392b',
    infoText: '#1f5fa8', success: '#1a7f4b', warning: '#b8860b', error: '#c0392b', info: '#2f6fb8',
    font: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
    mono: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    radius: '9px',
  },
}

const DARK: HostTheme = {
  mode: 'dark',
  tokens: {
    background: '#0e0e10', elevated: '#1c1c1f', foreground: '#e8e8e8', muted: '#9a9aa0',
    subtle: '#2a2a2e', border: '#33333a', hover: '#26262b', selection: '#3a2a1c',
    focus: '#fb8b3c', primary: '#fb8b3c', mutedSurface: '#16161a', elevatedForeground: '#e8e8e8',
    active: '#2f2f35', selectionForeground: '#fb8b3c', primaryForeground: '#211307',
    primaryText: '#fb8b3c', successText: '#6ee7a0', warningText: '#ffd479', errorText: '#f97066',
    infoText: '#8ab4ff', success: '#6ee7a0', warning: '#ffd479', error: '#f97066', info: '#8ab4ff',
    font: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
    mono: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    radius: '9px',
  },
}

export const theme = (name: string | null): HostTheme => (name === 'dark' ? DARK : LIGHT)
