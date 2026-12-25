import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GuestRequestMethod, GuestRequestResult } from '@openchamber/sdk'
import { phaseLabel } from '../shared/instance-labels.js'
import { RemoteInstance } from './RemoteInstance.js'

/**
 * 远程服务器卡片的「不撒谎」清单：
 *   · 每条事实只出现一次（地址不再既进标题又进第二行；网络不再同时进徽标、摘要、详情）；
 *   · 字段顺序固定，缺的写「未知」——两台机器不许显示成两个产品；
 *   · 主动作随状态推进（未安装 → 检查并安装；已停止 → 启动；在线 → 打开界面），
 *     每卡至多 3 枚实按钮（主动作 + 创建配对链接 + 日志）；「停止」「升级到 X」
 *     「检查更新」收进「···」菜单（H7 U3b⑤：产线安全向 / H6-20 风险不对称）；
 *   · 安装必须两步：先检查（只读）、再二次确认；
 *   · 移除服务器要二次确认；service 不可达时如实报，不装成空列表；
 *   · 表单与列表互斥（H7 U3b⑥/#18）：表单开着列表隐藏，编辑中点不到「启动」。
 */

type Call = { path: string; method: GuestRequestMethod; body: unknown }
/** handler 允许返回 Promise（个别用例要拖应答制造并发窗口）。 */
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

/** 字段区（D3 结构化 Row）按 lead 取整行文本——lead 是 .oc-sdk-row-lead 定宽标签。 */
const rowText = (lead: string): string =>
  screen.getAllByText(lead, { exact: true }).map((el) => el.closest('.oc-sdk-row')?.textContent ?? '').join('\n')

/** D1：详情改为 SubCard——标题行即开合（aria-expanded 在头行按钮上）。 */
const openDetails = async () => {
  await act(async () => { (screen.getByRole('button', { name: /^详情/ }) as HTMLButtonElement).click() })
}

const ROW = {
  id: 'user@192.0.2.10', host: '192.0.2.10', user: 'user', port: 22,
  instancePort: 2610, localPort: 4610, appVersion: '2.3.3', enabled: true, name: 'EL7 box',
  reconnect: true, restoreOnStart: true, hasUiPassword: true,
  sshAuth: 'key' as const, provision: 'push' as const, egress: 'auto' as const,
  status: {
    state: 'online', detail: '远端实例在线；隧道由桌面版持有', url: 'http://127.0.0.1:4610',
    app: '2.3.3',
    engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
    runtime: 'v24.22.0', proxy: { enabled: true, localPort: 4711, remotePort: 2711 },
    egress: { mode: 'auto', relay: true, reason: '远程机器出不了网', probe: 'none', cached: true },
  },
}

/** 没装过：探测不到 OpenCode，状态停在未检查。 */
const FRESH = {
  ...ROW, id: 'root@10.0.0.5', host: '10.0.0.5', user: 'root', name: '新机器',
  status: { state: 'unknown', url: 'http://127.0.0.1:4614', detail: '还没有检查过' },
}

/** 装过但停了。 */
const STOPPED = {
  ...ROW, id: 'ubuntu@100.100.69.3', host: '100.100.69.3', user: 'ubuntu', name: 'Ubuntu 26.04',
  status: { ...ROW.status, state: 'offline', app: '2.3.3', egress: { mode: 'auto', relay: false, reason: '远程机器自己能出网', cached: true } },
}

const DEFAULTS = {
  localPort: 4612, instancePort: 2610, appVersion: '2.3.3', enginePin: '2.0.27',
  nodeRuntime: '24.22.0', taken: [4610],
}

const PLAN = {
  reachable: true,
  inspected: { uname: 'Linux x86_64', glibc: '2.17', home: '/home/user' },
  runtime: 'v24.22.0', app: '2.3.3',
  engine: undefined, engineError: '远程机器上没有找到符合要求的 OpenCode v2',
  engineCandidates: [{ path: '/home/user/.local/bin/opencode', raw: '1.18.32' }],
  actions: ['推送锁定版本的 OpenCode 2.0.27 到 ~/.ocrc/remote/engine/opencode', '建转发'],
  url: 'http://127.0.0.1:4610',
  egress: { mode: 'auto', relay: true, reason: '远程机器出不了网', probe: 'none' },
  provision: 'push' as const,
  tier: 'legacy',
  peerPort: 'closed' as const,
  auth: { sync: 'match' as const, at: 0 },
}

/** 最小差异卡：无差异、无删除候选，供 syncauth 等动作测试复用。 */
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

