#!/usr/bin/env node
/**
 * 样式令牌门禁 v2（H7 U2 重锚）：guest 侧的视觉 100% 走宿主契约，且契约本身
 * 不在本仓库维护第二份——白名单运行时从已装的 @openchamber/sdk dist 产物推导，
 * 宿主升级换 devDep 后门禁自动跟随。
 *
 * 推导源（extensions/ocrc/node_modules/@openchamber/sdk）：
 *   dist/ui/theme.js        TOKEN_VARS + SYNTAX_TOKEN_VARS——applyHostReady 写进
 *                           guest 根的 27 语义令牌 ×（宿主名 + --oc-* 别名）+ 8 语法令牌 ×2
 *   dist/ui/style.js        OC_ALIAS 的宿主名键 + GUEST_UI_LOOK_CSS 的 --oc-sdk-* 内部量
 *   dist/scrollbar-style.js --oc-scrollbar-*（客滚动条）
 *
 * 规则（逐行，忽略注释）：
 *   1. 引用白名单（∪ 本文件自定义）之外的 var(--x) → fail。
 *      guest 里没有 --text-*、--font-weight-*、--border、--foreground、
 *      --muted-foreground、--background、--radius-sm/md/xl、--oc-motion-*——
 *      引了也是 fallback 永远生效（2.11.0 连 --font-weight-normal 名字都删了）。
 *      --text-* 另设显式禁令，报错信息更直白。
 *   2. 颜色（hex / rgb(a) / hsl(a) / oklch / color-mix 等 + 具名色）只许作
 *      白名单令牌的 fallback，且 fallback 值 = 默认主题 light 实值。
 *      fallback 是单值、双主题无法兼顾——按 H7 U2③ 定死 light：正常路径令牌由
 *      宿主注入实值，fallback 只在脱离宿主时生效。LIGHT 表是本文件唯一一处
 *      硬编码色值：SDK npm 包不带主题 JSON（grep 实测 dist/ 无 openchamber-light
 *      或状态色 hex），实值出处 = 宿主 THEME/themes/openchamber-light.json
 *      （evidence H4§1.2：error #b7493f / warning #886914 / success #517734 /
 *      info #2c6ebd）。transparent / currentColor / inherit 这类关键字不算色。
 *   3. 字号只许 rem 相对值（1rem = guest 根字号 = 宿主界面字号，跟随宿主缩放）
 *      或 len() 几何（calc(Nrem / 14)，与 SDK style.js 的 len() 同式：默认根
 *      14px 时 = Npx）。禁 px 字号、禁 --text-*。guest.css 自用最小字号 len(12)=12px（SDK kit 自身另有 11px 的 badge 字号）。
 *   4. 间距/盒尺寸 px 字面量禁用（盒要随宿主字号涨，防"字涨盒不涨"溢出）：
 *      一律 calc(Nrem / 14) 或 rem。豁免两类——hairline（≤1px 的 border 线宽，
 *      宿主/kit 同款不缩放）；calc(var(--radius…) ± Npx) 的半径偏移（kit
 *      controlRadius/smallRadius 同式）；@media 视口条件里的 px 是断言不是盒。
 *   5. 时长/缓动走常量表（证据 H4§1.4 宿主动效指纹；表见 MOTION_TABLE，与
 *      docs/motion-design.md v2 互为镜像）：150ms ease-out（控件态）/
 *      150ms ease-in-out（--transition-fast 同值）/ 150ms cubic-bezier(.4,0,.2,1)
 *      （Tailwind 默认曲线，U4② oc-in 入场同档）/ 120ms ease-out（kit 列表行档，
 *      图标 crossfade）/ 0.2s ease-out（kit 进度条档，日志块高度过渡——唯一
 *      布局型例外）/ 251ms linear() spring 或 cubic-bezier(.26,.2,.13,1)（弹层进，
 *      后者 iOS 退化）/ 110ms ease-in（弹层出）/ 280ms、294ms
 *      cubic-bezier(.22,1,.36,1) 或 linear()（布局 morph）。
 *      表外字面量 → fail；新条目必须先在 H4 直方图里找到宿主锚点。
 *   6. TSX：内联 fontSize 禁用（既有规则）；内联引用 --text-* 同禁。
 *
 * 附带不变量：panel/guest.css 与 status/guest.css 是 stage-dist.mjs 从
 * src/shared/guest.css 拷出的安装副本，必须与源逐字节一致——源改了没重跑
 * staging 就在这里拦下。
 *
 * 只查 ocrc 扩展的 guest 侧（omo-view 是另一代视图，不在本案范围）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const extRoot = join(root, 'extensions', 'ocrc')
const sdk = (rel) => join(extRoot, 'node_modules', '@openchamber', 'sdk', rel)

/* ── 白名单：从 SDK dist 产物推导 ─────────────────────────────────────────── */

const readSdk = (rel) => {
  const file = sdk(rel)
  if (!existsSync(file)) {
    console.error(`✗ 装好的 @openchamber/sdk 里找不到 ${rel}——先 npm install（门禁 v2 的白名单从 SDK 产物推导，不硬编码）`)
    process.exit(2)
  }
  return readFileSync(file, 'utf-8')
}

const whitelist = new Set()
const collect = (text, regex) => {
  for (const m of text.matchAll(regex)) whitelist.add(m[1])
}

// applyHostReady 写给 guest 的全套（--oc-* 别名 + 宿主原名 + 语法色两套名字）
// 终审R3#8：SYNTAX_TOKEN_VARS 是三元组 ['--oc-syntax-keyword', '--syntax-keyword', …]，
// 旧 regex 只收数组首元素——8 个宿主名 --syntax-* 被漏成「契约外令牌」。把
// theme.js 里**全部**带引号的 --token 名直接收进来（TOKEN_VARS 两列 + SYNTAX 三列）。
collect(readSdk('dist/ui/theme.js'), /'(--[a-z0-9-]+)'/g)
// OC_ALIAS 键 = kit 解析用的宿主令牌名
const styleJs = readSdk('dist/ui/style.js')
const aliasBlock = /const OC_ALIAS = \{([\s\S]*?)\}/.exec(styleJs)?.[1] ?? ''
collect(aliasBlock, /'([a-z0-9-]+)'\s*:/g)
for (const name of aliasBlock.matchAll(/'([a-z0-9-]+)'\s*:/g)) whitelist.add(`--oc-${name[1]}`)
// kit 内部量（GUEST_UI_LOOK_CSS / data-tone 作用域）与客滚动条
collect(styleJs, /(--oc-sdk-[a-z0-9-]+)/g)
collect(readSdk('dist/scrollbar-style.js'), /(--oc-scrollbar-[a-z0-9-]+)/g)

if (whitelist.size < 50) {
  console.error(`✗ 从 SDK dist 只推导出 ${whitelist.size} 个令牌——产物结构变了，检查 theme.js/style.js 的解析规则`)
  process.exit(2)
}

/* ── 默认主题 light 实值（唯一硬编码处；SDK 包不带主题 JSON，见文件头注释）── */

const LIGHT_FALLBACK = {
  '--status-error': '#b7493f',
  '--status-warning': '#886914',
  '--status-success': '#517734',
  '--status-info': '#2c6ebd',
}

/* ── 时长/缓动常量表（表外 → fail）───────────────────────────────────────── */

