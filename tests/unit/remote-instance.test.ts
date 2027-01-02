import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_APP_VERSION,
  DEFAULT_ENGINE_CANDIDATES,
  DEFAULT_ENGINE_PIN,
  MIN_ENGINE_VERSION,
  NODE_RUNTIME,
  RECONNECT_DEFAULTS,
  buildEngineProbeCommand,
  buildForwardArgs,
  buildInstanceServeCommand,
  buildInstanceStatusCommand,
  buildInstanceStopCommand,
  buildSshExecArgs,
  buildTerminalProbeCommand,
  decideUpgrade,
  errorLineFromLog,
  hostKeyFailureHint,
  instancePaths,
  judgeEngineCompat,
  isSupportedEngineVersion,
  judgeInstanceVersion,
  normalizeEngineVersion,
  parseEngineProbe,
  parseTerminalProbe,
  quoteRemotePath,
  pickV2Engine,
  provisionActions,
  engineErrorLine,
  renderExports,
  withCompatRetry,
} from '../../src/core/remote-instance.js'
import { COLD_PROBE_COOLDOWN_MS, coldProbeDue } from '../../src/core/remote-instance-bridge.js'

/** Pin the decisions and the shell lines; the ssh transport and the real-host
 *  walk live in the acceptance script. The two failures these tests exist for
 *  are both silent in production: a v1 engine sneaking in (openchamber dies on
 *  its own gate) and a PATH-resolved binary (we point at the wrong opencode). */