describe('远程服务器卡片', () => {
  it('字段区固定行序：卡头 名称+状态徽章（+至多 1 行动徽章）；地址/版本/网络一行一事实；地址只出现一次', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.getByText('在线')).toBeTruthy()
    // 地址：只在字段区出现一次（它曾经既进标题又进第二行）
    expect(screen.getAllByText('user@192.0.2.10:22')).toHaveLength(1)
    expect(screen.getByText('密钥登录')).toBeTruthy()
    // 版本/网络一行一事实（Row 语法，D3 拆掉「·」分隔的插值串）
    expect(rowText('OpenChamber')).toContain('2.3.3')
    expect(rowText('OpenCode')).toContain('2.0.27')
    expect(rowText('网络')).toContain('经本机转发')
    // 在线不解释自己；详情默认收起
    expect(screen.queryByText(/隧道由桌面版持有/)).toBeNull()
    expect(screen.queryByText('/home/user/.ocrc/remote/engine/opencode')).toBeNull()
  })

  it('缺的字段写「未知」，不省字段（两台机器不许显示成两个产品）', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [FRESH] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('新机器')).toBeTruthy())
    expect(rowText('OpenChamber')).toContain('未知')
    expect(rowText('OpenCode')).toContain('未知')
    expect(rowText('网络')).toContain('未探测')
  })

  it('主动作随状态推进：未安装→检查并安装，已停止→启动，在线→打开界面；停止收进「···」菜单（U3b⑤）', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [FRESH, STOPPED, ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('新机器')).toBeTruthy())
    expect(screen.getByText('检查并安装')).toBeTruthy()
    expect(screen.getByText('启动')).toBeTruthy()
    expect(screen.getByText('打开界面')).toBeTruthy()
    // 没装过的机器不摆配对链接（它要求实例在跑）
    expect(screen.getAllByText('创建配对链接')).toHaveLength(2)
    // 日志保持直显（H3 规则 15：高频核心操作不进菜单）——装过的两台各一枚
    expect(screen.getAllByText('日志')).toHaveLength(2)
    // 「停止」不再是动作行按钮：产线安全向，收进「···」菜单（H7 U3b⑤）
    expect(screen.queryByText('停止')).toBeNull()
    await act(async () => { screen.getAllByText('更多')[2]!.click() })
    await waitFor(() => expect(screen.getByText('停止')).toBeTruthy())
  })

  it('安装两步：先检查（只读），再二次确认才 apply', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 200, body: { ok: true, detail: '已推送 2.3.3' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('检查并安装')).toBeTruthy())

    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.getByText(/1\.18\.32/)).toBeTruthy()
    expect(screen.getByText(/推送锁定版本的 OpenCode/)).toBeTruthy()
    // H7 U1⑧（H5§3.7#8）+ U3a①：plan 卡的凭据行是现测——行内标明来源，与列表缓存的徽章分开。
    expect(screen.getByText('与控制端一致')).toBeTruthy()
    expect(screen.getByText(/本次检查现测/)).toBeTruthy()
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'apply')).toHaveLength(0)

    await act(async () => { screen.getByText(/安装到远程机器/).click() })
    await waitFor(() => expect(screen.getByText('确认安装')).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'apply')).toHaveLength(0)

    await act(async () => { screen.getByText('确认安装').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(true))
    const apply = calls.find((c) => (c.body as { op?: string })?.op === 'apply')
    expect(apply?.body).toMatchObject({ id: FRESH.id, payload: { confirm: true } })
  })

  it('后台服务不可达时如实报，不装成空列表', async () => {
    const { request } = fakeRequest(() => ({ status: 502, body: { error: '后台服务不可达：connect ECONNREFUSED' } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(/后台服务不可达/)).toBeTruthy())
  })

  it('「···」菜单：触发器带展开态（aria-expanded），收状态项（停止）+ 低频项 + destructive 移除', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // 日志保持直显（H7 U3b⑤）；低频动作默认不在屏上
    expect(screen.getByText('日志')).toBeTruthy()
    expect(screen.queryByText('配置差异与同步')).toBeNull()
    expect(screen.queryByText('移除服务器')).toBeNull()

    const trigger = screen.getByText('更多').closest('button') as HTMLButtonElement
    // SDK 关闭态不写 aria-expanded 属性（open()/close() 才写）——收起态按 false 读
    expect(trigger.getAttribute('aria-expanded') ?? 'false').toBe('false')
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('配置差异与同步')).toBeTruthy())
    // 展开态由 SDK open()/close() 写在触发按钮上（H7 U3b⑤ 高亮钩子）
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // 在线卡：停止进了菜单（产线安全向）；没有检查更新（只摆未在线卡）
    for (const label of ['停止', '配置差异与同步', '界面密码', '编辑', '移除服务器']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
    expect(screen.queryByText('检查更新')).toBeNull()

    // 移除：先问一次，确认才真的删；选完菜单收起（aria-expanded 回 false）
    await act(async () => { screen.getByText('移除服务器').click() })
    await waitFor(() => expect(screen.getByText('确认移除')).toBeTruthy())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(false)
    await act(async () => { screen.getByText('确认移除').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'delete')).toBe(true))
  })

  it('详情里放事实（H7 U3a①：.oc-sdk-row 行语法，值对齐不再随标签长短漂移）', async () => {
    const { request } = fakeRequest(() => ({ status: 200, body: { instances: [ROW] } }))
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await openDetails()
    await waitFor(() => expect(screen.getByText('远程 2610 → 本机 4610')).toBeTruthy())
    expect(screen.getByText('仅绑定远程 127.0.0.1')).toBeTruthy()
    expect(screen.getByText('/home/user/.ocrc/remote/engine/opencode')).toBeTruthy()
    expect(screen.getByText('node v24.22.0')).toBeTruthy()
    expect(screen.getByText(':4711 → :2711')).toBeTruthy()
    expect(screen.getByText('自动选择')).toBeTruthy()
    expect(screen.getByText('远程机器出不了网')).toBeTruthy()
  })

  it('创建配对链接：拿到链接后能复制、能重新创建', async () => {
    const LINK = 'openchamber://connect?v=2&p=eyJ2IjoyfQ'
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') {
        return { status: 200, body: { ok: true, detail: '配对链接已生成（远程实例在跑）', link: LINK, expiresAt: '2026-10-17T12:00:00Z' } }
      }
      return { status: 200, body: {} }
    })
    const clipboard: string[] = []
    const host = { openUrl: async () => {}, writeClipboard: async (t: string) => { clipboard.push(t) } } as never
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await waitFor(() => expect(screen.getByText('创建配对链接')).toBeTruthy())

    await act(async () => { screen.getByText('创建配对链接').click() })
    // H7 U3a④（H6-14）：链接含配对 token，默认遮罩——「显示」才亮全量
    await waitFor(() => expect(screen.getByTestId('pair-link-user@192.0.2.10').textContent).toContain('已遮罩'))
    expect(screen.queryByText(LINK)).toBeNull()
    await act(async () => { screen.getByText('显示').click() })
    await waitFor(() => expect(screen.getByText(LINK)).toBeTruthy())
    // H7 U3a①（H6-14）：token 与链接的有效期分开说（不再自相矛盾），时间戳本地化
    expect(screen.getByText(/导入窗口/)).toBeTruthy()
    expect(screen.queryByText(/2026-10-17T12:00:00Z/)).toBeNull()
    expect(screen.getAllByText(/其他 OpenChamber 服务器/).length).toBeGreaterThan(0)

    await act(async () => { screen.getByText('复制链接').click() })
    await waitFor(() => expect(clipboard).toContain(LINK))
    // 宿主对 open-url 只放行 http(s)，深链点不动——所以卡片里没有"在 app 里打开"，
    // 改说清去哪里粘（app 的服务器列表 →「导入链接」）。
    expect(screen.queryByText('在 app 里打开')).toBeNull()
    expect(screen.getAllByText(/导入链接/).length).toBeGreaterThan(0)

    await act(async () => { screen.getByText('重新创建').click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'pairlink')).toHaveLength(2))
  })

  it('bind=lan 配对卡：每地址一行（不自动选）+ 可达徽章 + needsSudo 收一次密码重试', async () => {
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
            ok: true, port: 2610, bind: 'lan', addresses: ['192.168.26.101', '192.168.22.202'],
            reachable: { '192.168.26.101': true, '192.168.22.202': false },
            firewall: { backend: 'firewalld', portOpen: 'closed', sudo: 'needed' },
          },
        }
      }
      if (body?.op === 'pairlink') {
        pairPayloads.push(body.payload ?? {})
        if (body.payload?.sudoPassword) {
          return { status: 200, body: { ok: true, detail: '配对链接已生成——直连候选 http://192.168.22.202:2610', link: LINK } }
        }
        return { status: 200, body: { ok: false, detail: 'firewalld 拦着 2610/tcp，且当前用户没有免密 sudo', needsSudo: true, backend: 'firewalld' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('创建配对链接')).toBeTruthy())

    await act(async () => { screen.getByText('创建配对链接').click() })
    // 两个地址各一行、各有按钮——多网卡第一段不再是自动候选（0.11.1 的错，这里钉死）
    await waitFor(() => expect(screen.getByText(/http:\/\/192\.168\.26\.101:2610/)).toBeTruthy())
    expect(screen.getByText(/http:\/\/192\.168\.22\.202:2610/)).toBeTruthy()
    expect(screen.getAllByText('生成此地址的配对链接')).toHaveLength(2)
    expect(screen.getByText(/端口可达/)).toBeTruthy()
    expect(screen.getByText(/防火墙：firewalld/)).toBeTruthy()

    // 点不可达的第二个地址 → needsSudo → 确认块逐条列出将写入对端的规则（H7 U3a④）
    await act(async () => { screen.getAllByText('生成此地址的配对链接')[1]!.click() })
    await waitFor(() => expect(screen.getByPlaceholderText('远程机器登录用户的 sudo 密码')).toBeTruthy())
    expect(screen.getByText(/放行 192\.168\.22\.202 的 2610\/tcp/)).toBeTruthy()
    expect(screen.getByText(/firewall-cmd --permanent --add-port=2610\/tcp && firewall-cmd --reload/)).toBeTruthy()
    await act(async () => { fireEvent.input(screen.getByPlaceholderText('远程机器登录用户的 sudo 密码'), { target: { value: 'hunter2' } }) })
    await act(async () => { screen.getByText('放行并生成链接').click() })
    // 链接默认遮罩（H7 U3a④）——「显示」后才是全量
    await waitFor(() => expect(screen.getByTestId('pair-link-user@192.0.2.10').textContent).toContain('已遮罩'))
    await act(async () => { screen.getByText('显示').click() })
    await waitFor(() => expect(screen.getByText(LINK)).toBeTruthy())
    expect(pairPayloads[0]).toEqual({ address: '192.168.22.202' })
    expect(pairPayloads[1]).toEqual({ address: '192.168.22.202', sudoPassword: 'hunter2' })
    // 密码用完即弃：成功后输入框连同它的值一起消失
    expect(screen.queryByPlaceholderText('远程机器登录用户的 sudo 密码')).toBeNull()
  })

  it('配置差异：树状三区、方向切换、拉回两段确认、删除要勾选、同步前可试运行', async () => {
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
        notes: ['远程独有的 1 个文件不会被动（要删得显式勾选）'],
      },
    }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF }
      if (body?.op === 'syncconfig') return { status: 200, body: { ok: true, detail: '同步 2 个文件' } }
      if (body?.op === 'pullfiles') return { status: 200, body: { ok: true, detail: '拉回 1 个文件' } }
      if (body?.op === 'ignoreadd') return { status: 200, body: { ignorePaths: [] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
    // 表格（方向 A）：叶子按文件名展示，目录行加粗 + 「N 个文件」灰注；peer 行
    // 处理列 = 「仅拉回 | 删除」分段（原拉回勾 + 删勾收编）。
    expect(screen.getByText('new.md')).toBeTruthy()
    expect(screen.getByText('changed.md')).toBeTruthy()
    expect(screen.getByText('old.md')).toBeTruthy()
    expect(screen.getByText('provider:acc-provider')).toBeTruthy()
    // 汇总条胶囊：与按钮同一口径的实时计数
    expect(screen.getByText('↑ 推送 2')).toBeTruthy()
    expect(screen.getByText('↓ 拉回 0')).toBeTruthy()
    // 忽略表可见
    expect(screen.getByText('**/__pycache__/')).toBeTruthy()

    // 方向分段开关（原推/拉 ghost 钮换装）：目录行与叶子行各一个（目录=级联）。
    // 点叶子那个（渲染顺序在目录行之后）切到「拉回来」→ 推送计数减一、拉回计数加一
    expect(screen.getByText('同步配置（推 2）')).toBeTruthy()
    const pullSegs = screen.getAllByRole('radio', { name: '拉回来' })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    expect(screen.getByText('同步配置（推 1）')).toBeTruthy()
    expect(screen.getByText('拉回所选（1）')).toBeTruthy()
    // 汇总条胶囊跟着翻转
    expect(screen.getByText('↓ 拉回 1')).toBeTruthy()

    // 试运行带上树勾选的最小覆盖（目录整勾发目录）；changed.md 已切「拉」，不在推送里
    await act(async () => { screen.getByText('试运行（不写远程机器）').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncconfig')).toBe(true))
    let last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect(last).toBeTruthy()
    expect((last as { body: { payload: { dryRun: boolean; deletes: string[]; keyDeletes: string[]; only: string[] } } }).body.payload)
      .toEqual({ dryRun: true, deletes: [], keyDeletes: [], only: ['skill'] })

    // 拉回含覆盖方向 → 两段确认
    await act(async () => { screen.getByText('拉回所选（1）').click() })
    await act(async () => { screen.getByText('确认拉回 1 个（覆盖本机 1 个，先快照）').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'pullfiles')).toBe(true))
    const pull = calls.filter((c) => (c.body as { op?: string })?.op === 'pullfiles').pop()
    // 整勾目录压缩成目录路径（桥端按前缀展开）
    expect((pull as { body: { payload: { paths: string[]; dryRun: boolean } } }).body.payload)
      .toEqual({ paths: ['command'], dryRun: false })

    // 配置项删除 + 同步（键名标签只留 collection:key 本名，等宽列）
    await act(async () => { screen.getByText('provider:acc-provider').click() })
    await act(async () => { screen.getByText('同步配置（推 1）').click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(2))
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect(last).toBeTruthy()
    expect((last as { body: { payload: { dryRun: boolean; keyDeletes: string[]; deletes: string[] } } }).body.payload)
      .toMatchObject({ dryRun: false, keyDeletes: ['provider:acc-provider'], deletes: [] })

    // ── 文件删除往返（2026-12-25 历史缺陷修复回归）：deletes 收裸相对路径 ──
    // peer 叶子段选「删除」→ 与已勾的配置项删除同屏，两数组同时正确（键族分区：
    // `key:` 前缀进 keyDeletes，裸路径进 deletes——服务端按 peerOnly 精确匹配）
    const delSegs = screen.getAllByRole('radio', { name: '删除' })
    await act(async () => { delSegs[delSegs.length - 1]!.click() })
    expect(screen.getByText('删除 1')).toBeTruthy()
    await act(async () => { screen.getByText('同步配置（推 1）').click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(3))
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect((last as { body: { payload: { dryRun: boolean; deletes: string[]; keyDeletes: string[]; only: string[] } } }).body.payload)
      .toEqual({ dryRun: false, deletes: ['agent/old.md'], keyDeletes: ['provider:acc-provider'], only: ['skill'] })

    // 试运行同载荷：deletes 照发（试运行不得丢删除）
    await act(async () => { screen.getByText('试运行（不写远程机器）').click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(4))
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect((last as { body: { payload: { dryRun: boolean; deletes: string[] } } }).body.payload)
      .toMatchObject({ dryRun: true, deletes: ['agent/old.md'] })

    // 目录级联：整目录切「删除」→ 载荷是该目录下全部叶子裸路径，不是目录路径
    // （服务端对 deletes 精确匹配 peerOnly——发目录路径会静默全 miss）
    const dirDelSegs = screen.getAllByRole('radio', { name: '删除' })
    await act(async () => { dirDelSegs[0]!.click() })
    await act(async () => { screen.getByText('同步配置（推 1）').click() })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(5))
    last = calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig').pop()
    expect((last as { body: { payload: { deletes: string[] } } }).body.payload)
      .toMatchObject({ deletes: ['agent/old.md'] })
  })

  // ── 密钥快选（2026-12-25）：候选 ≤5 按钮组 / >5 滚动列表；路径手输一等公民 ──

  const KEY_CANDIDATES = [
    { kind: 'key', value: 'C:/keys/demo_key', label: 'demo_key（有 .pub）', hasPub: true },
    { kind: 'key', value: 'C:/keys/ocwf_v93000vm_demo_ed25519', label: 'ocwf_v93000vm_demo_ed25519' },
    { kind: 'alias', value: 'V93000VM', label: 'V93000VM（别名·自带 IdentityFile）', hostName: '192.168.26.101', user: 'demo', identityFile: 'D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519', identitiesOnly: true },
  ]

  it('密钥快选 ≤5：按钮组候选 + 别名标注 + 点选回填密钥路径；save 落地互斥字段', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('添加服务器')).toBeTruthy())
    await act(async () => { screen.getByText('添加服务器').click() })
    await waitFor(() => expect(screen.getByText('V93000VM（别名·自带 IdentityFile）')).toBeTruthy())
    // 按钮组形态（≤5）：三枚候选 chip；别名标注在场；无滚动列表
    expect(document.querySelectorAll('.oc-keychip')).toHaveLength(KEY_CANDIDATES.length)
    expect(document.querySelector('.oc-keylist')).toBeNull()
    // 点别名候选：密钥路径清空、别名落地（拨号走 config，主机字段保持原样不受影响）
    await act(async () => { screen.getByText('V93000VM（别名·自带 IdentityFile）').click() })
    const hostInput = screen.getByPlaceholderText('192.0.2.10 或主机名') as HTMLInputElement
    expect(hostInput.value).toBe('') // 主机字段没被动过（别名档由 service 决定拨号）
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('demo（留空=本机当前用户）'), { target: { value: 'demo' } })
    })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('192.0.2.10 或主机名'), { target: { value: '192.168.26.101' } })
    })
    await act(async () => { screen.getByText('添加').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({ payload: { sshAlias: 'V93000VM', sshKeyPath: '' } })
  })

  it('密钥快选 >5：紧凑滚动列表形态；点选列表项回填；手输路径 = 一等公民（任意路径直达 save）', async () => {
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
    await waitFor(() => expect(screen.getByText('添加服务器')).toBeTruthy())
    await act(async () => { screen.getByText('添加服务器').click() })
    await waitFor(() => expect(document.querySelectorAll('.oc-keyitem')).toHaveLength(6))
    // 按钮组退场（>5 = 列表形态）
    expect(container.querySelectorAll('.oc-keychip')).toHaveLength(0)
    // 手输一等公民：不点任何候选，直接往常驻输入框填 ~/.ssh 之外的任意路径
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('~/.ssh/id_ed25519 或任意绝对路径'), { target: { value: 'D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519' } })
    })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('192.0.2.10 或主机名'), { target: { value: '10.0.0.5' } })
    })
    await act(async () => { screen.getByText('添加').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({ payload: { sshKeyPath: 'D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519', sshAlias: '' } })
  })

  it('编辑回显：档案里的 sshAlias 回填快选（别名 chip 选中态）并随 patch 原样落地', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'key', sshAlias: 'V93000VM', sshKeyPath: '' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      if (body?.op === 'patch') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    // 回显：别名 chip 呈选中态；保存（不改）→ patch 原样带上别名选择
    await waitFor(() => expect(screen.getByText('V93000VM（别名·自带 IdentityFile）').getAttribute('data-on')).toBe('true'))
    await act(async () => { screen.getByText('保存').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect(patch?.body).toMatchObject({ payload: { sshAlias: 'V93000VM', sshKeyPath: '' } })
  })

  it('密码档不渲染密钥快选（快选只属于 key 档）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [{ ...ROW, sshAuth: 'password', sshPassword: 'pw' }] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'sshidentities') return { status: 200, body: { candidates: KEY_CANDIDATES } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    await waitFor(() => expect(screen.getByText('SSH 密码')).toBeTruthy())
    expect(screen.queryByText('密钥路径')).toBeNull()
    expect(document.querySelector('.oc-keypick')).toBeNull()
  })

  it('表单两屏（U3b⑥）：第一屏必填 3 + 登录方式；其余收「高级（可选）」折叠，自动决定的值只显示不给控件', async () => {    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    const { container } = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await act(async () => { screen.getByText('添加服务器').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'defaults')).toBe(true))
    // 第一屏：H6-07 口径的必填 3（名称/主机/用户）+ 登录方式
    expect(screen.getByText('服务器名称')).toBeTruthy()
    expect(screen.getByText('主机')).toBeTruthy()
    expect(screen.getByText('登录用户')).toBeTruthy()
    expect(screen.getByText('登录方式')).toBeTruthy()
    // 其余字段默认收进「高级（可选）」（折叠默认收起，≤2 层）
    expect(screen.queryByText('SSH 端口')).toBeNull()
    expect(screen.queryByText('安装方式')).toBeNull()
    expect(screen.queryByText('联网方式')).toBeNull()
    expect(screen.queryByText('访问范围')).toBeNull()
    expect(screen.queryByText(/兼容档：按远程机器 glibc 判定/)).toBeNull()
    // 默认密钥档：不显示密码框——D7 三段式后密码格不渲染（不再空 cell 占位）
    expect(screen.queryByText('SSH 密码')).toBeNull()
    // 第一屏两节（D7）：「连接」3 字段 + 「登录」1 字段（密钥档无密码格）
    const formGrids = container.querySelectorAll('.oc-form')
    expect(formGrids).toHaveLength(2)
    expect(formGrids[0]!.querySelectorAll('.oc-form-cell')).toHaveLength(3)
    expect(formGrids[1]!.querySelectorAll('.oc-form-cell')).toHaveLength(1)
    const toggle = screen.getByTestId('form-advanced-toggle') as HTMLButtonElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { toggle.click() })
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'))
    expect(screen.getByText('SSH 端口')).toBeTruthy()
    expect(screen.getByText('安装方式')).toBeTruthy()
    expect(screen.getByText('联网方式')).toBeTruthy()
    expect(screen.getByText('访问范围')).toBeTruthy()
    expect(screen.getByText(/兼容档：按远程机器 glibc 判定/)).toBeTruthy()
    expect(screen.getByText(/OpenCode：新增装 2\.0\.27/)).toBeTruthy()
    expect((screen.getByDisplayValue('4612') as HTMLInputElement).value).toBe('4612')
  })

  // ── op 补齐：18 个 op 里前两组测试只点过 8 个，这里把剩余的可点面钉住 ──────────

  it('添加：表单提交走 add op（含表单里的端口与安装方式），成功后表单收起', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'add') return { status: 200, body: { ok: true } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('添加服务器').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'defaults')).toBe(true))

    // 主机留空 → 前端拦截，不发 add
    await act(async () => { screen.getByText('添加').click() })
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(false)
    expect(screen.getByText('需要主机地址')).toBeTruthy()

    // KitField listens to the native `input` event (not React onChange), and
    // the kit pushes props through an effect after each render — so each
    // keystroke needs its own act batch (in a browser, discrete input events
    // are separate tasks and React flushes synchronously between them).
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('192.0.2.10 或主机名'), { target: { value: '10.1.2.3' } })
    })
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('demo（留空=本机当前用户）'), { target: { value: 'root' } })
    })
    await act(async () => { screen.getByText('添加').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'add')).toBe(true))
    const add = calls.find((c) => (c.body as { op?: string })?.op === 'add')
    expect(add?.body).toMatchObject({
      payload: { host: '10.1.2.3', user: 'root', port: 22, sshAuth: 'key', provision: 'push', egress: 'auto', bind: 'loopback' },
    })
    // 成功后表单收起（回到列表态）。
    await waitFor(() => expect(screen.queryByText('SSH 端口')).toBeNull())
  })

  it('访问范围（bind）：表单默认 loopback，切 lan 后 patch 带上；详情端口行随 bind 变', async () => {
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
    // 详情卡端口行随 bind 变（lan = 明说暴露）
    await openDetails()
    await waitFor(() => expect(screen.getByText(/对局域网暴露/)).toBeTruthy())

    // 编辑表单回填 lan，保存发 patch 带 bind
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    await act(async () => { screen.getByText('保存').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    const patch = calls.find((c) => (c.body as { op?: string })?.op === 'patch')
    expect((patch?.body as { payload: { bind?: string } } | undefined)?.payload.bind).toBe('lan')
  })

  it('启动/停止：STOPPED 卡发 up；在线卡的 down 走「···」菜单（U3b⑤，带实例 id）', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED, ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())

    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'up')).toBe(true))
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'up')?.body).toMatchObject({ id: STOPPED.id })

    // 停止在第二张卡（在线）的「···」菜单里
    await act(async () => { screen.getAllByText('更多')[1]!.click() })
    await waitFor(() => expect(screen.getByText('停止')).toBeTruthy())
    await act(async () => { screen.getByText('停止').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'down')).toBe(true))
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'down')?.body).toMatchObject({ id: ROW.id })
  })

  it('打开界面：走 url op 再交给宿主 openUrl', async () => {
    const opened: string[] = []
    const host = { openUrl: async (u: string) => { opened.push(u) }, writeClipboard: async () => {} } as never
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'url') return { status: 200, body: { url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await waitFor(() => expect(screen.getByText('打开界面')).toBeTruthy())
    await act(async () => { screen.getByText('打开界面').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'url')).toBe(true))
    await waitFor(() => expect(opened).toEqual(['http://127.0.0.1:4610']))
  })

  it('日志：logs 与 peerlog 两连发，三段以 tabs 分层在同一张卡（D6）', async () => {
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
    await act(async () => { screen.getByText('日志').click() })
    await waitFor(() => expect(screen.getByText(/日志（三处/)).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^日志（三处/ }) as HTMLButtonElement).click() })
    expect(screen.getByText(/实时刷新中 · 每 5 秒/)).toBeTruthy()
    // D6 tabs：默认「控制端转发」页；内容按 activeId 条件渲染（一次只有一段 pre）
    expect(screen.getByText(/forward line 1[\s\S]*forward line 2/)).toBeTruthy()
    expect(screen.queryByText(/instance line/)).toBeNull()
    await act(async () => { screen.getByText('远程实例').click() })
    expect(screen.getByText(/instance line/)).toBeTruthy()
    expect(screen.queryByText(/forward line 1/)).toBeNull()
    await act(async () => { screen.getByText('远程 OpenChamber').click() })
    expect(screen.getByText(/app line/)).toBeTruthy()
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'logs')?.body).toMatchObject({ id: ROW.id })
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'peerlog')?.body).toMatchObject({ id: ROW.id })
  })

  it('开关在详情里：自动重连/服务重启后恢复各发一个 patch（只带那一个字段）', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await openDetails()
    await waitFor(() => expect(screen.getAllByText('自动重连').length).toBeGreaterThan(0))

    const reconnectSwitch = screen.getByRole('switch', { name: '自动重连' }) as HTMLInputElement
    await act(async () => { fireEvent.click(reconnectSwitch) })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    expect(calls.find((c) => (c.body as { op?: string })?.op === 'patch')?.body)
      .toMatchObject({ id: ROW.id, payload: { reconnect: false } })

    const restoreSwitch = screen.getByRole('switch', { name: '服务重启后恢复' }) as HTMLButtonElement
    // H7 U1⑥: patch 也是写操作——上一发没落地（含收尾刷新）前，同卡的下一发被互斥禁用。
    await waitFor(() => expect(restoreSwitch.disabled).toBe(false))
    await act(async () => { fireEvent.click(restoreSwitch) })
    await waitFor(() => expect(calls.filter((c) => (c.body as { op?: string })?.op === 'patch')).toHaveLength(2))
    const last = calls.filter((c) => (c.body as { op?: string })?.op === 'patch').pop()
    expect(last?.body).toMatchObject({ id: ROW.id, payload: { restoreOnStart: false } })
  })

  it('界面密码（H7 U3a④）：默认遮罩，「显示」才亮全量；复制仍是地址+密码两行', async () => {
    const clipboard: string[] = []
    const host = { openUrl: async () => {}, writeClipboard: async (t: string) => { clipboard.push(t) } } as never
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'uipassword') return { status: 200, body: { uiPassword: 's3cret-pass', url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={host} />) })
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('界面密码').click() })
    await waitFor(() => expect(screen.getByText(/界面密码（只在控制端本地）/)).toBeTruthy())
    // D1：密码卡默认折叠——展开后才见地址/密码行
    await act(async () => { (screen.getByRole('button', { name: /^界面密码/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByTestId(`secret-value-user@192.0.2.10`)).toBeTruthy())
    // 默认遮罩：明文不上屏（截屏/投屏不再直接泄露）
    expect(screen.queryByText(/s3cret-pass/)).toBeNull()
    expect(screen.getByTestId('secret-value-user@192.0.2.10').textContent).toContain('••')
    await act(async () => { screen.getByText('显示').click() })
    expect(screen.getByText('s3cret-pass')).toBeTruthy()
    await act(async () => { screen.getByText('复制').click() })
    await waitFor(() => expect(clipboard).toContain('http://127.0.0.1:4610\ns3cret-pass'))
  })

  it('同步凭据：syncauth op 的结果回显在卡片里', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: '凭据已写到远程 0600' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncauth')).toBe(true))
    // H7 U1⑧（H5§3.7#15）+ 终审R3#17：syncResult 只落配置卡动作区一处（卡下的第二个
    // 落点已收掉）——断言恰好一处，锁住单落点而不是「存在即可」。
    expect(screen.getAllByText('成功：凭据已写到远程 0600')).toHaveLength(1)
  })

  // ── up 健康后的只读核验回显（2026-12-25「后续接入」）────────────────────────
  // 文案纪律：unknown 一律信息性（「证据不可得」，不上错误横幅）；n/a 是
  // 「未比对——控制端未配置」；「定义已核验」只在凭据 verified ∧ 定义面
  // verified 时出现；全行无无限定的「就绪」，HTTP 可达只说「HTTP 健康」。

  it('启动后的核验回显：provider unknown 是信息性「证据不可得」——不出错误横幅', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') {
        return {
          status: 200,
          body: {
            ok: true, detail: '实例已在线',
            verify: { ok: false, credentialState: 'unknown', detail: 'verify-auth：读回不能确认', provider: { state: 'unknown', checks: [], detail: '读回中断——定义面未核验' } },
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    // 先开配置卡（syncResult 的唯一渲染点在配置卡动作区），再启动。
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: '启动' }).click() })
    await waitFor(() => expect(screen.getByText('HTTP 健康；凭据不能确认；Provider/默认模型证据不可得——稍后重跑 verify-auth')).toBeTruthy())
    // 信息性基调：up 本身成功——无任何错误横幅，行里也没有「失败/就绪」字样。
    expect(screen.queryByText('出错了')).toBeNull()
    expect(screen.queryByText(/就绪/)).toBeNull()
  })

  it('启动后的核验回显：providerState n/a 说「未比对——控制端未配置」，不粉饰成已核验', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') {
        return {
          status: 200,
          body: {
            ok: true, detail: '实例已在线',
            verify: { ok: true, credentialState: 'verified', detail: '凭据已验证 1/1', provider: { state: 'n/a', checks: [], detail: '控制端未配置——定义面零请求' } },
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: '启动' }).click() })
    await waitFor(() => expect(screen.getByText('HTTP 健康；凭据已验证；Provider/默认模型未比对——控制端未配置')).toBeTruthy())
    expect(screen.queryByText(/定义已核验/)).toBeNull()
  })

  it('启动后的核验回显：凭据 verified ∧ 定义面 verified 才有「定义已核验」', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'up') {
        return {
          status: 200,
          body: {
            ok: true, detail: '实例已在线',
            verify: { ok: true, credentialState: 'verified', detail: '凭据已验证 1/1', provider: { state: 'verified', checks: [{ id: 'synth-a', ok: true }], detail: '定义面已核验' } },
          },
        }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByRole('button', { name: '启动' }).click() })
    await waitFor(() => expect(screen.getByText('HTTP 健康；凭据已验证；Provider/默认模型定义已核验')).toBeTruthy())
    // 口径红线：即使全绿也不出现无限定的「就绪」。
    expect(screen.queryByText(/就绪/)).toBeNull()
  })

  // ── 0.11.4 归属模型：每台服务器自己的卡自己的状态 ──────────────────────────

  it('操作台阶段标签（D5①）：状态词 → 语义化阶段标签；未知状态原样回退，不编造', async () => {
    expect(phaseLabel('checking')).toBe('检查中')
    expect(phaseLabel('provisioning')).toBe('安装中')
    expect(phaseLabel('starting')).toBe('启动中')
    expect(phaseLabel('online')).toBe('完成')
    expect(phaseLabel('error')).toBe('失败')
    expect(phaseLabel('offline')).toBe('已停止')
    expect(phaseLabel('disabled')).toBe('已停用')
    expect(phaseLabel('mystery')).toBe('mystery')
    expect(phaseLabel(undefined)).toBe('未检查')
  })

  it('高度契约（§5.9 修正前提后面板侧的真实不变量）：面板不调 setHeight——折叠/展开详情后仍零调用', async () => {
    // §5.9 原意是「折叠/展开后 setHeight 收到新值」；核实代码：面板侧没有任何
    // setHeight 调用（自报高度只在 status rail，main.tsx:76——宿主对面板帧自动
    // 排高）。这里锁住面板侧的真实契约：任何折叠/展开交互都不得引入 setHeight。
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
    await waitFor(() => expect(screen.getByText('远程 2610 → 本机 4610')).toBeTruthy())
    await openDetails() // 折叠
    expect(heights).toEqual([])
  })

  it('归属：两台机器各开日志卡互不顶掉（旧模型同类卡会静默搬家）', async () => {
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

    await act(async () => { screen.getAllByText('日志')[0]!.click() })
    // D1：日志卡默认折叠——开卡后展开才见日志行
    await act(async () => { (screen.getAllByRole('button', { name: /^日志（三处/ })[0] as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByText(/ALPHA-CONTROL-LOG/)).toBeTruthy())
    await act(async () => { screen.getAllByText('日志')[1]!.click() })
    await act(async () => { (screen.getAllByRole('button', { name: /^日志（三处/ })[1] as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByText(/BETA-CONTROL-LOG/)).toBeTruthy())
    // 关键断言：B 开了自己的卡，A 的卡还在（旧模型 A 的会被覆盖消失）。
    expect(screen.getByText(/ALPHA-CONTROL-LOG/)).toBeTruthy()
  })

  it('归属：移除服务器后其卡清空，重加同 id 不复活旧数据', async () => {
    let listed: Array<Record<string, unknown>> = [ROW]
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: listed } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['STALE-LOG-BEFORE-REMOVE'] } }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      if (body?.op === 'delete') { listed = []; return { status: 200, body: { ok: true, detail: '已停并移除' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('日志').click() })
    await act(async () => { (screen.getByRole('button', { name: /^日志（三处/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByText(/STALE-LOG-BEFORE-REMOVE/)).toBeTruthy())

    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('移除服务器').click() })
    await act(async () => { screen.getByText('确认移除').click() })
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull()) // 行没了，卡随行消失

    // 重加同 id（同 user@host）：旧日志不许复活——归属键已随删除清空。
    listed = [ROW]
    await act(async () => { screen.getByText('刷新').click() })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.queryByText(/STALE-LOG-BEFORE-REMOVE/)).toBeNull()
  })

  it('归属：动作结果行按服务器隔离（旧模型 syncResult 漏渲染到每一行）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string; id?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW, STOPPED] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: '凭据已写到远程 0600' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // 只在 A 机开配置卡并同步凭据
    await act(async () => { screen.getAllByText('更多')[0]!.click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getAllByText('成功：凭据已写到远程 0600').length).toBeGreaterThan(0))
    // 归属断言 + H7 U1⑧（H5§3.7#15）：结果只在配置卡的动作区一处——卡下的第二个
    // 落点已收掉；旧归属模型会漏到 B 的卡下 = 第三处。
    expect(screen.getAllByText('成功：凭据已写到远程 0600')).toHaveLength(1)
    expect(screen.getByText('Ubuntu 26.04')).toBeTruthy()
  })
})

