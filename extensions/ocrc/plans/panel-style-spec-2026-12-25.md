# 面板统一设计规范（官方对齐）— 2026-12-25

> 取证分支 `fix/official-style-alignment`。本文是全面板官方风格对齐的唯一施工依据：任何接手者（含零上下文新会话）照表施工即可，不依赖历史对话。
> 官方仓 = https://github.com/openchamber/openchamber （main；SDK 源码在 packages/sdk，应用前端在 packages/ui，官方扩展注册表在 packages/extensions）。

## 一、逐元素官方值与引用

官方引用缩写：
- `[Rows]` = packages/ui/src/components/views/git/ChangesTreeRows.tsx（Git 跟踪·树行）
- `[Row]` = packages/ui/src/components/views/git/ChangeRow.tsx（Git 跟踪·平铺行）
- `[GroupHeader]` = packages/ui/src/components/views/git/ChangesGroupHeader.tsx（分组区头）
- `[PathLabel]` = packages/ui/src/components/views/git/ChangedPathLabel.tsx（路径双色）
- `[Typo]` = packages/ui/src/styles/typography.css（字阶类）
- `[DS]` = packages/ui/src/styles/design-system.css（字阶变量值/字重/字体栈/agent-badge chip）
- 原文 URL 形如 `https://raw.githubusercontent.com/openchamber/openchamber/main/<路径>`

| 元素 | 官方值 | 引用 |
| --- | --- | --- |
| 正文字号 | `--text-markdown: 0.875rem`（14px） | [DS] :root |
| UI 行/标签字号 | `--text-ui-label: 0.84375rem`（13.5px） | [DS] |
| 次要/说明字号 | `--text-meta: 0.78125rem`（12.5px） | [DS] |
| micro（计数/时间戳） | `--text-micro: 0.75rem`（12px） | [DS] |
| 代码字号 | `--text-code: 0.75rem`（12px，mono） | [DS] |
| 区标题字号 | `--text-ui-header: 0.875rem`（14px）；侧栏分区 `--text-ui-section: 0.9375rem`（15px） | [DS] |
| 设置页标题 | `--text-settings-page-title: 1.0625rem`（17px）/600 | [DS] |
| 行高 | `line-height: round(1.45em, 1px)`；说明类 1.5；标题类 1.2–1.25 | [Typo] |
| 字重档 | 正文 `--ui-regular-font-weight: 400`；组标题 L3 = ui-label/500；字段标签 L4 = 400；section 标题 = 14/600 | [DS][Typo] |
| 树行文字 | **`typography-meta` sans——路径不用 mono、目录名不加粗**；目录行整体 `text-muted-foreground`，文件名 `text-foreground/90` | [Rows] ChangesTreeFileRow/ChangesTreeDirectoryRow |
| 目录行计数 | 展开时不显示，折叠时行尾 `typography-micro tabular-nums text-muted-foreground` | [Rows] ChangesTreeDirectoryRow |
| 行高 | `blockSize: calc(max(1lh, 1rem) + 0.5rem)`（一行 + 8px） | [Rows] ROW_STYLE |
| 路径双色 | 目录段 `text-muted-foreground` + 文件名段 `text-foreground`，整段 `truncate` + `title` 原文 | [PathLabel] |
| 分组区头 | `typography-ui-header font-semibold text-foreground`（14/600）标题 + `typography-meta text-muted-foreground` 计数；`py-2 gap-2`；非首个 `mt-1 border-t border-edge-muted` | [GroupHeader] |
| 行内动作（ActionLane） | 行尾 `justify-end pe-1/pe-2`，`size-6/size-5`、`text-muted-foreground hover:text-foreground`，**hover/focus 才显形**（`opacity-0 group-hover:opacity-100`），过渡 150ms | [Rows] ActionLane / [Row] actionButton |
| 动作钮 focus | `focus-visible:ring-2 ring-[var(--interactive-focus-ring)]`（不重置 outline 的控件用浏览器原生环） | [Row][Rows] |
| 选中行 | `bg-[var(--interactive-selection)]/45` | [Row] |
| 行分隔 | 同组相邻行 `border-t border-edge`（`--oc-edge` 系弱化边）；跨组 `border-edge-muted` | [Rows] ChangesPanel showDivider |
| 缩进导轨 | 每层一根 `w-px bg-edge` 竖 hairline（`insetInlineStart: level*TREE_INDENT_PX+8px`） | [Rows] ChangesPanel renderIndentGuides |
| 徽章/chip 形态 | `agent-badge`: 背景 `rgb(from var(--agent-color-bg) r g b / 0.1)` + 边框 `/0.2` + 全色字 | [DS] @layer components |
| 字体栈 | `--font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`；`--font-mono: ui-monospace, "SFMono-Regular", "Menlo", "Cascadia Mono", "Segoe UI Mono", monospace` | [DS] |
| mono 口径 | mono 只进代码块/键名（`--text-code` 12px）；**Git 树/列表的路径全部 sans** | [Rows][Row][DS] |
| 官方表格原语 | SDK dist/ui **无 table 原语**；官方列表/树全为 flex/grid 行 + 令牌 | 官方仓结构核对 |
| Resource Monitor | **官方仓无源码**：`packages/extensions` 注册表当前为空（README 明言 "The registry is currently empty"）——该扩展无官方排版先例，按本文 §2 规则处理 | packages/extensions/README.md |

