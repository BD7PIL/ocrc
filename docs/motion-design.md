# Agent 工具的动效设计原则 v2（ocrc web 动效规范）

日期：2026-12-22 ｜ v2（H7 U4① 重写：以**宿主动效指纹**为基准，替换 v1 的
"调研口径"自造值）｜ 来源：H4§1.4 宿主动效指纹归纳（`@openchamber/sdk` dist 产物
逐行直读）、GetStream purposeful-animations、Material Motion、HIG Reduce Motion
（文末参考）。

## 核心论断

**Agent 工具里，动效的主体不是装饰，而是"工作的可见性"。** 用户等待的是
一个正在劳动的 agent：流式文本、工具行、操作台阶段轨道——这些"过程动画"
本身就是反馈；除此之外的一切入场/装饰动效都必须极度克制，且**绝不重放历史**。

v2 的变化：v1 的时长/缓动是"调研量级"（120–220ms、decelerate）；v2 一律以
**宿主（openchamber app）实测指纹为准**——guest 是宿主的房客，动效节奏必须
与房东一致，否则同一屏里两套时间感（ocrc 旧版零过渡 vs 宿主 150ms 控件态，
H4§8-4 点名"差异为缺失，不是冲突"；补齐时也只能从指纹表里取值）。

## 宿主动效指纹（基准表，全部有 H4§1.4 锚点）

| 类别 | 时长 / 缓动 | 宿主锚点 |
| --- | --- | --- |
| 控件态（按钮/输入/触发器/复选/标签页） | 150ms `ease-out` / `ease-in-out`（Tailwind 默认曲线 = `cubic-bezier(.4,0,.2,1)`） | H4§1.4：`style.ts:217,237,249,268-271,280`；§1.4 指纹行"150ms ease-out / ease-in-out" |
| 列表行 / 图标换挂 | 120ms `ease-out` | H4§1.4：`style.ts:290`（列表行） |
| 进度条 / 高度展开档 | 0.2s（=200ms）`ease-out` | H4§1.4：`style.ts:187`（进度条 `transform 200ms ease-out`） |
| 弹层进（菜单/Select/Tooltip） | 251ms `linear()` spring（33 点采样；iOS 退化 `cubic-bezier(.26,.2,.13,1)`） | H4§1.4：`--oc-motion-popup-duration`，`DS/:907-911` |
| 弹层出 | 110ms `ease-in` | H4§1.4：`DS/:913-916` |
| 布局 morph（宽度/高度/开合） | 280–294ms `cubic-bezier(.22,1,.36,1)` 或 `linear()` spring | H4§1.4：`--oc-motion-layout-duration` 294ms、`.28s` 流式定稿 |
| 循环环境动画（spinner 环） | `.8s linear infinite`（kit 自有）；秒级 linear 循环（如 toast 倒计时 4s）只有量级参照 | H4§1.4：`oc-sdk-spin`；`oc-toast-countdown` |
| 历史挂载 | **零动画**（唯一挂载类动画 `oc-inline-picker-in 90ms` 是内联选择器弹层） | H4§1.4 指纹行"历史挂载零入场动画"〔推断标注〕 |
| 动画属性 | 只动 `opacity / transform / scale / translate` | H4§1.4：`DS/:896-901` |
| reduced-motion | 弹层只剩 opacity；全局 kill switch 见下节 | H4§1.4：`DS/:918-922` |

**准入规则**：新动效先在这张表里找锚点；找不到就说明为什么必须加、取哪个
档位（guest.css 注释里写明出处），再进 `scripts/check-style-tokens.mjs` 的
MOTION_TABLE——表外字面量门禁直接拦。

## 七条规则（guest 版判断标准）

1. **历史即即时（history mounts instantly）。** 打开面板时，已有服务器的
   卡片列表一次性渲染，零入场动画。动效只属于"你注视时到达的新事件"——
   用户点开的嵌套卡/确认块、job 启动时展开的操作台。回放历史动画 = 闪动
   （v1 已踩坑：入场级联导致多轮会话打开闪屏）。
2. **过程即动画（progress is the animation）。** job 操作台的阶段轨道
   （running→done→failed 就地变色换图标）、日志流上屏是主反馈；容器只入场
   一次，轮询级内容更新绝不重复触发容器动画。
3. **等待用叙事，不用大转轮。** 忙碌态 = 操作台/按钮 loading/脉冲点（叙事型），
   不用全屏 spinner；首屏读列表 = 与真卡同构的骨架 + 慢速 shimmer（H3 规则 5/6
   的"慢而稳"，1.4s linear；宿主 Skeleton 无动画、没有 shimmer 锚点，此项是
   唯一按调研口径取值的地方，guest.css 注释与门禁表均已如实注明）。
4. **入场 fade+rise 150ms、只动 transform/opacity、控件态曲线**（`oc-in`）。
   只对"新挂载的那一个"元素入场（仅新挂载，不级联、无 delay）；永远不做全页
   级联，历史挂载零动画（规则 1）。
5. **状态变化就地换装。** 操作台↔chip 在持久容器内换内容（容器不再卸载重挂）；
   阶段行图标三态（spinner/check/close）三张脸常驻、只翻 opacity（120ms
   crossfade）；chevron 旋转只动 transform。不做"删除旧的+插入新的"的进出场对。
6. **动效为可读性服务。** 被动画表达的状态必须有非动效冗余（颜色/文字/徽章）；
   弱化动态时全部入场/循环/过渡动画立即跳到终态（kill switch，见下节）。
