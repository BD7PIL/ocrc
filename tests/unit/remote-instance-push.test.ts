import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { APP_CLI_REL, DEFAULT_ENGINE_PIN, NODE_RUNTIME, instancePaths } from '../../src/core/remote-instance.js'
import {
  APP_PACKAGE,
  appCacheDir,
  appPayloadPath,
  appTreeDir,
  assertOfflineSafe,
  buildAppProbeCommand,
  buildAppPushScript,
  buildCrossInstallInvocation,
  buildDeployedEngineProbeCommand,
  buildEnginePushScript,
  buildOfflineGuardExports,
  buildPackInvocation,
  buildRuntimeProbeCommand,
  buildWindowsCommandLine,
  buildRuntimePushScript,
  engineBinaryPath,
  engineCacheDir,
  findAppPackageDir,
  findEgressCommands,
  findOutboundConnects,
  normalizeTreeLayout,
  npmBinary,
  offlineScriptInventory,
  parseShasumsLine,
  resolveEnginePin, resolveEnginePinWithSource,
  runtimeCacheDir,
  runtimePayloadPath,
  sha512Base64,
  sha512Hex,
  stdinRunTransport,
  wrapForTrace,
} from '../../src/core/remote-instance-push.js'

/**
 * The peer has no public egress, so offline installability must be an asserted
 * property, not a prayer:
 *   · every remote script line sent out must contain no egress command
 *     (`assertOfflineSafe`);
 *   · placement must be atomic and never silently overwrite (`.ocrc-bak` +
 *     same-filesystem mv);
 *   · a tree cross-installed on the control side must be normalized to the
 *     Linux prefix shape, otherwise peer paths drift with the control side's
 *     platform.
 */