const MOTION_TABLE = {
  // 控件态（H4§1.4：style.ts:217,237,249,268-271,280 = 150ms ease-out/ease-in-out；
  // Tailwind 默认曲线 = cubic-bezier(.4,0,.2,1)，H4§1.4 指纹行明写）。U4② 的
  // oc-in 入场（嵌套卡/横幅/确认块/chip 的 fade+rise）也走这一档。
  '150ms': ['ease-out', 'ease-in-out', 'cubic-bezier(0.4, 0, 0.2, 1)'],
  // 图标 crossfade（U4② 阶段行图标三态换挂）：kit 列表行档，H4§1.4：style.ts:290。
  '120ms': ['ease-out'],
  // 日志块高度过渡 0.2s（=200ms，kit 进度条 transform 档，H4§1.4：style.ts:187）。
  // 全站唯一布局型动画（grid 0fr↔1fr），motion-design v2 帧预算节备案——U4② 明写
  // "日志块展开高度过渡 .2s"。
  '0.2s': ['ease-out'],
  '251ms': ['spring', 'cubic-bezier(0.26, 0.2, 0.13, 1)'],
  '110ms': ['ease-in'],
  '280ms': ['cubic-bezier(0.22, 1, 0.36, 1)', 'spring'],
  '294ms': ['cubic-bezier(0.22, 1, 0.36, 1)', 'spring'],
  // 骨架 shimmer（H7 U3a③，H3 规则 6"慢而稳、从左到右"）：循环型环境动画走
  // linear。宿主锚点只有量级参照——H4§1.4 animation 清单里唯一的秒级 linear
  // 循环是 oc-toast-countdown var(--oc-toast-duration,4s)；宿主自己的 Skeleton
  // 组件没有动画（KIT/skeleton.tsx 无 pulse），1.4s 不是直读值，是按 H3 S1.6
  // 调研口径（速度"慢而稳"）取的慢速档。准入依据 = H7 U3a 计划明写"shimmer 慢速左→右"。
  '1.4s': ['linear'],
}
const normalizeEase = (e) => e
  .replace(/\s+/g, ' ')
  .replace(/, /g, ',')
  .trim()
  .toLowerCase()
  // 终审R3#22：`.4` 与 `0.4` 是同一个曲线——文档/头注释用省略前导零写法
  // （cubic-bezier(.4,0,.2,1)），表里是带零写法；不归一化会让照文档写的字面量被拒。
  .replace(/(^|[\s,(])\.(\d)/g, (_, pre, d) => `${pre}0.${d}`)
// 表内全部缓动（任一档允许的，归一化后）——timing-function 类子属性没有时长槽、
// 不参与「时长↔缓动」配对（终审⑧d），但缓动**字面量本身**仍必须来自常量表
// （规则 5「表外字面量 → fail」；终审R1#7：transition-timing-function /
// animationTimingFunction 带表外缓动此前整行免检逃出门禁）。
const TABLE_EASES = new Set(Object.values(MOTION_TABLE).flat().map(normalizeEase))

/* ── 具名色（CSS 命名调色板；transparent/currentColor 等关键字不算色）────── */

const NAMED_COLORS = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan
darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey
dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink
indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream
mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown
royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow
springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen
accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field fieldtext graytext
highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext`.split(/\s+/))
// 不在表里的 transparent / currentColor / inherit 等关键字自然不命中 → 允许。
const COLOR_FUNC = /\b(?:rgba?|hsla?|oklcha?|oklab|lab|lch|hwb|color|color-mix)\s*\(/i
const HEX = /#[0-9a-fA-F]{3,8}(?![\w-])/g
const NAMED = /(?<![-\w])([a-zA-Z]+)(?![\w-])/g

/** 取 `var(--token, fallback)` 的 fallback（括号配平，同行为限；带行内位置）。 */
const varFallbacks = (line) => {
  const out = []
  for (const m of line.matchAll(/var\(\s*(--[\w-]+)\s*,/g)) {
    const start = m.index + m[0].length
    let depth = 1
    let end = start
    while (end < line.length && depth > 0) {
      if (line[end] === '(') depth++
      else if (line[end] === ')') depth--
      end++
    }
    out.push({ token: m[1], fallback: line.slice(start, end - 1).trim(), start, end: end - 1 })
  }
  return out
}

/** 按顶层逗号切分（括号里的逗号不切）——infinite 豁免按动画项判定用（终审R3#21）。 */
const splitTopLevel = (text, sep) => {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === sep && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out
}

/** 逐行剥注释（含跨行 /* … *\​/ 块），返回 {code, inBlock}。 */
/** 从 text[i]（引号）找本行内闭合引号的索引；找不到返回 -1。
 *  终审R4#15/#12：只有本行能闭合的引号才算字符串起点——JSX 文本里的撇号
 *  （Don't）不是字符串，不许吞掉同行后续的 style/注释识别。 */
const closingQuote = (text, i) => {
  const q = text[i]
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j++
    else if (text[j] === q) return j
  }
  return -1
}

/** 终审R9#11：判断位置 gt 是否是一个 JSX 标签结尾的 `>`（不是箭头 `=>`、
 *  比较 `>=`、泛型 `Array<string>` 或自闭合标签——自闭合后是普通 JS 代码/
 *  JSX 文本的边界不可靠）。只看同一行，够门禁逐行扫描用。 */
const isJsxTagCloseAt = (text, gt) => {
  if (gt <= 0 || text[gt + 1] === '=' || text[gt - 1] === '=' || text[gt - 1] === '-' || text[gt - 1] === '/') return false
  const lt = text.lastIndexOf('<', gt - 1)
  if (lt < 0) return false
  const inside = text.slice(lt + 1, gt)
  if (!/^(?:\/)?[A-Za-z][\w.-]*(?:\s|\/|$)/.test(inside) && inside !== '' && !/^\/\s*$/.test(inside)) return false
  if (!inside.startsWith('/') && lt > 0 && /[\w$]/.test(text[lt - 1])) return false
  return true
}

/** 终审R6#19 + R9#12：位置是否落在 JSX 文本区——同一行某个 JSX 开/闭标签的
 *  `>` 之后、且中间没有 `<`（进入下一个标签）与未闭合的 JS 表达式 `{`。
 *  `<p>use /* here`（开标签与文本同行）也命中：JSX 文本里的 `/*` / `//` 是
 *  字面内容，不是注释；JSX 注释花括号里的 { 让 brace 深度 >0，仍按代码注释处理。 */
const inJsxText = (text, i) => {
  for (let j = i - 1; j >= 0; j--) {
    if (text[j] !== '>') continue
    if (!isJsxTagCloseAt(text, j)) continue
    const between = text.slice(j + 1, i)
    if (between.includes('<')) return false
    let depth = 0
    for (const ch of between) {
      if (ch === '{') depth++
      else if (ch === '}') depth = Math.max(0, depth - 1)
    }
    return depth === 0
  }
  return false
}

/** 终审R10#12 + R11#14：扫描一个 JSX 开标签（`<Tag ...>`/`<>`）；可带跨行状态。
 *  返回 end（`>` 下标，-1=跨行未收口）、selfClosing、rest（`>` 后文本）与续行 state。 */
const scanOpeningTagAt = (text, start, init = null) => {
  if (!init) {
    if (text[start] !== '<') return null
    const next = text[start + 1]
    if (next === '/' || next === '!' || next === '?') return null
    if (!(next === '>' || (next !== undefined && /[A-Za-z]/.test(next)))) return null
  }
  let quote = init ? init.quote : null
  let brace = init ? init.brace : 0
  let prevSig = init ? init.prevSig : ''
  for (let i = init ? 0 : start + 1; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{') { brace++; continue }
    if (ch === '}') { brace = Math.max(0, brace - 1); continue }
    if (ch === '>' && brace === 0) return { end: i, selfClosing: prevSig === '/', rest: text.slice(i + 1), state: null }
    if (!/\s/.test(ch)) prevSig = ch
  }
  return { end: -1, selfClosing: false, rest: '', state: { quote, brace, prevSig } }
}

const findJsxOpeningTags = (text) => {
  const out = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '<') continue
    if (i > 0 && /[\w$]/.test(text[i - 1])) continue
    if (inStringAt(text, i)) continue
    const tag = scanOpeningTagAt(text, i)
    if (!tag) continue
    out.push({ start: i, ...tag })
  }
  return out
}

/** 当前行是否在末尾留下开放的 JSX 文本续行——开标签（含 `<>`、代码行后的 `<p>`）
 *  后只跟文本或空，没有自闭合/关闭标签/后续子标签；下一行开始按 JSX 文本处理。 */
const opensJsxTextContinuation = (raw) => {
  const tags = findJsxOpeningTags(raw)
  for (let k = tags.length - 1; k >= 0; k--) {
    const t = tags[k]
    if (t.end < 0 || t.selfClosing) continue
    if (!t.rest.includes('<')) return true
  }
  return false
}


/** 终审R6#17 + R9#11：引号要像 JS 字符串字面量才算字符串起点——紧跟词字符的
 *  是文本撇号/数字后缀（It's / Don't / 5"），JSX 文本里的孤立引号（Send 'em /
 *  'unclosed）与同行后面 style 值的开引号配对也会把 style 整条吞掉。 */
const looksLikeQuoteStart = (text, i) => {
  const q = text[i]
  if (q !== "'" && q !== '"' && q !== '`') return false
  if (i > 0 && /[\w$]/.test(text[i - 1])) return false
  if (inJsxText(text, i)) return false
  return closingQuote(text, i) >= 0
}

/** 逐行剥注释（含跨行块注释），返回 {code, inBlock}。
 *  终审R4#12：字符串字面量里的块注释开头与 // 不算注释（引号只认本行能闭合的
 *  ——JSX 文本撇号不吞后续）；`lineComments` 让 TSX 的 // 行注释在同一状态机里
 *  剥掉（不再先过块注释状态机：`// note /* …` 不再把 inBlock 带到后续所有行）。
 *  CSS 不传 lineComments（url(https://…) 的 // 是值不是注释）。
 *  终审R5#21：hasCloserAfter = 后续行里是否还有块注释闭合符——本行找不到同行
 *  闭合的块注释开头且后续也没有闭合符时，那是 JSX 文本里的普通字符（如
 *  `use /* here`），按字面保留，不许把 inBlock 带到后续所有行。 */
const stripComments = (line, inBlock, opts = {}) => {
  const { lineComments = false, hasCloserAfter = true, jsxText = false } = opts
  let i = 0
  if (inBlock) {
    const end = line.indexOf('*/')
    if (end < 0) return { code: '', inBlock: true }
    i = end + 2
  }
  let out = ''
  let quote = null
  while (i < line.length) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\') { out += ch + (line[i + 1] ?? ''); i += 2; continue }
      out += ch
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      // 终审R6#17：撇号（It's）不算字符串开头，不把后面的引号配对吞掉
      out += ch
      if (looksLikeQuoteStart(line, i)) quote = ch
      i++
      continue
    }
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2)
      if (end >= 0) { i = end + 2; continue }
      // 终审R6#19：JSX 文本里的 `/*` 是字面内容，即使后续行有 `*/` 也不开块
      // 状态（`<p>a: /* here</p>` 不再吞掉后面的 style={{ margin: 5 }}）。
      if (jsxText || inJsxText(line, i)) { out += '/*'; i += 2; continue }
      // 终审R6#21：CSS 的 `1rem/* note`（前面是词字符）也是合法块注释开头——
      // 注释判断不再要求前导标点；没有后续闭合符时才按字面保留（R5#21）。
      if (!hasCloserAfter) { out += '/*'; i += 2; continue }
      return { code: out, inBlock: true }
    }
    // 终审R6#19/#21：TSX 代码里的 // 是行注释（`const q = 1// note` 也吃），
    // 但 JSX 文本里的 `Path // root` 是字面内容，不截断同行后续的 style。
    if (lineComments && ch === '/' && line[i + 1] === '/') {
      if (jsxText || inJsxText(line, i)) { out += '//'; i += 2; continue }
      break
    }
    out += ch
    i++
  }
  return { code: out, inBlock: false }
}

/** 每行之后（不含本行）是否还出现块注释闭合符——给 stripComments 的 hasCloserAfter 判据。 */
const closerAfterFlags = (lines) => {
  let seen = false
  const out = new Array(lines.length).fill(false)
  for (let i = lines.length - 1; i >= 0; i--) {
    out[i] = seen
    if (lines[i].includes('*/')) seen = true
  }
  return out
}

// 行内某位置是否在字符串字面量里（从行首做引号态扫描，转义感知；跨行模板串
// 不在防护范围——guest 面板代码没有这种写法，style 扫描器自身的跨行引号态由
// styleQuote 承接）。终审R1#8：字符串里的 "style={{ gap: 4 }}" 文本不再误当真样式。
// 终审R4#15 + R6#17：引号必须本行能闭合且不是文本撇号——`Don't` / `It's` 不会把
// 同行后面的 style 当成字符串内容跳过。
const inStringAt = (text, at) => {
  let q = null
  for (let i = 0; i < at; i++) {
    const ch = text[i]
    if (q) {
      if (ch === '\\') i++
      else if (ch === q) q = null
      continue
    }
    if ((ch === "'" || ch === '"' || ch === '`') && looksLikeQuoteStart(text, i)) q = ch
  }
  return q !== null
}

/** 终审R6#25：颜色扫描只落在属性值段（冒号之后到 ; / } / { 为止，括号内/
 *  字符串内的冒号不算）——CSS 选择器 `.red` / `.white` / `.tan` 是类名不是
 *  具名色。返回 [start, end) 区间。 */
