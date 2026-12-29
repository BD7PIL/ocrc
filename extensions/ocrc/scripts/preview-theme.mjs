#!/usr/bin/env node
/**
 * Generate the preview.html host-token blocks from the REAL local openchamber
 * host palettes (dev tool, not part of the build — same status as
 * scripts/preview.mjs).
 *
 *   node scripts/preview-theme.mjs
 *
 * Why: the preview harness paints a detached guest frame, so it must define
 * the semantic tokens applyHostReady would inject. Hand-approximated tables
 * cannot back style verdicts — every value in the generated blocks carries a
 * provenance header and comes from one of these sources, in order:
 *
 *   1. Theme files inside the installed desktop app's asar
 *      (THEME/themes/openchamber-light.json + openchamber-dark.json).
 *      Accepted shapes: a flat `--token: value` map, an SDK-token-key map
 *      (`{ "background": … }`, resolved through the installed SDK dist
 *      TOKEN_VARS exactly like scripts/check-style-tokens.mjs), or a
 *      `{ tokens: … }` wrapper.
 *   2. Live capture from the local UI (the asar layout no longer ships those
 *      files in current host versions): the port comes from `desktopLocalPort`
 *      in the openchamber settings file — that ONE key is read and nothing
 *      else; the file's contents are never logged, echoed or stored. A local
 *      Edge/Chrome is driven headless over CDP, the client's theme preference
 *      is switched in its own throwaway browser profile (localStorage is
 *      per-client; the desktop app's own state is never touched), and the
 *      computed values are read off :root for both palettes.
 *
 * Completeness: the capture set is the semantic tokens the guest's var()
 * usages actually reference (plus --surface-background, the plane the harness
 * itself paints). Kit-internal alias name-forms (--oc-*, --oc-sdk-*,
 * --oc-scrollbar-*) are out of capture scope — they are counted and marked
 * unverified, never emitted as values. A source that cannot yield every
 * required token is skipped; if NO source can, the tool exits non-zero. It
 * never writes a partial or all-unverified table.
 *
 * Output: the two <style> blocks between the preview-theme:generated markers
 * in scripts/preview.html. Provenance headers use generic naming only — no
 * user paths, hostnames, ports or credential-shaped values.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const extRoot = dirname(scriptDir)
const previewHtml = join(scriptDir, 'preview.html')
const MARK_START = '<!-- preview-theme:generated:start -->'
const MARK_END = '<!-- preview-theme:generated:end -->'

/** The semantic tokens the guest references (guest.css + preview harness
 *  plane), in a fixed output order — derived the same way the style gate
 *  derives its whitelist scan, name-form = the host names, not the --oc-*
 *  aliases. */
const CAPTURE_SET = [
  '--surface-background',
  '--surface-elevated',
  '--surface-foreground',
  '--surface-muted',
  '--surface-muted-foreground',
  '--interactive-border',
  '--interactive-hover',
  '--interactive-active',
  '--interactive-selection',
  '--interactive-selection-foreground',
  '--status-success',
  '--status-warning',
  '--status-error',
  '--status-info',
  '--font-mono',
  '--radius',
]
const CAPTURE_SET_SET = new Set(CAPTURE_SET)
const THEMES = ['light', 'dark']

const fail = (message) => {
  throw new Error(`preview-theme: ${message}`)
}

/* ── Source 1: theme files inside the installed app's asar ──────────────── */

const asarCandidates = () => {
  const out = []
  if (process.env.OCRC_OPENCHAMBER_ASAR) out.push(process.env.OCRC_OPENCHAMBER_ASAR)
  const programs = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : null
  for (const base of [programs, '/Applications', join(homedir(), '.local')]) {
    if (!base || !existsSync(base)) continue
    out.push(join(base, '@openchamberelectron', 'resources', 'app.asar'))
    out.push(join(base, 'OpenChamber', 'resources', 'app.asar'))
  }
  return out.filter((p) => existsSync(p))
}

/** Extract one archive member with the official CLI (no dependency added to
 *  the tree; npx resolves it). Returns the local file path or null. */
