/**
 * Detection-power regression for the style token gate: a v2 rewrite once
 * silently dropped the whole "bare hex in TSX" rule from v1 — a gate behavior
 * change without a test stays green in CI forever. This suite locks the bad
 * sample (must be caught) / good sample (must pass) matrix into the repo: it
 * mirrors the real layout into a temp directory (the checker copied verbatim
 * plus the real SDK dist for allowlist derivation), feeds the fixtures in and
 * asserts that **every bad sample hits its own dedicated error, good samples
 * produce zero hits, and the violation location set is exact**. The checker is
 * a top-level side-effect script and is not refactored into an importable
 * module — running the real file in a subprocess pins exactly the behavior CI
 * executes.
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

/** The checker's CSS `where` is a hardcoded POSIX literal (`extensions/ocrc/src/shared/guest.css`);
 *  the TSX `where` is `file.slice(root.length + 1)` and follows the platform separator
 *  (hardcoding Windows backslashes produced zero hits on ubuntu-latest CI). Each location
 *  form is built from its real source. */
const CSS_FILE = 'extensions/ocrc/src/shared/guest.css'
const TSX_FILE = join('extensions', 'ocrc', 'src', 'panel', 'fixture.tsx')

/** Fixture guest.css: each sample gets a unique marker comment on the line above (one line, used for the line-number math). */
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
// a multi-line @media prelude + a same-line px violation inside the block (inMedia runs until the `{`)
css('css-s9a', '@media (min-width: 600px')
css('css-s9', '  ) and (orientation: landscape) { .s9 { width: 6px; } }')
// a multi-line transition declaration (property on one line, value on a continuation line) must not bypass the duration/easing tables
css('css-s10a', '.s10 { transition:')
css('css-s10', '  grid-template-rows 999ms ease-out; }')
// a var( fallback spanning lines leaves the token on the continuation line (carry.token === null) — bad token
css('css-s11a', '  .s11 { color: var(')
css('css-s11b', '    --bogus-token,')
css('css-s11', '    #b7493f); }')
// a multi-line timing-function sub-property continuation
css('css-s12a', '.s12 { transition-timing-function:')
css('css-s12', '  cubic-bezier(0.99, 0, 0.99, 1); }')
// oc-shimmer in a same-line animation list must not shield another infinite animation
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
// a leading-zero-less curve written as in the header comments/docs = the same table curve, must pass
css('css-g7', '.g7 { transition: opacity 150ms cubic-bezier(.4, 0, .2, 1); }')
// a multi-line transition declaration with a legal value — no false positive
css('css-g8a', '.g8 { transition:')
css('css-g8b', '  opacity 150ms ease-out; }')
// a var( fallback spanning lines with a legal token on the continuation line — pass
css('css-g9a', '  .g9 { color: var(')
css('css-g9b', '    --status-error,')
css('css-g9', '    #b7493f); }')
// theme.js --syntax-* host names are on the allowlist (deriving only the first array element used to report them as out-of-contract)
css('css-g10', '.g10 { color: var(--syntax-keyword); }')
// multiple animation items on one line pair item by item — the first item's easing not in
// that duration's table must be caught (the old code flattened the whole line's duration/
// easing and the second item's ease-out masked it)
css('css-s14', '.s14 { transition: opacity 150ms ease-in, transform 150ms ease-out; }')
css('css-s15', '.s15 { animation: a 150ms ease-in, b 150ms ease-out; }')
// an unclosed var( with the fallback on the opening line → the closing line is validated against the whole segment (a wrong value must be caught)
css('css-s16a', '  .s16 { color: var(--status-error, #ff0000')
css('css-s16', '  ); }')
// infinite only looks at the animation value — a content:"oc-shimmer" on the line must not grant the exemption
css('css-s17', '.s17 { animation: oc-pulse 1.4s linear infinite; content: "oc-shimmer"; }')
// font-size/type-scale rule-family fixtures (the explicit --text-* ban, the font-size contract)
css('css-s18', '.s18 { color: var(--text-body); }')
css('css-s19', '.s19 { font-size: 2em; }')
// an unclosed var( on the opening line with the closing line carrying the legal value → pass
css('css-g11a', '  .g11 { color: var(--status-error, #b7493f')
css('css-g11', '  ); }')
// all items legal → pass
css('css-g12', '.g12 { transition: opacity 150ms ease-out, transform 120ms ease-out; }')
// content after the closing `)` of a multi-line var() keeps being scanned as a normal line (a `return null` used to drop it)
css('css-s20a', '.c1 { color: var(--status-error,')
css('css-s20', '#b7493f); outline-color: #ff0000; background: red; border-color: rgb(1,2,3); }')
css('css-s21a', '.c2 { color: var(--status-error,')
css('css-s21', '#b7493f); border-color: var(--status-error,#ff0000); }')
// multi-line non-color fallbacks pass (must not be misreported as hex fallbacks)
css('css-g14a', '.g14 { color: var(--surface-elevated,')
css('css-g14', 'transparent); }')
css('css-g15a', '.g15 { color: var(--surface-muted-foreground,')
css('css-g15', 'inherit); }')
css('css-g16a', '.g16 { color: var(--font-mono,')
css('css-g16', 'ui-monospace, monospace); }')
css('css-g17a', '.g17 { border-radius: var(--radius,')
css('css-g17', '9px); }')
// the longhand animation-iteration-count infinite is caught the same way
css('css-s22', '.s22 { animation-iteration-count: infinite; }')
// a font-size value spanning lines is caught too
css('css-s23a', '.s23 { font-size:')
css('css-s23', '  2em; }')
// @media not at line start (another rule precedes it on the same line) — px inside the block caught / legal passes
css('css-s24', '.s24b { margin: 1rem; } @media (min-width: 600px) { .s24c { width: 4px; } }')
css('css-g18', '.g18 { color: var(--status-error, #b7493f); } @media (min-width: 600px) { .g18b { margin: 1rem; } }')
// a bad sub-property duration fixture (only the duration table is consulted, no easing pairing)
css('css-s25', '.s25 { transition-duration: 999ms; }')
// multiple declarations on one line pair per declaration (the shorthand's 150ms cannot borrow the later timing-function's ease-out)
css('css-s26', '.s26 { transition: opacity 150ms ease-in; transition-timing-function: ease-out; }')
// multiple font-size declarations on one line / whitespace before the colon / an uppercase property name must all be caught
css('css-s27', '.s27 { font-size: 1rem; font-size: 2em; }')
css('css-s28', '.s28 { font-size : 2em; }')
css('css-s29', '.s29 { FONT-SIZE: 3em; }')
// a @media inside a string does not exempt the following px; uppercase @MEDIA still exempts the viewport condition and catches px in the block
css('css-s30', '.s30 { content: "@media"; width: 5px; }')
css('css-s31', '@MEDIA (min-width: 600px) { .s31 { width: 6px; } }')
// a block comment opening flush against the value in CSS (1rem/* note) swallows the continuation line
css('css-g27', '.g27 { margin: 1rem/* note', '  width: 4px */ }')