const propBeforeColon = (code, colonIdx) => {
  let j = colonIdx - 1
  while (j >= 0 && /\s/.test(code[j])) j--
  if (j < 0) return ''
  const end = j + 1
  if (code[j] === "'" || code[j] === '"') {
    const q = code[j]
    let k = j - 1
    while (k >= 0 && code[k] !== q) k--
    return k >= 0 ? code.slice(k + 1, j) : ''
  }
  while (j >= 0 && /[\w-]/.test(code[j])) j--
  return code.slice(j + 1, end)
}
const isColorProp = (prop) => {
  if (!prop) return true
  if (prop.startsWith('--')) return true
  const k = prop.toLowerCase().replace(/[-_]/g, '')
  return /^(?:color|background|border|outline|fill|stroke|boxshadow|textshadow|caretcolor|accentcolor|columnrule|textdecoration|textemphasis|scrollbar|webkittap|webkittextfill|mask|flood|lighting|stop|paint)/.test(k)
}
const braceDelta = (code) => {
  let d = 0
  let quote = null
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (looksLikeQuoteStart(code, i)) quote = ch
      continue
    }
    if (ch === '{') d++
    else if (ch === '}') d--
  }
  return d
}
const valueRangeFromStart = (code, prop = '') => {
  let paren = 0
  let quote = null
  let j = 0
  for (; j < code.length; j++) {
    const ch = code[j]
    if (quote) {
      if (ch === '\\') j++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (looksLikeQuoteStart(code, j)) quote = ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (paren === 0 && (ch === ';' || ch === '}' || ch === '{')) break
  }
  return j > 0 ? [[0, j, prop]] : []
}
const valueRanges = (code, opts = {}) => {
  const out = []
  let paren = 0
  let depth = opts.initialDepth ?? 0
  let quote = null
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (looksLikeQuoteStart(code, i)) quote = ch
      continue
    }
    if (ch === '{') { depth++; continue }
    if (ch === '}') { depth = Math.max(0, depth - 1); continue }
    if (ch === '(') { paren++; continue }
    if (ch === ')') { paren = Math.max(0, paren - 1); continue }
    if (ch !== ':' || paren !== 0 || depth <= 0) continue
    let p = 0
    let bracket = 0
    let brace = 0
    let q = null
    let j = i + 1
    for (; j < code.length; j++) {
      const c = code[j]
      if (q) {
        if (c === '\\') j++
        else if (c === q) q = null
        continue
      }
      if (c === "'" || c === '"' || c === '`') {
        if (looksLikeQuoteStart(code, j)) q = c
        continue
      }
      if (c === '(') p++
      else if (c === ')') p = Math.max(0, p - 1)
      else if (opts.jsStyle && c === '[') bracket++
      else if (opts.jsStyle && c === ']') bracket = Math.max(0, bracket - 1)
      else if (opts.jsStyle && c === '{') brace++
      else if (opts.jsStyle && c === '}') {
        if (p === 0 && bracket === 0 && brace === 0) break
        brace = Math.max(0, brace - 1)
      } else if (p === 0 && bracket === 0 && brace === 0 && (c === ';' || (opts.jsStyle && c === ',') || (!opts.jsStyle && c === '{'))) break
    }
    const prop = propBeforeColon(code, i) || opts.defaultProp || ''
    out.push([i + 1, j, prop])
    i = j - 1
  }
  return out
}
const inValueRanges = (ranges, idx) => ranges.some(([a, b]) => idx >= a && idx < b)
const rangeAt = (ranges, idx) => ranges.find(([a, b]) => idx >= a && idx < b)

/** 终审R7#20：颜色扫描要跳过非颜色字面量——CSS 引号字符串（content:"blue"、
 *  "#abc"）与 url(...) 实参（fill:url(#fff)）不是颜色值；TSX 内联 style 的
 *  引号字符串是 JS 值（color:'#ff0000' 照查），但 url(...) 实参同样跳过。 */