const asarExtractFile = (asar, member, dir) => {
  try {
    // Windows resolves npx through its .cmd shim: Node >= 20 refuses to spawn
    // a .cmd without a shell (and DEP0190 forbids the args-array form), so
    // this is one quoted command string with the shell it needs.
    const cmd = `npx --yes @electron/asar extract-file "${asar}" "${member}"`
    execFileSync(cmd, { cwd: dir, stdio: 'pipe', shell: true })
    const out = join(dir, member.split(/[\\/]/).pop())
    return existsSync(out) ? out : null
  } catch {
    return null
  }
}

/** Resolve the SDK token keys (background/elevated/…) to host name-forms via
 *  the installed SDK dist TOKEN_VARS — the same mapping derivation the style
 *  gate uses. */
const tokenKeyMapFromSdk = () => {
  const file = join(extRoot, 'node_modules', '@openchamber', 'sdk', 'dist', 'ui', 'theme.js')
  if (!existsSync(file)) return null
  const pairs = [...readFileSync(file, 'utf-8').matchAll(/\[\s*'(--[\w-]+)'\s*,\s*'(\w+)'\s*\]/g)].map((m) => [m[1], m[2]])
  return pairs.length > 0 ? pairs : null
}

const readAsarThemeSource = () => {
  const asar = asarCandidates()[0]
  if (!asar) return null
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-preview-theme-'))
  try {
    const files = {}
    for (const theme of THEMES) {
      const extracted = asarExtractFile(asar, `THEME/themes/openchamber-${theme}.json`, dir)
      if (!extracted) return null
      files[theme] = JSON.parse(readFileSync(extracted, 'utf-8'))
    }
    // Accept flat token maps, SDK-key maps and { tokens: … } wrappers; require
    // every captured token — a static file cannot fabricate the missing ones.
    const pairs = tokenKeyMapFromSdk()
    const out = {}
    for (const theme of THEMES) {
      const raw = 'tokens' in files[theme] && typeof files[theme].tokens === 'object' ? files[theme].tokens : files[theme]
      const table = {}
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v !== 'string') continue
        if (k.startsWith('--')) table[k] = v
        else if (pairs) for (const [name, key] of pairs) if (key === k && CAPTURE_SET_SET.has(name)) table[name] = v
      }
      out[theme] = table
    }
    const missing = THEMES.flatMap((t) => CAPTURE_SET.filter((n) => !(n in out[t])))
    if (missing.length > 0) {
      console.error('preview-theme: asar theme files miss semantic groups — falling back to live capture')
      return null
    }
    const version = (() => {
      const pkg = asarExtractFile(asar, 'package.json', dir)
      try { return pkg ? String(JSON.parse(readFileSync(pkg, 'utf-8')).version ?? 'unknown') : 'unknown' } catch { return 'unknown' }
    })()
    return { source: 'asar theme files (THEME/themes/openchamber-*.json)', hostVersion: version, tokens: out }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/* ── Source 2: live capture from the local UI ───────────────────────────── */

/** Port discovery: read ONLY the desktopLocalPort key. The settings file's
 *  contents are never logged, echoed, or stored anywhere. */
const readLocalUiPort = () => {
  const settings = join(homedir(), '.config', 'openchamber', 'settings.json')
  if (!existsSync(settings)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(settings, 'utf-8'))
    return typeof parsed.desktopLocalPort === 'number' ? parsed.desktopLocalPort : undefined
  } catch {
    return undefined
  }
}

