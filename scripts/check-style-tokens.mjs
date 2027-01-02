#!/usr/bin/env node
/**
 * Style token gate v2 (re-anchored): guest-side visuals follow the host
 * contract 100%, and this repo keeps no second copy of the contract — the
 * whitelist is derived at runtime from the installed @openchamber/sdk dist
 * artifacts, so bumping the host devDependency updates the gate
 * automatically.
 *
 * Derivation sources (extensions/ocrc/node_modules/@openchamber/sdk):
 *   dist/ui/theme.js        TOKEN_VARS + SYNTAX_TOKEN_VARS — the 27 semantic
 *                           tokens applyHostReady writes into the guest root
 *                           × (host name + --oc-* alias) + 8 syntax tokens × 2
 *   dist/ui/style.js        OC_ALIAS host-name keys + the --oc-sdk-* internal
 *                           vars of GUEST_UI_LOOK_CSS
 *   dist/scrollbar-style.js --oc-scrollbar-* (guest scrollbars)
 *
 * Rules (line by line, comments ignored):
 *   1. var(--x) referencing anything outside the whitelist (∪ this file's
 *      own additions) → fail. guest has no --text-*, --font-weight-*,
 *      --border, --foreground, --muted-foreground, --background,
 *      --radius-sm/md/xl, --oc-motion-* — referencing them only means the
 *      fallback always wins (2.11.0 removed even the --font-weight-normal
 *      name). --text-* additionally gets an explicit ban with a more direct
 *      error message.
 *   2. Colors (hex / rgb(a) / hsl(a) / oklch / color-mix etc. + named
 *      colors) are only allowed as fallbacks of whitelisted tokens, and the
 *      fallback value must equal the default light theme value.
 *      A fallback is a single value and cannot serve both themes — fixed to
 *      light: on the normal path tokens get their real values injected by
 *      the host, and the fallback only applies when detached from the host.
 *      The LIGHT table is the only place in this file with hardcoded colors:
 *      the SDK npm package ships no theme JSON (verified by grep over dist/
 *      — no openchamber-light or status-color hex), and the real values come
 *      from the host THEME/themes/openchamber-light.json (error #b7493f /
 *      warning #886914 / success #517734 / info #2c6ebd).
 *      transparent / currentColor / inherit keywords do not count as colors.
 *   3. Font sizes must be rem-relative (1rem = guest root font size = host UI
 *      font size, follows host scaling) or len() geometry (calc(Nrem / 14),
 *      same form as the SDK style.js len(): with the default 14px root it
 *      equals Npx). px font sizes are banned, so are --text-*. guest.css's
 *      own minimum font size is len(12)=12px (the SDK kit itself has a
 *      separate 11px badge size).
 *   4. px literals in spacing/box sizes are banned (boxes must grow with the
 *      host font size, preventing "text grows, box doesn't" overflow):
 *      always calc(Nrem / 14) or rem. Two exemptions — hairline (border line
 *      widths ≤1px, same as host/kit, does not scale) and radius offsets of
 *      calc(var(--radius…) ± Npx) (same form as kit
 *      controlRadius/smallRadius); px inside @media viewport conditions is
 *      an assertion, not a box.
 *   5. Durations/easings use the constant table (the host motion fingerprint;
 *      see MOTION_TABLE, mirrored with docs/motion-design.md v2):
 *      150ms ease-out (control states) / 150ms ease-in-out (same value as
 *      --transition-fast) / 150ms cubic-bezier(.4,0,.2,1) (Tailwind default
 *      curve, same tier as the oc-in entrance) / 120ms ease-out (kit list-row
 *      tier, icon crossfade) / 0.2s ease-out (kit progress-bar tier, log
 *      block height transition — the only layout-type exception) /
 *      251ms linear() spring or cubic-bezier(.26,.2,.13,1) (overlay in, the
 *      latter the iOS fallback) / 110ms ease-in (overlay out) / 280ms, 294ms
 *      cubic-bezier(.22,1,.36,1) or linear() (layout morph).
 *      Off-table literals → fail; new entries must first anchor to an
 *      observed host animation.
 *   6. TSX: inline fontSize is banned (existing rule); inline --text-*
 *      references are banned too.
 *
 * Attached invariant: panel/guest.css and status/guest.css are staged copies
 * produced by stage-dist.mjs from src/shared/guest.css and must be
 * byte-identical to the source — a source change without re-running staging
 * is caught here.
 *
 * Only the ocrc extension's guest side is scanned.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const extRoot = join(root, 'extensions', 'ocrc')
const sdk = (rel) => join(extRoot, 'node_modules', '@openchamber', 'sdk', rel)

/* ── Whitelist: derived from SDK dist artifacts ──────────────────────────── */

const readSdk = (rel) => {
  const file = sdk(rel)
  if (!existsSync(file)) {
    console.error(`✗ ${rel} not found in the installed @openchamber/sdk — run npm install first (the gate v2 whitelist is derived from SDK artifacts, not hardcoded)`)
    process.exit(2)
  }
  return readFileSync(file, 'utf-8')
}

const whitelist = new Set()
const collect = (text, regex) => {
  for (const m of text.matchAll(regex)) whitelist.add(m[1])
}

// Everything applyHostReady writes into the guest (--oc-* aliases + host
// names + both syntax-color name sets). SYNTAX_TOKEN_VARS entries are
// triples ['--oc-syntax-keyword', '--syntax-keyword', …]; an older regex
// only collected the first array element, so the 8 host-name --syntax-*
// tokens were missed as "out-of-contract". Collect **all** quoted --token
// names in theme.js directly (both TOKEN_VARS columns + all SYNTAX columns).
collect(readSdk('dist/ui/theme.js'), /'(--[a-z0-9-]+)'/g)
// OC_ALIAS keys = host token names the kit resolves
const styleJs = readSdk('dist/ui/style.js')
const aliasBlock = /const OC_ALIAS = \{([\s\S]*?)\}/.exec(styleJs)?.[1] ?? ''
collect(aliasBlock, /'([a-z0-9-]+)'\s*:/g)
for (const name of aliasBlock.matchAll(/'([a-z0-9-]+)'\s*:/g)) whitelist.add(`--oc-${name[1]}`)
// kit-internal vars (GUEST_UI_LOOK_CSS / data-tone scope) and guest scrollbars
collect(styleJs, /(--oc-sdk-[a-z0-9-]+)/g)
collect(readSdk('dist/scrollbar-style.js'), /(--oc-scrollbar-[a-z0-9-]+)/g)