## 二、统一规则条文（guest 侧施工规则）

> **2026-12-25 字阶基准修订**：本节 R1/R2 的字阶与字重条文、§一 表中「正文字号 / UI 行/标签字号 / 次要/说明字号 / micro / 区标题字号」五行**已被「字阶基准修订（RM 密度档）」（见文末 §四）整体替代**——密度基准由用户拍板改为 Resource Monitor 插件档，不再对齐官方核心页字阶。R3-R10（mono 口径 / ActionLane / 脚注位置 / 区头结构 / 表格 / 胶囊 / 无先例项 / 焦点）不受影响，继续有效；其中涉及字号数值的描述（R5 的「12.5/400/1.5」、R7 行高 1.45）以 §四 的 RM 档为准。

guest 帧根 14px（SDK 注入 `font-size: tokens.fontSize ?? 0.875rem`、`line-height: 1.45`、字体族 = 宿主 tokens——零硬编码 font-family）。字号一律 `calc(Nrem / 14)`（len() 同式，门禁 FONT_SIZE_OK）；颜色只许白名单令牌 fallback；时长只在动效表内。

R1 **字阶四档**（对应官方五档，guest 以两个既有类 + 区头承载）：
- 正文/字段行 = `1rem`（14px，官方 markdown/ui-header 档）；
- 次要/说明/树行文字 = **12.5px**（`.oc-xs`，官方 meta 档）；
- micro（计数/时间戳/状态字/胶囊）= **12px**（`.oc-group-count`，官方 micro 档）；
- 区标题/卡题 = **14px/600**（`.oc-card-title`、`.oc-region-head`，官方 section title 档）。
- 代码/键名/凭据值 = **12px mono**（官方 --text-code 档，`.oc-diff-row[data-code]`、`.oc-sdk-mono`）。

R2 **字重**：标题/区头 600；行文字/说明 400；不使用第三档加粗（官方组标签 500 仅用于 SDK 管辖的 label）。目录名/路径零加粗。

R3 **mono 口径**：等宽只进 ①代码块/日志 `pre` ②键名（collection:key）③凭据值（密码/token）④glob 忽略 pattern（四类均 ASCII 或代码语境）。**路径/地址/URL/目录名一律 sans**。

R4 **行内动作（ActionLane 位形）**：行级低频动作钮放行尾处理列内、右对齐；muted 幽灵化（`opacity: 0` → 行 `:hover`/`:focus-within` 显形，`transition: opacity 150ms ease-out`）；主修复动作（如凭据漂移「同步凭据」直达钮）例外常驻。