describe('the engine v2 gate', () => {
  it('accepts only major=2 and >= 2.0.20 (the same criterion as openchamber compatibility.js)', () => {
    expect(isSupportedEngineVersion('2.0.20')).toBe(true)
    expect(isSupportedEngineVersion('2.0.27')).toBe(true)
    expect(isSupportedEngineVersion('2.1.0')).toBe(true)
    expect(isSupportedEngineVersion('2.0.19')).toBe(false)
    expect(isSupportedEngineVersion('1.18.32')).toBe(false)
    expect(isSupportedEngineVersion('3.0.0')).toBe(false)
    expect(isSupportedEngineVersion('')).toBe(false)
    expect(isSupportedEngineVersion('opencode v2.0.27')).toBe(true)
  })

  it('version normalization accepts `opencode v2.0.27` / `v2.0.27` / a bare version', () => {
    expect(normalizeEngineVersion('opencode v2.0.27')).toBe('2.0.27')
    expect(normalizeEngineVersion('v2.0.27')).toBe('2.0.27')
    expect(normalizeEngineVersion('2.0.27')).toBe('2.0.27')
    expect(normalizeEngineVersion('(no output)')).toBe('')
  })

  it('the probe command looks only at the candidate absolute paths, never PATH', () => {
    const cmd = buildEngineProbeCommand()
    for (const candidate of DEFAULT_ENGINE_CANDIDATES) {
      // $HOME must stay expandable by the peer shell (quote only the remainder).
      const rendered = candidate.startsWith('$HOME/') ? `"$HOME"'${candidate.slice('$HOME'.length)}'` : `'${candidate}'`
      expect(cmd).toContain(rendered)
    }
    expect(cmd).toContain('[ -x "$c" ]')
    expect(cmd).toContain('--version 2>/dev/null | head -1')
    // Apart from those candidate paths, no bare opencode may appear in the
    // command (that is how the v1 on PATH used to sneak in).
    let rest = cmd
    for (const candidate of DEFAULT_ENGINE_CANDIDATES) {
      const rendered = candidate.startsWith('$HOME/') ? `"$HOME"'${candidate.slice('$HOME'.length)}'` : `'${candidate}'`
      rest = rest.replaceAll(rendered, '')
    }
    expect(rest.includes('opencode')).toBe(false)
  })

  it('candidate path quoting: $HOME expands, the rest cannot be re-read by the shell, a user pin passes through verbatim', () => {
    expect(quoteRemotePath('$HOME/.local/bin/opencode')).toBe(`"$HOME"'/.local/bin/opencode'`)
    expect(quoteRemotePath('~/bin/x')).toBe(`"$HOME"'/bin/x'`)
    expect(quoteRemotePath('~')).toBe('"$HOME"')
    expect(quoteRemotePath('/opt/x/opencode')).toBe(`'/opt/x/opencode'`)
    // Metacharacters in a user pin must not cross into the remote shell.
    expect(quoteRemotePath('/tmp/a;rm -rf b')).toBe(`'/tmp/a;rm -rf b'`)
    expect(quoteRemotePath("/tmp/it's")).toBe(`'/tmp/it'\\''s'`)
    // Real-bug regression: single-quoting the whole $HOME path made the peer
    // test a literal path, reporting "no engine at all" while a v1 clearly
    // existed on the machine.
    const cmd = buildEngineProbeCommand(['$HOME/.local/bin/opencode'])
    expect(cmd).not.toContain(`'$HOME/.local/bin/opencode'`)
  })

  it('probe output parsing: path<TAB>version, tolerating CRLF and an empty version', () => {
    const stdout = [
      '/home/demo/.ocrc/remote/engine/opencode\topencode v2.0.27',
      '/home/demo/.opencode/bin/opencode\t',
      '',
      'garbage-without-tab',
      '/usr/bin/opencode\t1.18.32\r',
    ].join('\n')
    const parsed = parseEngineProbe(stdout)
    expect(parsed.map((c) => [c.path, c.version])).toEqual([
      ['/home/demo/.ocrc/remote/engine/opencode', '2.0.27'],
      ['/home/demo/.opencode/bin/opencode', ''],
      ['/usr/bin/opencode', '1.18.32'],
    ])
  })

  it('the real EL7 shape: when v1 and v2 coexist it picks v2 (order-independent)', () => {
    const v1 = { path: '/home/demo/.local/bin/opencode', version: '1.18.32', raw: '1.18.32' }
    const v2 = { path: '/home/demo/.ocrc-accept/package/bin/opencode', version: '2.0.27', raw: 'opencode v2.0.27' }
    expect(pickV2Engine([v1, v2])).toEqual({ ok: true, candidate: v2 })
    expect(pickV2Engine([v2, v1])).toEqual({ ok: true, candidate: v2 })
  })

  it('v1-only is a hard refusal that surfaces both the version and the path (no silent fallback)', () => {
    const pick = pickV2Engine([{ path: '/home/demo/.local/bin/opencode', version: '1.18.32', raw: '1.18.32' }])
    expect(pick.ok).toBe(false)
    if (!pick.ok) {
      expect(pick.error).toContain(`≥ ${MIN_ENGINE_VERSION}`)
      expect(pick.error).toContain('/home/demo/.local/bin/opencode')
      expect(pick.error).toContain('1.18.32')
    }
  })

  it('with nothing found it lists the candidate paths and promises no push-install (the reuse path must not misreport either)', () => {
    const pick = pickV2Engine([])
    expect(pick.ok).toBe(false)
    if (!pick.ok) {
      expect(pick.error).toContain('no acceptable OpenCode v2 was found on the remote machine')
      expect(pick.error).toContain('candidates')
      expect(pick.error).not.toContain('install at panel time')
      expect(pick.error).not.toContain('check and install')
    }
  })

  it('second-branch errors carry their own prefix; provisionActions/engineErrorLine must not wrap them again', () => {
    const pick = pickV2Engine([{ path: '/home/demo/.local/bin/opencode', version: '1.18.32', raw: '1.18.32' }])
    expect(pick.ok).toBe(false)
    if (!pick.ok) {
      expect(engineErrorLine(pick.error)).toBe(pick.error)
      const lines = provisionActions({
        provision: 'reuse', runtime: 'v24.22.0', app: '2.3.3', targetAppVersion: '2.3.3',
        engineOk: false, engineError: pick.error,
      })
      expect(lines.some((l) => l === `FAIL ${pick.error}`)).toBe(true)
      expect(lines.join('\n')).not.toContain('OpenCode version does not meet the requirement')
    }
  })
})