describe('升级链路与操作台（0.10.0）', () => {
  it('渠道有新版：详情区「可升级到 2.5.0」信息行（D2 徽章收敛）；主动作仍是「启动」（H6-20 风险不对称不换位），「升级到 X」收进菜单且入口唯一（U3b #1/#2）', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: true, changed: true, from: '2.3.3', to: '2.5.0', detail: '升级完成；重启装载：online' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    // D2：升级事实从卡头徽章移入详情区（tone=info Row）——卡头不再有「可升级」徽章
    await openDetails()
    await waitFor(() => expect(screen.getByText('可升级到 2.5.0')).toBeTruthy())
    // H7 U3b⑤/H6-20：升级不再占主按钮位——动作行没有「升级到 2.5.0」「检查更新」，
    // 主动作仍是「启动」，且启动单入口（销账 H5§3.7#1：旧实现 primary 升级 +
    // outline 启动双位并存，upgradeTo 出现瞬间主按钮换位重绘）
    expect(screen.queryByText('升级到 2.5.0')).toBeNull()
    expect(screen.queryByText('检查更新')).toBeNull()
    expect(screen.getByText('启动')).toBeTruthy()
    expect(screen.getAllByText('启动')).toHaveLength(1)

    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('升级到 2.5.0')).toBeTruthy())
    // 升级入口唯一（销账 H5§3.7#2：旧实现 isUp / !isUp 两块几乎相同的 JSX）；
    // 未在线卡菜单里同时有「检查更新」
    expect(screen.getAllByText('升级到 2.5.0')).toHaveLength(1)
    expect(screen.getByText('检查更新')).toBeTruthy()

    await act(async () => { screen.getByText('升级到 2.5.0').click() })
    await waitFor(() => expect(screen.getByText('确认升级到 2.5.0')).toBeTruthy())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(false)
    await act(async () => { screen.getByText('确认升级到 2.5.0').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgrade = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgrade?.body).toMatchObject({ id: STOPPED.id, payload: { to: '2.5.0' } })
  })

  it('引擎渠道跟随可见（裁决之二）：已装 OpenCode 落后于渠道时详情区第二枚信息行（含基准说明），确认文案带跟随目标', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' }, engineLatest: { version: '2.1.4' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('Ubuntu 26.04')).toBeTruthy())
    // D2：两枚升级信息行都在详情区（可升级到 2.5.0 / 可升级到 2.1.4）
    await openDetails()
    await waitFor(() => expect(screen.getByText('可升级到 2.5.0')).toBeTruthy())
    await waitFor(() => expect(screen.getByText('可升级到 2.1.4')).toBeTruthy())
    // H7 U1⑨（H5§3.7#9）：UI 比对端实测版、服务端决策比 store pin——基准不同，Row 的
    // title 属性明说；评审⑥：机制词不出现在用户可见文案（只说「只升不降」口径）
    const engineRowTitle = screen.getByText('可升级到 2.1.4').closest('[title]')?.getAttribute('title') ?? ''
    expect(engineRowTitle).toMatch(/实测 OpenCode 版本/)
    expect(engineRowTitle).not.toMatch(/store pin/)
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('升级到 2.5.0')).toBeTruthy())
    await act(async () => { screen.getByText('升级到 2.5.0').click() })
    await waitFor(() => expect(screen.getByText('确认升级到 2.5.0')).toBeTruthy())
    expect(screen.getByText(/OpenCode 将跟随渠道到 2\.1\.4（只升不降）/)).toBeTruthy()
  })

  it('只升不降的显示面：渠道不比已装新（相等/更旧/查不到）就不出现引擎升级信息行', async () => {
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
    await renderWith({ version: '2.0.27' }) // 相等：不提示
    expect(screen.queryByText('可升级到 2.1.4')).toBeNull()
    await renderWith({ version: '2.0.20' }) // 更旧：不许降
    expect(screen.queryByText('可升级到 2.1.4')).toBeNull()
    await renderWith({ error: 'registry unreachable' }) // 查不到：信息行不出现，也不报错
    expect(screen.queryByText('可升级到 2.1.4')).toBeNull()
  })

  it('凭据漂移（0.10.2）：凭据行 + 「需要处理」行动徽章（D2 徽章收敛）；match/unknown/没查过都不出', async () => {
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
    await renderWith({ sync: 'drift', reason: '远程机器是旧凭据（本机 auth.json 在上次同步后改过）', at: Date.now() })
    // D2：卡头不再有「凭据不一致」徽章——事实由凭据行 + 「需要处理」行动徽章表达
    expect(screen.getByText('需要处理')).toBeTruthy()
    expect(screen.getByText(/与控制端不一致/)).toBeTruthy()
    // 修法 hint 连着说（引擎凭据走 /api/credential，热生效——实测不需要重启）
    expect(screen.getByText(/OpenCode 运行时立即生效/)).toBeTruthy()
    expect(screen.getByText(/远程机器是旧凭据/)).toBeTruthy()
    // D3：100+ 字符机制说明（取材时效）移入详情区对应 Row 的 sub
    await openDetails()
    await waitFor(() => expect(screen.getByText(/列表不重新连远程机器，可能已过时/)).toBeTruthy())
    expect(screen.getByText(/停着时在菜单「检查更新」里现测/)).toBeTruthy()
    await renderWith({ sync: 'match', at: Date.now() }) // 一致是好事，不吵
    expect(screen.queryByText(/与控制端不一致/)).toBeNull()
    expect(screen.queryByText('需要处理')).toBeNull()
    await renderWith({ sync: 'unknown', reason: '对端指纹取不到', at: Date.now() }) // 没查/失败不是坏消息
    expect(screen.queryByText(/与控制端不一致/)).toBeNull()
    await renderWith(undefined) // 从未探测：字段都没有
    expect(screen.queryByText(/与控制端不一致/)).toBeNull()
  })

  it('操作台：job 运行时自动展开、实时日志流、成功收起成结果 chip', { timeout: 20_000 }, async () => {
    // 'up' 先回 202 + jobId；job 轮询第一次 running（带 logTail），第二次 done。
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-1' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls === 1) return { status: 200, body: { job: { state: 'running' }, logTail: ['instance serve :2610'] } }
        return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: '在线 http://127.0.0.1:4610（OpenChamber 2.3.3）' } }, logTail: ['instance serve :2610', 'forward up'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    // 操作台自动展开：标题 + 连接日志折叠器（行数随轮询变，别锁具体数字）
    await waitFor(() => expect(screen.getByText('启动', { selector: '.oc-card-title' })).toBeTruthy(), { timeout: 4000 })
    await waitFor(() => expect(screen.getByText(/连接日志（\d+）/)).toBeTruthy())
    await act(async () => { screen.getByText(/连接日志（\d+）/).click() })
    await waitFor(() => expect(screen.getByText(/instance serve :2610/)).toBeTruthy())
    // done 之后 3 秒收起成结果 chip（chip 上带结果摘要）
    await waitFor(() => expect(screen.getByText(/在线 http:\/\/127\.0\.0\.1:4610/)).toBeTruthy(), { timeout: 6000 })
  })

  it('操作台：job 失败保持展开并给出错误横幅', { timeout: 20_000 }, async () => {
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-2' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls >= 2) return { status: 200, body: { job: { state: 'error', error: '转发探活失败：connection refused' } } }
        return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText('启动失败')).toBeTruthy(), { timeout: 4000 })
    // 错误原文会出现两处（操作台横幅 + 卡片错误横幅）——都要在，不许静默
    expect(screen.getAllByText(/转发探活失败/).length).toBeGreaterThan(0)
    // 失败的操作台不许收走：没有「收起成 chip」的自动行为（3 秒后仍展开）
    await new Promise((r) => setTimeout(r, 3500))
    expect(screen.getByText('启动失败')).toBeTruthy()
  })

  it('apply 的 ok:false 不再被静默丢弃——落成这张卡的错误横幅', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 200, body: { ok: false, detail: '复用已安装检查未通过：运行时缺失' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText(/安装到远程机器/)).toBeTruthy())
    await act(async () => { screen.getByText(/安装到远程机器/).click() })
    await act(async () => { screen.getByText('确认安装').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'apply')).toBe(true))
    await waitFor(() => expect(screen.getByText(/复用已安装检查未通过/)).toBeTruthy())
  })

  it('两台机器的操作互不抹按钮状态（per-row busy）', async () => {
    // STOPPED 的 up 是长 job（一直 running）；ROW（在线）的「打开界面」不该被它带进 loading。
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED, ROW] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-slow' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'url') return { status: 200, body: { url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByRole('button', { name: '启动' }).click() })
    // 启动按钮进入 loading（aria-busy 由 kit button 的 loading 设置）
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' }).getAttribute('aria-busy')).toBe('true'))
    // 在线那台的「打开界面」没被抹成 busy
    expect(screen.getByRole('button', { name: '打开界面' }).getAttribute('aria-busy')).not.toBe('true')
  })
})