R5 **说明与脚注**：操作说明/机制说明放所属内容**下方**，`.oc-diff-note`（12.5/400/1.5，muted）；不得与区头/表头同屏挤压。

R6 **区头**：区名 14/600 + 语义 KitBadge 计数（推/拉 info、删 warning）；区与区之间靠 KitSeparator 或 `--interactive-border` hairline。

R7 **表格**：无独立表头行（类型列由行内「目录/文件」自明）；行 = 1.45 行高 + 4px 上下；同组相邻行 hairline 分隔；列宽按区钉死（`.oc-diff-cols-*`）；缩进写在路径单元上（rem）。

R8 **胶囊**：`--surface-muted` 面 + `--radius-2px` 圆角 + 语义色字（`.oc-ok/.oc-info/.oc-warn`）+ `tabular-nums`。官方 agent-badge 的 10% tint 底依赖相对色函数（`rgb(from …)`）——guest 样式门禁禁颜色函数，降级为此形态（已记录，不改门禁）。

R9 **无官方先例项**（按 SDK 令牌处理，不杜撰官方值）：分段开关（KitSegmented）、汇总胶囊 tint、表格「类型」列、SubCard 摘要行。

R10 **焦点**：不重置 outline；SDK 控件自带 focus ring（`--interactive-focus-ring`）。

## 三、逐卡对照清单与完成状态

| 卡/面 | 改动摘要 | 门禁 | 状态 |
| --- | --- | --- | --- |
| 配置差异卡 | 表头行删、说明移表下脚注、行文字 meta 12.5 sans、目录名 muted 不加粗不 mono、忽略钮 ActionLane 幽灵化、键名 code 档 mono、汇总胶囊/徽章/分段保留 | 165/165 + 四门禁 + audit 15/32 | ✅ f434247b |
| 全局字阶（R1） | `.oc-card-title` 16.3→14/600（官方 section 档）；`.oc-xs` 12→12.5（官方 meta 档）；`.oc-group-count` +tabular-nums（官方 micro 惯例） | 165/165 + 四门禁 | ✅ 本批（全面板波及：所有卡题/次级文本） |
| 全局 mono 口径（R3） | 路径/地址/版本/URL 去 mono（官方 Git 行 sans）：字段区地址、详情 OpenCode 路径、检查结果 OpenCode/候选、LAN 地址行、secret 地址、localDir；保留=密码值/忽略 pattern/日志与链接 pre/表单输入（SDK 管辖，如实记录） | 同上 | ✅ 本批 |
| 服务器卡·详情区（09） | OpenCode 路径 Row 去 mono | 同上 | ✅ 本批 |
| 服务器卡·检查结果卡（12/13/43/49/55/53） | OpenCode 路径/候选 Row 去 mono | 同上 | ✅ 本批 |
| 界面密码卡（16） | 地址行去 mono；密码值保留 mono（凭据值=代码档） | 同上 | ✅ 本批 |
| LAN 配对卡（35/40/41/42） | LAN 地址行去 mono；链接 pre 保留 mono（代码档） | 同上 | ✅ 本批 |
| 状态区（26-30/50） | `.oc-xs` 随 R1 升 meta 12.5（次要读数对齐官方 meta 档） | 同上 | ✅ 本批（随全局字阶） |
| 空态/骨架（01/02/51） | 无排字差异点 | — | ✅ 无需改 |
| LAN 收尾卡（38/39） | 无排字差异点 | — | ✅ 无需改 |
| 日志卡（17/44） | 三段 pre mono（代码档）保留；tabs 分层已在 | — | ✅ 无需改 |
| 表单（07/08/34/37/45/54） | 三段式+分段开关已在；字段输入 mono 为 SDK input 渲染（entry-field 惯例，官方无输入框 mono 证据——如实记录不改） | — | ✅ 无需改 |
| 操作台（22-25/47/48/52） | SDK 阶段轨道/日志 pre——无排字差异点 | — | ✅ 无需改 |
| 升级/移除确认块（21/11/57） | KitBanner/按钮 idiom——无排字差异点 | — | ✅ 无需改 |
| 启动同意卡（56） | 预览块 Rows——无排字差异点 | — | ✅ 无需改 |

