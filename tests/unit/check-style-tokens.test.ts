/**
 * 样式令牌门禁的检测力回归（终审R2#11）：v2 重写曾把 v1 的「TSX 裸 hex」整条
 * 规则静默丢掉——门禁行为变更没有测试，检测力回归 CI 永远绿。这里把坏样例
 * （应抓）与好样例（应放）矩阵锁进仓库：在临时目录按真实布局镜像（checker 原样
 * 拷贝 + 真 SDK dist 推导白名单），喂入夹具后断言**每一条坏样例都命中其专属
 * 报错、好样例零命中、违规定位集精确**。checker 是带顶层副作用的脚本，不改造成
 * 可导出模块——用子进程跑真实文件，锁的就是 CI 里真正运行的那份行为。
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const repoChecker = join(repoRoot, 'scripts', 'check-style-tokens.mjs')
const repoSdk = join(repoRoot, 'extensions', 'ocrc', 'node_modules', '@openchamber', 'sdk')

/** checker 的 CSS `where` 是硬编码 POSIX 字面量（`extensions/ocrc/src/shared/guest.css`）；
 *  TSX 的 `where` 是 `file.slice(root.length + 1)`，随平台分隔符变化（终审R3#2/#19：
 * 写死 Windows 反斜杠在 ubuntu-latest CI 上会 0 命中）。两种定位各按真实来源构造。 */
const CSS_FILE = 'extensions/ocrc/src/shared/guest.css'
const TSX_FILE = join('extensions', 'ocrc', 'src', 'panel', 'fixture.tsx')

/** 夹具 guest.css：每条样例上一行放唯一 marker 注释（占一行，用于算行号）。 */
const cssFixture: string[] = []
const css = (marker: string, ...lines: string[]) => {
  cssFixture.push(`/* ${marker} */`, ...lines)
}
css('css-s1', '.s1 { color: var(--status-error, #b7493f); outline-color: #ff0000; }')
css('css-s2', '.s2 { color: var(--status-success, #ff1234); }')
css('css-s3', '.s3 { animation: oc-pulse 1.4s linear infinite; }')
css('css-s4', '.s4 { transition: opacity 150ms; }')
css('css-s5', '.s5 { transition-timing-function: cubic-bezier(0.99, 0, 0.99, 1); }')
css('css-s6', '@media (min-width: 480px) { .s6 { width: 4px; } }')
css('css-s7', '  .s7 { color: var(--status-error,')
css('css-s7b', '  #ff0000); }')
css('css-s8', '.s8 { width: 5px; }')
// 终审R3#23(b)：多行 @media 前置条件 + 块内 px 同行的坏样例（inMedia 到 { 才结束）
css('css-s9a', '@media (min-width: 600px')
css('css-s9', '  ) and (orientation: landscape) { .s9 { width: 6px; } }')
// 终审R3#20：多行 transition 声明（名一行、值续行）不能绕过时长/缓动表
css('css-s10a', '.s10 { transition:')
css('css-s10', '  grid-template-rows 999ms ease-out; }')
// 终审R3#23(d)：跨行 var( fallback 的 token 落在续行（carry.token === null）——坏令牌
css('css-s11a', '  .s11 { color: var(')
css('css-s11b', '    --bogus-token,')
css('css-s11', '    #b7493f); }')
// 终审R3#20：多行 timing-function 子属性续行
css('css-s12a', '.s12 { transition-timing-function:')
css('css-s12', '  cubic-bezier(0.99, 0, 0.99, 1); }')
// 终审R3#21：同行动画列表里 oc-shimmer 不能掩护另一条 infinite 动画
css('css-s13', '.s13 { animation: oc-shimmer 1.4s linear infinite, oc-spin 150ms ease-out infinite; }')
css('css-g1', '.g1 { color: var(--status-error, #b7493f); border-color: var(--status-warning, #886914); }')
css('css-g2', '.g2 { animation: oc-shimmer 1.4s linear infinite; }')
css('css-g3', '.g3 { transition-duration: 150ms; }')
css('css-g4', '.g4 { transition-timing-function: ease-out; }')
css('css-g5', '@media (min-width: 600px')
css('css-g5b', '  ) and (orientation: landscape) {')
css('css-g5c', '  .g5 { margin: 1rem; }')
css('css-g5d', '}')
css('css-g6', '  .g6 { color: var(--status-warning,')
css('css-g6b', '  #886914); }')
// 终审R3#22：照头注释/文档写的省略前导零曲线 = 表内同一曲线，应放行
css('css-g7', '.g7 { transition: opacity 150ms cubic-bezier(.4, 0, .2, 1); }')
// 终审R3#20：多行 transition 声明但值合法——不误报
css('css-g8a', '.g8 { transition:')
css('css-g8b', '  opacity 150ms ease-out; }')
// 终审R3#23(d)：跨行 var( fallback 的 token 落在续行且合法——放行
css('css-g9a', '  .g9 { color: var(')
css('css-g9b', '    --status-error,')
css('css-g9', '    #b7493f); }')
// 终审R3#8：theme.js 的 --syntax-* 宿主名在白名单里（旧推导只收数组首元素会报契约外）
css('css-g10', '.g10 { color: var(--syntax-keyword); }')
// 终审R4#2：同一行多个动画项逐项配对——第一项缓动不在该时长许可表里必须抓
// （此前把整行时长/缓动平铺，靠第二项的 ease-out 蒙混过关）
css('css-s14', '.s14 { transition: opacity 150ms ease-in, transform 150ms ease-out; }')
css('css-s15', '.s15 { animation: a 150ms ease-in, b 150ms ease-out; }')
// 终审R4#13：未闭合 var( 的 fallback 写在开块行 → 闭合行按整段验收（值错要抓）
css('css-s16a', '  .s16 { color: var(--status-error, #ff0000')
css('css-s16', '  ); }')
// 终审R4#14：infinite 只看 animation 值——行内 content:"oc-shimmer" 不能豁免
css('css-s17', '.s17 { animation: oc-pulse 1.4s linear infinite; content: "oc-shimmer"; }')
// 终审R4#18：字号/字阶规则族夹具（--text-* 显式禁令、font-size 契约）
css('css-s18', '.s18 { color: var(--text-body); }')
css('css-s19', '.s19 { font-size: 2em; }')
// 终审R4#13：开块行未闭合 var(、闭合行合法值 → 放行
css('css-g11a', '  .g11 { color: var(--status-error, #b7493f')
css('css-g11', '  ); }')
// 终审R4#2：多项均合法 → 放行
css('css-g12', '.g12 { transition: opacity 150ms ease-out, transform 120ms ease-out; }')
// 终审R5#19：跨行 var() 闭合行 `)` 之后的内容继续按普通行扫描（此前 return null 漏掉）
css('css-s20a', '.c1 { color: var(--status-error,')
css('css-s20', '#b7493f); outline-color: #ff0000; background: red; border-color: rgb(1,2,3); }')
css('css-s21a', '.c2 { color: var(--status-error,')
css('css-s21', '#b7493f); border-color: var(--status-error,#ff0000); }')
// 终审R5#23：跨行非颜色 fallback 放行（不得误报成 hex fallback）
css('css-g14a', '.g14 { color: var(--surface-elevated,')
css('css-g14', 'transparent); }')
css('css-g15a', '.g15 { color: var(--surface-muted-foreground,')
css('css-g15', 'inherit); }')
css('css-g16a', '.g16 { color: var(--font-mono,')
css('css-g16', 'ui-monospace, monospace); }')
css('css-g17a', '.g17 { border-radius: var(--radius,')
css('css-g17', '9px); }')
// 终审R5#24：长写 animation-iteration-count 的 infinite 照抓
css('css-s22', '.s22 { animation-iteration-count: infinite; }')
// 终审R5#25：跨行 font-size 值照抓
css('css-s23a', '.s23 { font-size:')
css('css-s23', '  2em; }')
// 终审R5#26：@media 不在行首（同行前有别的规则）——块内 px 照抓 / 合法放行
css('css-s24', '.s24b { margin: 1rem; } @media (min-width: 600px) { .s24c { width: 4px; } }')
css('css-g18', '.g18 { color: var(--status-error, #b7493f); } @media (min-width: 600px) { .g18b { margin: 1rem; } }')
// 终审R5#27：坏子属性时长夹具（只查时长表，不与缓动配对）
css('css-s25', '.s25 { transition-duration: 999ms; }')
// 终审R6#18：同一行多条声明逐条配对（shorthand 的 150ms 不能借后一条 timing-function 的 ease-out）
css('css-s26', '.s26 { transition: opacity 150ms ease-in; transition-timing-function: ease-out; }')
// 终审R6#20：同行多条 font-size / 冒号前空白 / 大写属性名都要抓到
css('css-s27', '.s27 { font-size: 1rem; font-size: 2em; }')
css('css-s28', '.s28 { font-size : 2em; }')
css('css-s29', '.s29 { FONT-SIZE: 3em; }')
// 终审R6#24：字符串里的 @media 不豁免后面的 px；大写 @MEDIA 仍要豁免视口条件、抓块内 px
css('css-s30', '.s30 { content: "@media"; width: 5px; }')
css('css-s31', '@MEDIA (min-width: 600px) { .s31 { width: 6px; } }')
// 终审R6#21：CSS 里紧贴值的块注释开头（1rem/* note）要吃掉续行
css('css-g27', '.g27 { margin: 1rem/* note', '  width: 4px */ }')