// ── H7 U1 状态对账与安全 ─────────────────────────────────────────────────────
// H5§3.7 销账：#19 失败不对账、#5 轮询卡死、#4 进度隐形态、#14 save 不互斥、
// #3 no-op 按钮、#16 死端口 URL、#15 syncResult 双落点、#8/#9 双源标注、#13 面板/rail 双真相。

describe('H7 U1 状态对账与安全', () => {
  it('#19 启动直败：收尾补刷新列表；提示改「上次启动失败」；启动按钮禁用并自我解释', async () => {
    let listCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [STOPPED] } } }
      if (body?.op === 'up') return { status: 502, body: { error: '启动失败：转发探活 connection refused' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    // 失败前还是旧口径「下一步：启动」
    expect(screen.getByText('启动 → 创建配对链接')).toBeTruthy()

    await act(async () => { screen.getByText('启动').click() })
    // 失败对账：提示改说失败与出口，不再滞留旧口径（H7 U1②）+ 卡头行动徽章亮起
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy())
    expect(screen.getByText('需要处理')).toBeTruthy()
    // 原因文案出现两处以上（卡级横幅 + 下一步行 sub），都要在
    expect(screen.getAllByText(/转发探活 connection refused/).length).toBeGreaterThan(0)
    expect(screen.queryByText('启动 → 创建配对链接')).toBeNull()
    // 失败路径也补刷新（此前只在成功后刷新，rows 停在失败前的状态）——H7 U1①
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2))
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    expect(listCalls).toBe(2) // 直败无 job：恰一次收尾刷新，没有轮询尾巴

    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(true)
    expect(startBtn.closest('[title]')?.getAttribute('title')).toMatch(/上次启动失败/)
    // 出口指向真实存在的入口：「日志」直显；「检查更新」在「···」菜单里（U3b⑤）
    expect(screen.getByText('日志')).toBeTruthy()
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('检查更新')).toBeTruthy())
  })

  it('终审R6#14：启动 job 在跑时不滞留「下一步：启动」提示（与 47 号折叠 chip 不冲突）', { timeout: 20_000 }, async () => {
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
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    expect(screen.getByText('启动 → 创建配对链接')).toBeTruthy()
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByTestId(`console-${STOPPED.id}`)).toBeTruthy())
    expect(screen.queryByText('启动 → 创建配对链接')).toBeNull()
    view.unmount()
    releaseJob?.()
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
  })

  it('#19 job 型失败：轮询期已每秒拉列表，收尾不再补刷新（防重复）', { timeout: 20_000 }, async () => {
    let jobCalls = 0
    let listCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [STOPPED] } } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-fail' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls >= 2) return { status: 200, body: { job: { state: 'error', error: '转发探活失败：connection refused' } } }
        return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy(), { timeout: 8000 })
    // 挂载 1 次 + 轮询 tick1/tick2 各 1 次（H7 U1①：轮询期的 fetchRows 就是列表对账）
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(3))
    const n = listCalls
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)) })
    expect(listCalls).toBe(n) // 收尾刷新被跳过：轮询已把列表带到最新
    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(true)
  })

  it('#19c 终审R1#1：job 轮询请求本身失败时，收尾 silent 刷新照跑（失败那一 tick 没对账）', { timeout: 20_000 }, async () => {
    let listCalls = 0
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [STOPPED] } } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-pollfail' } }
      // 第一次轮询请求就 502：op 的 catch 出口——失败那一 tick 的 fetchRows 没跑，
      // 「列表已被轮询带到最新」的前提不成立，run 收尾必须补一次 silent 刷新。
      if (body?.op === 'job') { jobCalls += 1; return { status: 502, body: { error: '轮询请求挂了：ECONNRESET' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/轮询失败/)).toBeTruthy(), { timeout: 8000 })
    // 挂载 1 次 + 失败出口补的收尾刷新 1 次 = 2（失败 tick 没有 fetchRows，也没有
    // 15 秒轻轮询的份）——旧实现轮询失败出口跳收尾，这里只会有挂载的 1 次。
    await waitFor(() => expect(listCalls).toBe(2), { timeout: 8000 })
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)) })
    expect(listCalls).toBe(2)
  })

  it('终审R1#2：service 恢复后 15s silent 刷新顺手清掉过期的「连不上」页错（不用手点重试）', { timeout: 25_000 }, async () => {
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
    await waitFor(() => expect(screen.getByText('连不上 OCRC 的后台服务')).toBeTruthy())
    // service 已恢复；下一个 15 秒轻轮询成功——横幅必须被顺手清掉，活列表照常渲染。
    // 旧实现 silent 成功从不清错误，横幅会一直挂在活列表上直到用户手点「重试」。
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy(), { timeout: 20_000 })
    expect(screen.queryByText('连不上 OCRC 的后台服务')).toBeNull()
  })

  it('终审R1#11a：「上次启动失败」被「检查更新」成功清掉——启动键重新可用（lastFail 清理路径之一）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { ok: false, detail: '隧道端口被占' } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy())
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(true)
    // 「检查更新」是失败态指定的出口：重新对账成功，旧失败记录让位（:956 清理）
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('检查更新').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.queryByText(/上次启动失败/)).toBeNull()
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('终审R1#11b：失败清不掉的启动键——「确认安装」成功也清「上次启动失败」（apply 路径，plan 清后再失败使 apply 清真载）', async () => {
    let ups = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') { ups += 1; return { status: 200, body: { ok: false, detail: `隧道端口被占（第 ${ups} 次）` } } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      if (body?.op === 'apply') return { status: 200, body: { ok: true, detail: '已推送 2.3.3' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    // 失败 → 启动键禁用（startFail 门）；检查更新成功清掉旧失败（plan 路径）
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('检查更新').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.queryByText(/上次启动失败/)).toBeNull()
    // plan 清之后**再失败一次**（lastFail 重新落卡）——此时唯一能清它的写路径只剩
    // apply：武装安装 → 确认安装成功 → 提示消失、启动键回可用（:963 清理真载）。
    await act(async () => { (screen.getByRole('button', { name: /安装到远程机器/ }) as HTMLButtonElement).click() })
    await act(async () => { screen.getByRole('button', { name: '启动' }).click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy())
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { screen.getByText('确认安装').click() })
    await waitFor(() => expect(screen.queryByText(/上次启动失败/)).toBeNull())
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('终审R1#11c：用户显式停止（down 成功）也清「上次启动失败」——停机失败 → 对端恢复在线 → 显式停止 → 旧提示不再回来', { timeout: 20_000 }, async () => {
    let downs = 0
    let listCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        listCalls += 1
        // call1 挂载（停机）、call2 失败收尾（仍停机，提示在）→ call3 起「对端已被
        // 别处拉起」（在线）→ 用户停止后回到停机（downs>0）。
        const row = listCalls >= 3 && downs === 0 ? ROW : STOPPED
        return { status: 200, body: { instances: [row] } }
      }
      if (body?.op === 'up') return { status: 200, body: { ok: false, detail: '隧道端口被占' } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['forward line'] } }
      if (body?.op === 'peerlog') return { status: 200, body: { ok: true, instance: [], app: [], paths: { instance: '', app: '' } } }
      if (body?.op === 'down') { downs += 1; return { status: 200, body: { ok: true, detail: '已停止' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    // 停机态启动失败 → lastFail 落卡、启动键禁用
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy())
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(true)
    // 对端已被别处拉起（日志动作的收尾刷新带回在线态）→ 停止入口出现；
    // 用户显式停止（down 清 :994）
    await act(async () => { screen.getByText('日志').click() })
    await waitFor(() => expect(screen.getByText('打开界面')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('停止').click() })
    // 回到停机态：lastFail 已被 down 清掉——旧提示不许回来，启动键可用。
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    expect(screen.queryByText(/上次启动失败/)).toBeNull()
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('#19b 评审①回归：日志卡轮询进行中的开关动作，收尾刷新仍发生（peerlog 的 job 不再误跳判定）', { timeout: 40_000 }, async () => {
    let listCalls = 0
    let peerlogPosts = 0
    let jobPolls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') { listCalls += 1; return { status: 200, body: { instances: [ROW] } } }
      if (body?.op === 'logs') return { status: 200, body: { lines: ['forward line'] } }
      // peerlog 与服务端一致走 job 协议（202 + jobId → op:job 轮询）——旧实现里
      // 每次这样的 POST 都推全局轮询计数，把并发动作的收尾刷新误跳掉。
      if (body?.op === 'peerlog') {
        peerlogPosts += 1
        return { status: 202, body: { jobId: `job-peerlog-${peerlogPosts}` } }
      }
      if (body?.op === 'job') {
        jobPolls += 1
        return { status: 200, body: { job: { state: 'done', result: { ok: true, instance: ['instance line'], app: ['app line'], paths: { instance: '/i.log', app: '/a.log' } } } } }
      }
      // patch 应答拖 6 秒：把动作窗口撑到覆盖下一次 5 秒 peerlog 轮询——旧实现
      // 在这个窗口里必然被 peerlog 推计数 → 跳收尾刷新；新实现按动作上下文判定，
      // peerlog 不带本动作的 ctx/actx，收尾刷新照跑。
      if (body?.op === 'patch') {
        return new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: {} }), 6_000))
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('日志')).toBeTruthy())
    // 开日志卡（首轮 logs+peerlog），展开（D1：折叠态不跑 5 秒轮询），等 5 秒
    // 定时器再发一轮 peerlog（≥2 次）
    await act(async () => { screen.getByText('日志').click() })
    await waitFor(() => expect(screen.getByText(/日志（三处/)).toBeTruthy(), { timeout: 8000 })
    await act(async () => { (screen.getByRole('button', { name: /^日志（三处/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(peerlogPosts).toBeGreaterThanOrEqual(2), { timeout: 12_000 })
    // 新口径下 showLogs 自身的收尾刷新也照跑（peerlog 不带 actx，不算「轮询已对账」）
    const listBeforeToggle = listCalls

    // 轮询进行中做一次开关动作（详情里的「自动重连」）
    await openDetails()
    const reconnectSwitch = await waitFor(() => {
      const el = screen.getByRole('switch', { name: '自动重连' }) as HTMLInputElement
      expect(el.disabled).toBe(false)
      return el
    })
    await act(async () => { fireEvent.click(reconnectSwitch) })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true))
    // patch 窗口（6s）内确有 peerlog POST 落进来（回归前提成立）
    await waitFor(() => expect(peerlogPosts).toBeGreaterThanOrEqual(3), { timeout: 12_000 })

    // 收尾刷新必须发生：旧实现会在这里卡死（peerlog 推了全局计数 → 判 job 型 → 跳）
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(listBeforeToggle + 1), { timeout: 12_000 })
    const afterRefresh = listCalls
    await act(async () => { await new Promise((r) => setTimeout(r, 800)) })
    expect(listCalls).toBe(afterRefresh) // 收尾刷新恰一次，无重复尾巴
    expect(jobPolls).toBeGreaterThan(0) // peerlog 的 job 轮询真的发生过
  })

  it('#5 job 轮询请求连续失败：console 迁移 error 态，不再永驻 running；结果未知不记「上次启动失败」', { timeout: 25_000 }, async () => {
    let jobCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-pollfail' } }
      if (body?.op === 'job') {
        jobCalls += 1
        if (jobCalls >= 2) return { status: 502, body: { error: '后台服务不可达：ECONNRESET' } }
        return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('启动').click() })
    // 操作台横幅出现（phase 已迁移 error），不是停在 running
    await waitFor(() => expect(screen.getByText('启动失败')).toBeTruthy(), { timeout: 8000 })
    expect(screen.getByText(/轮询失败/)).toBeTruthy()
    // 卡级横幅与结果未知提示：轮询丢失 ≠ 启动失败（R5#3）——不写「上次启动失败」，
    // 启动键不锁死成失败态。
    expect(screen.getAllByText(/后台服务不可达/).length).toBeGreaterThan(0)
    expect(screen.getByText(/启动结果未知/)).toBeTruthy()
    expect(screen.queryByText(/上次启动失败/)).toBeNull()
    // 收起态不许有「运行中」假象（console 已是 error）
    expect(screen.queryByText(/运行中/)).toBeNull()
  })

  it('#4 收起运行中的操作台：保留「运行中·N 秒」细行，点它回操作台', { timeout: 20_000 }, async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-slow' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' }, logTail: ['starting'] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText('启动', { selector: '.oc-card-title' })).toBeTruthy(), { timeout: 4000 })
    // release-sweep 台账修复护栏（22 号两处居中）：头行只留 .oc-stage-time 自己的
    // auto margin（秒表右贴「收起」，不再双 auto 悬中）；日志开合钮包在 .oc-row 真
    // 行盒里（.oc-col 直下的裸 kit 按钮被 align-items:stretch 拉满宽、文字顶到行中）。
    const headerRow = screen.getByText('启动', { selector: '.oc-card-title' }).closest('.oc-row')
    expect(headerRow).toBeTruthy()
    expect(headerRow!.querySelectorAll('.oc-push').length).toBe(0)
    expect(headerRow!.querySelector('.oc-stage-time')).toBeTruthy()
    expect(screen.getByText(/^连接日志/).closest('.oc-row')).toBeTruthy()
    // 收起 → 此前进度 UI 整体消失（H5§3.7#4 的隐形态）；现在留一行「运行中」
    await act(async () => { screen.getByText('收起').click() })
    await waitFor(() => expect(screen.getByText(/运行中/)).toBeTruthy())
    expect(screen.queryByText('启动', { selector: '.oc-card-title' })).toBeNull()
    // 点细行回操作台
    await act(async () => { screen.getByText(/运行中/).click() })
    await waitFor(() => expect(screen.getByText('启动', { selector: '.oc-card-title' })).toBeTruthy())
  })

  it('P3 回归（audit 台账）：阶段轨道连线过图标圆心——.oc-stage-icon 无全局 border-box，盒实宽 15+2 边框=17px、圆心 8.5px，连线 ::before 必须落在 left: calc(8rem / 14)（strip [8,9] 中心 8.5；曾落 7px 悬左 1px）', () => {
    const hereUrl = import.meta.url
    const here = hereUrl.startsWith('file:') ? dirname(fileURLToPath(hereUrl)) : join(process.cwd(), 'src', 'panel')
    const css = readFileSync(join(here, '..', 'shared', 'guest.css'), 'utf-8')
    expect(css).toMatch(/\.oc-stage-row:not\(:last-child\)::before\s*\{[^}]*left:\s*calc\(8rem \/ 14\)/)
  })

  it('窄宽守卫（19 号「详…」回归）：SubCard 摘要 flex-basis 0——行溢出时超额全记摘要、标题不缩；摘要保持 truncate 兜底', () => {
    const hereUrl = import.meta.url
    const here = hereUrl.startsWith('file:') ? dirname(fileURLToPath(hereUrl)) : join(process.cwd(), 'src', 'panel')
    const css = readFileSync(join(here, '..', 'shared', 'guest.css'), 'utf-8')
    expect(css).toMatch(/\.oc-subcard-summary\s*\{[^}]*flex:\s*1 1 0/)
    expect(css).toMatch(/\.oc-subcard-summary\s*\{[^}]*min-width:\s*0/)
  })

  it('#14 同卡互斥只封写操作：down 跑着时菜单里的升级项/保存禁用，日志/详情/打开界面豁免', { timeout: 10_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'down') return { status: 200, body: { jobId: 'job-down-slow' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('打开界面')).toBeTruthy())
    // 停止从「···」菜单发起（U3b⑤）
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('停止').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'down')).toBe(true))
    // down 是 job 型：操作台自动展开（label = 停止）
    await waitFor(() => expect(screen.getByText('停止', { selector: '.oc-card-title' })).toBeTruthy())

    // 写操作项在菜单里被锁（按钮时代的禁用语义搬到 MenuItem）；MenuItem 没有
    // title 槽，原因挂在触发器上（H3 规则 21 的降级口径）。评审⑪二轮：KitMenu
    // 把 title 写到 SDK 触发按钮本体——.oc-kit/.oc-menu-more 两层包裹在 guest.css
    // 里都是 display:contents（无生成盒），按钮才是生成盒的元素。
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('升级到 2.5.0')).toBeTruthy())
    const upgradeItem = screen.getByText('升级到 2.5.0').closest('button') as HTMLButtonElement
    expect(upgradeItem.disabled).toBe(true)
    expect(screen.getByText('更多').closest('button')?.getAttribute('title')).toMatch(/「停止」/)

    // 豁免：日志 / 打开界面 / 详情（SubCard 标题行）不被锁（job 最长 10 分钟，故障期恰需要它们）
    expect((screen.getByRole('button', { name: '日志' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: '打开界面' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: /^详情/ }) as HTMLButtonElement).disabled).toBe(false)

    // save 显式纳入：编辑表单的保存也被这把锁封住（busy 键不同，此前逃出互斥）
    await act(async () => { screen.getByText('编辑').click() })
    await waitFor(() => expect(screen.getByText('保存')).toBeTruthy())
    const saveBtn = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(saveBtn.closest('[title]')?.getAttribute('title')).toMatch(/「停止」/)
  })

  it('#14b 评审阻塞①：创建配对链接纳入写锁；豁免动作（日志）跑完也不放锁', { timeout: 15_000 }, async () => {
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
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' }).getAttribute('aria-busy')).toBe('true'))
    // 创建配对链接：loopback 的 openPairing 会直接发 pairlink 写——必须锁内
    const pairBtn = screen.getByRole('button', { name: '创建配对链接' }) as HTMLButtonElement
    expect(pairBtn.disabled).toBe(true)
    expect(pairBtn.closest('[title]')?.getAttribute('title')).toMatch(/正在执行「启动」/)

    // 关键回归：豁免动作（日志，scope 同为 row.id）跑完并删掉自己的 busy 槽，
    // 不许把在跑 job 的锁提前放掉——「启动」「创建配对链接」必须仍然禁用。
    await act(async () => { screen.getByText('日志').click() })
    await waitFor(() => expect(screen.getByText(/日志（三处/)).toBeTruthy())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'peerlog')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '创建配对链接' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('#14e 终审①：openPairing 发 pairlink job 期间（paircard 纳入 WRITE_BUSY_TEXT），同卡其余写按钮禁用', { timeout: 15_000 }, async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      // loopback 的 openPairing 直接发 pairlink 写 job——让 job 一直 running，
      // openPairing 就一直挂在 fn 里，paircard 写锁全程在位。
      if (body?.op === 'pairlink') return { status: 200, body: { jobId: 'job-paircard-lock' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    await act(async () => { screen.getByText('创建配对链接').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'pairlink')).toBe(true))
    // pairlink 在跑（paircard 写锁落位）：「启动」禁用且禁用原因指到「创建配对链接」
    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    await waitFor(() => expect(startBtn.disabled).toBe(true))
    expect(startBtn.closest('[title]')?.getAttribute('title')).toMatch(/正在执行「创建配对链接」/)
    // 反向（既有口径）：写锁内配对按钮自身也禁用——不许重入以 scope=row.id
    // 覆写 busy 槽把在跑 job 的锁提前放掉。
    expect((screen.getByRole('button', { name: '创建配对链接' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('#14c 评审阻塞②：plan 卡的「安装到远程机器」与「确认安装」纳入写锁', { timeout: 15_000 }, async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { jobId: 'job-up-lock2' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' }).getAttribute('aria-busy')).toBe('true'))
    // 检查更新（只读）豁免可点——现在从「···」菜单发起（U3b⑤）；开出的 plan 卡
    // 里两枚安装按钮必须在锁内
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('检查更新').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    const armBtn = screen.getByRole('button', { name: /安装到远程机器/ }) as HTMLButtonElement
    expect(armBtn.disabled).toBe(true)
    expect(armBtn.closest('[title]')?.getAttribute('title')).toMatch(/正在执行「启动」/)
    // 武装按钮禁用：点了也不出「确认安装」
    await act(async () => { armBtn.click() })
    expect(screen.queryByText('确认安装')).toBeNull()
  })

  it('#14d 评审⑪二轮：触发器禁用原因 title 挂在 SDK 触发按钮（生成盒）上——.oc-kit/.oc-menu-more 两层包裹都是 display:contents', { timeout: 15_000 }, async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'down') return { status: 200, body: { jobId: 'job-down-titlehost' } }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'running' } } }
      return { status: 200, body: {} }
    })
    await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(screen.getByText('打开界面')).toBeTruthy())
    // down（写操作）跑起来 → 写锁落位 → 「···」触发按钮带原因 title
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('停止').click() })
    await waitFor(() => expect(document.querySelector('.oc-menu-more button[title]')).toBeTruthy(), { timeout: 4000 })
    const titleHost = document.querySelector('.oc-menu-more button[title]') as HTMLElement | null
    expect(titleHost?.tagName).toBe('BUTTON')
    expect(titleHost?.getAttribute('title')).toMatch(/「停止」/)

    // 整份真实 guest.css 注入 jsdom（上轮评审抓过"只注入一条规则"的空转：title
    // 宿主所在的 .oc-kit 同文件里也是 display:contents，漏注入就假通过）。
    // （jsdom 环境下 import.meta.url 不是 file:，从 vitest root 推路径。）
    const hereUrl = import.meta.url
    const here = hereUrl.startsWith('file:') ? dirname(fileURLToPath(hereUrl)) : join(process.cwd(), 'src', 'panel')
    const css = readFileSync(join(here, '..', 'shared', 'guest.css'), 'utf-8')
    expect(/\.oc-kit\s*\{[^}]*display:\s*contents/.test(css)).toBe(true) // 前提自检：包裹层确实无盒
    expect(/\.oc-menu-more\s*\{[^}]*display:\s*contents/.test(css)).toBe(true)
    const style = document.createElement('style')
    style.textContent = css
    document.head.appendChild(style)
    const menuMore = titleHost!.closest('.oc-menu-more') as HTMLElement
    const kitWrap = titleHost!.closest('.oc-kit') as HTMLElement
    expect(menuMore).toBeTruthy()
    expect(kitWrap).toBeTruthy()
    // 两条包裹层规则真实生效（注入机制可用的证明）……
    expect(getComputedStyle(menuMore).display).toBe('contents')
    expect(getComputedStyle(kitWrap).display).toBe('contents')
    // ……而 title 宿主（SDK 触发按钮，.oc-sdk-btn inline-flex）是生成盒
    expect(getComputedStyle(titleHost!).display).not.toBe('contents')
  })

  it('#3 「放行并生成链接」没有点名地址时禁用并解释，不再静默 no-op', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') {
        // 不带 address 的 pairlink 也能 needsSudo（ops 层不区分 bind）——此时没有可重试的地址
        return { status: 200, body: { ok: false, detail: 'firewalld 拦着 2610/tcp，且当前用户没有免密 sudo', needsSudo: true, backend: 'firewalld' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('创建配对链接').click() })
    await waitFor(() => expect(screen.getByPlaceholderText('远程机器登录用户的 sudo 密码')).toBeTruthy())
    const retryBtn = screen.getByRole('button', { name: '放行并生成链接' }) as HTMLButtonElement
    expect(retryBtn.disabled).toBe(true)
    expect(retryBtn.closest('[title]')?.getAttribute('title')).toMatch(/没有点名/)
    await act(async () => { retryBtn.click() })
    // 点了也不再发第二次 pairlink（旧实现按钮活着但什么也不做）
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'pairlink')).toHaveLength(1)
  })

  it('#7 差异树选择改 KitCheck（选中保持中性）；详情设置开关仍是 switch', async () => {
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
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
    // 三区的叶子、目录、「删」列、配置项删除候选：全部是 checkbox，不再是开关
    expect(screen.getByRole('checkbox', { name: 'new.md' })).toBeTruthy()
    expect(screen.queryByRole('switch', { name: 'new.md' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'old.md' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'skill' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'provider:acc-provider' })).toBeTruthy()
    // 详情里的设置开关不受影响——设置不是选择
    await openDetails()
    expect(screen.getByRole('switch', { name: '自动重连' })).toBeTruthy()
  })

  it('#13 面板轻轮询：与状态区同节奏 15 秒，自动发现别处做的改动', async () => {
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
      // CLI 侧加了第二台：面板上没有任何动作发生，只能靠轮询发现
      listed = [STOPPED, ROW]
      await act(async () => { vi.advanceTimersByTime(15_000) })
      expect(screen.getByText('EL7 box')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('#16 配对卡「打开界面」有 isUp 门：实例停着禁用（死端口 URL 防呆）', async () => {
    const LINK = 'openchamber://connect?v=2&p=stopped'
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'pairlink') return { status: 200, body: { ok: true, detail: '配对链接已生成', link: LINK } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('创建配对链接').click() })
    await waitFor(() => expect(screen.getByTestId('pair-link-ubuntu@100.100.69.3').textContent).toContain('已遮罩'))
    await act(async () => { screen.getByText('显示').click() })
    await waitFor(() => expect(screen.getByText(LINK)).toBeTruthy())
    const openBtn = screen.getByRole('button', { name: '打开界面' }) as HTMLButtonElement
    expect(openBtn.disabled).toBe(true)
    expect(openBtn.closest('[title]')?.getAttribute('title')).toMatch(/没有在运行/)
    await act(async () => { openBtn.click() })
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'url')).toBe(false)
  })
})