> 更新纪律：每完成一张卡，把状态 ⬜→✅、补提交号，并随该阶段提交入库。

## 四、字阶基准修订（RM 密度档）— 2026-12-25，替代 §一/§二 的字阶条文

**决策**：用户四轮反馈「面板字体大了」。前一批（fix/official-style-alignment + 全面板统一落地）把字阶对齐到官方核心页（--text-meta 12.5 / ui-label 13.5 / ui-header 14）；但用户认可的**密度基准**是 Resource Monitor 扩展（维护者自己的面板插件，本机安装版 v1.6.0）——已明确以其为准。本节把全面板字阶整体切到 RM 档，**有意偏离**官方核心页字阶；偏离理由 = 用户指定的密度基准优先于官方页面惯例，且 RM 与本面板同为 guest 帧面板插件，密度可比性直接。

**RM 实测源（本机 ground truth）**：
`C:\Users\BD7PI\.config\openchamber\extensions\resource-monitor\src\shared\style.ts`

- 基准 `html, body { font: 12px/1.4 var(--oc-font) }`——**绝对 px 定死，不吃宿主字号令牌**（与宿主 applyHostReady 落在 html 上的内联 font-size 并存：内联赢 html 本身，body 级规则赢全部 body 内容——本面板 guest.css 同构实现）。
- 卡题/区头 13px/600；说明·标签·脚注·quiet 11px；行 12px；成员行 11.5px；成员详情 mono 11px/1.35；大数字 22px/600/1.1；origin 小徽章 10px；按钮/端口 chip 11-12px。
- 颜色/圆角/等宽字体全吃宿主 `--oc-*` 令牌（本面板已一致，不动）。RM 参考布局值：#root padding 12px、gap 14px、行 padding 7px 2px、卡片 gap 8px/padding 12px——**仅作密度核对参考，未照抄**（audit 重拍实看：面板间距走 rem 随宿主缩放，降字后无失衡处，照抄反而破坏既有节奏）。

### 逐元素前→后对照（本批实施值）

| 元素（guest.css 类 / SDK 类） | 前（官方档） | 后（RM 档） | RM 出处 |
| --- | --- | --- | --- |
| 基准（html,body） | 宿主内联 14px/1.45 | **12px/1.4**（body 级规则压内联） | style.ts:4 |
| `.oc-xs`（说明/quiet/树行灰注/状态区次行） | 12.5px | **11px** | .sub/.label/.footnote/.cols/.more |
| `.oc-sm`（正文/服务器名/LAN 地址/syncResult） | 14px（1rem） | **12px** | 基准 12px |
| `.oc-card-title`（卡题/SubCard 标题/操作台标题） | 14px/600/1.35 | **13px/600**（行高随基准 1.4） | .host-name 13/600 |
| `.oc-group-head`（列表区头） | 14px/500 | **13px/600** | .group-head 13 + cell 600 |
| `.oc-region-head`（差异卡区头） | 继承 14px/600 | **13px/600** | 同上 |
| `.oc-group-count`（目录计数/头部计数） | 12px | **11px**（400/tabular 不变） | .cols/.more/.footnote 11px |
| `.oc-pre`（日志/链接块 mono） | 12px/1.5 | **11px/1.35** | .pdetail 11px/1.35 mono |
| `.oc-preview-head`（预览块头） | 12px/600 | **11px/600** | .label 11/600 |
| `.oc-seg-label` / `.oc-seg-hint` | 12px | **11px** | 说明档 |
| `.oc-seg-btn` / `.oc-seg-xs .oc-seg-btn` | 13px / 12px | **12px / 11px** | 按钮 11-12px |
| `.oc-diff-row .oc-sdk-check-label`（树行） | 12.5px | **12px** | 行 12px |
| `.oc-diff-row[data-code] .oc-sdk-check-label`（键名 mono） | 12px | **11px** | .pdetail mono 11px |
| `.oc-diff-type`（类型列） | 12.5px | **11px**（muted 不变） | 说明档 |
| `.oc-diff-note`（脚注） | 12.5px/1.5 | **11px/1.4** | .footnote 11px |
| `.oc-diff-pill`（汇总胶囊） | 12px | **11px** | chip 档（.port 11px） |
| `.oc-stage-row`（操作台阶段行） | 14px | **12px** | 行 12px |
| `.oc-stage-time`（时间戳） | 12px | **11px**（tabular 不变） | 说明档 |
| `.oc-result-chip`（结果 chip） | 12px | **11px** | chip 档 |
| `.oc-sdk-badge`（kit 徽章） | 11px（kit len(11)） | **11px 不动** = RM chip 档 | .port 11px |
| SDK 容器 `.oc-sdk` | 14px/1.45 | **12px/1.4**（body 前缀覆盖） | 基准 |
| SDK 按钮 `.oc-sdk-btn`（md/sm/xs） | 14/13/12px | **12/11/11px** | 按钮 11-12px |
| SDK 字段 `.oc-sdk-field-label` / `-note` | 13/12px | **12/11px** | 行 / 说明档 |
| SDK 触发器/选项/页签/勾选行 | 13-14px | **12px** | 行 / 控件档 |
| 选项 hint / 页签计数 | 12px | **11px** | 说明档 |
| SDK 行 lead(mono)/sub/meta | 12px | **11px**（lead 保持 mono+muted） | .pdetail / 说明档 |
| SDK 横幅/空态标题·正文 | 13px | **12px** | RM banner 继承基准 |