describe('install locations and scripts (our namespace, never touching pre-existing user installs)', () => {
  it('all paths are pinned and live under ~/.ocrc/remote', () => {
    const p = instancePaths('2.3.3')
    expect(p.root).toBe('$HOME/.ocrc/remote')
    expect(p.node).toBe(`$HOME/.ocrc/remote/runtime/node-v${NODE_RUNTIME.version}/bin/node`)
    expect(p.cli).toBe('$HOME/.ocrc/remote/openchamber/2.3.3/lib/node_modules/@openchamber/web/bin/cli.js')
    // Never points at user directories such as .opencode/bin or .local/bin.
    expect(p.node.startsWith('$HOME/.ocrc/remote/')).toBe(true)
    expect(p.cli.startsWith('$HOME/.ocrc/remote/')).toBe(true)
  })

  it('runtime and app both go through control-side preparation + push; the peer scripts contain no fetch or package install', async () => {
    // The old `curl … | sha256sum -c` fetch and `npm -g --prefix …` install have
    // been replaced by control-side preparation + push: the peer has no egress,
    // so the remote scripts must contain zero egress commands. The inventory is
    // the source of truth.
    const { offlineScriptInventory, assertOfflineSafe } = await import('../../src/core/remote-instance-push.js')
    const inventory = offlineScriptInventory('2.3.3')
    expect(inventory.map((i) => i.what)).toEqual(['runtime-probe', 'app-probe', 'engine-probe', 'runtime-push', 'engine-push', 'app-push', 'app-slots-list', 'app-slots-prune', 'staging-cleanup'])
    for (const { what, script } of inventory) expect(() => assertOfflineSafe(script, what)).not.toThrow()
  })
})

describe('start/stop scripts and proxy injection', () => {
  const base = {
    appVersion: '2.3.3',
    port: 2610,
    enginePath: '/home/demo/.ocrc/remote/engine/opencode',
    uiPassword: 'pw',
  }

  it('forwards control-side env vars into the serve line (for {env:…} config refs)', () => {
    const line = buildInstanceServeCommand({ ...base, extraEnv: { TAVILY_API_KEY: 'tvly-dev-test' } })
    expect(line).toContain("TAVILY_API_KEY='tvly-dev-test'")
    // Explicit serve vars still win if a passthrough name collides.
    const collide = buildInstanceServeCommand({ ...base, extraEnv: { OPENCODE_BINARY: '/wrong' } })
    expect(collide).toContain("OPENCODE_BINARY='/home/demo/.ocrc/remote/engine/opencode'")
    expect(collide).not.toContain('/wrong')
  })

  it('engine and runtime are absolute paths (no PATH resolution)', () => {
    const line = buildInstanceServeCommand(base)
    expect(line).toContain("OPENCODE_BINARY='/home/demo/.ocrc/remote/engine/opencode'")
    expect(line).toContain(`$HOME/.ocrc/remote/runtime/node-v${NODE_RUNTIME.version}/bin/node`)
    expect(line).toContain('serve --hostname 127.0.0.1 --port 2610')
    // No `export PATH=` trick that would let the v1 on PATH back in.
    expect(line).not.toContain('export PATH=')
  })

  it('bind=lan listens on 0.0.0.0; a missing UI password is a hard refusal (an exposed surface must have a gate)', () => {
    expect(buildInstanceServeCommand({ ...base, bind: 'lan' })).toContain('serve --hostname 0.0.0.0 --port 2610')
    const { uiPassword, ...noPassword } = base
    expect(() => buildInstanceServeCommand({ ...noPassword, bind: 'lan' })).toThrow(/UI password/)
    // An explicit loopback bind renders the same shape as the default.
    expect(buildInstanceServeCommand({ ...base, bind: 'loopback' })).toContain('serve --hostname 127.0.0.1')
  })

  it('a configured proxy injects HTTPS_PROXY and NO_PROXY always carries 127.0.0.1/localhost (tunnel traffic is never hijacked)', () => {
    const line = buildInstanceServeCommand({ ...base, proxy: { httpsProxy: 'http://127.0.0.1:7890', noProxy: '10.255.0.0/16' } })
    expect(line).toContain("HTTPS_PROXY='http://127.0.0.1:7890'")
    expect(line).toContain("NO_PROXY='10.255.0.0/16,127.0.0.1,localhost'")
    // With no CA configured it does not appear.
    expect(line).not.toContain('NODE_EXTRA_CA_CERTS')

    const withCa = buildInstanceServeCommand({ ...base, proxy: { httpsProxy: 'http://127.0.0.1:7890', caPath: '/home/demo/.ocrc/ca.pem' } })
    expect(withCa).toContain("NODE_EXTRA_CA_CERTS='/home/demo/.ocrc/ca.pem'")
  })

  it('with no proxy configured nothing is injected at all', () => {
    const line = buildInstanceServeCommand(base)
    expect(line).not.toContain('HTTP_PROXY')
    expect(line).not.toContain('NO_PROXY')
    expect(line).not.toContain('NODE_EXTRA_CA_CERTS')
  })

  it('RELAY_HOST=off is injected only when relayHostFor says so (an unconditional off would sever relay for online peers)', () => {
    // Default (online peer): nothing is injected, following the app default —
    // its own config keeps the relay state across restarts.
    expect(buildInstanceServeCommand(base)).not.toContain('OPENCHAMBER_RELAY_HOST')
    // Injected only when the machine truly has no egress and no reverse proxy
    // (dialing one would be futile).
    expect(buildInstanceServeCommand({ ...base, relayHost: 'off' })).toContain("OPENCHAMBER_RELAY_HOST='off'")
  })

  it('the detached form logs to a file and backgrounds itself (panel/CLI path)', () => {
    const line = buildInstanceServeCommand({ ...base, detached: true })
    expect(line).toContain('nohup sh -c')
    // stdin must be detached too: otherwise the backgrounded process keeps
    // holding the ssh channel open and ssh never returns.
    expect(line).toContain('>> $HOME/.ocrc/remote/instance.log 2>&1 < /dev/null &')
  })

  it('stop/status go through the instance\'s own CLI and tolerate "it was never running"', () => {
    expect(buildInstanceStopCommand('2.3.3', 2610)).toContain('stop --port 2610')
    expect(buildInstanceStopCommand('2.3.3', 2610)).toContain('|| true')
    expect(buildInstanceStatusCommand('2.3.3', 2610)).toContain('status --port 2610 --json')
  })
})