describe('H7 U3a 文案/信息层级/状态页/安全 UX', () => {
  /** U3a①（H6-12）：FAIL 行存在 → 写盘主按钮禁用并自我解释（H3 规则 21）。 */
  const PLAN_REUSE_FAIL = {
    ...PLAN,
    provision: 'reuse' as const,
    actions: [
      '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
      'FAIL 运行时缺失——复用已安装下无法继续，把安装方式改回「推送安装」',
    ],
  }

  it('检查结果行改 .oc-sdk-row + ✓/✗/⚠ 图标；有 FAIL 行时写盘主按钮禁用并说明', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN_REUSE_FAIL }
      return { status: 200, body: {} }
    })
    const { container } = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    // D2：FAIL 闸是「需要处理」行动徽章的取材之一——徽章同屏亮起
    expect(screen.getByText('需要处理')).toBeTruthy()
    // 行语法（宿主 .oc-sdk-row）+ FAIL 行语义化（lead=FAIL，红 ✗ 图标）
    expect(container.querySelectorAll('.oc-sdk-row').length).toBeGreaterThan(4)
    expect(screen.getByText('未通过')).toBeTruthy()
    expect(screen.queryByText('FAIL')).toBeNull()
    expect(screen.getByText(/运行时缺失/)).toBeTruthy()
    // 未通过门：武装与确认两枚写盘按钮都禁用，title 说为什么
    const armBtn = screen.getByRole('button', { name: /检查（复用已安装/ }) as HTMLButtonElement
    expect(armBtn.disabled).toBe(true)
    expect(armBtn.closest('[title]')?.getAttribute('title')).toMatch(/未通过/)
  })

  it('终审R6#6：复用档缺运行时/OpenChamber 说「复用不推送」，不再说「安装时推送」', async () => {
    const REUSE_MISSING = {
      ...PLAN,
      provision: 'reuse' as const,
      runtime: undefined,
      app: undefined,
      actions: [
        '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
        'FAIL 运行时缺失——复用已安装下无法继续，把安装方式改回「推送安装」',
        'FAIL OpenChamber 缺失或版本不符（远程机器 缺失 ≠ 2.3.3）——改回「推送安装」',
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_MISSING }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.getAllByText('缺失——复用已安装不推送，要装请改回「推送安装」')).toHaveLength(2)
    expect(screen.queryByText('缺失——安装时随包推送')).toBeNull()
    expect(screen.queryByText('缺失——安装时推送')).toBeNull()
    expect(screen.getByText('复用已安装（不推字节）', { exact: false })).toBeTruthy()
  })

  it('无 FAIL 行时写盘主按钮可点（FAIL 门不误伤正常推装）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    const armBtn = screen.getByRole('button', { name: /安装到远程机器/ }) as HTMLButtonElement
    expect(armBtn.disabled).toBe(false)
    // 无 FAIL 行 → 行动徽章不亮
    expect(screen.queryByText('需要处理')).toBeNull()
  })

  it('凭据不一致（H6-31）：行内「同步凭据」直达按钮发 syncauth；无漂移不出现', async () => {
    const DRIFT_ROW = { ...ROW, status: { ...ROW.status, auth: { sync: 'drift', reason: '对端是旧凭据', at: Date.now() } } }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [DRIFT_ROW] } }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: true, detail: '凭据已写到远程 0600' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(/与控制端不一致/)).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncauth')).toBe(true))
  })

  it('终审②：凭据行直达「同步凭据」失败（ok:false）不再静默——落本卡错误横幅（配置卡未开也能看见）', async () => {
    const DRIFT_ROW = { ...ROW, status: { ...ROW.status, auth: { sync: 'drift', reason: '对端是旧凭据', at: Date.now() } } }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [DRIFT_ROW] } }
      if (body?.op === 'syncauth') return { status: 200, body: { ok: false, detail: 'ssh 写入失败：Permission denied' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText(/与控制端不一致/)).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据').click() })
    // 失败要看得见：卡级横幅（title「出错了」）+ 对端的 detail 原文
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy())
    expect(screen.getByText(/ssh 写入失败：Permission denied/)).toBeTruthy()
  })

  it('U3a③ 首屏骨架：读取中 3 张同构骨架卡（shimmer），列表到达整块替换', async () => {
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

  it('U3a③ 页错单一来源：横幅带「重试」+ 一句怎么启 service；组头不再说第二遍', async () => {
    let lists = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') {
        lists += 1
        return lists === 1
          ? { status: 502, body: { error: '后台服务不可达：connect ECONNREFUSED' } }
          : { status: 200, body: { instances: [ROW] } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('连不上 OCRC 的后台服务')).toBeTruthy())
    // 单一来源：组头计数不再重复报错（H6-03）
    expect(screen.queryByText('列表读取失败')).toBeNull()
    // 错误要给下一步：重试 + 怎么拉起 service
    expect(screen.getByText('重试')).toBeTruthy()
    expect(screen.getByText(/重启 OpenChamber 桌面端/)).toBeTruthy()
    await act(async () => { screen.getByText('重试').click() })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.queryByText('连不上 OCRC 的后台服务')).toBeNull()
  })

  it('U3a③ 空态居中（.oc-empty-center），不再卡在画面上三分之一（H6-01）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      return { status: 200, body: {} }
    })
    const view = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(view.container.querySelector('.oc-empty-center')).toBeTruthy())
    expect(screen.queryByText('正在读取…')).toBeNull()
  })

  it('U3a④ LAN 直连选项带暴露面警示行（bind=lan 时出现，loopback 不出现）', async () => {
    const LAN_ROW = { ...ROW, bind: 'lan' as const }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [LAN_ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    // 列表卡上不开警示（编辑表单里才开）；「访问范围」收在「高级（可选）」里（U3b⑥）
    expect(screen.queryByText(/暴露给同一局域网的所有设备/)).toBeNull()
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    expect(screen.queryByText(/暴露给同一局域网的所有设备/)).toBeNull()
    await act(async () => { screen.getByTestId('form-advanced-toggle').click() })
    await waitFor(() => expect(screen.getByText(/暴露给同一局域网的所有设备/)).toBeTruthy())
  })
})