SDK 文本覆盖一律 `body ` 前缀（特异性 0,1,1 > SDK 原语根双挂 `.oc-sdk` 的 0,1,0——SDK 样式表在 guest.css 之后注入，同特异性会输给它）；徽章/转圈因与 `.oc-sdk` 同元素竞争，在覆盖块内显式重钉 11px。

### 门禁与实施注记（release-sweep 批更新）

- `scripts/check-style-tokens.mjs`：`FONT_SIZE_OK` 旁增 **RM_FONT_PX 白名单 = {11px, 12px, 13px}**（只放行面板实际采用的三档；lead 授权 2026-12-25，注释内注明 RM 源路径）；规则 4 的盒尺寸 px 扫描剥掉已过规则 3 验收的 `font-size: Npx` 声明（字号不是盒）。档外 px 字号照旧拦。
- 行高：基准 1.4（body）；mono 详情/日志 1.35（RM .pdetail 同款）；标题不再单列 1.35（随基准 1.4，RM host-name 即如此）。
- 被替代条文：§一 表「正文字号/UI 行/标签/次要/micro/区标题」五行、§二 R1（字阶四档）、R2 中字重档的字号载体、R5 的「12.5/400/1.5」、R7 的「行高 1.45」→ 均 以本节为准。§三 表中历史提交记录保留（事实史），不回改。
- **SDK 输入框（2026-12-25 release-sweep 起桌面档入 RM）**：`.oc-sdk-input` 与弹层搜索框在 `@media (pointer: fine)` 下覆盖为 12px（guest.css SDK 覆盖块尾）；**coarse 触屏档不覆盖**——SDK 自带 `font-size: max(16px, 0.875rem)` 的 iOS 聚焦缩放护栏（SDK style.js @media pointer:coarse）原样生效，护栏与全面板 RM 档兼得。

### 间距密度档（RM 节奏）— 2026-12-25 fix/rm-spacing 批

字阶批只压了字号、行盒间距保持 SDK 默认——用户在 53 号实拍指出「行间距特别大」（CDP
实测：字段区单行行距 36.8px、检查结果两行行距 50.2px、计划步骤行 32.8px）。本批把
**垂直节奏**补完到 RM 档。机制不变：间距仍走 `calc(Nrem/14)`（len() 同式），px 白名单
不扩；压「行与行之间」，不压「行内层次」（title/sub 行内无额外 gap，行高自然分隔）。

