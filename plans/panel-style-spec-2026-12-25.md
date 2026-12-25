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
