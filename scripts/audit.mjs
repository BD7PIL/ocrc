#!/usr/bin/env node
/**
 * 逐组件视觉/动线评审的**流水线**：按固定清单驱动预览，每个组件一个状态一张截图。
 *
 *   node scripts/audit.mjs                 # 起预览 + 出全套截图到 preview/audit/
 *   node scripts/audit.mjs --only 15       # 只跑序号含 15 的项
 *   node scripts/audit.mjs --no-serve      # 复用已在跑的预览（OCRC_PREVIEW_PORT）
 *
 * 清单 = `preview/audit/README.md` 里那张表（**组件 × 状态**）。没有它，"看过每个
 * 组件"只是一句声明；有了它，每次改动都能拿到同一套图，逐项对 pass/fail。
 *
 * 实现：起本地预览（复用 scripts/preview.mjs），用 headless Chrome/Edge 的 CDP
 * 打开 `panel.html?scenario=…`，按步骤点击把目标卡片打开，再整页截图。
 *
 * H7 U4③ 修复与扩充：
 *   1. **状态等待（waitFor）替代盲等毫秒数**——H5§6.2#17：23/25 竞态的根因是
 *      "等 4200ms 就截图"，而 jobfail 要第 3 次轮询才迁移 error，截图拍到的是
 *      运行中态。现在操作台在根元素上暴露 `data-phase` / `data-chip`
 *      （RemoteInstance.tsx OperationConsole），清单项/步骤可声明 waitFor 表达式，
 *      轮询页面直到状态落地再拍；等不到就在结果里记 warn，不假装拍到。
 *   2. **reduced-motion 变体扫描**（`reducedMotion: true`）——CDP
 *      Emulation.setEmulatedMedia 模拟 prefers-reduced-motion: reduce，验证
 *      guest.css 的全局 kill switch（H7 U4①）。
 *   3. **旧图撞号清理**——全量跑（无 --only）时先删除 PLAN 之外的 png（编号
 *      重排后旧文件与新表共存会让评审看错图）；--only 不动目录。
 *   4. **补 H5§6.2 缺口场景**（38-50：lanClose 整卡、ufw/none 防火墙变体、
 *      配对失败横幅、plan 降级分支、对端日志失败、表单校验、刷新点击、
 *      操作台收起/回看、菜单检查更新点击、状态区 disabled/starting）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const outDir = join(root, 'preview', 'audit')
const port = Number(process.env.OCRC_PREVIEW_PORT ?? 5205)
const debugPort = Number(process.env.OCRC_CDP_PORT ?? 9333)
const base = `http://127.0.0.1:${port}`

const argv = process.argv.slice(2)
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null
const serve = !argv.includes('--no-serve')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

/** 一步点击：按可见文字找按钮；`nth` 用于同名按钮（三张卡各有一个「更多 ▾」）。
 *  `waitFor`：点击后要等到的页面状态（表达式），等不到记 warn——点击本身成功
 *  不代表目标态已渲染（数据往返可能慢于固定 after）。 */
const click = (text, nth = 0, after, waitFor) => ({ click: text, nth, after, waitFor })

/* 状态等待表达式。操作台的 phase/chip 读 OperationConsole 根上的 data-* 属性
   （H5§6.2#17 的修法契约）；文本等待用于没有结构锚点的卡片（横幅/标题）。 */
const CONSOLE_PHASE = (phase) => `document.querySelector('[data-testid^="console-"]')?.getAttribute('data-phase') === '${phase}'`
const CONSOLE_CHIP = (v) => `document.querySelector('[data-testid^="console-"]')?.getAttribute('data-chip') === '${v}'`
const HAS_TEXT = (t) => `document.body.textContent.includes('${t}')`
const HAS_EL = (sel) => `!!document.querySelector('${sel}')`
const STAGE_TRACK = `${CONSOLE_PHASE('running')} && ${HAS_EL('.oc-stage-track')}`

/** 点击指令的页面侧表达式（可点角色匹配面 + 起点/nth）——点击与弹层重放共用
 *  同一份匹配逻辑（release-sweep：弹层被迟到的 resize 关掉时按原指令重放）。 */