const browserCandidates = () => {
  const out = []
  if (process.env.OCRC_PREVIEW_BROWSER) out.push(process.env.OCRC_PREVIEW_BROWSER)
  const pf = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const pf64 = process.env['ProgramFiles'] ?? 'C:\\Program Files'
  out.push(join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'))
  out.push(join(pf64, 'Microsoft\\Edge\\Application\\msedge.exe'))
  out.push(join(pf64, 'Google\\Chrome\\Application\\chrome.exe'))
  if (process.platform !== 'win32') {
    out.push('/usr/bin/microsoft-edge')
    out.push('/usr/bin/google-chrome')
    out.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  }
  return out.filter((p) => existsSync(p))
}

/** Minimal CDP driver over the built-in WebSocket client (Node >= 22).
 *  The browser is started with an explicit free port (a fixed
 *  `--remote-debugging-port`): the port-file handshake is skipped because
 *  Chromium builds differ in when they write devtools_active_port, while the
 *  HTTP endpoint is up as soon as the browser is. */
const captureLive = async (uiPort) => {
  if (typeof WebSocket === 'undefined') {
    fail('live capture needs the built-in WebSocket client (Node >= 22) — upgrade Node, or provide the asar theme source')
  }
  const browser = browserCandidates()[0]
  if (!browser) fail('no local Edge/Chrome found for headless capture (set OCRC_PREVIEW_BROWSER)')
  const profile = mkdtempSync(join(tmpdir(), 'ocrc-preview-cdp-'))
  const cdpPort = await new Promise((resolve) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
  })
  const proc = spawn(browser, [
    '--headless', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank',
  ], { stdio: 'ignore', detached: true, windowsHide: true })
  proc.unref()
  // A missing/broken browser binary emits 'error' asynchronously; unhandled,
  // it would crash the process before the wait loop can fail cleanly and the
  // finally can remove the throwaway profile.
  proc.on('error', () => {})
  let ws = null
  let wsClosed = false
  try {
    for (let waited = 0; ; waited += 500) {
      if (waited >= 20000) fail('the headless browser did not expose its CDP endpoint')
      await new Promise((r) => setTimeout(r, 500))
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`)
        if (res.ok) break
      } catch { /* not up yet */ }
    }
    // Throwaway profile: the client has no theme preference yet, so the host
    // default (light) renders first; dark is forced through the client's own
    // per-profile localStorage, then everything is read back.
    let cdpId = 0
    const pending = new Map()
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = ++cdpId
      // The per-request timer is cleared the moment the reply settles the
      // request — an un-cleared timer would keep the Node process alive up
      // to 20 s after the table is written.
      const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP ${method} timed out`)) } }, 20000)
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        reject(err)
      }
    }).then((msg) => msg.result ?? msg)
    const waitAndProbe = async (expr, tries = 60) => {
      for (let i = 0; i < tries; i++) {
        await new Promise((r) => setTimeout(r, 500))
        try {
          const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
          if (res?.result?.value) return res.result.value
        } catch { /* evaluation during navigation — retry */ }
      }
      return null
    }
    const readTokens = `(() => {
      const cs = getComputedStyle(document.documentElement);
      const names = ${JSON.stringify(CAPTURE_SET)};
      const out = {};
      for (const n of names) out[n] = cs.getPropertyValue(n).trim();
      return document.readyState === 'complete' && names.every((n) => out[n]) ? out : null;
    })()`
    const forceTheme = (mode) => `(() => {
      localStorage.setItem('themeMode', ${JSON.stringify(mode)});
      localStorage.setItem('useSystemTheme', 'false');
      localStorage.setItem('selectedThemeId', 'openchamber-' + ${JSON.stringify(mode)});
      localStorage.setItem('selectedThemeVariant', ${JSON.stringify(mode)});
      // The client reads its theme preference from the per-runtime v2 key
      // (written on first boot with the host default); the flat keys alone do
      // not win over it.
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith('openchamber.theme.v2:')) {
          localStorage.setItem(k, JSON.stringify({ themeMode: ${JSON.stringify(mode)}, lightThemeId: 'openchamber-light', darkThemeId: 'openchamber-dark' }));
        }
      }
      location.reload();
      return true;
    })()`
    const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json())
    const page = list.find((t) => t.type === 'page')
    if (!page) fail('the headless browser exposed no page target')
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    }
    ws.onclose = () => { wsClosed = true }
    const navigate = async (url) => {
      await send('Page.navigate', { url })
    }
    await send('Page.enable', {})
    await send('Runtime.enable', {})
    const url = `http://127.0.0.1:${uiPort}/`
    await navigate(url)
    const light = await waitAndProbe(readTokens)
    if (!light) fail('the local UI did not render its tokens — is the openchamber host running?')
    await send('Runtime.evaluate', { expression: forceTheme('dark'), returnByValue: true })
    await navigate(url)
    const dark = await waitAndProbe(readTokens)
    if (!dark) fail('the local UI did not render the dark palette')
    return { source: 'local openchamber host, computed UI tokens (openchamber-light + openchamber-dark)', hostVersion: 'unknown', tokens: { light, dark } }
  } finally {
    if (ws && !wsClosed) { try { ws.send(JSON.stringify({ id: 90000, method: 'Browser.close', params: {} })) } catch { /* already gone */ } }
    try { proc.kill() } catch { /* already gone */ }
    // The dying browser may hold file locks in the throwaway profile (Windows).
    await new Promise((r) => setTimeout(r, 500))
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }) } catch { /* leftover temp dir */ }
  }
}