// ── H7 U3b 结构改动：动作行重构 + 表单重构 ──────────────────────────────────
// 销账：H5§3.7 #1 启动双位并存、#2 升级双入口、#18 表单+列表并存。

describe('H7 U3b 动作行与表单结构', () => {
  it('#18 互斥策略：表单开着列表整体隐藏——编辑中点不到「启动」/「停止」，取消只有表单底部一枚', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())

    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    // 列表卡消失（互斥）：被编辑的机器不再在表单下方照常摆动作（H6-08 的病灶）
    await waitFor(() => expect(screen.queryByText('EL7 box')).toBeNull())
    expect(screen.queryByText('打开界面')).toBeNull()
    expect(screen.queryByText('更多')).toBeNull()
    // 「取消」全页只此一枚（H6-07：此前组头/表单底各一枚）；组头不出「添加服务器」
    expect(screen.getAllByText('取消')).toHaveLength(1)
    expect(screen.queryByText('添加服务器')).toBeNull()
    expect(screen.queryByText('刷新')).toBeNull()

    // 关表单：列表带着原状态回来
    await act(async () => { screen.getByText('取消').click() })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    expect(screen.getByText('打开界面')).toBeTruthy()
  })

  it('动作行至多 3 枚实按钮：在线+可升级态 = 打开界面/创建配对链接/日志，停止与升级只存在于菜单', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('打开界面')).toBeTruthy())
    // 实按钮三枚；H6-39 时代的一行 7-8 个动作收敛成这行 + ··· + 详情 ▾
    expect(screen.getByText('创建配对链接')).toBeTruthy()
    expect(screen.getByText('日志')).toBeTruthy()
    expect(screen.queryByText('停止')).toBeNull()
    expect(screen.queryByText('升级到 2.5.0')).toBeNull()
    expect(screen.queryByText('检查更新')).toBeNull()

    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('升级到 2.5.0')).toBeTruthy())
    expect(screen.getByText('停止')).toBeTruthy()
    // 在线卡没有「检查更新」菜单项（与旧动作行的摆出条件一致：只给未在线卡）
    expect(screen.queryByText('检查更新')).toBeNull()
  })

  it('条件字段随登录方式渲染：密码档才出现 SSH 密码格（D7 两节网格，连接节零位移）', async () => {
    const PW_ROW = { ...ROW, sshAuth: 'password' as const, hasSshPassword: true }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [PW_ROW] } }
      return { status: 200, body: {} }
    })
    const { container } = await act(async () => render(<RemoteInstance request={request} host={STUB_HOST} />))
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    await waitFor(() => expect(screen.getByText('SSH 密码')).toBeTruthy())
    // D7：登录节两列——登录方式 + SSH 密码；「连接」节 3 格不受影响（不再有
    // 空 cell 占位引起的跨节重排，H6-08 的目标由分节达成）
    const formGrids = container.querySelectorAll('.oc-form')
    expect(formGrids).toHaveLength(2)
    expect(formGrids[0]!.querySelectorAll('.oc-form-cell')).toHaveLength(3)
    const cells = formGrids[1]!.querySelectorAll('.oc-form-cell')
    expect(cells).toHaveLength(2)
    expect(cells[1]!.textContent).toContain('SSH 密码')
  })
})

// ── 差异表格与分段开关（方向 A；全局选项原则：≤5 选项用可见控件）─────────────

describe('差异表格与分段开关（方向 A）', () => {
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
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
  }

  it('汇总条胶囊：实时计数（推送/拉回/不生效/两边相同/凭据），随勾选与方向切换翻转', async () => {
    await openDiff()
    expect(screen.getByText('↑ 推送 2')).toBeTruthy()
    expect(screen.getByText('↓ 拉回 0')).toBeTruthy()
    expect(screen.getByText('1 个键推过去不生效')).toBeTruthy()
    expect(screen.getByText('两边相同 0')).toBeTruthy()
    expect(screen.getByText('凭据 仅控制端')).toBeTruthy()
    // changed.md 切「拉回来」→ 拉回胶囊 +1、推送胶囊 -1（与按钮计数同源）
    const pullSegs = screen.getAllByRole('radio', { name: '拉回来' })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    expect(screen.getByText('↑ 推送 1')).toBeTruthy()
    expect(screen.getByText('↓ 拉回 1')).toBeTruthy()
  })

  it('peer 分段开关「仅拉回 | 删除」：段选即改写处理方式（行警示着色 + 删徽章/胶囊），☑ 与段选联动', async () => {
    await openDiff()
    expect(screen.queryByText('删除 1')).toBeNull()
    // old.md 的处理段切「删除」（叶子行 = 该区最后一个同名 radio）
    const delSegs = screen.getAllByRole('radio', { name: '删除' })
    await act(async () => { delSegs[delSegs.length - 1]!.click() })
    // 行级联动：勾选列随段选亮起（☑=按当前段纳入操作）+ 行警示着色
    expect((screen.getByRole('checkbox', { name: 'old.md' }).getAttribute('aria-checked'))).toBe('true')
    expect(screen.getByText('old.md').closest('[data-danger="true"]')).toBeTruthy()
    // 区头删徽章 + 汇总条胶囊出现；拉回计数为 0（删除段不进拉回）
    expect(screen.getByText('删 1')).toBeTruthy()
    expect(screen.getByText('删除 1')).toBeTruthy()
    expect(screen.getByText('拉回所选（0）')).toBeTruthy()
    // 切回「仅拉回」：拉回候选恢复、删标志清零
    const pullOnlySegs = screen.getAllByRole('radio', { name: '仅拉回' })
    await act(async () => { pullOnlySegs[pullOnlySegs.length - 1]!.click() })
    expect(screen.getByRole('checkbox', { name: 'old.md' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText('删除 1')).toBeNull()
    expect(screen.getByText('拉回所选（1）')).toBeTruthy()
    // ☑ 取消 = 拉/删双清
    await act(async () => { screen.getByRole('checkbox', { name: 'old.md' }).click() })
    expect(screen.getByText('拉回所选（0）')).toBeTruthy()
    expect(screen.queryByText('删 1')).toBeNull()
  })

  it('表单分段开关（登录方式）：段选切「密码」出 SSH 密码格，选中项 hint 平移到分段下方', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('添加服务器').click() })
    // 默认密钥段：密钥 hint 可见（下拉弹层文案平移），无 SSH 密码格
    expect((screen.getByRole('radio', { name: '密钥' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('用本机 ~/.ssh 与 ssh-agent（不弹密码提示）')).toBeTruthy()
    expect(screen.queryByText('SSH 密码')).toBeNull()
    // 切「密码」段：SSH 密码格出现，hint 换密码档文案
    await act(async () => { screen.getByRole('radio', { name: '密码' }).click() })
    await waitFor(() => expect(screen.getByText('SSH 密码')).toBeTruthy())
    expect(screen.getByText(/密码只存在控制端本机记录/)).toBeTruthy()
    // 切回「密钥」段：密码格收起
    await act(async () => { screen.getByRole('radio', { name: '密钥' }).click() })
    await waitFor(() => expect(screen.queryByText('SSH 密码')).toBeNull())
  })
})

describe('终审R3 回归', () => {
  it('R3#1 编辑档保存校验失败：错误在表单卡内可见（列表被表单互斥隐藏）', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    await waitFor(() => expect(screen.getByText('保存')).toBeTruthy())
    // 清空主机 → 保存：前端拦截抛「需要主机地址」（错误 scope = form.id，不是 page）
    await act(async () => {
      fireEvent.input(screen.getByPlaceholderText('192.0.2.10 或主机名'), { target: { value: '' } })
    })
    await act(async () => { screen.getByText('保存').click() })
    // 表单还开着时就能看见错误——不能等用户点「取消」把行卡（error 渲染点）放出来
    await waitFor(() => expect(screen.getByText('需要主机地址')).toBeTruthy())
    expect(screen.getByText('保存')).toBeTruthy()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(false)
  })

  it('R3#1b 编辑档保存被服务端拒绝（patch 400）：错误同样在表单卡内可见', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'defaults') return { status: 200, body: DEFAULTS }
      if (body?.op === 'patch') return { status: 400, body: { error: '端口被占用' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('编辑').click() })
    await waitFor(() => expect(screen.getByText('保存')).toBeTruthy())
    await act(async () => { screen.getByText('保存').click() })
    await waitFor(() => expect(screen.getByText('端口被占用')).toBeTruthy())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'patch')).toBe(true)
    expect(screen.getByText('保存')).toBeTruthy()
  })

  it('R3#4/#7 默认遮罩不沿用：显示后收起再打开 / 重新生成都回到遮罩态', async () => {
    const LINK = 'openchamber://connect?v=2&p=secret-token'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') return { status: 200, body: { ok: true, detail: '配对链接已生成（远程实例在跑）', link: LINK } }
      if (body?.op === 'uipassword') return { status: 200, body: { uiPassword: 's3cret-pass', url: 'http://127.0.0.1:4610' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('创建配对链接')).toBeTruthy())

    // 配对链接：首次默认遮罩 → 显示全量 → 折叠（D1：折叠留摘要，内容离场）→
    // 重新打开（动作代际重挂重开）→ 又是遮罩（R3#4 复位改由动作与收起回调承接）
    await act(async () => { screen.getByText('创建配对链接').click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain('已遮罩'))
    await act(async () => { screen.getByText('显示').click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain(LINK))
    await act(async () => { (screen.getByRole('button', { name: /^配对链接/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.queryByTestId(`pair-link-${ROW.id}`)).toBeNull())
    await act(async () => { screen.getByText('创建配对链接').click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain('已遮罩'))
    expect(screen.queryByText(LINK)).toBeNull()
    // 展示态下「重新创建」（重新生成新 token）也必须回到遮罩
    await act(async () => { screen.getByText('显示').click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain(LINK))
    await act(async () => { screen.getByText('重新创建').click() })
    await waitFor(() => expect(screen.getByTestId(`pair-link-${ROW.id}`).textContent).toContain('已遮罩'))
    expect(screen.queryByText(LINK)).toBeNull()
    await act(async () => { (screen.getByRole('button', { name: /^配对链接/ }) as HTMLButtonElement).click() })

    // 界面密码：展开 → 显示 → 折叠（收起回调复位遮罩态）→ 菜单重开再展开 → 仍是遮罩
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('界面密码').click() })
    await waitFor(() => expect(screen.getByText(/界面密码（只在控制端本地）/)).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^界面密码/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByTestId(`secret-value-${ROW.id}`).textContent).toContain('••'))
    await act(async () => { screen.getByText('显示').click() })
    await waitFor(() => expect(screen.getByText('s3cret-pass')).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^界面密码/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.queryByText('s3cret-pass')).toBeNull())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('界面密码').click() })
    await waitFor(() => expect(screen.getByText(/界面密码（只在控制端本地）/)).toBeTruthy())
    await act(async () => { (screen.getByRole('button', { name: /^界面密码/ }) as HTMLButtonElement).click() })
    await waitFor(() => expect(screen.getByTestId(`secret-value-${ROW.id}`).textContent).toContain('••'))
    expect(screen.queryByText('s3cret-pass')).toBeNull()
  })

  it('R3#6 ssh 不可达的「检查更新」不放掉启动失败闸（lastFail 只在可达对账成功后清）', async () => {
    const UNREACHABLE = { ...PLAN, reachable: false, sshError: '登录 root@10.0.0.5:22 失败（密钥登录，不弹提示）', engineCandidates: [], actions: [] }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 200, body: { ok: false, detail: '隧道端口被占' } }
      if (body?.op === 'plan') return { status: 200, body: UNREACHABLE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy())
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('检查更新').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'plan')).toBe(true)
    // 检查结果明写 ssh 不可达 → 没弄清原因，旧失败记录必须留着，启动键仍禁用
    expect(screen.getAllByText(/连不上远程机器/).length).toBeGreaterThan(0)
    expect(screen.getByText(/上次启动失败/)).toBeTruthy()
    expect((screen.getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('R3#5 ignore/unignore 纳入写锁：同步 job 在跑时忽略入口禁用；ignore 执行中启动键禁用', { timeout: 20_000 }, async () => {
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
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' })).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('new.md')).toBeTruthy())
    // 忽略表 × 按钮（raw button）与树上的「忽略」按钮初始可用
    const patternSpan = screen.getByText('**/__pycache__/')
    const xBtn = patternSpan.parentElement!.querySelector('button') as HTMLButtonElement
    expect(xBtn.disabled).toBe(false)
    const ignoreBtn = screen.getByRole('button', { name: '忽略' }) as HTMLButtonElement
    expect(ignoreBtn.disabled).toBe(false)

    // (a) ignore 自己执行时是写操作：ignoreadd 挂起期间启动键被写锁禁
    await act(async () => { ignoreBtn.click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'ignoreadd')).toBe(true))
    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    await waitFor(() => expect(startBtn.disabled).toBe(true))
    expect(startBtn.closest('[title]')?.getAttribute('title')).toMatch(/正在执行「添加忽略规则」/)
    await act(async () => { releaseIgnore!() })
    await waitFor(() => expect(startBtn.disabled).toBe(false))

    // (b) 其它写 job（同步配置）在跑时：忽略入口全部禁用 + 原因 title
    await act(async () => { screen.getByText(/同步配置（推 1）/).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'syncconfig')).toBe(true))
    await waitFor(() => expect((screen.getByRole('button', { name: '忽略' }) as HTMLButtonElement).disabled).toBe(true))
    const ignoreBtnLocked = screen.getByRole('button', { name: '忽略' }) as HTMLButtonElement
    expect(ignoreBtnLocked.closest('[title]')?.getAttribute('title')).toMatch(/正在执行「同步配置」/)
    const xBtnLocked = screen.getByText('**/__pycache__/').parentElement!.querySelector('button') as HTMLButtonElement
    expect(xBtnLocked.disabled).toBe(true)
    expect(xBtnLocked.getAttribute('title')).toMatch(/正在执行「同步配置」/)
  })

  it('R3#6b engineError 同一条长文案只出现一次：reuse 档 FAIL 行带走它，不叠「OpenCode 版本要求」横幅', async () => {
    const ERR = '远程机器上没有找到符合要求的 OpenCode v2'
    const REUSE_FAIL = {
      ...PLAN,
      provision: 'reuse' as const,
      engineError: ERR,
      actions: [
        '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
        `FAIL OpenCode 版本不符合要求（需要 v2）：${ERR}`,
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_FAIL }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.getAllByText(new RegExp(ERR))).toHaveLength(1)
    expect(screen.queryByText('OpenCode 版本要求')).toBeNull()
  })

  it('R3#6c push 档没有 FAIL 行时 engineError 由「OpenCode 版本要求」横幅说一遍', async () => {
    const ERR = '远程机器上没有找到符合要求的 OpenCode v2'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.getAllByText(new RegExp(ERR))).toHaveLength(1)
    expect(screen.getByText('OpenCode 版本要求')).toBeTruthy()
  })

  it('R3#10 同步预览块的配置文档名跟 plan.basename 走（opencode.jsonc 不再硬编码 opencode.json）', async () => {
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
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
    expect(screen.getByText(/合并进远程的 opencode\.jsonc/)).toBeTruthy()
    expect(screen.queryByText(/合并进远程的 opencode\.json——/)).toBeNull()
  })

  it('R4#1 同步凭据第二次失败：配置卡里上一条「OK …」回显必须消失（不与卡级错误横幅同屏矛盾）', async () => {
    let syncCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') {
        syncCalls += 1
        return syncCalls === 1
          ? { status: 200, body: { ok: true, detail: '凭据已写到远程 0600' } }
          : { status: 200, body: { ok: false, detail: 'ssh 写入失败：Permission denied' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getByText('成功：凭据已写到远程 0600')).toBeTruthy())
    // 第二次失败：旧 OK 行必须被清掉，只留卡级错误横幅与失败详情
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy())
    expect(screen.queryByText('成功：凭据已写到远程 0600')).toBeNull()
    expect(screen.getByText(/ssh 写入失败：Permission denied/)).toBeTruthy()
  })
})