RM 值 → 面板落点映射（file:line 以本批提交为准）：

| RM 值（style.ts） | 面板落点 | 落点位置 |
| --- | --- | --- |
| `.list` 无 gap 列表（:62） | 新增 `.oc-rows` 零间隙栈，行距只由行自身 padding 提供 | guest.css:143；栈住点：字段区 RemoteInstance.tsx:1803、详情行段 :2078、检查结果行段 :2832、「将要做的」:2905、同步预览 :2450、同意卡清单 :1899 |
| `.row` 水平 2px（:71）；组内行 5px 的再收档 | SDK 行垂直 padding 覆盖 `4px 2px`（单行行距 24.8px ≈ 2×字号；两行 40.2px ≈ RM .who 40.7） | guest.css:637（`body .oc-sdk-row`，SDK 覆盖块） |
| `.card` padding 12px / gap 8px（:41） | `.oc-card` padding 10→12px（gap 8 原已对齐） | guest.css:120-126 |
| `#root` gap 14px（:31） | `.oc-page` gap 10→14px（padding 12px 原已对齐） | guest.css:62-65 |
| `.section` gap 6px（:56） | SubCard body `.oc-col` gap 6 原已对齐；开关行与行段之间保持该间隔 | — |
| `.ports` gap 4px（:150） | 新增 `.oc-chip-row`：汇总胶囊行（RemoteInstance.tsx:2431）、忽略表 chip 行（:2492） | guest.css:146 |
| STATUS `#root` gap 6px（:144） | `.oc-rail` gap 8→6px | guest.css:561 |
| —（无表单先例，适度收） | `.oc-form` gap 8/10 → 6/8（两列网格不挤） | guest.css（.oc-form 块） |
| —（已紧凑） | 差异表格行（padding 4px 0，单行 24.8px）、日志 pre（11px/1.35）、行内 title/sub 层次 | 本批不动 |

**实测前后对照（CDP，fresh 场景检查结果卡）**：单行行距 36.8→**24.8px**、两行行距
50.2→**40.2px**、计划步骤行 32.8→**24.8px**；53 号（用户点名）重拍实看 = 字段区/检查
结果/计划行全部落 RM 视觉档、折行干净无挤压。实看清单：53/12/19/20/09/17/26/15 全过。

### 永久决策（有意为之，不挂账）

- **RM 大数字 22px / origin 徽章 10px / 成员行 11.5px 三档未引入**：面板无对应元素（无大数字读数、无 origin 标注、无成员嵌套行）。出现对应形态时再取档，不预造（出处：RM style.ts 实测对照表，2026-12-25 fix/rm-type-scale）。
- **「失败三落点」（操作台失败时同一错误原文最多同屏三处）**：操作台横幅、卡级横幅、「上次启动失败——」提示**不是同一状态渲染三次，是三个生命周期的状态在失败瞬间同文**——①操作台横幅随操作台存亡（下一次动作即被顶掉）；②卡级横幅贴卡顶、只在动作失败后存在（成功即清；用户滚到卡中部时它是唯一可见的错误）；③「上次启动失败——」挂在「下一步」行并驱动主动作禁用原因与卡头行动徽章（H7 U1②「同一份事实」、H7 U1⑥ 禁用自我解释），跨操作台收起/清空持续存在，直到下一次成功启动。三处各守一个「失败信息不丢」的语义位（zcode 同款多落点先例）；失败瞬间的重复是可接受的代价，删任何一处都会在某条路径上丢失败（出处：audit 台账 P3，2026-12-25 release-sweep 裁定，不改行为）。
- **「确认移除」浅红底深红字**：宿主 kit 的 light-destructive 现行为，与 app 体系一致，guest 不自绘（出处：audit 台账 P3）。
- **audit「待复核」标记不代勾**：逐图人眼复核是用户的最终关卡，机器重拍只改画面、不改复核结论（出处：audit README 结论制，H7 U4③）。