/* ── Emit ────────────────────────────────────────────────────────────────── */

const capturedAt = new Date().toISOString().slice(0, 10)

const block = (theme, tokens, captured, aliasCount) => {
  const selector = theme === 'dark' ? 'html[data-preview-theme="dark"]' : ':root'
  const lines = [
    `<style id="preview-host-${theme}">`,
    '  /* Generated by scripts/preview-theme.mjs — provenance: ' + captured.source,
    `     host app ${captured.hostVersion}, captured ${capturedAt}. Values are the host's real`,
    '     semantic tokens for this palette; nothing here is hand-approximated.',
    '     Out of capture scope (counted, unverified — do not restyle against this):',
    `     ${aliasCount} kit-internal alias name-form(s) referenced by the guest css. */`,
    `  ${selector} {`,
    '    /* applyHostReady writes the root text color and the html font size',
    '       inline in the real app; the detached preview mirrors both, and the',
    '       host shell paints the plane behind the transparent guest frame. */',
    '    color: var(--surface-foreground);',
    '    background: var(--surface-background);',
  ]
  for (const name of CAPTURE_SET) lines.push(`    ${name}: ${tokens[name]};`)
  lines.push('  }')
  lines.push('  html { font-size: 14px; }')
  lines.push('</style>')
  return lines.join('\n')
}

const aliasNameForms = () => {
  const css = readFileSync(join(extRoot, 'src', 'shared', 'guest.css'), 'utf-8')
  const names = new Set()
  for (const m of css.matchAll(/var\(\s*(--oc-sdk-[\w-]+|--oc-scrollbar-[\w-]+|--oc-[\w-]+)/g)) names.add(m[1])
  return names.size
}

const run = async () => {
  if (!existsSync(previewHtml)) fail('preview.html not found next to this script')
  const html = readFileSync(previewHtml, 'utf-8')
  if (!html.includes(MARK_START) || !html.includes(MARK_END)) {
    fail(`preview.html carries no ${MARK_START} / ${MARK_END} markers`)
  }
  const aliasCount = aliasNameForms()
  let captured = readAsarThemeSource()
  if (!captured) {
    const port = readLocalUiPort()
    if (port === undefined) fail('could not locate local UI port (no desktopLocalPort key) and no usable asar theme source')
    captured = await captureLive(port)
    // Best-effort host version for the provenance header (generic source).
    const asar = asarCandidates()[0]
    if (asar) {
      const dir = mkdtempSync(join(tmpdir(), 'ocrc-preview-theme-'))
      const pkg = asarExtractFile(asar, 'package.json', dir)
      if (pkg) {
        try { captured.hostVersion = String(JSON.parse(readFileSync(pkg, 'utf-8')).version ?? 'unknown') } catch { /* stays unknown */ }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
  for (const theme of THEMES) {
    const missing = CAPTURE_SET.filter((n) => !captured.tokens[theme]?.[n])
    if (missing.length > 0) fail(`missing semantic group in the ${theme} source: ${missing.join(', ')}`)
  }
  const generated = [MARK_START, ...THEMES.map((t) => block(t, captured.tokens[t], captured, aliasCount)), MARK_END].join('\n')
  const start = html.indexOf(MARK_START)
  const end = html.indexOf(MARK_END)
  const updated = html.slice(0, start) + generated + html.slice(end + MARK_END.length)
  writeFileSync(previewHtml, updated)
  console.log(`preview-theme: captured ${CAPTURE_SET.length} semantic tokens x ${THEMES.length} themes (${captured.source}; host app ${captured.hostVersion})`)
  console.log(`preview-theme: ${aliasCount} alias name-form(s) out of capture scope — unverified, not emitted`)
  console.log(`preview-theme: regenerated the blocks in ${previewHtml}`)
}

try {
  await run()
} catch (err) {
  // fail() throws so every cleanup finally on the way (live capture: browser
  // close + throwaway CDP profile removal) has already run by the time the
  // error surfaces here.
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