const colorBlockedRanges = (code, opts = {}) => {
  const out = []
  if (!opts.jsStyle) {
    for (let i = 0; i < code.length; i++) {
      const ch = code[i]
      if (ch === "'" || ch === '"' || ch === '`') {
        if (!looksLikeQuoteStart(code, i)) continue
        const close = closingQuote(code, i)
        if (close >= 0) { out.push([i, close + 1]); i = close }
      }
    }
  }
  for (const m of code.matchAll(/\burl\s*\(/gi)) {
    let depth = 0
    let end = code.length
    for (let j = m.index; j < code.length; j++) {
      if (code[j] === '(') depth++
      else if (code[j] === ')') {
        depth--
        if (depth === 0) { end = j + 1; break }
      }
    }
    out.push([m.index, end])
  }
  return out
}

/** 规则 2（终审R2#10 抽出共用）：颜色只作白名单令牌 fallback，值 = 默认主题
 *  light 实值——CSS 行与 TSX 内联**同查**（v2 重写曾把本规则漏在 guest.css 单
 *  文件块里，TSX 的裸 hex/具名色/颜色函数整类逃出门禁，v1 能拦的违规类被静默放行）。
 *  `carry`（终审R2#13）= 跨行 var( fallback 段（CSS 逐行循环持有并传入；TSX 内联
 *  一行一声明传 null）：未闭合段里的 hex 延迟到闭合行按整段 fallback 验收，不再
 *  把落在续行的合法 hex 误报成裸 hex。NAMED/COLOR_FUNC 仍按行内口径（跨行 fallback
 *  段内不扫，避免对未闭合 span 误报；折行的具名色是另一量级的冷角，如实不覆盖）。 */
const checkColors = (where, code, carry = null, opts = {}) => {
  let afterCarry = false
  if (carry) {
    let d = carry.depth
    let closeIdx = -1
    for (let ci = 0; ci < code.length; ci++) {
      if (code[ci] === '(') d++
      else if (code[ci] === ')') {
        d--
        if (d === 0) { closeIdx = ci; break }
      }
    }
    carry.buf += closeIdx >= 0 ? code.slice(0, closeIdx) : code
    if (closeIdx < 0) return carry
    // 闭合：整段 fallback 验收——token 取 buf 首个 --token（创建时已知则免重析），
    // 值 = 首个逗号后的整段。终审R5#23：只有 fallback 里出现**颜色类字面量**
    // （hex / 具名色 / 颜色函数）才按规则 2 校验——transparent / 9px /
    // ui-monospace, monospace / inherit 这类非颜色 fallback 不再被误报成
    // 「hex fallback 不合契约」。
    const token = carry.token ?? /(--[\w-]+)/.exec(carry.buf)?.[1] ?? null
    const comma = carry.buf.indexOf(',')
    const valueRaw = comma >= 0 ? carry.buf.slice(comma + 1).trim() : ''
    // 令牌名落在续行（开块行只有 var( 时），规则 1 的行内扫描没见过它——这里补。
    if (!carry.tokenChecked && token !== null && !whitelist.has(token)) {
      fail(where, `引用 guest 契约外的令牌 var(${token})——白名单从已装 @openchamber/sdk 推导（跨行 var，令牌落在续行）`)
    }
    if (valueRaw) {
      if (COLOR_FUNC.test(valueRaw)) {
        fail(where, '颜色函数（rgb/oklch/color-mix…）——颜色只许作白名单令牌的 fallback，值 = 默认主题 light 实值')
      }
      let namedHit = false
      for (const nm of valueRaw.matchAll(NAMED)) {
        if (NAMED_COLORS.has(nm[1].toLowerCase())) { namedHit = true; break }
      }
      const hexHit = /#[0-9a-fA-F]{3,8}(?![\w-])/.test(valueRaw)
      if ((hexHit || namedHit) && (token === null || !whitelist.has(token) || valueRaw.toLowerCase() !== (LIGHT_FALLBACK[token] ?? '').toLowerCase())) {
        fail(where, `hex fallback 不合契约——只许 LIGHT 表里的令牌（--status-*）且值等于默认主题 light 实值（跨行 fallback，闭合于本行）：${carry.buf.trim().slice(0, 60)}`)
      }
    }
    // 终审R5#19：闭合行 ')' 之后的内容继续按普通行扫描——此前 return null 把
    // 同一行后面的裸 hex / 具名色 / 颜色函数 / 第二个坏 fallback 全部漏掉。
    code = code.slice(closeIdx + 1)
    carry = null
    afterCarry = true
  }
  // 终审R4#13：开块行上未闭合的 var( 段——该段内的 hex 延迟到闭合行按整段
  // fallback 验收（此前 varFallbacks 同行配平把 `#b7493f` 截成 `#b7493` 当场误报）。
  let openVarAt = -1
  const lastVar = code.lastIndexOf('var(')
  if (lastVar >= 0) {
    let d = 0
    for (let ci = lastVar; ci < code.length; ci++) {
      if (code[ci] === '(') d++
      else if (code[ci] === ')') d--
    }
    if (d > 0) openVarAt = lastVar
  }
  // 终审R8#15：carry 闭合后 ')' 之后可能仍在同一属性值里（逗号续项，
  // `var(...), #ff0000`）——没有新冒号，也必须把剩余到顶层 ; / } 之前当值段。
  const continuationRanges = afterCarry ? valueRangeFromStart(code, opts.defaultProp ?? '') : []
  const hexRanges = valueRanges(code, opts)
  hexRanges.push(...continuationRanges)
  const blockedRanges = colorBlockedRanges(code, opts)
  for (const m of code.matchAll(HEX)) {
    if (openVarAt >= 0 && m.index >= openVarAt) continue // 开块行未闭合 var( 段——留到闭合行
    if (!inValueRanges(hexRanges, m.index)) continue // 选择器/类名里的 #xxx 不是颜色值
    if (inValueRanges(blockedRanges, m.index)) continue // 字符串/url(...) 里的 #xxx 不是颜色
    const hexRange = rangeAt(hexRanges, m.index)
    if (hexRange && !isColorProp(hexRange[2])) continue // 非颜色属性里的 #xxx 不是颜色
    // 终审⑧b：接受判定绑定到**包含这个 hex 的** fallback span——此前
    // 「同行存在某个合法 fallback」就会放走同一行里的另一个裸 hex。
    const span = varFallbacks(code).find((s) => m.index >= s.start && m.index < s.end)
    if (!span) {
      fail(where, `裸 hex 颜色——只许作白名单令牌的 fallback（值 = 默认主题 light 实值）：${m[0]}`)
    } else if (!whitelist.has(span.token) || span.fallback.trim().toLowerCase() !== (LIGHT_FALLBACK[span.token] ?? '').toLowerCase()) {
      fail(where, `hex fallback 不合契约——只许 LIGHT 表里的令牌（--status-*）且值等于默认主题 light 实值：${m[0]}`)
    }
  }
  const namedCode = openVarAt >= 0 ? code.slice(0, openVarAt) : code
  const namedRanges = openVarAt >= 0 ? valueRanges(namedCode, opts) : hexRanges
  if (openVarAt >= 0) {
    for (const [a, b, prop] of continuationRanges) {
      if (a < namedCode.length) namedRanges.push([a, Math.min(b, namedCode.length), prop])
    }
  }
  const colorFuncRe = new RegExp(COLOR_FUNC.source, 'gi')
  let colorFuncHit = false
  for (const m of namedCode.matchAll(colorFuncRe)) {
    if (!inValueRanges(namedRanges, m.index) || inValueRanges(blockedRanges, m.index)) continue
    const fnRange = rangeAt(namedRanges, m.index)
    if (fnRange && !isColorProp(fnRange[2])) continue
    colorFuncHit = true
    break
  }
  if (colorFuncHit) {
    fail(where, `颜色函数（rgb/oklch/color-mix…）——颜色只许作白名单令牌的 fallback，值 = 默认主题 light 实值`)
  }
  const namedFallbacks = varFallbacks(namedCode)
  for (const m of namedCode.matchAll(NAMED)) {
    if (!inValueRanges(namedRanges, m.index)) continue // `.red` 选择器不是颜色值
    if (inValueRanges(blockedRanges, m.index)) continue // content:"blue" 等字符串不是颜色
    const range = rangeAt(namedRanges, m.index)
    if (range && !isColorProp(range[2])) continue // font-family / grid-area / content 不是颜色属性
    const name = m[1].toLowerCase()
    if (!NAMED_COLORS.has(name)) continue
    const fb = namedFallbacks.find((f) => f.fallback.toLowerCase().includes(name))
    if (!fb) {
      // 具名色不在 var() fallback 里 → 裸色
      fail(where, `裸具名色 ${m[1]}——颜色只许作白名单令牌的 fallback（transparent/currentColor 等关键字不限）`)
    } else if (!LIGHT_FALLBACK[fb.token] || fb.fallback.trim().toLowerCase() !== LIGHT_FALLBACK[fb.token]) {
      fail(where, `具名色 fallback ${m[1]}——只许 --status-* 的默认主题 light 实值（${JSON.stringify(LIGHT_FALLBACK)}）`)
    }
  }
  if (openVarAt >= 0) {
    // 未闭合的 var( 带到下一行（终审R2#13）；深度与起始位置已在上面探明。
    let d = 0
    for (let ci = openVarAt; ci < code.length; ci++) {
      if (code[ci] === '(') d++
      else if (code[ci] === ')') d--
    }
    const tokenM = /var\(\s*(--[\w-]+)/.exec(code.slice(openVarAt))
    return { token: tokenM ? tokenM[1] : null, tokenChecked: tokenM !== null, depth: d, buf: code.slice(openVarAt + 4) }
  }
  return null
}

/* ── 扫描对象 ─────────────────────────────────────────────────────────────── */

const cssFiles = [join(extRoot, 'src/shared/guest.css')]
const stagedCopies = ['panel/guest.css', 'status/guest.css'].map((rel) => join(extRoot, rel))
const tsFiles = ['panel', 'status', 'shared'].flatMap((dir) => {
  const d = join(extRoot, 'src', dir)
  try {
    // 测试文件里出现 hex 是断言，不是样式——不扫 *.test.*
    return readdirSync(d).filter((f) => (f.endsWith('.tsx') || f.endsWith('.ts')) && !f.includes('.test.')).map((f) => join(d, f))
  } catch {
    return []
  }
})

let failed = 0
const fail = (where, message) => {
  console.error(`✗ ${where} ${message}`)
  failed++
}

/* 安装副本与源逐字节一致（stage-dist.mjs:41-42 维护的不变量） */
const source = readFileSync(cssFiles[0], 'utf-8')
for (const copy of stagedCopies) {
  if (!existsSync(copy)) {
    fail(copy.slice(root.length + 1), '缺安装副本——跑 npm run build（或 node scripts/stage-dist.mjs）')
    continue
  }
  if (readFileSync(copy, 'utf-8') !== source) {
    fail(copy.slice(root.length + 1), `与 src/shared/guest.css 漂移——重跑 npm run build 同步`)
  }
}

/* ── 时长/缓动表校验（CSS 与 TSX 内联共用；评审⑫c 抽出）───────────────────── */

/** 终审R6#18：按声明逐条解析 transition/animation（含长写与 TSX 驼峰）——
 *  同一行多条声明不再合并成一块（前一条 shorthand 的时长不会和后一条
 *  transition-timing-function 的 ease-out 错配），TSX 行里非 style 的属性
 *  （title="ease-out"）也不再喂进缓动表/配对。 */
const MOTION_PROP_RE = /(?<![-\w])(['"]?)((?:(?:-(?:webkit|moz|ms|o)-)|(?:(?:webkit|moz|ms|o)))?(transition(?:-[a-z-]+|[A-Z][A-Za-z]*)?|animation(?:-[a-z-]+|[A-Z][A-Za-z]*)?))\1\s*:/gi

/** 从声明值起点读到值结束：引号值读引号内，裸值到顶层 ; 或 } 为止。 */
const readMotionValue = (code, start) => {
  let i = start
  while (i < code.length && /\s/.test(code[i])) i++
  if (code[i] === "'" || code[i] === '"' || code[i] === '`') {
    const close = closingQuote(code, i)
    if (close >= 0) return { value: code.slice(i + 1, close), end: close + 1 }
    return { value: code.slice(i + 1), end: code.length }
  }
  let depth = 0
  let quote = null
  let j = i
  for (; j < code.length; j++) {
    const ch = code[j]
    if (quote) {
      if (ch === '\\') j++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (ch === ';' || ch === '}')) break
  }
  return { value: code.slice(i, j), end: j }
}

const parseMotionDecls = (code) => {
  const out = []
  const re = new RegExp(MOTION_PROP_RE.source, 'gi')
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    if (inStringAt(code, m.index)) continue
    const { value, end } = readMotionValue(code, m.index + m[0].length)
    out.push({ prop: m[2], value: value.trim() })
    re.lastIndex = Math.max(re.lastIndex, end)
  }
  return out
}

const EASE_RE = /\b(?:cubic-bezier\([^)]*\)|linear\([^)]*\)|steps?\([^)]*\)|ease(?:-in)?(?:-out)?|linear)(?![\w-])/gi
const easeMatchesOf = (text) => [...text.matchAll(EASE_RE)].map((m) => m[0])
const motionPropKey = (prop) => prop.toLowerCase().replace(/-/g, '').replace(/^(?:webkit|moz|ms|o)(?=transition|animation)/, '')
const isMotionShorthand = (prop) => { const k = motionPropKey(prop); return k === 'transition' || k === 'animation' }
const isAnimationShorthand = (prop) => motionPropKey(prop) === 'animation'
const isIterationCountProp = (prop) => motionPropKey(prop) === 'animationiterationcount'
const isAnimationNameProp = (prop) => motionPropKey(prop) === 'animationname'
const DURATION_RE = /-?\d*\.?\d+(?:ms|s)\b/gi
const durationMatchesOf = (text) => [...text.matchAll(DURATION_RE)].map((m) => m[0])
const normalizeDuration = (d) => {
  const lower = d.toLowerCase().replace(/(^|[^\d])\.(\d)/g, (_, pre, digit) => pre + '0.' + digit)
  const ms = /^(-?[0-9]*[.]?[0-9]+)ms$/.exec(lower)
  if (ms) {
    const secKey = (Number(ms[1]) / 1000) + 's'
    if (MOTION_TABLE[secKey]) return secKey
  }
  return lower
}
const ANIMATION_KEYWORDS = new Set([
  'infinite', 'normal', 'reverse', 'alternate', 'alternate-reverse', 'forwards', 'backwards', 'both',
  'none', 'running', 'paused', 'ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out',
  'step-start', 'step-end',
])
/** animation 简写里的动画名（第一个非时长/缓动/关键字 token）。 */
const animationShorthandName = (item) => {
  const core = item.replace(/\([^)]*\)/g, ' ')
  for (const raw of core.trim().split(/\s+/)) {
    const tok = raw.trim().replace(/^['"`]|['"`]$/g, '')
    if (!tok) continue
    const low = tok.toLowerCase()
    if (ANIMATION_KEYWORDS.has(low)) continue
    if (/^-?\d*\.?\d+(?:ms|s)$/i.test(low) || /^\d/.test(low)) continue
    if (low.startsWith('cubic-bezier') || low.startsWith('steps')) continue
    return low
  }
  return null
}
const INFINITE_FAIL = 'infinite 只许用于 oc-shimmer（骨架 shimmer）——新增循环动画先在 H4§1.4 找锚点并更新这条不变量'
/** 终审R8#16：按列表语义判定长写 animation-iteration-count：短列表循环补到
 *  animation-name 最长列表；只要任一 infinite 项对应的名字不是 oc-shimmer 就报。 */
const reportInfiniteCount = (where, value, names) => {
  const counts = splitTopLevel(value, ',').map((s) => s.trim())
  if (!counts.some((c) => /\binfinite\b/i.test(c))) return
  if (!names.length) { fail(where, INFINITE_FAIL); return }
  const total = Math.max(counts.length, names.length)
  for (let i = 0; i < total; i++) {
    if (!/\binfinite\b/i.test(counts[i % counts.length])) continue
    if (names[i % names.length] !== 'oc-shimmer') { fail(where, INFINITE_FAIL); return }
  }
}

/** 只在整段被一对括号包住时剥掉外层括号（`(a) + (b)` 不动）。 */
const stripOuterParens = (expr) => {
  let v = expr.trim()
  for (;;) {
    if (v[0] !== '(' || v[v.length - 1] !== ')') return v
    let d = 0
    let quote = null
    let closesAtEnd = false
    for (let i = 0; i < v.length; i++) {
      const ch = v[i]
      if (quote) {
        if (ch === '\\') i++
        else if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '(') d++
      else if (ch === ')') {
        d--
        if (d === 0) { closesAtEnd = i === v.length - 1; break }
      }
    }
    if (!closesAtEnd) return v
    v = v.slice(1, -1).trim()
  }
}

/** 找顶层三元的 ? 与配对的 :（括号/引号里的不算；?. / ?? 不是三元；三元可嵌套）。 */
const topLevelTernary = (expr) => {
  let paren = 0
  let bracket = 0
  let brace = 0
  let quote = null
  let qIdx = -1
  let qDepth = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (looksLikeQuoteStart(expr, i)) quote = ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace++
    else if (ch === '}') brace = Math.max(0, brace - 1)
    if (paren !== 0 || bracket !== 0 || brace !== 0) continue
    if (ch === '?') {
      const prev = expr[i - 1]
      const next = expr[i + 1]
      if (prev === '?' || next === '.' || next === '?') continue
      if (qIdx < 0) qIdx = i
      qDepth++
    } else if (ch === ':' && qIdx >= 0) {
      qDepth--
      if (qDepth === 0) return { qIdx, colonIdx: i }
    }
  }
  return null
}