describe('control-side forward and instance liveness', () => {
  it('the forward is a single -N -L (plus the -R for egress): failures must be loud and drops must be detectable', () => {
    const args = buildForwardArgs({ host: '192.0.2.10', user: 'user', port: 22, localPort: 4610, remotePort: 2610 })
    expect(args).toContain('-N')
    expect(args.join(' ')).toContain('-L 127.0.0.1:4610:127.0.0.1:2610')
    expect(args).toContain('ExitOnForwardFailure=yes')
    expect(args).toContain('ServerAliveInterval=15')
    expect(args[args.length - 1]).toBe('user@192.0.2.10')
    // The user's pre-existing tunnel sits on the default local port — the
    // forward must be able to change ports.
    expect(buildForwardArgs({ host: 'h', port: 22, localPort: 4610, remotePort: 2610 })).toContain('127.0.0.1:4610:127.0.0.1:2610')
  })

  it('the egress reverse forward rides the same ssh (-R from the peer loopback to the control-side relay)', () => {
    const withRelay = buildForwardArgs({
      host: 'h', port: 22, localPort: 4610, remotePort: 2610,
      reverse: { remotePort: 2711, localPort: 4711 },
    })
    expect(withRelay.join(' ')).toContain('-R 127.0.0.1:2711:127.0.0.1:4711')
    // One connection carries both directions: on a drop the UI and egress fail
    // together and reconnect together, and supervision watches a single place.
    expect(withRelay.join(' ')).toContain('-L 127.0.0.1:4610:127.0.0.1:2610')
    expect(withRelay.filter((a) => a === '-N')).toHaveLength(1)
    // With the proxy disabled no -R may remain.
    const noRelay = buildForwardArgs({ host: 'h', port: 22, localPort: 4610, remotePort: 2610 })
    expect(noRelay.some((a) => a === '-R')).toBe(false)
  })

  it('the /api/version verdict mirrors upstream: a missing api.runtime-url.v1 capability or major<2 is refused', () => {
    const ok = judgeInstanceVersion({
      status: 'ok',
      openchamberVersion: '2.3.3',
      compatibility: { apiVersion: 1, minClientApiVersion: 1, capabilities: ['api.health.v1', 'api.runtime-url.v1'] },
      serverId: 'abc',
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.version).toBe('2.3.3')

    const noCap = judgeInstanceVersion({ status: 'ok', openchamberVersion: '2.3.3', compatibility: { capabilities: ['api.health.v1'] } })
    expect(noCap.ok).toBe(false)
    if (!noCap.ok) expect(noCap.error).toContain('api.runtime-url.v1')

    const old = judgeInstanceVersion({ status: 'ok', openchamberVersion: '1.9.0', compatibility: { capabilities: ['api.runtime-url.v1'] } })
    expect(old.ok).toBe(false)

    const wrong = judgeInstanceVersion({ status: 'ok', message: 'nope' } as never)
    expect(wrong.ok).toBe(false)
    expect(judgeInstanceVersion(undefined).ok).toBe(false)
  })

  it('reconnect defaults: reconnect/restore-on-start on, replay-queued off', () => {
    expect(RECONNECT_DEFAULTS).toEqual({ reconnect: true, restoreOnStart: true, replayQueued: false })
  })

  it('the engine compatibility verdict: the instance\'s self-reported binary+version is the evidence', () => {
    const ok = judgeEngineCompat({ state: 'compatible', version: '2.0.27', binary: '/home/demo/.ocrc/remote/engine/opencode' })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.version).toBe('2.0.27')
      expect(ok.binary).toBe('/home/demo/.ocrc/remote/engine/opencode')
    }
    // When adopting a leftover instance an engine elsewhere also counts — as
    // long as it truly passes the gate.
    const adopted = judgeEngineCompat({ state: 'compatible', version: '2.0.27', binary: '/home/demo/.ocrc-accept/package/bin/opencode' })
    expect(adopted.ok).toBe(true)

    const v1 = judgeEngineCompat({ state: 'compatible', version: '1.18.32', binary: '/home/demo/.local/bin/opencode' })
    expect(v1.ok).toBe(false)
    if (!v1.ok) expect(v1.error).toContain('1.18.32')

    const bad = judgeEngineCompat({ state: 'not-installed', version: '2.0.27', binary: '' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('state=not-installed')

    // A relative path means PATH resolution, which the gate forbids.
    const rel = judgeEngineCompat({ state: 'compatible', version: '2.0.27', binary: 'opencode' })
    expect(rel.ok).toBe(false)
    if (!rel.ok) expect(rel.error).toContain('not an absolute path')
    expect(judgeEngineCompat(undefined).ok).toBe(false)
  })

  it('terminal marking: incompatible / the version gate / a relative path are deterministic failures; checking / missing values are retryable transients', () => {
    const terminalOf = (p: Parameters<typeof judgeEngineCompat>[0]) => {
      const j = judgeEngineCompat(p)
      return j.ok ? 'ok' : (j.terminal ?? false)
    }
    // incompatible = the instance's explicit verdict → terminal on the spot
    // (withCompatRetry stops asking).
    const incompatible = judgeEngineCompat({ state: 'incompatible', version: '2.0.32', binary: '/x/opencode' })
    expect(incompatible.ok).toBe(false)
    if (!incompatible.ok) {
      expect(incompatible.terminal).toBe(true)
      expect(incompatible.state).toBe('incompatible')
    }
    // checking / missing values = the engine subprocess handshake is not
    // settled yet → handed to the retry window (terminal explicitly false).
    expect(terminalOf({ state: 'checking', version: '2.0.32', binary: '/x/opencode' })).toBe(false)
    expect(terminalOf({ version: '2.0.32', binary: '/x/opencode' })).toBe(false)
    // The version gate / a relative path: retries cannot improve them → terminal.
    expect(terminalOf({ state: 'compatible', version: '1.18.32', binary: '/x/opencode' })).toBe(true)
    expect(terminalOf({ state: 'compatible', version: '2.0.27', binary: 'opencode' })).toBe(true)
  })

  it('withCompatRetry (real-host race fix): transient answers are absorbed within the window, terminal answers return immediately', async () => {
    const waits: number[] = []
    const sleep = async (ms: number) => { waits.push(ms) }
    const ok = { ok: true as const, version: '2.1.4', binary: '/home/demo/.ocrc/remote/engine/opencode' }

    // pending → compatible: the first probe is checking (transient), the second
    // is green — there is no third.
    let n = 0
    const probe = async () => (n++ === 0
      ? { ok: false as const, error: 'state=checking', state: 'checking' }
      : ok)
    expect(await withCompatRetry(probe, { sleep })).toEqual(ok)
    expect(n).toBe(2)
    expect(waits).toEqual([2_000])

    // A fetch failure (no state) is transient too: retry until the window is
    // exhausted, then return the last error.
    const flaky = vi.fn(async () => ({ ok: false as const, error: 'fetch failed' }))
    const exhausted = await withCompatRetry(flaky, { attempts: 4, sleep })
    expect(exhausted.ok).toBe(false)
    expect(flaky).toHaveBeenCalledTimes(4)
    expect(waits.slice(1)).toEqual([2_000, 2_000, 2_000])

    // incompatible is an explicit verdict: a single probe, the window is not burned.
    const incompatible = vi.fn(async () => ({ ok: false as const, error: 'state=incompatible', state: 'incompatible', terminal: true }))
    const judged = await withCompatRetry(incompatible, { sleep })
    expect(judged.ok).toBe(false)
    expect(incompatible).toHaveBeenCalledTimes(1)
    expect(waits.length).toBe(4) // no new waits were added
  })

  it('export rendering is deterministic in order, drops empty values, and is single-quote safe', () => {
    expect(renderExports({ B: '2', A: '1', C: undefined, D: '' })).toBe("export A='1' B='2'; ")
    expect(renderExports({ X: "it's" })).toBe("export X='it'\\''s'; ")
    expect(renderExports({})).toBe('')
  })

  it('one-shot ssh exec: no -N, no forwards, the command passed verbatim as the single final argv', () => {
    const args = buildSshExecArgs({ host: '192.0.2.9', port: 2222, user: 'user' }, 'echo "hi there"')
    expect(args).toContain('-p')
    expect(args[args.indexOf('-p') + 1]).toBe('2222')
    expect(args).not.toContain('-N')
    expect(args.some((a) => a.startsWith('-L'))).toBe(false)
    expect(args).toContain('user@192.0.2.9')
    // The command is the last argv: the caller never passes a local shell, so
    // the only injection surface left is the remote's own shell.
    expect(args[args.length - 1]).toBe('echo "hi there"')
    expect(buildSshExecArgs({ host: 'h' }, 'true')[buildSshExecArgs({ host: 'h' }, 'true').length - 1]).toBe('true')
    expect(buildSshExecArgs({ host: 'h' }, 'true')).toContain('22')
  })

  it('host keys: accept-new (TOFU), never a fallback to StrictHostKeyChecking=no', () => {
    for (const args of [
      buildSshExecArgs({ host: 'peer' }, 'true'),
      buildForwardArgs({ host: 'peer', port: 22, localPort: 4610, remotePort: 2610 }),
    ]) {
      expect(args).toContain('StrictHostKeyChecking=accept-new')
      expect(args).not.toContain('StrictHostKeyChecking=no')
    }
  })

  it('host-key pinning: sshKnownHosts injects UserKnownHostsFile (trust comes only from that file)', () => {
    const args = buildSshExecArgs({ host: 'peer', sshKnownHosts: 'C:/keys/peer_known_hosts' }, 'true')
    expect(args).toContain('UserKnownHostsFile=C:/keys/peer_known_hosts')
    const fwd = buildForwardArgs({ host: 'peer', port: 22, localPort: 4610, remotePort: 2610, sshKnownHosts: '/keys/kh' })
    expect(fwd).toContain('UserKnownHostsFile=/keys/kh')
    // Default = the default known_hosts (TOFU), no UserKnownHostsFile is sent.
    expect(buildSshExecArgs({ host: 'peer' }, 'true')).not.toContain('UserKnownHostsFile=')
  })

  it('the host-key failure message carries its own repair command; unrelated failures get no hint', () => {
    const changed = hostKeyFailureHint('peer.example', "Warning:REMOTE HOST IDENTIFICATION HAS CHANGED!\nSSH failed")
    expect(changed).toContain('ssh-keygen -R peer.example')
    expect(changed).toContain('sshKnownHosts')
    const verifyFail = hostKeyFailureHint('peer.example', 'Host key verification failed.')
    expect(verifyFail).toContain('ssh-keygen -R peer.example')
    expect(hostKeyFailureHint('peer.example', 'Permission denied (publickey,password)')).toBe('')
    expect(hostKeyFailureHint('peer.example', '')).toBe('')
  })

  it('terminal probe: requiring the .node directly surfaces the real error; both the nested and hoisted node-pty layouts are checked (2.11.2 regression)', () => {
    const cmd = buildTerminalProbeCommand('2.3.3')
    // Require the .node directly and build the path per platform/arch (the
    // node-pty loader's "Cannot find module ./prebuilds/linux-x64/pty.node"
    // line is misleading — the file is right there and the real error is a
    // GLIBC/GLIBCXX mismatch at dlopen time).
    expect(cmd).toContain("process.platform+'-'+process.arch+'/pty.node'")
    expect(cmd).toContain('node-pty')
    // $HOME must stay expandable by the remote shell (single-quoting the whole
    // path tests a nonexistent literal).
    expect(cmd).toContain(`"$HOME"'/.ocrc/remote/openchamber/2.3.3/lib/node_modules/@openchamber/web/node_modules/node-pty'`)
    expect(cmd).not.toContain("'$HOME/.ocrc/remote")
    // The npm layout is not guaranteed: an npm ci tree hoists node-pty **up**
    // to lib/node_modules (the 2.11.2 package only has the hoisted layout) —
    // checking only the nested path would misreport a fully installed machine
    // as terminal-unavailable.
    expect(cmd).toContain(`"$HOME"'/.ocrc/remote/openchamber/2.3.3/lib/node_modules/node-pty'`)
    // Neither location present = the app tree is not installed — say so
    // plainly instead of borrowing the loader's misleading wording.
    expect(cmd).toContain('no node-pty in the app tree')
    expect(cmd).toContain("console.log('terminal-ok')")
    expect(cmd).toContain('terminal-unavailable: ')
    expect(cmd).toContain('runtime not in place')

    expect(parseTerminalProbe('terminal-ok\n')).toEqual({ ok: true })
    expect(parseTerminalProbe('')).toEqual({ ok: false, reason: '(no output)' })
    const bad = parseTerminalProbe('terminal-unavailable: /lib64/libc.so.6: version `GLIBC_2.28\' not found\n')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.reason).toContain('GLIBC_2.28')
    // Any other output (for example node's own errors) also counts as
    // unavailable and is carried verbatim.
    const noise = parseTerminalProbe('some other failure\n')
    expect(noise.ok).toBe(false)
    if (!noise.ok) expect(noise.reason).toBe('some other failure')
  })
})