if (whitelist.size < 50) {
  console.error(`✗ Only ${whitelist.size} tokens derived from SDK dist — the artifact structure changed; check the theme.js/style.js parsing rules`)
  process.exit(2)
}

/* ── Default light theme values (the only hardcoded place; the SDK package ships no theme JSON — see the file header) ── */

const LIGHT_FALLBACK = {
  '--status-error': '#b7493f',
  '--status-warning': '#886914',
  '--status-success': '#517734',
  '--status-info': '#2c6ebd',
}

/* ── Modal scrim (this file's own additions, second table) ─────────────────
 * The modal overlay is a translucent black scrim paired with a subtle 2px
 * backdrop blur (`backdrop-filter: blur(calc(2rem / 14))`). This is the one
 * sanctioned exception to rule 2: a scrim must be dark in BOTH themes to lift
 * the dialog off the page (a surface token at partial opacity only works for
 * one theme — the 0.27.1 attempt proved exactly that), while 32% opacity plus
 * blur separates the elevated dialog cleanly without crushing the backdrop.
 * Only this exact normalized literal is allowed. */
const MODAL_SCRIM = 'rgba(0, 0, 0, 0.32)'
const normalizeColorText = (s) => s.replace(/\s+/g, '').toLowerCase()

/* ── Duration/easing constant table (off-table → fail) ──────────────────── */

const MOTION_TABLE = {
  // Control states (host style.ts:217,237,249,268-271,280 = 150ms
  // ease-out/ease-in-out; the Tailwind default curve =
  // cubic-bezier(.4,0,.2,1) is part of the host fingerprint). The oc-in
  // entrance (fade+rise of nested cards/banners/confirm blocks/chips) uses
  // this tier too.
  '150ms': ['ease-out', 'ease-in-out', 'cubic-bezier(0.4, 0, 0.2, 1)'],
  // Icon crossfade (three-state icon swap on stage rows): kit list-row tier, host style.ts:290.
  '120ms': ['ease-out'],
  // Log block height transition 0.2s (=200ms, kit progress-bar transform
  // tier, host style.ts:187). The only layout-type animation anywhere
  // (grid 0fr↔1fr); motion-design v2 budgets a frame slot for it —
  // "log block expand height transition .2s".
  '0.2s': ['ease-out'],
  '251ms': ['spring', 'cubic-bezier(0.26, 0.2, 0.13, 1)'],
  '110ms': ['ease-in'],
  '280ms': ['cubic-bezier(0.22, 1, 0.36, 1)', 'spring'],
  '294ms': ['cubic-bezier(0.22, 1, 0.36, 1)', 'spring'],
  // Skeleton shimmer ("slow and steady, left to right"): looping ambient
  // animation uses linear. The host anchor is only an order-of-magnitude
  // reference — the only seconds-scale linear loop in the host animation
  // inventory is oc-toast-countdown var(--oc-toast-duration,4s); the
  // host's own Skeleton component has no animation (KIT/skeleton.tsx has
  // no pulse), so 1.4s is not a read-out value but a slow tier chosen for
  // the "slow and steady" speed. Admission rule: shimmer runs slowly,
  // left → right.
  '1.4s': ['linear'],
}
const normalizeEase = (e) => e
  .replace(/\s+/g, ' ')
  .replace(/, /g, ',')
  .trim()
  .toLowerCase()
  // `.4` and `0.4` are the same curve — docs/header comments use the
  // leading-zero-omitted form (cubic-bezier(.4,0,.2,1)) while the table
  // stores the zero-padded form; without normalization, literals written
  // as documented would be rejected.
  .replace(/(^|[\s,(])\.(\d)/g, (_, pre, d) => `${pre}0.${d}`)
// All easings in the table (any tier, normalized) — timing-function-type
// sub-properties have no duration slot and do not participate in the
// duration↔easing pairing, but the easing **literal itself** must still
// come from the constant table (rule 5: "off-table literal → fail";
// previously a transition-timing-function / animationTimingFunction with
// an off-table easing escaped the gate unchecked).
const TABLE_EASES = new Set(Object.values(MOTION_TABLE).flat().map(normalizeEase))

/* ── Named colors (CSS named palette; transparent/currentColor keywords don't count) ────── */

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
// Keywords absent from the table (transparent / currentColor / inherit …) simply don't match → allowed.
const COLOR_FUNC = /\b(?:rgba?|hsla?|oklcha?|oklab|lab|lch|hwb|color|color-mix)\s*\(/i
const HEX = /#[0-9a-fA-F]{3,8}(?![\w-])/g
const NAMED = /(?<![-\w])([a-zA-Z]+)(?![\w-])/g

/** Extract the fallbacks of `var(--token, fallback)` (paren-balanced, same line only; with in-line positions). */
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

/** Split on top-level commas (commas inside parens don't split) — used to judge the infinite exemption per animation item. */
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

/** Strip comments line by line (incl. multi-line /* … *\​/ blocks), returning {code, inBlock}. */
/** From text[i] (a quote), find the index of the closing quote on this line; -1 if none.
 *  Only quotes closable on this line count as string starts — an apostrophe
 *  in JSX text (Don't) is not a string and must not swallow the rest of the
 *  line's style/comment recognition. */
const closingQuote = (text, i) => {
  const q = text[i]
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j++
    else if (text[j] === q) return j
  }
  return -1
}

/** Decide whether position gt is the closing `>` of a JSX tag (not the arrow
 *  `=>`, comparison `>=`, generic `Array<string>`, or a self-closing tag —
 *  the boundary after a self-closing tag into plain JS code / JSX text is
 *  unreliable). Same line only; enough for the gate's line-by-line scan. */
const isJsxTagCloseAt = (text, gt) => {
  if (gt <= 0 || text[gt + 1] === '=' || text[gt - 1] === '=' || text[gt - 1] === '-' || text[gt - 1] === '/') return false
  const lt = text.lastIndexOf('<', gt - 1)
  if (lt < 0) return false
  const inside = text.slice(lt + 1, gt)
  if (!/^(?:\/)?[A-Za-z][\w.-]*(?:\s|\/|$)/.test(inside) && inside !== '' && !/^\/\s*$/.test(inside)) return false
  if (!inside.startsWith('/') && lt > 0 && /[\w$]/.test(text[lt - 1])) return false
  return true
}

/** Whether a position falls in JSX text — after the `>` of a JSX open/close
 *  tag on the same line, with no `<` in between (which would enter the next
 *  tag) and no unclosed JS expression `{`. `<p>use /* here` (open tag and
 *  text on the same line) matches too: `/*` / `//` in JSX text is literal
 *  content, not a comment; a `{` in a JSX comment expression keeps brace
 *  depth > 0, so it is still treated as a code comment. */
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

/** Scan a JSX opening tag (`<Tag ...>`/`<>`); supports multi-line state.
 *  Returns end (index of `>`, -1 = still open across lines), selfClosing,
 *  rest (text after `>`) and the continuation-line state. */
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

/** Whether the current line ends with an open JSX text continuation — after an
 *  opening tag (including `<>` and a `<p>` after code) only text or nothing
 *  follows, with no self-closing/closing/further child tag; the next line is
 *  handled as JSX text. */
const opensJsxTextContinuation = (raw) => {
  const tags = findJsxOpeningTags(raw)
  for (let k = tags.length - 1; k >= 0; k--) {
    const t = tags[k]
    if (t.end < 0 || t.selfClosing) continue
    if (!t.rest.includes('<')) return true
  }
  return false
}


/** A quote only counts as a string start if it looks like a JS string
 *  literal — one right after a word character is a text apostrophe/number
 *  suffix (It's / Don't / 5"); a lone quote in JSX text (Send 'em /
 *  'unclosed) paired with a later quote on the line would swallow a whole
 *  style value. */
const looksLikeQuoteStart = (text, i) => {
  const q = text[i]
  if (q !== "'" && q !== '"' && q !== '`') return false
  if (i > 0 && /[\w$]/.test(text[i - 1])) return false
  if (inJsxText(text, i)) return false
  return closingQuote(text, i) >= 0
}

/** Strip comments line by line (incl. multi-line block comments), returning
 *  {code, inBlock}. Block-comment openers inside string literals and // do
 *  not count as comments (quotes are only recognized when closable on this
 *  line — JSX text apostrophes don't swallow the rest); `lineComments`
 *  strips TSX // line comments in the same state machine (instead of running
 *  the block-comment machine first: `// note /* …` no longer carries inBlock
 *  into all later lines). CSS does not pass lineComments (the // in
 *  url(https://…) is a value, not a comment). hasCloserAfter = whether any
 *  later line still holds a block-comment closer — when this line has no
 *  same-line-closable block-comment opener and no closer follows, that is
 *  plain JSX text (e.g. `use /* here`), kept literally, never carrying
 *  inBlock into all later lines. */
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
      // An apostrophe (It's) is not a string opener and doesn't swallow the pairing of later quotes
      out += ch
      if (looksLikeQuoteStart(line, i)) quote = ch
      i++
      continue
    }
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2)
      if (end >= 0) { i = end + 2; continue }
      // `/*` in JSX text is literal content — even with a `*/` on a later line
      // it does not open a block state (`<p>a: /* here</p>` no longer
      // swallows a later style={{ margin: 5 }}).
      if (jsxText || inJsxText(line, i)) { out += '/*'; i += 2; continue }
      // In CSS, `1rem/* note` (preceded by a word character) is also a legal
      // block-comment opener — the comment check no longer requires leading
      // punctuation; kept literally only when no closer follows.
      if (!hasCloserAfter) { out += '/*'; i += 2; continue }
      return { code: out, inBlock: true }
    }
    // In TSX code, // is a line comment (`const q = 1// note` is caught too),
    // but `Path // root` in JSX text is literal content and does not truncate
    // later style on the line.
    if (lineComments && ch === '/' && line[i + 1] === '/') {
      if (jsxText || inJsxText(line, i)) { out += '//'; i += 2; continue }
      break
    }
    out += ch
    i++
  }
  return { code: out, inBlock: false }
}