/** 终审R11#12：按顶层三元把 motion 值拆成各分支（括号包裹也剥）；分支各自校验
 *  infinite / 时长 / 缓动配对，不再把整个三元串当一个值看。 */
const motionTernaryBranches = (value) => {
  const v = stripOuterParens(value)
  const tri = topLevelTernary(v)
  if (!tri) return [v]
  return [
    ...motionTernaryBranches(v.slice(tri.qIdx + 1, tri.colonIdx)),
    ...motionTernaryBranches(v.slice(tri.colonIdx + 1)),
  ]
}

const checkMotion = (where, code, opts = {}) => {
  const decls = parseMotionDecls(code)
  if (!decls.length) return
  // 终审R6#22 + R7#18 + R8#16：长写 animation-iteration-count 的 infinite 豁免按
  // animation-name 列表与简写里的动画名共同判定；跨行由调用方传同一规则/style 块的上下文。
  const animationNames = opts.animationNames ?? []
  const addName = (name) => {
    if (name && !animationNames.includes(name)) animationNames.push(name)
  }
  for (const decl of decls) {
    const branches = motionTernaryBranches(decl.value)
    if (isAnimationNameProp(decl.prop)) {
      for (const branch of branches) {
        for (const part of splitTopLevel(branch, ',')) {
          addName(part.trim().replace(/^['"`]|['"`]$/g, '').toLowerCase())
        }
      }
    } else if (isAnimationShorthand(decl.prop)) {
      for (const branch of branches) {
        for (const rawItem of splitTopLevel(branch, ',')) {
          addName(animationShorthandName(rawItem.trim()))
        }
      }
    }
  }
  for (const decl of decls) {
    const prop = decl.prop
    const branches = motionTernaryBranches(decl.value)
    // 缓动字面量本体必须来自常量表（shorthand 与 timing-function 子属性同查）。
    const eases = branches.flatMap((b) => easeMatchesOf(b))
    eases.forEach((e) => {
      const norm = normalizeEase(e)
      if (!TABLE_EASES.has(norm) && !(norm.startsWith('linear(') && TABLE_EASES.has('spring'))) {
        fail(where, `缓动 ${e} 不在常量表——表外字面量先在 H4§1.4 宿主直方图找锚点`)
      }
    })
    if (isMotionShorthand(prop)) {
      // 终审R6#18 + R11#12：按顶层逗号拆项，三元逐支校验；每项只在本声明分支内配对。
      for (const branch of branches) {
        const items = splitTopLevel(branch, ',')
        for (const rawItem of items) {
          const item = rawItem.trim()
          if (!item) continue
          if (isAnimationShorthand(prop) && /\binfinite\b/i.test(item) && !/oc-shimmer/.test(item)) {
            fail(where, INFINITE_FAIL)
          }
          const durs = durationMatchesOf(item)
          if (!durs.length) continue
          const itemEases = easeMatchesOf(item).map(normalizeEase)
          const itemIsSpring = itemEases.some((e) => e.startsWith('linear('))
          for (const d of durs) {
            const dKey = normalizeDuration(d)
            const allowed = MOTION_TABLE[dKey]
            if (!allowed) {
              fail(where, `时长 ${d} 不在常量表（${Object.keys(MOTION_TABLE).join(' / ')}）——新值先在 H4§1.4 宿主直方图找锚点`)
              continue
            }
            const ok = allowed.some((a) =>
              a === 'spring' ? itemIsSpring : itemEases.some((e) => e === normalizeEase(a)),
            )
            if (!ok) fail(where, `${d} 的缓动不在表内：${allowed.join(' | ')}`)
          }
          if (itemEases.length === 0) {
            fail(where, `有时长无缓动（缺省 ease 不在表内）——按常量表写全`)
          }
        }
      }
    } else {
      const durs = branches.flatMap((b) => durationMatchesOf(b))
      for (const d of durs) {
        if (!MOTION_TABLE[normalizeDuration(d)]) {
          fail(where, `时长 ${d} 不在常量表（${Object.keys(MOTION_TABLE).join(' / ')}）——新值先在 H4§1.4 宿主直方图找锚点`)
        }
      }
      if (isIterationCountProp(prop)) {
        for (const branch of branches) {
          if (opts.deferredInfinite) opts.deferredInfinite.push({ where, value: branch })
          else reportInfiniteCount(where, branch, animationNames)
        }
      }
    }
  }
}

/** 终审R9#14：CSS 行扫描——下一个块花括号（字符串内不算）。 */
const nextCssBrace = (code, from) => {
  let quote = null
  for (let i = from; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '}') return i
  }
  return -1
}

/** 终审R9#14：从 start 找顶层声明结束的 ; 或 }（括号/字符串里的不算）。 */
const findCssDeclTerminator = (text, start) => {
  let depth = 0
  let quote = null
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (ch === ';' || ch === '}')) return i
  }
  return -1
}

/* ── 规则 3 的字号值验收（CSS 逐行/跨行 carry 共用） ─────────────────────── */

const FONT_SIZE_OK = /^(?:\d*\.?\d+rem|calc\(\s*\d*\.?\d+rem\s*\/\s*14\s*\))$/
/* RM 密度档 px 白名单（2026-12-25 lead 授权，用户拍板密度基准）：全面板字阶切到
 * Resource Monitor 档——绝对 px、不吃宿主字号令牌，RM 先例即本机维护者面板插件
 * C:\Users\BD7PI\.config\openchamber\extensions\resource-monitor\src\shared\style.ts
 * （基准 12px/1.4、卡题/区头 13px、说明/脚注/chip 11px、行/按钮 12px）。只放行
 * 面板实际采用的三档；档外 px 一律拦。修订详情 =
 * extensions/ocrc/plans/panel-style-spec-2026-12-25.md「字阶基准修订（RM 密度档）」。 */
const RM_FONT_PX = new Set(['11px', '12px', '13px'])
const checkFontSizeValue = (where, raw) => {
  const v = raw.trim()
  if (!FONT_SIZE_OK.test(v) && !RM_FONT_PX.has(v.toLowerCase())) {
    fail(where, `font-size 不合契约（rem 相对值、calc(Nrem/14)，或 RM 密度档 px 白名单 11/12/13——字阶基准修订见 plans/panel-style-spec-2026-12-25.md）：${v}`)
  }
}
/** 终审R6#20：同一行/跨行可以有多条 font-size；属性名大小写不敏感、冒号前允许
 *  空白。逐条取值（引号/括号感知，到顶层 ; 或 } 为止），未收口的声明留给
 *  下一行（报错落声明起始行）。 */
const FONT_SIZE_RE = /(?<![-\w])font-size\s*:/gi
const readFontValue = (code, start) => {
  let depth = 0
  let quote = null
  for (let j = start; j < code.length; j++) {
    const ch = code[j]
    if (quote) {
      if (ch === '\\') j++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (ch === ';' || ch === '}')) {
      return { value: code.slice(start, j), end: j, closed: true }
    }
  }
  return { value: code.slice(start), end: code.length, closed: false }
}
const checkFontSizeCode = (where, code, carry) => {
  const combined = carry ? `${carry.code}\n${code}` : code
  const carryLen = carry ? carry.code.length + 1 : 0
  const re = new RegExp(FONT_SIZE_RE.source, 'gi')
  for (let m = re.exec(combined); m !== null; m = re.exec(combined)) {
    if (inStringAt(combined, m.index)) continue
    const atWhere = carry && m.index < carryLen ? carry.where : where
    let start = m.index + m[0].length
    while (start < combined.length && /\s/.test(combined[start])) start++
    const { value, end, closed } = readFontValue(combined, start)
    if (!closed) return { where: atWhere, code: combined.slice(m.index) }
    checkFontSizeValue(atWhere, value)
    re.lastIndex = Math.max(re.lastIndex, end + 1)
  }
  return null
}

/** 终审R7#16：找行内最后一个未以 ; / } / { 收口的声明冒号（括号/引号里的
 *  冒号不算；选择器伪类后面的 { 会把它清掉）。用于 CSS 跨行值颜色 carry。 */
const openColorDeclStart = (code, initialDepth = 0) => {
  let paren = 0
  let quote = null
  let depth = initialDepth
  let last = null
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (looksLikeQuoteStart(code, i)) quote = ch
      continue
    }
    if (ch === '{') { depth++; last = null; continue }
    if (ch === '}') { depth = Math.max(0, depth - 1); last = null; continue }
    if (ch === '(') { paren++; continue }
    if (ch === ')') { paren = Math.max(0, paren - 1); continue }
    // 终审R8#19：伪类冒号（depth 0）不是声明冒号。
    if (ch === ':' && paren === 0 && depth > 0) {
      last = { index: i, depth, prop: propBeforeColon(code, i) }
      continue
    }
    if (paren === 0 && ch === ';') last = null
  }
  return last
}

const maskPx = (text) => text.replace(/-?\d*\.?\d+px/gi, '()')
/** 终审R8#21：一行里多个 @media 各自豁免到其 `{` 为止的前置条件；前置条件
 *  跨行由 inMedia 承接。{ 之后的块内照常检查 px。 */
const stripMediaPreludes = (text, continueMedia) => {
  let out = ''
  let i = 0
  let inM = continueMedia
  while (i < text.length) {
    if (inM) {
      const brace = text.indexOf('{', i)
      if (brace < 0) return { text: out + maskPx(text.slice(i)), inMedia: true }
      out += maskPx(text.slice(i, brace)) + '{'
      i = brace + 1
      inM = false
      continue
    }
    const matches = [...text.matchAll(/@media\b/gi)].filter((m) => m.index >= i && !inStringAt(text, m.index))
    if (!matches.length) { out += text.slice(i); break }
    const mediaStart = matches[0].index
    out += text.slice(i, mediaStart)
    const brace = text.indexOf('{', mediaStart)
    if (brace < 0) return { text: out + maskPx(text.slice(mediaStart)), inMedia: true }
    out += maskPx(text.slice(mediaStart, brace)) + '{'
    i = brace + 1
  }
  return { text: out, inMedia: false }
}
/** 开块尾部是否有未闭合的 var(——这类跨行 fallback 继续走 varCarry 专路。 */
const unclosedVarAfter = (text) => {
  const idx = text.lastIndexOf('var(')
  if (idx < 0) return false
  let d = 0
  for (let i = idx; i < text.length; i++) {
    if (text[i] === '(') d++
    else if (text[i] === ')') d--
  }
  return d > 0
}

