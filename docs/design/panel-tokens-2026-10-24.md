# guest 视觉契约表（v2 · 2026-12-22 重锚，基于 @openchamber/sdk 2.11.1）

> guest 帧里**真实存在**的令牌 = SDK 注入 + kit 内部量。这张表只描述契约本身；
> 门禁 `scripts/check-style-tokens.mjs`（v2）**运行时从已装 SDK 的 dist 产物推导
> 白名单**，不在门禁里硬编码第二份——宿主升级换 devDep 后门禁自动跟随。
> 本表与门禁的差异以门禁推导结果为准。
>
> 上一版（2.5.1 时代）的字阶/字重/圆角表已作废：那些令牌（`--text-*`、
> `--font-weight-*`、`--radius-sm/md/xl`、`--border`、`--foreground`、
> `--muted-foreground`、`--background`）**不注入 guest**，引用它们的 fallback
> 永远生效（H4§3.1/§5.1）；`--font-weight-normal` 在 2.11.0 连名字都没了（H4§1.3）。

## 1. 令牌从哪来（SDK 2.11.1 实测，dist 产物）

| 来源 | 产物 | guest 得到什么 |
| --- | --- | --- |
| `applyHostReady`（`dist/ui/theme.js` 的 `TOKEN_VARS` + `SYNTAX_TOKEN_VARS`） | 每次宿主 onReady 快照重涂 | 27 语义令牌 ×（宿主名 + `--oc-*` 别名）+ 8 语法令牌 ×2；根 `font-family`/`font-size`（= 宿主界面字号，缺省 `.875rem`）/`line-height:1.45`/`color`；`colorScheme`、`data-oc-surface`、`data-oc-theme` |
| kit 样式（`dist/ui/style.js` 的 `GUEST_UI_LOOK_CSS`） | 首次挂 kit 时注入 | `.oc-sdk-*` 组件类 + 内部量 `--oc-sdk-{edge,field-bg,raised-bg,field-lift,raised-lift,lit,float-edge,float,tone,tone-text}`（亮/暗两套） |
| 客滚动条（`dist/scrollbar-style.js`） | 帧级 | `--oc-scrollbar-thumb(-hover)` + 6px 细滚动条 |

ocrc 侧入口：`src/shared/host-theme.ts`（`connectThemedHost()` = `connectHost()` +
首个 onReady 里 `applyHostReady(ctx, document.documentElement)`）。

## 2. 契约词汇表（注入实值的键，值随所选主题）

| 组 | 令牌（宿主名） | guest 用途（ocrc 实际用法） |
| --- | --- | --- |
| 面层 | `--surface-background` / `--surface-elevated` / `--surface-subtle` / `--surface-muted` | 面板帧底 / **卡面（.oc-card）** / 备用中间层 / **嵌套层（日志块、结果 chip）** |
| 面上文字 | `--surface-foreground` / `--surface-muted-foreground` / `--surface-elevated-foreground` | 正文 / 次要文字（计数、时间、图标环）/ elevated 面上的正文 |
| 线与控件 | `--interactive-{border,hover,active,selection,selection-foreground,focus-ring}` | hairline（卡边、分区线、轨道连线）/ hover 叠层 / 选区 / 焦点环 |
| 状态 | `--status-{success,warning,error,info}` | 徽章、阶段轨道图标、错误横幅、结果 chip、状态点 |
| 可读性修正 | `--primary(-foreground,-text)`、`--{success,warning,error,info}-text` | 主色系 / 状态色落在底色上时的文字变体 |
| 字体 | `--font-sans` / `--font-mono`（+ `--oc-*` 别名） | 正文 / 日志、时间戳、链接 |
| 圆角 | `--radius`（单值；无 -sm/md/xl 族） | 卡 = `var(--radius)`；卡内二级 = `calc(var(--radius) - 2px)`（kit `controlRadius` 同式） |