describe('errorLineFromLog — picking the human-readable line from a failed-start log', () => {
  // Verbatim from the 2.11.2 field incident: the old implementation took the
  // last 3 lines, filtering the real error into three lines of tail noise.
  const fieldSample = [
    'node:internal/modules/cjs/loader:1221',
    '  throw err;',
    '  ^',
    "Error: Cannot find module '/home/demo/.ocrc/remote/openchamber/2.11.2/lib/node_modules/@openchamber/web/bin/cli.js'",
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1219:15)',
    '    at Module._load (node:internal/modules/cjs/loader:1043:27)',
    '    at node:internal/main/run_main_module:23:47 {',
    '  requireStack: []',
    '}',
    'Node.js v24.22.0',
  ]

  it('the first Error line wins (field regression: Cannot find module is no longer crowded out by requireStack)', () => {
    expect(errorLineFromLog(fieldSample))
      .toBe("Error: Cannot find module '/home/demo/.ocrc/remote/openchamber/2.11.2/lib/node_modules/@openchamber/web/bin/cli.js'")
  })

  it('TypeError/custom errors are judged the same; blank lines and \\r are tolerated', () => {
    expect(errorLineFromLog(['\r', 'TypeError: Cannot read properties of undefined', '    at x', '']))
      .toBe('TypeError: Cannot read properties of undefined')
  })

  it('with no Error line it returns the first non-noise line; all-noise returns empty', () => {
    expect(errorLineFromLog(['', 'FATAL: engine failed to start', 'Node.js v24.22.0'])).toBe('FATAL: engine failed to start')
    expect(errorLineFromLog(['  requireStack: []', '}', 'Node.js v24.22.0', 'node:internal/x:1', '  throw err;', '  ^'])).toBe('')
    expect(errorLineFromLog([])).toBe('')
  })
})