describe('终审R5 回归', () => {
  it('R5#1 同步凭据 op 抛错（POST/job 失败）：配置卡里上一条 OK 回显同样要清掉', async () => {
    let syncCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') {
        syncCalls += 1
        if (syncCalls === 1) return { status: 200, body: { ok: true, detail: '凭据已写到远程 0600' } }
        return { status: 502, body: { error: '后台服务不可达：ECONNRESET' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getByText('成功：凭据已写到远程 0600')).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy())
    expect(screen.queryByText('成功：凭据已写到远程 0600')).toBeNull()
    expect(screen.getAllByText(/后台服务不可达/).length).toBeGreaterThan(0)
  })

  it('R5#6 ssh 不可达的检查结果不再把 undefined 渲染成对端事实（缺失/版本不符合/推送安装）', async () => {
    const UNREACHABLE = { reachable: false, sshError: '登录 root@10.0.0.5:22 失败（密钥登录，不弹提示）', engineCandidates: [], actions: [], url: '' }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: UNREACHABLE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('检查并安装')).toBeTruthy())
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(screen.getAllByText(/连不上远程机器/).length).toBeGreaterThan(0)
    // 对端信息未探测 → 不许断言「缺失 / 版本不符合 / 按 glibc 判定 / 推送安装」
    expect(screen.queryByText('缺失——安装时随包推送')).toBeNull()
    expect(screen.queryByText('缺失——安装时推送')).toBeNull()
    expect(screen.queryByText('版本不符合要求（需要 v2）')).toBeNull()
    expect(screen.queryByText(/按 glibc .* 判定/)).toBeNull()
    expect(screen.getByText(/没探测到它/)).toBeTruthy()
    const installBtn = screen.getByRole('button', { name: /安装到远程机器/ }) as HTMLButtonElement
    expect(installBtn.disabled).toBe(true)
    expect(installBtn.closest('[title]')?.getAttribute('title')).toMatch(/连不上远程机器/)
  })

  it('R5#5 键值行长文本：Row 带 oc-row-wrap 且 title/sub 的完整文本进 title 属性（不靠截断）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: PLAN }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    expect(document.querySelector('.oc-sdk-row.oc-row-wrap')).toBeTruthy()
    const hits = screen.getAllByText(/推送锁定版本的 OpenCode/)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.getAttribute('title')).toContain('推送锁定版本的 OpenCode')
  })
})