/** Fixture fixture.tsx: same marker-based location. */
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
// the 4 inside margin '0 4' is caught (the 0/auto exemptions do not shield a mixed value)
tsx('tsx-s10', "export const S10 = () => <div style={{ margin: '0 4' }} />")
// TSX side: oc-shimmer in a same-line animation list must not shield another infinite animation
tsx('tsx-s13', "export const S13 = () => <div style={{ animation: 'oc-shimmer 1.4s linear infinite, oc-spin 150ms ease-out infinite' }} />")
tsx('tsx-g1', "export const G1 = () => <div style={{ color: 'var(--status-error, #b7493f)' }} />")
tsx('tsx-g2', "export const G2 = () => <div style={{ margin: '2rem', gap: 0 }} />")
tsx('tsx-g3', "export const G3 = () => <div style={{ margin: '0 auto' }} />")
tsx('tsx-g4', "export const G4 = () => <div style={{ gap: 'calc(1rem / 14)' }} />")
tsx('tsx-g5', "export const G5 = () => <div style={{ transitionDuration: '150ms' }} />")
tsx('tsx-g6', "export const G6 = () => <div style={{ animation: 'oc-shimmer 1.4s linear infinite' }} />")
tsx('tsx-g7', "export const G7 = () => <div style={{ transitionTimingFunction: 'ease-out' }} />")
tsx('tsx-g8', "export const G8 = ({ wide }: { wide: boolean }) => <div style={wide ? { gap: '1rem' } : { gap: '2rem' }} />")
tsx('tsx-g9', '/* style={{ margin: 9 }} legacy-implementation reference (a block comment is not fed to the gate) */')
tsx('tsx-g10', "const probe = 'style={{ margin: 9 }}'")
// sample text inside a multi-line /* */ block comment is not fed to the gate (the inBlock state machine)
tsx('tsx-g11', '/* multi-line block comment opens', '   style={{ margin: 11 }}', '*/')
// a `/*` inside a string must not open block-comment state (violations on later lines are still caught)
tsx('tsx-s12', "const glob = 'src/*'", 'export const S12 = () => <div style={{ margin: 12 }} />')
// a `/*` inside a // line comment must not carry inBlock into later lines
tsx('tsx-s14', '// note /* not a block comment', 'export const S14 = () => <div style={{ margin: 14 }} />')
// a JSX-text apostrophe (Don't) must not swallow the style detection later on the same line
tsx('tsx-s15', "export const S15 = () => <p>Don't <span style={{ margin: 15 }} /></p>")
// oc-shimmer outside the animation value (a className) must not exempt other infinite animations
tsx('tsx-s17', "export const S17 = () => <div className=\"oc-shimmer\" style={{ animation: 'oc-pulse 1.4s linear infinite' }} />")
// a bare number inside a mixed shorthand must be caught
tsx('tsx-s19', "export const S19 = () => <div style={{ margin: '1rem 4' }} />")
// a property name/value pair spanning lines (margin: ⏎ 4,) must be caught too
tsx('tsx-s20a', 'export const S20 = () => (', '  <div style={{')
tsx('tsx-s20', '    margin:', '      4,', '  }} />', ')')
// TSX font-size rule-family fixtures (fontSize banned, inline --text-*)
tsx('tsx-s21', 'export const S21 = () => <div style={{ fontSize: 12 }} />')
tsx('tsx-s22', "export const S22 = () => <div style={{ color: 'var(--text-body)' }} />")
// English color words in JSX text/attribute strings are not CSS colors (copy outside styles)
// the good samples must genuinely enter the color scan (a legal style present) while English
// color words in JSX text/attributes still do not misreport
tsx('tsx-g12', 'export const G12 = () => <span style={{ color: "var(--status-error, #b7493f)" }}>Black</span>')
tsx('tsx-g13', 'export const G13 = () => <Badge label="Red" style={{ color: "var(--status-error, #b7493f)" }} />')
// a zero/auto/rem mixed shorthand with every segment legal → pass (order-independent)
tsx('tsx-g14', "export const G14 = () => <div style={{ margin: '1rem 0' }} />")
tsx('tsx-g15', "export const G15 = () => <div style={{ padding: '0 calc(4rem / 14)' }} />")
tsx('tsx-g16', "export const G16 = () => <div style={{ margin: '0 1rem' }} />")
// a multi-line animation declaration in TSX inline style (property on one line, value on the next) no longer skips the whole rule
tsx('tsx-s23a', 'export const S23 = () => (', '  <div style={{')
tsx('tsx-s23', '    animation:', "      'oc-pulse 1.4s linear infinite',", '  }} />', ')')
tsx('tsx-s24a', 'export const S24 = () => (', '  <div style={{')
tsx('tsx-s24', '    transition:', "      'opacity 999ms ease-in',", '  }} />', ')')
tsx('tsx-s25a', 'export const S25 = () => (', '  <div style={{')
tsx('tsx-s25', '    transitionTimingFunction:', "      'cubic-bezier(0.99, 0, 0.99, 1)',", '  }} />', ')')
tsx('tsx-g17a', 'export const G17 = () => (', '  <div style={{')
tsx('tsx-g17', '    transition:', "      'opacity 150ms ease-out',", '  }} />', ')')
// a stray `/*` in JSX text (unclosed) does not open block-comment state
tsx('tsx-s26', 'export const S26 = () => (', '  <p>use /* here</p>', '  <div style={{ margin: 16 }} />', ')')
// `;//` (no leading whitespace) is still a line comment and does not drag `/*` into block-comment state
tsx('tsx-s27', 'const q1 = 1;// note /*', 'export const S27 = () => <div style={{ margin: 17 }} />')
// quoted box-property keys are checked the same way
tsx('tsx-s28', "export const S28 = () => <div style={{ 'margin': 4 }} />")
tsx('tsx-s28ba', 'export const S28b = () => (', '  <div style={{')
tsx('tsx-s28b', "    'padding': 6,", '  }} />', ')')
// the React longhand animationIterationCount infinite is caught the same way
tsx('tsx-s29', "export const S29 = () => <div style={{ animationIterationCount: 'infinite' }} />")
// a TSX bad sub-property duration (only the duration table is consulted, no easing pairing)
tsx('tsx-s30', "export const S30 = () => <div style={{ transitionDuration: '999ms' }} />")
// good samples — font-size 1rem / calc(12rem/14), a hairline border, a radius offset
css('css-g19', '.g19 { font-size: 1rem; }')
css('css-g20', '.g20 { font-size: calc(12rem / 14); }')
css('css-g21', '.g21 { border: 1px solid var(--interactive-border, transparent); }')
css('css-g22', '.g22 { padding: calc(var(--radius) - 2px); }')
// CSS longhand animation-name/iteration-count in the same declaration exempts infinite
css('css-g23', '.g23 { animation-name: oc-shimmer; animation-iteration-count: infinite; }')
// CSS selectors .red / .white / .tan are class names, not named colors
css('css-g24', '.red { color: var(--status-error, #b7493f); }')
css('css-g25', '.white, .tan { color: var(--status-info, #2c6ebd); }')
// two legal declarations on one line pass
css('css-g26', '.g26 { transition: opacity 150ms ease-out; transition-timing-function: ease-out; }')
// a JSX-text apostrophe (It's) must not swallow the style later on the same line (hex and box properties both caught)
tsx('tsx-s31', "export const S31 = () => <p>It's <span style={{ color: '#ff0000', margin: 4 }} /></p>")
// a non-style title="ease-out" in TSX cannot stand in for the easing paired with the shorthand's ease-in
tsx('tsx-s32', `export const S32 = () => <div title="ease-out" style={{ transition: 'opacity 150ms ease-in' }} />`)
tsx('tsx-g18', `export const G18 = () => <div title="ease-out" style={{ transition: 'opacity 150ms ease-out' }} />`)
// a /* in JSX text (even with a later */ on another line) does not open block-comment state; // does not truncate a same-line style
tsx('tsx-s33a', 'export const S33 = () => (', '  <p>a: /* here</p>')
tsx('tsx-s33', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-s34', "export const S34 = () => <p>Path // root</p><div style={{ margin: 6 }} />")
// a // following a number in TSX code is still a line comment (1// style=... is not fed to the box-property checks)
tsx('tsx-g23', 'const q = 1// style={{ margin: 5 }}')
// the longhand animationIterationCount is exempted by a same-name animationName for oc-shimmer
tsx('tsx-s35', "export const S35 = () => <div style={{ animationName: 'oc-pulse', animationIterationCount: 'infinite' }} />")
tsx('tsx-g19', "export const G19 = () => <div style={{ animationName: 'oc-shimmer', animationIterationCount: 'infinite' }} />")
// ternaries (both branches checked), identifiers and var() carrying comma-bearing strings do not misreport; a bad ternary branch is caught
tsx('tsx-s36', "export const S36 = () => <div style={{ margin: open ? '1rem' : 4 }} />")
tsx('tsx-g20', "export const G20 = (open: boolean) => <div style={{ margin: open ? '1rem' : '2rem' }} />")
tsx('tsx-g21', "export const G21 = () => <div style={{ margin: space }} />")
tsx('tsx-g22', "export const G22 = () => <div style={{ gap: 'var(--radius, 9px)' }} />")
// inline box spacing no longer exempts 1px (hairline belongs to CSS border widths only)
tsx('tsx-s37', "export const S37 = () => <div style={{ margin: '1px' }} />")
tsx('tsx-s38', "export const S38 = () => <div style={{ gap: '1px' }} />")
// color blindness for values spanning lines — CSS colon on the previous line / parenthesized wrap / TSX multi-line ternary / multi-line template string
css('css-s32', '.s32 { color:', '  #ff0000; }')
css('css-s33', '.s33 { background: linear-gradient(', '  90deg, #ff0000, #00ff00); }')
tsx('tsx-s39a', 'export const S39 = () => (')
tsx('tsx-s39', '  <div style={{', '    color: isErr', "      ? '#ff0000'", "      : 'inherit',", '  }} />', ')')
tsx('tsx-s40a', 'export const S40 = () => (')
tsx('tsx-s40', '  <div style={{', '    color: `var(', '      --bogus-token, #b7493f)`', '  }} />', ')')
// good/bad samples for a multi-line @media continuation whose prelude carries px (the bad px sits on the other line)
css('css-g28', '@media (min-width: 600px) and', '  (max-width: 900px) {', '  .g28 { margin: 1rem; }', '}')
css('css-s34a', '@media (min-width: 600px) and', '  (max-width: 900px) {')
css('css-s34', '  .s34 { width: 7px; }', '}')
// longhand animationName + animationIterationCount across lines is legal (CSS and TSX both pass)
css('css-g29', '.g29 {', '  animation-name: oc-shimmer;', '  animation-iteration-count: infinite;', '}')
tsx('tsx-g24a', 'export const G24 = () => (')
tsx('tsx-g24', '  <div style={{', "    animationName: 'oc-shimmer',", "    animationIterationCount: 'infinite',", '  }} />', ')')
// motion properties/keywords/units are case-insensitive (uppercase must not bypass the rules)
css('css-s35', '.s35 { animation: oc-pulse 1.4s linear INFINITE; }')
css('css-s36', '.s36 { ANIMATION: oc-pulse 999ms ease-out; }')
css('css-s37', '.s37 { animation-iteration-count: INFINITE; }')
css('css-s38', '.s38 { TRANSITION-DURATION: 999ms; }')
css('css-s39', '.s39 { transition-duration: 999MS; }')
tsx('tsx-s41', "export const S41 = () => <div style={{ animation: 'oc-pulse 1.4s linear INFINITE' }} />")
// quoted strings and url(...) arguments are not colors (content:"blue"/"#abc", url(#fff))
css('css-g30', '.g30::after { content: "blue"; }')
css('css-g31', '.g31::after { content: "#abc"; }')
css('css-g32', '.g32 { fill: url(#fff); }')
tsx('tsx-g25', "export const G25 = () => <div style={{ backgroundImage: 'url(#fff)' }} />")
// a TSX `style=` and its `{` split across lines (comments/blank lines in between) still enter the style scan
tsx('tsx-s42a', 'export const S42 = () => (', '  <div style=')
tsx('tsx-s42', '    {{ margin: 4 }} />', ')')
// after a multi-line var() closes, a comma continuation item of the same property value must keep being checked
css('css-s40a', '.s40 { background: var(--status-error,')
css('css-s40', '#b7493f), #ff0000; }')
css('css-s41a', '.s41 { background: var(--status-error,')
css('css-s41', '#b7493f), var(--status-warning, #ff1234); }')
css('css-s42a', '.s42 { box-shadow: 0 0 0 0 var(--interactive-border,')
css('css-s42', 'transparent), 0 0 0 0 red; }')
// animation-name in reverse order / across lines / with a shorthand name is legal; a multi-name list with infinite is caught
css('css-g33', '.g33 { animation-iteration-count: infinite; animation-name: oc-shimmer; }')
css('css-g34', '.g34 {', '  animation-iteration-count: infinite;', '  animation-name: oc-shimmer;', '}')
css('css-g35', '.g35 { animation: oc-shimmer 1.4s linear; animation-iteration-count: infinite; }')
tsx('tsx-g26a', 'export const G26 = () => (')
tsx('tsx-g26', '  <div style={{', "    animationIterationCount: 'infinite',", "    animationName: 'oc-shimmer',", '  }} />', ')')
css('css-s43', '.s43 { animation-name: oc-shimmer, oc-pulse; animation-iteration-count: infinite; }')
tsx('tsx-s44', "export const S44 = () => <div style={{ animationName: 'oc-shimmer, oc-pulse', animationIterationCount: 'infinite' }} />")
// a /* inside multi-line JSX text does not open block-comment state (even with a JSX-comment */ later in the file)
tsx('tsx-s45a', 'export const S45 = () => (', '  <p>', '    use /* here', '  </p>')
tsx('tsx-s45', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-s45b', 'export const S45b = () => <div>{/* note */}</div>')
// English color words inside non-color properties/values do not misreport
css('css-g36', '.g36 { font-family: Arial Black; }')
css('css-g37', '.g37 { font-family: Red Hat Text, sans-serif; }')
tsx('tsx-g27', "export const G27 = () => <div style={{ fontFamily: 'Arial Black' }} />")
tsx('tsx-g28', "export const G28 = () => <div style={{ fontFamily: 'Red Hat Text' }} />")
tsx('tsx-g29', "export const G29 = () => <div style={{ gridArea: 'red' }} />")
tsx('tsx-g30', `export const G30 = () => <div style={{ content: '"blue"' }} />`)
// a pseudo-class colon is not a declaration colon; a bare hex in the next line's declaration must be located on that second line
css('css-g38', '.btn:hover .red { color: var(--status-error, #b7493f); }')
css('css-g39', '.btn:hover,', '.white { color: var(--status-info, #2c6ebd); }')
css('css-s46a', '.btn:hover,')
css('css-s46', '.foo { color: #ff0000; }')
// parenthesized / left-nested ternaries check both branches; a numeric 0.0 zero passes
tsx('tsx-s46', "export const S46 = (open: boolean) => <div style={{ margin: (open ? '1rem' : 4) }} />")
tsx('tsx-s47', "export const S47 = ({ a, b }: { a: boolean; b: boolean }) => <div style={{ margin: a ? b ? '1rem' : 4 : '0' }} />")
tsx('tsx-g31', "export const G31 = (open: boolean) => <div style={{ margin: (open ? '1rem' : '2rem') }} />")
tsx('tsx-g32', 'export const G32 = () => <div style={{ margin: 0.0 }} />')
// multiple @media on one line each exempt their own prelude; bad px in the second block is still caught
css('css-g40', '@media (min-width: 600px) { .a { margin: 1rem; } } @media (max-width: 900px) { .b { margin: 1rem; } }')
css('css-s48', '@media (min-width: 600px) { .a { margin: 1rem; } } @media (max-width: 900px) { .b { width: 8px; } }')
// the px unit is case-insensitive
css('css-s49', '.s49 { width: 4PX; }')
css('css-s50', '@media (min-width: 600PX) { .s50 { width: 5PX; } }')
// a plain style object assignment is not a JSX inline style
tsx('tsx-g33', 'const style = { gap: 2 }')
tsx('tsx-g34', 'const style = { margin: 4 }')
tsx('tsx-g35', 'let style = { padding: 8 }')
tsx('tsx-g36', 'const style = {', '  margin: 4,', '}')

// color functions add oklab/hwb (including var fallbacks); named colors add gainsboro/ghostwhite and the system colors
css('css-r9-oklab', '.r9-oklab { color: oklab(0.5 0.1 0.2); }')
css('css-r9-hwb', '.r9-hwb { color: hwb(120 10% 20%); }')
css('css-r9-fb-oklab', '.r9-fb-oklab { color: var(--status-error, oklab(0.5 0 0)); }')
tsx('tsx-r9-fb-hwb', `export const FB = () => <div style={{ color: 'var(--surface-muted, hwb(0 0% 0%))' }} />`)
css('css-r9-gainsboro', '.r9-gainsboro { color: gainsboro; }')
css('css-r9-ghostwhite', '.r9-ghostwhite { color: ghostwhite; }')
css('css-r9-system', '.r9-system { color: CanvasText; }')
// TSX box sizing width/height plus suffixed spacing properties (marginTop/paddingLeft/marginBlockEnd)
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
// a stray quote in JSX text must not swallow the same-line style (color and box properties both caught)
tsx('tsx-r9-q1', `export const Q1 = () => <><p>5" tall</p><div style={{ color: "red", margin: 4 }} /></>`)
tsx('tsx-r9-q2', "export const Q2 = () => <><p>Send 'em</p><div style={{ color: 'red', margin: 4 }} /></>")
tsx('tsx-r9-q3', "export const Q3 = () => <><p>'unclosed</p><div style={{ color: 'red', margin: 4 }} /></>")
tsx('tsx-g-r9-q1', `export const GQ1 = () => <><p>5" tall</p><div style={{ margin: '2rem' }} /></>`)
tsx('tsx-g-r9-q2', "export const GQ2 = () => <><p>Send 'em</p><div style={{ margin: '2rem' }} /></>")
tsx('tsx-g-r9-q3', "export const GQ3 = () => <><p>'unclosed</p><div style={{ margin: '2rem' }} /></>")
// a JSX-text `/*` on the same line as the opening tag does not open a cross-line block comment
tsx('tsx-r9-cmt-a', 'export const CMT = () => (', '  <p>use /* here', '  </p>')
tsx('tsx-r9-cmt', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-r9-cmt-b', 'export const CMTB = () => <div>{/* note */}</div>')
// animation-name context isolation between rules/style blocks on the same line
css('css-r9-anim-iso', '.c8a { animation-name: oc-shimmer; } .c8b { animation-iteration-count: infinite; }')
tsx('tsx-r9-anim-iso', "export const AI = () => <><div style={{ animationName: 'oc-shimmer' }} /><div style={{ animationIterationCount: 'infinite' }} /></>")
css('css-g-r9-anim-iso', '.c8a { animation-name: oc-shimmer; } .c8b { animation: oc-shimmer 1.4s linear infinite; }')
tsx('tsx-g-r9-anim-iso', "export const AGI = () => <><div style={{ animationName: 'oc-shimmer', animationIterationCount: 'infinite' }} /><div style={{ animation: 'oc-shimmer 1.4s linear infinite' }} /></>")
// a multi-line carry keeps scanning trailing new declarations after seeing ;/} on the closing line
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
// .2s equals 0.2s (duration normalization adds the leading zero)
css('css-g-r9-dot2', '.d19 { transition: grid-template-rows .2s ease-out; }')
tsx('tsx-g-r9-dot2', "export const D2 = () => <div style={{ transition: 'grid-template-rows .2s ease-out' }} />")

// fontSize / motion rules for quoted property keys in TSX style
tsx('tsx-r10-fs-q', "export const FSQ = () => <div style={{ 'fontSize': 12 }} />")
tsx('tsx-r10-anim-q', "export const ANQ = () => <div style={{ 'animation': 'oc-pulse 1.4s linear infinite' }} />")
tsx('tsx-r10-trans-q', "export const TRQ = () => <div style={{ 'transition': 'opacity 999ms ease-in' }} />")
tsx('tsx-r10-tdur-q', "export const TDQ = () => <div style={{ 'transitionDuration': '999ms' }} />")
tsx('tsx-g-r10-motion-q', `export const GMQ = () => <div style={{ 'animation': 'oc-shimmer 1.4s linear infinite', 'transition': 'opacity 150ms ease-out', 'transitionDuration': '150ms' }} />`)
// JSX-text comment protection for an opening tag with trailing text / fragment continuation lines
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
// 200ms equals 0.2s; easing pairing still follows the table
css('css-g-r10-200ms', '.g200 { transition: grid-template-rows 200ms ease-out; }')
tsx('tsx-g-r10-200ms', "export const G200 = () => <div style={{ transition: 'opacity 200ms ease-out' }} />")
css('css-g-r10-1400ms', '.g1400 { animation: oc-shimmer 1400ms linear infinite; }')
css('css-s-r10-200ms', '.s200 { transition: opacity 200ms ease-in; }')
// JS numeric literals (exponent/hex/plus sign/as assertion) with bare numbers are caught; the zero family and dynamic expressions pass
tsx('tsx-r10-num-exp', 'export const NE = () => <div style={{ margin: 1e2 }} />')
tsx('tsx-r10-num-hex', 'export const NH = () => <div style={{ margin: 0x10 }} />')
tsx('tsx-r10-num-plus', 'export const NP = () => <div style={{ margin: +4 }} />')
tsx('tsx-r10-num-as', 'export const NA = () => <div style={{ margin: 4 as any }} />')
tsx('tsx-g-r10-num-zero', 'export const GZ = () => <div style={{ margin: 0x0, padding: -0, gap: +0, inset: 0e0 }} />')
tsx('tsx-g-r10-num-dyn', 'export const GD = () => <div style={{ margin: size as number }} />')

// ternary motion values in TSX inline style are evaluated per branch (infinite / easing pairing)
tsx('tsx-s-r11-ternary-inf', `export const TI = (busy: boolean) => <div style={{ animation: busy ? 'oc-shimmer 1.4s linear infinite' : 'oc-pulse 1.4s linear infinite' }} />`)
tsx('tsx-s-r11-ternary-ease', `export const TE = (x: boolean) => <div style={{ transition: x ? 'opacity 150ms ease-in' : 'opacity 150ms ease-out' }} />`)
tsx('tsx-g-r11-ternary', `export const GT = (x: boolean) => <div style={{ animation: x ? 'oc-shimmer 1.4s linear infinite' : 'oc-shimmer 1.4s linear', transition: x ? 'opacity 150ms ease-out' : 'opacity 150ms ease-in-out' }} />`)
// the TSX style object is segmented by commas and color-checked per property (order-independent; strings of non-color properties do not misreport)
tsx('tsx-s-r11-color-after', `export const CA = () => <div style={{ display: 'flex', color: 'red' }} />`)
tsx('tsx-s-r11-bg-after', `export const BA = () => <div style={{ display: 'flex', background: 'red' }} />`)
tsx('tsx-s-r11-color-ml-a', 'export const CM = () => (')
tsx('tsx-s-r11-color-ml', '  <div style={{', "    display: 'flex',", "    color: 'red',", '  }} />', ')')
tsx('tsx-s-r11-var-red', `export const VR = () => <div style={{ display: 'flex', color: 'var(--status-error, red)' }} />`)
tsx('tsx-s-r11-canvas-after', `export const CN = () => <div style={{ display: 'flex', color: 'CanvasText' }} />`)
tsx('tsx-g-r11-color-fontfamily', `export const CF = () => <div style={{ color: 'var(--status-error, #b7493f)', fontFamily: 'Red Hat Text' }} />`)
tsx('tsx-g-r11-color-fontfamily2', `export const CF2 = () => <div style={{ fontFamily: 'Red Hat Text', color: 'var(--status-error, #b7493f)' }} />`)
// text protection for multi-line JSX opening tags / same-tag text on code lines / unclosed opening tags
tsx('tsx-r11-mltag-a', 'export const ML = () => (', '  <p', '    className="x"', '  >', '    use /* here', '  </p>')
tsx('tsx-r11-mltag', '  <div style={{ margin: 4 }} />', ')')
tsx('tsx-r11-mltag-b', 'export const MLB = () => <div>{/* note */}</div>')
tsx('tsx-r11-sameline-a', 'export const SL = () => (', '  (() => <p>hello', '    use /* here', '  </p>')
tsx('tsx-r11-sameline', '  <div style={{ margin: 5 }} />', ')')
tsx('tsx-r11-sameline-b', 'export const SLB = () => <div>{/* note */}</div>')
tsx('tsx-r11-open-a', 'export const OP = () => (', '  <p>hello', '    use /* here')
tsx('tsx-r11-open', '  <div style={{ margin: 6 }} />', ')')
tsx('tsx-r11-open-b', 'export const OPB = () => <div>{/* note */}</div>')
// inline box properties add borderRadius / borderWidth / gridGap / letterSpacing
tsx('tsx-s-r11-border-radius', 'export const BR = () => <div style={{ borderRadius: 4 }} />')
tsx('tsx-s-r11-border-width', 'export const BW = () => <div style={{ borderWidth: 2 }} />')
tsx('tsx-s-r11-border-top-width', 'export const BTW = () => <div style={{ borderTopWidth: 2 }} />')
tsx('tsx-s-r11-grid-gap', 'export const GG = () => <div style={{ gridGap: 4 }} />')
tsx('tsx-s-r11-letter-spacing', 'export const LS = () => <div style={{ letterSpacing: 2 }} />')
tsx('tsx-g-r11-box-extra', `export const GBE = () => <div style={{ borderRadius: 'var(--radius, 9px)', borderWidth: 0, gridGap: '1rem', letterSpacing: 0 }} />`)
// numeric-zero strings 0.0 / 0% / -0 pass
tsx('tsx-g-r11-zero-str', `export const ZS = () => <div style={{ margin: '0.0', padding: '0%', gap: '-0', inset: '+0' }} />`)
// pseudo-violations inside JSX text and strings do not count; px inside CSS content/url strings does not count
tsx('tsx-g-r11-jsxtext-box', 'export const JB = () => <p>use style={{ margin: 4 }} here</p>')
tsx('tsx-g-r11-jsxtext-font', 'export const JF = () => <p>docs: fontSize: 12</p>')
tsx('tsx-g-r11-str-font', "const docFont = 'fontSize: 12'")
tsx('tsx-g-r11-str-var', "const docVar = 'var(--bogus)'")
tsx('tsx-g-r11-jsxtext-var', 'export const JV = () => <p>docs: var(--bogus)</p>')
css('css-g-r11-content-px', ".gcp { content: '10px'; }")
css('css-g-r11-url-px', ".gup { background-image: url('data:image/svg+xml,width=10px'); }")
// vendor-prefixed motion properties go through the same duration/easing/infinite rules
css('css-s-r11-vendor-anim', '.va { -webkit-animation: oc-pulse 1.4s linear infinite; }')
css('css-s-r11-vendor-trans', '.vt { -webkit-transition: opacity 999ms ease-out; }')
tsx('tsx-s-r11-vendor-anim', "export const WA = () => <div style={{ WebkitAnimation: 'oc-pulse 1.4s linear infinite' }} />")
css('css-g-r11-vendor-ok', '.vg { -webkit-animation: oc-shimmer 1.4s linear infinite; -webkit-transition: opacity 150ms ease-out; }')
tsx('tsx-g-r11-vendor-ok', "export const WAG = () => <div style={{ WebkitAnimation: 'oc-shimmer 1.4s linear infinite' }} />")
// TSX transition behavior fixtures with whitespace/newlines before the value (replaces the old source-grep assertion)
tsx('tsx-r11-ws-transa', 'export const WS = () => (', '  <div style={{')
tsx('tsx-r11-ws-trans', '    transition:', "      'opacity 999ms ease-in',", '  }} />', ')')
tsx('tsx-r11-ws-trans-ok', 'export const WSO = () => (', '  <div style={{', '    transition:', "      'opacity 150ms ease-out',", '  }} />', ')')
// Modal scrim (0.32 + blur passes; retired 0.45 fails) and proportional dialog title (calc(15rem / 14) passes; raw 15px fails)
css('css-g-modal-scrim-title', '.oc-modal-overlay { background: rgba(0, 0, 0, 0.32); backdrop-filter: blur(calc(2rem / 14)); } .oc-modal-title { font-size: calc(15rem / 14); }')
css('css-s-old-scrim', '.oc-modal-overlay { background: rgba(0, 0, 0, 0.45); }')
css('css-s-raw-15px', '.oc-modal-title { font-size: 15px; }')

const lineOf = (marker: string): number => {
  // The sample line directly follows its marker comment line (css()/tsx() push the marker
  // before the content), so a marker must sit immediately above the checked line (for
  // multi-line samples it goes above the violating line). Match the whole comment line
  // exactly — marker names share prefixes (tsx-s1 / tsx-s1a) and includes() would
  // mislocate. The `@snippet` form finds a line by content (for samples whose previous
  // line is not a marker comment — e.g. a violating line right after an unclosed string
  // or line comment, where no marker can be inserted).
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

/** One location can carry several errors (e.g. a shorthand missing easing = easing + default
 *  two entries) — fetch exactly that location's error lines by line-number prefix (the `:N `
 *  trailing space anchors the match so :2 does not match :20). */
const failsAt = (file: string, ln: number): string[] =>
  out.split('\n').filter((l) => l.startsWith(`✗ ${file}:${ln} `))

/** Bad samples → the expected error location (file:line) and an error-message fragment. */
const EXPECT_FAILS: Array<[string, string, RegExp]> = [
  ['css-s1', CSS_FILE, /bare hex color.*#ff0000/],
  ['css-s2', CSS_FILE, /hex fallback violates the contract.*#ff1234/],
  ['css-s3', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s4', CSS_FILE, /duration without easing/],
  ['css-s4', CSS_FILE, /easing for 150ms is not in the table/],
  ['css-s5', CSS_FILE, /easing cubic-bezier\(0\.99, 0, 0\.99, 1\) is not in the constant table/],
  ['css-s6', CSS_FILE, /px literal.*4px/],
  ['css-s7b', CSS_FILE, /multi-line fallback, closed on this line/],
  ['css-s8', CSS_FILE, /px literal.*5px/],
  ['css-s9', CSS_FILE, /px literal.*6px/],
  ['css-s10a', CSS_FILE, /duration 999ms is not in the constant table/],
  ['css-s11', CSS_FILE, /multi-line fallback, closed on this line/],
  ['css-s11', CSS_FILE, /token outside the guest contract: var\(--bogus-token\)/],
  ['css-s12a', CSS_FILE, /easing cubic-bezier\(0\.99, 0, 0\.99, 1\) is not in the constant table/],
  ['css-s13', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s14', CSS_FILE, /easing for 150ms is not in the table/],
  ['css-s15', CSS_FILE, /easing for 150ms is not in the table/],
  ['css-s16', CSS_FILE, /multi-line fallback, closed on this line/],
  ['css-s17', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s18', CSS_FILE, /token outside the guest contract: var\(--text-body\)/],
  ['css-s18', CSS_FILE, /var\(--text-\*\)/],
  ['css-s19', CSS_FILE, /font-size violates the contract/],
  ['css-s20', CSS_FILE, /bare hex color.*#ff0000/],
  ['css-s20', CSS_FILE, /bare named color.*red/],
  ['css-s20', CSS_FILE, /color function/],
  ['css-s21', CSS_FILE, /hex fallback violates the contract.*#ff0000/],
  ['css-s22', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s23a', CSS_FILE, /font-size violates the contract.*2em/],
  ['css-s24', CSS_FILE, /px literal.*4px/],
  ['css-s25', CSS_FILE, /duration 999ms is not in the constant table/],
  ['tsx-s1', TSX_FILE, /bare number in inline box property.*margin: 2/],
  ['tsx-s2', TSX_FILE, /bare hex color.*#ff0000/],
  ['tsx-s3', TSX_FILE, /bare named color.*red/],
  ['tsx-s4', TSX_FILE, /color function/],
  ['tsx-s5', TSX_FILE, /bare number in inline box property.*margin: 8/],
  ['tsx-s6', TSX_FILE, /bare number in inline box property.*gap: 4/],
  ['tsx-s7', TSX_FILE, /easing.*is not in the constant table/],
  ['tsx-s8', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s9', TSX_FILE, /bare number in inline box property.*margin: 3/],
  ['tsx-s10', TSX_FILE, /bare number in inline box property.*margin: '0 4'/],
  ['tsx-s13', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['@margin: 12', TSX_FILE, /bare number in inline box property.*margin: 12/],
  ['@margin: 14', TSX_FILE, /bare number in inline box property.*margin: 14/],
  ['tsx-s15', TSX_FILE, /bare number in inline box property.*margin: 15/],
  ['tsx-s17', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s19', TSX_FILE, /bare number in inline box property.*margin: '1rem 4'/],
  ['tsx-s20', TSX_FILE, /bare number in inline box property.*margin/],
  ['tsx-s21', TSX_FILE, /inline fontSize is forbidden/],
  ['tsx-s22', TSX_FILE, /var\(--text-\*\)/],
  ['tsx-s22', TSX_FILE, /inline reference to a token outside the guest contract: var\(--text-body\)/],
  ['tsx-s23', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s24', TSX_FILE, /duration 999ms is not in the constant table/],
  ['tsx-s25', TSX_FILE, /easing cubic-bezier\(0\.99, 0, 0\.99, 1\) is not in the constant table/],
  ['@margin: 16', TSX_FILE, /bare number in inline box property.*margin: 16/],
  ['@margin: 17', TSX_FILE, /bare number in inline box property.*margin: 17/],
  ['tsx-s28', TSX_FILE, /bare number in inline box property.*margin': 4/],
  ['tsx-s28b', TSX_FILE, /bare number in inline box property.*padding': 6/],
  ['tsx-s29', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s30', TSX_FILE, /duration 999ms is not in the constant table/],
  ['css-s26', CSS_FILE, /easing for 150ms is not in the table/],
  ['css-s27', CSS_FILE, /font-size violates the contract.*2em/],
  ['css-s28', CSS_FILE, /font-size violates the contract.*2em/],
  ['css-s29', CSS_FILE, /font-size violates the contract.*3em/],
  ['css-s30', CSS_FILE, /px literal.*5px/],
  ['css-s31', CSS_FILE, /px literal.*6px/],
  ['tsx-s31', TSX_FILE, /bare hex color.*#ff0000/],
  ['tsx-s31', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['tsx-s32', TSX_FILE, /easing for 150ms is not in the table/],
  ['tsx-s33', TSX_FILE, /bare number in inline box property.*margin: 5/],
  ['tsx-s34', TSX_FILE, /bare number in inline box property.*margin: 6/],
  ['tsx-s35', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s36', TSX_FILE, /bare number in inline box property.*margin/],
  ['tsx-s37', TSX_FILE, /bare number in inline box property.*margin: '1px'/],
  ['tsx-s38', TSX_FILE, /bare number in inline box property.*gap: '1px'/],
  ['css-s32', CSS_FILE, /bare hex color.*#ff0000/],
  ['css-s33', CSS_FILE, /bare hex color.*#ff0000/],
  ['css-s33', CSS_FILE, /bare hex color.*#00ff00/],
  ['css-s34', CSS_FILE, /px literal.*7px/],
  ['css-s35', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s36', CSS_FILE, /duration 999ms is not in the constant table/],
  ['css-s37', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s38', CSS_FILE, /duration 999ms is not in the constant table/],
  ['css-s39', CSS_FILE, /duration 999MS is not in the constant table/],
  ['tsx-s39', TSX_FILE, /bare hex color.*#ff0000/],
  ['tsx-s40', TSX_FILE, /hex fallback violates the contract.*#b7493f/],
  ['tsx-s40', TSX_FILE, /inline reference to a token outside the guest contract: var\(--bogus-token\)/],
  ['tsx-s41', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s42', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['css-s40', CSS_FILE, /bare hex color.*#ff0000/],
  ['css-s41', CSS_FILE, /hex fallback violates the contract.*#ff1234/],
  ['css-s42', CSS_FILE, /bare named color red/],
  ['css-s43', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s44', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s45', TSX_FILE, /bare number in inline box property.*margin: 5/],
  ['css-s46', CSS_FILE, /bare hex color.*#ff0000/],
  ['tsx-s46', TSX_FILE, /bare number in inline box property.*margin/],
  ['tsx-s47', TSX_FILE, /bare number in inline box property.*margin/],
  ['css-s48', CSS_FILE, /px literal.*8px/],
  ['css-s49', CSS_FILE, /px literal.*4PX/],
  ['css-s50', CSS_FILE, /px literal.*5PX/],
  ['css-r9-oklab', CSS_FILE, /color function/],
  ['css-r9-hwb', CSS_FILE, /color function/],
  ['css-r9-fb-oklab', CSS_FILE, /color function/],
  ['tsx-r9-fb-hwb', TSX_FILE, /color function/],
  ['css-r9-gainsboro', CSS_FILE, /bare named color gainsboro/],
  ['css-r9-ghostwhite', CSS_FILE, /bare named color ghostwhite/],
  ['css-r9-system', CSS_FILE, /bare named color CanvasText/],
  ['tsx-r9-wpx', TSX_FILE, /bare number in inline box property.*width: '5px'/],
  ['tsx-r9-hnum', TSX_FILE, /bare number in inline box property.*height: 12/],
  ['tsx-r9-minw', TSX_FILE, /bare number in inline box property.*minWidth: 4/],
  ['tsx-r9-mt', TSX_FILE, /bare number in inline box property.*marginTop: 4/],
  ['tsx-r9-pl', TSX_FILE, /bare number in inline box property.*paddingLeft: 4/],
  ['tsx-r9-mbe', TSX_FILE, /bare number in inline box property.*marginBlockEnd: 8/],
  ['tsx-r9-qkey', TSX_FILE, /bare number in inline box property.*marginTop/],
  ['tsx-r9-mtml', TSX_FILE, /bare number in inline box property.*marginTop/],
  ['tsx-r9-q1', TSX_FILE, /bare named color.*red/],
  ['tsx-r9-q1', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['tsx-r9-q2', TSX_FILE, /bare named color.*red/],
  ['tsx-r9-q2', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['tsx-r9-q3', TSX_FILE, /bare named color.*red/],
  ['tsx-r9-q3', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['tsx-r9-cmt', TSX_FILE, /bare number in inline box property.*margin: 5/],
  ['css-r9-anim-iso', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-r9-anim-iso', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-r9-tail1b', CSS_FILE, /duration 999ms is not in the constant table/],
  ['css-r9-tail2', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-r9-tail1', TSX_FILE, /duration 999ms is not in the constant table/],
  ['tsx-r9-tail2', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-r10-fs-q', TSX_FILE, /inline fontSize is forbidden/],
  ['tsx-r10-anim-q', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-r10-trans-q', TSX_FILE, /duration 999ms is not in the constant table/],
  ['tsx-r10-tdur-q', TSX_FILE, /duration 999ms is not in the constant table/],
  ['tsx-r10-cmt1', TSX_FILE, /bare number in inline box property.*margin: 8/],
  ['tsx-r10-cmt2', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['tsx-r10-cmt3', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['css-s-r10-200ms', CSS_FILE, /easing for 200ms is not in the table/],
  ['tsx-r10-num-exp', TSX_FILE, /bare number in inline box property.*margin: 1e2/],
  ['tsx-r10-num-hex', TSX_FILE, /bare number in inline box property.*margin: 0x10/],
  ['tsx-r10-num-plus', TSX_FILE, /bare number in inline box property.*margin: [+]4/],
  ['tsx-r10-num-as', TSX_FILE, /bare number in inline box property.*margin: 4 as any/],
  ['tsx-s-r11-ternary-inf', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-s-r11-ternary-ease', TSX_FILE, /easing for 150ms is not in the table/],
  ['tsx-s-r11-color-after', TSX_FILE, /bare named color.*red/],
  ['tsx-s-r11-bg-after', TSX_FILE, /bare named color.*red/],
  ['tsx-s-r11-color-ml', TSX_FILE, /bare named color.*red/],
  ['tsx-s-r11-var-red', TSX_FILE, /named color fallback red/],
  ['tsx-s-r11-canvas-after', TSX_FILE, /bare named color CanvasText/],
  ['tsx-r11-mltag', TSX_FILE, /bare number in inline box property.*margin: 4/],
  ['tsx-r11-sameline', TSX_FILE, /bare number in inline box property.*margin: 5/],
  ['tsx-r11-open', TSX_FILE, /bare number in inline box property.*margin: 6/],
  ['tsx-s-r11-border-radius', TSX_FILE, /bare number in inline box property.*borderRadius: 4/],
  ['tsx-s-r11-border-width', TSX_FILE, /bare number in inline box property.*borderWidth: 2/],
  ['tsx-s-r11-border-top-width', TSX_FILE, /bare number in inline box property.*borderTopWidth: 2/],
  ['tsx-s-r11-grid-gap', TSX_FILE, /bare number in inline box property.*gridGap: 4/],
  ['tsx-s-r11-letter-spacing', TSX_FILE, /bare number in inline box property.*letterSpacing: 2/],
  ['css-s-r11-vendor-anim', CSS_FILE, /infinite is only allowed for oc-shimmer/],
  ['css-s-r11-vendor-trans', CSS_FILE, /duration 999ms is not in the constant table/],
  ['tsx-s-r11-vendor-anim', TSX_FILE, /infinite is only allowed for oc-shimmer/],
  ['tsx-r11-ws-trans', TSX_FILE, /duration 999ms is not in the constant table/],
  ['css-s-old-scrim', CSS_FILE, /color function/],
  ['css-s-raw-15px', CSS_FILE, /font-size violates the contract/],
]

/** The expected violation location set (file:line) — the violation lines in the output must
 *  be **exactly equal** to it: a missed bad sample, a flagged good sample or any extra error
 *  turns red. */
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
  // installed copies must be byte-identical to the source (the checker's invariant check), otherwise unrelated violations leak in
  writeFileSync(join(extRoot, 'panel', 'guest.css'), `${cssFixture.join('\n')}\n`)
  writeFileSync(join(extRoot, 'status', 'guest.css'), `${cssFixture.join('\n')}\n`)

  try {
    // pipe the subprocess stderr explicitly — the default passthrough would flush the
    // fixtures' synthetic "✗ …" lines into the npm test/preflight logs, indistinguishable
    // from a real gate failure.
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

describe('style token gate detection power (bad samples caught, good samples passed)', () => {
  it('the fixture run exits as a violation (exit 1) — the samples do not bypass the gate', () => {
    expect(exitCode).toBe(1)
  })

  it.each(EXPECT_FAILS)('%s hits its dedicated error', (marker, file, message) => {
    const hits = failsAt(file, lineOf(marker))
    expect(hits.length, `expected an error at ${file}:${lineOf(marker)}, actual output:\n${out}`).toBeGreaterThan(0)
    expect(hits.some((l) => message.test(l))).toBe(true)
  })

  it('the violation location set is exact (good samples zero hits — extra or missing errors turn red)', () => {
    const locs = out.split('\n').filter((l) => l.startsWith('✗')).map((l) => {
      const m = /^✗ (.+?:\d+) /.exec(l)
      return m ? m[1] : l
    })
    expect(new Set(locs)).toEqual(EXPECT_LOCS)
    expect(locs.length).toBe(EXPECT_FAILS.length)
    expect(out).not.toMatch(/margin: 9/) // the block-comment and string references are not fed to the gate
    expect(out).not.toMatch(/margin: 11/) // text inside a multi-line block comment is not fed to the gate either
    expect(out).toMatch(new RegExp(`style token gate v2: ${EXPECT_FAILS.length} violations`))
  })

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true })
  })
})


/** Installed-copy invariant: panel/status guest.css must be byte-identical to src/shared/guest.css */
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

describe('style token gate · installed-copy invariant', () => {
  it('all three copies byte-identical → pass (exit 0)', () => {
    const r = runCopiesFixture(() => {})
    expect(r.status).toBe(0)
    expect(r.out).toContain('style token gate v2: pass')
  })

  it('panel/guest.css drifts → fail naming the drift', () => {
    const r = runCopiesFixture(({ panel }) => { writeFileSync(panel, '.ok { color: var(--status-error, #b7493f); }' + String.fromCharCode(10) + '/* drift */' + String.fromCharCode(10)) })
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/panel.*guest[.]css drifted from src.shared.guest[.]css/)
  })

  it('status/guest.css missing → fail naming the missing installed copy', () => {
    const r = runCopiesFixture(({ status }) => { rmSync(status, { force: true }) })
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/status.*guest[.]css missing staged copy/)
  })
})