7. **帧预算优先于动效。** 交互响应 p75 ≤ 200ms（LoAF >50ms 计入）——动效时长
   不是预算的豁免：150ms 入场 + 50ms 内的布局提交必须同帧完成；动画只走
   transform/opacity（合成器路径）正是为了不占主线程预算。高度过渡是唯一
   布局型例外（见下）。

## 本仓库已落地的映射（ocrc guest，H7 U4② 最小动效集，宁缺毋滥）

| 表面 | 动效 | 规则 / 指纹档 |
| --- | --- | --- |
| 服务卡列表（历史） | 零入场动画 | 规则 1 |
| 嵌套卡（检查结果/配对/差异/日志/密码/LAN 收尾） | fade+rise 150ms，仅新挂载 | 规则 4；控件态 150ms `cubic-bezier(.4,0,.2,1)` |
| 横幅（卡级错误/操作台失败/配对失败/对端日志失败） | fade+rise 150ms，仅新挂载 | 同上 |
| 确认块（安装/升级/移除） | fade+rise 150ms，仅新挂载 | 同上 |
| 操作台 ↔ 结果 chip | 容器内就地过渡：容器持久（去卸载+挂载），chip 挂载 fade+rise 150ms，回看即时展开 | 规则 5 |
| 操作台日志块展开/收起 | 高度过渡 0.2s ease-out（grid `0fr↔1fr`）——transition 挂在基类上，展开（0fr→1fr）与收起（1fr→0fr）**同走一条 0.2s 过渡**，没有"收起瞬时"的特例；失败自动展开走的也是这条 | 规则 7 例外：布局型，唯一豁免，档位 = kit 进度条 200ms |
| 列表骨架 shimmer | 1.4s linear 左→右慢扫；reduced-motion 停 | 规则 3；H3 S1.6 口径（无宿主锚点，如实注明） |
| 阶段行图标换挂（⟳/✓/✗） | 三脸常驻 opacity crossfade 120ms ease-out | 规则 5；kit 列表行 120ms |
| 折叠钮 chevron | transform 旋转 150ms ease-out | 控件态 150ms |
| 弹层（kit 菜单/Select/Tooltip） | **kit 侧无入退场动画**：已装 SDK 2.11.1 的 `style.js` 没有弹层 transition/animation（只有 `oc-sdk-spin` 与控件 150/120/200ms 过渡），`popup.js` 也没有 animate 调用——打开/关闭即时；251ms spring / 110ms ease-in 是宿主 app 的 `--oc-motion-popup-*` 指纹，不是 guest 实际渲染的 kit 行为（H6 §11.2 同记），guest 不另造 | 如实记录；kit 动画不是本仓控制面 |
| reduced-motion | guest 版全局 kill switch：`animation: none !important; transition: none !important`——所有入场/过渡/循环动画直接终态（降级 = 跳过，非变慢） | 规则 6 |

## reduced-motion：guest 版 kill switch

宿主的弹层自带 reduced-motion 降级（只剩 opacity，`DS/:918-922`），但 kit 的
mount 组件管不到 guest 自己的 CSS——guest.css 里按同一条原则加全局开关：

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation: none !important;
    transition: none !important;
  }
}
```

语义是**跳到终态**，不是变慢：入场动画死了内容直接可见（`oc-in` 只在 keyframe
的 `from` 里定义初态，动画不跑 = 终态）；shimmer 停扫；高度过渡直接开合。
`transition: none` 比 v1 的 `.01ms` 技巧更彻底且门禁表无需为它开口子。

已知边界（如实注明）：表单互斥（H7 U3b⑥）开/关表单会把列表子树整体卸载重挂，
用户开过的嵌套卡与操作台会以"新挂载"身份重播一次 150ms 入场——DOM 层面无法
区分"第一次挂载"与"互斥重挂"，接受此边界（单一卡片、单次、无级联）。

## 门禁联动

时长/缓动常量表在 `scripts/check-style-tokens.mjs`（MOTION_TABLE）：guest.css
里出现的每个时长必须在表内、缓动必须匹配该时长的许可清单，"有时长无缓动"
同样拦截。表 = 指纹表的机器可读版；两边以本文为准，改一处必须同步另一处。

## 帧预算

- 交互响应（点击→视觉反馈）p75 ≤ 200ms；Long Animation Frame（LoAF）>50ms 计入。
- 动画只走 transform/opacity（合成器路径）；**唯一例外**是日志块高度过渡
  （grid-template-rows，布局型）：200ms 一次性、块内内容不重排他处，为
  "展开日志"这条高频动线换这一项布局成本（U4② 明写"高度过渡 0.2s"）。
- 骨架 shimmer 是唯一的 infinite 循环动画；历史/列表路径零循环动画。

## 参考

- H4§1.4 宿主动效指纹归纳（evidence/return-2026-12/H4-openchamber-design-language.md）
  — 本文所有时长/缓动的出处与行号
- GetStream, "Purposeful iOS Animations" — 动画要敏捷精准、不增加感知延迟
  （github.com/GetStream/purposeful-ios-animations）
- Material Motion — 入场 decelerate、150–300ms、仅 transform/opacity
  （m3.material.io/styles/motion）
- Apple HIG — Reduce Motion（developer.apple.com/design/human-interface-guidelines）
- ChatGPT / Claude / Discord / Slack 模式归纳 — 历史零动画、流式为主体、
  打字指示器掩蔽延迟、上滚暂停自动跟随