/* ── CSS 规则 ─────────────────────────────────────────────────────────────── */

{
  let inBlock = false
  let inMedia = false // 终审⑧f：@media 前置条件跨行进行中（到块的 { 才结束）
  let cssBraceDepth = 0 // 终审R8#19：规则块深度（区分伪类冒号与声明冒号）
  let varCarry = null // 终审R2#13：跨行 var( fallback 段（checkColors 持有/归还）
  let colorCarry = null // 终审R7#16：跨行普通声明值（color:/gradient( 折行）的颜色上下文
  let motionCarry = null // 跨行 transition/animation 声明（到 ; 或 } 收口；终审R3#20/R9#14）
  const newCssMotionCtx = () => ({ names: [], pending: [] })
  let cssMotionCtx = newCssMotionCtx() // 终审R9#13：animation-name/infinite 上下文按规则块隔离
  const cssMotionOpts = () => ({ animationNames: cssMotionCtx.names, deferredInfinite: cssMotionCtx.pending })
  const closeCssMotionBlock = () => {
    for (const p of cssMotionCtx.pending) reportInfiniteCount(p.where, p.value, cssMotionCtx.names)
    cssMotionCtx = newCssMotionCtx()
  }
  const scanCssMotionLine = (where, code) => {
    let i = 0
    if (motionCarry) {
      const prefixLen = motionCarry.code.length + 1
      const combined = motionCarry.code + '\n' + code
      const term = findCssDeclTerminator(combined, 0)
      if (term < 0) { motionCarry.code = combined; return }
      checkMotion(motionCarry.where, combined.slice(0, term), cssMotionOpts())
      const lineTerm = term - prefixLen
      motionCarry = null
      if (lineTerm >= 0) i = lineTerm
      if (code[i] === ';') i += 1
    }
    while (i < code.length) {
      const bracePos = nextCssBrace(code, i)
      const re = new RegExp(MOTION_PROP_RE.source, 'gi')
      re.lastIndex = i
      let m = null
      for (;;) {
        m = re.exec(code)
        if (m === null) break
        if (bracePos >= 0 && m.index > bracePos) { m = null; break }
        if (inStringAt(code, m.index)) continue
        const prevCh = m.index > 0 ? code[m.index - 1] : ''
        if (prevCh === '.' || prevCh === '#') continue
        break
      }
      const propPos = m ? m.index : Number.POSITIVE_INFINITY
      if (bracePos >= 0 && bracePos < propPos) {
        closeCssMotionBlock()
        i = bracePos + 1
        continue
      }
      if (!m) break
      const term = findCssDeclTerminator(code, m.index + m[0].length)
      if (term < 0) {
        motionCarry = { where, code: code.slice(m.index) }
        break
      }
      checkMotion(where, code.slice(m.index, term), cssMotionOpts())
      i = term
      if (code[i] === ';') i += 1
    }
  }
  let fontCarry = null // 终审R5#25：跨行 font-size 声明（名一行、值续行）
  let radiusCarry = false // 终审R5#23：跨行 var(--radius, fallback) 的 fallback px 豁免
  const lines = source.split('\n')
  const closerAfter = closerAfterFlags(lines)
  lines.forEach((raw, i) => {
    const where = `extensions/ocrc/src/shared/guest.css:${i + 1}`
    const { code, inBlock: after } = stripComments(raw, inBlock, { hasCloserAfter: closerAfter[i] })
    inBlock = after
    const depthAtStart = cssBraceDepth

    // 规则 1：白名单外的 var() 引用
    for (const m of code.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const name = m[1]
      if (!whitelist.has(name)) {
        fail(where, `引用 guest 契约外的令牌 var(${name})——白名单从已装 @openchamber/sdk 推导（guest 内它不存在，fallback 永远生效）`)
      }
    }
    // 规则 1b：--text-* 显式禁令（不在注入清单，字号走 rem/len()）
    if (/var\(\s*--text-/.test(code)) {
      fail(where, `var(--text-*)——字阶令牌不注入 guest；字号用 rem 或 calc(Nrem/14)`)
    }

    // 规则 2：颜色只作白名单令牌 fallback，值 = 默认主题 light 实值（checkColors
    // 与 TSX 内联共用；跨行 var( fallback 的 carry 由本循环逐行持有——终审R2#13）。
    // 终审R7#16：普通跨行值（color: ⏎ #ff0000 / linear-gradient( ⏎ …）也攒到
    // 收口行整体检查；含未闭合 var( 的仍走 varCarry 专路（保既有跨行 fallback 报错）。
    if (colorCarry) {
      const text = `${colorCarry.code}\n${code}`
      const openCol = openColorDeclStart(text, colorCarry.depth)
      if (openCol) {
        if (openCol.index > 0) varCarry = checkColors(colorCarry.where, text.slice(0, openCol.index), varCarry, { initialDepth: colorCarry.depth, defaultProp: colorCarry.prop })
        const boundary = colorCarry.code.length + 1
        colorCarry = {
          where: openCol.index >= boundary ? where : colorCarry.where,
          code: text.slice(openCol.index),
          depth: openCol.depth,
          prop: openCol.prop,
        }
      } else {
        varCarry = checkColors(colorCarry.where, text, varCarry, { initialDepth: colorCarry.depth, defaultProp: colorCarry.prop })
        colorCarry = null
      }
    } else {
      const openCol = openColorDeclStart(code, depthAtStart)
      const openTail = openCol ? code.slice(openCol.index) : ''
      if (openCol && !unclosedVarAfter(openTail)) {
        if (openCol.index > 0) varCarry = checkColors(where, code.slice(0, openCol.index), varCarry, { initialDepth: depthAtStart })
        colorCarry = { where, code: openTail, depth: openCol.depth, prop: openCol.prop }
      } else {
        varCarry = checkColors(where, code, varCarry, { initialDepth: depthAtStart })
      }
    }

    // 规则 3：字号只许 rem 或 len() 几何。终审R5#25：声明可跨行（`font-size:`
    // 名一行、值续行）；终审R6#20：同行多条声明、`font-size :` 空白、大写属性名
    // 都逐条检查（不再只认第一条小写精确形态）。
    fontCarry = checkFontSizeCode(where, code, fontCarry)

    // 规则 4：px 字面量（盒随字涨）。豁免：hairline ≤1px 边宽、--radius 的
    // fallback 与 calc(radius ± Npx) 半径偏移（kit controlRadius/smallRadius
    // 同式，SDK style.js 自己也写 v('radius','9px')）、@media 视口断言。
    // 豁免收窄（评审⑫a）：只有 @media 的**前置条件**许 px（断言不是盒）——此前
    // 「行里同时有 min-/max- 与 px 就抹平所有括号」会把属性值里的 min()/max()
    // 一并放走；盒尺寸里的 min()/max() 照走 rem/len()。
    // 终审⑧f + R1#9：前置条件可跨行（条件折到第二行，甚至括号在行间断开）——
    // inMedia 跟到块 { 才结束；前置条件段里的 px **整段豁免**（@media 与 { 之间
    // 只有视口条件，没有盒尺寸，无需按括号配对逐段剥——此前逐行 `\([^)]*\)` 剥
    // 括号在括号跨行断开时剥不掉，会把 600px 误报成盒）。{ 之后照查（块内是盒）。
    let rest = code
    // 终审R5#26：@media 前置条件豁免不再要求行首——`.a{...} @media (min-width:
    // 600px) {...}` 同行时也找得到 @media，只豁免它到 { 之间的前置条件段。
    // 终审R6#24：大小写不敏感（@MEDIA 也豁免视口条件），且只认字符串外的
    // @media（content:"@media" 不遮蔽后面的盒尺寸 px）。
    // 终审R8#21：逐段处理整行所有 @media 前置条件（而非只第一个）。
    const mediaStripped = stripMediaPreludes(rest, inMedia)
    rest = mediaStripped.text
    inMedia = mediaStripped.inMedia
    // 终审R5#23：跨行 var(--radius, ⏎ 9px) 的 fallback px 与同行写法同样豁免
    // （同行由下面的 var(--radius…) 替换处理；跨行由 radiusCarry 承接）。
    if (radiusCarry) {
      const closePos = rest.indexOf(')')
      const head = closePos >= 0 ? rest.slice(0, closePos) : rest
      const tail = closePos >= 0 ? rest.slice(closePos) : ''
      rest = head.replace(/-?\d*\.?\d+px/gi, '()') + tail
      if (closePos >= 0) radiusCarry = false
    }
    const radiusOpen = rest.lastIndexOf('var(--radius')
    if (!radiusCarry && radiusOpen >= 0) {
      let rd = 0
      for (let ci = radiusOpen; ci < rest.length; ci++) {
        if (rest[ci] === '(') rd++
        else if (rest[ci] === ')') rd--
      }
      if (rd > 0) radiusCarry = true
    }
    rest = rest.replace(/calc\(\s*var\(\s*--radius[^()]*\)[^()]*[+-]\s*\d*\.?\d+px\s*\)/gi, ' ')
    rest = rest.replace(/var\(\s*--radius[^()]*\)/gi, ' ')
    // RM 密度档 px 字号（规则 3 已按白名单逐条验收）不进盒尺寸 px 扫描——字号不是
    // 盒；白名单外的 px 字号已在规则 3 处 fail，这里剥掉只为不重复报错。
    rest = rest.replace(/font-size\s*:\s*\d*\.?\d+px/gi, ' ')
    rest = rest.replace(/(?:border(?:-(?:top|right|bottom|left))?(?:-width)?\s*:\s*)(?:\d*\.?\d+px)?/gi, (full) => {
      const value = full.slice(full.indexOf(':') + 1).trim()
      if (value && parseFloat(value) > 1) {
        fail(where, `边宽 ${value} 超过 hairline（≤1px）——只有线宽许可 px`)
      }
      return ' '
    })
    // 终审R8#22：CSS 长度单位大小写不敏感（4PX 同 4px）。
    const pxBlocked = colorBlockedRanges(rest)
    for (const m of rest.matchAll(/-?\d*\.?\d+px/gi)) {
      if (inValueRanges(pxBlocked, m.index)) continue
      fail(where, `px 字面量——间距/盒尺寸用 calc(Nrem/14)（len()）或 rem，随宿主字号缩放：${m[0]}`)
    }

    // 规则 5：时长/缓动走常量表（终审R9#13 按规则块隔离上下文；R9#14 收口行继续扫描）
    scanCssMotionLine(where, code)

    cssBraceDepth = Math.max(0, cssBraceDepth + braceDelta(code))
  })
  if (colorCarry) varCarry = checkColors(colorCarry.where, colorCarry.code, varCarry, { initialDepth: colorCarry.depth, defaultProp: colorCarry.prop })
  if (motionCarry) checkMotion(motionCarry.where, motionCarry.code, cssMotionOpts())
  closeCssMotionBlock()
}

/* ── TSX 规则 ─────────────────────────────────────────────────────────────── */

// 内联盒属性（评审②）：padding*/margin*/gap/inset 系在内联 style 里禁裸数字——
// React 把数字渲染成 px，不随宿主根字号缩放（"字涨盒不涨"），必须写 rem 字符串。
// var() 字符串放行（令牌合法性由下一条规则管）。只查 `style={{` 行（内联样式
// 口径）：普通数据对象里的 `gap: 2` 不是样式。
// 终审R6#26：1px 只豁免 CSS 的 hairline 边宽（border），内联盒间距不享受 px 例外。
// 终审⑧g：0 与 auto 不随根字号缩放（零就是零、auto 是布局分配）——与
// 「字涨盒不涨」无关，放行。终审R4#16：字符串简写按**顶层空白**分段、逐段判
// （括号/占位里的空白不切）——'0 1rem' / '1rem 0' / '0 calc(4rem / 14)' 都放行，
// 混进裸数字的 '1rem 4' 照旧抓。段类型：0/auto、rem（含 `${…}rem` 模板）、
// var(...)、len() 几何 calc(Nrem / 14)。
const ZERO_AUTO_PART = /^(?:0|auto)$/i
const ZERO_NUMBER_PART = /^[+-]?(?:\d*\.?\d+)(?:[eE][+-]?\d+)?%?$/
const isZeroNumberPart = (t) => ZERO_NUMBER_PART.test(t) && Number(t.replace('%', '')) === 0
const splitTopLevelTokens = (text) => {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (/\s/.test(ch) && depth === 0) {
      if (cur) out.push(cur)
      cur = ''
    } else cur += ch
  }
  if (cur) out.push(cur)
  return out
}
const BOX_TOKEN_OK = (t) =>
  ZERO_AUTO_PART.test(t)
  || isZeroNumberPart(t)
  || /^(?:-?(?:\d*\.?\d+)|X)rem$/i.test(t) // rem 段（含 `${n}rem` 模板——已占位成 X）
  || /^var\(.*\)$/.test(t)
  || /^calc\(\s*\d*\.?\d+rem\s*\/\s*14\s*\)$/.test(t)