const clickExpr = (want, nth = 0) => `(() => {
  const want = ${JSON.stringify(want)};
  const all = [...document.querySelectorAll('button, [role="menuitem"], [role="option"], .oc-seg-btn')];
  const b = all.filter((x) => {
    const t = (x.textContent ?? '').trim();
    return t === want || t.startsWith(want);
  })[${nth}];
  if (!b) return false;
  b.click();
  return true;
})()`

/** 清单：每项 = 一个组件状态。`steps` 依次点击；`settle` 是等渲染/应答的时间；
 *  `waitFor` 是截图前必须落地的页面状态（等不到 → warn）；`reducedMotion` 模拟
 *  prefers-reduced-motion: reduce。 */
const PLAN = [
  { id: '01-panel-empty', page: 'panel', scenario: 'empty', note: '空态（kit 自带 action 按钮）' },
  { id: '02-panel-loading', page: 'panel', scenario: 'slow', note: '首屏骨架卡（读取中 · 三张同构骨架 + shimmer，不是空态）' },
  { id: '03-panel-error', page: 'panel', scenario: 'error', note: '连不上 OCRC 的后台服务：横幅 + **不**显示空态' },
  { id: '04-panel-list-one', page: 'panel', scenario: 'one', note: '1 台（在线）：卡头徽章层次 / 字段区 Row 一行一事实（D3）/ 动作行层次' },
  { id: '05-panel-list-mixed', page: 'panel', scenario: 'mixed', note: '3 台（在线 / 已停止 / 未检查）；主动作随状态推进；字段区一行一事实（D3）' },
  { id: '06-panel-list-dark', page: 'panel', scenario: 'mixed', theme: 'dark', note: '3 台 · 深色（令牌自动跟随）' },
  { id: '07-form-add', page: 'panel', scenario: 'empty', note: '表单第一屏（H7 U3b⑥ + D7 分节：「连接」3 字段 + 「登录」；密钥档无密码格；高级收起）', steps: [click('添加服务器')] },
  { id: '08-form-edit-password', page: 'panel', scenario: 'pw', note: '表单：编辑 + 密码档（D7 登录节两列：登录方式 + SSH 密码）+ 高级展开（复用安装/联网/访问范围/端口）', steps: [click('更多'), click('编辑'), click('高级（可选）')] },
  { id: '09-card-details', page: 'panel', scenario: 'mixed', note: '详情 SubCard 展开（D1：默认折叠，标题行开合；事实行 + 两个开关 + 升级信息行）', steps: [click('详情', 0, 0, HAS_TEXT('仅绑定远程 127.0.0.1'))] },
  { id: '10-card-menu', page: 'panel', scenario: 'mixed', note: '「···」菜单展开（H7 U3b⑤：停止/升级到 X/检查更新 状态项 + 低频项 + destructive；触发器 ··· 图标）', steps: [click('更多')], popup: true },
  { id: '11-card-remove-confirm', page: 'panel', scenario: 'mixed', note: '移除二次确认（独立一块）', steps: [click('更多'), click('移除服务器')] },
  { id: '12-plan', page: 'panel', scenario: 'fresh', note: '检查结果（只读）· reuse 档未通过闸：复用行 + 第二分支未通过行 + 复用检查键（「检查（复用已安装：不写远程机器）」）禁用同屏；不显示 liveApp（记录未启动）；嵌套卡入场 oc-in；D1 后为检查结果 SubCard（默认展开，摘要行=N 项未通过）', steps: [click('检查并安装', 0, 0, HAS_TEXT('检查结果（只读'))] },
  { id: '13-plan-confirm', page: 'panel', scenario: 'planok', note: '检查结果 + 安装确认（planok 为 push 干净档无未通过行——12 的 reuse 档带未通过行闸住复用检查键，第二步曾点在禁用键上与 12 同图）', steps: [click('检查并安装', 0, 0, HAS_TEXT('检查结果（只读')), click('安装到远程机器', 0, 0, HAS_TEXT('确认安装'))] },
  { id: '14-pairlink', page: 'panel', scenario: 'one', note: '配对链接卡（默认遮罩，只露协议前缀；点「显示」才见长链接）', steps: [click('创建配对链接', 0, 0, HAS_TEXT('配对链接已生成'))] },
  { id: '15-config-diff', page: 'panel', scenario: 'one', note: '配置差异 SubCard（D1：动作拉起默认展开，折叠摘要=推送/拉回/凭据计数；0.11 树状三区 + 同步预览）', steps: [click('更多'), click('配置差异与同步', 0, 0, HAS_TEXT('这次同步将执行'))] },
  { id: '16-ui-password', page: 'panel', scenario: 'one', note: '界面密码 SubCard（D1 默认折叠 + D8 默认遮罩纯点串）', steps: [click('更多'), click('界面密码', 0, 0, HAS_TEXT('界面密码（只在控制端本地）')), click('界面密码（只在控制端本地）', 0, 0, HAS_TEXT('在浏览器里打开远程界面时用'))] },
  { id: '17-logs-live', page: 'panel', scenario: 'one', note: '日志 SubCard（D1 默认折叠 + D6 tabs 三段分层 + 实时刷新标注）', steps: [click('日志', 0, 0, HAS_TEXT('日志（三处')), click('日志（三处', 0, 0, HAS_TEXT('控制端转发'))], settle: 1400 },
  { id: '18-card-error-inline', page: 'panel', scenario: 'upfail', note: '卡片级错误：动作失败贴在**那张卡**里（出口提示指向「···」菜单的检查更新）', steps: [click('启动', 0, 0, HAS_TEXT('远程机器上没有可用的运行时'))] },
  { id: '19-panel-narrow', page: 'panel', scenario: 'mixed', width: 354, note: '窄宽 354px（H7 U3b 验收宽）：动作行（主动作/配对/日志/···）不溢出（详情切换钮已并入详情 SubCard，D1）' },
  // 0.10.0 新增：升级链路与操作台（0.10.1：徽章与确认文案含引擎渠道跟随）
  { id: '20-upgrade-offer', page: 'panel', scenario: 'upgrade', note: '升级发现：详情区两枚「可升级到」信息行（D2 徽章收敛，卡头≤2 徽章）；主动作仍是「启动」（H7 U3b⑤/H6-20：不占主按钮位），升级入口进「···」菜单' },
  { id: '21-upgrade-confirm', page: 'panel', scenario: 'upgrade', note: '升级确认块（写盘 + 自动重启 + 引擎跟随渠道到 2.1.4 的告知；「保留旧版本槽位」开关默认关 = 自动清理旧版本槽位）', steps: [click('更多'), click('升级到 2.5.0')] },
  // 操作台三态（H5§6.2#17：phase/chip waitFor 替代盲等——23/25 竞态的修法）
  { id: '22-console-running', page: 'panel', scenario: 'job', note: '操作台运行中：阶段轨道 + 折叠的连接日志（N 行）', steps: [click('启动', 0, 0, STAGE_TRACK)] },
  { id: '23-console-failed', page: 'panel', scenario: 'jobfail', note: '操作台失败：错误横幅 + 日志自动展开（等 data-phase=error 落地再拍；失败日志不含就绪文案）', steps: [click('启动', 0, 0, CONSOLE_PHASE('error'))], settleAfterWait: 800 },
  { id: '24-console-chip', page: 'panel', scenario: 'jobdone', note: '操作台成功收起：结果 chip（点开可回看；等 data-chip=true）', steps: [click('启动', 0, 0, CONSOLE_CHIP('true'))] },
  { id: '25-console-dark', page: 'panel', scenario: 'jobfail', theme: 'dark', note: '操作台失败 · 深色（阶段轨道/日志的令牌表现；等 data-phase=error）', steps: [click('启动', 0, 0, CONSOLE_PHASE('error'))], settleAfterWait: 800 },
  // 状态区（右侧 rail）
  { id: '26-rail-two', page: 'status', scenario: 'two', note: '状态区：2 台' },
  { id: '27-rail-one', page: 'status', scenario: 'one', note: '状态区：1 台' },
  { id: '28-rail-empty', page: 'status', scenario: 'empty', note: '状态区：未添加' },
  { id: '29-rail-down', page: 'status', scenario: 'error', note: '状态区：连不上 OCRC 的后台服务（重启 OpenChamber 桌面端可拉起）' },
  { id: '30-rail-dark', page: 'status', scenario: 'two', theme: 'dark', note: '状态区：深色' },
  // 0.10.2/0.10.3：凭据漂移可见化（引擎 DB 凭据为准）
  { id: '31-auth-drift', page: 'panel', scenario: 'authdrift', note: '凭据漂移：凭据行（直达按钮）+ 「需要处理」行动徽章 + 修法 hint（D2 徽章收敛）' },
  // 0.11：树状差异卡 + 双向拉取 + 冷状态识别
  { id: '32-config-tree', page: 'panel', scenario: 'one', note: '差异树（0.11）：目录级勾选 + 计数徽章 + 行内推/拉方向 + 忽略表 + 拉回按钮',
    steps: [click('更多'), click('配置差异与同步', 0, 0, HAS_TEXT('这次同步将执行'))], settleAfterWait: 600 },
  { id: '33-cold-online', page: 'panel', scenario: 'cold', note: '冷状态识别（0.11）：下一步 Row「启动会复用不重启」+ sub「此前在线（2.3.3）」（D3 结构化）' },
  // 0.11.1：访问范围（bind）
  { id: '34-bind-lan', page: 'panel', scenario: 'bindlan', note: '访问范围（0.11.1）：编辑表单回填「局域网直连」+ 暴露面提示（终审R7#7：展开高级才拍得到访问范围与警示）',
    steps: [click('更多'), click('编辑'), click('高级（可选）', 0, 0, HAS_TEXT('局域网直连'))] },
  // 0.11.2：LAN 直连成套——每地址一个按钮 + needsSudo 密码框
  { id: '35-lan-pairing', page: 'panel', scenario: 'lanpair', note: 'LAN 配对（0.11.2）：每地址一行（可达徽章 + 生成按钮，不自动选）+ needsSudo 密码框（即用即弃）',
    steps: [click('创建配对链接', 0, 0, HAS_TEXT('生成此地址的配对链接')), click('生成此地址的配对链接', 1, 0, HAS_TEXT('放行并生成链接'))] },
  // H7 U3b：动作行/表单结构改动的验收金图（§3.2：动作行/表单金图 + 窄宽 354px）
  { id: '36-action-row-354', page: 'panel', scenario: 'upgrade', width: 354, note: '动作行窄宽 354px（U3b⑤）：折行干净不溢出（详情切换钮已并入详情 SubCard，D1）' },
  { id: '37-form-advanced', page: 'panel', scenario: 'mixed', note: '表单「高级（可选）」展开态（U3b⑥）：端口/安装/联网/访问范围/连接行为/自动决定', steps: [click('添加服务器', 0, 800), click('高级（可选）')] },
  // ── H7 U4③：H5§6.2 缺口场景（38-50）──────────────────────────────────────────
  // #1 lanClose 整卡（0.11.3）：bind=lan 记录编辑改回 loopback → 收尾卡（此前无任何场景）
  { id: '38-lan-close', page: 'panel', scenario: 'lanclose', note: 'LAN 端口收尾卡整卡（H5§6.2#1）：编辑改回「仅本机转发」保存 → 收尾卡 + 关闭按钮',
    steps: [click('更多'), click('编辑', 0, 0, HAS_TEXT('保存')), click('高级（可选）'), click('局域网直连'), click('仅本机转发（默认）', 0, 0, HAS_TEXT('仅本机转发')), click('保存', 0, 0, HAS_TEXT('LAN 端口收尾'))] },
  // #1 回复态：lanclose 回 needsSudo（ufw）→ 「没收回」横幅 + sudo 密码框 + 收回钮
  { id: '39-lan-close-sudo', page: 'panel', scenario: 'lanclose', note: 'LAN 端口收尾 · 回复态（H5§6.2#1）：needsSudo（ufw）→ sudo 密码框（即用即弃）+「收回端口规则」',
    steps: [click('更多'), click('编辑', 0, 0, HAS_TEXT('保存')), click('高级（可选）'), click('局域网直连'), click('仅本机转发（默认）', 0, 0, HAS_TEXT('仅本机转发')), click('保存', 0, 0, HAS_TEXT('LAN 端口收尾')), click('关闭 LAN 端口', 0, 0, HAS_TEXT('收回端口规则'))] },
  // #3 防火墙 backend 变体（35 号只有 firewalld+closed+needed）
  { id: '40-lan-ufw', page: 'panel', scenario: 'lanufw', note: 'LAN 配对 · ufw 变体（H5§6.2#3）：防火墙 ufw · 已放行 · sudo 免密——真相行文案三变体之一',
    steps: [click('创建配对链接', 0, 0, HAS_TEXT('防火墙：ufw'))] },
  { id: '41-lan-none', page: 'panel', scenario: 'lannone', note: 'LAN 配对 · none 变体（H5§6.2#3）：未识别到 firewalld/ufw + 端口状态未知 + 免密',
    steps: [click('创建配对链接', 0, 0, HAS_TEXT('未识别到 firewalld/ufw'))] },
  // #2 配对失败横幅「没拿到链接」（RI:1447）
  { id: '42-pair-fail', page: 'panel', scenario: 'pairfail', note: '配对失败横幅（H5§6.2#2）：STOPPED 记录（已停止/有启动按钮）+ pairlink ok:false → 「没拿到链接」warning 块（终审R9 对齐记录与「先启动实例」文案）',
    steps: [click('创建配对链接', 0, 0, HAS_TEXT('没拿到链接'))] },
  // #5 plan 卡不可达分支：连不上远程机器（reachable:false + sshError + 空 actions）
  { id: '43-plan-unreachable', page: 'panel', scenario: 'plandegraded', note: '检查结果 · 连不上远程机器（H5§6.2#5）：与 core 契约同形——✗ 系统行 + 空 actions（未通过行只在 reuse 档，见 12）；安装键被 reachable 闸禁用',
    steps: [click('检查并安装', 0, 0, HAS_TEXT('连不上远程机器'))] },
  // #4 日志卡远程机器失败横幅 + 「（空）」占位
  { id: '44-logs-peer-fail', page: 'panel', scenario: 'logpeerfail', note: '日志 SubCard · 远程机器失败（H5§6.2#4）：取远程日志失败横幅 + tabs 三段空占位（实例页「（空——实例可能没起过）」）',
    steps: [click('日志', 0, 0, HAS_TEXT('日志（三处')), click('日志（三处', 0, 0, HAS_TEXT('取远程日志失败'))] },
  // #10 表单校验错误（空主机）
  { id: '45-form-validation', page: 'panel', scenario: 'empty', note: '表单校验错误（H5§6.2#10）：空主机点「添加」→ 页级「出错了：需要主机地址」，表单留在屏上',
    steps: [click('添加服务器'), click('添加', 0, 0, HAS_TEXT('需要主机地址'))] },
  // #12 头部「刷新」点击（list 二次起慢应答，loading 才拍得到）
  { id: '46-header-refresh', page: 'panel', scenario: 'refresh', note: '头部「刷新」点击（H5§6.2#12）：按钮 loading 态（list 慢应答 1.5s）',
    steps: [click('刷新', 0, 400)] },
  // #7 操作台隐形态（收起运行中）与 chip 回看
  { id: '47-console-collapse', page: 'panel', scenario: 'job', note: '收起运行中的操作台（H5§6.2#7/U1④）：保留「启动 · 运行中 Ns」chip（点开回操作台）',
    steps: [click('启动', 0, 0, STAGE_TRACK), click('收起', 0, 0, CONSOLE_CHIP('true'))] },
  { id: '48-console-recall', page: 'panel', scenario: 'jobdone', note: 'chip 点击回看（H5§6.2#7）：结果 chip 点开 → 操作台 done 态在容器内就地展开',
    steps: [click('启动', 0, 0, CONSOLE_CHIP('true')), click('启动：', 0, 0, CONSOLE_CHIP('false'))] },
  // #6 「检查更新」菜单入口真正被点击（此前仅静态入镜）
  { id: '49-check-update', page: 'panel', scenario: 'upgrade', note: '「···」菜单 →「检查更新」点击（H5§6.2#6）：对账出口走通，检查结果卡打开',
    steps: [click('更多'), click('检查更新', 0, 0, HAS_TEXT('检查结果（只读'))] },
  // #14 状态区独立卡态：disabled / starting
  { id: '50-status-states', page: 'status', scenario: 'states', note: '状态区 · 已停用/启动中（H5§6.2#14）：enabled=false 与 starting 两个此前从未入镜的状态词',
  },
  // ── reduced-motion 变体扫描（H7 U4①/U4④）───────────────────────────────────
  { id: '51-rm-skeleton', page: 'panel', scenario: 'slow', reducedMotion: true, note: 'reduced-motion · 首屏骨架：shimmer 停扫（静态金图；动图证据见 motion v2 kill switch 注释）' },
  { id: '52-rm-console-failed', page: 'panel', scenario: 'jobfail', reducedMotion: true, note: 'reduced-motion · 操作台失败：横幅/日志直接终态（kill switch，无中间态）',
    steps: [click('启动', 0, 0, CONSOLE_PHASE('error'))], settleAfterWait: 600 },
  { id: '53-rm-plan', page: 'panel', scenario: 'fresh', reducedMotion: true, note: 'reduced-motion · 检查结果卡：oc-in 入场被杀，内容直接可见',
    steps: [click('检查并安装', 0, 0, HAS_TEXT('检查结果（只读'))] },
  // ── 评审⑨：354px 表单场景（guest.css @media ≤460px 的 .oc-form 单列折叠）──────
  { id: '54-form-354', page: 'panel', scenario: 'empty', width: 354, note: '表单窄宽 354px（U3b⑥）：≤460px 折单列，字段一行一个，网格不挤压不溢出', steps: [click('添加服务器')] },
  // 终审R7#6：复用档干净 plan → 确认行是「确认检查」（不写远程机器）
  { id: '55-plan-reuse-confirm', page: 'panel', scenario: 'reuseok', note: '复用档干净检查结果 + 确认检查（终审R7#6）：不写远程机器，确认行/按钮不再说写盘或「确认安装」',
    steps: [click('检查并安装', 0, 0, HAS_TEXT('检查结果（只读')), click('检查（复用已安装', 0, 0, HAS_TEXT('确认检查'))] },
  // ── 0ec0540c 面板补齐（2026-12-24）：up 缺备件同意卡 + 升级保留旧版开关 ────────
  { id: '56-up-consent', page: 'panel', scenario: 'upconsent', note: '启动缺备件 · 同意卡（needsConsent 零写入）：操作台结果（面板口径摘要）+「将推送的组件」清单 +「先备货再启动」/取消',
    steps: [click('启动', 0, 0, HAS_TEXT('先备货再启动'))] },
  { id: '57-upgrade-keepold', page: 'panel', scenario: 'upgrade', note: '升级确认 ·「保留旧版本槽位」开关（CLI --keep-old 等价物）打开态：横幅换「保留旧版本槽位——出问题可回退到旧版」',
    steps: [click('更多'), click('升级到 2.5.0'), click('保留旧版本槽位', 0, 0, HAS_TEXT('保留旧版本槽位——出问题可回退到旧版'))] },
]