/** Whether a block-comment closer appears after each line (exclusive of it) — the hasCloserAfter input for stripComments. */
const closerAfterFlags = (lines) => {
  let seen = false
  const out = new Array(lines.length).fill(false)
  for (let i = lines.length - 1; i >= 0; i--) {
    out[i] = seen
    if (lines[i].includes('*/')) seen = true
  }
  return out
}

// Whether a position is inside a string literal (quote-state scan from the
// line start, escape-aware; multi-line template strings are not covered —
// guest panel code has none, and the style scanner's own cross-line quote
// state is handled by styleQuote). Text like "style={{ gap: 4 }}" inside a
// string is no longer mistaken for real styling. Quotes must close on this
// line and not be text apostrophes — `Don't` / `It's` won't make the rest
// of the line's style be skipped as string content.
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

/** Color scans only cover property-value segments (after the colon up to
 *  ; / } / {; colons inside parens/strings don't count) — CSS selectors
 *  `.red` / `.white` / `.tan` are class names, not named colors. Returns a
 *  [start, end) range. */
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

/** Color scans must skip non-color literals — CSS quoted strings
 *  (content:"blue", "#abc") and url(...) arguments (fill:url(#fff)) are not
 *  color values; quoted strings in TSX inline style are JS values
 *  (color:'#ff0000' is still checked), but url(...) arguments are skipped
 *  there too. */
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