全部令牌另有 `--oc-*` 别名（`--oc-bg/--oc-elevated/--oc-fg/--oc-muted/--oc-border/…`，
`theme.js` `TOKEN_VARS` 全表）。fallback 是单值、双主题无法兼顾：正常路径由宿主
注入实值；fallback 只在脱离宿主预览时生效，**定死取默认主题 light 实值**
（H7 U2③；出处 `THEME/themes/openchamber-light.json`，evidence H4§1.2）。

## 3. 值域规则（门禁 v2 逐条拦截）

| 维度 | 规则 | guest 写法 |
| --- | --- | --- |
| 颜色 | hex/rgb/named 只许作白名单令牌 fallback，且值 = 默认主题 light 实值（现仅 4 个 status：error `#b7493f` / warning `#886914` / success `#517734` / info `#2c6ebd`） | `var(--status-success, #517734)`；`transparent/currentColor/inherit` 关键字不限 |
| 字号 | 只许 rem 相对值或 `len()` 几何 | `1rem`（= guest 根字号 = 宿主界面字号）；`calc(12rem / 14)`（= SDK `len(12)`，默认根 14px 时 12px）。**guest.css 自用**最小 12px；已装 SDK 2.11.1 的 kit 自身另有 11px（`.oc-sdk-badge` 的 `len(11)`）等值——「11px 不存在于体系」不成立，只是 guest 不自造。禁 px、禁 `--text-*` |
| 间距/盒尺寸 | 禁 px 字面量，随宿主字号整体缩放（防"字涨盒不涨"） | `calc(Nrem / 14)`；豁免：≤1px hairline 线宽、`--radius` fallback 与 `calc(var(--radius) ± Npx)` 偏移、`@media` 视口断言 |
| 时长/缓动 | 常量表（表外 fail；新值先在 H4§1.4 宿主直方图找锚点） | 控件态 `150ms ease-out`（或 `ease-in-out`，= `--transition-fast` 同值）；弹层 `251ms` linear() spring 进 / `110ms ease-in` 出；布局 morph `280ms`/`294ms` `cubic-bezier(.22,1,.36,1)` 或 linear()。注意：`--oc-motion-*` **不注入 guest**，只能写表内字面量 |

字重没有注入令牌：guest 用字面量（400/500/600，宿主排版的固定约定值）。

## 4. kit 几何与引用语言（SDK `style.js`）

kit 令牌解析一律 `var(--宿主名, var(--oc-别名, fallback))`（OC_ALIAS 27 项）；
几何单位 `len(px) = calc(px rem / 14)`（`style.js` 导出）。按钮 32/28/24px
（default/sm/xs）× 500 字重；输入 32、触发器 28、tab 28、row padding 6×8；
`pointer:coarse` 时按钮/输入 ≥36px、行/选项 44px。按钮五 variant
（default/secondary/outline/ghost/destructive）+ loading 自带 spinner。
图标仅 4 个内嵌 path（`icon()` 未从 ui 入口导出，guest 按 path 复刻）。

## 5. 交互时序（参考 zcode，只学时序不学像素）

- 长操作运行 → 操作台自动展开：阶段轨道（tick 实测的状态迁移）+ 默认折叠的等宽日志
  （失败自动展开；贴底 ≤2px 才自动跟随；展开给复制）。
- 成功 → 3 秒收起成结果 chip（点开回看）；失败 → 保持展开 + 红横幅。
- 动作三级：唯一 primary（推进动线）/ outline 次级 / ghost 三级与折叠器；危险项
  destructive + 独立确认块。
- 组头 = 标题 + 计数（muted）+ 右侧动作。

## 历史注记

- 0.9.x 病灶（`oc-xs:11px` 低于 guest 自用最小字号、裸 `<strong>` 不进字阶、依赖宿主未
  文档化类）在 0.10.0 重写 guest.css 为纯布局层时消除。
- 0.10.x–0.11.x 的门禁 v1 只管颜色与字号且把 `--text-*` 当契约——那正是"guest 里
  不存在的令牌被引用"的根源（H4§5.1）。v2（本次）改为 SDK 推导白名单 + 值域规则，
  guest.css 同批清理契约外令牌、status fallback 对齐默认主题 light、卡片改面层
  语言、间距 len() 化（H7 U2 全节）。