/** 终审R6#23 + R8#20：值可以是字符串字面量、三元表达式（含括号/左嵌套，两支都验）、
 *  裸数字（只许数值 0，含 0.0）或动态标识符/表达式（`margin: space`——静态判不了
 *  px，不误报）。 */
/** 终审R10#14：识别静态 JS 数字字面量（十进制/科学计数/十六/八/二进制、正负号、
 *  TypeScript `as` 断言）——React 把这些数字都渲染成 px；只有数值 0 系列放行。 */
const staticNumericValue = (raw) => {
  const v = raw.trim()
  if (!v) return null
  const asMatch = /^([\s\S]+?)\s+as\s+[\w$.<>\[\]\s|&,?]+$/.exec(v)
  if (asMatch) return staticNumericValue(asMatch[1])
  if (!/^[+-]?(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d[\d_]*(?:\.\d*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)$/.test(v)) return null
  const clean = v.replace(/_/g, '')
  const neg = clean.startsWith('-')
  const unsigned = clean.replace(/^[+-]/, '')
  let n
  if (/^0[xX]/.test(unsigned)) n = parseInt(unsigned.slice(2), 16)
  else if (/^0[bB]/.test(unsigned)) n = parseInt(unsigned.slice(2), 2)
  else if (/^0[oO]/.test(unsigned)) n = parseInt(unsigned.slice(2), 8)
  else n = Number(unsigned)
  return neg ? -n : n
}

const boxAtomicValueOk = (raw) => {
  let v = stripOuterParens(raw)
  if (!v) return true
  // 裸数字 0 系列（0 / 0.0 / -0）React 原样输出无单位；其他裸数字 → px。
  const num = staticNumericValue(v)
  if (num !== null) return num === 0
  const tri = topLevelTernary(v)
  if (tri) {
    return boxAtomicValueOk(v.slice(tri.qIdx + 1, tri.colonIdx)) && boxAtomicValueOk(v.slice(tri.colonIdx + 1))
  }
  if (v[0] === "'" || v[0] === '"' || v[0] === '`') {
    const close = closingQuote(v, 0)
    if (close !== v.length - 1) return true // 字符串参与的动态表达式（如拼接）：不静态判
    // 模板插值先压成无空格占位（`${depth - 1}rem` 不能被空白切碎）
    const inner = v.slice(1, -1).trim().replace(/\$\{[^}]*\}/g, 'X')
    const tokens = splitTopLevelTokens(inner)
    return tokens.length > 0 && tokens.every(BOX_TOKEN_OK)
  }
  return true
}
const BOX_PROP_VALUE_OK = (value) => boxAtomicValueOk(value)

// 终审R9#10：后缀必须对整组间距属性生效（此前只挂到 gap 分支，marginTop/
// paddingLeft/marginBlockEnd 整类漏检）；终审R9#2：width/height 等盒尺寸也纳入。
const BOX_PROP_SUFFIX = '(?:Top|Right|Bottom|Left|Inline|Block|InlineStart|InlineEnd|BlockStart|BlockEnd)?'
const BOX_PROP_NAMES = `(?:padding|margin|inset|rowGap|columnGap|gap|gridGap|gridRowGap|gridColumnGap|scrollMargin|scrollPadding)${BOX_PROP_SUFFIX}|(?:width|height|minWidth|maxWidth|minHeight|maxHeight|inlineSize|blockSize|minInlineSize|maxInlineSize|minBlockSize|maxBlockSize|flexBasis|top|right|bottom|left|letterSpacing|wordSpacing|textIndent|columnWidth|outlineWidth|outlineOffset|borderRadius|border(?:Top|Right|Bottom|Left|Inline|Block|InlineStart|InlineEnd|BlockStart|BlockEnd)?Width|border(?:TopLeft|TopRight|BottomLeft|BottomRight|StartStart|StartEnd|EndStart|EndEnd)Radius|borderSpacing)`
const BOX_PROP_HEAD = new RegExp(`^(?:['"](${BOX_PROP_NAMES})['"]|(${BOX_PROP_NAMES}))\\s*:`)

/** 读一个盒属性值：到顶层的 `,` 或 `}` 为止（引号/括号/嵌套对象里的逗号不切）。
 *  终审R6#23：`gap: 'var(--radius, 9px)'` 的逗号在字符串里，不能被截断。 */
const readBoxValue = (text, start) => {
  let paren = 0
  let bracket = 0
  let brace = 0
  let quote = null
  let j = start
  for (; j < text.length; j++) {
    const ch = text[j]
    if (quote) {
      if (ch === '\\') j++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (looksLikeQuoteStart(text, j)) quote = ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace++
    else if (ch === '}') {
      if (paren === 0 && bracket === 0 && brace === 0) break
      brace = Math.max(0, brace - 1)
    } else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) break
  }
  return { value: text.slice(start, j).trim(), end: j }
}

/** 终审R8#23：只认 JSX 属性 `style={...}`——跳过 `const/let/var style = {` 与
 *  `obj.style = {` 这类普通对象赋值（它们不是内联样式）。返回 `{` 的下标。 */
/** 终审R11#17：行级规则只认代码文本——跳过 JSX 文本与 JS/CSS 字符串里的假匹配。 */
const hasLineCodeMatch = (line, regex, allowQuotedKey = false) => {
  const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g'
  const g = new RegExp(regex.source, flags)
  for (const m of line.matchAll(g)) {
    if (inJsxText(line, m.index)) continue
    if (inStringAt(line, m.index)) {
      const q = line[m.index - 1]
      if (!(allowQuotedKey && (q === "'" || q === '"') && m[0].includes(q))) continue
    }
    return true
  }
  return false
}