describe('upgrade target decision (channel latest)', () => {
  it('the default takes the channel latest; from ≠ target means upgrade', () => {
    const d = decideUpgrade({ from: '2.3.3', latest: { version: '2.5.0' } })
    expect(d).toEqual({ action: 'upgrade', to: '2.5.0' })
  })

  it('already at the channel latest → noop; re-installing the same version must not create noise', () => {
    const d = decideUpgrade({ from: '2.5.0', latest: { version: '2.5.0' } })
    expect(d.action).toBe('noop')
    if (d.action === 'noop') expect(d.detail).toContain('2.5.0')
  })

  it('an unresolvable channel → refuse without writing anything (an honest error, no guessed version)', () => {
    const d = decideUpgrade({ from: '2.3.3', latest: { error: 'HTTP 403' } })
    expect(d.action).toBe('refuse')
    if (d.action === 'refuse') expect(d.detail).toContain('HTTP 403')
  })

  it('an explicit to pins the decision without consulting the channel; an illegal version string refuses outright', () => {
    expect(decideUpgrade({ from: '2.3.3', to: '2.4.0' })).toEqual({ action: 'upgrade', to: '2.4.0' })
    const bad = decideUpgrade({ from: '2.3.3', to: 'latest' })
    expect(bad.action).toBe('refuse')
    const same = decideUpgrade({ from: '2.4.0', to: '2.4.0' })
    expect(same.action).toBe('noop')
  })

  it('neither to nor channel information → refuse', () => {
    expect(decideUpgrade({ from: '2.3.3' }).action).toBe('refuse')
  })

  it('explicit downgrade (to < from) refuses with zero writes and points to rollback', () => {
    const d = decideUpgrade({ from: '2.5.0', to: '2.3.3' })
    expect(d.action).toBe('refuse')
    if (d.action === 'refuse') {
      expect(d.to).toBe('2.5.0')
      expect(d.detail).toContain('cannot downgrade from 2.5.0 to 2.3.3')
      expect(d.detail).toContain('rollback')
    }
  })

  it('multi-digit semver compares numerically (2.10.0 > 2.9.0 is an upgrade, not a lexicographical downgrade)', () => {
    expect(decideUpgrade({ from: '2.9.0', to: '2.10.0' })).toEqual({ action: 'upgrade', to: '2.10.0' })
    const down = decideUpgrade({ from: '2.10.0', to: '2.9.0' })
    expect(down.action).toBe('refuse')
    expect(decideUpgrade({ from: '2.10.0', to: '2.10.0' }).action).toBe('noop')
  })
})