describe('control-side cross-installed tree (npm platform selection + normalization)', () => {
  it('the npm binary is named per platform (npm.cmd on Windows, sparing a shell round-trip)', () => {
    expect(npmBinary('win32')).toBe('npm.cmd')
    expect(npmBinary('linux')).toBe('npm')
    expect(npmBinary('darwin')).toBe('npm')
  })

  it('cross-install explicitly selects linux-x64/glibc and pins the version', () => {
    const inv = buildCrossInstallInvocation('2.3.3', '/cache/tree', 'linux')
    expect(inv.cmd).toBe('npm')
    expect(inv.args).toEqual([
      'install', '-g', '--prefix', '/cache/tree',
      '--os=linux', '--cpu=x64', '--libc=glibc',
      '--no-audit', '--no-fund', '--loglevel=error',
      `${APP_PACKAGE}@2.3.3`,
    ])
    // No `latest`/bare-package "follow upstream" forms may appear.
    expect(inv.args.join(' ')).not.toContain(`${APP_PACKAGE} `)
    expect(inv.args.join(' ')).not.toMatch(/@latest\b/)
    // npm.cmd can only start through a shell (spawning a .cmd directly is EINVAL on Windows).
    expect(inv.needsShell).toBe(false)
    expect(buildCrossInstallInvocation('2.3.3', 'C:\\cache\\tree', 'win32').needsShell).toBe(true)
    expect(buildPackInvocation('tree', 'x.tgz').needsShell).toBe(false)
  })

  it('the Windows command line quotes only arguments that may contain spaces', () => {
    expect(buildWindowsCommandLine('npm.cmd', ['install', '-g', '--prefix', 'C:\\a b\\tree', '@openchamber/web@2.3.3']))
      .toBe('npm.cmd install -g --prefix "C:\\a b\\tree" @openchamber/web@2.3.3')
    expect(buildWindowsCommandLine('npm.cmd', ['install', '--prefix', 'C:\\plain\\tree']))
      .toBe('npm.cmd install --prefix C:\\plain\\tree')
    // Metacharacters do not cross into cmd.
    expect(buildWindowsCommandLine('npm.cmd', ['a&del x'])).toContain('"a&del x"')
  })

  it('the Windows command line is fail-closed: tokens with quotes / % expansion / newlines are rejected outright (never placed on a shell line)', () => {
    expect(() => buildWindowsCommandLine('npm.cmd', ['--prefix', 'C:\\x" & calc & "y'])).toThrow(/unsafe token/)
    expect(() => buildWindowsCommandLine('npm.cmd', ['--prefix', 'C:\\a%PATH%b'])).toThrow(/unsafe token/)
    expect(() => buildWindowsCommandLine('npm.cmd', ['--prefix', 'C:\\a\nb'])).toThrow(/unsafe token/)
    expect(() => buildWindowsCommandLine('npm.cmd', ['--prefix', 'C:\\a\rb'])).toThrow(/unsafe token/)
  })

  it('user-influenceable inputs (appVersion/treeDir) end to end: escaping quotes are refused, a plain & is quoted verbatim', () => {
    const hostile = buildCrossInstallInvocation('2.3.3" & calc & "', 'C:\\cache\\tree', 'win32')
    expect(() => buildWindowsCommandLine(hostile.cmd, hostile.args)).toThrow(/unsafe token/)
    // An unescaped & is a legal character: the whole token is quoted and passed
    // verbatim, not split into a second command.
    const sneaky = buildCrossInstallInvocation('2.3.3 & calc', 'C:\\cache\\tree', 'win32')
    const line = buildWindowsCommandLine(sneaky.cmd, sneaky.args)
    expect(line).toContain('"@openchamber/web@2.3.3 & calc"')
    expect(line.split('&')).toHaveLength(2) // the & exists only inside the quoted token
  })

  it('packing places the prefix contents at the archive root (relative name + cwd, dodging GNU tar\'s C: drive-as-hostname parsing)', () => {
    const inv = buildPackInvocation('tree', 'app-2.3.3.tar.gz')
    expect(inv.cmd).toBe('tar')
    expect(inv.args).toEqual(['-czf', 'app-2.3.3.tar.gz', '-C', 'tree', '.'])
  })

  it('the Windows layout (<prefix>/node_modules) is normalized to lib/node_modules and the shims removed', () => {
    const root = mkdtempSync(join(tmpdir(), 'ocrc-push-'))
    try {
      const tree = join(root, 'tree')
      const app = join(tree, 'node_modules', '@openchamber', 'web')
      mkdirSync(join(app, 'bin'), { recursive: true })
      mkdirSync(join(app, 'node_modules', 'dep'), { recursive: true })
      writeFileSync(join(app, 'package.json'), '{"name":"@openchamber/web","version":"2.3.3"}')
      writeFileSync(join(app, 'bin', 'cli.js'), '// cli')
      writeFileSync(join(tree, 'openchamber.cmd'), '@echo off')
      writeFileSync(join(tree, 'openchamber'), '#!/bin/sh')
      writeFileSync(join(tree, 'openchamber.ps1'), '# ps')

      const r = normalizeTreeLayout(tree)
      expect(r.moved).toBe(true)
      expect(r.appPackageDir).toBe(join(tree, 'lib', 'node_modules', '@openchamber', 'web'))
      // Dependencies move with the package so Node resolves upward from cli.js
      // to lib/node_modules.
      expect(findAppPackageDir(tree)).toBe(join(tree, 'lib', 'node_modules', '@openchamber', 'web'))
      expect(findAppPackageDir(tree)!.startsWith(join(tree, 'lib'))).toBe(true)
      // Idempotent: an already-normalized tree is left alone.
      expect(normalizeTreeLayout(tree).moved).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a tree without the app package is an honest error, not an empty archive', () => {
    const root = mkdtempSync(join(tmpdir(), 'ocrc-push-'))
    try {
      expect(() => normalizeTreeLayout(root)).toThrow(/app package not found/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('caches live under OCRC_HOME\'s bin-cache (the same tree as the existing artifact-cache convention)', () => {
    const norm = (p: string) => p.replaceAll('\\', '/')
    expect(norm(appCacheDir('2.3.3'))).toMatch(/bin-cache\/remote-app\/2\.3\.3$/)
    expect(norm(appTreeDir('2.3.3'))).toMatch(/bin-cache\/remote-app\/2\.3\.3\/tree$/)
    expect(norm(appPayloadPath('2.3.3'))).toMatch(/bin-cache\/remote-app\/2\.3\.3\/app-2\.3\.3\.tar\.gz$/)
    expect(norm(runtimeCacheDir())).toMatch(new RegExp(`bin-cache/remote-runtime/${NODE_RUNTIME.version}$`))
    expect(norm(runtimePayloadPath())).toMatch(new RegExp(`${NODE_RUNTIME.tarball}$`))
  })
})

describe('SHASUMS256 parsing (the official manifest format)', () => {
  const text = [
    '41753a26a2a2b9cabbfae4bc9d7d0f1b9a4d4e6a3b4b74df2f0a1a0d2b1c0e5f  node-v24.22.0-linux-x64.tar.xz',
    '',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa *node-v24.22.0-linux-x64-glibc-217.tar.xz',
    '# comment line',
  ].join('\n')

  it('both plain and `*` (binary-mode) lines are recognized', () => {
    expect(parseShasumsLine(text, 'node-v24.22.0-linux-x64.tar.xz')).toBe('41753a26a2a2b9cabbfae4bc9d7d0f1b9a4d4e6a3b4b74df2f0a1a0d2b1c0e5f')
    expect(parseShasumsLine(text, 'node-v24.22.0-linux-x64-glibc-217.tar.xz')).toBe('a'.repeat(64))
  })

  it('a missing entry returns undefined (no fallback hash may paper over it)', () => {
    expect(parseShasumsLine(text, 'node-v24.22.0-linux-arm64.tar.xz')).toBeUndefined()
    expect(parseShasumsLine('', NODE_RUNTIME.tarball)).toBeUndefined()
  })
})

describe('remote scripts: zero egress + atomic placement', () => {
  it('the runtime script consumes only stdin: verify sha256 → unpack → rename to the short name → verify the version', () => {
    const sha = 'b'.repeat(64)
    const s = buildRuntimePushScript(sha)
    expect(s).toContain('set -e')
    expect(s).toContain('cat > "$S/payload.tar.xz"')
    expect(s).toContain(`printf '%s  %s\\n' '${sha}' "$S/payload.tar.xz" | sha256sum -c -`)
    expect(s).toContain('sha256 mismatch')
    expect(s).toContain(`tar xf "$S/payload.tar.xz"`)
    expect(s).toContain(`mv ${NODE_RUNTIME.unpackedDir} node-v${NODE_RUNTIME.version}`)
    expect(s).toContain(`${instancePaths('x').node} --version`)
    // The staging directory must be on the same filesystem as the target (under
    // $HOME/.ocrc/remote), otherwise the mv is not an atomic rename.
    expect(s).toContain('$R/.staging/runtime-node-')
    expect(sha).toHaveLength(64)
  })

  it('the digest fed to the remote `-c` must be hex (real-bug regression: base64 fails the checksum of a perfectly good payload)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ocrc-push-'))
    try {
      const f = join(root, 'payload.bin')
      writeFileSync(f, 'x'.repeat(1000))
      const b64 = sha512Base64(f)
      const hex = sha512Hex(f)
      expect(hex).toMatch(/^[0-9a-f]{128}$/)
      expect(b64).toMatch(/^[A-Za-z0-9+/]{86}==$/)
      expect(hex).not.toBe(b64)
      // The checksum line in the remote script accepts hex only — feeding it
      // base64 fails no matter how correct the bytes are.
      const script = buildAppPushScript('2.3.3', hex)
      expect(script).toContain(hex)
      expect(script).not.toContain(b64)
      expect(findEgressCommands(script)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the app script verifies the sha and the archive shape first, then swaps the prefix (old tree → .ocrc-bak)', () => {
    const s = buildAppPushScript('2.3.3', 'a'.repeat(128))
    expect(s).toContain('cat > "$S/payload.tar.gz"')
    expect(s).toContain(`printf '%s  %s\\n' '${'a'.repeat(128)}' "$S/payload.tar.gz" | sha512sum -c -`)
    expect(s).toContain('sha512 mismatch')
    // The shape check must run before the existing prefix is touched — a bad
    // archive must never cost a working install.
    const shape = s.indexOf('payload shape unexpected')
    const backup = s.indexOf('.ocrc-bak')
    expect(shape).toBeGreaterThan(-1)
    expect(backup).toBeGreaterThan(shape)
    expect(s).toContain(`rm -rf "$P.ocrc-bak"; mv "$P" "$P.ocrc-bak"`)
    expect(s).toContain('mv "$S/unpacked" "$P"')
    // Verification uses our pushed runtime plus the pinned absolute cli.js path.
    expect(s).toContain(`"$N" "$P/${APP_CLI_REL}" --version`)
  })

  it('the app script refuses outright without our runtime (no silent fall to the system node)', () => {
    const s = buildAppPushScript('2.3.3', 'x')
    expect(s).toContain('if [ ! -x "$N" ]')
    expect(s).toContain('exit 6')
  })

  it('the cli.js relative path is the single source of truth (the push location = the path used for later starts)', () => {
    expect(instancePaths('2.3.3').cli).toBe(`$HOME/.ocrc/remote/openchamber/2.3.3/${APP_CLI_REL}`)
    expect(buildAppPushScript('2.3.3', 'x')).toContain(APP_CLI_REL)
  })

  it('the probes report MISSING for an absent piece (not an error code); callers decide whether to push from that', () => {
    expect(buildRuntimeProbeCommand()).toBe('if [ -x $HOME/.ocrc/remote/runtime/node-v24.22.0/bin/node ]; then $HOME/.ocrc/remote/runtime/node-v24.22.0/bin/node --version; else echo MISSING; fi')
    expect(buildAppProbeCommand('2.3.3')).toContain('else echo MISSING; fi')
    expect(buildDeployedEngineProbeCommand()).toBe('if [ -x $HOME/.ocrc/remote/engine/opencode ]; then $HOME/.ocrc/remote/engine/opencode --version; else echo MISSING; fi')
  })
})

describe('engine push (pinned versions, inside our namespace, never touching the user\'s ~/.local/bin)', () => {
  it('pin precedence: explicit > manifest/OCRC_V2_PIN > the control machine\'s engine > the declared default; never latest (in the upgrade context the whole chain is only the fallback under channel discovery)', () => {
    expect(resolveEnginePin('2.0.30')).toBe('2.0.30')
    // The default path (no dependency injection) bottoms out at the fallback
    // constant — but the probe result on a real machine varies (the desktop
    // engine there may be newer than the constant); the machine-dependent
    // branches are pinned by engine-pin.test.ts's injected cases; here only the
    // deterministic fallback of an empty world (the probe finds nothing) is
    // pinned.
    expect(resolveEnginePinWithSource(undefined, {
      platform: 'win32',
      env: {},
      exists: () => false,
      readText: () => undefined,
      versionOut: () => undefined,
    })).toEqual({ version: DEFAULT_ENGINE_PIN, source: 'fallback' })
    expect(DEFAULT_ENGINE_PIN).toMatch(/^2\./)
    expect(DEFAULT_ENGINE_PIN).not.toBe('latest')
  })

  it('the engine cache is keyed by pin+target (one machine can hold two pins side by side)', () => {
    const norm = (p: string) => p.replaceAll('\\', '/')
    expect(norm(engineBinaryPath('2.0.27'))).toMatch(/bin-cache\/remote-engine\/2\.0\.27-linux-x64\/package\/bin\/opencode$/)
    expect(engineCacheDir('2.0.27')).not.toBe(engineCacheDir('2.0.30'))
  })

  it('the target is ~/.ocrc/remote/engine/opencode, and the version gate runs before the in-use engine is swapped', () => {
    const s = buildEnginePushScript('2.0.27', 'd'.repeat(64))
    expect(s).toContain('E="$HOME/.ocrc/remote/engine/opencode"')
    expect(s).not.toContain('.local/bin')
    expect(s).toContain(`printf '%s  %s\\n' '${'d'.repeat(64)}' "$S/opencode" | sha256sum -c -`)
    const gate = s.indexOf('engine version gate failed')
    const backup = s.indexOf('$E.ocrc-bak')
    const swap = s.indexOf('mv "$S/opencode" "$E"')
    expect(gate).toBeGreaterThan(-1)
    expect(gate).toBeLessThan(backup)
    expect(backup).toBeLessThan(swap)
    expect(s).toContain('chmod 755')
  })

  it('the engine push script is egress-free too (the peer installs the engine without curl | bash)', () => {
    expect(findEgressCommands(buildEnginePushScript('2.0.27', 'e'.repeat(64)))).toEqual([])
  })
})

describe('offline-ness is an asserted property, not a prayer', () => {
  it('the structural assertions catch every egress spelling', () => {
    expect(findEgressCommands('curl -fsSL https://x | bash')).toContain('curl')
    expect(findEgressCommands('npm install -g foo')).toContain('npm')
    expect(findEgressCommands('wget https://x')).toContain('wget')
    expect(findEgressCommands('git clone https://git/x')).toContain('git')
    expect(findEgressCommands('npx something')).toContain('npx')
    expect(findEgressCommands('curl -fsSL https://opencode.ai/install | bash')).toContain('upstream installer')
    expect(findEgressCommands('tar xzf - -C "$D"')).toEqual([])
    expect(() => assertOfflineSafe('npm i', 'test')).toThrow(/egress commands.*npm/)
  })

  it('every remote script in the inventory is offline-safe (a newly added script is caught by this test)', () => {
    const inventory = offlineScriptInventory('2.3.3')
    expect(inventory).toHaveLength(9)
    for (const { what, script } of inventory) {
      expect({ what, hits: findEgressCommands(script) }).toEqual({ what, hits: [] })
    }
  })

  it('the poisoned-proxy exports point http/https and the npm registry at a dead port while loopback stays in NO_PROXY', () => {
    const g = buildOfflineGuardExports()
    expect(g).toContain(`http_proxy='http://127.0.0.1:1'`)
    expect(g).toContain(`HTTPS_PROXY='http://127.0.0.1:1'`)
    expect(g).toContain(`npm_config_registry='http://127.0.0.1:1/'`)
    // Loopback must stay proxy-free: the instance talks to its own engine on
    // local 127.0.0.1, and a proxy swallowing that would break the subject
    // under test (same rule as buildProxyExports).
    expect(g).toContain(`no_proxy='127.0.0.1,localhost'`)
    expect(g).toContain(`NO_PROXY='127.0.0.1,localhost'`)
    expect(buildOfflineGuardExports(9999)).toContain(`https_proxy='http://127.0.0.1:9999'`)
  })

  it('trace wrapping turns the script into a file execution carried via base64 (stdin stays reserved for the payload)', () => {
    const s = wrapForTrace("set -e\nprintf '%s\\n' 'x'\ncat > \"$S/p\"", '/tmp/t.strace')
    expect(s).toContain('base64 -d > "$HOME/.ocrc/remote/.staging/traced.sh"')
    expect(s).toContain("strace -f -e trace=connect -o '/tmp/t.strace' sh \"$HOME/.ocrc/remote/.staging/traced.sh\"")
    expect(s).toContain('exit $rc')
    // The original script no longer appears verbatim (it is encoded into
    // base64, so its quotes can no longer be eaten by an outer shell).
    expect(s).not.toContain("printf '%s\\n'")
  })

  it('stdin-carried script runs: the launcher is <2KB with zero script content; the script body travels only via stdin (variable-length path lists / program bodies never enter argv)', () => {
    // Simulated worst-case path list: a pull selection with an unbounded entry
    // count is carried safely (>32,767 characters = the win32 CreateProcess
    // single-argv limit — the old shape hit ENAMETOOLONG outright).
    const script = [`for p in ${Array.from({ length: 1400 }, (_, i) => `'skills/dir-${i}/file-${i}.md'`).join(' ')}; do echo "$p"; done`, 'tar czf - .'].join('\n')
    const t = stdinRunTransport(script, { marker: 'OCRC-STDIN-RUN' })
    // The launcher (a single ssh argv element) is hard-capped at 2KB: the win32
    // CreateProcess single-argv limit is 32,767.
    expect(t.command.length).toBeLessThan(2048)
    expect(t.command).toContain('# OCRC-STDIN-RUN')
    expect(t.command).toContain('base64 -d > "$T"')
    expect(t.command).toContain('sh "$T"')
    // Zero script content, zero paths, zero egress commands in argv.
    expect(t.command).not.toContain('skills/dir-')
    expect(t.command).not.toContain('tar czf')
    expect(findEgressCommands(t.command)).toEqual([])
    // Base64-decoding the payload reproduces the original script byte for byte.
    expect(Buffer.from(t.payload, 'base64').toString('utf8')).toBe(script)
    // At this simulated scale the old shape has long blown past the win32 argv
    // limit (>32,767); the new shape's payload rides stdin without that limit.
    expect(script.length).toBeGreaterThan(32_767)
    expect(t.payload.length).toBeGreaterThan(32_767)
  })

  it('only non-loopback connect() counts as outbound (AF_UNIX/127.0.0.1/::1 all do not)', () => {
    const trace = [
      '1234  connect(3, {sa_family=AF_FILE, path="/var/run/nscd/socket"}, 110) = -1 ENOENT',
      '1234  connect(4, {sa_family=AF_INET, sin_port=htons(2610), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1234  connect(5, {sa_family=AF_INET6, sin6_port=htons(443), sin6_addr=inet_pton(AF_INET6, "::1")}, 28) = 0',
      '1234  connect(6, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("203.0.113.7")}, 16) = 0',
      '1234  connect(7, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("192.0.2.53")}, 16) = -1 ENETUNREACH',
    ].join('\n')
    const out = findOutboundConnects(trace)
    expect(out).toHaveLength(2)
    expect(out[0]).toContain('203.0.113.7')
    expect(out[1]).toContain('htons(53)')
  })
})