const styleOpenBracesIn = (line, from = 0) => {
  const out = []
  for (const m of line.slice(from).matchAll(/\bstyle\s*=\s*\{/g)) {
    const idx = from + m.index
    const prefix = line.slice(0, idx + m[0].length).trim()
    if (/\b(?:const|let|var)\s+style\s*=\s*\{$/.test(prefix)) continue
    if (/\.\s*$/.test(line.slice(0, idx))) continue
    const brace = idx + m[0].length - 1
    if (!inStringAt(line, brace) && !inJsxText(line, brace)) out.push(brace)
  }
  return out
}

/** 扫出 style 表达式里的盒属性（对象键位置 = 前一个有效字符是 `{` 或 `,`）。 */
const scanBoxProps = (text) => {
  const out = []
  let prevSig = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) { i++; continue }
    if (prevSig === '{' || prevSig === ',') {
      const m = BOX_PROP_HEAD.exec(text.slice(i))
      if (m) {
        const colonAt = i + m[0].length
        const { value, end } = readBoxValue(text, colonAt)
        out.push({ raw: text.slice(i, end), name: m[1] ?? m[2], value, nameOffset: i })
        prevSig = text[end] ?? ''
        i = end
        continue
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const close = closingQuote(text, i)
      if (looksLikeQuoteStart(text, i) && close >= 0) {
        prevSig = text[close]
        i = close + 1
        continue
      }
    }
    prevSig = ch
    i++
  }
  return out
}

for (const file of tsFiles) {
  const rel = file.slice(root.length + 1)
  // 终审⑧e：先剥 /* */ 块注释（跨行，复用 stripComments 的状态机），再剥 //
  // 行注释——之后所有 TSX 规则只看代码：注释里的 150ms / var(--x) / style={{
  // 不再喂进门禁（此前块注释里的"旧实现对照"会误报，检查员只剥了行注释）。
  let inBlock = false
  // 终审⑧a + R1#8：style={ … } 是跨行表达式——开块判定放宽到 style={{…}} 与
  // style={cond ? {…} : {…}} 这类表达式挑对象的写法 alike，花括号配平**字符串
  // 感知**（引号内的 { } 不计数，字符串里的 "style={{…}}" 文本不再误当真样式），
  // 引号态跨行由 styleQuote 承接；属性独占一行、开块括号落在行尾都照扫不逃逸。
  let styleDepth = 0
  let styleQuote = null
  // 终审R4#17：style 块整段缓冲——属性名/冒号/值分行（`margin:` ⏎ `4,`）时
  // 逐行正则匹配不到值；整块拼好后统一匹配 BOX_PROPS，报错行按属性名所在
  // chunk 回溯。
  let boxBuf = null
  // 终审R7#21：`style=` 后换行才出现 `{` 的开块状态。
  let stylePending = false
  // 终审R8#17：跨行 JSX 文本状态（独占一行的开标签后跟纯文本行）。
  let jsxTextRun = false
  let jsxTagState = null // 终审R11#14：跨行 JSX 开标签扫描状态
  const boxLineAt = (buf, offset) => {
    let ln = buf.chunks[0]?.line ?? 0
    for (const ch of buf.chunks) if (ch.offset <= offset) ln = ch.line
    return ln
  }
  /** 终审R9#13/#14：从属性值起点读到闭合引号/顶层逗号或 }；style 块整块解析，
   *  每块独立上下文且收口行尾部的新声明照扫。 */
  const readStyleMotionValueEnd = (text, start) => {
    let i = start
    while (i < text.length && /\s/.test(text[i])) i++
    if (i >= text.length) return i
    const q = text[i]
    if (q === "'" || q === '"' || q === '`') {
      const close = closingQuote(text, i)
      return close >= 0 ? close + 1 : text.length
    }
    let depth = 0
    let quote = null
    for (let j = i; j < text.length; j++) {
      const ch = text[j]
      if (quote) {
        if (ch === '\\') j++
        else if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) return j
        depth--
      } else if (depth === 0 && ch === ',') return j
    }
    return text.length
  }
  const checkBoxMotion = (buf) => {
    const text = buf.text
    const names = []
    const pending = []
    const opts = { animationNames: names, deferredInfinite: pending }
    const re = new RegExp(MOTION_PROP_RE.source, 'gi')
    for (;;) {
      const m = re.exec(text)
      if (m === null) break
      if (inStringAt(text, m.index)) continue
      const end = readStyleMotionValueEnd(text, m.index + m[0].length)
      checkMotion(`${rel}:${boxLineAt(buf, m.index) + 1}`, text.slice(m.index, end), opts)
      re.lastIndex = Math.max(end, m.index + m[0].length)
    }
    for (const p of pending) reportInfiniteCount(p.where, p.value, names)
  }
  const flushBox = () => {
    if (!boxBuf) return
    const blockWhere = `${rel}:${(boxBuf.chunks[0]?.line ?? 0) + 1}`
    // 终审R7#16：颜色检查按完整 style 块（跨行三元/多行模板串都看得到值）。
    checkColors(blockWhere, boxBuf.text, null, { jsStyle: true })
    // 跨行 var( 令牌（同行由行扫描负责，这里只补跨行、不重复报）。
    for (const m of boxBuf.text.matchAll(/var\(\s*(--[\w-]+)/gs)) {
      if (!whitelist.has(m[1])) fail(blockWhere, `内联引用 guest 契约外的令牌 var(${m[1]})——白名单从已装 @openchamber/sdk 推导`)
      if (/^--text-/.test(m[1])) fail(blockWhere, `var(--text-*)——字阶令牌不注入 guest`)
    }
    for (const prop of scanBoxProps(boxBuf.text)) {
      if (BOX_PROP_VALUE_OK(prop.value)) continue
      let ln = boxBuf.chunks[0]?.line ?? 0
      for (const ch of boxBuf.chunks) if (ch.offset <= prop.nameOffset) ln = ch.line
      fail(`${rel}:${ln + 1}`, `内联盒属性裸数值（React 渲染成 px，不随根字号缩放；px 字面量同禁）——写 rem 字符串或 calc(Nrem / 14)：${prop.raw.trim()}`)
    }
    checkBoxMotion(boxBuf)
    boxBuf = null
  }
  const srcLines = readFileSync(file, 'utf-8').split('\n')
  const srcCloserAfter = closerAfterFlags(srcLines)
  srcLines.forEach((raw, i) => {
    const where = `${rel}:${i + 1}`
    // 终审R8#17：跨行 JSX 文本里的 /* / // 是字面内容（不是注释），不能被后续
    // 行 JSX 注释里的 */ 配对吞掉中间代码。开标签独占一行时进入文本态，遇到
    // 以 < / { 开头的行结束文本态。
    const rawTrim = raw.trim()
    let jsxTextThisLine = false
    if (jsxTagState) {
      const tag = scanOpeningTagAt(raw, 0, jsxTagState)
      if (tag.end >= 0) {
        jsxTagState = null
        if (!tag.selfClosing) {
          if (tag.rest.trim() !== '') jsxTextThisLine = true
          jsxTextRun = !tag.rest.includes('<')
        } else {
          jsxTextRun = false
        }
      } else {
        jsxTagState = tag.state
      }
    } else {
      if (rawTrim !== '') {
        if (jsxTextRun) {
          if (/^[<{]/.test(rawTrim)) jsxTextRun = false
          else jsxTextThisLine = true
        }
        if (!jsxTextRun && !jsxTextThisLine) {
          const prevRaw = i > 0 ? srcLines[i - 1] : ''
          if (opensJsxTextContinuation(prevRaw) && !/^[<{]/.test(rawTrim)) {
            jsxTextThisLine = true
            jsxTextRun = true
          }
        }
      }
      const tags = findJsxOpeningTags(raw)
      const unclosed = [...tags].reverse().find((t) => t.end < 0)
      if (unclosed) jsxTagState = unclosed.state
      if (opensJsxTextContinuation(raw)) jsxTextRun = true
    }
    // 终审R4#12 + R5#21：块注释与 // 行注释在同一字符串感知状态机里剥——字符串里
    // 的 /*、JSX 文本的孤立 /*（后面无 */）、;// 行注释都不再让 inBlock 吞掉后续行。
    if (opensJsxTextContinuation(raw)) jsxTextRun = true
    const { code: line, inBlock: after } = stripComments(raw, inBlock, { lineComments: true, hasCloserAfter: srcCloserAfter[i], jsxText: jsxTextThisLine })
    inBlock = after
    if (hasLineCodeMatch(line, /\bfontSize['"]?\s*:/, true)) {
      fail(where, `内联 fontSize 禁用（用 guest.css 的令牌类）`)
    }
    if (hasLineCodeMatch(line, /var\(\s*--text-/)) {
      fail(where, `var(--text-*)——字阶令牌不注入 guest`)
    }
    // 评审② + 终审⑧a + R1#8：内联盒属性裸数字禁用。pos = 本轮扫描起点（开块
    // 表达式的 `{`，或续行行首）；闭块之后的属性不属于这个对象，不再扫。
    let pos = styleDepth > 0 ? 0 : -1
    let depth = styleDepth
    let quote = styleQuote
    // 终审R7#21：`style=` 与 `{` 跨行（中间可空行/注释）——等下一行首个 `{`。
    if (pos < 0 && stylePending) {
      const trimmed = line.trimStart()
      if (trimmed === '') {
        // 空白/注释行：继续等开块括号
      } else if (trimmed[0] === '{') {
        const brace = line.length - trimmed.length
        if (!inStringAt(line, brace)) { pos = brace; depth = 0; quote = null; stylePending = false; }
        else stylePending = false
      } else {
        stylePending = false
      }
    }
    if (pos < 0 && !stylePending) {
      const opens = styleOpenBracesIn(line)
      if (opens.length > 0) {
        pos = opens[0]
        depth = 0
        quote = null
       
      }
      if (pos < 0) {
        const trimmedEnd = line.trimEnd()
        const pending = /\bstyle\s*=\s*$/.exec(trimmedEnd)
        if (
          pending
          && !/\b(?:const|let|var)\s+style\s*=\s*$/.test(trimmedEnd)
          && !/\.\s*style\s*=\s*$/.test(trimmedEnd)
          && !inStringAt(line, pending.index)
        ) {
          stylePending = true
        }
      }
    }
    while (pos >= 0 && pos < line.length) {
      const spanStart = pos
      let closeAt = -1
      for (let ci = pos; ci < line.length; ci++) {
        const ch = line[ci]
        if (quote) {
          if (ch === '\\') ci++
          else if (ch === quote) quote = null
          continue
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          // 只认本行能闭合且不是文本撇号的引号（It's 不是引号态）
          if (looksLikeQuoteStart(line, ci)) quote = ch
          continue
        }
        if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          if (depth === 0) { closeAt = ci; break }
        }
      }
      const end = closeAt >= 0 ? closeAt : line.length
      const spanText = line.slice(spanStart, end)
      if (!boxBuf) boxBuf = { text: ' ', chunks: [] }
      boxBuf.chunks.push({ line: i, offset: boxBuf.text.length })
      boxBuf.text += spanText + '\n'
      if (closeAt >= 0) {
        flushBox()
        styleDepth = 0
        styleQuote = null
        quote = null
        // 同一行闭块后还有下一枚 style={（一行两枚内联样式的写法）→ 继续扫。
        pos = -1
        const nextOpens = styleOpenBracesIn(line, closeAt + 1)
        if (nextOpens.length > 0) {
          pos = nextOpens[0]
          depth = 0
         
        }
      } else {
        // 行尽而块未闭：深度与引号态带到下一行。
        styleDepth = depth
        styleQuote = quote
        pos = -1
      }
    }
    // 评审⑫b：内联 var() 必须在白名单——与 CSS 规则 1 同一集合；契约外令牌在
    // 内联里引用同样是"fallback 永远生效"的假令牌化。
    for (const m of line.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (inStringAt(line, m.index) || inJsxText(line, m.index)) continue
      if (!whitelist.has(m[1])) {
        fail(where, `内联引用 guest 契约外的令牌 var(${m[1]})——白名单从已装 @openchamber/sdk 推导`)
      }
    }
  })
  flushBox()
}

if (failed) {
  console.error(`\n样式令牌门禁 v2：${failed} 处违规`)
  process.exit(1)
}
console.log(`样式令牌门禁 v2：通过（白名单 ${whitelist.size} 个令牌，来源 @openchamber/sdk@${JSON.parse(readFileSync(join(extRoot, 'node_modules', '@openchamber', 'sdk', 'package.json'), 'utf-8')).version}）`)