/** Rule 2 (shared helper): colors are only allowed as fallbacks of whitelisted
 *  tokens, with the value = default light theme value — CSS lines and TSX
 *  inline are checked **the same way** (the v2 rewrite once leaked this rule
 *  into the guest.css-only block, letting the whole class of TSX bare hex /
 *  named colors / color functions escape the gate — violation classes v1
 *  caught were silently allowed).
 *  `carry` = a multi-line var( fallback segment (held and passed in by the
 *  CSS per-line loop; TSX inline passes null since each declaration is one
 *  line): hex inside an unclosed segment is deferred to the closing line and
 *  validated as a whole fallback, so a legal hex landing on a continuation
 *  line is no longer misreported as bare hex. NAMED/COLOR_FUNC keep the
 *  same-line scope (not scanned inside multi-line fallback segments, avoiding
 *  false hits on unclosed spans; a wrapped named color is an edge case
 *  honestly not covered). */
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
    // Closing: validate the whole segment as the fallback — token is the
    // first --token in buf (re-parsing skipped when known at creation), the
    // value is everything after the first comma. Only when the fallback
    // contains a **color-class literal** (hex / named color / color
    // function) is rule 2 applied — non-color fallbacks like transparent /
    // 9px / ui-monospace, monospace / inherit are no longer misreported as
    // contract-violating hex fallbacks.
    const token = carry.token ?? /(--[\w-]+)/.exec(carry.buf)?.[1] ?? null
    const comma = carry.buf.indexOf(',')
    const valueRaw = comma >= 0 ? carry.buf.slice(comma + 1).trim() : ''
    // Token name on a continuation line (the opening line only had `var(`),
    // unseen by rule 1's in-line scan — catch it here.
    if (!carry.tokenChecked && token !== null && !whitelist.has(token)) {
      fail(where, `token outside the guest contract: var(${token}) — the whitelist is derived from the installed @openchamber/sdk (multi-line var(, token on the continuation line)`)
    }
    if (valueRaw) {
      if (COLOR_FUNC.test(valueRaw)) {
        fail(where, 'color function (rgb/oklch/color-mix…) — colors are only allowed as fallbacks of whitelisted tokens, with the value = default light theme value')
      }
      let namedHit = false
      for (const nm of valueRaw.matchAll(NAMED)) {
        if (NAMED_COLORS.has(nm[1].toLowerCase())) { namedHit = true; break }
      }
      const hexHit = /#[0-9a-fA-F]{3,8}(?![\w-])/.test(valueRaw)
      if ((hexHit || namedHit) && (token === null || !whitelist.has(token) || valueRaw.toLowerCase() !== (LIGHT_FALLBACK[token] ?? '').toLowerCase())) {
        fail(where, `hex fallback violates the contract — only LIGHT-table tokens (--status-*) are allowed, with the value equal to the default light theme (multi-line fallback, closed on this line): ${carry.buf.trim().slice(0, 60)}`)
      }
    }
    // Content after ')' on the closing line keeps being scanned as a normal
    // line — previously return null missed any later bare hex / named color /
    // color function / second bad fallback on the same line.
    code = code.slice(closeIdx + 1)
    carry = null
    afterCarry = true
  }
  // Unclosed var( segment opened on this line — hex inside it is deferred to
  // the closing line and validated as a whole fallback (previously the
  // same-line balancing of varFallbacks truncated `#b7493f` to `#b7493` and
  // misreported it on the spot).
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
  // After a carry closes, the text after ')' may still be inside the same
  // property value (comma continuation, `var(...), #ff0000`) — with no new
  // colon, the rest up to the top-level ; / } must still be treated as a
  // value segment.
  const continuationRanges = afterCarry ? valueRangeFromStart(code, opts.defaultProp ?? '') : []
  const hexRanges = valueRanges(code, opts)
  hexRanges.push(...continuationRanges)
  const blockedRanges = colorBlockedRanges(code, opts)
  for (const m of code.matchAll(HEX)) {
    if (openVarAt >= 0 && m.index >= openVarAt) continue // unclosed var( segment from the opening line — deferred to the closing line
    if (!inValueRanges(hexRanges, m.index)) continue // #xxx in selectors/class names is not a color value
    if (inValueRanges(blockedRanges, m.index)) continue // #xxx inside strings/url(...) is not a color
    const hexRange = rangeAt(hexRanges, m.index)
    if (hexRange && !isColorProp(hexRange[2])) continue // #xxx in non-color properties is not a color
    // The acceptance decision is bound to the fallback span **containing
    // this hex** — previously "some legal fallback exists on the line" let
    // another bare hex on the same line slip through.
    const span = varFallbacks(code).find((s) => m.index >= s.start && m.index < s.end)
    if (!span) {
      fail(where, `bare hex color — only allowed as a whitelisted token's fallback (value = default light theme value): ${m[0]}`)
    } else if (!whitelist.has(span.token) || span.fallback.trim().toLowerCase() !== (LIGHT_FALLBACK[span.token] ?? '').toLowerCase()) {
      fail(where, `hex fallback violates the contract — only LIGHT-table tokens (--status-*) are allowed, with the value equal to the default light theme: ${m[0]}`)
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
    // Sanctioned modal scrim (MODAL_SCRIM table): exact normalized literal
    // only — anything else is still a violation.
    const open = namedCode.indexOf('(', m.index)
    let depth = 1
    let end = open + 1
    while (end < namedCode.length && depth > 0) {
      if (namedCode[end] === '(') depth++
      else if (namedCode[end] === ')') depth--
      end++
    }
    if (normalizeColorText(namedCode.slice(m.index, end)) === normalizeColorText(MODAL_SCRIM)) continue
    colorFuncHit = true
    break
  }
  if (colorFuncHit) {
    fail(where, `color function (rgb/oklch/color-mix…) — colors are only allowed as fallbacks of whitelisted tokens, with the value = default light theme value`)
  }
  const namedFallbacks = varFallbacks(namedCode)
  for (const m of namedCode.matchAll(NAMED)) {
    if (!inValueRanges(namedRanges, m.index)) continue // `.red` selectors are not color values
    if (inValueRanges(blockedRanges, m.index)) continue // strings like content:"blue" are not colors
    const range = rangeAt(namedRanges, m.index)
    if (range && !isColorProp(range[2])) continue // font-family / grid-area / content are not color properties
    const name = m[1].toLowerCase()
    if (!NAMED_COLORS.has(name)) continue
    const fb = namedFallbacks.find((f) => f.fallback.toLowerCase().includes(name))
    if (!fb) {
      // named color outside a var() fallback → bare color
      fail(where, `bare named color ${m[1]} — colors are only allowed as whitelisted tokens' fallbacks (transparent/currentColor and similar keywords are exempt)`)
    } else if (!LIGHT_FALLBACK[fb.token] || fb.fallback.trim().toLowerCase() !== LIGHT_FALLBACK[fb.token]) {
      fail(where, `named color fallback ${m[1]} — only --status-* tokens with their default light theme values (${JSON.stringify(LIGHT_FALLBACK)})`)
    }
  }
  if (openVarAt >= 0) {
    // Unclosed var( carried to the next line; depth and start position were probed above.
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

/* ── Scan targets ────────────────────────────────────────────────────────── */

const cssFiles = [join(extRoot, 'src/shared/guest.css')]
const stagedCopies = ['panel/guest.css', 'status/guest.css'].map((rel) => join(extRoot, rel))
const tsFiles = ['panel', 'status', 'shared'].flatMap((dir) => {
  const d = join(extRoot, 'src', dir)
  try {
    // hex in test files is an assertion, not styling — skip *.test.*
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

/* Staged copies must be byte-identical to the source (the invariant maintained by stage-dist.mjs) */
const source = readFileSync(cssFiles[0], 'utf-8')
for (const copy of stagedCopies) {
  if (!existsSync(copy)) {
    fail(copy.slice(root.length + 1), 'missing staged copy — run npm run build (or node scripts/stage-dist.mjs)')
    continue
  }
  if (readFileSync(copy, 'utf-8') !== source) {
    fail(copy.slice(root.length + 1), `drifted from src/shared/guest.css — rerun npm run build to sync`)
  }
}

/* ── Duration/easing table validation (shared by CSS and TSX inline) ─────── */

/** Parse transition/animation declarations one by one (longhand and TSX
 *  camelCase included) — multiple declarations on one line are no longer
 *  merged into one block (the first shorthand's duration can't pair with a
 *  later transition-timing-function's ease-out), and non-style TSX
 *  attributes (title="ease-out") no longer feed the easing table/pairing. */
const MOTION_PROP_RE = /(?<![-\w])(['"]?)((?:(?:-(?:webkit|moz|ms|o)-)|(?:(?:webkit|moz|ms|o)))?(transition(?:-[a-z-]+|[A-Z][A-Za-z]*)?|animation(?:-[a-z-]+|[A-Z][A-Za-z]*)?))\1\s*:/gi

/** Read a declaration value from its start to the end: quoted values read to the closing quote, bare values to the top-level ; or }. */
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
/** The animation name in an animation shorthand (first token that is not a duration/easing/keyword). */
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
const INFINITE_FAIL = 'infinite is only allowed for oc-shimmer (skeleton shimmer) — anchor new looping animations to the host motion fingerprint first and update this invariant'
/** Judge longhand animation-iteration-count by list semantics: a shorter
 *  list cycles up to the longest animation-name list; report if any
 *  infinite item maps to a name other than oc-shimmer. */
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

/** Strip outer parens only when the whole expression is wrapped in one pair (`(a) + (b)` is untouched). */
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

/** Find the top-level ternary ? and its paired : (not inside parens/quotes; ?. / ?? are not ternaries; ternaries may nest). */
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

/** Split a motion value into its ternary branches by top-level ?/: (outer
 *  parens stripped too); each branch is validated on its own for infinite /
 *  duration / easing pairing instead of treating the whole ternary string
 *  as one value. */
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
  // The longhand animation-iteration-count infinite exemption is decided by
  // both the animation-name list and names from shorthands; multi-line
  // declarations get the surrounding rule/style block context from the caller.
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
    // The easing literal itself must come from the constant table (checked on shorthands and timing-function sub-properties alike).
    const eases = branches.flatMap((b) => easeMatchesOf(b))
    eases.forEach((e) => {
      const norm = normalizeEase(e)
      if (!TABLE_EASES.has(norm) && !(norm.startsWith('linear(') && TABLE_EASES.has('spring'))) {
        fail(where, `easing ${e} is not in the constant table — anchor off-table literals to the host motion fingerprint first`)
      }
    })
    if (isMotionShorthand(prop)) {
      // Split items on top-level commas and validate ternary branches one by
      // one; each item pairs only within its own declaration branch.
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
              fail(where, `duration ${d} is not in the constant table (${Object.keys(MOTION_TABLE).join(' / ')}) — anchor new values to the host motion fingerprint first`)
              continue
            }
            const ok = allowed.some((a) =>
              a === 'spring' ? itemIsSpring : itemEases.some((e) => e === normalizeEase(a)),
            )
            if (!ok) fail(where, `easing for ${d} is not in the table; allowed: ${allowed.join(' | ')}`)
          }
          if (itemEases.length === 0) {
            fail(where, `duration without easing (the implicit ease is not in the table) — write the value in full from the constant table`)
          }
        }
      }
    } else {
      const durs = branches.flatMap((b) => durationMatchesOf(b))
      for (const d of durs) {
        if (!MOTION_TABLE[normalizeDuration(d)]) {
          fail(where, `duration ${d} is not in the constant table (${Object.keys(MOTION_TABLE).join(' / ')}) — anchor new values to the host motion fingerprint first`)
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

/** CSS line scan — the next block brace (not inside strings). */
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

/** From start, find the ; or } that ends a top-level declaration (not inside parens/strings). */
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

/* ── Rule 3 font-size value validation (shared by CSS per-line and cross-line carry) ─────── */

const FONT_SIZE_OK = /^(?:\d*\.?\d+rem|calc\(\s*\d*\.?\d+rem\s*\/\s*14\s*\))$/
/* Resource-Monitor density-tier px whitelist (the panel's density baseline):
 * the whole panel type scale follows the Resource-Monitor style — absolute
 * px, not host font-size tokens (baseline 12px/1.4, card/region titles 13px,
 * notes/footnotes/chips 11px, rows/buttons 12px; dialog titles use the
 * proportional `calc(15rem / 14)` accepted by FONT_SIZE_OK above). Only the
 * three tiers the panel actually uses are allowed here; anything outside the
 * whitelist is rejected. The rationale and the per-element mapping live in
 * docs/design/panel-tokens-2026-10-24.md. */
const RM_FONT_PX = new Set(['11px', '12px', '13px'])
const checkFontSizeValue = (where, raw) => {
  const v = raw.trim()
  if (!FONT_SIZE_OK.test(v) && !RM_FONT_PX.has(v.toLowerCase())) {
    fail(where, `font-size violates the contract (relative rem, calc(Nrem/14), or the RM density-tier px whitelist 11/12/13; baseline in docs/design/panel-tokens-2026-10-24.md): ${v}`)
  }
}
/** Multiple font-size declarations per line / across lines; property names
 *  are case-insensitive and whitespace before the colon is allowed. Each
 *  value is read one by one (quote/paren aware, up to the top-level ; or
 *  }); an unclosed declaration is left to the next line (the error lands on
 *  the declaration's starting line). */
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

/** Find the last declaration colon on the line not yet closed by ; / } / {
 *  (colons inside parens/quotes don't count; a { after a selector
 *  pseudo-class clears it). Used for the CSS cross-line value color carry. */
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
    // A pseudo-class colon (depth 0) is not a declaration colon.
    if (ch === ':' && paren === 0 && depth > 0) {
      last = { index: i, depth, prop: propBeforeColon(code, i) }
      continue
    }
    if (paren === 0 && ch === ';') last = null
  }
  return last
}

const maskPx = (text) => text.replace(/-?\d*\.?\d+px/gi, '()')
/** Multiple @media on one line each exempt their prelude up to its `{`; a
 *  prelude spanning lines is carried by inMedia. px inside the block after {
 *  is checked as usual. */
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
/** Whether the line ends with an unclosed var( — such multi-line fallbacks keep using the varCarry path. */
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

/* ── CSS rules ───────────────────────────────────────────────────────────── */

{
  let inBlock = false
  let inMedia = false // a multi-line @media prelude is in progress (ends at the block's {)
  let cssBraceDepth = 0 // rule-block depth (tells pseudo-class colons from declaration colons)
  let varCarry = null // multi-line var( fallback segment (held/returned by checkColors)
  let colorCarry = null // color context of a multi-line plain declaration value (wrapped color:/gradient()
  let motionCarry = null // multi-line transition/animation declaration (closed by ; or })
  const newCssMotionCtx = () => ({ names: [], pending: [] })
  let cssMotionCtx = newCssMotionCtx() // animation-name/infinite context isolated per rule block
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
  let fontCarry = null // multi-line font-size declaration (name on one line, value continues)
  let radiusCarry = false // px exemption for a multi-line var(--radius, fallback)
  const lines = source.split('\n')
  const closerAfter = closerAfterFlags(lines)
  lines.forEach((raw, i) => {
    const where = `extensions/ocrc/src/shared/guest.css:${i + 1}`
    const { code, inBlock: after } = stripComments(raw, inBlock, { hasCloserAfter: closerAfter[i] })
    inBlock = after
    const depthAtStart = cssBraceDepth

    // Rule 1: var() references outside the whitelist
    for (const m of code.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const name = m[1]
      if (!whitelist.has(name)) {
        fail(where, `token outside the guest contract: var(${name}) — the whitelist is derived from the installed @openchamber/sdk (the token doesn't exist in guest, so the fallback always wins)`)
      }
    }
    // Rule 1b: explicit ban on --text-* (not in the injection list; font sizes use rem/len())
    if (/var\(\s*--text-/.test(code)) {
      fail(where, `var(--text-*) — type-scale tokens are not injected into guest; use rem or calc(Nrem/14) for font sizes`)
    }

    // Rule 2: colors only as whitelisted-token fallbacks, value = default
    // light theme value (checkColors is shared with TSX inline; the multi-line
    // var( fallback carry is held line by line by this loop). Plain multi-line
    // values (color: ⏎ #ff0000 / linear-gradient( ⏎ …) are also accumulated
    // and checked as a whole on the closing line; lines with an unclosed var(
    // still take the varCarry path (keeping the existing multi-line fallback
    // errors).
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

    // Rule 3: font sizes must be rem or len() geometry. Declarations may span
    // lines (`font-size:` on one line, the value on the next); multiple
    // declarations on one line, `font-size :` whitespace and uppercase
    // property names are all checked one by one (no longer only the first
    // exact lowercase form).
    fontCarry = checkFontSizeCode(where, code, fontCarry)

    // Rule 4: px literals (boxes grow with text). Exemptions: hairline border
    // widths ≤1px, --radius fallbacks and calc(radius ± Npx) radius offsets
    // (same form as kit controlRadius/smallRadius — SDK style.js itself
    // writes v('radius','9px')), and @media viewport assertions. The
    // exemption is narrowed: only a @media **prelude** may carry px (an
    // assertion, not a box) — the old "the line has min-/max- and px, so
    // flatten all parens" also let min()/max() inside property values
    // through; min()/max() in box sizes still follow rem/len(). Preludes may
    // span lines (the condition wrapped onto the next line, even with a paren
    // broken across the line break) — inMedia runs until the block's {; px in
    // a prelude segment is **exempt as a whole segment** (between @media and
    // { there are only viewport conditions, no box sizes, so there is no need
    // to strip parens pair by pair — the old per-line `\([^)]*\)` stripping
    // failed when a paren spanned the break and misreported 600px as a box).
    // After {, checking continues as usual (inside the block it's boxes).
    let rest = code
    // The @media prelude exemption no longer requires line start — with
    // `.a{...} @media (min-width: 600px) {...}` on one line the @media is
    // still found, exempting only its prelude segment up to {. Case-
    // insensitive (@MEDIA also exempts the viewport condition), and only
    // @media outside strings counts (content:"@media" does not shield later
    // box px). Every @media prelude on the line is processed segment by
    // segment (not just the first).
    const mediaStripped = stripMediaPreludes(rest, inMedia)
    rest = mediaStripped.text
    inMedia = mediaStripped.inMedia
    // Fallback px of a multi-line var(--radius, ⏎ 9px) is exempt the same way
    // as the same-line form (same-line handled by the var(--radius…)
    // replacement below; multi-line carried by radiusCarry).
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
    // RM density-tier px font sizes (each already validated against the
    // whitelist by rule 3) stay out of the box-size px scan — a font size is
    // not a box; off-whitelist px font sizes already fail in rule 3, so
    // stripping them here only avoids duplicate errors.
    rest = rest.replace(/font-size\s*:\s*\d*\.?\d+px/gi, ' ')
    rest = rest.replace(/(?:border(?:-(?:top|right|bottom|left))?(?:-width)?\s*:\s*)(?:\d*\.?\d+px)?/gi, (full) => {
      const value = full.slice(full.indexOf(':') + 1).trim()
      if (value && parseFloat(value) > 1) {
        fail(where, `border width ${value} exceeds hairline (≤1px) — px is only allowed for line widths`)
      }
      return ' '
    })
    // CSS length units are case-insensitive (4PX == 4px).
    const pxBlocked = colorBlockedRanges(rest)
    for (const m of rest.matchAll(/-?\d*\.?\d+px/gi)) {
      if (inValueRanges(pxBlocked, m.index)) continue
      fail(where, `px literal — use calc(Nrem/14) (len()) or rem for spacing/box sizes so they scale with the host font size: ${m[0]}`)
    }

    // Rule 5: durations/easings from the constant table (context isolated per rule block; the closing line keeps scanning what follows)
    scanCssMotionLine(where, code)

    cssBraceDepth = Math.max(0, cssBraceDepth + braceDelta(code))
  })
  if (colorCarry) varCarry = checkColors(colorCarry.where, colorCarry.code, varCarry, { initialDepth: colorCarry.depth, defaultProp: colorCarry.prop })
  if (motionCarry) checkMotion(motionCarry.where, motionCarry.code, cssMotionOpts())
  closeCssMotionBlock()
}

/* ── TSX rules ───────────────────────────────────────────────────────────── */

// Inline box properties: bare numbers are banned in inline style for the
// padding*/margin*/gap/inset families — React renders numbers as px, which
// does not scale with the host root font size ("text grows, box doesn't"),
// so a rem string is required. var() strings pass (token legality is the
// next rule's job). Only `style={{` lines are checked (inline-style scope):
// `gap: 2` in a plain data object is not styling. 1px is exempt only for CSS
// hairline border widths — inline box spacing gets no px exception. 0 and
// auto do not scale with the root font size (zero is zero, auto is layout
// distribution) — unrelated to "text grows, box doesn't", so they pass.
// String shorthands are segmented on **top-level whitespace** and judged
// per segment (whitespace inside parens/placeholders doesn't split) —
// '0 1rem' / '1rem 0' / '0 calc(4rem / 14)' all pass; '1rem 4' with a
// mixed-in bare number is still caught. Segment kinds: 0/auto, rem
// (including `${…}rem` templates), var(...), len() geometry calc(Nrem / 14).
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
  || /^(?:-?(?:\d*\.?\d+)|X)rem$/i.test(t) // rem segment (including `${n}rem` templates — already placeholdered as X)
  || /^var\(.*\)$/.test(t)
  || /^calc\(\s*\d*\.?\d+rem\s*\/\s*14\s*\)$/.test(t)

/** Values may be string literals, ternary expressions (parenthesized/left-
 *  nested included, both branches validated), bare numbers (only the value
 *  0, 0.0 included) or dynamic identifiers/expressions (`margin: space` —
 *  statically undecidable, no false report). */
/** Recognize static JS numeric literals (decimal/exponent/hex/octal/binary,
 *  signs, TypeScript `as` assertions) — React renders all of them as px;
 *  only the numeric-0 family passes. */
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
  // The bare-number 0 family (0 / 0.0 / -0) is output unit-less by React; any other bare number → px.
  const num = staticNumericValue(v)
  if (num !== null) return num === 0
  const tri = topLevelTernary(v)
  if (tri) {
    return boxAtomicValueOk(v.slice(tri.qIdx + 1, tri.colonIdx)) && boxAtomicValueOk(v.slice(tri.colonIdx + 1))
  }
  if (v[0] === "'" || v[0] === '"' || v[0] === '`') {
    const close = closingQuote(v, 0)
    if (close !== v.length - 1) return true // dynamic expression involving a string (e.g. concatenation): not judged statically
    // template interpolations are collapsed into space-free placeholders first (`${depth - 1}rem` must not be torn apart by whitespace)
    const inner = v.slice(1, -1).trim().replace(/\$\{[^}]*\}/g, 'X')
    const parts = splitTopLevelTokens(inner)
    return parts.length > 0 && parts.every(BOX_TOKEN_OK)
  }
  return true
}
const BOX_PROP_VALUE_OK = (value) => boxAtomicValueOk(value)

// The suffix must cover the whole spacing property group (it once hung only
// on the gap branch, missing the marginTop/paddingLeft/marginBlockEnd
// classes); width/height and other box sizes are covered too.
const BOX_PROP_SUFFIX = '(?:Top|Right|Bottom|Left|Inline|Block|InlineStart|InlineEnd|BlockStart|BlockEnd)?'
const BOX_PROP_NAMES = `(?:padding|margin|inset|rowGap|columnGap|gap|gridGap|gridRowGap|gridColumnGap|scrollMargin|scrollPadding)${BOX_PROP_SUFFIX}|(?:width|height|minWidth|maxWidth|minHeight|maxHeight|inlineSize|blockSize|minInlineSize|maxInlineSize|minBlockSize|maxBlockSize|flexBasis|top|right|bottom|left|letterSpacing|wordSpacing|textIndent|columnWidth|outlineWidth|outlineOffset|borderRadius|border(?:Top|Right|Bottom|Left|Inline|Block|InlineStart|InlineEnd|BlockStart|BlockEnd)?Width|border(?:TopLeft|TopRight|BottomLeft|BottomRight|StartStart|StartEnd|EndStart|EndEnd)Radius|borderSpacing)`
const BOX_PROP_HEAD = new RegExp(`^(?:['"](${BOX_PROP_NAMES})['"]|(${BOX_PROP_NAMES}))\\s*:`)

/** Read a box property value: up to the top-level `,` or `}` (commas inside
 *  quotes/parens/nested objects don't split). `gap: 'var(--radius, 9px)'`
 *  has its comma inside a string and must not be truncated. */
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

/** Only a JSX attribute `style={...}` counts — skip plain object assignments
 *  like `const/let/var style = {` and `obj.style = {` (not inline styles).
 *  Returns the index of `{`. */
/** Line-level rules only trust code text — skip fake matches inside JSX text
 *  and JS/CSS strings. */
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

/** Scan box properties inside a style expression (object-key position = previous significant character is `{` or `,`). */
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
  // Strip /* */ block comments first (multi-line, reusing the stripComments
  // state machine), then // line comments — every TSX rule below only sees
  // code: 150ms / var(--x) / style={{ inside comments no longer feed the
  // gate (block-comment content used to misreport when only line comments
  // were stripped).
  let inBlock = false
  // style={ … } is a multi-line expression — opening detection is relaxed to
  // expression-picks-object forms like style={{…}} and
  // style={cond ? {…} : {…}} alike, with **string-aware** brace balancing
  // ({ } inside quotes don't count, so "style={{…}}" text inside a string is
  // no longer mistaken for real styling); the cross-line quote state is
  // carried by styleQuote. Properties on their own line and the opening
  // brace at line end are still scanned, no escape.
  let styleDepth = 0
  let styleQuote = null
  // A style block is buffered whole — when property name/colon/value sit on
  // separate lines (`margin:` ⏎ `4,`), per-line regexes never see the value;
  // the whole block is matched at once and error lines are mapped back via
  // the chunk holding the property name.
  let boxBuf = null
  // Opening state for `{` appearing only after `style=` and a line break.
  let stylePending = false
  // Multi-line JSX text state (an opening tag alone on a line followed by
  // plain text lines).
  let jsxTextRun = false
  let jsxTagState = null // multi-line JSX opening-tag scan state
  const boxLineAt = (buf, offset) => {
    let ln = buf.chunks[0]?.line ?? 0
    for (const ch of buf.chunks) if (ch.offset <= offset) ln = ch.line
    return ln
  }
  /** Read from a property value's start to the closing quote / top-level
   *  comma or }; style blocks are parsed whole, each with its own context,
   *  and new declarations after a closing brace on the closing line are
   *  still scanned. */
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
    // Color checks run over the complete style block (values inside cross-line ternaries / multi-line template strings are visible).
    checkColors(blockWhere, boxBuf.text, null, { jsStyle: true })
    // Multi-line var( tokens (same-line is the line scan's job; this only covers multi-line, without double reporting).
    for (const m of boxBuf.text.matchAll(/var\(\s*(--[\w-]+)/gs)) {
      if (!whitelist.has(m[1])) fail(blockWhere, `inline reference to a token outside the guest contract: var(${m[1]}) — the whitelist is derived from the installed @openchamber/sdk`)
      if (/^--text-/.test(m[1])) fail(blockWhere, `var(--text-*) — type-scale tokens are not injected into guest`)
    }
    for (const prop of scanBoxProps(boxBuf.text)) {
      if (BOX_PROP_VALUE_OK(prop.value)) continue
      let ln = boxBuf.chunks[0]?.line ?? 0
      for (const ch of boxBuf.chunks) if (ch.offset <= prop.nameOffset) ln = ch.line
      fail(`${rel}:${ln + 1}`, `bare number in inline box property (React renders it as px, which does not scale with the root font size; px literals are banned too) — write a rem string or calc(Nrem / 14): ${prop.raw.trim()}`)
    }
    checkBoxMotion(boxBuf)
    boxBuf = null
  }
  const srcLines = readFileSync(file, 'utf-8').split('\n')
  const srcCloserAfter = closerAfterFlags(srcLines)
  srcLines.forEach((raw, i) => {
    const where = `${rel}:${i + 1}`
    // Inside multi-line JSX text, /* / // are literal content (not comments)
    // and must not have the code between them swallowed by a */ from a later
    // line's JSX comment. An opening tag alone on a line enters text state;
    // a line starting with < / { ends it.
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
    // Block comments and // line comments are stripped by the same string-
    // aware state machine — /* inside strings, a lone /* in JSX text (no */
    // after it), and ;// line comments no longer let inBlock swallow later
    // lines.
    if (opensJsxTextContinuation(raw)) jsxTextRun = true
    const { code: line, inBlock: after } = stripComments(raw, inBlock, { lineComments: true, hasCloserAfter: srcCloserAfter[i], jsxText: jsxTextThisLine })
    inBlock = after
    if (hasLineCodeMatch(line, /\bfontSize['"]?\s*:/, true)) {
      fail(where, `inline fontSize is forbidden (use the guest.css token classes)`)
    }
    if (hasLineCodeMatch(line, /var\(\s*--text-/)) {
      fail(where, `var(--text-*) — type-scale tokens are not injected into guest`)
    }
    // Bare numbers in inline box properties are banned. pos = this round's
    // scan start (the opening expression's `{`, or the continuation line
    // start); properties after the block closes don't belong to this object
    // and are not scanned.
    let pos = styleDepth > 0 ? 0 : -1
    let depth = styleDepth
    let quote = styleQuote
    // `style=` and `{` across lines (blank lines/comments in between) — wait for the next line's first `{`.
    if (pos < 0 && stylePending) {
      const trimmed = line.trimStart()
      if (trimmed === '') {
        // blank/comment line: keep waiting for the opening brace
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
          // only quotes closable on this line and not text apostrophes (It's is not a quote state)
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
        // another style={ after a block closes on the same line (two inline styles on one line) → keep scanning.
        pos = -1
        const nextOpens = styleOpenBracesIn(line, closeAt + 1)
        if (nextOpens.length > 0) {
          pos = nextOpens[0]
          depth = 0
         
        }
      } else {
        // line ended with the block still open: depth and quote state carry to the next line.
        styleDepth = depth
        styleQuote = quote
        pos = -1
      }
    }
    // Inline var() must be whitelisted — the same set as CSS rule 1; an
    // out-of-contract token referenced inline is the same fake tokenization
    // where "the fallback always wins".
    for (const m of line.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (inStringAt(line, m.index) || inJsxText(line, m.index)) continue
      if (!whitelist.has(m[1])) {
        fail(where, `inline reference to a token outside the guest contract: var(${m[1]}) — the whitelist is derived from the installed @openchamber/sdk`)
      }
    }
  })
  flushBox()
}

if (failed) {
  console.error(`\nstyle token gate v2: ${failed} violations`)
  process.exit(1)
}
console.log(`style token gate v2: pass (whitelist of ${whitelist.size} tokens, from @openchamber/sdk@${JSON.parse(readFileSync(join(extRoot, 'node_modules', '@openchamber', 'sdk', 'package.json'), 'utf-8')).version})`)