const chrome = [
  process.env.AGENT_BROWSER_EXECUTABLE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p))
if (!chrome) {
  console.error('找不到 Chrome/Edge：把 AGENT_BROWSER_EXECUTABLE_PATH 指向可执行文件')
  process.exit(2)
}

let server
if (serve) {
  server = spawn(process.execPath, [join(root, 'scripts', 'preview.mjs')], {
    env: { ...process.env, OCRC_PREVIEW_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  await wait(6000)
}

mkdirSync(outDir, { recursive: true })
/* 旧图撞号清理（H7 U4③）：编号重排/场景改名后，旧文件与新表共存会让评审看错图
   （preview/audit/ 里曾同时存在 20-rail-two 与 20-upgrade-offer 两代编号）。
   全量跑先删 PLAN 之外的 png；--only 不动目录。 */
if (!only) {
  const expected = new Set(PLAN.map((p) => `${p.id}.png`))
  for (const f of readdirSync(outDir)) {
    if (f.endsWith('.png') && !expected.has(f)) {
      rmSync(join(outDir, f))
      console.log(`清理旧图（不在当前清单）：${f}`)
    }
  }
}
const profile = join(tmpdir(), 'ocrc-audit-chrome')
try { rmSync(profile, { recursive: true, force: true }) } catch { /* Windows：浏览器还没放开句柄，留着无妨（已 gitignore） */ }

const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] })