describe('cold-state recognition', () => {
  it('cooldown: never-probed is immediately due; within 5 minutes no re-probe; past the cooldown it re-probes', () => {
    const now = 1_000_000_000_000
    expect(coldProbeDue(undefined, now)).toBe(true)
    expect(coldProbeDue(now, now)).toBe(false)
    expect(coldProbeDue(now - 4 * 60_000, now)).toBe(false)
    expect(coldProbeDue(now - 5 * 60_000 - 1, now)).toBe(true)
    expect(COLD_PROBE_COOLDOWN_MS).toBe(5 * 60_000)
  })
})

describe('version constants (last-resort fallbacks, aligned manually with the major version)', () => {
  // Pin the **exact values**, not just the shape: nothing updates these two
  // constants automatically — the CI bump-pin job only writes the GitHub repo
  // variable `OCRC_V2_PIN` and never touches this file (the repo variable and
  // the same-named runtime env var are not connected either). Drift can only
  // be surfaced by this assertion, in front of a human.
  it('DEFAULT_APP_VERSION is pinned at 2.11.0 (the fallback for offline/failed discovery; it does not decide how far upgrades can go)', () => {
    expect(DEFAULT_APP_VERSION).toBe('2.11.0')
    expect(DEFAULT_APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('DEFAULT_ENGINE_PIN is pinned at 2.6.4 (resolveEnginePin\'s last-resort fallback, not latest)', () => {
    expect(DEFAULT_ENGINE_PIN).toBe('2.6.4')
    expect(DEFAULT_ENGINE_PIN).not.toBe('latest')
  })
})