describe('终审R7 回归（同步回显/并发 busy/复用确认/重复前缀）', () => {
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

  it('R7#1：syncConfigNow 抛错时清掉上一条 OK 回显，不与卡级错误横幅同屏（含试运行）', async () => {
    let syncCalls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: R7_DIFF }
      if (body?.op === 'syncconfig') {
        syncCalls += 1
        if (syncCalls === 1) return { status: 200, body: { ok: true, detail: '试运行通过' } }
        return { status: 502, body: { error: '后台服务不可达' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
    await act(async () => { screen.getByText('试运行（不写远程机器）').click() })
    await waitFor(() => expect(screen.getByText('成功：试运行通过')).toBeTruthy())
    await act(async () => { screen.getByText(/同步配置（推/).click() })
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy())
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'syncconfig')).toHaveLength(2)
    expect(screen.queryByText('成功：试运行通过')).toBeNull()
  })

  it('R7#1：pullNow 抛错时同样清掉上一条 OK 回显', async () => {
    let pullCalls = 0
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: R7_DIFF }
      if (body?.op === 'pullfiles') {
        pullCalls += 1
        if (pullCalls === 1) return { status: 200, body: { ok: true, detail: '拉回试运行通过' } }
        return { status: 502, body: { error: '后台服务不可达' } }
      }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
    // changed.md 方向从「推过去」切到「拉回来」（分段开关）→ 拉回列表有 1 个
    const pullSegs = screen.getAllByRole('radio', { name: '拉回来' })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    await act(async () => { screen.getByText('试运行拉取').click() })
    await waitFor(() => expect(screen.getByText('成功：拉回试运行通过')).toBeTruthy())
    await act(async () => { screen.getByText('拉回所选（1）').click() })
    await act(async () => { screen.getByText('确认拉回 1 个（覆盖本机 1 个，先快照）').click() })
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy())
    expect(pullCalls).toBe(2)
    expect(screen.queryByText('成功：拉回试运行通过')).toBeNull()
  })

  it('R7#2：启动 job 在跑时点日志，不覆写/删除 up 的 busy 槽（loading 与 R6#14 提示保持）', { timeout: 20_000 }, async () => {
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
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByRole('button', { name: '启动' }).getAttribute('aria-busy')).toBe('true'))
    expect(screen.queryByText(/启动 → 创建配对链接/)).toBeNull()
    await act(async () => { screen.getByText('日志').click() })
    await waitFor(() => expect(screen.getByText(/日志（三处/)).toBeTruthy())
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'peerlog')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    // 日志（只读豁免）收尾后，up 仍是 loading，提示也不再冒出「下一步：启动」
    expect(screen.getByRole('button', { name: '启动' }).getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByText(/启动 → 创建配对链接/)).toBeNull()
  })

  it('R7#6：复用档干净 plan 的确认行是「确认检查」，不再说写盘/确认安装', async () => {
    const REUSE_OK = {
      ...PLAN,
      provision: 'reuse' as const,
      engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
      engineError: undefined,
      actions: [
        '复用已安装：不推送任何字节（运行时 / OpenChamber / OpenCode 都保持远程机器现状）',
        '检查通过，可以直接启动',
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: REUSE_OK }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    await act(async () => { screen.getByText('检查（复用已安装：不写远程机器）').click() })
    await waitFor(() => expect(screen.getByText('确认检查')).toBeTruthy())
    expect(screen.getByText(/复用已安装不写远程机器——只检查/)).toBeTruthy()
    expect(screen.queryByText(/会在远程机器写盘/)).toBeNull()
    expect(screen.queryByText('确认安装')).toBeNull()
  })

  it('R8#1：status=disabled 的已安装实例不摆可点启动/检查更新，不写 lastFail', async () => {
    const DISABLED = {
      ...ROW,
      enabled: false,
      status: { ...ROW.status, state: 'disabled', detail: '已停用——不自动探测/恢复（ocrc remote set user@192.0.2.10 --enabled true 重新启用）' },
    }
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [DISABLED] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getAllByText('已停用').length).toBeGreaterThanOrEqual(2))
    // 已停用主按钮禁用并说明如何启用；没有可点的「启动」/「检查更新」
    const disabledBtn = screen.getByRole('button', { name: '已停用' }) as HTMLButtonElement
    expect(disabledBtn.disabled).toBe(true)
    expect(disabledBtn.closest('[title]')?.getAttribute('title')).toContain('ocrc remote set user@192.0.2.10 --enabled true')
    expect(screen.getByText('已停用——不自动探测/恢复（ocrc remote set user@192.0.2.10 --enabled true 重新启用）')).toBeTruthy()
    expect(screen.queryByText(/<id>/)).toBeNull()
    expect(screen.queryByRole('button', { name: '启动' })).toBeNull()
    await act(async () => { screen.getByText('更多').click() })
    expect(screen.queryByText('检查更新')).toBeNull()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'up' || (c.body as { op?: string })?.op === 'plan')).toBe(false)
  })

  it('R8#1：停用 409 不写入 lastFail（启动键不被锁死成「上次启动失败」）', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 409, body: { error: '实例已停用——先运行 ocrc remote set ubuntu@100.100.69.3 --enabled true 启用，再启动' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy())
    expect(screen.getByText(/实例已停用/)).toBeTruthy()
    expect(screen.queryByText(/上次启动失败/)).toBeNull()
    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(false)
    expect(startBtn.closest('[title]')?.getAttribute('title') ?? '').not.toMatch(/上次启动失败/)
  })

  it('R7#15：启动失败文案自带「启动失败：」时不再叠成「上次启动失败——启动失败：」', async () => {
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'up') return { status: 502, body: { error: '启动失败：远程机器上没有可用的运行时' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText(/上次启动失败——远程机器上没有可用的运行时/)).toBeTruthy())
    expect(screen.queryByText(/上次启动失败——启动失败/)).toBeNull()
    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    expect(startBtn.closest('[title]')?.getAttribute('title')).toContain('上次启动失败——远程机器上没有可用的运行时')
    expect(startBtn.closest('[title]')?.getAttribute('title')).not.toContain('上次启动失败——启动失败')
  })

  it('终审R9#3/R5#2：写锁与 busy 等收尾刷新落完才释放（刷新在途按钮仍禁用）', async () => {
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
      if (body?.op === 'down') return { status: 200, body: { ok: true, detail: '已停' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('停止')).toBeTruthy())
    await act(async () => { screen.getByText('停止').click() })
    await waitFor(() => expect(listCalls).toBe(2))
    // 收尾 refresh 还挂在 await 上：写锁仍在位（旧实现先释放锁再刷新，按钮已可点）
    const pairBtn = screen.getByRole('button', { name: '创建配对链接' }) as HTMLButtonElement
    expect(pairBtn.disabled).toBe(true)
    expect(pairBtn.closest('[title]')?.getAttribute('title')).toMatch(/正在执行「停止」/)
    await act(async () => { releaseRefresh!() })
    await waitFor(() => expect(pairBtn.disabled).toBe(false))
  })

  it('终审R9#3/R4#3：refresh 的 await 落地时已卸载 → 不 dispatch、不告警', async () => {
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

  it('终审R9#3/R4#3：写动作收尾刷新在途时卸载 → 不释放锁/不再 dispatch、不告警', async () => {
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
      if (body?.op === 'down') return { status: 200, body: { ok: true, detail: '已停' } }
      return { status: 200, body: {} }
    })
    let view: { unmount: () => void } | undefined
    await act(async () => { view = render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('停止')).toBeTruthy())
    await act(async () => { screen.getByText('停止').click() })
    await waitFor(() => expect(listCalls).toBe(2))
    view!.unmount()
    await act(async () => { releaseRefresh!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('终审R9#3/R4#3：op 首次 await 期间卸载 → 不再 patchCard、不启动轮询', async () => {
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
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'up')).toBe(true))
    view!.unmount()
    await act(async () => { releasePost!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(jobCalls).toBe(0)
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('终审R9#3：pairlink ok:false 非 needsSudo 的 detail 只在「没拿到链接」横幅出现一次', async () => {
    const DETAIL = '本地转发 127.0.0.1:4610 起不来或远程机器不可达——先启动实例（配对链接要求它在跑）'
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'pairlink') return { status: 200, body: { ok: false, detail: DETAIL } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('创建配对链接').click() })
    await waitFor(() => expect(screen.getByText('没拿到链接')).toBeTruthy())
    expect(screen.getAllByText(DETAIL)).toHaveLength(1)
  })


  it('终审R11#1：change 区取消勾选后切换推/拉方向保持未勾选（不重新选中）', async () => {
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
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText(/配置差异（控制端 ↔ 远程机器/)).toBeTruthy())
    const box = () => screen.getByRole('checkbox', { name: 'changed.md' })
    const isChecked = () => box().getAttribute('aria-checked') === 'true'
    expect(isChecked()).toBe(true)
    expect(screen.getByText('同步配置（推 2）')).toBeTruthy()
    await act(async () => { box().click() })
    expect(isChecked()).toBe(false)
    expect(screen.getByText('同步配置（推 1）')).toBeTruthy()
    expect(screen.getByText('拉回所选（0）')).toBeTruthy()
    const pushSegs = screen.getAllByRole('radio', { name: '拉回来' })
    await act(async () => { pushSegs[pushSegs.length - 1]!.click() })
    expect(isChecked()).toBe(false)
    expect(screen.getByText('同步配置（推 1）')).toBeTruthy()
    expect(screen.getByText('拉回所选（0）')).toBeTruthy()
    const pullSegs = screen.getAllByRole('radio', { name: '推过去' })
    await act(async () => { pullSegs[pullSegs.length - 1]!.click() })
    expect(isChecked()).toBe(false)
    expect(screen.getByText('同步配置（推 1）')).toBeTruthy()
    await act(async () => { box().click() })
    expect(isChecked()).toBe(true)
    const pushSegs2 = screen.getAllByRole('radio', { name: '拉回来' })
    await act(async () => { pushSegs2[pushSegs2.length - 1]!.click() })
    expect(isChecked()).toBe(true)
    expect(screen.getByText('拉回所选（1）')).toBeTruthy()
  })

  it('终审R11#2：job 形态成功后下一次 sync-auth 初始 POST 失败清掉操作台成功 chip', { timeout: 20_000 }, async () => {
    let syncCalls = 0
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [ROW] } }
      if (body?.op === 'configdiff') return { status: 200, body: DIFF_MIN }
      if (body?.op === 'syncauth') {
        syncCalls += 1
        if (syncCalls === 1) return { status: 200, body: { jobId: 'job-auth-r11' } }
        return { status: 502, body: { error: '后台服务不可达：ECONNRESET' } }
      }
      if (body?.op === 'job') return { status: 200, body: { job: { state: 'done', result: { ok: true, detail: '凭据已写到远程 0600' } }, logTail: ['syncing'] } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('EL7 box')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('同步凭据（auth.json）')).toBeTruthy())
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getByText('成功：凭据已写到远程 0600')).toBeTruthy(), { timeout: 5000 })
    expect(screen.getByTestId('console-' + ROW.id)).toBeTruthy()
    expect(calls.some((c) => (c.body as { op?: string })?.op === 'job')).toBe(true)
    await act(async () => { screen.getByText('同步凭据（auth.json）').click() })
    await waitFor(() => expect(screen.getByText('出错了')).toBeTruthy(), { timeout: 4000 })
    expect(screen.queryByText('成功：凭据已写到远程 0600')).toBeNull()
    expect(screen.queryByTestId('console-' + ROW.id)).toBeNull()
    expect(screen.getAllByText(/后台服务不可达/).length).toBeGreaterThan(0)
  })

  it('终审R11#3：先发后至的旧 list 响应不覆盖较新行状态（序号保护）', async () => {
    let listCalls = 0
    let releaseOld: (() => void) | undefined
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve })
    const STOPPED_R = { ...STOPPED, id: 'race@peer', name: '竞态机' }
    const ONLINE_R = { ...STOPPED_R, status: { ...STOPPED_R.status, state: 'online', detail: '远程实例已就绪（转发由桌面应用持有）' } }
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
    await waitFor(() => expect(screen.getByText('竞态机')).toBeTruthy())
    expect(screen.getByRole('button', { name: '启动' })).toBeTruthy()
    await act(async () => { screen.getByText('刷新').click() })
    await waitFor(() => expect(listCalls).toBe(2))
    // 用「更多 → 检查更新」触发第二次收尾刷新（旧 15s 轮询/刷新仍在途）
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('检查更新')).toBeTruthy())
    await act(async () => { screen.getByText('检查更新').click() })
    await waitFor(() => expect(screen.getByRole('button', { name: '打开界面' })).toBeTruthy())
    await act(async () => { releaseOld!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(screen.getByRole('button', { name: '打开界面' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '启动' })).toBeNull()
  })

  it('终审R11#4：job 启动后 1s sleep 期间卸载不再发出轮询/返回 done', { timeout: 10_000 }, async () => {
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
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'up')).toBe(true))
    await waitFor(() => expect(screen.getByTestId('console-' + STOPPED.id)).toBeTruthy())
    view!.unmount()
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)) })
    expect(jobCalls).toBe(0)
    expect(errors).toEqual([])
    spy.mockRestore()
  })

  it('终审R11#4：非 job POST 期间卸载不再继续发后续请求', async () => {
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
    await act(async () => { screen.getByText('更多').click() })
    await act(async () => { screen.getByText('配置差异与同步').click() })
    await waitFor(() => expect(screen.getByText('new.md')).toBeTruthy())
    const diffCallsBefore = calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff').length
    await act(async () => { screen.getByRole('button', { name: '忽略' }).click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'ignoreadd')).toBe(true))
    view!.unmount()
    await act(async () => { releaseIgnore!() })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    const diffCallsAfter = calls.filter((c) => (c.body as { op?: string })?.op === 'configdiff').length
    expect(diffCallsAfter).toBe(diffCallsBefore)
  })

  it('终审R11#8：plan 结论为「推送会跳过」时确认行不再说会在远程机器写盘', async () => {
    const NO_WRITE = {
      ...PLAN,
      provision: 'push' as const,
      engine: { path: '/home/user/.ocrc/remote/engine/opencode', version: '2.0.27' },
      engineError: undefined,
      actions: [
        '运行时与 OpenChamber 都在位，推送会跳过',
        '启动实例：OpenChamber 监听 127.0.0.1:2610',
      ],
    }
    const { request } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [FRESH] } }
      if (body?.op === 'plan') return { status: 200, body: NO_WRITE }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('检查并安装')).toBeTruthy())
    await act(async () => { screen.getByText('检查并安装').click() })
    await waitFor(() => expect(screen.getByText('检查结果（只读，不写远程机器）')).toBeTruthy())
    await act(async () => { screen.getByText(/安装到远程机器/).click() })
    await waitFor(() => expect(screen.getByText(/不会写远程机器（只更新本机记录）——确认继续？/)).toBeTruthy())
    expect(screen.queryByText(/会在远程机器写盘/)).toBeNull()
  })

})

describe('启动缺备件同意卡与升级保留旧版（0ec0540c 面板补齐）', () => {
  /** up 的 needsConsent 走 job 协议（service 的 start 包装）：202 + jobId，
   *  轮询收尾时 result 带 needsConsent + actions 清单（桥端零写入）。 */
  const CONSENT_ACTIONS = [
    '推送 OpenChamber 2.3.3 到 ~/.ocrc/remote/openchamber/2.3.3（按版本分目录；升级成功后自动清理旧版本槽位，--keep-old 可保留）',
    '安装锁定版本的 OpenCode 2.0.27 到 ~/.ocrc/remote/engine/opencode（远程机器现有 v1 一律不动）',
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
                  detail: '启动前置条件不满足（缺 OpenChamber 2.3.3 + OpenCode 引擎）——将推送缺失组件到远端，加 --yes 执行（或 --dry-run 预演）',
                },
              },
            },
          }
        }
        return { status: 200, body: { job: { state: 'done', result: override?.secondResult ?? { ok: true, detail: '在线 http://127.0.0.1:4612（OpenChamber 2.3.3）' } } } }
      }
      return { status: 200, body: {} }
    })
    return { request, calls, upPayloads, upCount: () => upCount }
  }

  it('up 缺备件回 needsConsent：卡片摆清单 + 确认控件；不写「上次启动失败」、启动键不被锁；取消不重发', async () => {
    const { request, upCount } = upScenario()
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })

    // needsConsent ≠ 失败：同意卡出现（清单 + 两枚控件），不落「上次启动失败」。
    await waitFor(() => expect(screen.getByText('启动缺备件——先备货再启动？')).toBeTruthy(), { timeout: 4000 })
    expect(screen.getByText('将推送的组件')).toBeTruthy()
    expect(screen.getByText(/推送 OpenChamber 2\.3\.3/)).toBeTruthy()
    expect(screen.getByText(/安装锁定版本的 OpenCode 2\.0\.27/)).toBeTruthy()
    expect(screen.getByText('先备货再启动')).toBeTruthy()
    expect(screen.queryByText(/上次启动失败/)).toBeNull()
    const startBtn = screen.getByRole('button', { name: '启动' }) as HTMLButtonElement
    expect(startBtn.disabled).toBe(false)

    // 取消：卡清掉，不发第二次 up。
    await act(async () => { screen.getByText('取消').click() })
    await waitFor(() => expect(screen.queryByText('启动缺备件——先备货再启动？')).toBeNull())
    expect(upCount()).toBe(1)
  })

  it('确认「先备货再启动」：带 confirm:true 重发 up，成功后同意卡清掉', async () => {
    const { request, calls, upPayloads } = upScenario()
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText('先备货再启动')).toBeTruthy(), { timeout: 4000 })

    await act(async () => { screen.getByText('先备货再启动').click() })
    await waitFor(() => expect(upPayloads).toHaveLength(2))
    expect(upPayloads[1]).toMatchObject({ confirm: true })
    // 第二次启动成功 → 同意卡随事实消失。
    await waitFor(() => expect(screen.queryByText('启动缺备件——先备货再启动？')).toBeNull(), { timeout: 4000 })
    const ups = calls.filter((c) => (c.body as { op?: string })?.op === 'up')
    expect(ups).toHaveLength(2)
    // 无自动重试：成功后不再有第三次 up。
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)) })
    expect(calls.filter((c) => (c.body as { op?: string })?.op === 'up')).toHaveLength(2)
  })

  it('确认后备货失败：落「上次启动失败」与卡级错误，同意卡清掉（不滞留旧清单）', async () => {
    const { request, upPayloads } = upScenario({ secondResult: { ok: false, detail: '自动备货失败：推送中断' } })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    await waitFor(() => expect(screen.getByText('启动')).toBeTruthy())
    await act(async () => { screen.getByText('启动').click() })
    await waitFor(() => expect(screen.getByText('先备货再启动')).toBeTruthy(), { timeout: 4000 })
    await act(async () => { screen.getByText('先备货再启动').click() })
    await waitFor(() => expect(upPayloads).toHaveLength(2))
    await waitFor(() => expect(screen.getByText(/上次启动失败/)).toBeTruthy(), { timeout: 4000 })
    expect(screen.queryByText('启动缺备件——先备货再启动？')).toBeNull()
  })

  it('升级确认块：默认「自动清理旧版本槽位」；「保留旧版本槽位」开关打开后横幅换口径、payload 带 keepOld:true', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: true, changed: true, from: '2.3.3', to: '2.5.0', detail: '升级完成；重启装载：online' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    // D2：升级事实在详情区（信息行）——先展开详情
    await openDetails()
    await waitFor(() => expect(screen.getByText('可升级到 2.5.0')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('升级到 2.5.0')).toBeTruthy())
    await act(async () => { screen.getByText('升级到 2.5.0').click() })
    await waitFor(() => expect(screen.getByText('确认升级到 2.5.0')).toBeTruthy())

    // 默认关 = 自动清理旧版本槽位（CLI/面板既有口径）。
    expect(screen.getByText(/升级成功后自动清理旧版本槽位/)).toBeTruthy()
    expect(screen.queryByText(/保留旧版本槽位——出问题可回退到旧版/)).toBeNull()
    const keepSwitch = screen.getByRole('switch', { name: '保留旧版本槽位' }) as HTMLInputElement
    expect(keepSwitch.getAttribute('aria-checked')).toBe('false')

    // 打开开关：横幅换「保留」口径；确认后 payload 带 keepOld:true。
    await act(async () => { fireEvent.click(keepSwitch) })
    await waitFor(() => expect(screen.getByText(/升级成功后保留旧版本槽位——出问题可回退到旧版/)).toBeTruthy())
    await act(async () => { screen.getByText('确认升级到 2.5.0').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgrade = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgrade?.body).toMatchObject({ id: STOPPED.id, payload: { to: '2.5.0', keepOld: true } })
  })

  it('升级确认默认路径（开关不动）：payload 不带 keepOld，manager 走自动清尾', async () => {
    const { request, calls } = fakeRequest((call) => {
      const body = call.body as { op?: string } | undefined
      if (body?.op === 'list') return { status: 200, body: { instances: [STOPPED] } }
      if (body?.op === 'defaults') return { status: 200, body: { ...DEFAULTS, latestPack: { version: '2.5.0' } } }
      if (body?.op === 'upgrade') return { status: 200, body: { ok: true, changed: true, from: '2.3.3', to: '2.5.0', detail: '升级完成；重启装载：online' } }
      return { status: 200, body: {} }
    })
    await act(async () => { render(<RemoteInstance request={request} host={STUB_HOST} />) })
    // D2：升级事实在详情区（信息行）——先展开详情
    await openDetails()
    await waitFor(() => expect(screen.getByText('可升级到 2.5.0')).toBeTruthy())
    await act(async () => { screen.getByText('更多').click() })
    await waitFor(() => expect(screen.getByText('升级到 2.5.0')).toBeTruthy())
    await act(async () => { screen.getByText('升级到 2.5.0').click() })
    await waitFor(() => expect(screen.getByText('确认升级到 2.5.0')).toBeTruthy())
    await act(async () => { screen.getByText('确认升级到 2.5.0').click() })
    await waitFor(() => expect(calls.some((c) => (c.body as { op?: string })?.op === 'upgrade')).toBe(true))
    const upgrade = calls.find((c) => (c.body as { op?: string })?.op === 'upgrade')
    expect(upgrade?.body).toMatchObject({ id: STOPPED.id, payload: { to: '2.5.0' } })
    const payload = (upgrade?.body as { payload?: { keepOld?: boolean } } | undefined)?.payload
    expect(payload?.keepOld).toBeUndefined()
  })
})