/** 等 CDP 起来，然后开一个页面目标（新版 Chrome 的 /json/new 要 PUT）。 */
let target
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })
    if (r.ok) { target = await r.json(); break }
  } catch { /* 还没起来 */ }
  await wait(250)
}
if (!target?.webSocketDebuggerUrl) {
  console.error('CDP 页面目标没起来')
  browser.kill(); server?.kill()
  process.exit(3)
}

const socket = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r, j) => { socket.addEventListener('open', r); socket.addEventListener('error', j) })

let nextId = 1
const pending = new Map()
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
})
const send = (method, params = {}) => new Promise((res) => {
  const id = nextId++
  pending.set(id, res)
  socket.send(JSON.stringify({ id, method, params }))
})

await send('Page.enable')
await send('Runtime.enable')
// 2026-12-22 挂死根因：Edge 首次运行（全新 temp profile）另开的欢迎页/同步确认页会抢前台，
// 目标页 visibilityState 变 hidden 后 requestAnimationFrame 永不触发 → settleAnimations 的
// rAF 等待（awaitPromise）永不返回 → audit 停在 12-plan 直到超时。每项前 bringToFront
// 确保目标页是可见的前台标签；settleAnimations 另有 rAF 超时兜底。
await send('Page.bringToFront')

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text ?? 'evaluate 失败')
  return r.result?.result?.value
}