/** 夹具 fixture.tsx：同样 marker 定位。 */
const tsxFixture: string[] = []
const tsx = (marker: string, ...lines: string[]) => {
  tsxFixture.push(`/* ${marker} */`, ...lines)
}
tsx('tsx-s1a', 'export const S1 = () => (', '  <div style={{')
tsx('tsx-s1', '    margin: 2,', '  }} />', ')')
tsx('tsx-s2', "export const S2 = () => <div style={{ color: '#ff0000' }} />")
tsx('tsx-s3', "export const S3 = () => <div style={{ backgroundColor: 'red' }} />")
tsx('tsx-s4', "export const S4 = () => <div style={{ borderColor: 'rgb(255, 0, 0)' }} />")
tsx('tsx-s5', "export const S5 = () => <div style={{ gridArea: 'Q // A', margin: 8 }} />")
tsx('tsx-s6', "export const S6 = ({ wide }: { wide: boolean }) => <div style={wide ? { gap: 4 } : { gap: '1rem' }} />")
tsx('tsx-s7', "export const S7 = () => <div style={{ transitionTimingFunction: 'cubic-bezier(0.99, 0, 0.99, 1)' }} />")
tsx('tsx-s8', "export const S8 = () => <div style={{ animation: 'oc-pulse 1.4s linear infinite' }} />")
tsx('tsx-s9', 'export const S9 = () => <div style={{ margin: 3 }} />')
// 终审R3#23(c)：margin '0 4' 里的 4 照抓（0/auto 放行不掩护混排）
tsx('tsx-s10', "export const S10 = () => <div style={{ margin: '0 4' }} />")
// 终审R3#21：TSX 侧同行动画列表里 oc-shimmer 不能掩护另一条 infinite 动画
tsx('tsx-s13', "export const S13 = () => <div style={{ animation: 'oc-shimmer 1.4s linear infinite, oc-spin 150ms ease-out infinite' }} />")
tsx('tsx-g1', "export const G1 = () => <div style={{ color: 'var(--status-error, #b7493f)' }} />")
tsx('tsx-g2', "export const G2 = () => <div style={{ margin: '2rem', gap: 0 }} />")
tsx('tsx-g3', "export const G3 = () => <div style={{ margin: '0 auto' }} />")
tsx('tsx-g4', "export const G4 = () => <div style={{ gap: 'calc(1rem / 14)' }} />")
tsx('tsx-g5', "export const G5 = () => <div style={{ transitionDuration: '150ms' }} />")
tsx('tsx-g6', "export const G6 = () => <div style={{ animation: 'oc-shimmer 1.4s linear infinite' }} />")
tsx('tsx-g7', "export const G7 = () => <div style={{ transitionTimingFunction: 'ease-out' }} />")
tsx('tsx-g8', "export const G8 = ({ wide }: { wide: boolean }) => <div style={wide ? { gap: '1rem' } : { gap: '2rem' }} />")
tsx('tsx-g9', '/* style={{ margin: 9 }} 旧实现对照（块注释不喂门禁） */')
tsx('tsx-g10', "const probe = 'style={{ margin: 9 }}'")
// 终审R3#23(a)：跨行 /* */ 块注释里的样本文本不喂门禁（inBlock 状态机）
tsx('tsx-g11', '/* 跨行块注释开始', '   style={{ margin: 11 }}', '*/')
// 终审R4#12：字符串里的 `/*` 不得打开块注释状态（后续行的违规照抓）
tsx('tsx-s12', "const glob = 'src/*'", 'export const S12 = () => <div style={{ margin: 12 }} />')
// 终审R4#12：// 行注释里的 `/*` 不得把 inBlock 带到后续行
tsx('tsx-s14', '// note /* not a block comment', 'export const S14 = () => <div style={{ margin: 14 }} />')
// 终审R4#15：JSX 文本撇号 Don't 不得吞掉同行后续的 style 识别
tsx('tsx-s15', "export const S15 = () => <p>Don't <span style={{ margin: 15 }} /></p>")
// 终审R4#14：animation 值外的 oc-shimmer（className）不能豁免其它 infinite 动画
tsx('tsx-s17', "export const S17 = () => <div className=\"oc-shimmer\" style={{ animation: 'oc-pulse 1.4s linear infinite' }} />")
// 终审R4#16：混合简写里夹裸数字要抓
tsx('tsx-s19', "export const S19 = () => <div style={{ margin: '1rem 4' }} />")
// 终审R4#17：属性名/值跨行（margin: ⏎ 4,）也要抓到
tsx('tsx-s20a', 'export const S20 = () => (', '  <div style={{')
tsx('tsx-s20', '    margin:', '      4,', '  }} />', ')')
// 终审R4#18：TSX 字号规则族夹具（fontSize 禁、内联 --text-*）
tsx('tsx-s21', 'export const S21 = () => <div style={{ fontSize: 12 }} />')
tsx('tsx-s22', "export const S22 = () => <div style={{ color: 'var(--text-body)' }} />")
// 终审R4#19：JSX 文本/属性字符串里的英文颜色词不是 CSS 颜色（样式之外的英文文案）
// 终审R8#24：好样本必须真正进入颜色扫描（带合法 style），JSX 文本/属性里的英文色词仍不误报
tsx('tsx-g12', 'export const G12 = () => <span style={{ color: "var(--status-error, #b7493f)" }}>Black</span>')
tsx('tsx-g13', 'export const G13 = () => <Badge label="Red" style={{ color: "var(--status-error, #b7493f)" }} />')
// 终审R4#16：零/auto/rem 混合简写各段合法 → 放行（与书写顺序无关）
tsx('tsx-g14', "export const G14 = () => <div style={{ margin: '1rem 0' }} />")
tsx('tsx-g15', "export const G15 = () => <div style={{ padding: '0 calc(4rem / 14)' }} />")
tsx('tsx-g16', "export const G16 = () => <div style={{ margin: '0 1rem' }} />")
// 终审R5#20：TSX 内联 style 的动画声明跨行（属性名一行、值续行）不再跳过整条规则
tsx('tsx-s23a', 'export const S23 = () => (', '  <div style={{')
tsx('tsx-s23', '    animation:', "      'oc-pulse 1.4s linear infinite',", '  }} />', ')')
tsx('tsx-s24a', 'export const S24 = () => (', '  <div style={{')
tsx('tsx-s24', '    transition:', "      'opacity 999ms ease-in',", '  }} />', ')')
tsx('tsx-s25a', 'export const S25 = () => (', '  <div style={{')
tsx('tsx-s25', '    transitionTimingFunction:', "      'cubic-bezier(0.99, 0, 0.99, 1)',", '  }} />', ')')
tsx('tsx-g17a', 'export const G17 = () => (', '  <div style={{')
tsx('tsx-g17', '    transition:', "      'opacity 150ms ease-out',", '  }} />', ')')
// 终审R5#21：JSX 文本里的孤立 `/*`（无闭合）不打开块注释状态
tsx('tsx-s26', 'export const S26 = () => (', '  <p>use /* here</p>', '  <div style={{ margin: 16 }} />', ')')
// 终审R5#21：`;//`（前导不是空白）仍是行注释，不把 /* 带进块注释
tsx('tsx-s27', 'const q1 = 1;// note /*', 'export const S27 = () => <div style={{ margin: 17 }} />')
// 终审R5#22：引号键的盒属性同样受检
tsx('tsx-s28', "export const S28 = () => <div style={{ 'margin': 4 }} />")
tsx('tsx-s28ba', 'export const S28b = () => (', '  <div style={{')
tsx('tsx-s28b', "    'padding': 6,", '  }} />', ')')
// 终审R5#24：React 长写 animationIterationCount infinite 照抓
tsx('tsx-s29', "export const S29 = () => <div style={{ animationIterationCount: 'infinite' }} />")
// 终审R5#27：TSX 坏子属性时长（只查时长表，不与缓动配对）
tsx('tsx-s30', "export const S30 = () => <div style={{ transitionDuration: '999ms' }} />")
// 终审R6#27：好样例——字号 1rem / calc(12rem/14)、hairline border、radius 偏移
css('css-g19', '.g19 { font-size: 1rem; }')
css('css-g20', '.g20 { font-size: calc(12rem / 14); }')
css('css-g21', '.g21 { border: 1px solid var(--interactive-border, transparent); }')
css('css-g22', '.g22 { padding: calc(var(--radius) - 2px); }')
// 终审R6#22：CSS 长写 animation-name/iteration-count 同声明的 infinite 豁免
css('css-g23', '.g23 { animation-name: oc-shimmer; animation-iteration-count: infinite; }')
// 终审R6#25：CSS 选择器 .red / .white / .tan 是类名，不是具名色
css('css-g24', '.red { color: var(--status-error, #b7493f); }')
css('css-g25', '.white, .tan { color: var(--status-info, #2c6ebd); }')
// 终审R6#18：同一行两条声明各自合法则放行
css('css-g26', '.g26 { transition: opacity 150ms ease-out; transition-timing-function: ease-out; }')
// 终审R6#17：JSX 文本撇号 It's 不得吞掉同行后续 style（hex + 盒属性都要抓）
tsx('tsx-s31', "export const S31 = () => <p>It's <span style={{ color: '#ff0000', margin: 4 }} /></p>")
// 终审R6#18：TSX 非 style 的 title="ease-out" 不能替 shorthand 里的 ease-in 配对
tsx('tsx-s32', `export const S32 = () => <div title="ease-out" style={{ transition: 'opacity 150ms ease-in' }} />`)
tsx('tsx-g18', `export const G18 = () => <div title="ease-out" style={{ transition: 'opacity 150ms ease-out' }} />`)
// 终审R6#19：JSX 文本里的 /*（即使后续行有 */）不打开块注释；// 不截断同行 style
tsx('tsx-s33a', 'export const S33 = () => (', '  <p>a: /* here</p>')
tsx('tsx-s33', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-s34', "export const S34 = () => <p>Path // root</p><div style={{ margin: 6 }} />")
// 终审R6#21：TSX 代码里的 // 紧跟数字也是行注释（1// style=... 不喂盒属性）
tsx('tsx-g23', 'const q = 1// style={{ margin: 5 }}')
// 终审R6#22：长写 animationIterationCount 按同名 animationName 豁免 oc-shimmer
tsx('tsx-s35', "export const S35 = () => <div style={{ animationName: 'oc-pulse', animationIterationCount: 'infinite' }} />")
tsx('tsx-g19', "export const G19 = () => <div style={{ animationName: 'oc-shimmer', animationIterationCount: 'infinite' }} />")
// 终审R6#23：三元表达式（两支都验）、标识符、含逗号字符串的 var() 不误报；坏三元分支照抓
tsx('tsx-s36', "export const S36 = () => <div style={{ margin: open ? '1rem' : 4 }} />")
tsx('tsx-g20', "export const G20 = (open: boolean) => <div style={{ margin: open ? '1rem' : '2rem' }} />")
tsx('tsx-g21', "export const G21 = () => <div style={{ margin: space }} />")
tsx('tsx-g22', "export const G22 = () => <div style={{ gap: 'var(--radius, 9px)' }} />")
// 终审R6#26：内联盒间距不再豁免 1px（hairline 只属于 CSS border 线宽）
tsx('tsx-s37', "export const S37 = () => <div style={{ margin: '1px' }} />")
tsx('tsx-s38', "export const S38 = () => <div style={{ gap: '1px' }} />")
// 终审R7#16：跨行值的颜色失明——CSS 冒号在上一行 / 括号折行 / TSX 跨行三元 / 多行模板串
css('css-s32', '.s32 { color:', '  #ff0000; }')
css('css-s33', '.s33 { background: linear-gradient(', '  90deg, #ff0000, #00ff00); }')
tsx('tsx-s39a', 'export const S39 = () => (')
tsx('tsx-s39', '  <div style={{', '    color: isErr', "      ? '#ff0000'", "      : 'inherit',", '  }} />', ')')
tsx('tsx-s40a', 'export const S40 = () => (')
tsx('tsx-s40', '  <div style={{', '    color: `var(', '      --bogus-token, #b7493f)`', '  }} />', ')')
// 终审R7#17：多行 @media 续行 prelude 含 px 的好样例/坏样例（坏 px 分处另一行）
css('css-g28', '@media (min-width: 600px) and', '  (max-width: 900px) {', '  .g28 { margin: 1rem; }', '}')
css('css-s34a', '@media (min-width: 600px) and', '  (max-width: 900px) {')
css('css-s34', '  .s34 { width: 7px; }', '}')
// 终审R7#18：长写 animationName + animationIterationCount 跨行合法（CSS/TSX 都放行）
css('css-g29', '.g29 {', '  animation-name: oc-shimmer;', '  animation-iteration-count: infinite;', '}')
tsx('tsx-g24a', 'export const G24 = () => (')
tsx('tsx-g24', '  <div style={{', "    animationName: 'oc-shimmer',", "    animationIterationCount: 'infinite',", '  }} />', ')')
// 终审R7#19：motion 属性/关键字/单位大小写不敏感（大写不能绕过规则）
css('css-s35', '.s35 { animation: oc-pulse 1.4s linear INFINITE; }')
css('css-s36', '.s36 { ANIMATION: oc-pulse 999ms ease-out; }')
css('css-s37', '.s37 { animation-iteration-count: INFINITE; }')
css('css-s38', '.s38 { TRANSITION-DURATION: 999ms; }')
css('css-s39', '.s39 { transition-duration: 999MS; }')
tsx('tsx-s41', "export const S41 = () => <div style={{ animation: 'oc-pulse 1.4s linear INFINITE' }} />")
// 终审R7#20：引号字符串与 url(...) 实参不是颜色（content:"blue"/"#abc"、url(#fff)）
css('css-g30', '.g30::after { content: "blue"; }')
css('css-g31', '.g31::after { content: "#abc"; }')
css('css-g32', '.g32 { fill: url(#fff); }')
tsx('tsx-g25', "export const G25 = () => <div style={{ backgroundImage: 'url(#fff)' }} />")
// 终审R7#21：TSX `style=` 与 `{` 跨行（中间有注释/空行）也要进入样式扫描
tsx('tsx-s42a', 'export const S42 = () => (', '  <div style=')
tsx('tsx-s42', '    {{ margin: 4 }} />', ')')
// 终审R8#15：多行 var() 闭合行之后仍在同一属性值（逗号续项）必须继续检查
css('css-s40a', '.s40 { background: var(--status-error,')
css('css-s40', '#b7493f), #ff0000; }')
css('css-s41a', '.s41 { background: var(--status-error,')
css('css-s41', '#b7493f), var(--status-warning, #ff1234); }')
css('css-s42a', '.s42 { box-shadow: 0 0 0 0 var(--interactive-border,')
css('css-s42', 'transparent), 0 0 0 0 red; }')
// 终审R8#16：animation-name 反序/跨行/简写名合法；多名字列表 infinite 要抓
css('css-g33', '.g33 { animation-iteration-count: infinite; animation-name: oc-shimmer; }')
css('css-g34', '.g34 {', '  animation-iteration-count: infinite;', '  animation-name: oc-shimmer;', '}')
css('css-g35', '.g35 { animation: oc-shimmer 1.4s linear; animation-iteration-count: infinite; }')
tsx('tsx-g26a', 'export const G26 = () => (')
tsx('tsx-g26', '  <div style={{', "    animationIterationCount: 'infinite',", "    animationName: 'oc-shimmer',", '  }} />', ')')
css('css-s43', '.s43 { animation-name: oc-shimmer, oc-pulse; animation-iteration-count: infinite; }')
tsx('tsx-s44', "export const S44 = () => <div style={{ animationName: 'oc-shimmer, oc-pulse', animationIterationCount: 'infinite' }} />")
// 终审R8#17：跨行 JSX 文本里的 /* 不打开块注释（即使文件后面有 JSX 注释的 */）
tsx('tsx-s45a', 'export const S45 = () => (', '  <p>', '    use /* here', '  </p>')
tsx('tsx-s45', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-s45b', 'export const S45b = () => <div>{/* note */}</div>')
// 终审R8#18：非颜色属性/值里的英文颜色词不误报
css('css-g36', '.g36 { font-family: Arial Black; }')
css('css-g37', '.g37 { font-family: Red Hat Text, sans-serif; }')
tsx('tsx-g27', "export const G27 = () => <div style={{ fontFamily: 'Arial Black' }} />")
tsx('tsx-g28', "export const G28 = () => <div style={{ fontFamily: 'Red Hat Text' }} />")
tsx('tsx-g29', "export const G29 = () => <div style={{ gridArea: 'red' }} />")
tsx('tsx-g30', `export const G30 = () => <div style={{ content: '"blue"' }} />`)
// 终审R8#19：伪类冒号不是声明冒号；下一行声明里的裸 hex 要定位到第二行
css('css-g38', '.btn:hover .red { color: var(--status-error, #b7493f); }')
css('css-g39', '.btn:hover,', '.white { color: var(--status-info, #2c6ebd); }')
css('css-s46a', '.btn:hover,')
css('css-s46', '.foo { color: #ff0000; }')
// 终审R8#20：括号三元 / 左嵌套三元两支都验；0.0 数值零放行
tsx('tsx-s46', "export const S46 = (open: boolean) => <div style={{ margin: (open ? '1rem' : 4) }} />")
tsx('tsx-s47', "export const S47 = ({ a, b }: { a: boolean; b: boolean }) => <div style={{ margin: a ? b ? '1rem' : 4 : '0' }} />")
tsx('tsx-g31', "export const G31 = (open: boolean) => <div style={{ margin: (open ? '1rem' : '2rem') }} />")
tsx('tsx-g32', 'export const G32 = () => <div style={{ margin: 0.0 }} />')
// 终审R8#21：一行多个 @media 各自豁免 prelude；第二块内坏 px 照抓
css('css-g40', '@media (min-width: 600px) { .a { margin: 1rem; } } @media (max-width: 900px) { .b { margin: 1rem; } }')
css('css-s48', '@media (min-width: 600px) { .a { margin: 1rem; } } @media (max-width: 900px) { .b { width: 8px; } }')
// 终审R8#22：px 单位大小写不敏感
css('css-s49', '.s49 { width: 4PX; }')
css('css-s50', '@media (min-width: 600PX) { .s50 { width: 5PX; } }')
// 终审R8#23：普通 style 对象赋值不是 JSX 内联样式
tsx('tsx-g33', 'const style = { gap: 2 }')
tsx('tsx-g34', 'const style = { margin: 4 }')
tsx('tsx-g35', 'let style = { padding: 8 }')
tsx('tsx-g36', 'const style = {', '  margin: 4,', '}')

// 终审R9#1：颜色函数补 oklab/hwb（含 var fallback）；具名色补 gainsboro/ghostwhite 与系统色
css('css-r9-oklab', '.r9-oklab { color: oklab(0.5 0.1 0.2); }')
css('css-r9-hwb', '.r9-hwb { color: hwb(120 10% 20%); }')
css('css-r9-fb-oklab', '.r9-fb-oklab { color: var(--status-error, oklab(0.5 0 0)); }')
tsx('tsx-r9-fb-hwb', `export const FB = () => <div style={{ color: 'var(--surface-muted, hwb(0 0% 0%))' }} />`)
css('css-r9-gainsboro', '.r9-gainsboro { color: gainsboro; }')
css('css-r9-ghostwhite', '.r9-ghostwhite { color: ghostwhite; }')
css('css-r9-system', '.r9-system { color: CanvasText; }')
// 终审R9#2/#10：TSX 盒尺寸 width/height 与带后缀的间距属性（marginTop/paddingLeft/marginBlockEnd）
tsx('tsx-r9-wpx', `export const W = () => <div style={{ width: '5px' }} />`)
tsx('tsx-r9-hnum', 'export const H = () => <div style={{ height: 12 }} />')
tsx('tsx-r9-minw', 'export const MW = () => <div style={{ minWidth: 4 }} />')
tsx('tsx-r9-mt', 'export const MT = () => <div style={{ marginTop: 4 }} />')
tsx('tsx-r9-pl', 'export const PL = () => <div style={{ paddingLeft: 4 }} />')
tsx('tsx-r9-mbe', 'export const MBE = () => <div style={{ marginBlockEnd: 8 }} />')
tsx('tsx-r9-qkey', `export const QK = () => <div style={{ 'marginTop': 6 }} />`)
tsx('tsx-r9-mtml-a', 'export const MTML = () => (', '  <div style={{')
tsx('tsx-r9-mtml', '    marginTop:', '      4,', '  }} />', ')')
tsx('tsx-g-r9-box', `export const GB = () => <div style={{ width: '2rem', height: 0, minWidth: 0, marginTop: '2rem', paddingLeft: 0, marginBlockEnd: 'calc(12rem / 14)' }} />`)
// 终审R9#11：JSX 文本里的孤立引号不得吞掉同行 style（颜色与盒属性都要抓）
tsx('tsx-r9-q1', `export const Q1 = () => <><p>5" tall</p><div style={{ color: "red", margin: 4 }} /></>`)
tsx('tsx-r9-q2', "export const Q2 = () => <><p>Send 'em</p><div style={{ color: 'red', margin: 4 }} /></>")
tsx('tsx-r9-q3', "export const Q3 = () => <><p>'unclosed</p><div style={{ color: 'red', margin: 4 }} /></>")
tsx('tsx-g-r9-q1', `export const GQ1 = () => <><p>5" tall</p><div style={{ margin: '2rem' }} /></>`)
tsx('tsx-g-r9-q2', "export const GQ2 = () => <><p>Send 'em</p><div style={{ margin: '2rem' }} /></>")
tsx('tsx-g-r9-q3', "export const GQ3 = () => <><p>'unclosed</p><div style={{ margin: '2rem' }} /></>")
// 终审R9#12：开标签与文本同行的 JSX 文本 `/*` 不打开跨行块注释
tsx('tsx-r9-cmt-a', 'export const CMT = () => (', '  <p>use /* here', '  </p>')
tsx('tsx-r9-cmt', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-r9-cmt-b', 'export const CMTB = () => <div>{/* note */}</div>')
// 终审R9#13：同行不同规则/style 块的 animation-name 上下文隔离
css('css-r9-anim-iso', '.c8a { animation-name: oc-shimmer; } .c8b { animation-iteration-count: infinite; }')
tsx('tsx-r9-anim-iso', "export const AI = () => <><div style={{ animationName: 'oc-shimmer' }} /><div style={{ animationIterationCount: 'infinite' }} /></>")
css('css-g-r9-anim-iso', '.c8a { animation-name: oc-shimmer; } .c8b { animation: oc-shimmer 1.4s linear infinite; }')
tsx('tsx-g-r9-anim-iso', "export const AGI = () => <><div style={{ animationName: 'oc-shimmer', animationIterationCount: 'infinite' }} /><div style={{ animation: 'oc-shimmer 1.4s linear infinite' }} /></>")
// 终审R9#14：多行 carry 在收口行看到 ;/} 后继续扫描尾部新声明
css('css-r9-tail1', '.d12 { transition:')
css('css-r9-tail1b', '  opacity 150ms ease-out; transition:')
css('css-r9-tail1c', '  color 999ms ease-out; }')
css('css-r9-tail2', '.d13 { animation: oc-shimmer 1.4s linear; animation:')
css('css-r9-tail2b', '  oc-pulse 1.4s linear infinite; }')
tsx('tsx-r9-tail1a', 'export const TT = () => (', '  <div style={{')
tsx('tsx-r9-tail1', "    transition: 'opacity 150ms ease-out', transition:", "      'color 999ms ease-in',", '  }} />', ')')
tsx('tsx-r9-tail2a', 'export const TA = () => (', '  <div style={{')
tsx('tsx-r9-tail2', "    animation: 'oc-shimmer 1.4s linear', animation:", "      'oc-pulse 1.4s linear infinite',", '  }} />', ')')
css('css-g-r9-tail1', '.g { transition:')
css('css-g-r9-tail1b', '  opacity 150ms ease-out; transition:')
css('css-g-r9-tail1c', '  color 150ms ease-out; }')
tsx('tsx-g-r9-tail1', 'export const GT = () => (', '  <div style={{', "    transition: 'opacity 150ms ease-out', transition:", "      'color 150ms ease-out',", '  }} />', ')')
// 终审R9#15：.2s 与 0.2s 等价（时长归一化补前导零）
css('css-g-r9-dot2', '.d19 { transition: grid-template-rows .2s ease-out; }')
tsx('tsx-g-r9-dot2', "export const D2 = () => <div style={{ transition: 'grid-template-rows .2s ease-out' }} />")

// 终审R10#11：TSX style 引号属性键的 fontSize / motion 规则
tsx('tsx-r10-fs-q', "export const FSQ = () => <div style={{ 'fontSize': 12 }} />")
tsx('tsx-r10-anim-q', "export const ANQ = () => <div style={{ 'animation': 'oc-pulse 1.4s linear infinite' }} />")
tsx('tsx-r10-trans-q', "export const TRQ = () => <div style={{ 'transition': 'opacity 999ms ease-in' }} />")
tsx('tsx-r10-tdur-q', "export const TDQ = () => <div style={{ 'transitionDuration': '999ms' }} />")
tsx('tsx-g-r10-motion-q', `export const GMQ = () => <div style={{ 'animation': 'oc-shimmer 1.4s linear infinite', 'transition': 'opacity 150ms ease-out', 'transitionDuration': '150ms' }} />`)
// 终审R10#12：带尾随文本的开标签 / 片段续行的 JSX 文本注释保护
tsx('tsx-r10-cmt1a', 'export const C1 = () => (', '  <p>hello')
tsx('tsx-r10-cmt1b', '    use /* here', '  </p>')
tsx('tsx-r10-cmt1', '  <div style={{ margin: 8 }} />', ')')
tsx('tsx-r10-cmt1c', 'export const C1c = () => <div>{/* note */}</div>')
tsx('tsx-r10-cmt2a', 'export const C2 = () => (', '  <>')
tsx('tsx-r10-cmt2b', '    part /* open', '  </>')
tsx('tsx-r10-cmt2', '  <div style={{ margin: 4 }} />', ')')
tsx('tsx-r10-cmt2c', 'export const C2c = () => <div>{/* note */}</div>')
tsx('tsx-r10-cmt3a', 'export const C3 = () => (', '  <p>hello')
tsx('tsx-r10-cmt3', '    Path // root <span style={{ margin: 4 }} />', '  </p>')
tsx('tsx-g-r10-cmt', 'export const GC = () => (', '  <p>hello', '    use /* here', '  </p>')
// 终审R10#13：200ms 与 0.2s 等价；缓动配对仍按表
css('css-g-r10-200ms', '.g200 { transition: grid-template-rows 200ms ease-out; }')
tsx('tsx-g-r10-200ms', "export const G200 = () => <div style={{ transition: 'opacity 200ms ease-out' }} />")
css('css-g-r10-1400ms', '.g1400 { animation: oc-shimmer 1400ms linear infinite; }')
css('css-s-r10-200ms', '.s200 { transition: opacity 200ms ease-in; }')
// 终审R10#14：JS 数字字面量（指数/十六/正号/as 断言）裸数字要抓；0 系列与动态表达式放行
tsx('tsx-r10-num-exp', 'export const NE = () => <div style={{ margin: 1e2 }} />')
tsx('tsx-r10-num-hex', 'export const NH = () => <div style={{ margin: 0x10 }} />')
tsx('tsx-r10-num-plus', 'export const NP = () => <div style={{ margin: +4 }} />')
tsx('tsx-r10-num-as', 'export const NA = () => <div style={{ margin: 4 as any }} />')
tsx('tsx-g-r10-num-zero', 'export const GZ = () => <div style={{ margin: 0x0, padding: -0, gap: +0, inset: 0e0 }} />')
tsx('tsx-g-r10-num-dyn', 'export const GD = () => <div style={{ margin: size as number }} />')

// 终审R11#12：TSX 内联 style 的三元 motion 值按分支求值（infinite / 缓动配对）
tsx('tsx-s-r11-ternary-inf', `export const TI = (busy: boolean) => <div style={{ animation: busy ? 'oc-shimmer 1.4s linear infinite' : 'oc-pulse 1.4s linear infinite' }} />`)
tsx('tsx-s-r11-ternary-ease', `export const TE = (x: boolean) => <div style={{ transition: x ? 'opacity 150ms ease-in' : 'opacity 150ms ease-out' }} />`)
tsx('tsx-g-r11-ternary', `export const GT = (x: boolean) => <div style={{ animation: x ? 'oc-shimmer 1.4s linear infinite' : 'oc-shimmer 1.4s linear', transition: x ? 'opacity 150ms ease-out' : 'opacity 150ms ease-in-out' }} />`)
// 终审R11#13：TSX style 对象按逗号分段、按属性查色（顺序无关；非色属性字符串不误报）
tsx('tsx-s-r11-color-after', `export const CA = () => <div style={{ display: 'flex', color: 'red' }} />`)
tsx('tsx-s-r11-bg-after', `export const BA = () => <div style={{ display: 'flex', background: 'red' }} />`)
tsx('tsx-s-r11-color-ml-a', 'export const CM = () => (')
tsx('tsx-s-r11-color-ml', '  <div style={{', "    display: 'flex',", "    color: 'red',", '  }} />', ')')
tsx('tsx-s-r11-var-red', `export const VR = () => <div style={{ display: 'flex', color: 'var(--status-error, red)' }} />`)
tsx('tsx-s-r11-canvas-after', `export const CN = () => <div style={{ display: 'flex', color: 'CanvasText' }} />`)
tsx('tsx-g-r11-color-fontfamily', `export const CF = () => <div style={{ color: 'var(--status-error, #b7493f)', fontFamily: 'Red Hat Text' }} />`)
tsx('tsx-g-r11-color-fontfamily2', `export const CF2 = () => <div style={{ fontFamily: 'Red Hat Text', color: 'var(--status-error, #b7493f)' }} />`)
// 终审R11#14：多行 JSX 开标签 / 代码行同标签文本 / 未闭合开标签的文本保护
tsx('tsx-r11-mltag-a', 'export const ML = () => (', '  <p', '    className="x"', '  >', '    use /* here', '  </p>')
tsx('tsx-r11-mltag', '  <div style={{ margin: 4 }} />', ')')
tsx('tsx-r11-mltag-b', 'export const MLB = () => <div>{/* note */}</div>')
tsx('tsx-r11-sameline-a', 'export const SL = () => (', '  (() => <p>hello', '    use /* here', '  </p>')
tsx('tsx-r11-sameline', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-r11-sameline-b', 'export const SLB = () => <div>{/* note */}</div>')
tsx('tsx-r11-open-a', 'export const OP = () => (', '  <p>hello', '    use /* here')
tsx('tsx-r11-open', '  <div style={{ margin: 6 }} />', ')')
tsx('tsx-r11-open-b', 'export const OPB = () => <div>{/* note */}</div>')
// 终审R11#15：内联盒属性补 borderRadius / borderWidth / gridGap / letterSpacing
tsx('tsx-s-r11-border-radius', 'export const BR = () => <div style={{ borderRadius: 4 }} />')
tsx('tsx-s-r11-border-width', 'export const BW = () => <div style={{ borderWidth: 2 }} />')
tsx('tsx-s-r11-border-top-width', 'export const BTW = () => <div style={{ borderTopWidth: 2 }} />')
tsx('tsx-s-r11-grid-gap', 'export const GG = () => <div style={{ gridGap: 4 }} />')
tsx('tsx-s-r11-letter-spacing', 'export const LS = () => <div style={{ letterSpacing: 2 }} />')
tsx('tsx-g-r11-box-extra', `export const GBE = () => <div style={{ borderRadius: 'var(--radius, 9px)', borderWidth: 0, gridGap: '1rem', letterSpacing: 0 }} />`)
// 终审R11#16：数值零字符串 0.0 / 0% / -0 放行
tsx('tsx-g-r11-zero-str', `export const ZS = () => <div style={{ margin: '0.0', padding: '0%', gap: '-0', inset: '+0' }} />`)
// 终审R11#17：JSX 文本与字符串里的伪违规不计；CSS content/url 字符串里的 px 不计
tsx('tsx-g-r11-jsxtext-box', 'export const JB = () => <p>use style={{ margin: 4 }} here</p>')
tsx('tsx-g-r11-jsxtext-font', 'export const JF = () => <p>docs: fontSize: 12</p>')
tsx('tsx-g-r11-str-font', "const docFont = 'fontSize: 12'")
tsx('tsx-g-r11-str-var', "const docVar = 'var(--bogus)'")
tsx('tsx-g-r11-jsxtext-var', 'export const JV = () => <p>docs: var(--bogus)</p>')
css('css-g-r11-content-px', ".gcp { content: '10px'; }")
css('css-g-r11-url-px', ".gup { background-image: url('data:image/svg+xml,width=10px'); }")
// 终审R11#18：厂商前缀 motion 属性同样走时长/缓动/infinite 规则
css('css-s-r11-vendor-anim', '.va { -webkit-animation: oc-pulse 1.4s linear infinite; }')
css('css-s-r11-vendor-trans', '.vt { -webkit-transition: opacity 999ms ease-out; }')
tsx('tsx-s-r11-vendor-anim', "export const WA = () => <div style={{ WebkitAnimation: 'oc-pulse 1.4s linear infinite' }} />")
css('css-g-r11-vendor-ok', '.vg { -webkit-animation: oc-shimmer 1.4s linear infinite; -webkit-transition: opacity 150ms ease-out; }')
tsx('tsx-g-r11-vendor-ok', "export const WAG = () => <div style={{ WebkitAnimation: 'oc-shimmer 1.4s linear infinite' }} />")
// 终审R11#19：值前空白/换行的 TSX transition 行为夹具（替换旧源码 grep 断言）
tsx('tsx-r11-ws-transa', 'export const WS = () => (', '  <div style={{')
tsx('tsx-r11-ws-trans', '    transition:', "      'opacity 999ms ease-in',", '  }} />', ')')
tsx('tsx-r11-ws-trans-ok', 'export const WSO = () => (', '  <div style={{', '    transition:', "      'opacity 150ms ease-out',", '  }} />', ')')

const lineOf = (marker: string): number => {
  // 样本行紧跟其 marker 注释行之后（css()/tsx() 先 push marker 再 push 内容），
  // marker 必须直接贴在**被检行**前面（多行样本的 marker 放到违规行那行之前）。
  // 精确匹配整条注释行——marker 名之间有前缀关系（tsx-s1 / tsx-s1a），includes
  // 会错位定位。`@snippet` 形式按内容找行（上一行不是 marker 注释的场景，
  // 如未闭合字符串/行注释之后紧跟的违规行——中间不能插 marker）。
  if (marker.startsWith('@')) {
    const needle = marker.slice(1)
    const hit = cssFixture.findIndex((l) => l.includes(needle))
    if (hit >= 0) return hit + 1
    return tsxFixture.findIndex((l) => l.includes(needle)) + 1
  }
  const hit = cssFixture.indexOf(`/* ${marker} */`)
  if (hit >= 0) return hit + 2
  return tsxFixture.indexOf(`/* ${marker} */`) + 2
}

/** 同一定位可能有多条报错（如 shorthand 缺缓动 = 缓动 + 缺省两条）——按行号前缀
 *  精确取该定位的全部报错行（`:N ` 带尾随空格锚定，避免 :2 匹到 :20）。 */
const failsAt = (file: string, ln: number): string[] =>
  out.split('\n').filter((l) => l.startsWith(`✗ ${file}:${ln} `))

/** 坏样例 → 期望的报错定位（file:line）与报错文案片段。 */
const EXPECT_FAILS: Array<[string, string, RegExp]> = [
  ['css-s1', CSS_FILE, /裸 hex 颜色.*#ff0000/],
  ['css-s2', CSS_FILE, /hex fallback 不合契约.*#ff1234/],
  ['css-s3', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s4', CSS_FILE, /有时长无缓动/],
  ['css-s4', CSS_FILE, /150ms 的缓动不在表内/],
  ['css-s5', CSS_FILE, /缓动 cubic-bezier\(0\.99, 0, 0\.99, 1\) 不在常量表/],
  ['css-s6', CSS_FILE, /px 字面量.*4px/],
  ['css-s7b', CSS_FILE, /跨行 fallback，闭合于本行/],
  ['css-s8', CSS_FILE, /px 字面量.*5px/],
  ['css-s9', CSS_FILE, /px 字面量.*6px/],
  ['css-s10a', CSS_FILE, /时长 999ms 不在常量表/],
  ['css-s11', CSS_FILE, /跨行 fallback，闭合于本行/],
  ['css-s11', CSS_FILE, /引用 guest 契约外的令牌 var\(--bogus-token\)/],
  ['css-s12a', CSS_FILE, /缓动 cubic-bezier\(0\.99, 0, 0\.99, 1\) 不在常量表/],
  ['css-s13', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s14', CSS_FILE, /150ms 的缓动不在表内/],
  ['css-s15', CSS_FILE, /150ms 的缓动不在表内/],
  ['css-s16', CSS_FILE, /跨行 fallback，闭合于本行/],
  ['css-s17', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s18', CSS_FILE, /引用 guest 契约外的令牌 var\(--text-body\)/],
  ['css-s18', CSS_FILE, /var\(--text-\*\)/],
  ['css-s19', CSS_FILE, /font-size 不合契约/],
  ['css-s20', CSS_FILE, /裸 hex 颜色.*#ff0000/],
  ['css-s20', CSS_FILE, /裸具名色.*red/],
  ['css-s20', CSS_FILE, /颜色函数/],
  ['css-s21', CSS_FILE, /hex fallback 不合契约.*#ff0000/],
  ['css-s22', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s23a', CSS_FILE, /font-size 不合契约.*2em/],
  ['css-s24', CSS_FILE, /px 字面量.*4px/],
  ['css-s25', CSS_FILE, /时长 999ms 不在常量表/],
  ['tsx-s1', TSX_FILE, /内联盒属性裸数值.*margin: 2/],
  ['tsx-s2', TSX_FILE, /裸 hex 颜色.*#ff0000/],
  ['tsx-s3', TSX_FILE, /裸具名色.*red/],
  ['tsx-s4', TSX_FILE, /颜色函数/],
  ['tsx-s5', TSX_FILE, /内联盒属性裸数值.*margin: 8/],
  ['tsx-s6', TSX_FILE, /内联盒属性裸数值.*gap: 4/],
  ['tsx-s7', TSX_FILE, /缓动.*不在常量表/],
  ['tsx-s8', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s9', TSX_FILE, /内联盒属性裸数值.*margin: 3/],
  ['tsx-s10', TSX_FILE, /内联盒属性裸数值.*margin: '0 4'/],
  ['tsx-s13', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['@margin: 12', TSX_FILE, /内联盒属性裸数值.*margin: 12/],
  ['@margin: 14', TSX_FILE, /内联盒属性裸数值.*margin: 14/],
  ['tsx-s15', TSX_FILE, /内联盒属性裸数值.*margin: 15/],
  ['tsx-s17', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s19', TSX_FILE, /内联盒属性裸数值.*margin: '1rem 4'/],
  ['tsx-s20', TSX_FILE, /内联盒属性裸数值.*margin/],
  ['tsx-s21', TSX_FILE, /内联 fontSize 禁用/],
  ['tsx-s22', TSX_FILE, /var\(--text-\*\)/],
  ['tsx-s22', TSX_FILE, /内联引用 guest 契约外的令牌 var\(--text-body\)/],
  ['tsx-s23', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s24', TSX_FILE, /时长 999ms 不在常量表/],
  ['tsx-s25', TSX_FILE, /缓动 cubic-bezier\(0\.99, 0, 0\.99, 1\) 不在常量表/],
  ['@margin: 16', TSX_FILE, /内联盒属性裸数值.*margin: 16/],
  ['@margin: 17', TSX_FILE, /内联盒属性裸数值.*margin: 17/],
  ['tsx-s28', TSX_FILE, /内联盒属性裸数值.*margin': 4/],
  ['tsx-s28b', TSX_FILE, /内联盒属性裸数值.*padding': 6/],
  ['tsx-s29', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s30', TSX_FILE, /时长 999ms 不在常量表/],
  ['css-s26', CSS_FILE, /150ms 的缓动不在表内/],
  ['css-s27', CSS_FILE, /font-size 不合契约.*2em/],
  ['css-s28', CSS_FILE, /font-size 不合契约.*2em/],
  ['css-s29', CSS_FILE, /font-size 不合契约.*3em/],
  ['css-s30', CSS_FILE, /px 字面量.*5px/],
  ['css-s31', CSS_FILE, /px 字面量.*6px/],
  ['tsx-s31', TSX_FILE, /裸 hex 颜色.*#ff0000/],
  ['tsx-s31', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['tsx-s32', TSX_FILE, /150ms 的缓动不在表内/],
  ['tsx-s33', TSX_FILE, /内联盒属性裸数值.*margin: 5/],
  ['tsx-s34', TSX_FILE, /内联盒属性裸数值.*margin: 6/],
  ['tsx-s35', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s36', TSX_FILE, /内联盒属性裸数值.*margin/],
  ['tsx-s37', TSX_FILE, /内联盒属性裸数值.*margin: '1px'/],
  ['tsx-s38', TSX_FILE, /内联盒属性裸数值.*gap: '1px'/],
  ['css-s32', CSS_FILE, /裸 hex 颜色.*#ff0000/],
  ['css-s33', CSS_FILE, /裸 hex 颜色.*#ff0000/],
  ['css-s33', CSS_FILE, /裸 hex 颜色.*#00ff00/],
  ['css-s34', CSS_FILE, /px 字面量.*7px/],
  ['css-s35', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s36', CSS_FILE, /时长 999ms 不在常量表/],
  ['css-s37', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s38', CSS_FILE, /时长 999ms 不在常量表/],
  ['css-s39', CSS_FILE, /时长 999MS 不在常量表/],
  ['tsx-s39', TSX_FILE, /裸 hex 颜色.*#ff0000/],
  ['tsx-s40', TSX_FILE, /hex fallback 不合契约.*#b7493f/],
  ['tsx-s40', TSX_FILE, /内联引用 guest 契约外的令牌 var\(--bogus-token\)/],
  ['tsx-s41', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s42', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['css-s40', CSS_FILE, /裸 hex 颜色.*#ff0000/],
  ['css-s41', CSS_FILE, /hex fallback 不合契约.*#ff1234/],
  ['css-s42', CSS_FILE, /裸具名色 red/],
  ['css-s43', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s44', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s45', TSX_FILE, /内联盒属性裸数值.*margin: 5/],
  ['css-s46', CSS_FILE, /裸 hex 颜色.*#ff0000/],
  ['tsx-s46', TSX_FILE, /内联盒属性裸数值.*margin/],
  ['tsx-s47', TSX_FILE, /内联盒属性裸数值.*margin/],
  ['css-s48', CSS_FILE, /px 字面量.*8px/],
  ['css-s49', CSS_FILE, /px 字面量.*4PX/],
  ['css-s50', CSS_FILE, /px 字面量.*5PX/],
  ['css-r9-oklab', CSS_FILE, /颜色函数/],
  ['css-r9-hwb', CSS_FILE, /颜色函数/],
  ['css-r9-fb-oklab', CSS_FILE, /颜色函数/],
  ['tsx-r9-fb-hwb', TSX_FILE, /颜色函数/],
  ['css-r9-gainsboro', CSS_FILE, /裸具名色 gainsboro/],
  ['css-r9-ghostwhite', CSS_FILE, /裸具名色 ghostwhite/],
  ['css-r9-system', CSS_FILE, /裸具名色 CanvasText/],
  ['tsx-r9-wpx', TSX_FILE, /内联盒属性裸数值.*width: '5px'/],
  ['tsx-r9-hnum', TSX_FILE, /内联盒属性裸数值.*height: 12/],
  ['tsx-r9-minw', TSX_FILE, /内联盒属性裸数值.*minWidth: 4/],
  ['tsx-r9-mt', TSX_FILE, /内联盒属性裸数值.*marginTop: 4/],
  ['tsx-r9-pl', TSX_FILE, /内联盒属性裸数值.*paddingLeft: 4/],
  ['tsx-r9-mbe', TSX_FILE, /内联盒属性裸数值.*marginBlockEnd: 8/],
  ['tsx-r9-qkey', TSX_FILE, /内联盒属性裸数值.*marginTop/],
  ['tsx-r9-mtml', TSX_FILE, /内联盒属性裸数值.*marginTop/],
  ['tsx-r9-q1', TSX_FILE, /裸具名色.*red/],
  ['tsx-r9-q1', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['tsx-r9-q2', TSX_FILE, /裸具名色.*red/],
  ['tsx-r9-q2', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['tsx-r9-q3', TSX_FILE, /裸具名色.*red/],
  ['tsx-r9-q3', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['tsx-r9-cmt', TSX_FILE, /内联盒属性裸数值.*margin: 5/],
  ['css-r9-anim-iso', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-r9-anim-iso', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-r9-tail1b', CSS_FILE, /时长 999ms 不在常量表/],
  ['css-r9-tail2', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-r9-tail1', TSX_FILE, /时长 999ms 不在常量表/],
  ['tsx-r9-tail2', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-r10-fs-q', TSX_FILE, /内联 fontSize 禁用/],
  ['tsx-r10-anim-q', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-r10-trans-q', TSX_FILE, /时长 999ms 不在常量表/],
  ['tsx-r10-tdur-q', TSX_FILE, /时长 999ms 不在常量表/],
  ['tsx-r10-cmt1', TSX_FILE, /内联盒属性裸数值.*margin: 8/],
  ['tsx-r10-cmt2', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['tsx-r10-cmt3', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['css-s-r10-200ms', CSS_FILE, /200ms 的缓动不在表内/],
  ['tsx-r10-num-exp', TSX_FILE, /内联盒属性裸数值.*margin: 1e2/],
  ['tsx-r10-num-hex', TSX_FILE, /内联盒属性裸数值.*margin: 0x10/],
  ['tsx-r10-num-plus', TSX_FILE, /内联盒属性裸数值.*margin: [+]4/],
  ['tsx-r10-num-as', TSX_FILE, /内联盒属性裸数值.*margin: 4 as any/],
  ['tsx-s-r11-ternary-inf', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-s-r11-ternary-ease', TSX_FILE, /150ms 的缓动不在表内/],
  ['tsx-s-r11-color-after', TSX_FILE, /裸具名色.*red/],
  ['tsx-s-r11-bg-after', TSX_FILE, /裸具名色.*red/],
  ['tsx-s-r11-color-ml', TSX_FILE, /裸具名色.*red/],
  ['tsx-s-r11-var-red', TSX_FILE, /具名色 fallback red/],
  ['tsx-s-r11-canvas-after', TSX_FILE, /裸具名色 CanvasText/],
  ['tsx-r11-mltag', TSX_FILE, /内联盒属性裸数值.*margin: 4/],
  ['tsx-r11-sameline', TSX_FILE, /内联盒属性裸数值.*margin: 5/],
  ['tsx-r11-open', TSX_FILE, /内联盒属性裸数值.*margin: 6/],
  ['tsx-s-r11-border-radius', TSX_FILE, /内联盒属性裸数值.*borderRadius: 4/],
  ['tsx-s-r11-border-width', TSX_FILE, /内联盒属性裸数值.*borderWidth: 2/],
  ['tsx-s-r11-border-top-width', TSX_FILE, /内联盒属性裸数值.*borderTopWidth: 2/],
  ['tsx-s-r11-grid-gap', TSX_FILE, /内联盒属性裸数值.*gridGap: 4/],
  ['tsx-s-r11-letter-spacing', TSX_FILE, /内联盒属性裸数值.*letterSpacing: 2/],
  ['css-s-r11-vendor-anim', CSS_FILE, /infinite 只许用于 oc-shimmer/],
  ['css-s-r11-vendor-trans', CSS_FILE, /时长 999ms 不在常量表/],
  ['tsx-s-r11-vendor-anim', TSX_FILE, /infinite 只许用于 oc-shimmer/],
  ['tsx-r11-ws-trans', TSX_FILE, /时长 999ms 不在常量表/],
]

/** 期望的违规定位集合（file:line）——输出里的违规行必须与它**精确相等**：
 *  坏样例漏报、好样例误报、任何多余报错都翻红。 */
const EXPECT_LOCS = new Set(EXPECT_FAILS.map(([marker, file]) => `${file}:${lineOf(marker)}`))

const tmp = mkdtempSync(join(tmpdir(), 'stt-gate-'))
let out = ''
let exitCode = 0
try {
  const extRoot = join(tmp, 'extensions', 'ocrc')
  mkdirSync(join(tmp, 'scripts'), { recursive: true })
  mkdirSync(join(extRoot, 'src', 'shared'), { recursive: true })
  mkdirSync(join(extRoot, 'src', 'panel'), { recursive: true })
  mkdirSync(join(extRoot, 'panel'), { recursive: true })
  mkdirSync(join(extRoot, 'status'), { recursive: true })
  mkdirSync(join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui'), { recursive: true })
  cpSync(repoChecker, join(tmp, 'scripts', 'check-style-tokens.mjs'))
  cpSync(join(repoSdk, 'package.json'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'package.json'))
  cpSync(join(repoSdk, 'dist', 'scrollbar-style.js'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'scrollbar-style.js'))
  cpSync(join(repoSdk, 'dist', 'ui', 'theme.js'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui', 'theme.js'))
  cpSync(join(repoSdk, 'dist', 'ui', 'style.js'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui', 'style.js'))
  writeFileSync(join(extRoot, 'src', 'shared', 'guest.css'), `${cssFixture.join('\n')}\n`)
  writeFileSync(join(extRoot, 'src', 'panel', 'fixture.tsx'), `${tsxFixture.join('\n')}\n`)
  // 安装副本必须与源逐字节一致（checker 的不变量检查），否则会混入无关违规。
  writeFileSync(join(extRoot, 'panel', 'guest.css'), `${cssFixture.join('\n')}\n`)
  writeFileSync(join(extRoot, 'status', 'guest.css'), `${cssFixture.join('\n')}\n`)

  try {
    // 终审R5#29：显式 pipe 子进程 stderr——默认透传会把夹具的合成「✗ …」刷进
    // npm test/preflight 日志，形态与真门禁失败相同。
    out = execFileSync(process.execPath, [join(tmp, 'scripts', 'check-style-tokens.mjs')], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    exitCode = 0
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string }
    exitCode = e.status ?? -1
    out = `${e.stdout ?? ''}${e.stderr ?? ''}`
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

describe('样式令牌门禁检测力（坏样例应抓、好样例应放）', () => {
  it('夹具运行以违规退出（exit 1）——门禁没有被样例绕过', () => {
    expect(exitCode).toBe(1)
  })

  it.each(EXPECT_FAILS)('%s 命中专属报错', (marker, file, message) => {
    const hits = failsAt(file, lineOf(marker))
    expect(hits.length, `期望 ${file}:${lineOf(marker)} 有报错，实际输出：\n${out}`).toBeGreaterThan(0)
    expect(hits.some((l) => message.test(l))).toBe(true)
  })

  it('违规定位集精确（好样例零命中——多报/漏报都翻红）', () => {
    const locs = out.split('\n').filter((l) => l.startsWith('✗')).map((l) => {
      const m = /^✗ (.+?:\d+) /.exec(l)
      return m ? m[1] : l
    })
    expect(new Set(locs)).toEqual(EXPECT_LOCS)
    expect(locs.length).toBe(EXPECT_FAILS.length)
    expect(out).not.toMatch(/margin: 9/) // 块注释与字符串里的对照不喂门禁
    expect(out).not.toMatch(/margin: 11/) // 跨行块注释里的文本也不喂门禁（终审R3#23a）
    expect(out).toMatch(new RegExp(`样式令牌门禁 v2：${EXPECT_FAILS.length} 处违规`))
  })

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true })
  })
})


/** 终审R10#16：安装副本不变量（panel/status guest.css 必须与 src/shared/guest.css 逐字节一致） */
function runCopiesFixture(mutate: (paths: { src: string; panel: string; status: string }) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'stt-copies-'))
  try {
    const extRoot = join(dir, 'extensions', 'ocrc')
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(extRoot, 'src', 'shared'), { recursive: true })
    mkdirSync(join(extRoot, 'src', 'panel'), { recursive: true })
    mkdirSync(join(extRoot, 'panel'), { recursive: true })
    mkdirSync(join(extRoot, 'status'), { recursive: true })
    mkdirSync(join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui'), { recursive: true })
    cpSync(repoChecker, join(dir, 'scripts', 'check-style-tokens.mjs'))
    cpSync(join(repoSdk, 'package.json'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'package.json'))
    cpSync(join(repoSdk, 'dist', 'scrollbar-style.js'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'scrollbar-style.js'))
    cpSync(join(repoSdk, 'dist', 'ui', 'theme.js'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui', 'theme.js'))
    cpSync(join(repoSdk, 'dist', 'ui', 'style.js'), join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui', 'style.js'))
    const src = join(extRoot, 'src', 'shared', 'guest.css')
    const panel = join(extRoot, 'panel', 'guest.css')
    const status = join(extRoot, 'status', 'guest.css')
    const css = '.ok { color: var(--status-error, #b7493f); }' + String.fromCharCode(10)
    writeFileSync(src, css)
    writeFileSync(panel, css)
    writeFileSync(status, css)
    writeFileSync(join(extRoot, 'src', 'panel', 'fixture.tsx'), 'export const X = () => null' + String.fromCharCode(10))
    mutate({ src, panel, status })
    try {
      const stdout = execFileSync(process.execPath, [join(dir, 'scripts', 'check-style-tokens.mjs')], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { status: 0, out: stdout }
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string }
      return { status: e.status ?? -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('样式令牌门禁 · 安装副本不变量（终审R10#16）', () => {
  it('三份逐字节一致 → 通过（exit 0）', () => {
    const r = runCopiesFixture(() => {})
    expect(r.status).toBe(0)
    expect(r.out).toContain('样式令牌门禁 v2：通过')
  })

  it('panel/guest.css 漂移 → fail 并指名漂移', () => {
    const r = runCopiesFixture(({ panel }) => { writeFileSync(panel, '.ok { color: var(--status-error, #b7493f); }' + String.fromCharCode(10) + '/* drift */' + String.fromCharCode(10)) })
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/panel.*guest[.]css 与 src.shared.guest[.]css 漂移/)
  })

  it('status/guest.css 缺失 → fail 并指名缺安装副本', () => {
    const r = runCopiesFixture(({ status }) => { rmSync(status, { force: true }) })
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/status.*guest[.]css 缺安装副本/)
  })
})