/** 轮询页面直到表达式为真（H5§6.2#17 的修法：状态迁移可能慢于任何固定毫秒数）。
 *  超时返回 false，调用方记 warn——截图照拍，但不假装拍到目标态。 */
const waitForPage = async (expr, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let ok = false
    try { ok = await evaluate(`Boolean(${expr})`) } catch { /* 导航中/页面未就绪 */ }
    if (ok === true) return true
    if (Date.now() > deadline) return false
    await wait(200)
  }
}

/** 等入场/过渡动画播完再按快门（终审R4#4）：waitFor 只查 DOM 文本/属性、settle
 *  只是固定 sleep，都不等 CSS 动画——.oc-in 150ms fade+rise 曾被拍成半透明中间帧
 *  （24/38/40/42/44/47 等图）。getAnimations() 里只等有限时长的动画（shimmer
 *  的 infinite 不等），finished 后让两帧 rAF 落地（样式提交），再截。 */
const settleAnimations = async () => {
  try {
    await evaluate(`(async () => {
      // rAF 在隐藏标签页不触发（2026-12-22 挂死根因）→ 每帧等待都带 200ms 定时兜底，
      // 页面可见时行为与纯 rAF 等价，不可见时不再无限挂起（awaitPromise 永不返回）。
      const frame = () => new Promise((r) => {
        let done = false;
        const fin = () => { if (!done) { done = true; r(); } };
        requestAnimationFrame(() => requestAnimationFrame(fin));
        setTimeout(fin, 200);
      });
      await frame();
      const finite = document.getAnimations().filter((a) => {
        const timing = a.effect && a.effect.getTiming ? a.effect.getTiming() : null;
        return !(timing && timing.iterations === Infinity);
      });
      if (finite.length) {
        await Promise.race([
          Promise.all(finite.map((a) => a.finished.catch(() => {}))),
          new Promise((r) => setTimeout(r, 1200)),
        ]);
      }
      await frame();
    })()`)
  } catch { /* 页面未就绪等异常不拦：照拍并保留原 warn 语义 */ }
}

const results = []
for (const item of PLAN.filter((p) => !only || p.id.includes(only))) {
  const width = item.width ?? 660
  // 每项把目标标签页带回前台（隐藏标签页 rAF 不触发，见文件头 2026-12-22 注释）。
  await send('Page.bringToFront')
  // reduced-motion 变体（H7 U4① guest kill switch 的验收口径）；其余项显式归位。
  await send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: item.reducedMotion ? 'reduce' : 'no-preference' }],
  })
  // 视口宽每一项导航前显式设置（HEAD 基线即如此，逐项 width 本就生效——本批
  // 在此调用点的实际变化：追加 setEmulatedMedia、height 900→800；窄宽进镜靠
  // 清单值本身：19 号 360→354，36/54 为新增的 354px 项，勿再归因"此前缺陷"）。
  await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 2, mobile: false })
  await send('Page.navigate', { url: `${base}/${item.page}.html?scenario=${item.scenario}&theme=${item.theme ?? 'light'}` })
  await wait(item.settle ?? 1200)
  // 弹层态（popup: true）：SDK 的菜单在 resize/scroll 时自动关闭，而
  // captureBeyondViewport 会临时改视口 → 按快门前弹层就没了。先把视口设成
  // 整页高、再普通截图，快门前后都不发生 resize。
  if (item.popup) {
    const full = await evaluate('document.documentElement.scrollHeight')
    await send('Emulation.setDeviceMetricsOverride', { width, height: full, deviceScaleFactor: 2, mobile: false })
    // release-sweep 修复（10 号菜单竞态）：CDP 视口 override 异步落到渲染进程，
    // 此前设高后**立即**合成点击，resize 事件晚于 click 到达、SDK 菜单「resize
    // 即关」→ 弹层缺失（10 号截图常拍不到弹层；HEAD 基线可复现）。等页面真实
    // 尺寸到位、再留一拍给 resize 监听器，然后才点击。
    await waitForPage(`window.innerWidth === ${width} && Math.abs(window.innerHeight - ${full}) <= 1`, 5000)
    await wait(300)
  }
  for (const step of item.steps ?? []) {
    // kit 菜单项不是 <button>（role=menuitem），所以匹配面放宽到可点角色；
    // 分段开关（KitSegmented，方向 A）的段钮是 label.oc-seg-btn（内含原生 radio）
    // ——同规则入列（2026-12-25 方向 A 批）。
    const ok = await evaluate(clickExpr(step.click, step.nth))
    if (!ok) results.push({ id: item.id, note: item.note, warn: `点不到「${step.click}」` })
    if (ok && step.waitFor && !(await waitForPage(step.waitFor))) {
      results.push({ id: item.id, note: item.note, warn: `「${step.click}」后状态没落地（waitFor 超时）——截图是中间态` })
    }
    await wait(step.after ?? 800)
  }
  // release-sweep 兜底（同一竞态的第二道闸）：弹层若仍被迟到的 resize 关掉，
  // 按最后一条点击指令原样重放一次（触发器此时 aria-expanded=false，重放即重开）。
  if (item.popup && item.steps?.length) {
    const last = item.steps[item.steps.length - 1]
    if (!(await evaluate(`Boolean(document.querySelector('.oc-sdk-popup'))`))) {
      const reopened = await evaluate(clickExpr(last.click, last.nth))
      if (!reopened) results.push({ id: item.id, note: item.note, warn: `弹层重放也点不到「${last.click}」` })
      await wait(last.after ?? 800)
    }
  }
  if (item.waitFor && !(await waitForPage(item.waitFor))) {
    results.push({ id: item.id, note: item.note, warn: 'waitFor 超时：目标状态没落地——截图是中间态' })
  }
  if (item.waitFor || item.steps?.some((s) => s.waitFor)) await wait(item.settleAfterWait ?? 500)
  // 终审R4#4：按快门前等所有有限动画播完（避免拍到 .oc-in 半透明中间帧）。
  await settleAnimations()
  const shot = await send('Page.captureScreenshot', { format: 'png', ...(item.popup ? {} : { captureBeyondViewport: true }) })
  writeFileSync(join(outDir, `${item.id}.png`), Buffer.from(shot.result.data, 'base64'))
  results.push({ id: item.id, note: item.note })
  console.log(`${item.id}  ${item.note}`)
}

socket.close()
browser.kill()
server?.kill()
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* Windows：句柄没放开，留着无妨（已 gitignore） */ }

const warned = results.filter((r) => r.warn)
console.log(`\n${results.length} 张截图 → ${outDir}`)
for (const w of warned) console.log(`  · ${w.id}: ${w.warn}`)
if (warned.length > 0) process.exitCode = 1
