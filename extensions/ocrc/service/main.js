var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// ../../src/core/remote-common.ts
function parseGlibcVersion(firstLine) {
  const m = firstLine?.match(/(\d+\.\d+)/);
  return m?.[1];
}
function nextRetryDelay(attempt) {
  return Math.min(6e4, 2e3 * 2 ** Math.max(0, attempt - 1));
}
function compareSemver(a, b) {
  const toSegs = (v) => {
    const noBuild = v.trim().split("+")[0] ?? "";
    const dash = noBuild.indexOf("-");
    const corePart = dash === -1 ? noBuild : noBuild.slice(0, dash);
    const prePart = dash === -1 ? null : noBuild.slice(dash + 1);
    const core = [0, 1, 2].map((i) => {
      const n = Number(corePart.split(".")[i]);
      return Number.isFinite(n) ? n : 0;
    });
    return { core, pre: prePart === null ? null : prePart.split(".") };
  };
  const pa = toSegs(a);
  const pb = toSegs(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre !== null && pb.pre === null) return -1;
  if (pa.pre === null && pb.pre !== null) return 1;
  const xa = pa.pre;
  const xb = pb.pre;
  for (let i = 0; i < Math.max(xa.length, xb.length); i += 1) {
    const ia = xa[i];
    const ib = xb[i];
    if (ia === void 0) return -1;
    if (ib === void 0) return 1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const va = Number(ia);
      const vb = Number(ib);
      if (va !== vb) return va < vb ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}
var init_remote_common = __esm({
  "../../src/core/remote-common.ts"() {
    "use strict";
  }
});

// ../../src/core/remote-instance.ts
function engineErrorLine(reason) {
  const why = reason?.trim() || "unknown reason";
  return /a v2 engine is required/.test(why) ? why : `OpenCode version does not meet the requirement (a v2 engine is required): ${why}`;
}
function provisionActions(f) {
  const appOk = !!f.app && f.app === f.targetAppVersion;
  if (f.provision === "reuse") {
    const out2 = ["reuse installed: pushes no bytes (runtime / OpenChamber / OpenCode all stay as the remote machine has them)"];
    if (!f.runtime) out2.push("FAIL runtime missing \u2014 reuse-installed cannot continue; switch the install mode back to push-install");
    if (!appOk) out2.push(`FAIL OpenChamber missing or version mismatch (remote machine ${f.app ?? "missing"} \u2260 ${f.targetAppVersion}) \u2014 switch back to push-install`);
    if (!f.engineOk) out2.push(`FAIL ${engineErrorLine(f.engineError)}`);
    if (f.runtime && appOk && f.engineOk) out2.push("checks passed \u2014 can start directly");
    return out2;
  }
  const out = [];
  if (!f.runtime) out.push(`push runtime node v${f.runtime ?? NODE_RUNTIME.version} (the control side has the payload staged; the remote machine stays offline)`);
  if (!appOk) out.push(`push OpenChamber ${f.targetAppVersion} to ~/.ocrc/remote/openchamber/${f.targetAppVersion} (per-version directories; after a successful upgrade old version slots are swept automatically, --keep-old keeps them)`);
  if (f.runtime && appOk) out.push("runtime and OpenChamber are both in place \u2014 the push will skip them");
  if (!f.engineOk) {
    const pin = f.enginePin ?? DEFAULT_ENGINE_PIN;
    const tail = f.engineSourceNote ? ` (${f.engineSourceNote}; an existing v1 on the remote is left untouched)` : " (an existing v1 on the remote is left untouched)";
    out.push(`install the pinned OpenCode ${pin} to ~/.ocrc/remote/engine/opencode${tail}`);
  }
  return out;
}
function buildEgressProbeCommand(o) {
  const p = instancePaths(o.appVersion);
  const url = o.url ?? EGRESS_PROBE_URL;
  const timeout = o.timeoutMs ?? 1500;
  const deadline = o.deadlineMs ?? 6e3;
  const nodeProbe = [
    "const dns=require('dns'),net=require('net')",
    `const H=${JSON.stringify(o.host ?? "models.dev")},T=${timeout}`,
    "const done=(v)=>{console.log(v);process.exit(0)}",
    `setTimeout(()=>done('unknown'),${deadline})`,
    'const tryList=(list,viaDns)=>{let i=0;const next=()=>{if(i>=list.length)return done(viaDns?"dns-only":"none");const a=list[i++];const s=net.connect({host:a.address,port:443,timeout:T},()=>{s.destroy();done("direct")});s.on("error",()=>{s.destroy();next()});s.on("timeout",()=>{s.destroy();next()})};next()}',
    "let answered=false",
    'const fallback=()=>{if(answered)return;answered=true;tryList([{address:"1.1.1.1",family:4}],false)}',
    "setTimeout(fallback,1500)",
    `dns.lookup(H,{all:true},(e,all)=>{if(answered)return;answered=true;if(e||!all||!all.length)return tryList([{address:'1.1.1.1',family:4}],false);tryList([...all].sort((x,y)=>x.family-y.family),true)})`
  ].join(";");
  const qq = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  return [
    `U=${qq(url)}`,
    // `timeout` is the outer hard cap: curl's own `--max-time` cannot interrupt a
    // blocking `getaddrinfo`, so a peer with a *hanging* resolver (measured on the
    // offline EL7) kept curl busy for glibc's full retry schedule (~10 s per
    // family). A killed attempt (124) is **not** a verdict — it falls through to the
    // node probe, which bounds the resolver itself and can still separate "no
    // route" from "no resolver".
    'TMO=""; command -v timeout >/dev/null 2>&1 && TMO="timeout 5"',
    // curl: 0 = got a response (any status counts — a 401 from models.dev still
    // proves the route), 6 = could not resolve, 7 = could not connect, 28 = timeout.
    "if command -v curl >/dev/null 2>&1; then",
    '  $TMO curl -4 -sS -o /dev/null --connect-timeout 3 --max-time 5 "$U" >/dev/null 2>&1; r4=$?',
    '  [ "$r4" = 0 ] && { echo direct; exit 0; }',
    '  if [ "$r4" != 124 ]; then',
    '    $TMO curl -6 -sS -o /dev/null --connect-timeout 3 --max-time 5 "$U" >/dev/null 2>&1; r6=$?',
    '    [ "$r6" = 0 ] && { echo direct; exit 0; }',
    '    if [ "$r4" = 6 ] && [ "$r6" = 6 ]; then echo dns-only; exit 0; fi',
    '    for c in "$r4" "$r6"; do case "$c" in 6|7|28) ;; *) echo unknown; exit 0 ;; esac; done',
    "    echo none; exit 0",
    "  fi",
    "fi",
    // wget: 0 = fetched, 8 = the server answered with an error status (still a
    // route!), 4 = network failure, 6 = auth. So 8 counts as reachable.
    "if command -v wget >/dev/null 2>&1; then",
    '  $TMO wget -4 -q -T 4 -O /dev/null "$U" >/dev/null 2>&1; w4=$?',
    '  { [ "$w4" = 0 ] || [ "$w4" = 8 ]; } && { echo direct; exit 0; }',
    '  if [ "$w4" != 124 ]; then',
    '    $TMO wget -6 -q -T 4 -O /dev/null "$U" >/dev/null 2>&1; w6=$?',
    '    { [ "$w6" = 0 ] || [ "$w6" = 8 ]; } && { echo direct; exit 0; }',
    '    [ "$w4" = 4 ] && [ "$w6" = 4 ] && { echo none; exit 0; }',
    "    echo unknown; exit 0",
    "  fi",
    "fi",
    `${p.node} -e ${q(nodeProbe)}`
  ].join("\n");
}
function parseEgressProbe(stdout) {
  const last = stdout.trim().split(/\r?\n/).pop()?.trim();
  return last === "direct" || last === "dns-only" || last === "none" ? last : "unknown";
}
function resolveEgressPolicy(o) {
  const mode = o.mode ?? EGRESS_DEFAULT;
  if (!o.relayAllowed) return { relay: false, reason: "relay disabled by config" };
  if (mode === "direct") return { relay: false, reason: "direct by config" };
  if (mode === "relay") return { relay: true, reason: "relayed through the control side by config" };
  switch (o.probe) {
    case "direct":
      return { relay: false, reason: "the remote machine can reach the internet on its own" };
    case "dns-only":
      return { relay: true, reason: "the remote has a route but DNS is broken" };
    case "none":
      return { relay: true, reason: "the remote machine has no egress" };
    default:
      return { relay: true, reason: "probe inconclusive \u2014 relaying through the control side to be safe" };
  }
}
function decideUpgrade(o) {
  const to = o.to?.trim();
  if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
    return { action: "refuse", to: o.from, detail: `illegal target version: ${to} (x.y.z expected)` };
  }
  const target = to ?? (o.latest && "version" in o.latest ? o.latest.version : void 0);
  if (!target) {
    const reason = o.latest && "error" in o.latest ? o.latest.error : "no channel information";
    return { action: "refuse", to: o.from, detail: `cannot find the channel's latest pack (${reason}) \u2014 writing nothing; pass an explicit version to override` };
  }
  if (o.from === target) {
    return { action: "noop", to: target, detail: `already on this version: ${target}` };
  }
  if (/^\d+\.\d+\.\d+$/.test(o.from) && /^\d+\.\d+\.\d+$/.test(target) && compareSemver(target, o.from) < 0) {
    return { action: "refuse", to: o.from, detail: `cannot downgrade from ${o.from} to ${target} \u2014 writing nothing; use rollback to revert to an older version` };
  }
  return { action: "upgrade", to: target };
}
function instanceIdFor(target) {
  const raw = `${target.user ? `${target.user}@` : ""}${target.host}`;
  return raw.replace(/[^A-Za-z0-9._@-]/g, "-");
}
function redactInstance(i) {
  const { uiPassword, sshPassword, ...rest } = i;
  return { ...rest, hasUiPassword: !!uiPassword, hasSshPassword: !!sshPassword };
}
function instancePaths(appVersion) {
  const root = "$HOME/.ocrc/remote";
  const runtimeDir = `${root}/runtime/node-v${NODE_RUNTIME.version}`;
  const appPrefix = `${root}/openchamber/${appVersion}`;
  return {
    root,
    staging: `${root}/.staging`,
    runtimeDir,
    node: `${runtimeDir}/bin/node`,
    appPrefix,
    cli: `${appPrefix}/${APP_CLI_REL}`,
    engineDir: `${root}/engine`,
    log: `${root}/instance.log`
  };
}
function normalizeEngineVersion(raw) {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(raw ?? "");
  return m?.[1] ?? "";
}
function isSupportedEngineVersion(version) {
  const parts = normalizeEngineVersion(version).split(/[-+]/, 1)[0]?.split(".").map(Number) ?? [];
  if (parts.length < 3 || parts.some((n) => !Number.isInteger(n))) return false;
  if (parts[0] !== ENGINE_MAJOR) return false;
  const floor = MIN_ENGINE_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (parts[i] !== floor[i]) return parts[i] > floor[i];
  }
  return true;
}
function quoteRemotePath(path) {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"${q(path.slice(1))}`;
  if (path.startsWith("$HOME/")) return `"$HOME"${q(path.slice("$HOME".length))}`;
  return q(path);
}
function buildEngineProbeCommand(candidates = DEFAULT_ENGINE_CANDIDATES) {
  return [
    "for c in " + candidates.map(quoteRemotePath).join(" ") + "; do",
    '  if [ -x "$c" ]; then',
    '    v=$("$c" --version 2>/dev/null | head -1)',
    '    printf "%s\\t%s\\n" "$c" "$v"',
    "  fi",
    "done"
  ].join("\n");
}
function parseEngineProbe(stdout) {
  const out = [];
  for (const line of (stdout ?? "").split("\n")) {
    const bare = line.replace(/\r$/, "");
    const tab = bare.indexOf("	");
    if (tab <= 0) continue;
    const path = bare.slice(0, tab).trim();
    const raw = bare.slice(tab + 1).trim();
    if (!path) continue;
    out.push({ path, version: normalizeEngineVersion(raw), raw });
  }
  return out;
}
function pickV2Engine(candidates) {
  for (const candidate of candidates) {
    if (isSupportedEngineVersion(candidate.version)) return { ok: true, candidate };
  }
  if (candidates.length === 0) {
    return { ok: false, error: `no acceptable OpenCode v2 was found on the remote machine (candidates: ${DEFAULT_ENGINE_CANDIDATES.join(", ")})`, seen: [] };
  }
  const seen = candidates.map((c) => `${c.path} \u2192 ${c.raw || "unknown version"}`).join("; ");
  return {
    ok: false,
    error: `no OpenCode version on the remote machine meets the requirement (a v2 engine is required, and \u2265 ${MIN_ENGINE_VERSION}): ${seen}`,
    seen: candidates
  };
}
function relayHostFor(probe, relayInjected) {
  return !relayInjected && probe === "none" ? "off" : void 0;
}
function buildInstanceServeCommand(o) {
  const p = instancePaths(o.appVersion);
  const host = o.bind === "lan" ? "0.0.0.0" : "127.0.0.1";
  if (o.bind === "lan" && !(o.uiPassword && o.uiPassword.trim())) {
    throw new Error("bind=lan exposes the instance to the remote machine's LAN \u2014 a UI password must be set first (no TLS; the password is the only gate)");
  }
  const exports = renderExports({
    HTTP_PROXY: o.proxy?.httpProxy,
    http_proxy: o.proxy?.httpProxy,
    HTTPS_PROXY: o.proxy?.httpsProxy,
    https_proxy: o.proxy?.httpsProxy,
    NO_PROXY: o.proxy?.httpProxy || o.proxy?.httpsProxy ? [o.proxy?.noProxy?.trim(), "127.0.0.1", "localhost"].filter(Boolean).join(",") : o.proxy?.noProxy,
    NODE_EXTRA_CA_CERTS: o.proxy?.caPath
  });
  const env = `${exports}${renderExports({
    ...o.extraEnv,
    OPENCODE_BINARY: o.enginePath,
    OPENCHAMBER_UI_PASSWORD: o.uiPassword,
    // renderExports drops undefined: when relayHost is unset not a single byte
    // is injected, and the app default applies (passive hosting stays allowed;
    // relay state survives restarts in its own config).
    OPENCHAMBER_RELAY_HOST: o.relayHost
  })}`;
  const line = `${env}${p.node} ${p.cli} serve --hostname ${host} --port ${o.port}`;
  return o.detached ? `nohup sh -c ${q(line)} >> ${p.log} 2>&1 < /dev/null & echo started` : line;
}
function renderExports(vars) {
  const out = Object.keys(vars).sort().filter((k) => vars[k] !== void 0 && vars[k] !== "").map((k) => `${k}=${q(String(vars[k]))}`);
  return out.length ? `export ${out.join(" ")}; ` : "";
}
function isLanAddress(s) {
  return /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(s) && s.length <= 253;
}
function buildFirewallProbeCommand(port) {
  return [
    "echo FIREWALL_BEGIN",
    "command -v firewall-cmd >/dev/null 2>&1 && echo HAS_FIREWALLD=1",
    "command -v ufw >/dev/null 2>&1 && echo HAS_UFW=1",
    "if sudo -n true 2>/dev/null; then echo SUDO=nopasswd; else echo SUDO=needed; fi",
    `st=$(firewall-cmd --state 2>/dev/null || sudo -n firewall-cmd --state 2>/dev/null)`,
    '[ -n "$st" ] && echo FW_STATE=$st || echo FW_STATE=unknown',
    `pq=$(firewall-cmd --query-port=${port}/tcp 2>/dev/null || sudo -n firewall-cmd --query-port=${port}/tcp 2>/dev/null)`,
    'if [ -n "$pq" ]; then [ "$pq" = yes ] && echo PORT=open || echo PORT=closed; else echo PORT=unknown; fi',
    `uf=$(ufw status 2>/dev/null)`,
    'echo "$uf" | grep -q "Status: active" && echo UFW=active || echo UFW=inactive',
    'echo "$uf" | grep -qE "^' + port + '/tcp[ \\t]" && echo UFW_PORT=open || echo UFW_PORT=closed',
    "echo FIREWALL_END"
  ].join("\n");
}
function parseFirewallProbe(stdout) {
  const block = /FIREWALL_BEGIN\r?\n([\s\S]*?)\r?\nFIREWALL_END/.exec(stdout)?.[1] ?? "";
  const kv = /* @__PURE__ */ new Map();
  for (const line of block.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  let backend = "none";
  if (kv.get("HAS_FIREWALLD")) backend = "firewalld";
  else if (kv.get("HAS_UFW") && kv.get("UFW") === "active") backend = "ufw";
  else if (kv.get("HAS_UFW")) backend = "none";
  const portOpen = backend === "firewalld" ? kv.get("PORT") ?? "unknown" : backend === "ufw" ? kv.get("UFW_PORT") ?? "unknown" : "unknown";
  return { backend, portOpen, sudo: kv.get("SUDO") === "nopasswd" ? "nopasswd" : "needed" };
}
function buildFirewallPortCommand(backend, port, open, useSudoPassword) {
  const s = open ? "add-port" : "remove-port";
  const sudo = useSudoPassword ? "sudo -S -p '' " : "sudo -n ";
  if (backend === "firewalld") {
    return `${sudo}firewall-cmd --permanent --${s}=${port}/tcp && sudo firewall-cmd --reload && echo FW_DONE`;
  }
  return `${sudo}ufw ${open ? "allow" : "delete allow"} ${port}/tcp && echo FW_DONE`;
}
function buildPairLinkCommand(o) {
  const p = instancePaths(o.appVersion);
  const lan = o.lan ? " --lan" : "";
  return `${p.node} ${p.cli} connect-url --port ${o.instancePort} --server ${q(o.serverUrl)}${lan} --name ${q(o.label)}`;
}
function parsePairLink(output) {
  return output.match(/openchamber:\/\/connect\?v=2&p=[A-Za-z0-9_-]+/)?.[0];
}
function describePairLink(link) {
  try {
    const payload = JSON.parse(Buffer.from(new URL(link).searchParams.get("p") ?? "", "base64url").toString("utf8"));
    return {
      ...typeof payload.label === "string" ? { label: payload.label } : {},
      ...typeof payload.expiresAt === "string" ? { expiresAt: payload.expiresAt } : {},
      candidates: Array.isArray(payload.candidates) ? payload.candidates.length : 0
    };
  } catch {
    return void 0;
  }
}
function buildInstanceStopCommand(appVersion, port) {
  const p = instancePaths(appVersion);
  return `${p.node} ${p.cli} stop --port ${port} || true`;
}
function strictHostKeyArgs(spec) {
  return [
    "-o",
    "StrictHostKeyChecking=accept-new",
    ...spec.sshKnownHosts ? ["-o", `UserKnownHostsFile=${spec.sshKnownHosts}`] : []
  ];
}
function hostKeyFailureHint(host, sshStderr) {
  if (!/REMOTE HOST IDENTIFICATION HAS CHANGED|host key verification failed/i.test(sshStderr ?? "")) return "";
  return [
    "The host key does not match the local known_hosts (common after the peer was reinstalled / replaced). Fix:",
    `  ssh-keygen -R ${host}   # remove the stale key and retry (accept-new records the new one)`,
    "Or write the trusted host key into a known_hosts file and set sshKnownHosts on the instance record (UserKnownHostsFile pinning)."
  ].join("\n");
}
function sshAuthArgs(target) {
  if (target.sshAuth !== "password") {
    return target.sshKeyPath && !target.sshAlias ? ["-o", "BatchMode=yes", "-i", target.sshKeyPath, "-o", "IdentitiesOnly=yes"] : ["-o", "BatchMode=yes"];
  }
  return [
    "-o",
    "BatchMode=no",
    "-o",
    "PubkeyAuthentication=no",
    "-o",
    "PreferredAuthentications=password,keyboard-interactive",
    "-o",
    "NumberOfPasswordPrompts=1"
  ];
}
function sshDialArgs(target) {
  if (target.sshAlias) return [target.sshAlias];
  return [target.user ? `${target.user}@${target.host}` : target.host];
}
function buildSshExecArgs(target, command) {
  return [
    ...sshAuthArgs(target),
    "-o",
    "ConnectTimeout=10",
    ...strictHostKeyArgs(target),
    ...target.sshAlias ? [] : ["-p", String(target.port || 22)],
    ...sshDialArgs(target),
    command
  ];
}
function buildRemotePortProbeCommand(appVersion, port) {
  const node = instancePaths(appVersion).node;
  const js = `const n=require('net');const s=n.connect(${port},'127.0.0.1',()=>{console.log('open');s.destroy();process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)});setTimeout(()=>{console.log('closed');s.destroy();process.exit(0)},3000)`;
  return `if [ -x ${node} ]; then ${node} -e "${js}"; else echo closed; fi`;
}
function buildPeerPortProbeCommand(appVersion, port) {
  const node = instancePaths(appVersion).node;
  const js = `const n=require('net');const s=n.connect(${port},'127.0.0.1',()=>{console.log('open');s.destroy();process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)});setTimeout(()=>{console.log('closed');s.destroy();process.exit(0)},2000)`;
  return [
    `if [ -x ${node} ]; then ${node} -e "${js}";`,
    `elif command -v ss >/dev/null 2>&1; then ss -ltn 2>/dev/null | grep -q "[:.]${port} " && echo open || echo closed;`,
    `elif command -v netstat >/dev/null 2>&1; then netstat -ltn 2>/dev/null | grep -q "[:.]${port} " && echo open || echo closed;`,
    "else echo unknown; fi"
  ].join(" ");
}
function parsePortProbe(stdout) {
  const last = (stdout ?? "").trim().split("\n").pop()?.trim() ?? "";
  return last === "open" || last === "closed" ? last : "unknown";
}
function buildInstanceProxyProbeCommand(_appVersion, port) {
  return [
    `PORT=${port}`,
    "ME=$$",
    'FOUND=""',
    "for d in /proc/[0-9]*; do",
    "  pid=${d#/proc/}",
    '  [ "$pid" = "$ME" ] && continue',
    `  c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null) || continue`,
    '  case "$c" in *"--port $PORT"*)',
    '    case "$c" in *".ocrc/remote"*) FOUND="$pid"; break ;; esac',
    '    [ -n "$FOUND" ] || FOUND="$pid"',
    "  ;; esac",
    "done",
    'if [ -z "$FOUND" ]; then echo "PROXY=unknown";',
    `elif tr '\\0' '\\n' < "/proc/$FOUND/environ" 2>/dev/null | grep -q "^HTTPS_PROXY="; then`,
    `  tr '\\0' '\\n' < "/proc/$FOUND/environ" 2>/dev/null | sed -n "s/^HTTPS_PROXY=//p" | head -1 | sed "s/^/PROXY=/"`,
    'else echo "PROXY=none"; fi'
  ].join("\n");
}
function parseInstanceProxyProbe(stdout) {
  const line = (stdout ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("PROXY=")).pop();
  if (!line) return "unknown";
  const value = line.slice("PROXY=".length).trim();
  if (!value || value === "unknown") return "unknown";
  return value === "none" ? "none" : value;
}
function relayProxyUrl(remotePort) {
  return `http://127.0.0.1:${remotePort}`;
}
function buildPeerLogCommand(appVersion, port, lines = 40) {
  const p = instancePaths(appVersion);
  const appLog = `$HOME/.config/openchamber/logs/openchamber-${port}.log`;
  return [
    `echo "PATH_INSTANCE=${p.log}"`,
    `echo "PATH_APP=${appLog}"`,
    'echo "INSTANCE_BEGIN"',
    `tail -n ${lines} ${p.log} 2>/dev/null`,
    'echo "INSTANCE_END"',
    'echo "APP_BEGIN"',
    `tail -n ${lines} ${appLog} 2>/dev/null`,
    'echo "APP_END"',
    'echo "DONE=1"'
  ].join("\n");
}
function parsePeerLogs(stdout) {
  const section = (name) => {
    const m = new RegExp(`${name}_BEGIN\\r?\\n([\\s\\S]*?)\\r?\\n${name}_END`).exec(stdout);
    if (!m) return [];
    return m[1].split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim().length > 0);
  };
  return {
    instance: section("INSTANCE"),
    app: section("APP"),
    paths: {
      instance: /^PATH_INSTANCE=(.*)$/m.exec(stdout)?.[1]?.trim() ?? "",
      app: /^PATH_APP=(.*)$/m.exec(stdout)?.[1]?.trim() ?? ""
    }
  };
}
function errorLineFromLog(lines) {
  const clean = (lines ?? []).map((l) => l.replace(/\r$/, "").trim()).filter(Boolean);
  const isNoise = (l) => /^requireStack:/.test(l) || /^[{}]+$/.test(l) || /^Node\.js v\d/.test(l) || /^at /.test(l) || /^node:internal\//.test(l) || /^throw err;?$/.test(l) || /^-+$/.test(l) || /^\^+$/.test(l);
  const errLine = clean.find((l) => /^(?:[A-Za-z_$][\w$.]*)?(?:Error|Exception)\b:? /.test(l) || /^Error$/.test(l));
  if (errLine) return errLine;
  return clean.filter((l) => !isNoise(l)).slice(0, 2).join(" | ");
}
function buildTerminalProbeCommand(appVersion) {
  const p = instancePaths(appVersion);
  const node = p.node;
  const js = `const f=process.argv[1]+'/prebuilds/'+process.platform+'-'+process.arch+'/pty.node';try{require(f);console.log('terminal-ok')}catch(e){console.log('terminal-unavailable: '+String(e.message).split('\\n')[0])}`;
  const nested = quoteRemotePath(`${p.appPrefix}/lib/node_modules/@openchamber/web/node_modules/node-pty`);
  const hoisted = quoteRemotePath(`${p.appPrefix}/lib/node_modules/node-pty`);
  return [
    `if [ ! -x ${node} ]; then echo terminal-unavailable: runtime not in place; exit 0; fi`,
    `for d in ${nested} ${hoisted}; do`,
    '  [ -d "$d" ] || continue',
    `  ${node} -e "${js}" "$d"`,
    "  exit 0",
    "done",
    "echo terminal-unavailable: no node-pty in the app tree"
  ].join("\n");
}
function parseTerminalProbe(stdout) {
  const line = (stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  if (line === "terminal-ok") return { ok: true };
  const reason = line.startsWith("terminal-unavailable:") ? line.slice("terminal-unavailable:".length).trim() : line || "(no output)";
  return { ok: false, reason };
}
function buildForwardArgs(spec) {
  return [
    ...sshAuthArgs(spec),
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    ...strictHostKeyArgs(spec),
    "-o",
    "ExitOnForwardFailure=yes",
    ...spec.sshAlias ? [] : ["-p", String(spec.port || 22)],
    "-N",
    "-L",
    `127.0.0.1:${spec.localPort}:127.0.0.1:${spec.remotePort}`,
    ...spec.reverse ? ["-R", `127.0.0.1:${spec.reverse.remotePort}:127.0.0.1:${spec.reverse.localPort}`] : [],
    ...sshDialArgs(spec)
  ];
}
function buildRelayForwardArgs(spec) {
  if (!spec.reverse) throw new Error("relay forward requires a reverse spec");
  const args = buildForwardArgs(spec);
  const i = args.indexOf("-L");
  if (i !== -1) args.splice(i, 2);
  return args;
}
function judgeEngineCompat(payload) {
  if (!payload || typeof payload !== "object") return { ok: false, error: "the instance returned no OpenCode compatibility info" };
  const state = String(payload.state ?? "");
  const version = normalizeEngineVersion(String(payload.version ?? ""));
  const binary = String(payload.binary ?? "");
  if (state !== "compatible") {
    const terminal = state === "incompatible";
    return { ok: false, error: `instance OpenCode compatibility state=${state || "(empty)"} (compatible required)`, state: state || void 0, terminal };
  }
  if (!isSupportedEngineVersion(version)) {
    return { ok: false, error: `the instance's OpenCode ${version || "(version unknown)"} does not meet the requirement (v2 needed, and \u2265 ${MIN_ENGINE_VERSION})${binary ? `; binary ${binary}` : ""}`, terminal: true };
  }
  if (!binary.startsWith("/")) {
    return { ok: false, error: `the OpenCode path the instance reports is not an absolute path: ${binary || "(empty)"}`, terminal: true };
  }
  return { ok: true, version, binary };
}
async function withCompatRetry(probe, opts = {}) {
  const attempts = opts.attempts ?? 6;
  const intervalMs = opts.intervalMs ?? 2e3;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = await probe();
  for (let i = 1; i < attempts; i++) {
    if (last.ok || last.terminal) return last;
    await sleep(intervalMs);
    last = await probe();
  }
  return last;
}
function judgeInstanceVersion(payload) {
  if (!payload || typeof payload !== "object") return { ok: false, error: "the instance returned no version info" };
  const version = String(payload.openchamberVersion ?? "");
  if (payload.status !== "ok" || !version) {
    return { ok: false, error: `the instance's version response is not OpenChamber (got ${JSON.stringify(payload).slice(0, 120)})` };
  }
  const capabilities = payload.compatibility?.capabilities ?? [];
  if (!capabilities.includes(REQUIRED_INSTANCE_CAPABILITY)) {
    return { ok: false, error: `the instance lacks capability ${REQUIRED_INSTANCE_CAPABILITY} (version ${version}) \u2014 upgrade the instance` };
  }
  if (Number(version.split(".")[0]) < 2) return { ok: false, error: `instance version ${version} is too old (major=2 required)` };
  return { ok: true, version, capabilities, serverId: payload.serverId };
}
var PROXY_DEFAULTS, EGRESS_DEFAULT, EGRESS_PROBE_URL, RECONNECT_DEFAULTS, DEFAULT_APP_VERSION, DEFAULT_INSTANCE_PORT, DEFAULT_LOCAL_PORT, MIN_ENGINE_VERSION, ENGINE_MAJOR, DEFAULT_ENGINE_PIN, NODE_RUNTIME, APP_CLI_REL, DEFAULT_ENGINE_CANDIDATES, q, REQUIRED_INSTANCE_CAPABILITY;
var init_remote_instance = __esm({
  "../../src/core/remote-instance.ts"() {
    "use strict";
    init_remote_common();
    PROXY_DEFAULTS = { enabled: true, localPort: 4711, remotePort: 2711, allow: [] };
    EGRESS_DEFAULT = "auto";
    EGRESS_PROBE_URL = "https://models.dev/api.json";
    RECONNECT_DEFAULTS = { reconnect: true, restoreOnStart: true, replayQueued: false };
    DEFAULT_APP_VERSION = "2.11.0";
    DEFAULT_INSTANCE_PORT = 2610;
    DEFAULT_LOCAL_PORT = 4610;
    MIN_ENGINE_VERSION = "2.0.20";
    ENGINE_MAJOR = 2;
    DEFAULT_ENGINE_PIN = "2.6.4";
    NODE_RUNTIME = {
      version: "24.22.0",
      /** Directory name inside the tarball. */
      unpackedDir: "node-v24.22.0-linux-x64-glibc-217",
      tarball: "node-v24.22.0-linux-x64-glibc-217.tar.xz",
      base: "https://unofficial-builds.nodejs.org/download/release/v24.22.0"
    };
    APP_CLI_REL = "lib/node_modules/@openchamber/web/bin/cli.js";
    DEFAULT_ENGINE_CANDIDATES = [
      "$HOME/.ocrc/remote/engine/opencode",
      "$HOME/.opencode/bin/opencode",
      "$HOME/.local/bin/opencode",
      "/usr/local/bin/opencode",
      "/usr/bin/opencode"
    ];
    q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
    REQUIRED_INSTANCE_CAPABILITY = "api.runtime-url.v1";
  }
});

// ../../src/utils/paths.ts
import { join } from "node:path";
import { homedir } from "node:os";
function ocrcHome() {
  return process.env.OCRC_HOME ?? join(homedir(), ".ocrc");
}
var init_paths = __esm({
  "../../src/utils/paths.ts"() {
    "use strict";
  }
});

// ../../src/utils/logger.ts
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join as join2 } from "node:path";
function currentLevel() {
  const raw = (process.env.LOG_LEVEL ?? "warn").toLowerCase();
  return LEVELS[raw] ?? LEVELS.info;
}
function logFilePath() {
  return join2(ocrcHome(), "ocrc.log");
}
function maxLogBytes() {
  const raw = Number(process.env.OCRC_LOG_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_LOG_BYTES;
}
function rotateIfNeeded(fp) {
  try {
    if (statSync(fp).size >= maxLogBytes()) renameSync(fp, `${fp}.old`);
  } catch {
  }
}
function ensureLogFile() {
  if (logFileReady) return;
  try {
    const fp = logFilePath();
    mkdirSync(join2(fp, ".."), { recursive: true });
    logFileReady = true;
  } catch {
  }
}
function format(level, mod, msg, extra) {
  const ts = (/* @__PURE__ */ new Date()).toISOString();
  const extras = extra.length ? " " + extra.map(formatExtra).join(" ") : "";
  return `[${ts}] [${level.toUpperCase()}] [${mod}] ${msg}${extras}`;
}
function formatExtra(e) {
  if (e instanceof Error) return e.stack ?? e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return "[unserializable]";
  }
}
function write(level, mod, msg, extra) {
  const line = format(level, mod, msg, extra);
  ensureLogFile();
  try {
    const fp = logFilePath();
    rotateIfNeeded(fp);
    appendFileSync(fp, line + "\n");
  } catch {
    if (level === "error" || level === "warn") console.error(line);
  }
}
function createLogger(mod) {
  return {
    debug: (msg, ...extra) => {
      if (currentLevel() <= LEVELS.debug) write("debug", mod, msg, extra);
    },
    info: (msg, ...extra) => {
      if (currentLevel() <= LEVELS.info) write("info", mod, msg, extra);
    },
    warn: (msg, ...extra) => {
      if (currentLevel() <= LEVELS.warn) write("warn", mod, msg, extra);
    },
    error: (msg, ...extra) => {
      if (currentLevel() <= LEVELS.error) write("error", mod, msg, extra);
    }
  };
}
var LEVELS, DEFAULT_MAX_LOG_BYTES, logFileReady;
var init_logger = __esm({
  "../../src/utils/logger.ts"() {
    "use strict";
    init_paths();
    LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
    DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
    logFileReady = false;
  }
});

// ../../src/utils/jsonc.ts
function stripJsonc(text) {
  let out = "";
  let i = 0;
  let inStr = false;
  let strCh = "";
  const isWs = (c) => c !== void 0 && /\s/.test(c);
  const nextSignificant = (from) => {
    let j = from;
    for (; ; ) {
      while (isWs(text[j])) j++;
      if (text[j] === "/" && text[j + 1] === "/") {
        while (j < text.length && text[j] !== "\n") j++;
        continue;
      }
      if (text[j] === "/" && text[j + 1] === "*") {
        j += 2;
        while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j++;
        j += 2;
        continue;
      }
      return j;
    }
  };
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === strCh) inStr = false;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      strCh = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === ",") {
      const j = nextSignificant(i + 1);
      if (text[j] === "}" || text[j] === "]") {
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}
function parseConfig(raw) {
  try {
    const parsed = JSON.parse(stripJsonc(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "top-level value is not an object" };
    }
    return { ok: true, parsed };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
var init_jsonc = __esm({
  "../../src/utils/jsonc.ts"() {
    "use strict";
  }
});

// ../../src/core/config-merge.ts
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function mergeSticky(remote, incoming) {
  const out = { ...remote };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === void 0) continue;
    const current = out[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      out[key] = mergeSticky(current, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}
function hasChanges(before, after) {
  return JSON.stringify(sortKeys(before)) !== JSON.stringify(sortKeys(after));
}
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
  return out;
}
function stripLiteralSecrets(config) {
  const next = structuredClone(config);
  const replaced = [];
  const servers = next.mcp?.servers;
  if (!servers) return { config: next, replaced };
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object") continue;
    const declaration = raw;
    for (const [key, value] of Object.entries(declaration.environment ?? {})) {
      if (typeof value !== "string" || /^\{.*\}$/.test(value)) continue;
      if (!/(key|token|secret|password|passwd|credential|apikey)/i.test(key)) continue;
      declaration.environment[key] = `{env:${key}}`;
      replaced.push({ path: `mcp.servers.${name}.environment.${key}`, env: key });
    }
  }
  return { config: next, replaced };
}
function renderConfig(doc) {
  return `${JSON.stringify(doc, null, 2)}
`;
}
var init_config_merge = __esm({
  "../../src/core/config-merge.ts"() {
    "use strict";
    init_jsonc();
  }
});

// ../../src/utils/tar.ts
import { mkdirSync as mkdirSync2 } from "node:fs";
import { spawn } from "node:child_process";
function parseTarVersionOutput(output) {
  const text = output ?? "";
  if (/gnu tar/i.test(text)) return "gnu";
  if (/bsdtar|libarchive/i.test(text)) return "bsd";
  return "unknown";
}
function tarPath(p, platform) {
  return platform === "win32" ? p.replaceAll("\\", "/") : p;
}
function buildTarExtractArgs(tgzPath, destDir, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const forceLocal = platform === "win32" && opts.dialect === "gnu" ? ["--force-local"] : [];
  return [
    ...forceLocal,
    "-xzf",
    tarPath(tgzPath, platform),
    "-C",
    tarPath(destDir, platform),
    ...opts.members ?? []
  ];
}
function detectTarDialect(bin = "tar") {
  const hit = dialectCache.get(bin);
  if (hit) return hit;
  const probe = new Promise((resolve2) => {
    const child = spawn(bin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout?.on("data", (d) => {
      out += d.toString();
    });
    child.stderr?.on("data", (d) => {
      out += d.toString();
    });
    child.on("error", () => resolve2("unknown"));
    child.on("close", () => resolve2(parseTarVersionOutput(out)));
  });
  dialectCache.set(bin, probe);
  return probe;
}
async function extractTarArchive(opts) {
  const bin = opts.bin ?? "tar";
  const dialect = await detectTarDialect(bin);
  const args = buildTarExtractArgs(opts.tgzPath, opts.destDir, { dialect, members: opts.members });
  mkdirSync2(opts.destDir, { recursive: true });
  await new Promise((resolve2, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (d) => {
      err += d.toString();
    });
    child.on("error", (e) => reject(e));
    child.on("close", (code) => code === 0 ? resolve2() : reject(new Error(`tar extract failed: ${err.trim()}`)));
  });
}
var dialectCache;
var init_tar = __esm({
  "../../src/utils/tar.ts"() {
    "use strict";
    dialectCache = /* @__PURE__ */ new Map();
  }
});

// ../../src/core/bin-cache.ts
import { createHash } from "node:crypto";
import { existsSync, mkdirSync as mkdirSync3, readFileSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join3 } from "node:path";
function bundleDir() {
  return process.env.OCRC_BUNDLE_DIR ?? join3(binCacheRoot(), "bundle");
}
function readBundleManifest(dir = bundleDir()) {
  const p = join3(dir, "manifest.json");
  if (!existsSync(p)) return void 0;
  try {
    return JSON.parse(readFileSync(p, "utf-8"));
  } catch {
    return void 0;
  }
}
function bundleArtifactPath(version, target, dir = bundleDir()) {
  return join3(dir, `cli-${target}-${version}.tgz`);
}
function takeBundleArtifact(version, target, dir = bundleDir()) {
  const file = bundleArtifactPath(version, target, dir);
  if (!existsSync(file)) return void 0;
  const digest = readBundleManifest(dir)?.digests?.[target]?.sha512;
  if (!digest) {
    log.warn(`bundle has ${file} but no digest for ${target} \u2014 ignoring it (unverified bytes are not worth using)`);
    return void 0;
  }
  const expected = digest.startsWith("sha512-") ? digest.slice(7) : digest;
  const actual = createHash("sha512").update(readFileSync(file)).digest("base64");
  if (actual !== expected) {
    throw new Error(`bundle artifact digest mismatch for ${target}@${version}: ${file} is not the copy the CI produced (refusing to use it)`);
  }
  return { file, sha512: actual };
}
function binCacheRoot() {
  const ocrcHome2 = process.env.OCRC_HOME ?? join3(homedir2(), ".ocrc");
  return join3(ocrcHome2, "bin-cache");
}
function npmTargetFor(platform, arch) {
  const a = arch === "arm64" || arch === "aarch64" ? "arm64" : "x64";
  return `${platform}-${a}`;
}
function verifyIntegrity(file, integrity) {
  const expected = integrity.startsWith("sha512-") ? integrity.slice(7) : integrity;
  const actual = createHash("sha512").update(readFileSync(file)).digest("base64");
  return actual === expected;
}
function proxyAwareFetch(url, timeoutMs) {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (proxy) log.warn(`HTTPS_PROXY=${redactProxyUrl(proxy)} is set but not applied to registry fetch (no proxy agent dependency); direct fetch attempted`);
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
}
function redactProxyUrl(proxy) {
  try {
    const u = new URL(proxy);
    if (!u.username && !u.password) return proxy;
    const auth = `***${u.password ? ":***" : ""}`;
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.protocol}//${auth}@${u.host}${path}${u.search}${u.hash}`;
  } catch {
    return "(proxy URL unparseable, hidden entirely)";
  }
}
async function fetchIntegrity(version, target, timeoutMs = 3e4) {
  const url = `${REGISTRY}/@opencode%2Fcli-${target}`;
  const res = await proxyAwareFetch(url, timeoutMs);
  if (!res.ok) throw new Error(`registry metadata ${res.status} for @opencode/cli-${target}`);
  const meta = await res.json();
  const integrity = meta.versions?.[version]?.dist?.integrity;
  if (!integrity) throw new Error(`no integrity for cli-${target}@${version}`);
  return integrity;
}
async function cacheArtifact(version, target, timeoutMs = 3e5) {
  const root = binCacheRoot();
  const dir = join3(root, version);
  const dest = join3(dir, `cli-${target}-${version}.tgz`);
  if (existsSync(dest)) {
    log.info(`cache hit: ${dest}`);
    return dest;
  }
  mkdirSync3(dir, { recursive: true });
  const bundled = takeBundleArtifact(version, target);
  if (bundled) {
    writeFileSync(dest, readFileSync(bundled.file), { mode: 420 });
    log.info(`bundle hit: ${bundled.file} \u2192 ${dest} (sha512 verified, no network used)`);
    return dest;
  }
  const integrity = await fetchIntegrity(version, target);
  const url = `${REGISTRY}/@opencode/cli-${target}/-/cli-${target}-${version}.tgz`;
  log.info(`downloading ${url}`);
  const res = await proxyAwareFetch(url, timeoutMs);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${dest}.part`;
  writeFileSync(tmp, buf);
  if (!verifyIntegrity(tmp, integrity)) {
    rmSync(tmp, { force: true });
    throw new Error(`integrity mismatch for cli-${target}@${version} \u2014 cache poisoned?`);
  }
  writeFileSync(dest, buf, { mode: 420 });
  rmSync(tmp, { force: true });
  return dest;
}
async function extractBinary(tgzPath, destDir) {
  mkdirSync3(destDir, { recursive: true });
  await extractTarArchive({ tgzPath, destDir, members: ["package/bin/opencode"] });
  const bin = join3(destDir, "package", "bin", "opencode");
  if (!existsSync(bin)) throw new Error(`binary missing after extract: ${bin}`);
  chmodSync(bin, 493);
  return bin;
}
function resolveV2Pin() {
  return process.env.OCRC_V2_PIN ?? void 0;
}
var log, REGISTRY;
var init_bin_cache = __esm({
  "../../src/core/bin-cache.ts"() {
    "use strict";
    init_logger();
    init_tar();
    log = createLogger("bin-cache");
    REGISTRY = "https://registry.npmjs.org";
  }
});

// ../../src/core/ssh-askpass.ts
import { chmodSync as chmodSync2, mkdirSync as mkdirSync4, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join4 } from "node:path";
function needsAskpass(spec) {
  return spec.sshAuth === "password" && !!spec.sshPassword;
}
function askpassShellScript() {
  return [
    "#!/bin/sh",
    "# Generated by ocrc. Contains no secret: the password arrives in",
    `# ${ASKPASS_VALUE_ENV} (see src/core/ssh-askpass.ts).`,
    'prompt="$1"',
    'case "$prompt" in',
    `  *assword*|*assphrase*) printf '%s\\n' "$${ASKPASS_VALUE_ENV}"; exit 0 ;;`,
    "esac",
    "printf '\\n'",
    ""
  ].join("\n");
}
function askpassPowerShellScript() {
  return [
    `$value = [Environment]::GetEnvironmentVariable('${ASKPASS_VALUE_ENV}')`,
    "if ($null -ne $value) { [Console]::Out.WriteLine($value) }",
    ""
  ].join("\n");
}
function askpassCmdWrapper() {
  return [
    "@echo off\r",
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0askpass.ps1"\r',
    ""
  ].join("\n");
}
function askpassDir(home = ocrcHome()) {
  return join4(home, "ssh");
}
function ensureAskpassFiles(dir = askpassDir(), platform = process.platform) {
  const wrapper = platform === "win32" ? join4(dir, "askpass.cmd") : join4(dir, "askpass.sh");
  if (written.has(wrapper)) return wrapper;
  mkdirSync4(dir, { recursive: true, mode: 448 });
  if (platform === "win32") {
    writeFileSync2(join4(dir, "askpass.ps1"), askpassPowerShellScript());
    writeFileSync2(wrapper, askpassCmdWrapper());
  } else {
    writeFileSync2(wrapper, askpassShellScript(), { mode: 448 });
    chmodSync2(wrapper, 448);
  }
  written.add(wrapper);
  return wrapper;
}
function askpassEnv(spec, opts = {}) {
  if (!needsAskpass(spec)) return void 0;
  const helper = ensureAskpassFiles(opts.dir ?? askpassDir(), opts.platform);
  return {
    ...process.env,
    SSH_ASKPASS_REQUIRE: "force",
    SSH_ASKPASS: helper,
    DISPLAY: "1",
    [ASKPASS_VALUE_ENV]: String(spec.sshPassword)
  };
}
var ASKPASS_VALUE_ENV, written;
var init_ssh_askpass = __esm({
  "../../src/core/ssh-askpass.ts"() {
    "use strict";
    init_paths();
    ASKPASS_VALUE_ENV = "OPENCHAMBER_SSH_ASKPASS_VALUE";
    written = /* @__PURE__ */ new Set();
  }
});

// ../../src/core/remote-instance-push.ts
import { createHash as createHash2 } from "node:crypto";
import { execFileSync, spawn as spawn2 } from "node:child_process";
import {
  copyFileSync,
  createReadStream,
  existsSync as existsSync2,
  mkdirSync as mkdirSync5,
  readFileSync as readFileSync2,
  renameSync as renameSync2,
  rmSync as rmSync2,
  statSync as statSync2,
  writeFileSync as writeFileSync3
} from "node:fs";
import { dirname, join as join5, win32 as win32Path } from "node:path";
function appCacheDir(appVersion) {
  return join5(binCacheRoot(), "remote-app", appVersion);
}
function appTreeDir(appVersion) {
  return join5(appCacheDir(appVersion), "tree");
}
function appPayloadPath(appVersion) {
  return join5(appCacheDir(appVersion), `app-${appVersion}.tar.gz`);
}
function appPackTierForGlibc(glibc) {
  const m = glibc?.match(/(\d+)\.(\d+)/);
  if (!m) return "modern";
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major < 2 || major === 2 && minor < 31 ? "legacy-glibc217" : "modern";
}
function appPackName(appVersion, tier) {
  return `ocrc-openchamber-pack-${appVersion}-linux-x64-${tier}.tar.gz`;
}
function appPackPath(appVersion, tier) {
  return join5(appCacheDir(appVersion), appPackName(appVersion, tier));
}
function appPackManifestUrl(appVersion) {
  const base = (process.env.OCRC_PACK_BASE ?? `https://github.com/BD7PIL/ocrc/releases/download/ocrc-openchamber-pack-${appVersion}`).replace(/\/+$/, "");
  return `${base}/ocrc-openchamber-pack-manifest.json`;
}
function parseAppPackManifest(raw, tier) {
  const manifest = raw;
  const entry = manifest?.tiers?.[tier];
  if (!entry?.asset || !entry.sha512Base64) return void 0;
  return { asset: entry.asset, sha512Base64: entry.sha512Base64 };
}
function verifiedPack(file, marker) {
  if (!existsSync2(file) || !existsSync2(marker)) return void 0;
  const sha = readFileSync2(marker, "utf-8").trim();
  if (!sha || sha512Base64(file) !== sha) return void 0;
  return { sha, shaHex: sha512Hex(file) };
}
async function ensureAppPack(appVersion, tier, opts = {}) {
  const file = appPackPath(appVersion, tier);
  const marker = `${file}.sha512`;
  if (!opts.force) {
    const cached = verifiedPack(file, marker);
    if (cached) return { file, bytes: statSync2(file).size, sha: cached.sha, shaHex: cached.shaHex, prepared: false, tier };
  }
  for (const dir of [opts.packDir, process.env.OCRC_PACK_DIR].filter((d) => !!d?.trim())) {
    const candidate = join5(dir, appPackName(appVersion, tier));
    if (!existsSync2(candidate)) continue;
    const sha = sha512Base64(candidate);
    mkdirSync5(dirname(file), { recursive: true });
    copyFileSync(candidate, file);
    writeFileSync3(marker, `${sha}
`);
    opts.onLog?.(`app pack in place: ${appPackName(appVersion, tier)} (local directory)`);
    return { file, bytes: statSync2(file).size, sha, shaHex: sha512Hex(file), prepared: false, tier };
  }
  try {
    const doFetch = opts.fetchImpl ?? fetch;
    const manifestUrl = appPackManifestUrl(appVersion);
    const res = await doFetch(manifestUrl, { signal: AbortSignal.timeout(2e4) });
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
    const entry = parseAppPackManifest(await res.json(), tier);
    if (!entry) throw new Error(`manifest has no ${tier} tier`);
    const url = new URL(entry.asset, manifestUrl).toString();
    const dl = await doFetch(url, { signal: AbortSignal.timeout(6e5) });
    if (!dl.ok) throw new Error(`pack HTTP ${dl.status}`);
    const bytes = Buffer.from(await dl.arrayBuffer());
    const sha = createHash2("sha512").update(bytes).digest("base64");
    if (sha !== entry.sha512Base64) throw new Error("pack sha512 mismatch");
    mkdirSync5(dirname(file), { recursive: true });
    writeFileSync3(file, bytes);
    writeFileSync3(marker, `${sha}
`);
    opts.onLog?.(`app pack fetched: ${appPackName(appVersion, tier)} (${(bytes.length / 1e6).toFixed(1)}MB)`);
    return { file, bytes: bytes.length, sha, shaHex: sha512Hex(file), prepared: false, tier };
  } catch (err) {
    opts.onLog?.(`app pack unavailable (${err.message}) \u2014 falling back to the control-side cross-install`);
    return void 0;
  }
}
function runtimeCacheDir() {
  return join5(binCacheRoot(), "remote-runtime", NODE_RUNTIME.version);
}
function runtimePayloadPath() {
  return join5(runtimeCacheDir(), NODE_RUNTIME.tarball);
}
function npmBinary(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}
function buildWindowsCommandLine(cmd, args) {
  for (const token of [cmd, ...args]) {
    if (/["%\r\n]/.test(token)) {
      const shown = token.length > 80 ? `${token.slice(0, 80)}\u2026` : token;
      throw new Error(`Windows command line rejected an unsafe token (quote / % expansion / newline): ${JSON.stringify(shown)}`);
    }
  }
  const quote = (a) => /[\s"&|<>^()%]/.test(a) ? `"${a}"` : a;
  return [cmd, ...args.map(quote)].join(" ");
}
function buildCrossInstallInvocation(appVersion, treeDir, platform = process.platform) {
  return {
    cmd: npmBinary(platform),
    // `npm.cmd` needs a shell on Windows; nothing else here does.
    needsShell: platform === "win32",
    args: [
      "install",
      "-g",
      "--prefix",
      treeDir,
      "--os=linux",
      "--cpu=x64",
      "--libc=glibc",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      `${APP_PACKAGE}@${appVersion}`
    ]
  };
}
function buildPackInvocation(treeDirName, outFileName) {
  return { cmd: "tar", args: ["-czf", outFileName, "-C", treeDirName, "."], needsShell: false };
}
function findAppPackageDir(treeDir) {
  for (const rel of ["lib/node_modules", "node_modules"]) {
    const dir = join5(treeDir, rel, "@openchamber", "web");
    if (existsSync2(join5(dir, "package.json"))) return dir;
  }
  return void 0;
}
function normalizeTreeLayout(treeDir) {
  const app = findAppPackageDir(treeDir);
  if (!app) throw new Error(`app package not found in tree: ${treeDir} (run the cross install first)`);
  if (app.startsWith(join5(treeDir, "lib"))) return { appPackageDir: app, moved: false };
  const src = join5(treeDir, "node_modules");
  const dest = join5(treeDir, "lib", "node_modules");
  mkdirSync5(join5(treeDir, "lib"), { recursive: true });
  if (existsSync2(dest)) rmSync2(dest, { recursive: true, force: true });
  renameSync2(src, dest);
  for (const shim of ["openchamber", "openchamber.cmd", "openchamber.ps1"]) {
    rmSync2(join5(treeDir, shim), { force: true });
  }
  return { appPackageDir: join5(dest, "@openchamber", "web"), moved: true };
}
function parseShasumsLine(text, name) {
  for (const line of (text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(trimmed);
    if (m && m[2].trim() === name) return m[1];
  }
  return void 0;
}
function buildRuntimeProbeCommand() {
  const p = instancePaths("x");
  return `if [ -x ${p.node} ]; then ${p.node} --version; else echo MISSING; fi`;
}
function buildAppProbeCommand(appVersion) {
  const p = instancePaths(appVersion);
  return `if [ -f ${p.cli} ]; then ${p.node} ${p.cli} --version; else echo MISSING; fi`;
}
function buildRuntimePushScript(sha256Hex2) {
  const p = instancePaths("x");
  const short = `node-v${NODE_RUNTIME.version}`;
  return [
    "set -e",
    `R="${p.root}"`,
    `S="$R/.staging/runtime-node-${NODE_RUNTIME.version}"`,
    'rm -rf "$S"',
    'mkdir -p "$S"',
    'cat > "$S/payload.tar.xz"',
    `if ! printf '%s  %s\\n' '${sha256Hex2}' "$S/payload.tar.xz" | sha256sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha256 mismatch (transfer corrupted or cache tainted)" >&2',
    "  exit 4",
    "fi",
    `mkdir -p "$R/runtime"`,
    `cd "$R/runtime"`,
    `tar xf "$S/payload.tar.xz"`,
    `rm -rf ${short}`,
    `mv ${NODE_RUNTIME.unpackedDir} ${short}`,
    'rm -rf "$S"',
    `${p.node} --version`,
    `echo "runtime: pushed"`
  ].join("\n");
}
function buildAppPushScript(appVersion, sha512Base642) {
  const p = instancePaths(appVersion);
  const cliRel = APP_CLI_REL;
  return [
    "set -e",
    `R="${p.root}"`,
    `N="${p.node}"`,
    `S="$R/.staging/app-${appVersion}"`,
    `P="${p.appPrefix}"`,
    `if [ ! -x "$N" ]; then echo "runtime missing: $N (push the runtime first)" >&2; exit 6; fi`,
    'rm -rf "$S"',
    'mkdir -p "$S/unpacked"',
    'cat > "$S/payload.tar.gz"',
    `if ! printf '%s  %s\\n' '${sha512Base642}' "$S/payload.tar.gz" | sha512sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha512 mismatch (transfer corrupted or cache tainted)" >&2',
    "  exit 4",
    "fi",
    'tar xzf "$S/payload.tar.gz" -C "$S/unpacked"',
    `if [ ! -f "$S/unpacked/${cliRel}" ]; then`,
    '  echo "payload shape unexpected: ' + cliRel + ' missing from payload" >&2',
    "  exit 5",
    "fi",
    `mkdir -p "$R/openchamber"`,
    `if [ -e "$P" ]; then rm -rf "$P.ocrc-bak"; mv "$P" "$P.ocrc-bak"; echo "backup: openchamber/${appVersion} \u2192 .ocrc-bak"; fi`,
    'mv "$S/unpacked" "$P"',
    'rm -rf "$S"',
    `"$N" "$P/${cliRel}" --version`,
    `echo "app: pushed"`
  ].join("\n");
}
function parseAppSlots(lsOutput) {
  return (lsOutput ?? "").split("\n").map((l) => l.trim()).filter((l) => APP_SLOT_NAME.test(l));
}
function pickRollbackTarget(slots, current) {
  const versions = [...new Set(slots)].filter((s) => /^\d+\.\d+\.\d+$/.test(s) && compareSemver(s, current) < 0).sort(compareSemver);
  return versions[versions.length - 1];
}
function pruneVictims(slots, keep) {
  return slots.filter((s) => APP_SLOT_NAME.test(s) && s !== keep && s !== `${keep}.ocrc-bak`);
}
function buildListAppSlotsCommand() {
  return `ls -1 "${instancePaths("x").root}/openchamber" 2>/dev/null || true`;
}
function buildPruneAppSlotsCommand(victims) {
  const dir = `${instancePaths("x").root}/openchamber`;
  return [
    "set -e",
    ...victims.map((v) => `rm -rf -- "${dir}/${v}"`),
    ...victims.map((v) => `echo "pruned: ${v}"`),
    'echo "PRUNE_DONE"'
  ].join("\n");
}
function buildStagingCleanupCommand() {
  return `rm -rf "${instancePaths("x").staging}" && echo "staging: cleaned"`;
}
function engineCacheDir(version, target = ENGINE_TARGET) {
  return join5(binCacheRoot(), "remote-engine", `${version}-${target}`);
}
function engineBinaryPath(version, target = ENGINE_TARGET) {
  return join5(engineCacheDir(version, target), "package", "bin", "opencode");
}
function controlDesktopEngineManifestPath(deps) {
  if (deps.platform !== "win32") return void 0;
  const localAppData = deps.env.LOCALAPPDATA;
  if (!localAppData) return void 0;
  return win32Path.join(localAppData, "Programs", "@openchamberelectron", "resources", "opencode-server", "assets", "manifest.json");
}
function controlDesktopEnginePath(deps) {
  if (deps.platform !== "win32") return void 0;
  const localAppData = deps.env.LOCALAPPDATA;
  if (!localAppData) return void 0;
  return win32Path.join(localAppData, "Programs", "@openchamberelectron", "OpenCode.exe");
}
function parseDesktopEngineManifestText(text) {
  if (!text) return void 0;
  try {
    const v = JSON.parse(text).version;
    return typeof v === "string" && v ? parseOpenCodeVersionOutput(v) : void 0;
  } catch {
    return void 0;
  }
}
function parseOpenCodeVersionOutput(text) {
  return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text ?? "")?.[1];
}
function probeControlEngineVersion(deps = defaultControlEngineDeps) {
  const manifest = controlDesktopEngineManifestPath(deps);
  if (manifest && deps.exists(manifest)) {
    const v = parseDesktopEngineManifestText(deps.readText(manifest));
    if (v && isSupportedEngineVersion(v)) return { version: v, via: "control-desktop" };
  }
  const desktop = controlDesktopEnginePath(deps);
  if (desktop && deps.exists(desktop)) {
    const v = parseOpenCodeVersionOutput(deps.versionOut(desktop, "desktop"));
    if (v && isSupportedEngineVersion(v)) return { version: v, via: "control-desktop" };
  }
  const fromPath = parseOpenCodeVersionOutput(deps.versionOut("opencode", "path"));
  if (fromPath && isSupportedEngineVersion(fromPath)) return { version: fromPath, via: "control-path" };
  return void 0;
}
function controlEngineMemoized() {
  if (controlEngineMemo === void 0) controlEngineMemo = probeControlEngineVersion() ?? null;
  return controlEngineMemo ?? void 0;
}
function resolveEnginePinWithSource(explicit, deps) {
  const named = explicit?.trim();
  if (named) return { version: named, source: "explicit" };
  const envPin = resolveV2Pin();
  if (envPin) return { version: envPin, source: "env" };
  const probe = deps ? probeControlEngineVersion(deps) : controlEngineMemoized();
  if (probe) return { version: probe.version, source: probe.via };
  return { version: DEFAULT_ENGINE_PIN, source: "fallback" };
}
function resolveEnginePin(explicit) {
  return resolveEnginePinWithSource(explicit).version;
}
function enginePinSourceNote(source) {
  switch (source) {
    case "explicit":
      return "--engine-version explicitly given";
    case "env":
      return "pinned by the OCRC_V2_PIN env var";
    case "control-desktop":
      return "following the OpenChamber desktop-embedded engine on the control machine";
    case "control-path":
      return "following the opencode on the control machine's PATH";
    case "fallback":
      return "fallback pin (control-machine engine probe failed)";
  }
}
function enginePinLine(version, source) {
  return `engine version ${version} (${enginePinSourceNote(source)})`;
}
function engineGlibcHintLine(version, tier) {
  if (version === DEFAULT_ENGINE_PIN) return void 0;
  if (tier !== "legacy-glibc217") return void 0;
  return `note: engine ${version} on the legacy-glibc217 (glibc 2.17) target needs on-target verification (the verified baseline is ${DEFAULT_ENGINE_PIN})`;
}
function buildDeployedEngineProbeCommand() {
  const e = `${instancePaths("x").engineDir}/opencode`;
  return `if [ -x ${e} ]; then ${e} --version; else echo MISSING; fi`;
}
function buildEnginePushScript(version, sha256Hex2) {
  const p = instancePaths("x");
  return [
    "set -e",
    `R="${p.root}"`,
    `E="${p.engineDir}/opencode"`,
    `S="$R/.staging/engine-${version}"`,
    'rm -rf "$S"',
    'mkdir -p "$S" "$(dirname "$E")"',
    'cat > "$S/opencode"',
    `if ! printf '%s  %s\\n' '${sha256Hex2}' "$S/opencode" | sha256sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha256 mismatch (transfer corrupted or cache tainted)" >&2',
    "  exit 4",
    "fi",
    'chmod 755 "$S/opencode"',
    'V=$("$S/opencode" --version 2>&1 | head -1)',
    `case "$V" in *'${version}'*) ;; *) echo "engine version gate failed: $V (expected ${version})" >&2; exit 7 ;; esac`,
    `if [ -e "$E" ]; then cp -p "$E" "$E.ocrc-bak"; echo "backup: engine/opencode \u2192 .ocrc-bak"; fi`,
    'mv "$S/opencode" "$E"',
    'rm -rf "$S"',
    '"$E" --version',
    'echo "engine: pushed"'
  ].join("\n");
}
function findEgressCommands(script) {
  const hits = /* @__PURE__ */ new Set();
  for (const [name, re] of EGRESS_PATTERNS) if (re.test(script)) hits.add(name);
  return [...hits];
}
function assertOfflineSafe(script, what = "remote script") {
  const hits = findEgressCommands(script);
  if (hits.length > 0) throw new Error(`${what} contains egress commands (${hits.join(", ")}) \u2014 forbidden in an offline setup`);
}
function buildOfflineGuardExports(port = 1) {
  const dead = `http://127.0.0.1:${port}`;
  return `export http_proxy='${dead}' https_proxy='${dead}' HTTP_PROXY='${dead}' HTTPS_PROXY='${dead}' no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost' npm_config_registry='${dead}/'; `;
}
function wrapForTrace(script, traceFile) {
  const b64 = Buffer.from(script, "utf-8").toString("base64");
  const p = instancePaths("x");
  return [
    `mkdir -p "${p.staging}"`,
    `printf %s '${b64}' | base64 -d > "${p.staging}/traced.sh"`,
    `strace -f -e trace=connect -o '${traceFile}' sh "${p.staging}/traced.sh"`,
    "rc=$?",
    `rm -f "${p.staging}/traced.sh"`,
    "exit $rc"
  ].join("\n");
}
function sha512Base64(file) {
  return createHash2("sha512").update(readFileSync2(file)).digest("base64");
}
function sha512Hex(file) {
  return createHash2("sha512").update(readFileSync2(file)).digest("hex");
}
function sha256Hex(file) {
  return createHash2("sha256").update(readFileSync2(file)).digest("hex");
}
function stdinRunTransport(script, opts = {}) {
  const command = [
    ...opts.marker ? [`# ${opts.marker}`] : [],
    "T=$(mktemp /tmp/.ocrc-pay.XXXXXX 2>/dev/null) || exit 95",
    'base64 -d > "$T" || { rm -f "$T"; exit 95; }',
    'sh "$T"',
    "rc=$?",
    'rm -f "$T"',
    "exit $rc"
  ].join("\n");
  return { command, payload: Buffer.from(script, "utf8").toString("base64") };
}
function sshRun(target, command, opts = {}) {
  return new Promise((resolve2) => {
    const child = spawn2("ssh", buildSshExecArgs(target, command), {
      stdio: ["ignore", "pipe", "pipe"],
      env: askpassEnv(target)
    });
    let stdout = "";
    let stderr = "";
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : void 0;
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve2({ code: null, stdout, stderr: `${stderr}
${err.message}` });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve2({ code, stdout, stderr });
    });
  });
}
function sshRunWithStdin(target, command, input, opts = {}) {
  return new Promise((resolve2) => {
    const child = spawn2("ssh", buildSshExecArgs(target, command), {
      stdio: ["pipe", "pipe", "pipe"],
      env: askpassEnv(target)
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve2(r);
    };
    const timer = opts.timeoutMs ? setTimeout(() => {
      child.kill("SIGKILL");
      done({ code: null, stdout, stderr: `${stderr}
timeout after ${opts.timeoutMs}ms` });
    }, opts.timeoutMs) : void 0;
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => done({ code: null, stdout, stderr: `${stderr}
${err.message}` }));
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.stdin?.on("error", () => {
    });
    child.stdin?.end(input);
  });
}
function pushFileOverSsh(target, file, script, opts = {}) {
  return new Promise((resolve2) => {
    const total = statSync2(file).size;
    let sent = 0;
    const child = spawn2("ssh", buildSshExecArgs(target, script), {
      stdio: ["pipe", "pipe", "pipe"],
      env: askpassEnv(target)
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve2(r);
    };
    const timer = opts.timeoutMs ? setTimeout(() => {
      child.kill("SIGKILL");
      done({ code: null, stdout, stderr: `${stderr}
timeout after ${opts.timeoutMs}ms` });
    }, opts.timeoutMs) : void 0;
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => done({ code: null, stdout, stderr: `${stderr}
${err.message}` }));
    child.on("close", (code) => done({ code, stdout, stderr }));
    const src = createReadStream(file);
    src.on("data", (chunk) => {
      sent += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      opts.onProgress?.(sent, total);
    });
    src.on("error", (err) => {
      try {
        child.kill();
      } catch {
      }
      done({ code: null, stdout, stderr: `${stderr}
read ${file}: ${err.message}` });
    });
    child.stdin?.on("error", (err) => {
      if (err.code !== "EPIPE") stderr += `
stdin: ${err.message}`;
    });
    src.pipe(child.stdin);
  });
}
function pipeTarOverSsh(target, dir, script, timeoutMs = 12e4, opts) {
  return new Promise((resolve2) => {
    const excludes = (opts?.exclude ?? []).map((pattern) => `--exclude=${pattern}`);
    const tar = spawn2("tar", ["-czf", "-", ...excludes, "-C", dir, "."], { stdio: ["ignore", "pipe", "pipe"] });
    const remote = spawn2("ssh", buildSshExecArgs(target, script), {
      stdio: ["pipe", "pipe", "pipe"],
      env: askpassEnv(target)
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve2(r);
    };
    const timer = setTimeout(() => {
      try {
        remote.kill("SIGKILL");
      } catch {
      }
      try {
        tar.kill("SIGKILL");
      } catch {
      }
      done({ code: null, stdout, stderr: `${stderr}
timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    remote.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    remote.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    remote.on("error", (err) => done({ code: null, stdout, stderr: `${stderr}
${err.message}` }));
    remote.on("close", (code) => done({ code, stdout, stderr }));
    remote.stdin?.on("error", () => {
    });
    tar.on("error", (err) => {
      try {
        remote.kill();
      } catch {
      }
      done({ code: null, stdout, stderr: `${stderr}
tar: ${err.message}` });
    });
    tar.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    if (opts?.onProgress) {
      let sent = 0;
      tar.stdout?.on("data", (d) => {
        sent += d.length;
        opts.onProgress?.(sent);
      });
    }
    tar.stdout?.pipe(remote.stdin);
  });
}
async function runInvocation(inv, cwd) {
  await new Promise((resolve2, reject) => {
    const child = inv.needsShell ? spawn2(buildWindowsCommandLine(inv.cmd, inv.args), { cwd, shell: true, stdio: ["ignore", "ignore", "pipe"] }) : spawn2(inv.cmd, inv.args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (d) => {
      err += d.toString();
    });
    child.on("error", (e) => reject(new Error(`${inv.cmd}: ${e.message}`)));
    child.on("close", (code) => code === 0 ? resolve2() : reject(new Error(`${inv.cmd} ${inv.args.join(" ")} exited with code ${code}
${err.trim().slice(-2e3)}`)));
  });
}
async function ensureAppTree(appVersion, opts = {}) {
  const treeDir = appTreeDir(appVersion);
  if (opts.force) rmSync2(treeDir, { recursive: true, force: true });
  if (findAppPackageDir(treeDir)) {
    const layout2 = normalizeTreeLayout(treeDir);
    if (layout2.moved) opts.onLog?.(`tree normalized to lib/node_modules: ${layout2.appPackageDir}`);
    return { treeDir, installed: false };
  }
  mkdirSync5(dirname(treeDir), { recursive: true });
  const inv = buildCrossInstallInvocation(appVersion, treeDir);
  opts.onLog?.(`$ ${inv.cmd} ${inv.args.join(" ")}`);
  await runInvocation(inv, dirname(treeDir));
  const layout = normalizeTreeLayout(treeDir);
  opts.onLog?.(`tree ready: ${layout.appPackageDir}${layout.moved ? " (normalized to lib/node_modules)" : ""}`);
  return { treeDir, installed: true };
}
async function ensureAppPayload(appVersion, opts = {}) {
  if (opts.tier) {
    const pack = await ensureAppPack(appVersion, opts.tier, { force: opts.force, onLog: opts.onLog, packDir: opts.packDir });
    if (pack) return pack;
  }
  const { treeDir } = await ensureAppTree(appVersion, opts);
  const payload = appPayloadPath(appVersion);
  const marker = `${payload}.sha512`;
  const fresh = existsSync2(payload) && existsSync2(marker) && statSync2(payload).mtimeMs >= statSync2(treeDir).mtimeMs;
  if (fresh && !opts.force) {
    const bytes = statSync2(payload).size;
    return { file: payload, bytes, sha: readFileSync2(marker, "utf-8").trim(), shaHex: sha512Hex(payload), prepared: false };
  }
  const inv = buildPackInvocation("tree", `app-${appVersion}.tar.gz`);
  opts.onLog?.(`$ tar czf ${payload} -C ${treeDir} .`);
  await runInvocation(inv, appCacheDir(appVersion));
  const sha = sha512Base64(payload);
  writeFileSync3(marker, `${sha}
`);
  return { file: payload, bytes: statSync2(payload).size, sha, shaHex: sha512Hex(payload), prepared: true };
}
async function ensureRuntimePayload(opts = {}) {
  const file = runtimePayloadPath();
  const sums = join5(runtimeCacheDir(), "SHASUMS256.txt");
  const marker = `${file}.sha256`;
  if (existsSync2(file) && existsSync2(marker) && !opts.force) {
    const sha2 = readFileSync2(marker, "utf-8").trim();
    if (sha256Hex(file) === sha2) return { file, bytes: statSync2(file).size, sha: sha2, shaHex: sha2, prepared: false };
    opts.onLog?.(`cache checksum mismatch, refetching: ${file}`);
    rmSync2(file, { force: true });
  }
  mkdirSync5(runtimeCacheDir(), { recursive: true });
  const fetchTo = async (url, dest) => {
    opts.onLog?.(`$ curl -fsSL ${url}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(6e5) });
    if (!res.ok) throw new Error(`GET ${url} \u2192 HTTP ${res.status}`);
    writeFileSync3(dest, Buffer.from(await res.arrayBuffer()));
  };
  await fetchTo(`${NODE_RUNTIME.base}/SHASUMS256.txt`, sums);
  await fetchTo(`${NODE_RUNTIME.base}/${NODE_RUNTIME.tarball}`, file);
  const expected = parseShasumsLine(readFileSync2(sums, "utf-8"), NODE_RUNTIME.tarball);
  if (!expected) throw new Error(`SHASUMS256.txt has no entry for ${NODE_RUNTIME.tarball}`);
  const sha = sha256Hex(file);
  if (sha !== expected) {
    rmSync2(file, { force: true });
    throw new Error(`runtime tarball sha256 mismatch: expected ${expected.slice(0, 16)}\u2026, got ${sha.slice(0, 16)}\u2026`);
  }
  writeFileSync3(marker, `${sha}
`);
  return { file, bytes: statSync2(file).size, sha, shaHex: sha, prepared: true };
}
function decorate(script, what, diag, label) {
  assertOfflineSafe(script, `${label} remote script`);
  let out = diag?.guard ? `${buildOfflineGuardExports()}${script}` : script;
  if (diag?.trace) out = wrapForTrace(out, `${diag.trace}.${what}`);
  return out;
}
function tailLine(r, host) {
  const text = `${r.stdout}
${r.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = text[text.length - 1] ?? `exit ${r.code}`;
  const hint = host ? hostKeyFailureHint(host, r.stderr) : "";
  return hint ? `${line}
${hint}` : line;
}
async function probeRemoteRuntime(target) {
  const r = await sshRun(target, buildRuntimeProbeCommand(), { timeoutMs: 3e4 });
  const v = r.stdout.trim().split("\n")[0] ?? "";
  return v && v !== "MISSING" ? v : void 0;
}
async function probeRemoteApp(target, appVersion) {
  const r = await sshRun(target, buildAppProbeCommand(appVersion), { timeoutMs: 6e4 });
  const v = r.stdout.trim().split("\n")[0] ?? "";
  return v && v !== "MISSING" ? v : void 0;
}
async function deployRuntimeToRemote(target, opts = {}) {
  const existing = await probeRemoteRuntime(target);
  if (existing === `v${NODE_RUNTIME.version}` && !opts.force) {
    opts.onLog?.(`runtime already in place: ${existing} (skipping push)`);
    return { ok: true, detail: `already in place ${existing}` };
  }
  const payload = await ensureRuntimePayload(opts);
  const script = decorate(buildRuntimePushScript(payload.shaHex), "runtime", opts, "runtime push");
  opts.onLog?.(`pushing runtime ${(payload.bytes / 1e6).toFixed(1)}MB (sha256 ${payload.shaHex.slice(0, 12)}\u2026)`);
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 9e5, onProgress: opts.onProgress });
  if (r.code !== 0) return { ok: false, detail: `runtime push failed: ${tailLine(r, target.host)}` };
  const version = r.stdout.trim().split("\n").filter((l) => /^v\d/.test(l)).pop() ?? "";
  if (version !== `v${NODE_RUNTIME.version}`) return { ok: false, detail: `runtime version mismatch: ${version || "(no output)"}` };
  return { ok: true, detail: `pushed ${version}` };
}
async function deployAppToRemote(target, appVersion, opts = {}) {
  const existing = await probeRemoteApp(target, appVersion);
  if (existing === appVersion && !opts.force) {
    opts.onLog?.(`app already in place: ${existing} (skipping push)`);
    return { ok: true, detail: `already in place ${existing}` };
  }
  const payload = await ensureAppPayload(appVersion, opts);
  const script = decorate(buildAppPushScript(appVersion, payload.shaHex), "app", opts, "app push");
  opts.onLog?.(`pushing app ${(payload.bytes / 1e6).toFixed(1)}MB (sha512 ${payload.shaHex.slice(0, 12)}\u2026)`);
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 18e5, onProgress: opts.onProgress });
  if (r.code !== 0) return { ok: false, detail: `app push failed: ${tailLine(r, target.host)}` };
  const version = r.stdout.trim().split("\n").filter((l) => /^\d+\.\d+\.\d+/.test(l)).pop() ?? "";
  if (version !== appVersion) return { ok: false, detail: `app version mismatch: ${version || "(no output)"}` };
  return { ok: true, detail: `pushed ${version}` };
}
async function ensureEngineBinary(opts = {}) {
  const resolution = resolveEnginePinWithSource(opts.version);
  if (!opts.version?.trim()) opts.onLog?.(enginePinLine(resolution.version, resolution.source));
  const version = resolution.version;
  const target = opts.target ?? npmTargetFor("linux", "x64");
  const bin = engineBinaryPath(version, target);
  const marker = `${bin}.sha256`;
  if (existsSync2(bin) && existsSync2(marker) && !opts.force) {
    const sha2 = sha256Hex(bin);
    if (sha2 === readFileSync2(marker, "utf-8").trim()) {
      return { file: bin, bytes: statSync2(bin).size, sha: sha2, shaHex: sha2, prepared: false, version, target };
    }
    opts.onLog?.(`engine cache checksum mismatch, refetching: ${bin}`);
    rmSync2(bin, { force: true });
  }
  opts.onLog?.(`$ bin-cache: @opencode/cli-${target}@${version}`);
  const tgz = await cacheArtifact(version, target);
  const extracted = await extractBinary(tgz, engineCacheDir(version, target));
  const sha = sha256Hex(extracted);
  writeFileSync3(`${extracted}.sha256`, `${sha}
`);
  return { file: extracted, bytes: statSync2(extracted).size, sha, shaHex: sha, prepared: true, version, target };
}
async function probeRemoteEngine(target) {
  const r = await sshRun(target, buildDeployedEngineProbeCommand(), { timeoutMs: 3e4 });
  const v = r.stdout.trim().split("\n")[0] ?? "";
  return v && v !== "MISSING" ? v : void 0;
}
async function deployEngineToRemote(target, opts = {}) {
  const payload = await ensureEngineBinary(opts);
  const expected = `opencode v${payload.version}`;
  const existing = await probeRemoteEngine(target);
  const path = `${instancePaths("x").engineDir}/opencode`;
  if (existing === expected && !opts.force) {
    opts.onLog?.(`engine already in place: ${existing} (skipping push)`);
    return { ok: true, detail: `already in place ${expected}`, version: payload.version, path };
  }
  const script = decorate(buildEnginePushScript(payload.version, payload.shaHex), "engine", opts, "engine push");
  opts.onLog?.(`pushing engine ${payload.version} ${(payload.bytes / 1e6).toFixed(0)}MB (sha256 ${payload.shaHex.slice(0, 12)}\u2026)`);
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 9e5, onProgress: opts.onProgress });
  if (r.code !== 0) return { ok: false, detail: `engine push failed: ${tailLine(r, target.host)}`, version: payload.version, path };
  const printed = r.stdout.trim().split("\n").filter((l) => /opencode v/.test(l)).pop() ?? "";
  if (printed !== expected) return { ok: false, detail: `engine version mismatch: ${printed || "(no output)"} (expected ${expected})`, version: payload.version, path };
  return { ok: true, detail: `pushed ${printed}`, version: payload.version, path };
}
async function provisionOffline(target, appVersion, opts = {}) {
  opts.onStep?.("runtime", "start");
  const runtime = await deployRuntimeToRemote(target, opts);
  if (!runtime.ok) {
    opts.onStep?.("runtime", "failed");
    const why = { version: resolveEnginePin(opts.engineVersion), path: `${instancePaths("x").engineDir}/opencode` };
    return {
      ok: false,
      runtime,
      engine: { ok: false, detail: "runtime not ready, skipping engine", ...why },
      app: { ok: false, detail: "runtime not ready, skipping app" }
    };
  }
  opts.onStep?.("runtime", "done");
  let engine;
  if (opts.skipEngine) {
    engine = { ok: true, detail: "skipped by explicit pin (using the remote machine's existing engine)", version: opts.engineVersion ?? "", path: "" };
  } else {
    opts.onStep?.("engine", "start");
    engine = await deployEngineToRemote(target, { ...opts, version: opts.engineVersion });
    opts.onStep?.("engine", engine.ok ? "done" : "failed");
  }
  opts.onStep?.("app", "start");
  const app = await deployAppToRemote(target, appVersion, opts);
  opts.onStep?.("app", app.ok ? "done" : "failed");
  const ok = runtime.ok && engine.ok && app.ok;
  if (ok) {
    const r = await sshRun(target, buildStagingCleanupCommand(), { timeoutMs: 3e4 });
    if (r.code !== 0) opts.onLog?.("staging cleanup did not succeed (non-blocking; the next successful install sweeps again)");
  }
  return { ok, runtime, engine, app };
}
var log2, APP_PACKAGE, APP_SLOT_NAME, ENGINE_TARGET, PATH_PROBE_BIN, defaultControlEngineDeps, controlEngineMemo, EGRESS_PATTERNS;
var init_remote_instance_push = __esm({
  "../../src/core/remote-instance-push.ts"() {
    "use strict";
    init_logger();
    init_bin_cache();
    init_remote_common();
    init_ssh_askpass();
    init_remote_instance();
    log2 = createLogger("remote-instance-push");
    APP_PACKAGE = "@openchamber/web";
    APP_SLOT_NAME = /^(\d+\.\d+\.\d+)(\.ocrc-bak)?$/;
    ENGINE_TARGET = "linux-x64";
    PATH_PROBE_BIN = "opencode";
    defaultControlEngineDeps = {
      platform: process.platform,
      env: process.env,
      exists: (p) => existsSync2(p),
      readText: (p) => {
        try {
          return readFileSync2(p, "utf8");
        } catch {
          return void 0;
        }
      },
      versionOut: (bin, via) => {
        try {
          const stdio = ["ignore", "pipe", "pipe"];
          if (via === "path" && process.platform === "win32") {
            if (bin !== PATH_PROBE_BIN) {
              throw new Error(`the through-shell PATH probe only allows the internal constant ${PATH_PROBE_BIN}, got: ${bin}`);
            }
            return execFileSync(`${bin} --version`, { encoding: "utf8", timeout: 15e3, windowsHide: true, stdio, shell: true });
          }
          return execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 15e3, windowsHide: true, stdio });
        } catch {
          return void 0;
        }
      }
    };
    EGRESS_PATTERNS = [
      ["curl", /\bcurl\b/],
      ["wget", /\bwget\b/],
      ["npm", /\bnpm\b/],
      ["npx", /\bnpx\b/],
      ["yarn", /\byarn\b/],
      ["pnpm", /\bpnpm\b/],
      ["bun", /\bbun\b/],
      ["git", /\bgit\b/],
      ["pip", /\bpip3?\b/],
      ["apt", /\bapt(-get)?\b/],
      ["yum", /\byum\b/],
      ["dnf", /\bdnf\b/],
      ["ssh", /\bssh\b/],
      ["scp/sftp", /\b(?:scp|sftp)\b/],
      ["nc/telnet", /\b(?:nc|ncat|telnet)\b/],
      ["upstream installer", /opencode\.ai\/install/]
    ];
  }
});

// ../../src/core/components.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
import { cpSync, existsSync as existsSync3, mkdirSync as mkdirSync6, readFileSync as readFileSync3, readdirSync, rmSync as rmSync3, statSync as statSync3, writeFileSync as writeFileSync4 } from "node:fs";
import { homedir as homedir3, tmpdir } from "node:os";
import { basename, dirname as dirname2, isAbsolute, join as join6, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
function fail(source, message) {
  throw new Error(`${source}: ${message}`);
}
function requireString(source, value, field) {
  if (typeof value !== "string" || value.trim().length === 0) fail(source, `${field} must be a non-empty string`);
  return value;
}
function parseComponentManifest(raw, source = "provision.json") {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(source, "must be a JSON object");
  const doc = raw;
  if (doc.schema !== COMPONENT_SCHEMA) fail(source, `schema must be ${COMPONENT_SCHEMA} (got ${String(doc.schema)})`);
  const manifest = {
    schema: COMPONENT_SCHEMA,
    name: requireString(source, doc.name, "name"),
    version: requireString(source, doc.version, "version")
  };
  if (doc.license !== void 0) manifest.license = requireString(source, doc.license, "license");
  if (doc.host !== void 0) {
    if (typeof doc.host !== "object" || doc.host === null) fail(source, "host must be an object");
    const host = doc.host;
    manifest.host = {
      node: host.node === void 0 ? void 0 : requireString(source, host.node, "host.node"),
      os: Array.isArray(host.os) ? host.os.map((v) => requireString(source, v, "host.os[]")) : void 0,
      arch: Array.isArray(host.arch) ? host.arch.map((v) => requireString(source, v, "host.arch[]")) : void 0
    };
  }
  if (doc.enginePlugin !== void 0) {
    if (typeof doc.enginePlugin !== "object" || doc.enginePlugin === null) fail(source, "enginePlugin must be an object");
    const plugin = doc.enginePlugin;
    const kind = plugin.kind;
    if (kind !== "package" && kind !== "directory") fail(source, "enginePlugin.kind accepts only package | directory");
    manifest.enginePlugin = {
      spec: requireString(source, plugin.spec, "enginePlugin.spec"),
      kind,
      entry: plugin.entry === void 0 ? void 0 : requireString(source, plugin.entry, "enginePlugin.entry"),
      requiresPeer: Array.isArray(plugin.requiresPeer) ? plugin.requiresPeer.map((v) => requireString(source, v, "enginePlugin.requiresPeer[]")) : void 0
    };
  }
  if (doc.artifacts !== void 0) {
    if (!Array.isArray(doc.artifacts)) fail(source, "artifacts must be an array");
    manifest.artifacts = doc.artifacts.map((entry, i) => {
      if (typeof entry !== "object" || entry === null) fail(source, `artifacts[${i}] must be an object`);
      const a = entry;
      const sha256 = requireString(source, a.sha256, `artifacts[${i}].sha256`).toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha256)) fail(source, `artifacts[${i}].sha256 must be 64 hex chars`);
      const dest = requireString(source, a.dest, `artifacts[${i}].dest`);
      if (!dest.startsWith("~/") && !dest.startsWith("/")) fail(source, `artifacts[${i}].dest must start with ~/ or be an absolute path`);
      return {
        id: requireString(source, a.id, `artifacts[${i}].id`),
        version: requireString(source, a.version, `artifacts[${i}].version`),
        url: requireString(source, a.url, `artifacts[${i}].url`),
        sha256,
        size: typeof a.size === "number" ? a.size : void 0,
        dest,
        mode: a.mode === void 0 ? void 0 : requireString(source, a.mode, `artifacts[${i}].mode`)
      };
    });
  }
  if (doc.extension !== void 0) {
    if (typeof doc.extension !== "object" || doc.extension === null) fail(source, "extension must be an object");
    const e = doc.extension;
    const zip = requireString(source, e.zip, "extension.zip");
    if (!/^https:\/\//.test(zip) || !zip.endsWith(".zip")) fail(source, "extension.zip must be an https .zip URL");
    manifest.extension = {
      apiVersion: typeof e.apiVersion === "number" ? e.apiVersion : fail(source, "extension.apiVersion must be a number"),
      id: requireString(source, e.id, "extension.id"),
      zip,
      tag: e.tag === void 0 ? void 0 : requireString(source, e.tag, "extension.tag"),
      capabilities: Array.isArray(e.capabilities) ? e.capabilities.map((v) => requireString(source, v, "extension.capabilities[]")) : void 0,
      filesystem: Array.isArray(e.filesystem) ? e.filesystem.map((v) => requireString(source, v, "extension.filesystem[]")) : void 0
    };
  }
  if (doc.configSync !== void 0) {
    if (!Array.isArray(doc.configSync)) fail(source, "configSync must be an array");
    manifest.configSync = doc.configSync.map((v) => requireString(source, v, "configSync[]"));
  }
  if (doc.pluginOptions !== void 0) {
    if (typeof doc.pluginOptions !== "object" || doc.pluginOptions === null || Array.isArray(doc.pluginOptions)) {
      fail(source, "pluginOptions must be an object");
    }
    manifest.pluginOptions = doc.pluginOptions;
  }
  if (doc.verify !== void 0) {
    if (!Array.isArray(doc.verify)) fail(source, "verify must be an array");
    manifest.verify = doc.verify.map((entry, i) => {
      if (typeof entry !== "object" || entry === null) fail(source, `verify[${i}] must be an object`);
      const v = entry;
      if (v.kind === "file") {
        const when = v.when === "directory" ? "directory" : void 0;
        return {
          kind: "file",
          path: requireString(source, v.path, `verify[${i}].path`),
          mode: v.mode === void 0 ? void 0 : requireString(source, v.mode, `verify[${i}].mode`),
          when
        };
      }
      if (v.kind === "engine-plugin-loaded") {
        return { kind: "engine-plugin-loaded", spec: requireString(source, v.spec, `verify[${i}].spec`) };
      }
      if (v.kind === "guest-installed") {
        return { kind: "guest-installed", id: requireString(source, v.id, `verify[${i}].id`) };
      }
      return fail(source, `verify[${i}].kind unrecognized (${String(v.kind)})`);
    });
  }
  return manifest;
}
function tarBinary() {
  return process.platform === "win32" ? join6(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
}
function tarReadMember(tarball, member) {
  return execFileSync2(tarBinary(), ["-xOf", tarball, member], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}
function reconcileVersion(manifest, packageJsonText) {
  if (!packageJsonText) return manifest;
  try {
    const v = JSON.parse(packageJsonText).version;
    if (typeof v === "string" && v.length > 0 && v !== manifest.version) return { ...manifest, version: v };
  } catch {
  }
  return manifest;
}
function readManifestFromDir(dir) {
  const file = join6(dir, "provision.json");
  if (!existsSync3(file)) throw new Error(`${dir}: no provision.json (a component must ship its own install contract)`);
  const manifest = parseComponentManifest(JSON.parse(readFileSync3(file, "utf8")), file);
  const pkgFile = join6(dir, "package.json");
  return reconcileVersion(manifest, existsSync3(pkgFile) ? readFileSync3(pkgFile, "utf8") : null);
}
function readManifestFromTarball(tarball) {
  let text;
  try {
    text = tarReadMember(tarball, "package/provision.json");
  } catch {
    throw new Error(`${tarball}: no package/provision.json in the package`);
  }
  const manifest = parseComponentManifest(JSON.parse(text), `${tarball}:package/provision.json`);
  let pkgText = null;
  try {
    pkgText = tarReadMember(tarball, "package/package.json");
  } catch {
  }
  return reconcileVersion(manifest, pkgText);
}
function componentCacheDir() {
  const home = process.env.OCRC_HOME ?? join6(homedir3(), ".ocrc");
  return join6(home, "component-cache");
}
function sha256File(file) {
  return createHash3("sha256").update(readFileSync3(file)).digest("hex");
}
function packDirectory(dir) {
  const staging = join6(tmpdir(), `ocrc-component-${process.pid}-${Date.now()}`);
  const target = join6(staging, "package");
  mkdirSync6(target, { recursive: true });
  cpSync(dir, target, {
    recursive: true,
    filter: (src) => {
      const name = basename(src);
      return name !== "node_modules" && name !== ".git" && name !== ".zcode";
    }
  });
  const out = `${staging}.tgz`;
  execFileSync2(tarBinary(), ["-czf", out, "-C", staging, "package"]);
  rmSync3(staging, { recursive: true, force: true });
  return out;
}
function findNpmCliJs() {
  const candidates = [];
  const viaEnv = process.env.npm_execpath;
  if (viaEnv && /npm-cli\.js$/.test(viaEnv.replaceAll("\\", "/")) && existsSync3(viaEnv)) candidates.push(viaEnv);
  const nodeDir = dirname2(process.execPath);
  candidates.push(
    join6(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join6(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
  );
  return candidates.find((c) => existsSync3(c));
}
function npmPackInvocation(spec, platform, execPath, npmCli) {
  const trimmed = spec.trim();
  if (trimmed === "" || trimmed.startsWith("-")) {
    throw new Error(`invalid component npm spec (empty or leading - would be parsed as an npm flag): ${JSON.stringify(spec)}`);
  }
  if (platform === "win32") {
    if (!npmCli) {
      throw new Error("cannot find npm-cli.js on Windows (<node dir>/node_modules/npm/bin/npm-cli.js) \u2014 npm pack refuses to run through a shell; fix the Node install layout or set npm_execpath");
    }
    return { command: execPath, args: [npmCli, "pack", spec] };
  }
  return { command: "npm", args: ["pack", spec] };
}
function packNpmSpec(spec) {
  const dir = join6(tmpdir(), `ocrc-npm-${process.pid}-${Date.now()}`);
  mkdirSync6(dir, { recursive: true });
  const inv = npmPackInvocation(spec, process.platform, process.execPath, findNpmCliJs());
  try {
    execFileSync2(inv.command, [...inv.args, "--silent", "--pack-destination", dir], {
      stdio: ["ignore", "ignore", "pipe"]
    });
  } catch (err) {
    rmSync3(dir, { recursive: true, force: true });
    throw err;
  }
  const tgz = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  if (!tgz) {
    rmSync3(dir, { recursive: true, force: true });
    throw new Error(`npm pack ${spec}: produced no tgz`);
  }
  return join6(dir, tgz);
}
function probeTarball(tarball) {
  let provision = null;
  try {
    provision = tarReadMember(tarball, "package/provision.json");
  } catch {
  }
  if (provision !== null) {
    try {
      return { kind: "component", manifest: readManifestFromTarball(tarball) };
    } catch (err) {
      return { kind: "corrupt", message: `invalid provision.json: ${err.message}` };
    }
  }
  try {
    execFileSync2(tarBinary(), ["-xOf", tarball, "package/package.json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { kind: "corrupt", message: "broken tgz or not an npm package layout (a package/ prefix is expected)" };
  }
  return { kind: "plain" };
}
function exactNpmVersion(spec) {
  const m = /^(?:(@[^/@]+)\/)?([^/@]+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(spec.trim());
  if (!m) return null;
  return { scopeless: m[2], version: m[3] };
}
function fetchNpmSpec(spec) {
  const cache2 = componentCacheDir();
  const exact = exactNpmVersion(spec);
  if (exact) {
    const cached = join6(cache2, `${exact.scopeless}-${exact.version}.tgz`);
    if (existsSync3(cached)) {
      const probe = probeTarball(cached);
      if (probe.kind === "component") return { kind: "component", manifest: probe.manifest, tarball: cached, sha256: sha256File(cached) };
      if (probe.kind === "plain") return { kind: "plain", tarball: cached };
    }
  }
  const packed = packNpmSpec(spec);
  try {
    const probe = probeTarball(packed);
    if (probe.kind === "corrupt") throw new Error(`${spec}: ${probe.message}`);
    mkdirSync6(cache2, { recursive: true });
    if (probe.kind === "component") {
      const cached = join6(cache2, `${probe.manifest.name}-${probe.manifest.version}.tgz`);
      if (!existsSync3(cached) || sha256File(cached) !== sha256File(packed)) {
        writeFileSync4(cached, readFileSync3(packed), { mode: 420 });
      }
      return { kind: "component", manifest: probe.manifest, tarball: cached, sha256: sha256File(cached) };
    }
    try {
      const pkg = JSON.parse(tarReadMember(packed, "package/package.json"));
      const name = typeof pkg.name === "string" && pkg.name ? pkg.name.includes("/") ? pkg.name.split("/").pop() : pkg.name : void 0;
      if (name && typeof pkg.version === "string" && pkg.version) {
        const cached = join6(cache2, `${name}-${pkg.version}.tgz`);
        if (!existsSync3(cached) || sha256File(cached) !== sha256File(packed)) {
          writeFileSync4(cached, readFileSync3(packed), { mode: 420 });
        }
        return { kind: "plain", tarball: cached };
      }
    } catch {
    }
    return { kind: "plain" };
  } finally {
    rmSync3(dirname2(packed), { recursive: true, force: true });
  }
}
async function prepareComponent(source) {
  let tarball;
  let temporary;
  let directory;
  let manifest;
  if (existsSync3(source) && statSync3(source).isDirectory()) {
    directory = source;
    manifest = readManifestFromDir(source);
    tarball = packDirectory(source);
    temporary = tarball;
  } else if (existsSync3(source)) {
    manifest = readManifestFromTarball(source);
    tarball = source;
  } else {
    const fetched = fetchNpmSpec(source);
    if (fetched.kind === "plain") throw new Error(`${source}: no provision.json in the package (a component must ship its own install contract)`);
    manifest = fetched.manifest;
    tarball = fetched.tarball;
  }
  const cache2 = componentCacheDir();
  mkdirSync6(cache2, { recursive: true });
  const cached = join6(cache2, `${manifest.name}-${manifest.version}.tgz`);
  if (!existsSync3(cached) || sha256File(cached) !== sha256File(tarball)) {
    writeFileSync4(cached, readFileSync3(tarball), { mode: 420 });
  }
  if (temporary) rmSync3(temporary, { force: true });
  return { manifest, tarball: cached, sha256: sha256File(cached), directory };
}
async function resolveComponentSources(opts = {}) {
  const out = { components: [], syncEntries: [], excludedLocal: [], names: [], notes: [], failures: [] };
  for (const source of opts.components ?? []) {
    const prepared = await prepareComponent(source);
    const isDir = existsSync3(source) && statSync3(source).isDirectory();
    out.components.push({
      prepared,
      explicit: true,
      index: out.components.length + 1,
      raw: source,
      sourceKind: isDir ? "directory" : existsSync3(source) ? "tarball" : "npm"
    });
    out.names.push(prepared.manifest.name);
  }
  if (!opts.componentsFromConfig) return out;
  const cfg = readLocalEffectiveConfig({ dir: opts.configDir });
  if (cfg.layers.length === 0) {
    if (opts.syncOnly) {
      out.notes.push(`no opencode.json/jsonc on the control side (${cfg.dir}); no component sources carried`);
      return out;
    }
    throw new Error(`cannot read the control side's config: no opencode.json/jsonc under ${cfg.dir} \u2014 --with-components has no readable component source`);
  }
  if (cfg.layerErrors.length > 0) {
    const detail = cfg.layerErrors.join("; ");
    if (opts.syncOnly) {
      out.notes.push(`the control side's config has parse errors (${detail}); no component sources carried`);
      return out;
    }
    throw new Error(`failed to parse the control side's config: ${detail} \u2014 no component sources carried`);
  }
  const plugins = cfg.effective.plugins;
  if (plugins === void 0) return out;
  if (!Array.isArray(plugins)) {
    out.notes.push("the control side's config plugins is not an array \u2014 no component sources carried");
    return out;
  }
  const layersWithPlugins = cfg.layers.filter((l) => l.parsed && Array.isArray(l.parsed.plugins));
  if (layersWithPlugins.length > 1) {
    out.notes.push(`both opencode.json and opencode.jsonc on the control side declare plugins: ${cfg.layers[cfg.layers.length - 1]?.basename ?? "opencode.jsonc"} wins`);
  }
  const classified = sourcesFromPlugins(plugins, { configDir: cfg.dir });
  out.notes.push(...classified.notes);
  out.excludedLocal.push(...classified.excluded);
  out.syncEntries.push(...classified.keep);
  for (const fetch2 of classified.fetches) {
    try {
      if (fetch2.sourceKind === "npm") {
        const fetched = fetchNpmSpec(fetch2.spec);
        if (fetched.kind === "plain") {
          out.syncEntries.push(fetch2.entry);
          out.notes.push(`entry ${fetch2.index} \`${fetch2.raw}\` is not an ocrc component: synced the entry only, no package (when the remote machine has internet, or reaches the control side through the relay, the engine installs it itself; if neither holds, this plugin never appears)`);
          continue;
        }
        out.components.push({
          prepared: { manifest: fetched.manifest, tarball: fetched.tarball, sha256: fetched.sha256 },
          explicit: false,
          index: fetch2.index,
          raw: fetch2.raw,
          options: fetch2.options,
          sourceKind: "npm"
        });
        out.names.push(fetched.manifest.name);
        continue;
      }
      if (fetch2.sourceKind === "tarball") {
        const probe = probeTarball(fetch2.spec);
        if (probe.kind === "plain") {
          out.excludedLocal.push(fetch2.entry);
          out.notes.push(`entry ${fetch2.index} \`${fetch2.raw}\`: local control-side plugin package (no provision.json); the remote machine has no such file \u2014 not written to the remote machine`);
          continue;
        }
        if (probe.kind === "corrupt") throw new Error(probe.message);
      }
      const prepared = await prepareComponent(fetch2.spec);
      out.components.push({
        prepared,
        explicit: false,
        index: fetch2.index,
        raw: fetch2.raw,
        options: fetch2.options,
        sourceKind: fetch2.sourceKind
      });
      out.names.push(prepared.manifest.name);
    } catch (err) {
      const message = err.message;
      if (opts.syncOnly) {
        out.failures.push({ index: fetch2.index, raw: fetch2.raw, message });
        out.excludedLocal.push(fetch2.entry);
        out.notes.push(`entry ${fetch2.index} \`${fetch2.raw}\` failed to fetch, skipped: the entry is left untouched as-is (${message})`);
      } else {
        throw new Error(`entry ${fetch2.index} \`${fetch2.raw}\` of the control side's plugins failed to fetch: ${message} \u2014 fallback: use an explicit source (e.g. apply <id> --component <dir>) without --with-components`);
      }
    }
  }
  return out;
}
function componentDirName(entry) {
  const dir = /\/\.ocrc\/components\/([^/]+)\/package\/?$/.exec(entry.trim());
  return dir ? dir[1] : null;
}
function nameOf(entry) {
  const s = entry.trim();
  if (!s || s.startsWith("-")) return null;
  const dirName = componentDirName(s);
  if (dirName !== null) return dirName;
  if (/^opencode\./.test(s) || /^https?:\/\//i.test(s) || /^git(\+|@|:)/i.test(s) || /^ssh:\/\//i.test(s)) return null;
  const at = s.lastIndexOf("@");
  const name = at > 0 ? s.slice(0, at) : s;
  return name || null;
}
function componentIdentity(manifest) {
  const ids = [manifest.name];
  const spec = manifest.enginePlugin ? nameOf(manifest.enginePlugin.spec) : null;
  if (spec && !ids.includes(spec)) ids.push(spec);
  return ids;
}
function pluginEntryPackage(v) {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && !Array.isArray(v) && typeof v.package === "string") {
    return v.package;
  }
  return null;
}
function pluginEntryKey(v) {
  return JSON.stringify(v);
}
function isLocalPathSpec(spec) {
  const s = spec.trim();
  if (!s) return false;
  if (s === "." || s === ".." || s.startsWith("./") || s.startsWith("../") || s.startsWith(`.${sep}`) || s.startsWith(`..${sep}`)) return true;
  if (s.startsWith("/") || s.startsWith("\\")) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^file:/i.test(s)) return true;
  if (s === "~" || s.startsWith("~/") || s.startsWith(`~${sep}`)) return true;
  return false;
}
function isUrlSpec(spec) {
  return /^https?:\/\//i.test(spec) || /^git\+/i.test(spec) || /^git@/i.test(spec) || /^git:\/\//i.test(spec) || /^ssh:\/\//i.test(spec);
}
function resolveLocalPathSpec(spec, configDir) {
  const s = spec.trim();
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      return s;
    }
  }
  if (/^file:/i.test(s)) return s.slice("file:".length);
  if (s === "~" || s.startsWith("~/") || s.startsWith(`~${sep}`)) {
    return join6(process.env.HOME ?? process.env.USERPROFILE ?? "", s.slice(1));
  }
  if (isAbsolute(s)) return s;
  return resolve(configDir, s);
}
function classifyPluginEntry(value, configDir) {
  let entry;
  let spec;
  let options;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value;
    entry = value;
    if (typeof o.package !== "string" || o.package.trim() === "") {
      return { kind: "unusable", entry, reason: "object entry's package is not a non-empty string" };
    }
    if (o.options !== void 0 && (!o.options || typeof o.options !== "object" || Array.isArray(o.options))) {
      return { kind: "unusable", entry, reason: "object entry's options is not an object" };
    }
    options = o.options;
    spec = o.package.trim();
  } else if (typeof value === "string" && value.trim() !== "") {
    entry = value;
    spec = value.trim();
  } else {
    return { kind: "unusable", entry: String(value), reason: "entry is neither a string nor a {package, options} object" };
  }
  if (spec === "-") return { kind: "unusable", entry, reason: "removal operator missing its target (the engine's source.ts requires a target after -)" };
  if (spec.startsWith("-")) return { kind: "pass-through", entry, pkg: spec };
  if (spec.startsWith("opencode.")) return { kind: "pass-through", entry, pkg: spec };
  if (isLocalPathSpec(spec)) {
    const abs = resolveLocalPathSpec(spec, configDir);
    const exists = existsSync3(abs);
    const isDir = exists && statSync3(abs).isDirectory();
    const hasProvision = isDir && existsSync3(join6(abs, "provision.json"));
    return { kind: "local-path", entry, pkg: spec, abs, exists, isDir, hasProvision, options };
  }
  if (isUrlSpec(spec)) return { kind: "url", entry, pkg: spec, options };
  return { kind: "npm-spec", entry, pkg: spec, options };
}
function sourcesFromPlugins(plugins, opts) {
  const out = { fetches: [], keep: [], excluded: [], notes: [] };
  plugins.forEach((value, i) => {
    const index = i + 1;
    const raw = pluginEntryRaw(value);
    const c = classifyPluginEntry(value, opts.configDir);
    switch (c.kind) {
      case "pass-through":
        out.keep.push(c.entry);
        break;
      case "url":
        out.keep.push(c.entry);
        out.notes.push(`entry ${index} \`${raw}\`: git/URL plugin carried no package \u2014 entry synced only (the remote machine fetches it itself)`);
        break;
      case "unusable":
        out.excluded.push(c.entry);
        out.notes.push(`entry ${index} \`${raw}\`: unrecognized entry (${c.reason}) \u2014 not written to the remote machine`);
        break;
      case "npm-spec":
        out.fetches.push({ index, raw, spec: c.pkg, entry: c.entry, options: c.options, sourceKind: "npm" });
        break;
      case "local-path":
        if (!c.exists) {
          out.excluded.push(c.entry);
          out.notes.push(`entry ${index} \`${raw}\`: local path does not exist \u2014 not written to the remote machine`);
          break;
        }
        if (!c.isDir) {
          out.fetches.push({ index, raw, spec: c.abs, entry: c.entry, options: c.options, sourceKind: "tarball" });
          break;
        }
        if (!c.hasProvision) {
          out.excluded.push(c.entry);
          out.notes.push(`entry ${index} \`${raw}\`: control-side local plugin (no provision.json); the remote machine has no such path \u2014 not written to the remote machine`);
          break;
        }
        out.fetches.push({ index, raw, spec: c.abs, entry: c.entry, options: c.options, sourceKind: "directory" });
        break;
    }
  });
  return out;
}
function componentRemoteDir(manifest) {
  return `$HOME/.ocrc/components/${manifest.name}`;
}
function pluginEntryFor(manifest, remoteHome, kind = manifest.enginePlugin?.kind ?? "package") {
  if (!manifest.enginePlugin) return void 0;
  return kind === "directory" ? `${remoteHome}/.ocrc/components/${manifest.name}/package` : manifest.enginePlugin.spec;
}
function buildComponentUnpackScript(manifest, tarballName) {
  const dir = componentRemoteDir(manifest);
  return [
    "set -e",
    `D="${dir}"`,
    `T="$D/${tarballName}"`,
    '[ -f "$T" ] || { echo "component tarball missing" >&2; exit 1; }',
    'rm -rf "$D.next" && mkdir -p "$D.next"',
    'tar xzf "$T" -C "$D.next"',
    '[ -f "$D.next/package/package.json" ] || { echo "component tree has no package.json" >&2; exit 1; }',
    'rm -rf "$D.bak"',
    'if [ -d "$D" ]; then mv "$D" "$D.bak"; fi',
    'mv "$D.next" "$D"',
    "echo component-unpacked"
  ].join("\n");
}
function buildArtifactProbeCommand(dest) {
  const f = dest.replace(/^~\//, "$HOME/");
  return `f="${f}"; if [ -f "$f" ]; then sha256sum "$f" | cut -d" " -f1; else echo MISSING; fi`;
}
function buildArtifactPushScript(dest, sha256, mode = "0644") {
  const f = dest.replace(/^~\//, "$HOME/");
  return [
    "set -e",
    `D="${dirname2(f)}"`,
    `F="${f}"`,
    'mkdir -p "$D"',
    'cat > "$F.part"',
    `echo "${sha256}  $F.part" | sha256sum -c - >/dev/null`,
    'if [ -f "$F" ]; then cp -p "$F" "$F.ocrc-bak" 2>/dev/null || true; fi',
    'mv "$F.part" "$F"',
    `chmod ${mode} "$F"`,
    `echo "${sha256}  $F" | sha256sum -c - >/dev/null`,
    "echo artifact-ok"
  ].join("\n");
}
function buildExtensionInstallScript(o) {
  const granted = o.capabilities.length > 0 ? o.capabilities.join(",") : "sessions";
  return [
    "set -e",
    'PW="${OPENCHAMBER_UI_PASSWORD:-}"',
    '[ -n "$PW" ] || { echo "no ui password in env" >&2; exit 1; }',
    "C=$(mktemp)",
    `trap 'rm -f "$C"' EXIT`,
    `curl -fsS -c "$C" -X POST "http://127.0.0.1:${o.port}/auth/session" -H 'Content-Type: application/json' --data-binary "{\\"password\\":\\"$PW\\"}" >/dev/null`,
    `curl -fsS -b "$C" -X POST "http://127.0.0.1:${o.port}/api/guests" -H 'Content-Type: application/json' --data-binary "{\\"path\\":\\"${o.zipPath}\\",\\"replace\\":true}" >/dev/null`,
    `curl -fsS -b "$C" -X PUT "http://127.0.0.1:${o.port}/api/guests/${o.id}/capabilities" -H 'Content-Type: application/json' --data-binary '{"granted":[${granted.split(",").map((c) => `"${c}"`).join(",")}]}' >/dev/null`,
    `curl -fsS -b "$C" "http://127.0.0.1:${o.port}/api/guests" | grep -q '"id":"${o.id}"'`,
    "echo extension-installed"
  ].join("\n");
}
async function remoteSha(target, dest) {
  const r = await sshRun(target, buildArtifactProbeCommand(dest), { timeoutMs: 3e4 });
  return (r.stdout.trim().split("\n").pop() ?? "").trim();
}
async function fetchArtifact(artifact) {
  const cache2 = join6(componentCacheDir(), "artifacts");
  mkdirSync6(cache2, { recursive: true });
  const dest = join6(cache2, `${artifact.id}-${artifact.version}`);
  if (existsSync3(dest) && sha256File(dest) === artifact.sha256) return dest;
  const buf = /^https?:/.test(artifact.url) ? await (async () => {
    const res = await proxyAwareFetch(artifact.url, 9e5);
    if (!res.ok || !res.body) throw new Error(`download ${artifact.id} failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  })() : readFileSync3(artifact.url);
  if (artifact.size !== void 0 && buf.length !== artifact.size) {
    throw new Error(`${artifact.id} size mismatch: expected ${artifact.size}, got ${buf.length}`);
  }
  const actual = createHash3("sha256").update(buf).digest("hex");
  if (actual !== artifact.sha256) throw new Error(`${artifact.id} sha256 mismatch: expected ${artifact.sha256}, got ${actual}`);
  writeFileSync4(dest, buf, { mode: 420 });
  return dest;
}
async function installPreparedComponent(target, component, opts) {
  const details = [];
  const plugins = [];
  const { manifest } = component;
  const dir = componentRemoteDir(manifest);
  const tarballName = `${manifest.name}-${manifest.version}.tgz`;
  mkdirSync6(componentCacheDir(), { recursive: true });
  const push = await pushFileOverSsh(target, component.tarball, [
    "set -e",
    `mkdir -p "${dir}"`,
    `cat > "${dir}/${tarballName}.part"`,
    `mv "${dir}/${tarballName}.part" "${dir}/${tarballName}"`,
    "echo tarball-ok"
  ].join("\n"), { timeoutMs: 3e5 });
  if (push.code !== 0) return { ok: false, details: [`${manifest.name}: failed to push the install package (${push.stderr.trim() || `exit ${push.code}`})`], plugins, extensionInstalled: false };
  const unpack = await sshRun(target, buildComponentUnpackScript(manifest, tarballName), { timeoutMs: 12e4 });
  if (unpack.code !== 0) return { ok: false, details: [`${manifest.name}: unpack failed (${unpack.stderr.trim() || `exit ${unpack.code}`})`], plugins, extensionInstalled: false };
  details.push(`${manifest.name} ${manifest.version} \u2192 ${dir}/package`);
  if (manifest.enginePlugin) {
    const spec = pluginEntryFor(manifest, opts.remoteHome, "directory");
    if (spec) {
      const finalOptions = manifest.pluginOptions && opts.entryOptions ? mergeOptionsDeep(manifest.pluginOptions, opts.entryOptions) : manifest.pluginOptions ?? opts.entryOptions;
      plugins.push(finalOptions ? { package: spec, options: finalOptions } : spec);
      details.push(finalOptions ? `plugin entry (with options): ${spec}` : `plugin entry: ${spec}`);
    }
  }
  for (const artifact of manifest.artifacts ?? []) {
    const local = await fetchArtifact(artifact);
    const want = artifact.sha256;
    const have = await remoteSha(target, artifact.dest);
    if (have === want) {
      details.push(`${artifact.id} ${artifact.version} already in place (sha256 hit)`);
      continue;
    }
    const pushed = await pushFileOverSsh(target, local, buildArtifactPushScript(artifact.dest, want, artifact.mode), { timeoutMs: 9e5 });
    if (pushed.code !== 0) {
      return { ok: false, details: [...details, `${artifact.id}: failed to land (${pushed.stderr.trim() || `exit ${pushed.code}`})`], plugins, extensionInstalled: false };
    }
    details.push(`${artifact.id} ${artifact.version} \u2192 ${artifact.dest}`);
  }
  let extensionInstalled = false;
  if (manifest.extension) {
    const ext = manifest.extension;
    const zipPath = `${dir}/${ext.id}.zip`;
    const envKey = `OCRC_EXTENSION_ZIP_${ext.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    const source = process.env[envKey] ?? ext.zip;
    let buf;
    if (/^https?:/.test(source)) {
      const res = await proxyAwareFetch(source, 3e5);
      if (res.ok && res.body) buf = Buffer.from(await res.arrayBuffer());
      else details.push(`extension ${ext.id}: download failed HTTP ${res.status} (does not block instance start)`);
    } else {
      try {
        buf = readFileSync3(source);
      } catch {
        details.push(`extension ${ext.id}: cannot read ${source} (does not block instance start)`);
      }
    }
    if (buf) {
      if (buf.subarray(0, 2).toString() !== "PK") {
        details.push(`extension ${ext.id}: not a zip (does not block instance start)`);
      } else {
        const zipLocal = join6(componentCacheDir(), `${ext.id}-${manifest.version}.zip`);
        writeFileSync4(zipLocal, buf);
        const p = await pushFileOverSsh(target, zipLocal, [
          "set -e",
          `cat > "${zipPath}.part"`,
          `mv "${zipPath}.part" "${zipPath}"`,
          "echo zip-ok"
        ].join("\n"), { timeoutMs: 3e5 });
        if (p.code !== 0) {
          details.push(`extension ${ext.id}: push failed (does not block instance start)`);
        } else if (!opts.instanceRunning) {
          details.push(`extension ${ext.id}: package in place (${zipPath}), instance not running \u2014 installed after the next start`);
        } else {
          const cmd = buildExtensionInstallScript({
            port: opts.instancePort,
            zipPath,
            id: ext.id,
            capabilities: ext.capabilities ?? ["sessions"]
          });
          const install = await sshRunWithStdin(
            target,
            `export OPENCHAMBER_UI_PASSWORD=${JSON.stringify(opts.uiPassword ?? "")}
${cmd}`,
            "",
            { timeoutMs: 12e4 }
          );
          if (install.code === 0 && /extension-installed/.test(install.stdout)) {
            extensionInstalled = true;
            details.push(`extension ${ext.id} installed and authorized: ${(ext.capabilities ?? ["sessions"]).join("+")}`);
          } else {
            details.push(`extension ${ext.id}: install did not complete (${(install.stderr || install.stdout).trim().split("\n").pop() || `exit ${install.code}`}; does not block instance start)`);
          }
        }
      }
    }
  }
  return { ok: true, details, plugins, extensionInstalled };
}
function mergePeerPluginEntries(current, additions, isStale) {
  const pending = /* @__PURE__ */ new Map();
  for (const a of additions) {
    const pkg = entryPackage(a);
    if (pkg !== null && !pending.has(pkg)) pending.set(pkg, a);
  }
  const consumed = /* @__PURE__ */ new Set();
  const merged = [];
  let changed = false;
  for (const v of current) {
    const pkg = entryPackage(v);
    if (pkg !== null && isStale(pkg)) {
      const repl = pkg !== null ? pending.get(pkg) : void 0;
      if (repl !== void 0 && !consumed.has(pkg)) {
        const prevOpts = entryOptions(v);
        const nextOpts = entryOptions(repl);
        const entry = prevOpts && nextOpts ? { ...repl, options: mergeOptionsDeep(prevOpts, nextOpts) } : repl;
        if (entryKey(entry) !== entryKey(v)) changed = true;
        merged.push(entry);
        consumed.add(pkg);
      } else {
        changed = true;
      }
      continue;
    }
    merged.push(v);
  }
  for (const a of additions) {
    const pkg = entryPackage(a);
    if (pkg !== null && consumed.has(pkg)) continue;
    if (merged.some((v) => entryKey(v) === entryKey(a))) continue;
    merged.push(a);
    changed = true;
  }
  return { merged, changed };
}
async function registerPeerPlugins(target, entries, opts) {
  const log6 = opts.log ?? (() => {
  });
  const { parsePeerConfigRead: parsePeerConfigRead2 } = await Promise.resolve().then(() => (init_instance_config(), instance_config_exports));
  const read = await sshRun(target, opts.readScript, { timeoutMs: 45e3 });
  if (read.code !== 0) return { ok: false, detail: `failed to read the remote machine's config: ${read.stderr.trim() || `exit ${read.code}`}` };
  const peer = parsePeerConfigRead2(read.stdout);
  const file = peer.targetBasename;
  const layer = peer.layers.find((l) => l.basename === file);
  const doc = layer ? JSON.parse(JSON.stringify(layer.parsed ?? {})) : { $schema: "https://opencode.ai/config.json" };
  const identities = opts.identities ?? [];
  const stale = (pkg) => {
    const n = nameOf(pkg);
    return n !== null && identities.includes(n);
  };
  const current = Array.isArray(doc.plugins) ? doc.plugins : [];
  const { merged, changed } = mergePeerPluginEntries(current, entries, stale);
  if (!changed) {
    return { ok: true, detail: `plugins already a union (${merged.length} entries)` };
  }
  doc.plugins = merged;
  const text = `${JSON.stringify(doc, null, 2)}
`;
  const path = `$HOME/.config/opencode/${file}`;
  const written2 = await sshRunWithStdin(
    target,
    [
      "set -e",
      `F="${path}"`,
      'mkdir -p "$(dirname "$F")"',
      'cat > "$F.part"',
      'if [ -f "$F" ]; then cp -p "$F" "$F.ocrc-bak"; fi',
      'mv "$F.part" "$F"',
      "echo config-ok"
    ].join("\n"),
    text,
    { timeoutMs: 45e3 }
  );
  if (written2.code !== 0) return { ok: false, detail: `failed to write ${file}: ${written2.stderr.trim() || `exit ${written2.code}`}` };
  log6(`registered ${merged.length} plugins (${file}${file.endsWith(".jsonc") ? "; comments are lost, the old file is kept as .ocrc-bak" : ""})`);
  return {
    ok: true,
    detail: layer ? `plugins union written to ${file}` : `created ${file} and registered ${merged.length} plugins`
  };
}
var COMPONENT_SCHEMA, pluginEntryRaw, entryKey, entryPackage, entryOptions, mergeOptionsDeep;
var init_components = __esm({
  "../../src/core/components.ts"() {
    "use strict";
    init_bin_cache();
    init_instance_config();
    init_remote_instance_push();
    COMPONENT_SCHEMA = 1;
    pluginEntryRaw = (v) => typeof v === "string" ? v : JSON.stringify(v);
    entryKey = (v) => JSON.stringify(v);
    entryPackage = (v) => {
      if (typeof v === "string") return v;
      if (v && typeof v === "object" && typeof v.package === "string") {
        return v.package;
      }
      return null;
    };
    entryOptions = (v) => {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const o = v.options;
        if (o && typeof o === "object" && !Array.isArray(o)) return o;
      }
      return null;
    };
    mergeOptionsDeep = (prev, next) => {
      if (!prev || !next || typeof prev !== "object" || typeof next !== "object") return next;
      if (Array.isArray(prev) || Array.isArray(next)) return next;
      const out = { ...prev };
      for (const [k, v] of Object.entries(next)) {
        out[k] = mergeOptionsDeep(prev[k], v);
      }
      return out;
    };
  }
});

// ../../src/core/instance-config.ts
var instance_config_exports = {};
__export(instance_config_exports, {
  AUTHSYNC_RUN_MARKER: () => AUTHSYNC_RUN_MARKER,
  BINDING_REASON_TEXT: () => BINDING_REASON_TEXT,
  INSTANCE_SYNC_ENTRIES: () => INSTANCE_SYNC_ENTRIES,
  MANAGED_COLLECTIONS: () => MANAGED_COLLECTIONS,
  MAX_PULL_BYTES: () => MAX_PULL_BYTES,
  PEER_AUTH_PATH: () => PEER_AUTH_PATH,
  PEER_CONFIG_DIR: () => PEER_CONFIG_DIR,
  PROVIDER_PROBE_MARKER: () => PROVIDER_PROBE_MARKER,
  SYNC_ENTRY_DIRECTIONS: () => SYNC_ENTRY_DIRECTIONS,
  applyKeyDeletes: () => applyKeyDeletes,
  authMergeProgram: () => authMergeProgram,
  authSyncRunProgram: () => authSyncRunProgram,
  buildAuthPushScript: () => buildAuthPushScript,
  buildAuthSyncRunScript: () => buildAuthSyncRunScript,
  buildConfigApplyScript: () => buildConfigApplyScript,
  buildInstanceLocatorScript: () => buildInstanceLocatorScript,
  buildPeerConfigReadScript: () => buildPeerConfigReadScript,
  buildPeerPullScript: () => buildPeerPullScript,
  decideAuthSyncV2: () => decideAuthSyncV2,
  diffConfig: () => diffConfig,
  discardStaging: () => discardStaging,
  enginePushEntries: () => enginePushEntries,
  extractConfigTar: () => extractConfigTar,
  findPeerOnlyKeys: () => findPeerOnlyKeys,
  findShadowedKeys: () => findShadowedKeys,
  formatSyncScope: () => formatSyncScope,
  gunzipCapped: () => gunzipCapped,
  isSafeConfigRel: () => isSafeConfigRel,
  judgeInstanceBinding: () => judgeInstanceBinding,
  listStaged: () => listStaged,
  locatorScriptBody: () => locatorScriptBody,
  mergeConfigLayers: () => mergeConfigLayers,
  parseAuthMergeResult: () => parseAuthMergeResult,
  parseAuthSyncRun: () => parseAuthSyncRun,
  parseLocatorTranscript: () => parseLocatorTranscript,
  parsePeerConfigRead: () => parsePeerConfigRead,
  parseProviderProbe: () => parseProviderProbe,
  parsePullFailures: () => parsePullFailures,
  parsePullSize: () => parsePullSize,
  planConfigSync: () => planConfigSync,
  providerProbeProgram: () => providerProbeProgram,
  pushScopeFileFilter: () => pushScopeFileFilter,
  readLocalConfig: () => readLocalConfig,
  readLocalEffectiveConfig: () => readLocalEffectiveConfig,
  resolveManagedPaths: () => resolveManagedPaths,
  sanitizeSyncScope: () => sanitizeSyncScope,
  scopeAllowsPull: () => scopeAllowsPull,
  scopeAllowsPush: () => scopeAllowsPush,
  stageConfigFiles: () => stageConfigFiles,
  syncEntryCovering: () => syncEntryCovering,
  syncEntrySources: () => syncEntrySources,
  syncScopeCustomizedCount: () => syncScopeCustomizedCount,
  syncScopeDirection: () => syncScopeDirection
});
import { copyFileSync as copyFileSync2, existsSync as existsSync4, mkdirSync as mkdirSync7, readFileSync as readFileSync4, readdirSync as readdirSync2, rmSync as rmSync4, statSync as statSync4, writeFileSync as writeFileSync5 } from "node:fs";
import { createHash as createHash4 } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { dirname as dirname3, join as join7, relative, sep as sep2 } from "node:path";
function expandTilde(p) {
  if (p !== "~" && !p.startsWith("~/") && !p.startsWith(`~${sep2}`)) return p;
  return join7(process.env.HOME ?? process.env.USERPROFILE ?? "", p.slice(1));
}
function syncEntryCovering(rel) {
  return INSTANCE_SYNC_ENTRIES.find((e) => rel === e.entry || rel.startsWith(`${e.entry}/`));
}
function syncEntrySources() {
  return INSTANCE_SYNC_ENTRIES.filter((e) => e.localSource !== void 0).map((e) => ({ entry: e.entry, root: expandTilde(e.localSource) }));
}
function syncScopeDirection(scope, entry) {
  const d = scope?.[entry];
  return d === "push" || d === "pull" || d === "skip" ? d : "both";
}
function scopeAllowsPush(d) {
  return d === "both" || d === "push";
}
function scopeAllowsPull(d) {
  return d === "both" || d === "pull";
}
function sanitizeSyncScope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const out = {};
  for (const [entry, value] of Object.entries(raw)) {
    if (!INSTANCE_SYNC_ENTRIES.some((e) => e.entry === entry)) continue;
    if (value !== "push" && value !== "pull" && value !== "skip") continue;
    out[entry] = value;
  }
  return Object.keys(out).length > 0 ? out : void 0;
}
function syncScopeCustomizedCount(scope) {
  return scope ? Object.keys(scope).length : 0;
}
function pushScopeFileFilter(scope) {
  const clean = sanitizeSyncScope(scope);
  if (!clean) return void 0;
  return (rel) => {
    const entry = syncEntryCovering(rel);
    return !entry || scopeAllowsPush(syncScopeDirection(clean, entry.entry));
  };
}
function formatSyncScope(scope) {
  const clean = sanitizeSyncScope(scope);
  if (!clean) return "default (every entry takes part in both directions)";
  const parts = Object.entries(clean).map(([entry, d]) => `${entry}=${d}`);
  return `${parts.length} customized: ${parts.join(", ")}`;
}
function mergeConfigLayers(layers) {
  let effective = {};
  const errors = [];
  for (const layer of layers) {
    if (layer.parseError) {
      errors.push(`${layer.basename} failed to parse: ${layer.parseError}`);
      continue;
    }
    if (layer.parsed) effective = mergeSticky(effective, layer.parsed);
  }
  return { effective, errors };
}
function shortHash(data) {
  return createHash4("sha256").update(data).digest("hex").slice(0, 16);
}
function toPosix(p) {
  return sep2 === "/" ? p : p.split(sep2).join("/");
}
function walkEntry(root, emit, sub, out) {
  const abs = sub === "" ? root : join7(root, sub);
  if (!existsSync4(abs)) return;
  const st = statSync4(abs);
  if (st.isFile()) {
    out.push({ rel: toPosix(emit), hash: shortHash(readFileSync4(abs)) });
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync2(abs)) {
    const child = sub === "" ? name : `${sub}/${name}`;
    const childAbs = join7(root, child);
    const childStat = statSync4(childAbs);
    if (childStat.isDirectory()) walkEntry(root, `${emit}/${name}`, child, out);
    else if (childStat.isFile()) out.push({ rel: toPosix(`${emit}/${name}`), hash: shortHash(readFileSync4(childAbs)) });
  }
}
function parseLayer(basename3, raw) {
  const format2 = basename3.endsWith(".jsonc") ? "jsonc" : "json";
  const file = { basename: basename3, raw };
  if (format2 === "jsonc" && /(^|\n)\s*(\/\/|\/\*)/.test(raw)) file.commentsWillBeLost = true;
  const parsed = parseConfig(format2 === "jsonc" ? stripJsonc(raw) : raw);
  if (parsed.ok) file.parsed = parsed.parsed;
  else file.parseError = parsed.error;
  return file;
}
function readLocalEffectiveConfig(opts = {}) {
  const dir = opts.dir ?? join7(process.env.HOME ?? process.env.USERPROFILE ?? "", ".config", "opencode");
  const layers = [];
  for (const name of CONFIG_CANDIDATES) {
    const abs = join7(dir, name);
    if (!existsSync4(abs)) continue;
    layers.push(parseLayer(name, readFileSync4(abs, "utf-8")));
  }
  const { effective, errors } = mergeConfigLayers(layers);
  return { dir, layers, effective, layerErrors: errors };
}
function readLocalConfig(opts = {}) {
  const cfg = readLocalEffectiveConfig({ dir: opts.dir });
  const dir = cfg.dir;
  const authPath = opts.authPath ?? join7(process.env.HOME ?? process.env.USERPROFILE ?? "", ".local", "share", "opencode", "auth.json");
  const files = [];
  const warnings = [];
  for (const entry of INSTANCE_SYNC_ENTRIES) {
    const root = entry.localSource === void 0 ? dir : expandTilde(entry.localSource);
    if (entry.localSource !== void 0 && !existsSync4(root)) {
      warnings.push(`local source ${entry.localSource} for sync entry ${entry.entry} does not exist: the entry is treated as empty and no files under ${entry.entry}/ will be pushed to the remote machine`);
      continue;
    }
    if (entry.localSource === void 0) walkEntry(dir, entry.entry, entry.entry, files);
    else walkEntry(root, entry.entry, "", files);
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { dir, authPath, authPresent: existsSync4(authPath), layers: cfg.layers, effective: cfg.effective, layerErrors: cfg.layerErrors, warnings, files };
}
function buildPeerConfigReadScript() {
  const list = INSTANCE_SYNC_ENTRIES.map((e) => e.entry).join(" ");
  return [
    `D="${PEER_CONFIG_DIR}"`,
    'echo "B64_JSON_BEGIN"',
    '[ -f "$D/opencode.json" ] && base64 < "$D/opencode.json"',
    'echo "B64_JSON_END"',
    'echo "B64_JSONC_BEGIN"',
    '[ -f "$D/opencode.jsonc" ] && base64 < "$D/opencode.jsonc"',
    'echo "B64_JSONC_END"',
    `if [ -f "${PEER_AUTH_PATH}" ]; then echo "AUTH=present"; else echo "AUTH=missing"; fi`,
    'echo "LIST_BEGIN"',
    // Batched + parallel hashing: one sha256sum per 50 files, 4 at a time —
    // the per-file spawn loop cost ~minutes on EL7-class CPUs once the skills
    // tree (~14k files) entered the whitelist. The find list is joined with the
    // hash output so a file that fails to hash still emits `?` ("cannot tell",
    // never "same"); without the join it would vanish and read as "peer lacks
    // it", which turns into a wrong push.
    "F=$(mktemp /tmp/.ocrc-f.XXXXXX 2>/dev/null); H=$(mktemp /tmp/.ocrc-h.XXXXXX 2>/dev/null)",
    'if [ -n "$F" ] && [ -n "$H" ] && cd "$D" 2>/dev/null; then',
    `  for e in ${list}; do [ -e "$e" ] || continue; find "$e" -type f 2>/dev/null; done | sort -u > "$F"`,
    `  tr '\\n' '\\0' < "$F" | xargs -0 -r -n50 -P4 sha256sum 2>/dev/null > "$H"`,
    // sha256sum prints `<64hex>␣␣<name>` (text mode) — name starts at col 67.
    `  awk 'NR==FNR { if (length($0) > 66) h[substr($0,67)] = substr($0,1,16); next } { print (($0 in h) ? h[$0] : "?") " " $0 }' "$H" "$F"`,
    "else",
    // Floor fallback (no mktemp / unwritable /tmp): the original per-file loop.
    `  cd "$D" 2>/dev/null && for e in ${list}; do [ -e "$e" ] || continue; find "$e" -type f 2>/dev/null; done | sort -u | while IFS= read -r rel; do`,
    '    h=$(sha256sum "$rel" 2>/dev/null | cut -c1-16)',
    '    echo "${h:-?} $rel"',
    "  done",
    "fi",
    'rm -f "$F" "$H" 2>/dev/null',
    'echo "LIST_END"'
  ].join("\n");
}
function decodeBlock(stdout, name) {
  const re = new RegExp(`${name}_BEGIN\\r?\\n([\\s\\S]*?)\\r?\\n${name}_END`);
  const block = re.exec(stdout);
  if (!block) return void 0;
  const body = block[1].replace(/[\r\n]/g, "");
  if (!body.trim()) return void 0;
  return Buffer.from(body, "base64").toString("utf-8");
}
function parsePeerConfigRead(stdout) {
  const layers = [];
  const json2 = decodeBlock(stdout, "B64_JSON");
  const jsonc = decodeBlock(stdout, "B64_JSONC");
  if (json2 !== void 0) layers.push(parseLayer("opencode.json", json2));
  if (jsonc !== void 0) layers.push(parseLayer("opencode.jsonc", jsonc));
  const { effective, errors } = mergeConfigLayers(layers);
  const files = [];
  const list = /LIST_BEGIN\r?\n([\s\S]*?)\r?\nLIST_END/.exec(stdout)?.[1] ?? "";
  for (const line of list.split("\n")) {
    const m = /^(\S+)\s+(.+)$/.exec(line.trim());
    if (m) files.push({ hash: m[1], rel: m[2] });
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return {
    layers,
    effective,
    layerErrors: errors,
    // The `.jsonc` wins when it exists (source-verified load order), so that is
    // where a merged document has to land to actually take effect.
    targetBasename: jsonc !== void 0 ? "opencode.jsonc" : "opencode.json",
    authPresent: /^AUTH=present$/m.test(stdout),
    files
  };
}
function diffConfig(local, peer) {
  const diff = { add: [], change: [], same: [], peerOnly: [], unknown: [], auth: { local: local.authPresent, peer: peer.authPresent } };
  const peerMap = new Map(peer.files.map((f) => [f.rel, f.hash]));
  const localMap = new Map(local.files.map((f) => [f.rel, f.hash]));
  for (const [rel, hash] of localMap) {
    const remote = peerMap.get(rel);
    if (remote === void 0) diff.add.push(rel);
    else if (remote === "?" || hash === "?") diff.unknown.push(rel);
    else if (remote !== hash) diff.change.push(rel);
    else diff.same.push(rel);
  }
  for (const rel of peerMap.keys()) if (!localMap.has(rel)) diff.peerOnly.push(rel);
  diff.add.sort();
  diff.change.sort();
  diff.same.sort();
  diff.peerOnly.sort();
  diff.unknown.sort();
  return diff;
}
function findPeerOnlyKeys(localEffective, peerEffective) {
  const out = [];
  for (const { id, path } of MANAGED_COLLECTIONS) {
    const at = (doc) => {
      let node = doc;
      for (const step of path) {
        if (!node || typeof node !== "object" || Array.isArray(node)) return void 0;
        node = node[step];
      }
      return node && typeof node === "object" && !Array.isArray(node) ? node : void 0;
    };
    const localMap = at(localEffective);
    const peerMap = at(peerEffective);
    if (!peerMap) continue;
    for (const key of Object.keys(peerMap)) {
      if (!localMap || !(key in localMap)) out.push({ collection: id, key });
    }
  }
  const inManagedSubtree = (path) => MANAGED_COLLECTIONS.some((c) => c.path.length <= path.length && c.path.every((step, i) => path[i] === step));
  const hasOutsideManaged = (node, path) => {
    for (const [key, value] of Object.entries(node)) {
      const here = [...path, key];
      if (inManagedSubtree(here)) continue;
      const child = value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
      if (!child || hasOutsideManaged(child, here)) return true;
    }
    return false;
  };
  const asRecord = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : void 0;
  const walk = (peerNode, localNode, path) => {
    for (const [key, value] of Object.entries(peerNode)) {
      const here = [...path, key];
      if (inManagedSubtree(here)) continue;
      const localValue = asRecord(localNode)?.[key];
      if (localValue === void 0) {
        if (asRecord(value) && here.length < 2 && !hasOutsideManaged(asRecord(value), here)) continue;
        out.push({ collection: path.join("."), key });
        continue;
      }
      if (here.length < 2) {
        const peerChild = asRecord(value);
        const localChild = asRecord(localValue);
        if (peerChild && localChild) walk(peerChild, localChild, here);
      }
    }
  };
  walk(peerEffective, localEffective, []);
  return out.sort((a, b) => `${a.collection}:${a.key}`.localeCompare(`${b.collection}:${b.key}`));
}
function applyKeyDeletes(merged, deletes) {
  const next = structuredClone(merged);
  const removed = [];
  for (const spec of deletes) {
    const segments = String(spec).split(/[.:]/).filter((s) => s.length > 0);
    if (segments.length === 0) continue;
    const parent = segments.slice(0, -1).reduce((node, step) => {
      const child = node?.[step];
      return child && typeof child === "object" && !Array.isArray(child) ? child : void 0;
    }, next);
    const leaf = segments[segments.length - 1];
    if (!parent || !(leaf in parent)) continue;
    delete parent[leaf];
    removed.push(spec);
  }
  return { merged: next, removed };
}
function findShadowedKeys(higher, merged) {
  const out = /* @__PURE__ */ new Set();
  const walk = (node, path) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      const current = path.reduce((acc, key) => acc && typeof acc === "object" ? acc[key] : void 0, merged);
      if (JSON.stringify(current) !== JSON.stringify(node)) out.add(path.slice(0, 2).join("."));
      return;
    }
    for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
  };
  for (const [key, value] of Object.entries(higher)) walk(value, [key]);
  return [...out].sort();
}
function planConfigSync(local, peer, opts = {}) {
  const diff = opts.diff ?? diffConfig(local, peer);
  const notes = [];
  const jsoncLayer = peer.layers.find((l) => l.basename === "opencode.jsonc");
  const commentedTarget = !!jsoncLayer?.commentsWillBeLost;
  const basename3 = commentedTarget && !opts.preferCommentedTarget ? "opencode.json" : peer.targetBasename;
  const plan = {
    basename: basename3,
    files: [],
    configChanged: false,
    preservedPluginKey: false,
    managedPlugins: [...opts.componentPlugins ?? []],
    droppedManagedKeys: [],
    secretsReplaced: [],
    deletes: [...opts.deletes ?? []].filter((rel) => diff.peerOnly.includes(rel)),
    keyDeletes: { requested: [...opts.keyDeletes ?? []], removed: [] },
    keyDeleteCandidates: findPeerOnlyKeys(local.effective, peer.effective),
    baseUrlRewrites: [],
    shadowed: [],
    notes
  };
  for (const err of local.layerErrors) notes.push(`local: ${err} \u2014 this layer did not take part in the merge`);
  for (const w of local.warnings) notes.push(w);
  for (const err of peer.layerErrors) notes.push(`remote machine: ${err} \u2014 this layer did not take part in the merge`);
  const otherLayers = CONFIG_CANDIDATES.filter((name) => name !== plan.basename && peer.layers.some((l) => l.basename === name));
  plan.files = [...diff.add, ...diff.change].filter((rel) => !CONFIG_CANDIDATES.includes(rel));
  if (otherLayers.length > 0 && !commentedTarget) {
    notes.push(`the remote machine's ${otherLayers.join("/")} is the lower-priority layer (overridden by ${plan.basename}); it takes part in the merge only and is not pushed separately`);
  }
  let merged;
  if (Object.keys(local.effective).length > 0) {
    merged = mergeSticky(peer.effective, local.effective);
    for (const [provider, url] of Object.entries(opts.providerBaseUrl ?? {})) {
      const plural = merged.providers?.[provider];
      if (plural) {
        if (!plural.settings || typeof plural.settings !== "object" || Array.isArray(plural.settings)) plural.settings = {};
        const settings = plural.settings;
        const from = typeof settings.baseURL === "string" ? settings.baseURL : void 0;
        if (from !== url) {
          settings.baseURL = url;
          plan.baseUrlRewrites.push({ provider, from, to: url });
        }
      }
      const entry = merged.provider?.[provider];
      if (entry) {
        if (!entry.options) entry.options = {};
        const options = entry.options;
        const from = typeof options.baseURL === "string" ? options.baseURL : void 0;
        if (from !== url) {
          options.baseURL = url;
          plan.baseUrlRewrites.push({ provider, from, to: url });
        }
      }
    }
    const stripped = stripLiteralSecrets(merged);
    merged = stripped.config;
    plan.secretsReplaced = stripped.replaced;
    if (plan.keyDeletes.requested.length > 0) {
      const applied = applyKeyDeletes(merged, plan.keyDeletes.requested);
      merged = applied.merged;
      plan.keyDeletes.removed = applied.removed;
      if (applied.removed.length > 0) notes.push(`removed as you chose: ${applied.removed.join(", ")} (the previous config was backed up first)`);
      const missed = plan.keyDeletes.requested.filter((spec) => !applied.removed.includes(spec));
      if (missed.length > 0) notes.push(`these removal requests had no matching entry and were ignored: ${missed.join(", ")}`);
    }
    plan.preservedPluginKey = "plugin" in peer.effective;
    if (plan.preservedPluginKey) merged.plugin = peer.effective.plugin;
    else delete merged.plugin;
    const asEntries = (v) => {
      if (!Array.isArray(v)) return [];
      const out = [];
      for (const x of v) {
        if (typeof x === "string" && x.trim().length > 0) {
          out.push(x);
          continue;
        }
        if (pluginEntryPackage(x) !== null) out.push(x);
      }
      return out;
    };
    const callerNames = opts.componentNames ?? [];
    const callerSpecNames = opts.componentSpecNames ?? [];
    const bareSync = callerNames.length === 0 && callerSpecNames.length === 0;
    const unscoped = (n) => n.replace(/^@[^/]+\//, "");
    const entryOptions2 = (entry) => {
      const o = typeof entry === "string" ? void 0 : entry.options;
      return o && typeof o === "object" && !Array.isArray(o) ? o : void 0;
    };
    const plugins = [];
    const seen = /* @__PURE__ */ new Set();
    const push = (entry) => {
      const key = pluginEntryKey(entry);
      if (seen.has(key)) return void 0;
      seen.add(key);
      plugins.push(entry);
      return plugins.length - 1;
    };
    const owners = /* @__PURE__ */ new Map();
    const stash = /* @__PURE__ */ new Map();
    const folded = /* @__PURE__ */ new Map();
    const foldedOptions = /* @__PURE__ */ new Set();
    const mergeInto = (owner, idx, options) => {
      const current = plugins[idx];
      if (current === void 0) return;
      foldedOptions.add(owner);
      const currentOptions = entryOptions2(current);
      const base = typeof current === "string" ? { package: current } : { ...current };
      const merged2 = {
        ...base,
        options: currentOptions ? mergeOptionsDeep(currentOptions, options) : structuredClone(options)
      };
      plugins[idx] = merged2;
      seen.add(pluginEntryKey(merged2));
    };
    const fold = (owner, entry, label) => {
      folded.set(owner, [...folded.get(owner) ?? [], label]);
      const options = entryOptions2(entry);
      if (!options) return;
      const idx = owners.get(owner);
      if (idx === void 0) stash.set(owner, [...stash.get(owner) ?? [], options]);
      else mergeInto(owner, idx, options);
    };
    for (const entry of asEntries(peer.effective.plugins)) {
      const idx = push(entry);
      if (idx === void 0) continue;
      const name = componentDirName(pluginEntryPackage(entry) ?? "");
      if (name !== null && !owners.has(name)) owners.set(name, idx);
    }
    const peerDirNames = new Set(owners.keys());
    const survivorNames = new Set(peerDirNames);
    for (const entry of opts.componentPlugins ?? []) {
      const name = componentDirName(pluginEntryPackage(entry) ?? "");
      if (name !== null) survivorNames.add(name);
    }
    const drops = opts.localPluginDrops === void 0 ? void 0 : new Set(opts.localPluginDrops.map(pluginEntryKey));
    const barePathDropped = [];
    const localPlugins = asEntries(local.effective.plugins).filter((entry) => {
      if (drops?.has(pluginEntryKey(entry))) return false;
      const pkg = pluginEntryPackage(entry);
      if (pkg !== null && isLocalPathSpec(pkg)) {
        const name = componentDirName(pkg);
        if (name === null || !survivorNames.has(name)) {
          barePathDropped.push(pluginEntryRaw(entry));
          return false;
        }
      }
      return true;
    });
    const looseCandidates = /* @__PURE__ */ new Map();
    if (bareSync) {
      for (const entry of [...localPlugins, ...opts.componentPlugins ?? []]) {
        const n = nameOf(pluginEntryPackage(entry) ?? "");
        if (n === null) continue;
        const bare = unscoped(n);
        if (bare === n || !peerDirNames.has(bare)) continue;
        const set = looseCandidates.get(bare) ?? /* @__PURE__ */ new Set();
        set.add(n);
        looseCandidates.set(bare, set);
      }
    }
    const looseOwners = /* @__PURE__ */ new Set();
    const componentOf = (entry) => {
      const n = nameOf(pluginEntryPackage(entry) ?? "");
      if (n === null) return null;
      if (!bareSync) {
        if (callerNames.includes(n)) return n;
        return callerSpecNames.includes(n) ? unscoped(n) : null;
      }
      if (peerDirNames.has(n)) return n;
      const bare = unscoped(n);
      if (bare === n || !peerDirNames.has(bare) || looseCandidates.get(bare)?.size !== 1) return null;
      looseOwners.add(bare);
      return bare;
    };
    const incoming = (entry, fromComponent) => {
      const dir = componentDirName(pluginEntryPackage(entry) ?? "");
      if (dir !== null) {
        if (owners.has(dir) || !fromComponent) {
          fold(dir, entry, fromComponent ? "component-declared directory entry" : `\`${pluginEntryRaw(entry)}\``);
          return;
        }
      } else {
        const owner = componentOf(entry);
        if (owner !== null) {
          fold(owner, entry, `\`${pluginEntryRaw(entry)}\``);
          return;
        }
      }
      const idx = push(entry);
      if (idx === void 0 || dir === null) return;
      if (!owners.has(dir)) owners.set(dir, idx);
      for (const options of stash.get(dir) ?? []) mergeInto(dir, idx, options);
      stash.delete(dir);
    };
    for (const entry of localPlugins) incoming(entry, false);
    for (const entry of opts.componentPlugins ?? []) incoming(entry, true);
    if (barePathDropped.length > 0) {
      notes.push(`local-path plugin entries are not synced to the remote machine: ${barePathDropped.map((r) => `\`${r}\``).join(", ")} (the remote machine has no access to the control side's file system paths; for offline carry use apply --with-components)`);
    }
    for (const [owner, labels] of folded) {
      const loose = looseOwners.has(owner) ? "; bare sync has no component manifest, so a scoped npm name was matched by its unscoped name (pass --with-components for exact matching)" : "";
      notes.push(`component \`${owner}\` keeps a single directory entry: ${labels.join(", ")} did not become separate entries${foldedOptions.has(owner) ? " (options were merged into the directory entry)" : ""}${loose}`);
    }
    for (const [owner, candidates] of looseCandidates) {
      if (candidates.size > 1) {
        notes.push(`cannot tell which entry is component \`${owner}\`'s npm name (same unscoped name: ${[...candidates].map((c) => `\`${c}\``).join(", ")}) \u2014 these entries sync as-is; pass --with-components for exact matching`);
      }
    }
    if (plugins.length > 0) merged.plugins = plugins;
    else delete merged.plugins;
    plan.managedPlugins = [...opts.componentPlugins ?? []];
    if (plan.preservedPluginKey) notes.push("the remote machine's v1 plugin key is owned by its own OpenChamber and is preserved as-is");
    if (plan.managedPlugins.length > 0) notes.push(`component plugin entries: ${plan.managedPlugins.map((e) => typeof e === "string" ? e : `${e.package} (with options)`).join(", ")}`);
    plan.merged = merged;
    plan.configChanged = hasChanges(peer.effective, merged);
    if (plan.configChanged) plan.files.unshift(plan.basename);
    if (commentedTarget) {
      if (opts.preferCommentedTarget) {
        plan.commentsWillBeLost = true;
        notes.push(`the remote machine's ${peer.targetBasename} has comments; writing it back as you chose (comments will be lost)`);
      } else {
        plan.shadowed = findShadowedKeys(jsoncLayer?.parsed ?? {}, merged).filter((key) => key.split(".")[0] !== "plugin" && key.split(".")[0] !== "plugins");
        notes.push(`the remote machine's ${peer.targetBasename} has comments and will not be rewritten (comments are your documentation); this sync writes opencode.json`);
        if (plan.shadowed.length > 0) {
          notes.push(`these keys are overridden by the remote machine's current ${peer.targetBasename} and will not take effect after the sync: ${plan.shadowed.join(", ")} \u2014 update or remove that file for them to apply`);
        }
      }
    }
  } else {
    notes.push("no local opencode.json/jsonc \u2014 only directory-type entries will be synced");
  }
  if (diff.unknown.length > 0) notes.push(`${diff.unknown.length} file(s) could not be fingerprinted on the remote machine (sha256sum missing): treated as "undecidable", never as "same"`);
  if (diff.peerOnly.length > 0 && plan.deletes.length === 0) {
    notes.push(`${diff.peerOnly.length} file(s) exist only on the remote machine and are left alone (removal requires an explicit selection)`);
  }
  if (plan.keyDeleteCandidates.length > 0 && plan.keyDeletes.requested.length === 0) {
    const list = plan.keyDeleteCandidates.map((c) => c.collection ? `${c.collection}:${c.key}` : c.key);
    notes.push(`config entries that exist only on the remote machine are left alone (removal requires an explicit selection): ${list.join(", ")}`);
  }
  return plan;
}
function isSafeConfigRel(rel) {
  if (!rel || rel.length > 512) return false;
  if (rel.includes("\0") || rel.includes("\\")) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  if (rel.startsWith("/")) return false;
  const segs = rel.split("/");
  return segs.every((s) => s.length > 0 && s !== "." && s !== "..");
}
function stageConfigFiles(opts) {
  mkdirSync7(opts.destDir, { recursive: true });
  const staged = [];
  for (const rel of opts.files) {
    if (!isSafeConfigRel(rel)) continue;
    if (CONFIG_CANDIDATES.includes(rel)) continue;
    const mapped = opts.sources?.find((s) => rel === s.entry || rel.startsWith(`${s.entry}/`));
    const sub = mapped ? rel.slice(mapped.entry.length + 1) : rel;
    const src = join7(mapped ? mapped.root : opts.sourceDir, sub);
    if (!existsSync4(src)) continue;
    const dest = join7(opts.destDir, rel);
    mkdirSync7(dirname3(dest), { recursive: true });
    copyFileSync2(src, dest);
    staged.push(rel);
  }
  if (opts.mergedConfig) {
    writeFileSync5(join7(opts.destDir, opts.mergedConfig.basename), opts.mergedConfig.content);
    staged.push(opts.mergedConfig.basename);
  }
  return staged;
}
function buildPeerPullScript(paths, opts = {}) {
  const qq = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  const list = paths.map(qq).join(" ");
  return [
    `D="${PEER_CONFIG_DIR}"`,
    'cd "$D" 2>/dev/null || { echo "PULL_ERR cannot-enter-config-dir"; exit 3; }',
    "missing=0",
    `for p in ${list}; do [ -e "$p" ] || { echo "PULL_MISSING $p"; missing=1; }; done`,
    '[ "$missing" = 0 ] || exit 4',
    `echo "PULL_SIZE $(du -sb ${list} 2>/dev/null | awk '{s+=$1} END {print s+0}')"`,
    ...opts.dryRun ? ["exit 0"] : [`tar czf - ${list}`]
  ].join("\n");
}
function parsePullSize(buf) {
  const nl = buf.indexOf(10);
  if (nl < 0) throw new Error("pull output has no PULL_SIZE line");
  const line = buf.subarray(0, nl).toString("utf-8").trim();
  const m = /^PULL_SIZE (\d+)$/.exec(line);
  if (!m) throw new Error(`pull output header is not PULL_SIZE: ${line.slice(0, 80)}`);
  return { bytes: Number(m[1]), gzip: buf.subarray(nl + 1) };
}
function parsePullFailures(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const missing = lines.filter((l) => l.startsWith("PULL_MISSING ")).map((l) => l.slice("PULL_MISSING ".length));
  const errs = lines.filter((l) => l.startsWith("PULL_ERR ")).map((l) => l.slice("PULL_ERR ".length));
  const parts = [];
  if (missing.length > 0) parts.push(`no longer present on the remote machine: ${missing.join(", ")}`);
  if (errs.length > 0) parts.push(errs.join("; "));
  return parts.join("; ") || text.split("\n").filter(Boolean).slice(-1)[0] || "pull failed";
}
function extractConfigTar(buf, allowedRoots) {
  const files = [];
  const dirs = [];
  const skipped = [];
  const underRoots = (rel) => allowedRoots.length === 0 || allowedRoots.some((r) => rel === r || rel.startsWith(r.endsWith("/") ? r : `${r}/`));
  let off = 0;
  let longName = null;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (isZeroBlock(header)) break;
    if (!tarChecksumOk(header)) throw new Error(`tar header checksum failed (offset ${off}): the stream is truncated or corrupted`);
    const rawName = fieldString(header, 0, 100);
    const size = fieldOctal(header, 124, 12);
    if (size < 0) throw new Error("tar size field is invalid: the stream is truncated or corrupted");
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = fieldString(header, 345, 155);
    const magic = fieldString(header, 257, 6);
    let name = magic.startsWith("ustar") && prefix ? `${prefix}/${rawName}` : rawName;
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new Error("tar data section is truncated: the stream is incomplete");
    const data = buf.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = data.toString("utf-8").replace(/\0+$/, "");
      continue;
    }
    if (type === "K" || type === "x" || type === "g") continue;
    if (longName !== null) {
      name = longName;
      longName = null;
    }
    const rel = name.replace(/^\.\//, "").replace(/\/+$/, "");
    if (rel === "") continue;
    if (type === "5") {
      if (isSafeConfigRel(rel) && underRoots(rel)) dirs.push(rel);
      else skipped.push({ name, type: "dir-out-of-scope" });
      continue;
    }
    if (type === "0" || type === "\0") {
      if (!isSafeConfigRel(rel)) {
        skipped.push({ name, type: "unsafe-name" });
        continue;
      }
      if (!underRoots(rel)) {
        skipped.push({ name, type: "out-of-scope" });
        continue;
      }
      files.push({ rel, content: Buffer.from(data) });
      continue;
    }
    skipped.push({ name, type });
  }
  return { files, dirs, skipped };
}
function gunzipCapped(gzip) {
  return gunzipSync(gzip, { maxOutputLength: MAX_PULL_BYTES });
}
function isZeroBlock(b) {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false;
  return true;
}
function tarChecksumOk(h) {
  const stored = fieldOctal(h, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum === stored;
}
function fieldString(b, start, len) {
  const slice = b.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString("utf-8");
}
function fieldOctal(b, start, len) {
  const s = fieldString(b, start, len).trim();
  if (!s) return 0;
  const v = parseInt(s, 8);
  return Number.isNaN(v) ? -1 : v;
}
function buildConfigApplyScript(deletes = []) {
  const q2 = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  const lines = [
    "set -e",
    `D="${PEER_CONFIG_DIR}"`,
    'S="$D/.ocrc-sync.$$"',
    'mkdir -p "$S"',
    'tar -xzf - -C "$S"',
    'cd "$S"',
    "find . -type f | sed 's#^\\./##' | while IFS= read -r rel; do",
    '  tgt="$D/$rel"',
    '  mkdir -p "$(dirname "$tgt")"',
    '  if [ -f "$tgt" ]; then',
    '    cp -p "$tgt" "$tgt.ocrc-bak"',
    '    echo "backup: $rel"',
    "  else",
    '    echo "new: $rel"',
    "  fi",
    '  mv "$S/$rel" "$tgt"',
    "done",
    'rm -rf "$S"'
  ];
  if (deletes.length > 0) {
    lines.push(
      `for rel in ${deletes.map(q2).join(" ")}; do`,
      '  tgt="$D/$rel"',
      '  if [ -f "$tgt" ]; then cp -p "$tgt" "$tgt.ocrc-bak"; rm -f "$tgt"; echo "deleted: $rel"; fi',
      "done"
    );
  }
  lines.push('echo "sync-config: applied"');
  return lines.join("\n");
}
function authMergeProgram() {
  return [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const crypto = require('node:crypto');",
    "let raw = '';",
    'process.stdin.on("data", (d) => { raw += d });',
    'process.stdin.on("end", () => {',
    '  const out = (s) => process.stdout.write(s + "\\n");',
    "  const A = process.env.AUTH_PATH;",
    '  const expect = process.env.CAS_EXPECT || "missing";',
    '  const shaOf = () => { try { return crypto.createHash("sha256").update(fs.readFileSync(A)).digest("hex"); } catch { return "missing"; } };',
    "  let doc;",
    '  try { doc = JSON.parse(raw); } catch { out("PAYLOAD-PARSE-FAIL"); return; }',
    '  const entries = doc && typeof doc.entries === "object" && doc.entries ? doc.entries : null;',
    '  if (!entries || Object.keys(entries).length === 0) { out("EMPTY-PAYLOAD"); return; }',
    "  const current = shaOf();",
    '  if (current !== expect) { out("CONFLICT " + current.slice(0, 12)); return; }',
    "  let peer = {};",
    '  if (current !== "missing") {',
    "    try {",
    '      const parsed = JSON.parse(fs.readFileSync(A, "utf8"));',
    '      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) peer = parsed;',
    "    } catch { peer = {}; }",
    "  }",
    "  let updated = 0;",
    "  for (const [id, key] of Object.entries(entries)) {",
    '    if (typeof key !== "string" || !key) continue;',
    "    const prev = peer[id];",
    '    peer[id] = { ...(prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {}), type: "api", key };',
    "    updated += 1;",
    "  }",
    "  const recheck = shaOf();",
    '  if (recheck !== expect) { out("CONFLICT " + recheck.slice(0, 12)); return; }',
    "  fs.mkdirSync(path.dirname(A), { recursive: true });",
    '  if (current !== "missing") { try { fs.copyFileSync(A, A + ".ocrc-bak"); } catch {} }',
    '  const T = A + ".ocrc-tmp." + process.pid;',
    "  fs.writeFileSync(T, JSON.stringify(peer, null, 2));",
    "  fs.chmodSync(T, 0o600);",
    "  fs.renameSync(T, A);",
    "  const kept = Object.keys(peer).length - updated;",
    '  out("MERGED updated=" + updated + " kept=" + kept);',
    "});"
  ].join("\n");
}
function parseAuthMergeResult(out) {
  for (const lineRaw of out.split("\n")) {
    const t = lineRaw.trim();
    const m = /^MERGED updated=(\d+) kept=(\d+)$/.exec(t);
    if (m) return { kind: "merged", updated: Number(m[1]), kept: Number(m[2]) };
    if (t === "CONFLICT" || t.startsWith("CONFLICT ")) return { kind: "conflict" };
    if (t === "NODE-MISSING") return { kind: "node-missing" };
    if (t === "PAYLOAD-PARSE-FAIL" || t === "EMPTY-PAYLOAD") return { kind: "bad-payload" };
  }
  return { kind: "unknown" };
}
function buildAuthPushScript(nodeVersion, casExpect) {
  const b64 = Buffer.from(authMergeProgram(), "utf8").toString("base64");
  const expect = /^[0-9a-f]{64}$/.test(casExpect) || casExpect === "missing" ? casExpect : "missing";
  return [
    "set -e",
    `A="${PEER_AUTH_PATH}"`,
    `N="$HOME/.ocrc/remote/runtime/node-v${nodeVersion}/bin/node"`,
    // Without a runtime node there is no safe JSON merge — report with zero
    // writes; never fall back to a whole-file overwrite.
    'if [ ! -x "$N" ]; then echo NODE-MISSING; exit 0; fi',
    `AUTH_PATH="$A" CAS_EXPECT='${expect}' "$N" -e "$(echo '${b64}' | base64 -d)"`
  ].join("\n");
}
function resolveManagedPaths(o) {
  if (!o.home || !(o.home.startsWith("/") || o.home === "$HOME")) return void 0;
  const p = instancePaths(o.appVersion);
  const expand = (s) => s.startsWith("$HOME") ? o.home + s.slice("$HOME".length) : s;
  const enginePath = o.enginePath?.trim();
  if (!enginePath || !(enginePath.startsWith("/") || enginePath.startsWith("$HOME"))) return void 0;
  return {
    runtimeNode: expand(p.node),
    cliJs: expand(p.cli),
    appPrefix: expand(p.appPrefix),
    enginePath: expand(enginePath)
  };
}
function parseLocatorTranscript(text) {
  const lines = String(text ?? "").split("\n");
  if (lines.length > 4096) return void 0;
  const begin = lines.indexOf("LOCBEGIN");
  const end = lines.indexOf("LOCEND");
  if (begin === -1 || end === -1 || end < begin) return void 0;
  const t = { home: "", selfUid: -1, appPort: -1, socks: [], candidates: [], chains: [] };
  for (const raw of lines.slice(begin + 1, end)) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    const sp = line.indexOf(" ");
    const head = sp === -1 ? line : line.slice(0, sp);
    const rest = sp === -1 ? "" : line.slice(sp + 1);
    if (head === "HOME") {
      if (!rest || t.home) return void 0;
      t.home = rest;
      continue;
    }
    if (head === "SELFUID") {
      if (!/^\d+$/.test(rest)) return void 0;
      t.selfUid = Number(rest);
      continue;
    }
    if (head === "APPPORT") {
      const m = /^(\d+) ([0-9A-F]+)$/.exec(rest);
      if (!m) return void 0;
      t.appPort = Number(m[1]);
      continue;
    }
    if (head === "SOCK") {
      if (t.socks.length > 256) return void 0;
      const m = /^(\d+) ([0-9A-F]+):([0-9A-F]+)$/.exec(rest);
      if (!m) return void 0;
      t.socks.push({ inode: m[1], addr: m[2], port: parseInt(m[3], 16) });
      continue;
    }
    if (head === "CAND") {
      if (t.candidates.length > 32) return void 0;
      const m = /^(app|serve|engine) pid=(\d+) start=(\d+) uid=(\d+) ppid=(\d+) listen=(\S+) args=(\S+) exe=(\S+) bin=(\S+)$/.exec(rest);
      if (!m) return void 0;
      let args;
      try {
        args = Buffer.from(m[7], "base64").toString("utf8").split("\n");
      } catch {
        return void 0;
      }
      if (args.length === 0 || args.length > 256) return void 0;
      const cand = {
        kind: m[1],
        pid: Number(m[2]),
        start: Number(m[3]),
        uid: Number(m[4]),
        ppid: Number(m[5]),
        listen: m[6] === "-" ? [] : m[6].split(",").filter(Boolean),
        args,
        // exe/bin are scalars: strip one trailing \n, tolerating the older
        // line-based emitter (the trailing newline of readlink/sed output got
        // base64'd into the payload) — new emitters normalize at the source,
        // this is the belt-and-braces cleanup on the receiving end.
        // args is a \n-separated list, where the trailing \n is list
        // semantics and is NOT stripped.
        exe: m[8] === "-" ? void 0 : Buffer.from(m[8], "base64").toString("utf8").replace(/\n$/, ""),
        bin: m[9] === "-" ? void 0 : Buffer.from(m[9], "base64").toString("utf8").replace(/\n$/, "")
      };
      if (args.some((a) => a === void 0)) return void 0;
      t.candidates.push(cand);
      continue;
    }
    if (head === "CHAIN") {
      if (t.chains.length > 1024) return void 0;
      const m = /^of=(\d+) pid=(\d+) ppid=(\d+) start=(\d+)$/.exec(rest);
      if (!m) return void 0;
      t.chains.push({ of: Number(m[1]), pid: Number(m[2]), ppid: Number(m[3]), start: Number(m[4]) });
      continue;
    }
    return void 0;
  }
  if (!t.home || t.selfUid < 0 || t.appPort <= 0) return void 0;
  return t;
}
function judgeInstanceBinding(t, managed) {
  const normPosix = (p) => {
    if (typeof p !== "string" || !p.startsWith("/")) return "";
    const o = [];
    for (const seg of p.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (o.length > 0) o.pop();
        continue;
      }
      o.push(seg);
    }
    return "/" + o.join("/");
  };
  const loopbackOk = (addrHex) => {
    const a = String(addrHex || "").toUpperCase();
    if (a === "0100007F" || a === "00000000") return true;
    if (a.length === 32) return /^0{28}0001$/.test(a) || /^0+$/.test(a);
    return false;
  };
  const socksOf = (inodes) => t.socks.filter((s) => inodes.indexOf(s.inode) !== -1);
  const portArg = (args) => {
    const i = args.indexOf("--port");
    if (i === -1 || i + 1 >= args.length) return void 0;
    const v = Number(args[i + 1]);
    return Number.isInteger(v) && v > 0 ? v : void 0;
  };
  const ancestorsOf = (pid) => t.chains.filter((r) => r.of === pid);
  for (const v of [managed.runtimeNode, managed.cliJs, managed.appPrefix, managed.enginePath]) {
    if (!v || !v.startsWith("/")) return { ok: false, reason: "no-managed-paths" };
  }
  const appListenerCands = t.candidates.filter((c) => socksOf(c.listen).some((s) => s.port === t.appPort));
  const appPids = [...new Set(appListenerCands.map((c) => c.pid))];
  if (appPids.length === 0) return { ok: false, reason: "no-app-listener" };
  if (appPids.length > 1) return { ok: false, reason: "multi-app-listener" };
  const app = t.candidates.find((c) => c.pid === appPids[0]);
  if (app.uid !== t.selfUid) return { ok: false, reason: "uid-mismatch" };
  const exeOk = app.exe !== void 0 ? normPosix(app.exe) === normPosix(managed.runtimeNode) : normPosix(app.args[0] || "") === normPosix(managed.runtimeNode);
  const appPathOk = app.args.some((a) => {
    const n = normPosix(a);
    return n === normPosix(managed.cliJs) || n === normPosix(managed.appPrefix) || n.startsWith(normPosix(managed.appPrefix) + "/");
  });
  if (!exeOk || !appPathOk) return { ok: false, reason: "app-not-managed" };
  const structuralServe = t.candidates.filter((c) => c.kind === "serve" && normPosix(c.args[0] || "") === normPosix(managed.runtimeNode) && normPosix(c.args[1] || "") === normPosix(managed.cliJs) && c.args.indexOf("serve") !== -1 && portArg(c.args) === t.appPort && c.uid === t.selfUid);
  let serve;
  if (structuralServe.length > 1) return { ok: false, reason: "multi-serve" };
  if (structuralServe.length === 1) {
    serve = structuralServe[0];
    if (normPosix(serve.bin || "") !== normPosix(managed.enginePath)) {
      return { ok: false, reason: serve.bin ? "bin-mismatch" : "no-opencode-binary" };
    }
  } else {
    const binNorm = normPosix(app.bin || "");
    if (binNorm !== normPosix(managed.enginePath)) return { ok: false, reason: binNorm ? "bin-mismatch" : "no-opencode-binary" };
  }
  const appChains = ancestorsOf(app.pid);
  let chainAnchorOk = false;
  if (serve) {
    const row = appChains.find((r) => r.pid === serve.pid && r.start === serve.start);
    if (!row) return { ok: false, reason: "chain-broken" };
    for (let i = 0; i + 1 < appChains.length; i++) {
      if (appChains[i].ppid !== appChains[i + 1].pid) return { ok: false, reason: "chain-broken" };
    }
    chainAnchorOk = true;
  } else if (appChains.length > 0) {
    chainAnchorOk = true;
  } else {
    return { ok: false, reason: "chain-broken" };
  }
  void chainAnchorOk;
  const engineCands = t.candidates.filter((c) => c.kind === "engine" && normPosix(c.args[0] || "") === normPosix(managed.enginePath) && c.args.indexOf("serve") !== -1 && c.uid === t.selfUid);
  const engineChainsList = engineCands.map((c) => ({ c, rows: ancestorsOf(c.pid) }));
  for (const { rows } of engineChainsList) {
    for (let i = 0; i + 1 < rows.length; i++) {
      if (rows[i].ppid !== rows[i + 1].pid) return { ok: false, reason: "chain-broken" };
    }
  }
  const accepted = engineChainsList.filter(({ rows }) => {
    const anchored = serve ? rows.some((r) => r.pid === serve.pid && r.start === serve.start) : rows.some((r) => r.pid === app.pid && r.start === app.start);
    if (anchored) return true;
    return rows.some((r) => r.pid === app.pid && r.start === app.start);
  });
  if (engineCands.length === 0) return { ok: false, reason: "no-engine" };
  if (accepted.length !== 1) return { ok: false, reason: accepted.length === 0 ? "no-engine" : "multi-engine" };
  const engine = accepted[0].c;
  const engineSocks = socksOf(engine.listen).filter((s) => loopbackOk(s.addr));
  if (engineSocks.length === 0) return { ok: false, reason: "engine-no-listen" };
  let enginePort = portArg(engine.args);
  if (enginePort === void 0) {
    const ports = [...new Set(engineSocks.map((s) => s.port))];
    if (ports.length !== 1) return { ok: false, reason: "engine-port-unknown" };
    enginePort = ports[0];
  } else if (!engineSocks.some((s) => s.port === enginePort)) {
    return { ok: false, reason: "engine-no-listen" };
  }
  if (serve && serve.uid !== t.selfUid) return { ok: false, reason: "uid-mismatch" };
  return {
    ok: true,
    app: { pid: app.pid, start: app.start },
    serve: serve ? { pid: serve.pid, start: serve.start } : { pid: app.pid, start: app.start },
    engine: { pid: engine.pid, start: engine.start, port: enginePort },
    uid: t.selfUid
  };
}
function locatorScriptBody(o) {
  const p = instancePaths(o.appVersion);
  const afterHome = (s) => s.startsWith("$HOME") ? s.slice("$HOME".length) : s;
  const qm = (s) => {
    if (s.startsWith("$HOME")) return `"$HOME"'${s.slice("$HOME".length).replaceAll("'", `'\\''`)}'`;
    return `'${s.replaceAll("'", `'\\''`)}'`;
  };
  const engineRaw = o.enginePath?.trim() ?? "";
  const hex = o.instancePort.toString(16).toUpperCase().padStart(4, "0");
  return [
    `PORT=${o.instancePort}`,
    `PHEX='${hex}'`,
    `NODE_BIN="$HOME${afterHome(p.node).replaceAll("'", `'\\''`)}"`,
    `CLI_JS="$HOME${afterHome(p.cli).replaceAll("'", `'\\''`)}"`,
    engineRaw ? `ENGINE_BIN=${qm(engineRaw)}` : 'ENGINE_BIN=""',
    "echo LOCBEGIN",
    'echo "HOME $HOME"',
    'echo "SELFUID $(id -u 2>/dev/null || echo ?)"',
    'echo "APPPORT $PORT $PHEX"',
    // Listening sockets (LISTEN only): emit all first (capped at 200); the
    // app-port inodes are collected separately.
    // ⚠️ Field 10 must be written ${10}: in POSIX sh $10 parses as ${1}0
    // (observed on a real deployment: "SOCK 0:0" → transcript parse failure →
    // every verification permanently probe-fail). Likewise /proc stat's
    // starttime is field 20 and must be ${20}.
    'APPINODES=" "',
    "SOCKN=0",
    "for _f in /proc/net/tcp /proc/net/tcp6; do",
    '  [ -r "$_f" ] || continue',
    "  while IFS= read -r _l; do",
    "    set -- $_l",
    '    [ "$#" -ge 10 ] || continue',
    '    [ "$4" = "0A" ] || continue',
    "    SOCKN=$((SOCKN + 1))",
    '    [ "$SOCKN" -le 200 ] && echo "SOCK ${10} $2"',
    '    [ "${2#*:}" = "$PHEX" ] && APPINODES="$APPINODES${10} "',
    '  done < "$_f"',
    "done",
    // Application-port listeners: inode ↔ /proc/<pid>/fd
    'APPPIDS=" "',
    "for _d in /proc/[0-9]*; do",
    '  [ -d "$_d/fd" ] || continue',
    '  _ls=$(ls -l "$_d/fd" 2>/dev/null) || continue',
    "  for _i in $APPINODES; do",
    '    [ -n "$_i" ] || continue',
    '    case "$_ls" in *"socket:[$_i]"*)',
    "      _p=${_d#/proc/}",
    '      case "$APPPIDS" in *" $_p "*) ;; *) APPPIDS="$APPPIDS$_p " ;; esac',
    "      break",
    "    ;; esac",
    "  done",
    "done",
    // Candidate-line emitter (shared by app/serve/engine): split cmdline,
    // start time, uid, listening inodes, OPENCODE_BINARY, ancestor-chain
    // marker.
    "emit_cand() {",
    "  _kind=$1; _pid=$2",
    `  _args=$(tr '\\0' '\\n' < "/proc/$_pid/cmdline" 2>/dev/null | base64 2>/dev/null | tr -d '\\n')`,
    '  [ -n "$_args" ] || return 0',
    "  # exe/bin are single-value scalars: a trailing \\n from readlink/sed output",
    "  # would be base64-embedded into the payload (the decoding side would then",
    "  # fail the verbatim comparison as bin-mismatch/app-not-managed) \u2014 capture",
    "  # via command substitution first (which strips trailing newlines) before",
    "  # encoding. args is a \\n-separated list; its trailing \\n is list semantics",
    "  # and is not normalized here.",
    `  _exe_raw=$(readlink "/proc/$_pid/exe" 2>/dev/null); [ -n "$_exe_raw" ] || _exe_raw=''`,
    `  _exe=$(printf '%s' "$_exe_raw" | base64 2>/dev/null | tr -d '\\n'); [ -n "$_exe" ] || _exe=-`,
    `  _bin_raw=$(tr '\\0' '\\n' < "/proc/$_pid/environ" 2>/dev/null | sed -n 's/^OPENCODE_BINARY=//p' | sed -n 1p)`,
    `  _bin=$(printf '%s' "$_bin_raw" | base64 2>/dev/null | tr -d '\\n'); [ -n "$_bin" ] || _bin=-`,
    '  _uid=$(stat -c %u "/proc/$_pid" 2>/dev/null); [ -n "$_uid" ] || _uid=?',
    `  _listen=$(ls -l "/proc/$_pid/fd" 2>/dev/null | sed -n 's/.*socket:\\[\\([0-9]\\{1,\\}\\)\\].*/\\1/p' | tr '\\n' ',' | sed 's/,$//'); [ -n "$_listen" ] || _listen=-`,
    `  _sline=$(sed 's/.*) //' "/proc/$_pid/stat" 2>/dev/null) || return 0`,
    "  set -f; _OIFS=$IFS; IFS=' '; set -- $_sline; IFS=$_OIFS; set +f",
    '  [ "$#" -ge 20 ] || return 0',
    "  _ppid=$2; _start=${20}",
    '  echo "CAND $_kind pid=$_pid start=$_start uid=$_uid ppid=$_ppid listen=$_listen args=$_args exe=$_exe bin=$_bin"',
    "  _c=$_pid; _depth=0",
    '  while [ "$_depth" -lt 48 ]; do',
    '    echo "CHAIN of=$_pid pid=$_c ppid=$_ppid start=$_start"',
    '    [ "$_ppid" = "0" ] && break',
    "    _c=$_ppid",
    `    _sline=$(sed 's/.*) //' "/proc/$_c/stat" 2>/dev/null) || break`,
    "    set -f; IFS=' '; set -- $_sline; IFS=$_OIFS; set +f",
    '    [ "$#" -ge 20 ] || break',
    "    _ppid=$2; _start=${20}",
    "    _depth=$((_depth + 1))",
    "  done",
    "}",
    "_n=0",
    "for _pid in $APPPIDS; do",
    '  [ -n "$_pid" ] || continue',
    '  _n=$((_n + 1)); [ "$_n" -gt 4 ] && break',
    '  emit_cand app "$_pid"',
    "done",
    "SERVEN=0; ENGINEN=0",
    "for _d in /proc/[0-9]*; do",
    "  _pid=${_d#/proc/}",
    '  [ -r "$_d/cmdline" ] || continue',
    `  _raw=$(tr '\\0' '\\n' < "$_d/cmdline" 2>/dev/null) || continue`,
    '  [ -n "$_raw" ] || continue',
    "  set -f; _OIFS=$IFS; IFS='",
    "'",
    "  set -- $_raw; IFS=$_OIFS; set +f",
    '  [ "$#" -ge 2 ] || continue',
    "  _isserve=0; _isengine=0",
    '  if [ "$1" = "$NODE_BIN" ] && [ "$2" = "$CLI_JS" ]; then',
    '    for _a in "$@"; do [ "$_a" = "serve" ] && _isserve=1; done',
    "  fi",
    '  if [ -n "$ENGINE_BIN" ] && [ "$1" = "$ENGINE_BIN" ]; then',
    '    for _a in "$@"; do [ "$_a" = "serve" ] && _isengine=1; done',
    "  fi",
    '  if [ "$_isserve" = 1 ]; then SERVEN=$((SERVEN + 1)); [ "$SERVEN" -le 8 ] && emit_cand serve "$_pid"; fi',
    '  if [ "$_isengine" = 1 ]; then ENGINEN=$((ENGINEN + 1)); [ "$ENGINEN" -le 8 ] && emit_cand engine "$_pid"; fi',
    "done",
    "echo LOCEND"
  ].join("\n");
}
function buildInstanceLocatorScript(o) {
  return ["#!/bin/sh", locatorScriptBody(o), ""].join("\n");
}
function probeCoreJs() {
  return [
    "const http = require('node:http');",
    "const crypto = require('node:crypto');",
    "const OC_T0 = Date.now();",
    "const OC_DEADLINE = Math.max(1000, Number(process.env.OC_DEADLINE_MS || 30000));",
    "const OC_REQ_MS = Math.max(200, Number(process.env.OC_REQ_TIMEOUT_MS || 5000));",
    "const OC_DELAYRE_MS = Math.max(0, Number(process.env.OC_DELAYRE_MS || 2000));",
    "const OC_SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));",
    'const token = (v) => (typeof v === "string" && /^[\\x21-\\x7e]+$/.test(v) ? v : undefined);',
    'const field = (v) => (v === undefined || v === null ? "-" : (token(String(v)) ?? "?"));',
    'const sha8 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 8);',
    "const ocNorm = (p) => {",
    '  if (typeof p !== "string" || !p.startsWith("/")) return "";',
    "  const o = [];",
    '  for (const seg of p.split("/")) {',
    '    if (seg === "" || seg === ".") continue;',
    '    if (seg === "..") { if (o.length > 0) o.pop(); continue; }',
    "    o.push(seg);",
    "  }",
    '  return "/" + o.join("/");',
    "};",
    "const ocGet = (port, pw, path, locationDir) => new Promise((resolve) => {",
    '  if (Date.now() - OC_T0 > OC_DEADLINE) { resolve({ code: "DEADLINE", body: "" }); return; }',
    '  const p = path + "?location%5Bdirectory%5D=" + encodeURIComponent(locationDir);',
    '  const req = http.get({ host: "127.0.0.1", port: Number(port), path: p, headers: { authorization: "Basic " + Buffer.from("opencode:" + pw).toString("base64") } }, (res) => {',
    '    let body = "";',
    '    res.on("data", (d) => { body += d });',
    '    res.on("end", () => resolve({ code: res.statusCode, body }));',
    "  });",
    '  req.on("error", () => resolve({ code: 0, body: "" }));',
    '  req.setTimeout(OC_REQ_MS, () => { req.destroy(); resolve({ code: 0, body: "" }); });',
    "});",
    "// location envelope: endpoints returning {location,data} must carry a",
    "// matching normalized directory. The baseline is the remote normalized",
    "// HOME; both sides use the same lexical posix rules (the engine-reported",
    "// directory, once normalized the same way, must equal HOME); missing or",
    "// mismatched envelopes are ENVFAIL.",
    "const ocEnvelope = (j, state) => {",
    '  if (!j || typeof j !== "object" || Array.isArray(j)) return { fail: "no-envelope" };',
    '  const dir = j.location && typeof j.location === "object" ? j.location.directory : undefined;',
    '  if (typeof dir !== "string" || !dir) return { fail: "no-envelope" };',
    "  const nd = ocNorm(dir);",
    '  if (!nd) return { fail: "bad-envelope" };',
    '  if (nd !== state.dir) return { fail: "env-mismatch" };',
    "  return { fail: null, data: j.data };",
    "};",
    "// Default-model declaration projection: `p/m[#v]` (the first / splits the",
    "// provider, the model ID keeps the rest of the /s, # extracts the variant",
    "// separately) or {providerID, model, variant?}; a wrong shape \u2192 null.",
    "const ocModelPair = (v) => {",
    '  if (typeof v === "string") {',
    "    let s = v;",
    '    let variant = "";',
    '    const hi = s.indexOf("#");',
    "    if (hi !== -1) { variant = s.slice(hi + 1); s = s.slice(0, hi); }",
    '    const si = s.indexOf("/");',
    "    if (si <= 0 || si === s.length - 1) return null;",
    "    const pid = s.slice(0, si);",
    "    const mid = s.slice(si + 1);",
    '    if (!pid || !mid || mid.indexOf("#") !== -1) return null;',
    "    return { pid, mid, variant };",
    "  }",
    '  if (v && typeof v === "object" && !Array.isArray(v)) {',
    "    const pid = v.providerID;",
    "    let mv = v.model;",
    '    let variant = typeof v.variant === "string" ? v.variant : "";',
    '    if (typeof pid !== "string" || !pid || typeof mv !== "string" || !mv) return null;',
    '    const hi = mv.indexOf("#");',
    "    if (hi !== -1) { if (!variant) variant = mv.slice(hi + 1); mv = mv.slice(0, hi); }",
    "    if (!mv) return null;",
    "    return { pid, mid: mv, variant };",
    "  }",
    "  return null;",
    "};",
    "async function ocProbeEndpoints(port, pw, expected, homeDir, out) {",
    "  const state = { dir: ocNorm(homeDir) };",
    '  const locDir = ocNorm(homeDir) || "/";',
    "  {",
    '    const r = await ocGet(port, pw, "/api/config", locDir);',
    '    if (r.code === "DEADLINE") { out("DEADLINE /api/config"); return; }',
    '    if (r.code !== 200) { out("ENDPROBE /api/config " + r.code); }',
    "    else {",
    "      let arr;",
    "      try { arr = JSON.parse(r.body); } catch { arr = undefined; }",
    '      if (arr === undefined || !Array.isArray(arr)) { out("CFGDOC_BAD"); }',
    "      else {",
    "        const targets = [",
    '          ocNorm(homeDir + "/.config/opencode/opencode.json"),',
    '          ocNorm(homeDir + "/.config/opencode/opencode.jsonc"),',
    "        ];",
    '        const managedDoc = ocNorm(homeDir + "/.config/openchamber/opencode.managed.json");',
    "        let docs = 0;",
    "        let lines = 0;",
    "        let seq = 0;",
    "        for (const e of arr) {",
    "          seq++;",
    '          const rawPath = e && typeof e === "object" && typeof e.path === "string" ? e.path : "";',
    '          const h = sha8(rawPath || "?");',
    '          let cls = "ORIGIN_UNKNOWN";',
    '          if (e && e.type === "directory") cls = "DIR";',
    "          else if (rawPath) {",
    "            const np = ocNorm(rawPath);",
    '            if (np && targets.indexOf(np) !== -1) cls = "TARGET_SYNC";',
    '            else if (np && np === managedDoc) cls = "MANAGED_LAYER";',
    '            else if (np) cls = "OTHER_LOADED";',
    "          }",
    '          if (cls === "DIR") { if (lines < 16) { out("CFGDOC " + seq + " DIR " + h + " - - - -"); lines++; } continue; }',
    "          docs++;",
    "          if (docs <= 16) {",
    '            const info = e && typeof e.info === "object" && e.info && !Array.isArray(e.info) ? e.info : {};',
    "            const declared = info.model !== undefined && info.model !== null;",
    '            let mv = "-";',
    '            let vv = "-";',
    '            let mflag = "0";',
    "            if (declared) {",
    '              mflag = "1";',
    "              const mp = ocModelPair(info.model);",
    '              if (!mp) { mv = "?"; vv = "?"; }',
    "              else {",
    '                mv = token(mp.pid) && token(mp.mid) ? mp.pid + "/" + mp.mid : "?";',
    '                vv = mp.variant ? (token(mp.variant) ?? "?") : "-";',
    "              }",
    "            }",
    '            const keys = info.providers && typeof info.providers === "object" && !Array.isArray(info.providers) ? Object.keys(info.providers) : [];',
    '            let pk = keys.length ? keys.map((k) => token(k) ?? "?").join(",") : "-";',
    '            if (pk.length > 4096) pk = "?";',
    '            out("CFGDOC " + seq + " " + cls + " " + h + " " + mflag + " " + mv + " " + vv + " " + pk);',
    "            lines++;",
    "          }",
    "        }",
    '        out("CFGDOC_DONE " + docs);',
    '        if (docs > 16) out("CFGDOC_TRUNC " + docs);',
    "      }",
    "    }",
    "  }",
    "  {",
    "    const wanted = new Set(expected.providerIds);",
    "    let rows = null;",
    "    let bad = false;",
    "    let n = 0;",
    "    // Provider warm-up window: while the engine is still warming up, the",
    "    // first query occasionally returns an empty list (expected row missing)",
    "    // \u2192 one delayed read-only re-query of \u22642s, like the model section",
    "    // (counted against the total budget); error paths (non-200 / parse",
    "    // failure) are not re-queried and stay unknown. The re-query replaces",
    "    // the first query's lines wholesale (PROV_DELAYRE marker).",
    "    for (let pass = 0; pass < 2; pass++) {",
    '      const r = await ocGet(port, pw, "/api/provider", locDir);',
    '      if (r.code === "DEADLINE") { out("DEADLINE /api/provider"); return; }',
    '      if (r.code !== 200) { out("ENDPROBE /api/provider " + r.code); break; }',
    "      let j;",
    "      try { j = JSON.parse(r.body); } catch { j = undefined; }",
    '      if (j === undefined) { out("PROV_BAD"); break; }',
    "      const env = ocEnvelope(j, state);",
    '      if (env.fail) { out("ENVFAIL /api/provider " + env.fail); break; }',
    "      const rr = Array.isArray(env.data) ? env.data : null;",
    '      if (rr === null) { out("PROV_BAD"); break; }',
    '      if (pass === 1) out("PROV_DELAYRE 1");',
    "      rows = rr; bad = false; n = 0;",
    "      for (const row of rr) {",
    '        if (!row || typeof row.id !== "string" || !token(row.id)) { bad = true; continue; }',
    "        if (!wanted.has(row.id)) continue;",
    '        const act = row.activation === undefined || row.activation === null ? "-" : (token(String(row.activation)) ?? "?");',
    "        // The av projection column is kept (zero change to the protocol line",
    "        // format): the pinned-engine (2.6.6 line) contract has no available",
    '        // field on row objects \u2014 this column is always "-" there, diagnostic',
    "        // only; the judge never reads it.",
    '        const av = row.available === true ? "1" : row.available === false ? "0" : row.available === undefined ? "-" : "?";',
    '        out("PROV " + row.id + " " + act + " " + field(row.package) + " " + field(row.integrationID) + " " + av);',
    "        n++;",
    "      }",
    "      // Expected provider missing on the first query and the budget allows",
    "      // \u2192 one delayed re-query (capped like the model section).",
    "      const missing = expected.providerIds.length > 0 && expected.providerIds.some((id) => !rr.some((row) => row && row.id === id));",
    "      if (!(pass === 0 && missing)) break;",
    "      if (Date.now() - OC_T0 + OC_DELAYRE_MS + 1000 > OC_DEADLINE) break;",
    "      await OC_SLEEP(OC_DELAYRE_MS);",
    "    }",
    '    if (rows === null) out("PROV_BAD");',
    '    else if (bad) out("PROV_BAD");',
    '    else out("PROVDONE " + n);',
    "  }",
    "  {",
    '    const want = expected.pairs.map((p) => p[0] + "/" + p[1]);',
    "    const wantSet = new Set(want);",
    "    let matched = 0;",
    "    for (let pass = 0; pass < 2; pass++) {",
    '      const r = await ocGet(port, pw, "/api/model", locDir);',
    '      if (r.code === "DEADLINE") { out("DEADLINE /api/model"); return; }',
    '      if (r.code !== 200) { out("ENDPROBE /api/model " + r.code); break; }',
    "      let j;",
    "      try { j = JSON.parse(r.body); } catch { j = undefined; }",
    '      if (j === undefined) { out("MODEL_BAD"); break; }',
    "      const env = ocEnvelope(j, state);",
    '      if (env.fail) { out("ENVFAIL /api/model " + env.fail); break; }',
    "      const rows = Array.isArray(env.data) ? env.data : null;",
    '      if (rows === null) { out("MODEL_BAD"); break; }',
    '      if (pass === 1) out("DELAYRE 1");',
    "      for (const row of rows) {",
    '        const pid = row && typeof row.providerID === "string" ? row.providerID : undefined;',
    '        const mid = row && typeof row.modelID === "string" ? row.modelID : undefined;',
    "        if (!pid || !mid || !token(pid) || !token(mid)) continue;",
    '        if (!wantSet.has(pid + "/" + mid)) continue;',
    '        const en = row.enabled === true ? "1" : row.enabled === false ? "0" : row.enabled === undefined ? "-" : "?";',
    '        out("MODEL " + pid + " " + mid + " " + en + " " + (token(row.status) ?? "?"));',
    "        matched++;",
    "      }",
    "      // Model snapshot race window: the expected pair has no rows on the",
    "      // first query and the budget allows \u2192 one delayed read-only re-read",
    "      // of \u22642s.",
    "      if (!(pass === 0 && want.length > 0 && matched === 0)) break;",
    "      if (Date.now() - OC_T0 + OC_DELAYRE_MS + 1000 > OC_DEADLINE) break;",
    "      await OC_SLEEP(OC_DELAYRE_MS);",
    "    }",
    "  }",
    "  {",
    '    const r = await ocGet(port, pw, "/api/model/default", locDir);',
    '    if (r.code === "DEADLINE") { out("DEADLINE /api/model/default"); return; }',
    '    if (r.code !== 200) { out("ENDPROBE /api/model/default " + r.code); }',
    "    else {",
    "      let j;",
    "      try { j = JSON.parse(r.body); } catch { j = undefined; }",
    '      if (j === undefined) { out("DEF ? ?"); }',
    "      else {",
    "        const env = ocEnvelope(j, state);",
    '        if (env.fail) out("ENVFAIL /api/model/default " + env.fail);',
    "        else {",
    "          const d = env.data;",
    '          if (!d || typeof d !== "object" || Array.isArray(d)) out("DEF -");',
    '          else if (typeof d.providerID === "string" && typeof d.modelID === "string" && token(d.providerID) && token(d.modelID)) out("DEF " + d.providerID + " " + d.modelID);',
    '          else out("DEF ? ?");',
    "        }",
    "      }",
    "    }",
    "  }",
    "}"
  ];
}
function providerProbeProgram() {
  return [
    'const out = (s) => process.stdout.write(s + "\\n");',
    "let expected = { pairs: [], providerIds: [] };",
    "try { expected = JSON.parse(Buffer.from(process.env.EXPECTED_B64 || '', 'base64').toString('utf8')); } catch {}",
    ...probeCoreJs(),
    "(async () => {",
    '  await ocProbeEndpoints(process.env.OC_PORT, process.env.OC_PW, expected, process.env.OCRC_HOME_DIR || "", out);',
    '  out("RUN_DONE");',
    '})().catch(() => { process.stdout.write("RUN_BROKEN\\n"); });'
  ].join("\n");
}
function parseProviderProbe(out) {
  const view = {
    docs: [],
    providers: [],
    models: [],
    endpoints: [],
    envFail: []
  };
  const docLines = [];
  const provLines = [];
  for (const lineRaw of out.split("\n")) {
    const line = lineRaw.trim();
    if (!line) continue;
    if (line === "CFGDOC_BAD") {
      view.docsBad = true;
      continue;
    }
    let m = /^CFGDOC_DONE (\d+)$/.exec(line);
    if (m) {
      view.docsDone = Number(m[1]);
      continue;
    }
    m = /^CFGDOC_TRUNC (\d+)$/.exec(line);
    if (m) {
      view.truncated = Number(m[1]);
      continue;
    }
    m = /^CFGDOC (\d+) (TARGET_SYNC|MANAGED_LAYER|OTHER_LOADED|ORIGIN_UNKNOWN|DIR) (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line);
    if (m) {
      if (m[2] !== "DIR") docLines.push(1);
      if (m[2] === "DIR") {
        view.docs.push({ seq: Number(m[1]), cls: "DIR", sha8: m[3], hasModel: false, providerKeys: [] });
      } else {
        view.docs.push({
          seq: Number(m[1]),
          cls: m[2],
          sha8: m[3],
          hasModel: m[4] === "1",
          modelUnusable: m[4] === "1" && m[5] === "?",
          model: m[5] === "-" || m[5] === "?" ? void 0 : m[5],
          variant: m[6] === "-" || m[6] === "?" ? void 0 : m[6],
          providerKeys: m[7] === "-" ? [] : m[7].split(","),
          providerKeysUnusable: m[7] === "?"
        });
      }
      continue;
    }
    if (line === "PROV_BAD") {
      view.provBad = true;
      continue;
    }
    if (line === "PROV_DELAYRE 1") {
      view.providers = [];
      provLines.length = 0;
      view.provDone = void 0;
      view.provBad = false;
      view.provDelayedReread = true;
      continue;
    }
    m = /^PROVDONE (\d+)$/.exec(line);
    if (m) {
      view.provDone = Number(m[1]);
      continue;
    }
    m = /^PROV (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line);
    if (m) {
      provLines.push(1);
      view.providers.push({
        id: m[1],
        // '-' = genuinely absent → undefined; '?' = unusable → kept as-is
        // (judged unknown); other tokens verbatim (unknown values like
        // 'active' are delimited by the judge).
        activation: m[2] === "-" ? void 0 : m[2],
        package: m[3] === "-" ? void 0 : m[3],
        integrationID: m[4] === "-" ? void 0 : m[4],
        available: m[5] === "1" ? true : m[5] === "0" ? false : m[5] === "-" ? void 0 : "?"
      });
      continue;
    }
    if (line === "MODEL_BAD") {
      view.modelBad = true;
      continue;
    }
    m = /^MODEL (\S+) (\S+) (\S+) (\S+)$/.exec(line);
    if (m) {
      const modelRow = {
        providerID: m[1],
        modelID: m[2],
        enabled: m[3] === "1" ? true : m[3] === "0" ? false : m[3] === "-" ? void 0 : "?",
        status: m[4] === "?" || m[4] === "-" ? void 0 : m[4]
      };
      const prev = view.models.find((x) => x.providerID === modelRow.providerID && x.modelID === modelRow.modelID);
      if (prev && (prev.enabled !== modelRow.enabled || prev.status !== modelRow.status)) view.modelBad = true;
      if (!prev) view.models.push(modelRow);
      continue;
    }
    m = /^DEF -$/.exec(line);
    if (m) {
      view.def = { missing: true };
      continue;
    }
    m = /^DEF \? \?$/.exec(line);
    if (m) {
      view.def = { unusable: true };
      continue;
    }
    m = /^DEF (\S+) (\S+)$/.exec(line);
    if (m) {
      view.def = { providerID: m[1], modelID: m[2] };
      continue;
    }
    m = /^ENDPROBE (\S+) (\S+)$/.exec(line);
    if (m) {
      view.endpoints.push({ endpoint: m[1], code: m[2] });
      continue;
    }
    m = /^ENVFAIL (\S+) (\S+)$/.exec(line);
    if (m) {
      view.envFail.push(`${m[1]}:${m[2]}`);
      continue;
    }
    if (line.startsWith("DEADLINE ")) {
      view.deadline = true;
      continue;
    }
    if (line === "DELAYRE 1") {
      view.delayedReread = true;
      continue;
    }
  }
  if (view.docsDone !== void 0 && docLines.length !== Math.min(view.docsDone, 16)) view.docsBad = true;
  if (view.provDone !== void 0 && provLines.length !== view.provDone) view.provBad = true;
  const seen = /* @__PURE__ */ new Map();
  for (const p of view.providers) {
    const prev = seen.get(p.id);
    if (prev && (prev.activation !== p.activation || prev.package !== p.package || prev.integrationID !== p.integrationID || prev.available !== p.available)) view.provBad = true;
    if (!prev) seen.set(p.id, p);
  }
  return view;
}
function decideAuthSyncV2(o) {
  if (o.local.length === 0) return { sync: "unknown", reason: "the control side has no pushable api credentials" };
  if (o.probe.engine !== "running") {
    const why = {
      "not-running": "the engine is not running (start it, then run one check or sync to compare)",
      "no-password": "the engine is running but its API password cannot be obtained (an externally managed instance?)",
      "runtime-missing": "the remote machine lacks the runtime node \u2014 install it first",
      "probe-fail": "the engine credential probe failed (could not reach the remote machine, or its output was malformed)"
    };
    return { sync: "unknown", reason: why[o.probe.engine] };
  }
  if (o.probe.credsParseFail) return { sync: "unknown", reason: "failed to parse the engine /api/credential output" };
  if (o.probe.creds.some((c) => c.id === "?")) return { sync: "unknown", reason: "an engine credential row has an unusable integrationID (?) \u2014 the effective value cannot be confirmed, no fallback to entry.id" };
  if (o.probe.creds.some((c) => c.active === "?")) return { sync: "unknown", reason: "an engine credential row has an unreadable active flag \u2014 the effective value cannot be confirmed" };
  const activeById = /* @__PURE__ */ new Map();
  for (const c of o.probe.creds) {
    if (c.active !== "1") continue;
    const list = activeById.get(c.id) ?? [];
    list.push(c);
    activeById.set(c.id, list);
  }
  for (const [id, rows] of activeById) {
    if (rows.length > 1) return { sync: "unknown", reason: `the engine holds ${rows.length} active credential rows for ${id} \u2014 the effective value cannot be confirmed` };
  }
  const problems = [];
  for (const want of o.local) {
    const rows = activeById.get(want.id);
    if (!rows || rows.length === 0) problems.push(`${want.id} (no active credential in the engine)`);
    else if (!rows[0].fp) problems.push(`${want.id} (the engine entry is not an api key)`);
    else if (rows[0].fp !== want.fp) problems.push(`${want.id} (older key, suffix ${rows[0].tail4 ?? "?"})`);
  }
  if (problems.length) return { sync: "drift", reason: `engine credentials differ from the control side: ${problems.join(", ")}` };
  const extra = o.probe.creds.filter((c) => c.active === "1" && !o.local.some((l) => l.id === c.id)).length;
  return { sync: "match", reason: extra ? `the engine also holds ${extra} credential(s) created on the remote machine itself (left alone)` : void 0 };
}
function pusherCoreJs() {
  return [
    "async function ocPush(providers, port, pw, out) {",
    '  const auth = "Basic " + Buffer.from("opencode:" + pw).toString("base64");',
    '  const base = "http://127.0.0.1:" + port;',
    "  let listRes;",
    '  try { listRes = await fetch(base + "/api/credential", { headers: { authorization: auth } }); } catch { out("PUSH list-net"); return; }',
    '  if (!listRes.ok) { out("PUSH list-HTTP-" + listRes.status); return; }',
    "  let list = null;",
    '  try { list = await listRes.json(); } catch { out("PUSH list-parse"); return; }',
    "  const old = new Map();",
    "  for (const c of (Array.isArray(list) ? list : (list && list.data) ?? [])) {",
    '    const k = (typeof c.integrationID === "string" && c.integrationID) ? c.integrationID',
    '      : ((c.integrationID === undefined || c.integrationID === null) && typeof c.id === "string" && c.id) ? c.id : null;',
    "    if (!k) continue;",
    "    if (!old.has(k)) old.set(k, []);",
    "    old.get(k).push(c.id);",
    "  }",
    "  for (const p of providers) {",
    "    try {",
    '      const body = JSON.stringify({ integrationID: p.id, label: "ocrc sync", value: { type: "key", key: p.key }, activate: true });',
    '      let made = await fetch(base + "/api/credential", { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body });',
    "      if (made.status === 409) {",
    '        for (const oid of (old.get(p.id) ?? [])) await fetch(base + "/api/credential/" + oid, { method: "DELETE", headers: { authorization: auth } }).catch(() => {});',
    '        made = await fetch(base + "/api/credential", { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body });',
    "      }",
    '      if (!made.ok) { out("REPLY err " + p.id + " HTTP-" + made.status); continue; }',
    "      const created = await made.json().catch(() => ({}));",
    "      const newId = (created && created.data && created.data.id) || (created && created.id);",
    "      for (const oid of (old.get(p.id) ?? [])) {",
    "        if (oid === newId) continue;",
    '        const del = await fetch(base + "/api/credential/" + oid, { method: "DELETE", headers: { authorization: auth } }).catch(() => null);',
    '        if (!del || !del.ok) out("WARN " + p.id + " old-row-cleanup-failed");',
    "      }",
    '      out("REPLY ok " + p.id);',
    '    } catch (e) { out("REPLY err " + p.id + " " + String((e && e.message) || e).slice(0, 80).replace(/[^A-Za-z0-9_.\\-]+/g, "-")); }',
    "  }",
    "}"
  ];
}
function credReaderJs() {
  return [
    'function ocToken(v) { return typeof v === "string" && /^[\\x21-\\x7e]+$/.test(v) ? v : undefined; }',
    "async function ocFetchCreds(port, pw, phase, out) {",
    '  const auth = "Basic " + Buffer.from("opencode:" + pw).toString("base64");',
    "  let res;",
    '  try { res = await fetch("http://127.0.0.1:" + port + "/api/credential", { headers: { authorization: auth } }); } catch { out("CREDS parse-fail"); return; }',
    '  if (!res.ok) { out("CREDS parse-fail"); return; }',
    "  let j = null;",
    '  try { j = await res.json(); } catch { out("CREDS parse-fail"); return; }',
    "  const rows = Array.isArray(j) ? j : (j && j.data) ?? [];",
    "  for (const c of rows) {",
    "    const iid = c.integrationID;",
    "    let id;",
    '    if (typeof iid === "string" && iid) id = ocToken(iid) ?? "?";',
    '    else if ((iid === undefined || iid === null) && typeof c.id === "string" && c.id) id = ocToken(c.id) ?? "?";',
    '    else id = "?";',
    '    const act = c.active === true ? "1" : c.active === false ? "0" : "?";',
    '    const key = c.value && typeof c.value === "object" ? (c.value.key ?? c.value.access) : undefined;',
    '    if (typeof key === "string" && key) {',
    '      out("CRED " + id + " " + act + " " + crypto.createHash("sha256").update(key).digest("hex").slice(0, 12) + " " + key.length + " " + key.slice(-4));',
    "    } else {",
    '      out("CRED " + id + " " + act + " no-key(" + (c.value && c.value.type ? c.value.type : "?") + ")");',
    "    }",
    "  }",
    "}"
  ];
}
function authSyncRunProgram() {
  return [
    "const fs = require('node:fs');",
    'const out = (s) => process.stdout.write(s + "\\n");',
    judgeInstanceBinding.toString(),
    parseLocatorTranscript.toString(),
    ...probeCoreJs(),
    ...credReaderJs(),
    ...pusherCoreJs(),
    "    // Generation sampling: re-read the app/engine PID start times from",
    "    // /proc and confirm the engine still holds the target port listener.",
    "function ocGenSample(verdict, t) {",
    "  try {",
    "    const st = (pid) => {",
    '      const s = fs.readFileSync("/proc/" + pid + "/stat", "utf8");',
    '      const rest = s.slice(s.lastIndexOf(")") + 2).trim().split(/\\s+/);',
    "      return Number(rest[19]);",
    "    };",
    "    if (st(verdict.app.pid) !== verdict.app.start) return false;",
    "    if (st(verdict.engine.pid) !== verdict.engine.start) return false;",
    '    const inodes = fs.readdirSync("/proc/" + verdict.engine.pid + "/fd").map((f) => {',
    '      try { const l = fs.readlinkSync("/proc/" + verdict.engine.pid + "/fd/" + f); const m = /^socket:\\[(\\d+)\\]$/.exec(l); return m ? m[1] : ""; } catch { return ""; }',
    "    });",
    "    return t.socks.some((s) => s.port === verdict.engine.port && inodes.indexOf(s.inode) !== -1);",
    "  } catch { return false; }",
    "}",
    "let ocGenQueue = null;",
    'try { ocGenQueue = JSON.parse(Buffer.from(process.env.GEN_B64 || "", "base64").toString("utf8")); } catch {}',
    "let ocGenIdx = 0;",
    "function ocGenCheck(phase, verdict, t) {",
    "  let ok = false;",
    "  if (Array.isArray(ocGenQueue)) { const v = ocGenQueue[ocGenIdx++]; ok = v === 1; }",
    "  else ok = ocGenSample(verdict, t);",
    '  out("GEN phase=" + phase + " ok=" + (ok ? 1 : 0));',
    "  return ok;",
    "}",
    "// AUTHFILE fingerprint + DB presence (the read side of drift display;",
    "// early-exit paths report truthfully too).",
    "function ocAuthfile() {",
    '  const home = process.env.HOME || "";',
    '  const A = home + "/.local/share/opencode/auth.json";',
    '  try { const b = fs.readFileSync(A); out("AUTHFILE " + crypto.createHash("sha256").update(b).digest("hex")); out(String(Math.floor(fs.statSync(A).mtime.getTime() / 1000))); }',
    '  catch { out("AUTHFILE=MISSING"); }',
    '  try { if (fs.existsSync(home + "/.local/share/opencode/opencode.db")) out("DB=present"); else out("DB=missing"); } catch { out("DB=missing"); }',
    "}",
    "// Engine port/password: read ONLY from the bound engine process",
    "// environment and launch args (never leaves the peer).",
    "function ocEngineAccess(pid) {",
    "  let args = [];",
    '  try { args = fs.readFileSync("/proc/" + pid + "/cmdline").toString().split("\\0").filter(Boolean); } catch {}',
    "  let env = [];",
    '  try { env = fs.readFileSync("/proc/" + pid + "/environ").toString().split("\\0"); } catch {}',
    '  const envGet = (k) => { const line = env.find((e) => e.startsWith(k + "=")); return line ? line.slice(k.length + 1) : ""; };',
    '  let port = "";',
    '  const pi = args.indexOf("--port");',
    "  if (pi !== -1 && args[pi + 1]) port = String(args[pi + 1]);",
    '  else if (/^\\d+$/.test(envGet("OPENCODE_PORT"))) port = envGet("OPENCODE_PORT");',
    '  return { port, pw: envGet("OPENCODE_SERVER_PASSWORD") };',
    "}",
    "(async () => {",
    '  const mode = process.env.OCRC_RUN_MODE || "verify";',
    "  // stdin carries the payload only in sync mode; every other mode must",
    "  // still drain it (the ssh pipe must not hang).",
    '  let payload = "";',
    '  const stdinDone = new Promise((res) => { process.stdin.on("data", (d) => { payload += d }); process.stdin.on("end", res); process.stdin.on("error", res); });',
    "  ocAuthfile();",
    '  const t = parseLocatorTranscript(Buffer.from(process.env.LOC_B64 || "", "base64").toString("utf8"));',
    '  if (!t) { out("LOCBAD"); out("ENGINE=probe-fail"); out("RUN_DONE"); return; }',
    "  // The transcript is echoed back verbatim (whitelisted lines; the control",
    "  // side's judge uses it for same-source cross-verification). The port hex",
    "  // is zero-padded to 4 digits by the same rule as the locator (the /proc",
    "  // address column is always %04X): the transcript is binding evidence and",
    "  // both ends must share the exact shape to reconcile it verbatim; the",
    "  // parser reads only the numbers, but the format must not drift.",
    '  out("LOCBEGIN");',
    '  out("HOME " + t.home);',
    '  out("SELFUID " + t.selfUid);',
    '  out("APPPORT " + t.appPort + " " + t.appPort.toString(16).toUpperCase().padStart(4, "0"));',
    '  for (const s of t.socks) out("SOCK " + s.inode + " " + s.addr + ":" + s.port.toString(16).toUpperCase().padStart(4, "0"));',
    "  for (const c of t.candidates) {",
    '    const b64 = (v) => (v === undefined ? "-" : Buffer.from(String(v), "utf8").toString("base64"));',
    '    out("CAND " + c.kind + " pid=" + c.pid + " start=" + c.start + " uid=" + c.uid + " ppid=" + c.ppid + " listen=" + (c.listen.length ? c.listen.join(",") : "-") + " args=" + b64(c.args.join("\\n")) + " exe=" + b64(c.exe) + " bin=" + b64(c.bin));',
    "  }",
    '  for (const r of t.chains) out("CHAIN of=" + r.of + " pid=" + r.pid + " ppid=" + r.ppid + " start=" + r.start);',
    '  out("LOCEND");',
    "  let managed = null;",
    '  try { managed = JSON.parse(Buffer.from(process.env.OCRC_MANAGED_B64 || "", "base64").toString("utf8")); } catch {}',
    "  if (managed) {",
    '    const ex = (s) => (typeof s === "string" && s.startsWith("$HOME")) ? t.home + s.slice(5) : s;',
    "    managed = { runtimeNode: ex(managed.runtimeNode), cliJs: ex(managed.cliJs), appPrefix: ex(managed.appPrefix), enginePath: ex(managed.enginePath) };",
    "  }",
    '  const verdict = managed ? judgeInstanceBinding(t, managed) : { ok: false, reason: "no-managed-paths" };',
    "  if (!verdict.ok) {",
    '    out("BIND=unknown reason=" + verdict.reason);',
    '    out(verdict.reason === "no-app-listener" ? "ENGINE=not-running" : "ENGINE=probe-fail");',
    '    out("RUN_DONE");',
    "    return;",
    "  }",
    '  out("BIND ok=1 app=" + verdict.app.pid + ":" + verdict.app.start + " serve=" + verdict.serve.pid + ":" + verdict.serve.start + " engine=" + verdict.engine.pid + ":" + verdict.engine.start + ":" + verdict.engine.port);',
    '  ocGenCheck("bind", verdict, t);',
    "  const access = ocEngineAccess(verdict.engine.pid);",
    "  const port = process.env.OC_PORT || access.port;",
    "  const pw = process.env.OC_PW || access.pw;",
    '  if (!port || !pw || !/[^\\s:]+/.test(pw)) { out("ENGINE=no-password"); out("RUN_DONE"); return; }',
    '  out("ENGINE=running");',
    '  out("CREDS phase=pre");',
    '  await ocFetchCreds(port, pw, "pre", out);',
    "  let expected = { pairs: [], providerIds: [] };",
    '  try { expected = JSON.parse(Buffer.from(process.env.EXPECTED_B64 || "", "base64").toString("utf8")); } catch {}',
    '  if (process.env.OCRC_PROVIDERS === "1") await ocProbeEndpoints(port, pw, expected, t.home, out);',
    "  // Post-evidence generation re-verification (shared by verify/sync): one",
    "  // sample each before the connection, after it, and at the end.",
    '  if (mode !== "sync") ocGenCheck("post", verdict, t);',
    '  if (mode === "sync") {',
    "    await stdinDone;",
    "    let providers = null;",
    "    try { providers = JSON.parse(payload).providers; } catch { providers = null; }",
    '    if (!Array.isArray(providers) || providers.length === 0) { out("PUSH parse-fail"); out("RUN_DONE"); return; }',
    '    const pre = ocGenCheck("pre", verdict, t);',
    '    if (!pre) { out("GENFAIL pre"); out("RUN_DONE"); return; }',
    "    await ocPush(providers, port, pw, out);",
    '    out("CREDS phase=post");',
    '    await ocFetchCreds(port, pw, "post", out);',
    '    ocGenCheck("post", verdict, t);',
    "  }",
    '  out("RUN_DONE");',
    '})().catch(() => { process.stdout.write("RUN_BROKEN\\n"); });'
  ].join("\n");
}
function buildAuthSyncRunScript(nodeVersion, o) {
  const p = instancePaths(o.appVersion);
  const managed = resolveManagedPaths({ appVersion: o.appVersion, home: "$HOME", enginePath: o.enginePath });
  if (!managed) {
    return {
      command: ["# " + AUTHSYNC_RUN_MARKER, "echo 'ENGINE=probe-fail'", "echo 'BIND=unknown reason=no-managed-paths'", "echo 'RUN_DONE'", "exit 0"].join("\n"),
      payload: ""
    };
  }
  const head = "# " + AUTHSYNC_RUN_MARKER + " mode=" + o.mode + " rt=" + nodeVersion;
  const progB64 = Buffer.from(authSyncRunProgram(), "utf8").toString("base64");
  const managedB64 = Buffer.from(JSON.stringify({ ...managed, home: "$HOME" }), "utf8").toString("base64");
  const expectedB64 = Buffer.from(JSON.stringify(o.expected ?? { pairs: [], providerIds: [] }), "utf8").toString("base64");
  const script = [
    head,
    "set -u",
    "LOC=$(mktemp /tmp/.ocrc-loc.XXXXXX 2>/dev/null) || { echo 'ENGINE=probe-fail'; echo 'RUN_DONE'; exit 0; }",
    `PROG=$(mktemp /tmp/.ocrc-prog.XXXXXX 2>/dev/null) || { echo 'ENGINE=probe-fail'; echo 'RUN_DONE'; rm -f "$LOC"; exit 0; }`,
    // The transcript must be written to disk as one block: locatorScriptBody is
    // a multi-line script, and appending `> "$LOC"` at the end of the joined
    // lines would redirect only the LAST line (echo LOCEND) — observed on a
    // real machine: $LOC ended up holding only LOCEND while the whole
    // transcript leaked to stdout → the parser always reported LOCBAD. The
    // brace group applies the redirection to the entire block (the body
    // contains function definitions and loops; it expands verbatim inside the
    // group).
    "{\n" + locatorScriptBody({ appVersion: o.appVersion, instancePort: o.instancePort, enginePath: o.enginePath }) + '\n} > "$LOC"',
    `N="${p.node}"`,
    `if [ ! -x "$N" ]; then echo 'ENGINE=runtime-missing'; rm -f "$LOC" "$PROG"; exit 0; fi`,
    // The program body lands in a temp file and node executes it by path: the
    // node argv holds only the path, never the program body.
    `printf %s '${progB64}' | base64 -d > "$PROG"`,
    // The sync commit payload is decoded straight into node stdin (the same
    // stdin carrier as the program body); in every other mode node stdin is
    // always EOF (the launcher drained it; the ssh pipe does not hang).
    ...o.providersJson !== void 0 ? [`printf %s '${Buffer.from(o.providersJson, "utf8").toString("base64")}' | base64 -d |`] : [],
    `LOC_B64="$(base64 < "$LOC" | tr -d '\\n')" \\`,
    `OCRC_RUN_MODE='${o.mode}' \\`,
    `OCRC_MANAGED_B64='${managedB64}' \\`,
    `OCRC_PROVIDERS='${o.providers ? 1 : 0}' \\`,
    `EXPECTED_B64='${expectedB64}' \\`,
    `"$N" "$PROG"`,
    "rc=$?",
    'rm -f "$LOC" "$PROG"',
    "exit $rc"
  ].join("\n");
  return {
    command: [
      head,
      "T=$(mktemp /tmp/.ocrc-pay.XXXXXX 2>/dev/null) || { echo 'ENGINE=probe-fail'; echo 'RUN_DONE'; exit 0; }",
      `base64 -d > "$T" || { echo 'ENGINE=probe-fail'; echo 'RUN_DONE'; rm -f "$T"; exit 0; }`,
      'sh "$T"',
      "rc=$?",
      'rm -f "$T"',
      "exit $rc"
    ].join("\n"),
    payload: Buffer.from(script, "utf8").toString("base64")
  };
}
function parseAuthSyncRun(out) {
  const view = {
    engine: "probe-fail",
    authFile: void 0,
    creds: [],
    credsPre: [],
    credsPost: [],
    probe: parseProviderProbe(""),
    replies: [],
    runDone: false
  };
  const probeLines = [];
  const locLines = [];
  let inLoc = false;
  let credsPhase = "";
  for (const lineRaw of out.split("\n")) {
    const line = lineRaw.trim();
    if (!line) continue;
    if (line === "LOCBEGIN") {
      inLoc = true;
      locLines.push(line);
      continue;
    }
    if (line === "LOCEND") {
      inLoc = false;
      locLines.push(line);
      continue;
    }
    if (inLoc) {
      locLines.push(line);
      continue;
    }
    if (line === "LOCBAD") {
      view.locBad = true;
      continue;
    }
    if (line === "RUN_DONE") {
      view.runDone = true;
      continue;
    }
    if (line === "RUN_BROKEN") {
      continue;
    }
    if (line.startsWith("ENGINE=")) {
      const v = line.slice("ENGINE=".length);
      view.engine = ["running", "not-running", "no-password", "runtime-missing", "probe-fail"].includes(v) ? v : "probe-fail";
      continue;
    }
    if (line === "AUTHFILE=MISSING") {
      view.authFile = "missing";
      continue;
    }
    const af = /^AUTHFILE ([0-9a-f]{64})$/.exec(line);
    if (af) {
      view.authFile = { sha: af[1] };
      continue;
    }
    if (/^\d{9,11}$/.test(line) && view.authFile && view.authFile !== "missing") {
      ;
      view.authFile.mtime = Number(line);
      continue;
    }
    if (line === "DB=present") {
      view.db = "present";
      continue;
    }
    if (line === "DB=missing") {
      view.db = "missing";
      continue;
    }
    let m = /^BIND=unknown reason=(\S+)$/.exec(line);
    if (m) {
      view.bind = { ok: false, reason: m[1] };
      continue;
    }
    m = /^BIND ok=1 app=(\S+) serve=(\S+) engine=(\S+)$/.exec(line);
    if (m) {
      view.bind = { ok: true, app: m[1], serve: m[2], engine: m[3] };
      continue;
    }
    m = /^GEN phase=(bind|pre|post) ok=([01])$/.exec(line);
    if (m) {
      view.gen = view.gen ?? {};
      view.gen[m[1]] = m[2] === "1";
      continue;
    }
    if (line === "CREDS parse-fail") {
      view.credsParseFail = true;
      continue;
    }
    m = /^CREDS phase=(pre|post)$/.exec(line);
    if (m) {
      credsPhase = m[1];
      continue;
    }
    m = /^CRED (\S+) ([01?])(?: ([0-9a-f]{12}) (\d+) (\S{1,8}))?/.exec(line);
    if (m) {
      const cred = m[3] ? { id: m[1], active: m[2], fp: m[3], len: Number(m[4]), tail4: m[5] } : { id: m[1], active: m[2] };
      view.creds.push(cred);
      if (credsPhase === "pre") view.credsPre.push(cred);
      else if (credsPhase === "post") view.credsPost.push(cred);
      continue;
    }
    m = /^REPLY (ok|err) (\S+)(?: (\S+))?$/.exec(line);
    if (m) {
      view.replies.push({ ok: m[1] === "ok", id: m[2], reason: m[3] });
      continue;
    }
    probeLines.push(line);
  }
  view.probe = parseProviderProbe(probeLines.join("\n"));
  if (locLines.length > 0 && !view.locBad) {
    view.transcript = parseLocatorTranscript(locLines.join("\n"));
  }
  return view;
}
function enginePushEntries(authJson) {
  const j = JSON.parse(authJson);
  const providers = [];
  const skippedOauth = [];
  for (const [id, v] of Object.entries(j)) {
    if (!v || typeof v !== "object") continue;
    const key = v.key ?? v.api_key ?? v.apiKey;
    if (typeof key === "string" && key && (v.type ?? "api") === "api") providers.push({ id, key });
    else skippedOauth.push(id);
  }
  return { providers, skippedOauth };
}
function discardStaging(dir) {
  rmSync4(dir, { recursive: true, force: true });
}
function listStaged(dir) {
  const out = [];
  const walk = (base) => {
    for (const name of readdirSync2(base)) {
      const abs = join7(base, name);
      const st = statSync4(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(toPosix(relative(dir, abs)));
    }
  };
  if (existsSync4(dir)) walk(dir);
  return out.sort();
}
var PEER_CONFIG_DIR, PEER_AUTH_PATH, INSTANCE_SYNC_ENTRIES, SYNC_ENTRY_DIRECTIONS, CONFIG_CANDIDATES, MANAGED_COLLECTIONS, MAX_PULL_BYTES, BINDING_REASON_TEXT, PROVIDER_PROBE_MARKER, AUTHSYNC_RUN_MARKER;
var init_instance_config = __esm({
  "../../src/core/instance-config.ts"() {
    "use strict";
    init_jsonc();
    init_config_merge();
    init_remote_instance();
    init_components();
    PEER_CONFIG_DIR = "$HOME/.config/opencode";
    PEER_AUTH_PATH = "$HOME/.local/share/opencode/auth.json";
    INSTANCE_SYNC_ENTRIES = [
      { entry: "opencode.json" },
      { entry: "opencode.jsonc" },
      { entry: "AGENTS.md" },
      { entry: "CLAUDE.md" },
      { entry: "command" },
      // The skills tree lives on the control side as the real directory
      // ~/.agents/skills (the whitelist names the source explicitly: zero links,
      // zero shadow copies in the config dir). localSource only affects local
      // reads; the peer still sees the relative name `skills/`, target unchanged.
      { entry: "skills", localSource: "~/.agents/skills" }
    ];
    SYNC_ENTRY_DIRECTIONS = ["push", "pull", "skip"];
    CONFIG_CANDIDATES = ["opencode.json", "opencode.jsonc"];
    MANAGED_COLLECTIONS = [
      { id: "provider", path: ["provider"] },
      // opencode v2's plural shape (custom providers live here:
      // providers.<id>.settings.baseURL). The legacy singular stays in the list:
      // old configs / old CLIs still use it, and both must take part in the
      // "peer-only" report.
      { id: "providers", path: ["providers"] },
      { id: "mcp.servers", path: ["mcp", "servers"] }
    ];
    MAX_PULL_BYTES = 512 * 1024 * 1024;
    BINDING_REASON_TEXT = {
      "no-managed-paths": "managed paths or the engine pin are missing \u2014 attribution cannot be proven (run apply/plan first to pin the engine)",
      "no-app-listener": "no listener on the app port \u2014 the target instance is not running (start it and try again)",
      "multi-app-listener": "the app port has more than one listener \u2014 the target instance cannot be confirmed",
      "app-not-managed": "the port listener is not on a managed path \u2014 not an instance this tool manages",
      "uid-mismatch": "the process owner does not match the SSH session \u2014 no attribution guessing",
      "no-opencode-binary": "the serve launch process has no OPENCODE_BINARY evidence \u2014 attribution cannot be proven",
      "bin-mismatch": "OPENCODE_BINARY does not match the profile's pin \u2014 the engine was swapped out",
      "no-serve": "no managed serve launch process was found",
      "multi-serve": "the managed serve launch process is not unique \u2014 the target cannot be confirmed",
      "chain-broken": "the process chain cannot be proven (ancestor chain missing or discontinuous)",
      "no-engine": "no engine process on the managed chain \u2014 the engine is not running or was swapped out",
      "multi-engine": "engine candidates are not unique \u2014 no first-process fallback",
      "engine-no-listen": "the engine does not hold the target loopback listening socket",
      "engine-port-unknown": "the engine port cannot be located"
    };
    PROVIDER_PROBE_MARKER = "OCRC-PROVIDER-PROBE";
    AUTHSYNC_RUN_MARKER = "OCRC-AUTHSYNC-RUN";
  }
});

// src/service/main.ts
import http2 from "node:http";

// ../../src/remote-instance/index.ts
init_remote_instance();

// ../../src/core/remote-instances.ts
init_logger();
import { existsSync as existsSync5, mkdirSync as mkdirSync8, readFileSync as readFileSync5, renameSync as renameSync3, writeFileSync as writeFileSync6 } from "node:fs";
import { dirname as dirname4, join as join8 } from "node:path";

// ../../src/utils/secret.ts
import { randomBytes } from "node:crypto";
function generateSecret() {
  return randomBytes(18).toString("base64url");
}

// ../../src/utils/ignore-patterns.ts
var DEFAULT_IGNORE_PATHS = ["**/__pycache__/"];
function sanitizeIgnorePaths(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const posix = item.trim().replace(/\\/g, "/");
    if (!posix || posix.startsWith("/")) continue;
    let segments = posix.split("/").filter((s) => s.length > 0);
    if (segments.some((s) => s === ".." || s === ".")) continue;
    const hadTrailingStarstar = segments.length > 1 && segments[segments.length - 1] === "**";
    if (hadTrailingStarstar) segments = segments.slice(0, -1);
    if (segments.filter((s) => s === "**").length > 1) continue;
    const isDir = posix.endsWith("/") || hadTrailingStarstar;
    const pattern = segments.join("/") + (isDir ? "/" : "");
    if (pattern && pattern !== "/" && pattern !== "**" && !out.includes(pattern)) out.push(pattern);
  }
  return out;
}
function compileIgnoreMatcher(patterns) {
  const regexes = patterns.map(compileOne).filter((r) => r !== null);
  if (regexes.length === 0) return () => false;
  return (rel) => regexes.some((re) => re.test(rel));
}
function compileOne(pattern) {
  const dir = pattern.endsWith("/");
  const segments = pattern.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  let anyDepth = !pattern.replace(/\/$/, "").includes("/");
  if (segments[0] === "**") {
    anyDepth = true;
    segments.shift();
    if (segments.length === 0) return null;
  }
  const body = segments.map(escapeSegment).join("/");
  if (dir) {
    return new RegExp(anyDepth ? `(?:^|/)${body}/` : `^${body}/`);
  }
  return new RegExp(anyDepth ? `^(?:[^/]+/)*${body}$` : `^${body}$`);
}
function escapeSegment(segment) {
  return segment.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[^/]*");
}

// ../../src/core/remote-instances.ts
init_instance_config();
init_remote_instance();
var log3 = createLogger("remote-instances");
function remoteInstancesPath(home) {
  return join8(home, "remote-instances.json");
}
function createRemoteInstancesStore(path, opts = {}) {
  let instances = [];
  function load() {
    if (!existsSync5(path)) return;
    try {
      const raw = JSON.parse(readFileSync5(path, "utf-8"));
      if (!Array.isArray(raw.instances)) return;
      instances = raw.instances.filter((i) => i && typeof i.id === "string" && typeof i.host === "string" && i.host);
    } catch (err) {
      log3.warn(`failed to load ${path}: ${err.message}`);
    }
  }
  let writeQueued;
  let pending;
  function writeNow() {
    if (!pending) return;
    const snapshot = pending;
    pending = void 0;
    try {
      mkdirSync8(dirname4(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync6(tmp, JSON.stringify({ instances: snapshot }, null, 2), { mode: 384 });
      renameSync3(tmp, path);
    } catch (err) {
      log3.warn(`persist failed: ${err.message}`);
    }
  }
  function persist() {
    pending = instances.map((i) => ({ ...i }));
    if (writeQueued) clearTimeout(writeQueued);
    writeQueued = setTimeout(() => {
      writeQueued = void 0;
      writeNow();
    }, 100);
    writeQueued.unref?.();
    if (opts.flushOnExit !== false && !exitHooked) {
      exitHooked = true;
      process.on("exit", writeNow);
    }
  }
  let exitHooked = false;
  function normalize(i) {
    const sshAuth = i.sshAuth === "password" ? "password" : void 0;
    const sshPassword = sshAuth === "password" && i.sshPassword ? String(i.sshPassword) : void 0;
    return {
      ...i,
      name: i.name?.trim() || void 0,
      user: i.user?.trim() || void 0,
      // The quick-pick identity: trim, and empty clears (an empty string in
      // the patch contract means "restore the default identity" — storing it
      // as absent keeps the record file clean and the dial args honest).
      sshKeyPath: i.sshKeyPath?.trim() || void 0,
      sshAlias: i.sshAlias?.trim() || void 0,
      sshAuth,
      sshPassword,
      port: i.port > 0 ? i.port : 22,
      instancePort: i.instancePort > 0 ? i.instancePort : DEFAULT_INSTANCE_PORT,
      localPort: i.localPort > 0 ? i.localPort : DEFAULT_LOCAL_PORT,
      appVersion: i.appVersion?.trim() || DEFAULT_APP_VERSION,
      enabled: i.enabled ?? true,
      provision: i.provision === "reuse" ? "reuse" : void 0,
      // The egress policy is a closed set: an unrecognized value equals unset
      // (= auto, decided by probing) — a misspelled value must never silently
      // become "always via the control side".
      egress: i.egress === "relay" || i.egress === "direct" ? i.egress : void 0,
      // The same closed-set discipline on the bind surface: unrecognized =
      // unset = loopback. `lan` is an explicit opt-in (exposing the peer on the
      // LAN) — a misspelled value must never silently turn it on.
      bind: i.bind === "lan" ? "lan" : void 0,
      // Per-peer provider URL rewrites — only non-empty strings survive, so
      // a half-filled form cannot write `baseURL: undefined` into the peer.
      providerBaseUrl: (() => {
        const src = i.providerBaseUrl;
        if (!src || typeof src !== "object") return void 0;
        const out = {};
        for (const [provider, url] of Object.entries(src)) {
          const key = provider.trim();
          const value = typeof url === "string" ? url.trim() : "";
          if (key && value) out[key] = value;
        }
        return Object.keys(out).length > 0 ? out : void 0;
      })(),
      reconnect: i.reconnect ?? RECONNECT_DEFAULTS.reconnect,
      restoreOnStart: i.restoreOnStart ?? RECONNECT_DEFAULTS.restoreOnStart,
      replayQueued: i.replayQueued ?? RECONNECT_DEFAULTS.replayQueued,
      // undefined → the default seed; [] is a user's explicit clear and must be
      // preserved as-is.
      ignorePaths: sanitizeIgnorePaths(i.ignorePaths ?? DEFAULT_IGNORE_PATHS),
      // The per-entry sync scope: closed-set discipline — unknown entry names
      // and unknown direction values are dropped here, and an empty/garbage
      // scope reads back as undefined (= every entry participates, the
      // behavior before the field existed).
      syncScope: sanitizeSyncScope(i.syncScope),
      proxy: {
        enabled: i.proxy?.enabled ?? PROXY_DEFAULTS.enabled,
        localPort: i.proxy?.localPort && i.proxy.localPort > 0 ? i.proxy.localPort : PROXY_DEFAULTS.localPort,
        remotePort: i.proxy?.remotePort && i.proxy.remotePort > 0 ? i.proxy.remotePort : PROXY_DEFAULTS.remotePort,
        allow: Array.isArray(i.proxy?.allow) ? [...new Set(i.proxy.allow.map((a) => String(a).trim().toLowerCase()).filter(Boolean))] : []
      }
    };
  }
  load();
  return {
    list: () => instances.map((i) => ({ ...i })),
    reload() {
      if (!pending) load();
    },
    flush() {
      if (writeQueued) {
        clearTimeout(writeQueued);
        writeQueued = void 0;
      }
      writeNow();
    },
    get: (id) => {
      const i = instances.find((x) => x.id === id);
      return i ? { ...i } : void 0;
    },
    upsert(instance) {
      const id = instance.id?.trim() || instanceIdFor(instance);
      const existing = instances.find((x) => x.id === id);
      if (existing) {
        Object.assign(existing, instance, { id });
        Object.assign(existing, normalize(existing));
        existing.uiPassword ??= generateSecret();
        persist();
        return { ...existing };
      }
      const fresh = normalize({
        id,
        host: instance.host,
        port: instance.port ?? 22,
        user: instance.user,
        sshAuth: instance.sshAuth,
        sshPassword: instance.sshPassword,
        // The quick-pick identity (0.27.3): a new record created from the
        // panel's add form carries the picked key path / config alias — the
        // whitelist below previously dropped both, so a fresh "alias" record
        // silently dialed the default key (the fields must ride the same
        // path the patch flow already persists through normalize).
        sshKeyPath: instance.sshKeyPath,
        sshAlias: instance.sshAlias,
        name: instance.name,
        instancePort: instance.instancePort ?? DEFAULT_INSTANCE_PORT,
        localPort: instance.localPort ?? DEFAULT_LOCAL_PORT,
        uiPassword: instance.uiPassword || generateSecret(),
        enginePath: instance.enginePath,
        engineVersion: instance.engineVersion,
        appVersion: instance.appVersion ?? DEFAULT_APP_VERSION,
        enabled: instance.enabled ?? true,
        provision: instance.provision,
        egress: instance.egress,
        bind: instance.bind,
        providerBaseUrl: instance.providerBaseUrl,
        reconnect: instance.reconnect,
        restoreOnStart: instance.restoreOnStart,
        replayQueued: instance.replayQueued,
        proxy: instance.proxy
      });
      instances.push(fresh);
      persist();
      return { ...fresh };
    },
    update(id, patch) {
      const i = instances.find((x) => x.id === id);
      if (!i) return void 0;
      Object.assign(i, patch);
      Object.assign(i, normalize(i));
      persist();
      return { ...i };
    },
    remove(id) {
      const idx = instances.findIndex((x) => x.id === id);
      if (idx === -1) return false;
      instances.splice(idx, 1);
      persist();
      return true;
    }
  };
}

// ../../src/core/ssh-identities.ts
import { execFile } from "node:child_process";
import { readFileSync as readFileSync6, readdirSync as readdirSync3, statSync as statSync5 } from "node:fs";
import { join as join9 } from "node:path";
var NON_KEY = /(^|\.)(pub|bak|old)$|^(known_hosts|authorized_keys|config)/;
function enumerateSshIdentities(home) {
  const sshDir = join9(home, ".ssh");
  const candidates = [];
  let dirEntries = [];
  try {
    dirEntries = readdirSync3(sshDir, { withFileTypes: true }).map((e) => ({ name: e.name, isFile: e.isFile() }));
  } catch {
    return { candidates, error: `cannot read ${sshDir} (missing or unreadable)` };
  }
  for (const entry of dirEntries) {
    if (!entry.isFile || NON_KEY.test(entry.name)) continue;
    const full = join9(sshDir, entry.name);
    try {
      if (!statSync5(full).isFile()) continue;
    } catch {
      continue;
    }
    const hasPub = dirEntries.some((e) => e.isFile && e.name === `${entry.name}.pub`);
    candidates.push({
      kind: "key",
      value: full,
      label: hasPub ? `${entry.name} (has .pub)` : entry.name,
      hasPub
    });
  }
  let configText = "";
  try {
    configText = readFileSync6(join9(sshDir, "config"), "utf-8");
  } catch {
    return { candidates };
  }
  const lines = configText.split(/\r?\n/);
  let active = null;
  for (const raw of lines) {
    if (raw.length > 2e3) continue;
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    const sp = line.search(/\s/);
    const cut = eq !== -1 && (sp === -1 || eq < sp) ? eq : sp;
    if (cut <= 0) continue;
    const keyword = line.slice(0, cut).toLowerCase();
    const value = line.slice(cut + 1).trim();
    if (keyword === "host") {
      const names = value.split(/\s+/).filter(Boolean);
      const literal = names.length > 0 && names.every((n) => !/[*?!]/.test(n)) ? names[0] : void 0;
      active = literal ? { kind: "alias", value: literal, label: `${literal} (alias, brings its own IdentityFile)` } : null;
      if (active) candidates.push(active);
      continue;
    }
    if (keyword === "match") {
      active = null;
      continue;
    }
    if (!active) continue;
    if (keyword === "hostname" && value) active.hostName = value;
    else if (keyword === "port" && value) active.port = parseConfigPort(value);
    else if (keyword === "user" && value) active.user = value;
    else if (keyword === "identityfile" && value) active.identityFile ??= value;
    else if (keyword === "identitiesonly" && value) active.identitiesOnly = /^yes$/i.test(value);
  }
  return { candidates };
}
function parseConfigPort(value) {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return void 0;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : void 0;
}
var SSH_G_TIMEOUT_MS = 1500;
var SSH_G_MAX_BUFFER = 128 * 1024;
function parseSshGOutput(stdout) {
  const out = {};
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sp = line.indexOf(" ");
    if (sp <= 0) continue;
    const key = line.slice(0, sp).toLowerCase();
    const value = line.slice(sp + 1).trim();
    if (key === "hostname" && value) out.host = value;
    else if (key === "user" && value) out.user = value;
    else if (key === "port") {
      const port = parseConfigPort(value);
      if (port !== void 0) out.port = port;
    }
  }
  return out;
}
function sshCommandCandidates(platform, env) {
  if (platform !== "win32") return ["ssh"];
  const windir = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  return [
    "ssh",
    join9(windir, "System32", "OpenSSH", "ssh.exe"),
    join9(programFiles, "OpenSSH", "ssh.exe"),
    join9(programFiles, "Git", "usr", "bin", "ssh.exe")
  ];
}
async function probeSshG(command, args, env) {
  return new Promise((resolve2) => {
    execFile(
      command,
      args,
      { timeout: SSH_G_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: SSH_G_MAX_BUFFER, env, windowsHide: true },
      (err, stdout) => resolve2(err ? null : String(stdout ?? ""))
    );
  });
}
async function resolveSshAlias(home, alias, opts) {
  const trimmed = alias.trim();
  const enumerate = opts?.enumerate ?? enumerateSshIdentities;
  const probe = opts?.probe ?? probeSshG;
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const staticAlias = enumerate(home).candidates.find((c) => c.kind === "alias" && c.value === trimmed);
  const fallback = staticAlias ? {
    host: staticAlias.hostName?.trim() || trimmed,
    port: staticAlias.port,
    user: staticAlias.user?.trim() || void 0
  } : { host: trimmed };
  const configPath = join9(home, ".ssh", "config");
  const args = ["-G", "-F", configPath, "-o", "BatchMode=yes", trimmed];
  const probeEnv = { ...env, SSH_ASKPASS_REQUIRE: "never", DISPLAY: "" };
  for (const command of sshCommandCandidates(platform, env)) {
    let stdout = null;
    try {
      stdout = await probe(command, args, probeEnv);
    } catch {
      stdout = null;
    }
    if (!stdout || !stdout.trim()) continue;
    const g = parseSshGOutput(stdout);
    if (g.host === void 0) continue;
    return { alias: trimmed, source: "ssh-g", host: g.host, port: g.port ?? fallback.port, user: g.user ?? fallback.user };
  }
  return { alias: trimmed, source: "static", host: fallback.host, port: fallback.port, user: fallback.user };
}

// ../../src/core/remote-instance-bridge.ts
init_paths();
init_logger();
init_remote_common();
import { spawn as spawn3 } from "node:child_process";
import { createHash as createHash5 } from "node:crypto";
import net2 from "node:net";
import { isDeepStrictEqual as isDeepStrictEqual2 } from "node:util";
import { copyFileSync as copyFileSync3, existsSync as existsSync8, mkdirSync as mkdirSync10, mkdtempSync, openSync, readFileSync as readFileSync9, rmSync as rmSync6, writeFileSync as writeFileSync8 } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { dirname as dirname5, join as join13 } from "node:path";

// ../../src/core/remote-instance-proxy.ts
init_logger();
import http from "node:http";
import net from "node:net";
var log4 = createLogger("remote-instance-proxy");
function parseConnectTarget(line) {
  const m = /^CONNECT\s+(\[[0-9a-fA-F:.]+\]|[^\s:]+):(\d{1,5})\s+HTTP\/1\.[01]$/i.exec((line ?? "").trim());
  if (!m) return void 0;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
  return { host: m[1].replace(/^\[|\]$/g, ""), port };
}
function parseAbsoluteUrlTarget(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:") return void 0;
    return { host: u.hostname, port: Number(u.port || 80) };
  } catch {
    return void 0;
  }
}
function ipv6Groups(h) {
  if (!h.includes(":")) return void 0;
  const pieces = h.split("::");
  if (pieces.length > 2) return void 0;
  const parsePart = (s) => {
    if (s === "") return [];
    const groups = s.split(":").map((g) => /^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : Number.NaN);
    return groups.some((g) => Number.isNaN(g)) ? void 0 : groups;
  };
  if (pieces.length === 1) {
    const groups = parsePart(h);
    return groups && groups.length === 8 ? groups : void 0;
  }
  const head = parsePart(pieces[0]);
  const tail = parsePart(pieces[1]);
  if (!head || !tail || head.length + tail.length > 7) return void 0;
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
}
function isLocalTarget(host) {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  let canon = h;
  try {
    canon = new URL(`http://${h.includes(":") ? `[${h}]` : h}/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
  }
  if (canon === "localhost" || canon.endsWith(".localhost")) return true;
  const groups = ipv6Groups(canon);
  if (groups) {
    if (groups.every((g) => g === 0)) return true;
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
    const head5 = groups.slice(0, 5).every((g) => g === 0);
    if (head5 && (groups[5] === 65535 || groups[5] === 0)) {
      const v4 = [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255];
      if (v4[0] === 127 || v4.every((o) => o === 0)) return true;
    }
    return false;
  }
  if (/^127\./.test(canon)) return true;
  if (canon === "0.0.0.0") return true;
  return false;
}
function isTargetAllowed(host, allow) {
  const entries = (allow ?? []).map((raw) => raw.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  if (entries.length === 0) return true;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return entries.some((entry) => h === entry || h.endsWith(`.${entry}`));
}
function createInstanceProxy(opts = {}) {
  const host = opts.host ?? "127.0.0.1";
  const connects = [];
  const say = (line) => {
    log4.info(line);
    opts.onLog?.(line);
  };
  const server2 = http.createServer((req, res) => {
    const target = parseAbsoluteUrlTarget(req.url ?? "");
    if (!target) {
      res.writeHead(400, { "content-type": "text/plain" }).end("absolute-form http:// URL required\n");
      return;
    }
    if (!isTargetAllowed(target.host, opts.allow)) {
      say(`refused target ${target.host} (not in the allowlist: ${(opts.allow ?? []).join(", ") || "(empty)"})`);
      res.writeHead(403, { "content-type": "text/plain" }).end("target not in relay allowlist\n");
      return;
    }
    if (!opts.allowLocal && isLocalTarget(target.host)) {
      say(`refused local target ${target.host}:${target.port} (the relay exists for the peer's egress, not as a door into the control side)`);
      res.writeHead(403, { "content-type": "text/plain" }).end("local targets refused\n");
      return;
    }
    connects.push(target);
    opts.onConnect?.(target);
    say(`GET ${target.host}:${target.port}${new URL(req.url).pathname}`);
    const upstream = http.request(
      { host: target.host, port: target.port, method: req.method, path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      }
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream error: ${err.message}
`);
    });
    req.pipe(upstream);
  });
  server2.on("connect", (req, clientSocket, head) => {
    const target = parseConnectTarget(req.url ? `CONNECT ${req.url} HTTP/1.1` : "");
    if (!target) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    if (!isTargetAllowed(target.host, opts.allow)) {
      say(`refused target ${target.host} (not in the allowlist: ${(opts.allow ?? []).join(", ") || "(empty)"})`);
      clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (!opts.allowLocal && isLocalTarget(target.host)) {
      say(`refused local target ${target.host}:${target.port}`);
      clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    connects.push(target);
    opts.onConnect?.(target);
    say(`CONNECT ${target.host}:${target.port}`);
    const upstream = net.connect(target.port, target.host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const drop = (err) => {
      say(`upstream ${target.host}:${target.port} failed: ${err.message}`);
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", drop);
    clientSocket.on("error", () => upstream.destroy());
    clientSocket.on("end", () => upstream.end());
  });
  return new Promise((resolve2, reject) => {
    server2.on("error", reject);
    server2.listen(opts.port ?? 0, host, () => {
      const addr = server2.address();
      if (!addr || typeof addr === "string") {
        server2.close();
        reject(new Error("proxy: no port"));
        return;
      }
      say(`proxy listening on ${host}:${addr.port}`);
      resolve2({
        port: addr.port,
        connects,
        close: () => new Promise((done) => {
          server2.close(() => done());
          server2.closeAllConnections?.();
        })
      });
    });
  });
}

// ../../src/core/remote-instance-bridge.ts
init_remote_instance();
init_remote_instance_push();

// ../../src/core/app-pack-registry.ts
init_remote_common();
init_remote_instance_push();
init_remote_common();
import { existsSync as existsSync6 } from "node:fs";
import { join as join10 } from "node:path";
var PACK_TAG = /^ocrc-openchamber-pack-(\d+\.\d+\.\d+)$/;
var TIERS = ["modern", "legacy-glibc217"];
function packReleaseAssets(version) {
  const out = [];
  for (const tier of TIERS) {
    const tar = appPackName(version, tier);
    const stem = tar.replace(/\.tar\.gz$/, "");
    out.push(tar, `${tar}.sha512`, `${stem}.json`);
  }
  out.push("ocrc-openchamber-pack-manifest.json");
  return out;
}
function parsePackReleases(raw) {
  if (!Array.isArray(raw)) return [];
  const found = [];
  for (const rel of raw) {
    const tag = rel?.tag_name;
    if (typeof tag !== "string") continue;
    const m = PACK_TAG.exec(tag);
    if (!m) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets.map((a) => a?.name).filter((n) => typeof n === "string") : [];
    const need = packReleaseAssets(m[1]);
    if (!need.every((n) => assets.includes(n))) continue;
    found.push({ version: m[1], tag });
  }
  return found.sort((a, b) => compareSemver(a.version, b.version));
}
var engineCache;
async function latestEngineVersion(opts = {}) {
  const now = opts.now?.() ?? Date.now();
  if (!opts.bust && !opts.fetchImpl && engineCache && now - engineCache.at < (opts.ttlMs ?? CACHE_TTL_MS)) return engineCache.value;
  const target = opts.npmTarget ?? "linux-x64";
  const registry = (process.env.OCRC_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, "");
  let value;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${registry}/${encodeURIComponent(`@opencode/cli-${target}`)}`, {
      signal: AbortSignal.timeout(15e3),
      headers: { accept: "application/vnd.npm.install-v1+json, application/json" }
    });
    if (!res.ok) throw new Error(`registry HTTP ${res.status}`);
    const meta = await res.json();
    const latest = meta["dist-tags"]?.latest;
    if (!latest || !/^\d+\.\d+\.\d+/.test(latest)) throw new Error("registry metadata has no usable latest engine");
    value = { ok: true, version: latest.split("-")[0] };
  } catch (err) {
    value = { ok: false, error: err.message };
  }
  if (!opts.fetchImpl) engineCache = { at: now, value };
  return value;
}
function decideEngineTarget(o) {
  const valid = [o.current, o.latest].filter((v) => !!v && /^\d+\.\d+\.\d+$/.test(v));
  if (!valid.length) return void 0;
  return valid.sort(compareSemver)[valid.length - 1];
}
function planUpgradeRun(o) {
  const d = o.decision;
  if (d.action === "refuse") return { kind: "refuse", to: d.to, detail: d.detail ?? "upgrade refused" };
  const engineTo = decideEngineTarget({ current: o.engineCurrent ?? o.enginePin, latest: o.engineLatest });
  const engineBehind = !!engineTo && engineTo !== o.engineCurrent;
  if (d.action === "noop") {
    if (!engineBehind) return { kind: "noop", to: d.to, detail: d.detail ?? `already on this version: ${d.to}` };
    return { kind: "engine-only", to: d.to, engineTo };
  }
  return engineBehind ? { kind: "app+engine", to: d.to, engineTo } : { kind: "app", to: d.to };
}
var cache;
var CACHE_TTL_MS = 6e4;
async function latestPublishedPack(opts = {}) {
  const now = opts.now?.() ?? Date.now();
  if (!opts.bust && !opts.fetchImpl && cache && now - cache.at < (opts.ttlMs ?? CACHE_TTL_MS)) return cache.value;
  const api = (process.env.OCRC_PACK_API_BASE ?? "https://api.github.com/repos/BD7PIL/ocrc").replace(/\/+$/, "");
  let value;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${api}/releases?per_page=100`, {
      signal: AbortSignal.timeout(15e3),
      headers: { accept: "application/vnd.github+json" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const packs = parsePackReleases(await res.json());
    if (!packs.length) throw new Error("no complete ocrc-openchamber-pack release on the channel");
    value = { ok: true, pack: packs[packs.length - 1] };
  } catch (err) {
    value = { ok: false, error: err.message };
  }
  if (!opts.fetchImpl) cache = { at: now, value };
  return value;
}
async function packReleaseAvailable(version, opts = {}) {
  for (const dir of [opts.packDir, process.env.OCRC_PACK_DIR].filter((d) => !!d?.trim())) {
    for (const tier of TIERS) {
      if (existsSync6(join10(dir, appPackName(version, tier)))) return true;
    }
  }
  for (const tier of TIERS) {
    const file = appPackPath(version, tier);
    if (existsSync6(file) && existsSync6(`${file}.sha512`)) return true;
  }
  try {
    const url = appPackManifestUrl(version);
    const res = await (opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(15e3) });
    if (!res.ok) return false;
    const raw = await res.json();
    for (const tier of TIERS) {
      if (parseAppPackManifest(raw, tier)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ../../src/core/remote-instance-bridge.ts
init_instance_config();
init_components();
init_config_merge();

// ../../src/core/openchamber-extensions.ts
import { homedir as homedir4 } from "node:os";
import { readFileSync as readFileSync7 } from "node:fs";
import { join as join11 } from "node:path";
var OCRC_EXTENSION_ID = "ocrc";
function openchamberConfigDir() {
  return join11(homedir4(), ".config", "openchamber");
}
var SAFE_EXTENSION_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function isSafeExtensionId(id) {
  return typeof id === "string" && SAFE_EXTENSION_ID.test(id);
}
function isPlainObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringArray(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
}
function readLocalOpenchamberExtensions(dir) {
  const extensions = [];
  const notes = [];
  const registryPath = join11(dir, "extensions.json");
  let raw;
  try {
    raw = readFileSync7(registryPath, "utf8");
  } catch {
    return { extensions, notes: [`no extensions.json in ${dir}`] };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return { extensions, notes: [`extensions.json is not valid JSON: ${err.message}`] };
  }
  if (!isPlainObject2(doc)) return { extensions, notes: ["extensions.json top level is not an object"] };
  if (!Array.isArray(doc.paths)) return { extensions, notes: ["extensions.json has no paths array"] };
  if (doc.installedIds !== void 0 && !isPlainObject2(doc.installedIds)) {
    return { extensions, notes: ["extensions.json installedIds is not an object"] };
  }
  const installedIds = isPlainObject2(doc.installedIds) ? doc.installedIds : {};
  const capabilityGrants = isPlainObject2(doc.capabilityGrants) ? doc.capabilityGrants : {};
  const sources = isPlainObject2(doc.sources) ? doc.sources : {};
  const seen = /* @__PURE__ */ new Set();
  for (const entry of doc.paths) {
    if (typeof entry !== "string" || entry === "") {
      notes.push("skipping a non-string path in extensions.json");
      continue;
    }
    const rawId = installedIds[entry];
    if (typeof rawId !== "string" || !isSafeExtensionId(rawId)) {
      notes.push(`skipping ${entry}: installed id is missing or unsafe`);
      continue;
    }
    const id = rawId;
    if (seen.has(id)) {
      notes.push(`skipping duplicate extension id ${id}`);
      continue;
    }
    let pkg;
    try {
      pkg = JSON.parse(readFileSync7(join11(entry, "package.json"), "utf8"));
    } catch (err) {
      notes.push(`skipping ${id}: package.json unreadable (${err.message})`);
      continue;
    }
    if (!isPlainObject2(pkg)) {
      notes.push(`skipping ${id}: package.json is not an object`);
      continue;
    }
    const openchamber = pkg.openchamber;
    if (!isPlainObject2(openchamber)) {
      notes.push(`skipping ${id}: package.json has no openchamber section`);
      continue;
    }
    const contributes = isPlainObject2(openchamber.contributes) ? openchamber.contributes : {};
    const panel = isPlainObject2(contributes.panel) ? contributes.panel : {};
    if (typeof panel.id === "string" && panel.id !== id) {
      notes.push(`skipping ${id}: package.json panel id is ${panel.id}`);
      continue;
    }
    const version = typeof pkg.version === "string" ? pkg.version : "";
    if (version.trim() === "") {
      notes.push(`skipping ${id}: package.json has no version`);
      continue;
    }
    const panelName = typeof panel.name === "string" && panel.name.trim() !== "" ? panel.name : void 0;
    const pkgName = typeof pkg.name === "string" && pkg.name.trim() !== "" ? pkg.name : void 0;
    const name = panelName ?? pkgName ?? id;
    const grants = stringArray(capabilityGrants[id]);
    const rawSource = sources[entry];
    const source = typeof rawSource === "string" && rawSource !== "" ? rawSource : "path";
    seen.add(id);
    extensions.push({
      id,
      name,
      version,
      source,
      path: entry,
      grants,
      defaultSelected: id !== OCRC_EXTENSION_ID
    });
  }
  return { extensions, notes };
}
function parseRemoteGuests(json2) {
  let list = [];
  if (Array.isArray(json2)) list = json2;
  else if (isPlainObject2(json2) && Array.isArray(json2.guests)) list = json2.guests;
  const out = [];
  for (const item of list) {
    if (!isPlainObject2(item)) continue;
    if (typeof item.id !== "string" || item.id === "") continue;
    const guest = { id: item.id };
    if (typeof item.name === "string") guest.name = item.name;
    if (typeof item.version === "string") guest.version = item.version;
    if (typeof item.path === "string") guest.path = item.path;
    if (typeof item.enabled === "boolean") guest.enabled = item.enabled;
    const caps = isPlainObject2(item.capabilities) ? item.capabilities : {};
    guest.capabilities = {
      requested: stringArray(caps.requested),
      granted: stringArray(caps.granted)
    };
    out.push(guest);
  }
  return out;
}
function compareExtensionState(local, remote) {
  if (!remote) return "absent";
  return remote.version === local.version ? "installed" : "differs";
}
function buildExtensionListEntries(local, remote) {
  if (remote === null) {
    return local.map((ext) => ({
      ...ext,
      remoteGrants: [],
      disabled: false,
      state: "unknown"
    }));
  }
  const byId = new Map(remote.map((guest) => [guest.id, guest]));
  return local.map((ext) => {
    const guest = byId.get(ext.id);
    const entry = {
      ...ext,
      ...guest ? { remote: guest } : {},
      remoteGrants: [...guest?.capabilities?.granted ?? []],
      disabled: guest?.enabled === false,
      state: compareExtensionState(ext, guest)
    };
    return entry;
  });
}
function assertPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid instance port: ${String(port)}`);
  return String(port);
}
function assertBase64(value, what) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error(`${what} is not base64`);
  return value;
}
var SAFE_TAG = /^[A-Za-z0-9._:-]{1,128}$/;
var SAFE_URL_PATH = /^\/[A-Za-z0-9._~%/:-]*$/;
function buildGuestListScript(o) {
  const port = assertPort(o.port);
  const loginB64 = assertBase64(o.loginB64, "loginB64");
  return [
    "C=$(mktemp); B=$(mktemp); O=$(mktemp)",
    `trap 'rm -f "$C" "$B" "$O"' EXIT`,
    `printf '%s' '${loginB64}' | base64 -d > "$B"`,
    `LCODE=$(curl -sS -o "$O" -w '%{http_code}' -c "$C" -X POST "http://127.0.0.1:${port}/auth/session" -H 'Content-Type: application/json' --data-binary @"$B"); CRC=$?`,
    'if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL login $CRC"; exit 0; fi',
    'echo "OCRC_LOGIN $LCODE"',
    'if [ "$LCODE" = "200" ]; then',
    `  GCODE=$(curl -sS -o "$O" -w '%{http_code}' -b "$C" "http://127.0.0.1:${port}/api/guests"); CRC=$?`,
    '  if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL guests $CRC"; exit 0; fi',
    '  echo "OCRC_GUESTS $GCODE"',
    '  if [ "$GCODE" = "200" ]; then echo OCRC_GUESTS_BEGIN; base64 < "$O"; echo; echo OCRC_GUESTS_END; fi',
    "fi"
  ].join("\n") + "\n";
}
function buildGuestInstallScript(o) {
  const port = assertPort(o.port);
  const loginB64 = assertBase64(o.loginB64, "loginB64");
  const lines = [
    "C=$(mktemp); B=$(mktemp); O=$(mktemp)",
    `trap 'rm -f "$C" "$B" "$O"' EXIT`,
    `printf '%s' '${loginB64}' | base64 -d > "$B"`,
    `LCODE=$(curl -sS -o "$O" -w '%{http_code}' -c "$C" -X POST "http://127.0.0.1:${port}/auth/session" -H 'Content-Type: application/json' --data-binary @"$B"); CRC=$?`,
    'if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL login $CRC"; exit 0; fi',
    'echo "OCRC_LOGIN $LCODE"',
    'if [ "$LCODE" = "200" ]; then'
  ];
  const seenTags = /* @__PURE__ */ new Set();
  for (const step of o.steps) {
    if (!SAFE_TAG.test(step.tag)) throw new Error(`unsafe extension step tag: ${step.tag}`);
    if (seenTags.has(step.tag)) throw new Error(`duplicate extension step tag: ${step.tag}`);
    seenTags.add(step.tag);
    if (step.method !== "POST" && step.method !== "PUT") throw new Error(`unsupported method: ${String(step.method)}`);
    if (!SAFE_URL_PATH.test(step.urlPath) || step.urlPath.includes("..")) throw new Error(`unsafe extension url path: ${step.urlPath}`);
    const bodyB64 = assertBase64(step.bodyB64, `bodyB64 for ${step.tag}`);
    lines.push(
      `  printf '%s' '${bodyB64}' | base64 -d > "$B"`,
      `  CODE=$(curl -sS -o "$O" -w '%{http_code}' -b "$C" -X ${step.method} "http://127.0.0.1:${port}${step.urlPath}" -H 'Content-Type: application/json' --data-binary @"$B"); CRC=$?`,
      `  if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL ${step.tag} $CRC"; else echo "OCRC_RESP ${step.tag} $CODE $(base64 < "$O" | tr -d '\\n')"; fi`
    );
  }
  lines.push(
    `  GCODE=$(curl -sS -o "$O" -w '%{http_code}' -b "$C" "http://127.0.0.1:${port}/api/guests"); CRC=$?`,
    '  if [ "$CRC" != "0" ]; then echo "OCRC_CURL_FAIL guests $CRC"; else echo "OCRC_GUESTS $GCODE"; if [ "$GCODE" = "200" ]; then echo OCRC_GUESTS_BEGIN; base64 < "$O"; echo; echo OCRC_GUESTS_END; fi; fi',
    "fi"
  );
  return lines.join("\n") + "\n";
}
function buildExtensionPushScript(id) {
  if (!isSafeExtensionId(id)) throw new Error(`unsafe extension id: ${String(id)}`);
  return [
    "set -eu",
    `D="$HOME/.ocrc/extensions/${id}"`,
    `S="$HOME/.ocrc/extensions/.${id}.stage.$$"`,
    `O="$HOME/.ocrc/extensions/.${id}.old.$$"`,
    `trap 'rm -rf "$S"' EXIT`,
    'rm -rf "$S" "$O"',
    'mkdir -p "$S"',
    'tar -xzf - -C "$S"',
    'test -f "$S/package.json"',
    'if [ -d "$D" ]; then mv "$D" "$O"; fi',
    'if ! mv "$S" "$D"; then',
    '  if [ -d "$O" ]; then mv "$O" "$D"; echo "restore: $D (previous tree put back)" >&2; fi',
    "  exit 1",
    "fi",
    'rm -rf "$O"',
    "echo OCRC_EXT_PUSHED"
  ].join("\n") + "\n";
}

// ../../src/core/openchamber-prefs.ts
import { isDeepStrictEqual } from "node:util";
var PREFS_CARRY_FILES = ["settings.json", "preferences.json", "routing.json", "plugin-switches.json"];
var PREFS_LAST_GOOD_FILE = "plugin-switches.json.last-good";
var PREFS_REMOTE_FILES = [
  "settings.json",
  "preferences.json",
  "routing.json",
  "plugin-switches.json",
  PREFS_LAST_GOOD_FILE
];
var SETTINGS_BLOCKED_KEYS = [
  "desktopUiPassword",
  "managedRemoteTunnelToken",
  "managedRemoteTunnelPresetTokens",
  "desktopLocalClientToken",
  "privateRelay",
  "ghCliActive",
  "ghCliDisabled",
  "ghCliLogin",
  "lastDirectory",
  "homeDirectory",
  "projects",
  "activeProjectId",
  "pinnedDirectories",
  "securityScopedBookmarks",
  "opencodeBinary",
  "useGlobalOpenCodeService",
  "skillCatalogs",
  "defaultGitIdentityId",
  "outboundProxyUrl",
  "terminalShell",
  "terminalLoginShells",
  "isolatedSpacesSshHost",
  "openInAppId",
  "nodeProjectsRoot",
  "machinePreviewDomain",
  "managedLocalTunnelConfigPath",
  "githubClientId",
  "githubScopes",
  "openCodeUpdateToastDismissedVersion",
  "autoDeleteLastRunAt",
  "autoDeleteEnabled",
  "autoDeleteAfterDays",
  "mobileKeyboardMode",
  "inputBarOffset"
];
var SETTINGS_BLOCKED_PREFIXES = [
  "desktop",
  "auth",
  "tunnel",
  "managedRemoteTunnel",
  "stt",
  "sessionRetention"
];
var SETTINGS_DEVICE_LOCAL_KEYS = [
  "theme",
  "isSidebarOpen",
  "sidebarFoldedForExpandedZone",
  "sidebarWidth",
  "contextPanelByDirectory",
  "contextZoneSizes",
  "contextZoneExpandedChatSizes",
  "contextRailOrder",
  "contextRailHiddenSurfaces",
  "mobileWorkspaceTabOrder",
  "mobileWorkspaceHiddenTabs",
  "mobileWorkStatusHiddenSections",
  "contextSurfaceZones",
  "sharedContextPanels",
  "contextEditorTreeVisible",
  "contextEditorVisible",
  "contextEditorTreeWidth",
  "gitSidebarWidth",
  "gitShowAllRepositories",
  "workflowsSidebarWidth",
  "lastGitPanelScope",
  "workStatusExpandedSections",
  "messageQueueExpanded",
  "workStatusScrollTop",
  "isSessionSwitcherOpen",
  "sidebarSection",
  "settingsPage",
  "settingsHasOpenedOnce",
  "settingsProjectsSelectedId",
  "settingsRemoteInstancesSelectedId",
  "isSessionCreateDialogOpen",
  "autoDeleteLastRunAt",
  "messageLimit",
  "walkthroughTocWidth",
  "diffFileListMode",
  "diffFileTreeWidth",
  "showTerminalQuickKeysOnDesktop",
  "dockBadgeEnabled",
  "alwaysShowScrollbars",
  "mobileKeepScreenAwake",
  "questionsInChat",
  "agentMemoryViewedAt",
  "lastSelectedModelOrigin"
];
var BLOCKED_KEY_SET = new Set(SETTINGS_BLOCKED_KEYS);
var DEVICE_LOCAL_KEY_SET = new Set(SETTINGS_DEVICE_LOCAL_KEYS);
function isCarriedSettingKey(key) {
  if (BLOCKED_KEY_SET.has(key)) return false;
  if (SETTINGS_BLOCKED_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  if (DEVICE_LOCAL_KEY_SET.has(key)) return false;
  return true;
}
function isPlainObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function filterCarriedSettings(doc) {
  if (!isPlainObject3(doc)) return {};
  const out = {};
  for (const [key, value] of Object.entries(doc)) {
    if (isCarriedSettingKey(key)) out[key] = value;
  }
  return out;
}
function mergeSettings(remote, localFiltered) {
  const base = isPlainObject3(remote) ? remote : {};
  const local = filterCarriedSettings(localFiltered);
  return { ...base, ...local };
}
function mergePreferences(remote, local) {
  const base = isPlainObject3(remote) ? remote : {};
  const localDoc = isPlainObject3(local) ? local : {};
  const remoteFields = isPlainObject3(base.fields) ? base.fields : {};
  const localFields = isPlainObject3(localDoc.fields) ? localDoc.fields : {};
  return { ...base, version: 1, fields: { ...remoteFields, ...localFields } };
}
function stripPreferenceUpdatedAt(doc) {
  if (!isPlainObject3(doc)) return {};
  const out = { ...doc };
  if (!isPlainObject3(doc.fields)) {
    out.fields = {};
    return out;
  }
  const fields = {};
  for (const [key, rawField] of Object.entries(doc.fields)) {
    if (!isPlainObject3(rawField)) {
      fields[key] = rawField;
      continue;
    }
    const field = { ...rawField };
    delete field.updatedAt;
    if (isPlainObject3(field.surfaces)) {
      const surfaces = {};
      for (const [surfaceName, rawSurface] of Object.entries(field.surfaces)) {
        if (!isPlainObject3(rawSurface)) {
          surfaces[surfaceName] = rawSurface;
          continue;
        }
        const surface = { ...rawSurface };
        delete surface.updatedAt;
        surfaces[surfaceName] = surface;
      }
      field.surfaces = surfaces;
    }
    fields[key] = field;
  }
  out.fields = fields;
  return out;
}
function deepEqual(a, b) {
  return isDeepStrictEqual(a, b);
}
function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return isPlainObject3(value) ? { ok: true, value } : { ok: false };
  } catch {
    return { ok: false };
  }
}
function parsePreferencesDoc(text) {
  const parsed = parseJsonObject(text);
  if (!parsed.ok) return parsed;
  if (parsed.value.fields !== void 0 && !isPlainObject3(parsed.value.fields)) return { ok: false };
  return parsed;
}
function prefsApplyOrder(files) {
  const wanted = new Set(files);
  const out = [];
  for (const file of PREFS_CARRY_FILES) {
    if (wanted.has(file)) out.push(file);
  }
  if (wanted.has("plugin-switches.json")) out.push(PREFS_LAST_GOOD_FILE);
  return out;
}
function droppedKeysDetail(localObj, remoteObj) {
  const dropped = Object.keys(remoteObj).filter((key) => !(key in localObj)).sort();
  return dropped.length > 0 ? `will be dropped: ${dropped.join(", ")}` : void 0;
}
function planPrefsCarry(input) {
  const plans = [];
  const notes = [];
  const errors = [];
  for (const file of PREFS_CARRY_FILES) {
    const localText = input.local[file];
    const remoteText = input.remote[file];
    const localPresent = typeof localText === "string";
    const remotePresent = typeof remoteText === "string";
    if (input.remoteUnreadable) {
      plans.push({ file, local: localPresent, remote: false, state: "unknown", detail: "remote preference files unreadable" });
      continue;
    }
    if (!localPresent) {
      plans.push({ file, local: false, remote: remotePresent, state: "missing-local" });
      continue;
    }
    const localParsed = file === "preferences.json" ? parsePreferencesDoc(localText) : parseJsonObject(localText);
    if (!localParsed.ok) {
      const message = `control-side ${file} is not valid JSON`;
      errors.push({ file, message });
      plans.push({ file, local: true, remote: remotePresent, state: "unknown", detail: message });
      continue;
    }
    if (!remotePresent) {
      plans.push({ file, local: true, remote: false, state: "new" });
      continue;
    }
    const remoteParsed = file === "preferences.json" ? parsePreferencesDoc(remoteText) : parseJsonObject(remoteText);
    if (!remoteParsed.ok) {
      const message = `remote ${file} is not valid JSON`;
      errors.push({ file, message });
      plans.push({ file, local: true, remote: true, state: "unknown", detail: message });
      continue;
    }
    const localObj = localParsed.value;
    const remoteObj = remoteParsed.value;
    if (file === "settings.json") {
      const filtered = filterCarriedSettings(localObj);
      const merged = mergeSettings(remoteObj, filtered);
      if (deepEqual(merged, remoteObj)) {
        plans.push({ file, local: true, remote: true, state: "same" });
      } else {
        const remoteKeys = Object.keys(remoteObj);
        let changed = 0;
        let added = 0;
        for (const [key, value] of Object.entries(filtered)) {
          if (!(key in remoteObj)) added += 1;
          else if (!deepEqual(value, remoteObj[key])) changed += 1;
        }
        const keptRemote = remoteKeys.filter((key) => !(key in filtered)).length;
        plans.push({
          file,
          local: true,
          remote: true,
          state: "merged",
          detail: `changed ${changed}, added ${added}, keptRemote ${keptRemote}`,
          settings: { changed, added, keptRemote }
        });
      }
      continue;
    }
    if (file === "preferences.json") {
      const merged = mergePreferences(remoteObj, localObj);
      const same2 = deepEqual(stripPreferenceUpdatedAt(merged), stripPreferenceUpdatedAt(remoteObj));
      plans.push({ file, local: true, remote: true, state: same2 ? "same" : "changed" });
      continue;
    }
    if (file === "routing.json") {
      const same2 = deepEqual(localObj, remoteObj);
      const detail = droppedKeysDetail(localObj, remoteObj);
      plans.push({ file, local: true, remote: true, state: same2 ? "same" : "changed", ...detail ? { detail } : {} });
      continue;
    }
    const same = deepEqual(localObj, remoteObj);
    const parts = [];
    const dropped = droppedKeysDetail(localObj, remoteObj);
    if (dropped) parts.push(dropped);
    if (!deepEqual(localObj.disabled, remoteObj.disabled)) {
      const localCount = Array.isArray(localObj.disabled) ? localObj.disabled.length : 0;
      const remoteCount = Array.isArray(remoteObj.disabled) ? remoteObj.disabled.length : 0;
      parts.push(`disabled differs: local state overrides (local ${localCount}, remote ${remoteCount})`);
    }
    plans.push({ file, local: true, remote: true, state: same ? "same" : "changed", ...parts.length > 0 ? { detail: parts.join("; ") } : {} });
  }
  return { plans, notes, errors };
}
function buildPrefsReadScript() {
  const lines = ['D="$HOME/.config/openchamber"'];
  for (const name of PREFS_REMOTE_FILES) {
    lines.push(`if [ -f "$D/${name}" ]; then echo "OCRC_FILE ${name} BEGIN"; base64 < "$D/${name}"; echo; echo "OCRC_FILE ${name} END"; else echo "OCRC_MISSING ${name}"; fi`);
  }
  return lines.join("\n") + "\n";
}
function parsePrefsReadOutput(stdout) {
  const known = new Set(PREFS_REMOTE_FILES);
  const out = {};
  let current;
  let chunks = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (current === void 0) {
      const begin = /^OCRC_FILE (\S+) BEGIN$/.exec(line);
      if (begin && known.has(begin[1])) {
        current = begin[1];
        chunks = [];
        continue;
      }
      const missing = /^OCRC_MISSING (\S+)$/.exec(line);
      if (missing && known.has(missing[1])) {
        delete out[missing[1]];
      }
      continue;
    }
    const end = /^OCRC_FILE (\S+) END$/.exec(line);
    if (end && end[1] === current) {
      out[current] = Buffer.from(chunks.join(""), "base64").toString("utf8");
      current = void 0;
      chunks = [];
      continue;
    }
    if (line !== "") chunks.push(line);
  }
  return out;
}
var SAFE_BACKUP_TAG = /^[A-Za-z0-9._-]+$/;
function buildPrefsApplyScript(o) {
  if (typeof o.backupTag !== "string" || !SAFE_BACKUP_TAG.test(o.backupTag)) throw new Error(`unsafe backup tag: ${String(o.backupTag)}`);
  if (o.applyFiles.length === 0) throw new Error("applyFiles is empty");
  let previousIndex = -1;
  for (const file of o.applyFiles) {
    const index = PREFS_REMOTE_FILES.indexOf(file);
    if (index < 0) throw new Error(`unsupported preference file: ${String(file)}`);
    if (index <= previousIndex) throw new Error(`applyFiles must be in remote order: ${String(file)}`);
    previousIndex = index;
  }
  const list = o.applyFiles.join(" ");
  return [
    "set -eu",
    "umask 077",
    'D="$HOME/.config/openchamber"',
    `B="$HOME/.ocrc/backups/openchamber-prefs/${o.backupTag}"`,
    'S="$D/.ocrc-prefs-sync.$$"',
    `trap 'rm -rf "$S"' EXIT`,
    'mkdir -p "$D" "$B" "$S"',
    'tar -xzf - -C "$S"',
    `for f in ${list}; do`,
    '  if [ -f "$D/$f" ]; then cp -p "$D/$f" "$B/$f"; chmod 600 "$B/$f"; fi',
    "done",
    `for f in ${list}; do`,
    '  if [ -f "$S/$f" ]; then chmod 600 "$S/$f"; mv "$S/$f" "$D/$f"; echo "wrote: $f"; fi',
    "done",
    'echo "backup: $B"',
    'echo "ocrc-prefs: applied"'
  ].join("\n") + "\n";
}

// ../../src/core/remote-instance-bridge.ts
init_ssh_askpass();

// ../../src/core/forward-ownership.ts
init_paths();
import { existsSync as existsSync7, mkdirSync as mkdirSync9, readFileSync as readFileSync8, readdirSync as readdirSync4, rmSync as rmSync5, writeFileSync as writeFileSync7 } from "node:fs";
import { join as join12 } from "node:path";
function forwardMarkerDir(home = ocrcHome()) {
  return join12(home, "forwards");
}
function forwardMarkerPath(instanceId, kind, home = ocrcHome()) {
  const safe = instanceId.replace(/[^A-Za-z0-9._@-]/g, "-").replace(/^\.+/, "_") || "_";
  return join12(forwardMarkerDir(home), `${safe}.${kind}.json`);
}
function isAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
function writeForwardMarker(marker, home = ocrcHome()) {
  try {
    mkdirSync9(forwardMarkerDir(home), { recursive: true });
    writeFileSync7(forwardMarkerPath(marker.instanceId, marker.kind, home), `${JSON.stringify(marker, null, 2)}
`);
  } catch {
  }
}
function clearForwardMarker(instanceId, kind, home = ocrcHome()) {
  try {
    rmSync5(forwardMarkerPath(instanceId, kind, home), { force: true });
  } catch {
  }
}
function readForwardMarker(instanceId, kind, home = ocrcHome()) {
  const path = forwardMarkerPath(instanceId, kind, home);
  if (!existsSync7(path)) return void 0;
  try {
    return JSON.parse(readFileSync8(path, "utf-8"));
  } catch {
    return void 0;
  }
}
function findHolder(instanceId, kind, home = ocrcHome()) {
  const marker = readForwardMarker(instanceId, kind, home);
  if (!marker) return { staleCleared: false };
  if (isAlive(marker.pid)) return { holder: marker, staleCleared: false };
  clearForwardMarker(instanceId, kind, home);
  return { staleCleared: true };
}
function describeHolders(instanceId, home = ocrcHome()) {
  const kinds = ["ui", "relay", "pair"];
  const lines = [];
  for (const kind of kinds) {
    const marker = readForwardMarker(instanceId, kind, home);
    if (!marker) continue;
    const alive = isAlive(marker.pid);
    lines.push(`${kind}: pid ${marker.pid} (${marker.owner}${marker.localPort ? `, local :${marker.localPort}` : ""}${marker.remotePort ? `, remote :${marker.remotePort}` : ""})${alive ? "" : " \u2014 process no longer exists (stale marker)"}`);
  }
  return lines;
}

// ../../src/core/remote-instance-bridge.ts
var log5 = createLogger("remote-instance");
function configDocNote(plan, local, scopeGated = false) {
  if (plan.configChanged) return `; config document merged and written to ${plan.basename}`;
  if (scopeGated) return "; config document not rewritten (outside the default push scope)";
  if (local && local.layers.length === 0) return "";
  return "; config document unchanged (provider and other keys already match the control side on the remote machine; not rewritten)";
}
var EXTERNAL_MONITOR_MS = 2e4;
var LOG_CAP = 200;
var PROVIDER_PROBE_ENDPOINTS = ["/api/config", "/api/provider", "/api/model", "/api/model/default"];
function projectModelDeclaration(raw) {
  if (typeof raw === "string") {
    let s = raw;
    let variant;
    const hi = s.indexOf("#");
    if (hi !== -1) {
      variant = s.slice(hi + 1);
      s = s.slice(0, hi);
    }
    const si = s.indexOf("/");
    if (si <= 0 || si === s.length - 1) return void 0;
    const providerID = s.slice(0, si);
    const modelID = s.slice(si + 1);
    if (!providerID || !modelID || modelID.includes("#")) return void 0;
    return variant ? { providerID, modelID, variant } : { providerID, modelID };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw;
    const providerID = typeof o.providerID === "string" ? o.providerID : "";
    const modelRaw = typeof o.model === "string" ? o.model : "";
    let variant;
    if (typeof o.variant === "string" && o.variant) variant = o.variant;
    if (!providerID || !modelRaw) return void 0;
    let modelID = modelRaw;
    const hi = modelID.indexOf("#");
    if (hi !== -1) {
      if (!variant) variant = modelID.slice(hi + 1) || void 0;
      modelID = modelID.slice(0, hi);
    }
    if (!modelID) return void 0;
    return { providerID, modelID, variant };
  }
  return void 0;
}
function extractProviderExpectation(local) {
  if (local.layerErrors.length > 0) {
    return { state: "refused", providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `control-side config failed to parse (${local.layerErrors.join("; ")}) \u2014 expectation cannot be formalized; definition surface refuses with zero requests` };
  }
  const providerKeys = /* @__PURE__ */ new Set();
  const packageById = {};
  const legacyNpmById = {};
  for (const coll of ["provider", "providers"]) {
    const node = local.effective[coll];
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    for (const [id, entry] of Object.entries(node)) {
      providerKeys.add(id);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const e = entry;
        if (coll === "providers" && typeof e.package === "string" && e.package) packageById[id] = e.package;
        if (typeof e.npm === "string" && e.npm) legacyNpmById[id] = e.npm;
      }
    }
  }
  const rawModel = local.effective.model;
  if (rawModel === void 0 || rawModel === null) {
    if (providerKeys.size === 0) return { state: "n/a", providerKeys: [], packageById: {}, legacyNpmById: {} };
    return { state: "ok", providerKeys: [...providerKeys], packageById, legacyNpmById };
  }
  const projected = projectModelDeclaration(rawModel);
  if (!projected) {
    return { state: "refused", providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `control-side model shape unsupported (${Array.isArray(rawModel) ? "array" : typeof rawModel === "object" ? "object with missing fields" : JSON.stringify(rawModel)}: must be <provider>/<model> or {providerID, model}, segments non-empty) \u2014 expectation cannot be formalized; definition surface refuses with zero requests` };
  }
  const rawStr = `${projected.providerID}/${projected.modelID}${projected.variant ? `#${projected.variant}` : ""}`;
  return { state: "ok", providerKeys: [...providerKeys], packageById, legacyNpmById, model: { raw: rawStr, ...projected } };
}
function classifyProviderVerify(o) {
  const checks = [];
  let state = "verified";
  const probe = o.probe;
  const exp = o.expectation;
  const failPartial = (id, reason) => {
    checks.push({ id, ok: false, reason });
    if (state !== "unknown") state = "partial";
  };
  const unknownBecause = (id, reason) => {
    checks.push({ id, ok: false, reason });
    state = "unknown";
  };
  const note = (id, reason) => {
    checks.push({ id, ok: true, reason });
  };
  const finish = () => {
    const failures = checks.filter((c) => !c.ok);
    const detail = state === "verified" ? "Provider/default-model definitions verified (read back item-by-item from the running engine and matching)" : state === "n/a" ? "control side configures no Provider/default-model \u2014 definition surface is empty, nothing to verify" : state === "refused" ? exp.refusedReason ?? "definition-surface expectation cannot be formalized" : state === "unknown" ? `definition verification evidence unavailable: ${[...failures, ...checks.filter((c) => c.ok && c.reason)].slice(0, 3).map((c) => c.reason ?? c.id).join("; ") || "endpoint responses unusable"}` : `definition verification did not fully pass: ${failures.map((c) => `${c.id} (${c.reason ?? ""})`).join("; ")}`;
    return { state, checks, detail };
  };
  if (exp.state === "refused") {
    state = "refused";
    return finish();
  }
  if (exp.state === "n/a") {
    state = "n/a";
    return finish();
  }
  if (probe.envFail.length > 0) {
    unknownBecause("location", `location envelope missing or mismatched (${probe.envFail.join(", ")}) \u2014 working location cannot be confirmed`);
    return finish();
  }
  if (probe.deadline) {
    unknownBecause("budget", "remote probe budget expired (DEADLINE) \u2014 later requests did not complete");
    return finish();
  }
  const badEndpoint = probe.endpoints.find((e) => PROVIDER_PROBE_ENDPOINTS.includes(e.endpoint));
  if (badEndpoint) {
    const wording = badEndpoint.code === "404" ? "this engine version has no such introspection endpoint" : badEndpoint.code === "503" ? "engine not ready yet (HTTP 503) \u2014 rerun verify-auth later" : `engine endpoint HTTP ${badEndpoint.code}`;
    unknownBecause(`endpoint:${badEndpoint.endpoint}`, `${wording} (${badEndpoint.endpoint})`);
    return finish();
  }
  if (probe.docsBad || probe.docsDone === void 0) {
    unknownBecause("cfgdoc", "/api/config evidence missing or unparseable (including section-count mismatch)");
    return finish();
  }
  if (probe.provBad || probe.provDone === void 0) {
    unknownBecause("providers", "/api/provider evidence missing or unparseable (including section-count mismatch / same-id contradiction)");
    return finish();
  }
  if (probe.modelBad) {
    unknownBecause("model", "/api/model evidence missing, unparseable, or same-model-pair contradiction");
    return finish();
  }
  if (probe.def === void 0) {
    unknownBecause("model", "/api/model/default read-back missing");
    return finish();
  }
  if (probe.truncated !== void 0) {
    unknownBecause("cfgdoc", `${probe.truncated} config documents exceed the 16-document cap; evidence truncated (CFGDOC_TRUNC) \u2014 cannot judge`);
  } else {
    const targetDocs = probe.docs.filter((d) => d.cls === "TARGET_SYNC");
    const modelDecls = targetDocs.filter((d) => d.hasModel);
    const adjudicated = modelDecls.length > 0 ? [...modelDecls].sort((a, b) => a.seq - b.seq).at(-1) : void 0;
    if (exp.model) {
      if (!targetDocs.length) {
        failPartial("cfgdoc", "config documents have no TARGET_SYNC (opencode.json/jsonc) classified line \u2014 declaration evidence missing, not used as evidence");
      } else if (!adjudicated) {
        failPartial("cfgdoc", `TARGET document declares no model \u2014 expectation ${exp.model.raw} has no declaration evidence`);
      } else {
        const adjudicatedPair = adjudicated.model;
        if (adjudicated.modelUnusable || !adjudicatedPair) {
          unknownBecause("cfgdoc", `model declaration in TARGET document ${adjudicated.sha8} is unparseable \u2014 response unparseable \u2192 unknown`);
        } else if (adjudicatedPair !== `${exp.model.providerID}/${exp.model.modelID}`) {
          const others = modelDecls.filter((d) => d !== adjudicated).map((d) => `doc ${d.sha8} declares ${d.model ?? "?"}`);
          failPartial("cfgdoc", `TARGET declaration adjudicated by the last document to ${adjudicatedPair} (doc ${adjudicated.sha8}) \u2260 expected ${exp.model.raw}${others.length ? `; other declarations: ${others.join(", ")}` : ""}`);
        } else {
          const variantNote = adjudicated.variant !== void 0 && adjudicated.variant !== exp.model.variant ? `; declared variant #${adjudicated.variant} \u2260 expected${exp.model.variant ? ` #${exp.model.variant}` : " (none)"}` : "";
          if (variantNote) failPartial("cfgdoc", `TARGET declaration ${adjudicatedPair} matches, but the variant differs${variantNote}`);
          else note("cfgdoc", `TARGET declaration adjudicated by the last document (highest priority) to ${adjudicatedPair} (doc ${adjudicated.sha8}), matching the expectation (${targetDocs.length} TARGET documents)`);
        }
        const adjPair = adjudicated ? adjudicated.model : void 0;
        for (const d of probe.docs) {
          if (d.cls === "TARGET_SYNC" || d.cls === "DIR" || !d.hasModel || d.modelUnusable || !d.model) continue;
          if (d.model !== adjPair) {
            unknownBecause("cfgdoc", `${d.cls === "MANAGED_LAYER" ? "managed layer" : d.cls === "ORIGIN_UNKNOWN" ? "document of unknown origin" : "other loaded document"} ${d.sha8} declares ${d.model}, conflicting with the TARGET adjudication ${adjPair ?? "?"} with unestablishable priority \u2014 cannot judge`);
          }
        }
      }
    } else {
      if (adjudicated) note("cfgdoc", `control side specifies no default model; TARGET document ${adjudicated.sha8} declares ${adjudicated.model ?? "?"} (not a conflict)`);
    }
    const union = new Set(targetDocs.flatMap((d) => d.providerKeys));
    if (targetDocs.some((d) => d.providerKeysUnusable)) {
      unknownBecause("cfgdoc", "TARGET document provider key projection exceeds 4096 bytes (?) \u2014 key list unusable");
    }
    for (const key of exp.providerKeys) {
      if (!union.has(key)) failPartial("cfgdoc", `config document providers union is missing expected key ${key}`);
    }
    if (!checks.some((c) => c.id === "cfgdoc")) note("cfgdoc", `config document providers union matches the expectation (${targetDocs.length} TARGET documents)`);
  }
  for (const key of exp.providerKeys) {
    const row = probe.providers.find((p) => p.id === key);
    if (!row) {
      const warmup = probe.provDelayedReread ? " (still missing after delayed re-read \u2014 engine provider snapshot may not have settled)" : "";
      failPartial(`provider:${key}`, `provider ${key} not in the engine's /api/provider${warmup}`);
      continue;
    }
    const act = row.activation;
    if (act === void 0) {
      note(`provider:${key}`, `provider ${key} lacks activation (annotated, non-blocking)`);
    } else if (act === "?") {
      unknownBecause(`provider:${key}`, `provider ${key} activation unreadable (?) \u2014 cannot judge`);
    } else if (act === "disabled") {
      failPartial(`provider:${key}`, `provider ${key} activation=disabled \u2014 explicit fail`);
    } else if (act === "auto" || act === "enabled") {
      note(`provider:${key}`, `provider ${key} activation=${act}, in the available list (the returned list is the available list)`);
    } else {
      unknownBecause(`provider:${key}`, `provider ${key} activation=${act} is not auto/enabled/disabled \u2014 out of range, cannot judge`);
    }
    const wantPkg = exp.packageById[key];
    const legacyNpm = exp.legacyNpmById[key];
    if (wantPkg !== void 0) {
      if (row.package === "?") unknownBecause(`provider:${key}`, `provider ${key} package unreadable (?) \u2014 cannot judge`);
      else if (row.package === void 0) unknownBecause(`provider:${key}`, `provider ${key} configured package=${wantPkg} but the engine's package is missing`);
      else if (row.package !== wantPkg) failPartial(`provider:${key}`, `provider ${key} package=${row.package} \u2260 configured ${wantPkg}`);
      else note(`provider:${key}`, `provider ${key} package matches the configuration`);
    } else if (legacyNpm !== void 0) {
      unknownBecause(`provider:${key}`, `provider ${key} configured with legacy npm=${legacyNpm} \u2014 legacy package source unverified, stays unknown`);
    } else {
      note(`provider:${key}`, `provider ${key} has no package source configured \u2014 package=${row.package ?? "-"} (annotated, not a failure)`);
    }
  }
  for (const key of exp.providerKeys) {
    if (!o.credentialIds.includes(key)) {
      note(`hook:${key}`, `provider ${key} has no corresponding control-side api credential \u2014 hook not applicable (annotated)`);
      continue;
    }
    const row = probe.providers.find((p) => p.id === key);
    if (row?.integrationID === "?") {
      unknownBecause(`hook:${key}`, `provider ${key} integrationID unusable (?) \u2014 no fallback to entry.id`);
      continue;
    }
    const hookKey = row?.integrationID ?? key;
    if (o.effectiveIds.includes(hookKey)) {
      note(`hook:${key}`, `provider ${key} hook credential ${hookKey} is in this round's effective list`);
    } else {
      failPartial(`hook:${key}`, `provider ${key} hook credential ${hookKey} not in this round's effective list \u2014 rerun sync-auth/verify-auth`);
    }
  }
  if (!exp.model) {
    failPartial("default-model", "default model not compared \u2014 the control side specifies no default model");
  } else {
    const pair = exp.model;
    const row = probe.models.find((mo) => mo.providerID === pair.providerID && mo.modelID === pair.modelID);
    const defPairOk = probe.def !== void 0 && !("missing" in probe.def) && !("unusable" in probe.def) && probe.def.providerID === pair.providerID && probe.def.modelID === pair.modelID;
    if (!row) {
      if (defPairOk && !checks.some((c) => c.id === "cfgdoc" && !c.ok)) {
        failPartial("default-model", `the engine's model snapshot may not have settled \u2014 rerun verify-auth later (expected pair ${pair.raw} still has no row in /api/model${probe.delayedReread ? ", still missing after the delayed re-read" : ""}; both the TARGET declaration and DEF agree)`);
      } else {
        failPartial("default-model", `expected pair ${pair.raw} has no row in the /api/model 200 response`);
      }
    } else if (row.enabled === false) {
      failPartial("default-model", `expected pair ${pair.raw} enabled=false (explicitly disabled)`);
    } else if (row.enabled === "?") {
      unknownBecause("default-model", `enabled of expected pair ${pair.raw} unreadable (?) \u2014 cannot judge`);
    } else if (row.enabled === void 0) {
      unknownBecause("default-model", `expected pair ${pair.raw} lacks the enabled field in the model list \u2014 cannot judge (a DEF hit is not proof)`);
    }
    if (probe.def === void 0) {
      unknownBecause("default-model", "/api/model/default read-back missing");
    } else if ("missing" in probe.def) {
      failPartial("default-model", `the engine has no default model (DEF -) \u2014 inconsistent with expectation ${pair.raw}`);
    } else if ("unusable" in probe.def) {
      unknownBecause("default-model", "DEF field missing; the actual default model cannot be confirmed");
    } else if (probe.def.providerID !== pair.providerID || probe.def.modelID !== pair.modelID) {
      failPartial("default-model", `actual default model DEF ${probe.def.providerID}/${probe.def.modelID} \u2260 expected ${pair.raw}`);
    }
  }
  return finish();
}
var fp12 = (key) => createHash5("sha256").update(key).digest("hex").slice(0, 12);
function indexActiveReadback(creds) {
  const m = /* @__PURE__ */ new Map();
  let unusable = false;
  for (const c of creds) {
    if (c.id === "?") {
      unusable = true;
      continue;
    }
    if (c.active === "?") {
      unusable = true;
      continue;
    }
    if (c.active !== "1") continue;
    if (!c.fp) continue;
    const list = m.get(c.id) ?? [];
    list.push(c.fp);
    m.set(c.id, list);
  }
  return { byId: m, unusable };
}
function judgeBindConsistent(view, instance) {
  if (!view.bind) return { ok: false, reason: "no BIND verdict line from the remote (program did not finish)" };
  if (!view.bind.ok) return { ok: false, reason: BINDING_REASON_TEXT[view.bind.reason ?? ""] ?? `binding failed (${view.bind.reason ?? "unknown reason"})` };
  if (view.locBad || !view.transcript) return { ok: false, reason: "process transcript missing or out of bounds \u2014 evidence chain unusable" };
  const managed = resolveManagedPaths({ appVersion: instance.appVersion, home: view.transcript.home, enginePath: instance.enginePath });
  if (!managed) return { ok: false, reason: BINDING_REASON_TEXT["no-managed-paths"] };
  const local = judgeInstanceBinding(view.transcript, managed);
  if (!local.ok) return { ok: false, reason: BINDING_REASON_TEXT[local.reason] ?? `binding judgment did not pass (${local.reason})` };
  return { ok: true };
}
function classifyAuthSync(o) {
  const ids = Object.keys(o.pushedFp);
  const { byId, unusable } = indexActiveReadback(o.post.credsPost.length > 0 ? o.post.credsPost : o.post.creds);
  const failedById = new Map(o.replies.filter((r) => !r.ok).map((r) => [r.id, r.reason ?? "engine reply error"]));
  const effective = [];
  const failed = [];
  const pending = [];
  const notes = [];
  let ambiguous = false;
  const finishUnknown = () => ({ credentialState: "unknown", effective, failed, pending, notes });
  if (o.post.gen?.post !== true) {
    notes.push("post-submit generation re-check missing or failed \u2014 the result cannot be confirmed");
    return finishUnknown();
  }
  if (o.post.gen?.pre !== true) {
    notes.push("pre-submit generation re-check missing or failed \u2014 the result cannot be confirmed");
    return finishUnknown();
  }
  if (o.post.engine !== "running") {
    notes.push("engine state unavailable after the submit \u2014 cannot confirm");
    return finishUnknown();
  }
  if (o.post.credsParseFail) {
    notes.push("failed to parse the engine /api/credential read-back after the write");
    return finishUnknown();
  }
  if (unusable) {
    notes.push("a read-back row has an unusable integrationID or active flag (?) \u2014 the effective value cannot be confirmed, no fallback");
    return finishUnknown();
  }
  const anyRows = ids.some((id) => (byId.get(id)?.length ?? 0) > 0);
  if (!anyRows && ids.length > 0 && o.replies.some((r) => r.ok)) {
    notes.push("post-write read-back unusable (no active rows) \u2014 the result cannot be confirmed");
    return finishUnknown();
  }
  for (const id of ids) {
    const reason = failedById.get(id);
    if (reason !== void 0) {
      failed.push({ id, reason });
      continue;
    }
    if (!o.replies.some((r) => r.ok && r.id === id)) {
      failed.push({ id, reason: "not in the engine reply's successful-submit list" });
      continue;
    }
    const fps = byId.get(id);
    if (!fps || fps.length === 0) {
      pending.push(id);
      notes.push(`${id}: submit reply OK but no active row in the post-write read-back \u2014 engine-side state pending confirmation`);
      continue;
    }
    if (fps.length > 1) {
      ambiguous = true;
      notes.push(`${id}: the engine holds ${fps.length} active credential rows \u2014 the effective value cannot be confirmed`);
      continue;
    }
    const a = fps[0] === o.pushedFp[id];
    const b = fps[0] === o.controlFp[id];
    if (a && b) effective.push(id);
    else if (!a && b) {
      effective.push(id);
      notes.push(`${id}: the peer already has the current key (another writer took effect); this push was not verified \u2014 no rerun needed`);
    } else if (a && !b) {
      pending.push(id);
      notes.push(`${id}: the peer is still on the first-connect key while the control side has rotated since (${id}) \u2014 rerun sync-auth`);
    } else {
      ambiguous = true;
      notes.push(`${id}: the read-back fingerprint matches neither the submitted payload nor the control side`);
    }
  }
  if (ambiguous) return finishUnknown();
  if (failed.length > 0 || pending.length > 0) {
    return { credentialState: "partial", effective, failed, pending, notes };
  }
  return { credentialState: "verified", effective, failed, pending, notes };
}
function classifyAuthReadback(o) {
  const ids = Object.keys(o.baselineFp);
  const notes = [];
  const failed = [];
  const pending = [];
  const effective = [];
  const unknown = () => ({ credentialState: "unknown", effective, failed, pending, notes });
  if (!o.bindOk) {
    return { credentialState: "unknown", effective: [], failed, pending, notes: [o.bindReason ?? "target binding failed \u2014 cannot confirm"] };
  }
  if (o.view.gen?.bind !== true) {
    notes.push("the generation re-check at bind time is missing \u2014 the evidence chain is incomplete");
    return unknown();
  }
  if (o.view.gen?.post !== true) {
    notes.push("the post-evidence generation re-check is missing or failed \u2014 a process swap cannot be ruled out");
    return unknown();
  }
  if (o.view.engine !== "running") {
    notes.push(o.view.engine === "not-running" ? "the engine is not running \u2014 read-back unusable" : o.view.engine === "no-password" ? "the engine is running but its API password cannot be obtained (externally managed instance)" : "engine state unusable \u2014 the read-back cannot be confirmed");
    return unknown();
  }
  if (o.view.credsParseFail) {
    notes.push("failed to parse the engine /api/credential read-back");
    return unknown();
  }
  const { byId, unusable } = indexActiveReadback(o.view.creds);
  if (unusable) {
    notes.push("a read-back row has an unusable integrationID or active flag (?) \u2014 no fallback, cannot confirm");
    return unknown();
  }
  let ambiguous = false;
  for (const id of ids) {
    const fps = byId.get(id);
    if (!fps || fps.length === 0) {
      pending.push(id);
      notes.push(`${id}: no active credential row in the engine \u2014 rerun sync-auth to fill it in`);
      continue;
    }
    if (fps.length > 1) {
      ambiguous = true;
      notes.push(`${id}: the engine holds ${fps.length} active credential rows \u2014 the effective value cannot be confirmed`);
      continue;
    }
    if (fps[0] === o.baselineFp[id]) effective.push(id);
    else {
      pending.push(id);
      notes.push(`${id}: the read-back fingerprint differs from the baseline \u2014 rerun sync-auth to align`);
    }
  }
  if (ambiguous) return unknown();
  if (pending.length > 0 || failed.length > 0) {
    return { credentialState: "partial", effective, failed, pending, notes };
  }
  return { credentialState: "verified", effective, failed, pending, notes };
}
var EGRESS_TTL_MS = 5 * 6e4;
var COLD_PROBE_COOLDOWN_MS = 5 * 6e4;
var coldProbeAt = /* @__PURE__ */ new Map();
function coldProbeDue(lastAt, now) {
  return now - (lastAt ?? 0) >= COLD_PROBE_COOLDOWN_MS;
}
function proxyConfig(instance) {
  return {
    enabled: instance.proxy?.enabled ?? PROXY_DEFAULTS.enabled,
    localPort: instance.proxy?.localPort && instance.proxy.localPort > 0 ? instance.proxy.localPort : PROXY_DEFAULTS.localPort,
    remotePort: instance.proxy?.remotePort && instance.proxy.remotePort > 0 ? instance.proxy.remotePort : PROXY_DEFAULTS.remotePort,
    allow: instance.proxy?.allow ?? []
  };
}
function isListening(port) {
  return new Promise((resolve2) => {
    const srv = net2.connect(port, "127.0.0.1");
    const done = (v) => {
      srv.destroy();
      resolve2(v);
    };
    srv.once("connect", () => done(true));
    srv.once("error", () => done(false));
    srv.setTimeout(1e3, () => done(false));
  });
}
function cleanSshNoise(text) {
  return (text ?? "").split("\n").map((l) => l.trimEnd()).filter((l) => !/^\*\* WARNING: connection is not using/.test(l)).filter((l) => !/^\*\* This session may be vulnerable/.test(l)).filter((l) => !/^\*\* The server may need to be upgraded/.test(l)).filter((l) => !/^Warning: Permanently added /.test(l)).join("\n");
}
function buildInstanceEnvProbeCommand() {
  return [
    'echo "UNAME=$(uname -s -m 2>/dev/null)"',
    'echo "LDD=$(ldd --version 2>/dev/null | head -1)"',
    'echo "HOME=$HOME"',
    // Feeds the bind=lan address menu: all peer addresses (display only, never
    // auto-selected for the user).
    'echo "IPS=$(hostname -I 2>/dev/null)"'
  ].join("; ");
}
function buildRemoteHealthCommand(appVersion, port) {
  const node = instancePaths(appVersion).node;
  const js = `const h=require('http');const r=h.get({host:'127.0.0.1',port:${port},path:'/health',timeout:3000},s=>{console.log(s.statusCode);process.exit(0)});r.on('error',()=>{console.log('000');process.exit(0)});r.on('timeout',()=>{console.log('000');r.destroy();process.exit(0)})`;
  return `if [ -x ${node} ]; then ${node} -e "${js}"; else echo 000; fi`;
}
function parseEnvProbe(out) {
  const kv = /* @__PURE__ */ new Map();
  for (const line of (out ?? "").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  return {
    uname: kv.get("UNAME") || void 0,
    glibc: parseGlibcVersion(kv.get("LDD")),
    home: kv.get("HOME") || void 0,
    ips: (kv.get("IPS") ?? "").split(/\s+/).map((s) => s.trim()).filter(Boolean)
  };
}
function ownerRoleFor(detachedForwards) {
  return detachedForwards ? "cli" : "service";
}
function instanceUrl(localPort) {
  return `http://127.0.0.1:${localPort}`;
}
function sshFields(instance) {
  return {
    host: instance.host,
    port: instance.port,
    user: instance.user,
    sshAuth: instance.sshAuth,
    sshPassword: instance.sshPassword,
    sshKeyPath: instance.sshKeyPath,
    sshAlias: instance.sshAlias,
    sshKnownHosts: instance.sshKnownHosts
  };
}
function createRemoteInstanceManager(opts) {
  const openchamberDir = opts.localOpenchamberDir ?? openchamberConfigDir();
  const runtimes = /* @__PURE__ */ new Map();
  const detachedForwards = opts.forwards === "detached";
  const externalTunnel = opts.tunnelOwner === "external";
  const forwardLogPath = opts.forwardLogPath ?? join13(opts.home ?? ocrcHome(), "remote-forward.log");
  const passthroughNames = opts.envPassthrough ?? (process.env.OCRC_INSTANCE_ENV ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const passthroughEnv = () => {
    const out = {};
    for (const name of passthroughNames) {
      const value = process.env[name];
      if (value !== void 0 && value !== "") out[name] = value;
    }
    return out;
  };
  const rt = (id) => {
    let r = runtimes.get(id);
    if (!r) {
      r = { state: "unknown", logs: [], forwardAttempts: 0, stopping: false };
      runtimes.set(id, r);
    }
    return r;
  };
  const pushLog = (id, line) => {
    const clean = cleanSshNoise(line).trim();
    if (!clean) return;
    const r = rt(id);
    for (const one of clean.split("\n")) if (one.trim()) r.logs.push(one.trim());
    if (r.logs.length > LOG_CAP) r.logs.splice(0, r.logs.length - LOG_CAP);
  };
  const setState = (id, state, detail) => {
    const r = rt(id);
    r.state = state;
    r.detail = detail;
    r.since = Date.now();
    log5.info(`instance ${id}: ${state}${detail ? ` \u2014 ${detail}` : ""}`);
  };
  const noteLiveApp = (id, app) => {
    if (!app) return;
    rt(id).liveApp = app;
    const prev = opts.store.get(id);
    if (prev) opts.store.update(id, { observed: { ...prev.observed, app, at: Date.now() } });
  };
  const need = (id) => {
    const instance = opts.store.get(id);
    if (!instance) throw new Error(`unknown remote instance ${id}`);
    return instance;
  };
  function instanceIgnore(instance) {
    const patterns = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS];
    return { patterns, matcher: compileIgnoreMatcher(patterns) };
  }
  function applyInstanceIgnore(instance, local, peer) {
    const { patterns, matcher } = instanceIgnore(instance);
    if (patterns.length === 0) return { patterns, filtered: 0 };
    const before = local.files.length + peer.files.length;
    local.files = local.files.filter((f) => !matcher(f.rel));
    peer.files = peer.files.filter((f) => !matcher(f.rel));
    return { patterns, filtered: before - local.files.length - peer.files.length };
  }
  const ssh = (instance, command, timeoutMs = 6e4) => sshRun(instance, command, { timeoutMs });
  const ownerRole = ownerRoleFor(detachedForwards);
  function holderOf(instance, kind) {
    const lookup = findHolder(instance.id, kind, opts.home);
    if (lookup.staleCleared) pushLog(instance.id, `${kind} holder marker was stale (process gone); cleared`);
    return lookup.holder;
  }
  function markForward(instance, kind, child, ports) {
    if (!child.pid) return;
    writeForwardMarker({
      instanceId: instance.id,
      kind,
      pid: child.pid,
      owner: ownerRole,
      localPort: ports.localPort,
      remotePort: ports.remotePort,
      startedAt: Date.now(),
      host: instance.host
    }, opts.home);
  }
  function pipeTarToSsh(instance, dir, script, timeoutMs = 12e4) {
    return pipeTarOverSsh(instance, dir, script, timeoutMs);
  }
  function sshCaptureBinary(instance, script, timeoutMs = 12e4) {
    return new Promise((resolve2) => {
      const run = stdinRunTransport(script, { marker: "OCRC-STDIN-RUN" });
      const child = spawn3("ssh", buildSshExecArgs(instance, run.command), { stdio: ["pipe", "pipe", "pipe"], env: askpassEnv(instance) });
      const chunks = [];
      let stderr = "";
      let settled = false;
      const stdoutBuf = () => Buffer.concat(chunks);
      const done = (r) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve2(r);
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
        }
        done({ code: null, stdoutBuf: stdoutBuf(), stderr: `${stderr}
timeout after ${timeoutMs}ms` });
      }, timeoutMs);
      child.stdout?.on("data", (d) => chunks.push(d));
      child.stderr?.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("error", (err) => done({ code: null, stdoutBuf: stdoutBuf(), stderr: `${stderr}
${err.message}` }));
      child.on("close", (code) => done({ code, stdoutBuf: stdoutBuf(), stderr }));
      child.stdin?.on("error", () => {
      });
      child.stdin?.end(run.payload);
    });
  }
  const lastOutputLine = (text) => {
    const lines = cleanSshNoise(text).trim().split("\n").map((line) => line.trim()).filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1] : void 0;
  };
  async function runStdinScript(instance, script, timeoutMs) {
    const run = stdinRunTransport(script);
    return sshRunWithStdin(instance, run.command, run.payload, { timeoutMs });
  }
  function loginBodyB64(password) {
    return Buffer.from(JSON.stringify({ password }), "utf8").toString("base64");
  }
  function guestTransportFailure(instance, res, curlCode) {
    const stderrLine = lastOutputLine(res.stderr);
    const suffix = stderrLine ? `: ${stderrLine}` : "";
    if (res.code === 127 || /curl:\s*not found/i.test(res.stderr)) {
      return "curl is missing on the remote machine \u2014 extension sync needs it (same as the component installer)";
    }
    if (curlCode !== void 0) {
      return `the remote OpenChamber did not answer on 127.0.0.1:${instance.instancePort} \u2014 is the remote instance running? (curl exit ${curlCode})${suffix}`;
    }
    return void 0;
  }
  function parseGuestBlock(stdout) {
    const match = /OCRC_GUESTS_BEGIN\r?\n([\s\S]*?)\r?\n?OCRC_GUESTS_END/.exec(stdout);
    if (!match) return { ok: false };
    try {
      const b64 = match[1].split(/\r?\n/).map((line) => line.trim()).join("");
      const text = Buffer.from(b64, "base64").toString("utf8");
      return { ok: true, guests: parseRemoteGuests(JSON.parse(text)) };
    } catch {
      return { ok: false };
    }
  }
  async function runGuestList(instance) {
    const port = instance.instancePort;
    const script = buildGuestListScript({ port, loginB64: loginBodyB64(instance.uiPassword ?? "") });
    const res = await runStdinScript(instance, script, 45e3);
    const curlFail = /^OCRC_CURL_FAIL\s+(\S+)\s+(\d+)\s*$/m.exec(res.stdout);
    const transportFailure = guestTransportFailure(instance, res, curlFail ? Number(curlFail[2]) : void 0);
    if (transportFailure) return { ok: false, detail: transportFailure };
    if (res.code !== 0 || res.stdout.trim() === "") {
      const stderrLine = lastOutputLine(res.stderr);
      return {
        ok: false,
        detail: `the remote OpenChamber did not answer on 127.0.0.1:${port} \u2014 is the remote instance running? (curl exit ${res.code ?? "unknown"})${stderrLine ? `: ${stderrLine}` : ""}`
      };
    }
    const loginCode = /^OCRC_LOGIN\s+(\d+)\s*$/m.exec(res.stdout);
    if (!loginCode) return { ok: false, detail: "guest API returned an unexpected document" };
    if (loginCode[1] !== "200") return { ok: false, detail: `login to the remote OpenChamber failed (HTTP ${loginCode[1]})` };
    const guestsCode = /^OCRC_GUESTS\s+(\d+)\s*$/m.exec(res.stdout);
    if (!guestsCode) return { ok: false, detail: "guest API returned an unexpected document" };
    if (guestsCode[1] !== "200") {
      return {
        ok: false,
        detail: guestsCode[1] === "404" ? "the remote OpenChamber may predate the guest extension API (HTTP 404 on /api/guests)" : `guest API read failed (HTTP ${guestsCode[1]})`
      };
    }
    const parsed = parseGuestBlock(res.stdout);
    if (!parsed.ok) return { ok: false, detail: "guest API returned an unexpected document" };
    return { ok: true, guests: parsed.guests };
  }
  async function readRemotePrefs(instance) {
    const res = await runStdinScript(instance, buildPrefsReadScript(), 45e3);
    if (res.code !== 0) {
      const reason = lastOutputLine(res.stderr) ?? `exit ${res.code}`;
      return { ok: false, detail: `failed to read the remote OpenChamber preference files: ${reason}` };
    }
    return { ok: true, files: parsePrefsReadOutput(res.stdout) };
  }
  function readLocalPrefsDir(dir) {
    const files = {};
    for (const file of PREFS_CARRY_FILES) {
      try {
        files[file] = readFileSync9(join13(dir, file), "utf8");
      } catch {
      }
    }
    let lastGood;
    try {
      lastGood = readFileSync9(join13(dir, PREFS_LAST_GOOD_FILE), "utf8");
    } catch {
    }
    return { files, lastGood };
  }
  const isPlainRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  function parsePrefsJson(text, file) {
    try {
      const value = JSON.parse(text);
      if (!isPlainRecord(value)) return { ok: false };
      if (file === "preferences.json" && value.fields !== void 0 && !isPlainRecord(value.fields)) return { ok: false };
      return { ok: true, value };
    } catch {
      return { ok: false };
    }
  }
  function prefsRestoreLine(backup, files) {
    return "restore with: " + files.map((file) => `cp -p ${backup}/${file} ~/.config/openchamber/${file}`).join("; ");
  }
  function prefsDryRunDetail(plans, selected) {
    const byFile = new Map(plans.map((plan) => [plan.file, plan]));
    const parts = selected.map((file) => {
      const plan = byFile.get(file);
      if (!plan) return `${file} unknown`;
      if (plan.state === "merged" && plan.settings) {
        return `${file} merged (changed ${plan.settings.changed}, added ${plan.settings.added}, kept ${plan.settings.keptRemote})`;
      }
      return `${file} ${plan.state}`;
    });
    return `dry run: ${parts.join("; ")}`;
  }
  async function probeEnv(instance) {
    const r = await ssh(instance, buildInstanceEnvProbeCommand(), 25e3);
    if (r.code !== 0) return void 0;
    return parseEnvProbe(r.stdout);
  }
  async function resolveEngine(instance) {
    const candidates = instance.enginePath ? [instance.enginePath] : DEFAULT_ENGINE_CANDIDATES;
    const r = await ssh(instance, buildEngineProbeCommand(candidates), 45e3);
    const parsed = parseEngineProbe(r.stdout);
    const pick = pickV2Engine(parsed);
    if (!pick.ok && instance.enginePath) {
      return {
        ok: false,
        seen: parsed,
        error: `pinned OpenCode version does not meet the requirement (v2 required): ${parsed.map((c) => `${c.path} \u2192 ${c.raw || "(version unknown)"}`).join("; ") || instance.enginePath}`
      };
    }
    return pick;
  }
  async function remoteHealth(instance) {
    const r = await ssh(instance, buildRemoteHealthCommand(instance.appVersion, instance.instancePort), 2e4);
    return (r.stdout ?? "").trim().split("\n").pop()?.trim() || "000";
  }
  async function waitHealthy(instance, timeoutMs = 45e3) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await remoteHealth(instance) === "200") return true;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return false;
  }
  async function startInstance(instance, enginePath, guard = false, healthTimeoutMs = 45e3) {
    const prefix = guard ? buildOfflineGuardExports() : opts.serveEnvPrefix?.(instance) ?? "";
    const eg = await egressFor(instance);
    const relay = eg.relay ? relayProxyUrl(proxyConfig(instance).remotePort) : void 0;
    const script = `${prefix}${buildInstanceServeCommand({
      appVersion: instance.appVersion,
      port: instance.instancePort,
      uiPassword: instance.uiPassword,
      enginePath,
      bind: instance.bind,
      // Inject `off` only when probing confirmed no outbound network and the
      // relay is not in play (relayHostFor pins the criteria); other peers
      // follow the app default, and relay state survives restarts via its own
      // config.
      relayHost: relayHostFor(eg.probe, eg.relay),
      proxy: relay ? { httpProxy: relay, httpsProxy: relay } : void 0,
      extraEnv: passthroughEnv(),
      detached: true
    })}`;
    pushLog(instance.id, `$ instance serve :${instance.instancePort} (engine ${enginePath})`);
    const r = await ssh(instance, script, 6e4);
    if (r.code !== 0) return { ok: false, detail: `failed to start the instance: ${cleanSshNoise(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}`}` };
    if (!await waitHealthy(instance, healthTimeoutMs)) {
      const tail = await tailRemoteLog(instance);
      return { ok: false, detail: `health check did not pass after instance start${tail ? `; remote log tail: ${tail}` : ""}` };
    }
    return { ok: true, detail: `instance is HTTP healthy on :${instance.instancePort} (the credential surface is governed by sync-auth/verify-auth's credentialState)` };
  }
  async function tailRemoteLog(instance) {
    const p = instancePaths(instance.appVersion);
    const r = await ssh(instance, `tail -n 40 ${p.log} 2>/dev/null || true`, 15e3);
    return errorLineFromLog(cleanSshNoise(r.stdout).split("\n"));
  }
  async function probeInstanceProxy(instance) {
    const r = await ssh(instance, buildInstanceProxyProbeCommand(instance.appVersion, instance.instancePort), 25e3);
    if (r.code !== 0 && !r.stdout.trim()) return "unknown";
    return parseInstanceProxyProbe(r.stdout);
  }
  async function stopInstance(instance) {
    const r = await ssh(instance, buildInstanceStopCommand(instance.appVersion, instance.instancePort), 45e3);
    const code = await remoteHealth(instance) === "200";
    if (code) return { ok: false, detail: `instance still responding on :${instance.instancePort} (stop did not take effect)` };
    pushLog(instance.id, `$ instance stop :${instance.instancePort}`);
    return { ok: true, detail: r.stdout.trim().split("\n").pop() || "stopped" };
  }
  async function installComponents(instance, resolution, onLog) {
    const log6 = (line) => {
      pushLog(instance.id, line);
      onLog?.(line);
    };
    for (const note of resolution.notes) log6(note);
    const home = (await ssh(instance, 'printf %s "$HOME"', 2e4)).stdout.trim();
    if (!home) return { ok: false, details: ["could not read the remote machine's $HOME"], plugins: [] };
    const running = await remoteHealth(instance) === "200";
    const details = [];
    const plugins = [];
    let ok = true;
    let extensionInstalled = false;
    for (const derived of resolution.components) {
      const component = derived.prepared;
      log6(`component: installing ${component.manifest.name} ${component.manifest.version}`);
      const result = await installPreparedComponent(instance, component, {
        log: log6,
        uiPassword: instance.uiPassword,
        instancePort: instance.instancePort,
        remoteHome: home,
        instanceRunning: running,
        entryOptions: derived.options
      });
      details.push(...result.details);
      plugins.push(...result.plugins);
      extensionInstalled = extensionInstalled || result.extensionInstalled;
      if (!result.ok) ok = false;
    }
    const entries = [...plugins, ...resolution.syncEntries];
    if (entries.length > 0) {
      const identities = [...new Set(resolution.components.flatMap((c) => componentIdentity(c.prepared.manifest)))];
      const registered = await registerPeerPlugins(instance, entries, {
        readScript: buildPeerConfigReadScript(),
        log: log6,
        identities
      });
      details.push(registered.detail);
      if (!registered.ok) ok = false;
    }
    for (const derived of resolution.components) {
      const component = derived.prepared;
      for (const check of component.manifest.verify ?? []) {
        if (check.kind === "file") {
          if (check.when === "directory" && component.manifest.enginePlugin?.kind !== "directory") continue;
          const path = check.path.replace(/^~\//, "$HOME/");
          const mode = check.mode ? `stat -c %a "$f"` : "echo PRESENT";
          const r = await ssh(instance, `f="${path}"; if [ ! -f "$f" ]; then echo MISSING; else ${mode}; fi`, 3e4);
          const out = r.stdout.trim().split("\n").pop() ?? "";
          if (out === "MISSING") {
            details.push(`verification failed: ${check.path} does not exist`);
            ok = false;
          } else if (check.mode && out.replace(/^0+/, "") !== check.mode.replace(/^0+/, "")) {
            details.push(`verification failed: ${check.path} mode ${out} \u2260 ${check.mode}`);
            ok = false;
          } else {
            details.push(`verification passed: ${check.path}`);
          }
        } else if (check.kind === "engine-plugin-loaded") {
          const dir = `$HOME/.ocrc/components/${component.manifest.name}/package`;
          const r = await ssh(instance, `test -f "${dir}/package.json" && { test -e "${dir}/index.js" || test -e "${dir}/server.js"; } && echo ok`, 3e4);
          if (!/ok/.test(r.stdout)) {
            details.push(`verification failed: plugin tree of ${component.manifest.name} not at ${dir}`);
            ok = false;
          } else {
            details.push(`verification passed: ${component.manifest.name} plugin tree in place`);
          }
        } else if (check.kind === "guest-installed") {
          details.push(extensionInstalled ? `verification passed: extension ${check.id} installed` : `note: installation of extension ${check.id} unconfirmed (does not block instance start)`);
        }
      }
    }
    return { ok, details, plugins };
  }
  async function installComponentsIfRequested(instance, applyOpts) {
    const resolution = await resolveComponentSources({
      components: applyOpts.components,
      componentsFromConfig: applyOpts.componentsFromConfig,
      configDir: opts.localConfigDir
    });
    if (resolution.components.length === 0 && resolution.syncEntries.length === 0 && resolution.notes.length === 0) {
      return void 0;
    }
    return installComponents(instance, resolution, applyOpts.onLog);
  }
  async function componentPluginsFor(instance, resolution) {
    const plugins = [];
    const names = [];
    const specNames = [];
    const notes = [...resolution.notes];
    if (resolution.components.length === 0) return { plugins, names, specNames, notes };
    const home = (await ssh(instance, 'printf %s "$HOME"', 2e4)).stdout.trim();
    if (!home) throw new Error("could not read the remote machine's $HOME");
    const entryFor = (derived2) => {
      const entry = pluginEntryFor(derived2.prepared.manifest, home, "directory");
      if (!entry) return void 0;
      const finalOptions = derived2.prepared.manifest.pluginOptions && derived2.options ? mergeOptionsDeep(derived2.prepared.manifest.pluginOptions, derived2.options) : derived2.prepared.manifest.pluginOptions ?? derived2.options;
      return finalOptions ? { package: entry, options: finalOptions } : entry;
    };
    for (const derived2 of resolution.components.filter((c) => c.explicit)) {
      const entry = entryFor(derived2);
      if (entry) plugins.push(entry);
      names.push(derived2.prepared.manifest.name);
      const spec = derived2.prepared.manifest.enginePlugin ? nameOf(derived2.prepared.manifest.enginePlugin.spec) : null;
      if (spec) specNames.push(spec);
    }
    const derived = resolution.components.filter((c) => !c.explicit);
    if (derived.length > 0) {
      const list = [...new Set(derived.map((c) => c.prepared.manifest.name))];
      const probe = await ssh(
        instance,
        `for n in ${list.map((n) => `'${n.replaceAll(`'`, `'\\''`)}'`).join(" ")}; do if [ -f "$HOME/.ocrc/components/$n/package/package.json" ]; then echo "$n"; fi; done`,
        3e4
      );
      const present = new Set(probe.stdout.trim().split("\n").filter(Boolean));
      for (const item of derived) {
        const name = item.prepared.manifest.name;
        if (present.has(name)) {
          const entry = entryFor(item);
          if (entry) plugins.push(entry);
          names.push(name);
          const spec = item.prepared.manifest.enginePlugin ? nameOf(item.prepared.manifest.enginePlugin.spec) : null;
          if (spec) specNames.push(spec);
        } else if (item.sourceKind === "npm") {
          notes.push(`component \`${name}\` not installed on the remote machine: keeping the npm string \`${item.raw}\` for the remote engine to install itself; for offline carry run \`apply --with-components\``);
        } else {
          notes.push(`component \`${name}\` not installed on the remote machine (no ~/.ocrc/components/${name}/package there): no entry written this time; for offline carry run \`apply --with-components\``);
        }
      }
    }
    return { plugins, names, specNames, notes };
  }
  const proxies = /* @__PURE__ */ new Map();
  async function egressFor(instance) {
    const r = rt(instance.id);
    if (r.egress && Date.now() - r.egress.at < EGRESS_TTL_MS) return r.egress;
    const mode = instance.egress;
    let probe;
    if (mode !== "relay" && mode !== "direct") {
      const out = await ssh(instance, buildEgressProbeCommand({ appVersion: instance.appVersion }), 3e4);
      probe = parseEgressProbe(out.stdout);
    }
    const decision = resolveEgressPolicy({ mode, relayAllowed: proxyConfig(instance).enabled, probe });
    r.egress = { ...decision, probe, at: Date.now() };
    pushLog(instance.id, `network mode: ${decision.relay ? "via the control side's relay" : "direct"} (${decision.reason})`);
    return r.egress;
  }
  function egressView(instance) {
    const mode = instance.egress ?? EGRESS_DEFAULT;
    const cached = rt(instance.id).egress;
    if (instance.enabled === false) return { mode, relay: false, reason: "instance disabled \u2014 not probing", cached: false };
    if (!cached) return { mode, relay: false, reason: "not probed yet (a check or start will decide it)", cached: false };
    return { mode, relay: cached.relay, reason: cached.reason, probe: cached.probe, cached: true };
  }
  async function authSyncFor(instance, probeOpts = {}) {
    const r = rt(instance.id);
    if (!probeOpts.bust && r.authSync && Date.now() - r.authSync.at < EGRESS_TTL_MS) return r.authSync;
    const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
    let localLines;
    if (local.authPresent) {
      const raw = readFileSync9(local.authPath, "utf8");
      try {
        localLines = enginePushEntries(raw).providers.map((p) => ({ id: p.id, fp: createHash5("sha256").update(p.key).digest("hex").slice(0, 12) }));
      } catch {
      }
    }
    let verdict;
    if (!localLines) {
      verdict = { sync: "unknown", reason: `no usable auth.json on this machine (${local.authPath}) \u2014 log in to the provider locally first` };
    } else {
      try {
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: "creds",
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: false
        });
        const out = await sshRunWithStdin(instance, run.command, run.payload, { timeoutMs: 45e3 });
        const view = parseAuthSyncRun(out.stdout);
        verdict = decideAuthSyncV2({
          local: localLines,
          probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail }
        });
      } catch (err) {
        verdict = { sync: "unknown", reason: `probe failed (connecting to the remote machine: ${err.message})` };
      }
    }
    const value = { ...verdict, at: Date.now() };
    r.authSync = value;
    const live = opts.store.get(instance.id) ?? instance;
    opts.store.update(instance.id, {
      observed: { ...live.observed, auth: { sync: value.sync, at: value.at } }
    });
    if (value.sync === "drift") pushLog(instance.id, `credentials differ: ${value.reason ?? "engine credentials differ from the control side"} (sync-auth can align them)`);
    return value;
  }
  function authView(instance) {
    return rt(instance.id).authSync ?? instance.observed?.auth;
  }
  async function ensureProxy(instance) {
    const cfg = proxyConfig(instance);
    if (!cfg.enabled) return "off";
    if (!(await egressFor(instance)).relay) return "off";
    if (proxies.has(cfg.localPort)) return "in-process";
    if (await isListening(cfg.localPort)) {
      pushLog(instance.id, `egress relay already listening on :${cfg.localPort} (external process; reusing it)`);
      return "external";
    }
    try {
      const proxy = await createInstanceProxy({
        port: cfg.localPort,
        allow: cfg.allow,
        onLog: (line) => pushLog(instance.id, `relay: ${line}`)
      });
      proxies.set(cfg.localPort, proxy);
      pushLog(instance.id, `egress relay started on 127.0.0.1:${cfg.localPort} (the remote machine reaches it via ssh -R 127.0.0.1:${cfg.remotePort})`);
      return "in-process";
    } catch (err) {
      pushLog(instance.id, `egress relay failed to start: ${err.message}`);
      return "off";
    }
  }
  function stopForward(id) {
    const r = rt(id);
    if (r.forwardTimer) {
      clearTimeout(r.forwardTimer);
      r.forwardTimer = void 0;
    }
    const child = r.forward;
    r.forward = void 0;
    r.forwardPid = void 0;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
      }
    }
    clearForwardMarker(id, "ui", opts.home);
    clearForwardMarker(id, "relay", opts.home);
  }
  function stopPairForward(id) {
    const child = rt(id).pairForward;
    rt(id).pairForward = void 0;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
      }
    }
    clearForwardMarker(id, "pair", opts.home);
  }
  function startExternalMonitor(id) {
    if (!externalTunnel) return;
    const r = rt(id);
    if (r.monitorTimer) return;
    const tick = async () => {
      const here = rt(id);
      if (here.stopping) return;
      try {
        opts.store.reload();
      } catch {
      }
      const fresh = opts.store.get(id);
      if (!fresh || fresh.enabled === false) return;
      const health = await remoteHealth(fresh);
      if (health !== "200") {
        if (fresh.reconnect === false) {
          setState(id, "offline", 'remote instance not responding \u2014 "auto reconnect" is off, not restarting automatically');
          return;
        }
        const pick = await resolveEngine(fresh);
        if (!pick.ok) {
          setState(id, "error", engineErrorLine(pick.error));
          return;
        }
        const relay = await ensureProxy(fresh);
        if (relay !== "off") pushLog(id, `egress relay: ${relay}`);
        await ensureExternalRelayAsync(fresh);
        const started = await startInstance(fresh, pick.candidate.path);
        setState(id, started.ok ? "online" : "error", started.ok ? `instance restarted (${instanceUrl(fresh.localPort)})` : started.detail);
        if (started.ok) pushLog(id, started.detail);
        return;
      }
      await ensureExternalRelayAsync(fresh);
      if (here.state !== "online") setState(id, "online", "remote instance HTTP healthy (the forward is held by the desktop app)");
    };
    const timer = setInterval(() => {
      void tick().catch(() => {
      });
    }, EXTERNAL_MONITOR_MS);
    timer.unref?.();
    r.monitorTimer = timer;
  }
  function stopExternalMonitor(id) {
    const r = runtimes.get(id);
    if (r?.monitorTimer) {
      clearInterval(r.monitorTimer);
      r.monitorTimer = void 0;
    }
  }
  async function remoteRelayPresent(instance) {
    const cfg = proxyConfig(instance);
    if (!cfg.enabled) return false;
    const probe = await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, cfg.remotePort), 2e4);
    return probe.stdout.trim().endsWith("open");
  }
  function ensureForward(instance) {
    void ensureForwardAsync(instance);
  }
  async function ensureForwardAsync(instance) {
    if (externalTunnel) return;
    const r = rt(instance.id);
    if (r.forward && r.forward.exitCode === null) return;
    if (r.relayPending) return;
    const uiHolder = holderOf(instance, "ui");
    if (uiHolder) {
      pushLog(instance.id, `local :${uiHolder.localPort ?? instance.localPort} is held by another holder (pid ${uiHolder.pid}, ${uiHolder.owner}) \u2014 this process will not start a -L; treating it as external`);
      setState(instance.id, "online", `forward held by another holder (pid ${uiHolder.pid}, ${uiHolder.owner})`);
      return;
    }
    const cfg = proxyConfig(instance);
    r.relayPending = true;
    let adopted = false;
    try {
      adopted = await remoteRelayPresent(instance);
    } finally {
      r.relayPending = false;
    }
    if (adopted) pushLog(instance.id, `remote ${cfg.remotePort} is already listening \u2014 the main tunnel carries no -R (reusing the existing egress relay)`);
    const reverse = cfg.enabled && !adopted ? { remotePort: cfg.remotePort, localPort: cfg.localPort } : void 0;
    const args = buildForwardArgs({
      ...sshFields(instance),
      localPort: instance.localPort,
      remotePort: instance.instancePort,
      reverse
    });
    pushLog(instance.id, `$ ssh -N -L 127.0.0.1:${instance.localPort}:127.0.0.1:${instance.instancePort}${reverse ? ` -R 127.0.0.1:${reverse.remotePort}:127.0.0.1:${reverse.localPort}` : ""} ${instance.user ? `${instance.user}@` : ""}${instance.host}`);
    const child = detachedForwards ? spawn3("ssh", args, { stdio: ["ignore", "ignore", openSync(forwardLogPath, "a")], detached: true, env: askpassEnv(instance) }) : spawn3("ssh", args, { stdio: ["ignore", "pipe", "pipe"], env: askpassEnv(instance) });
    r.forward = child;
    r.forwardPid = child.pid;
    markForward(instance, "ui", child, { localPort: instance.localPort, remotePort: reverse ? reverse.remotePort : void 0 });
    if (detachedForwards) {
      child.unref();
      pushLog(instance.id, `tunnel started detached (stderr \u2192 ${forwardLogPath}); it stays alive after this process exits`);
      return;
    }
    child.stdout?.on("data", (d) => pushLog(instance.id, d.toString()));
    child.stderr?.on("data", (d) => pushLog(instance.id, d.toString()));
    child.on("error", (err) => {
      pushLog(instance.id, `ssh: ${err.message}`);
      setState(instance.id, "error", `forward process failed to start: ${err.message}`);
    });
    child.on("exit", (code) => {
      const current = rt(instance.id);
      if (current.forward === child) {
        current.forward = void 0;
        current.forwardPid = void 0;
      }
      if (current.stopping) return;
      if (code === 0) {
        setState(instance.id, "offline", "forward exited");
        return;
      }
      try {
        opts.store.reload();
      } catch {
      }
      const fresh = opts.store.get(instance.id);
      if (!fresh?.enabled || fresh.reconnect === false) {
        const why = fresh?.enabled === false ? "the instance is disabled" : "auto reconnect is off";
        setState(instance.id, "offline", `local forward exited (${why}): exit ${code}`);
        return;
      }
      current.forwardAttempts += 1;
      const delay = nextRetryDelay(current.forwardAttempts);
      setState(instance.id, "offline", `forward dropped; reconnecting in ${Math.round(delay / 1e3)}s (attempt ${current.forwardAttempts})`);
      current.forwardTimer = setTimeout(() => {
        current.forwardTimer = void 0;
        const again = opts.store.get(instance.id);
        if (!again || again.enabled === false || again.reconnect === false || current.stopping) return;
        void resumeForward(again);
      }, delay);
      current.forwardTimer.unref?.();
    });
  }
  async function resumeForward(instance) {
    await ensureForwardAsync(instance);
    await new Promise((r) => setTimeout(r, 800));
    const probe = await probeThroughForward(instance);
    if (probe.ok) {
      setState(instance.id, "online", `forward restored (${probe.version})`);
      rt(instance.id).forwardAttempts = 0;
    } else {
      pushLog(instance.id, `liveness probe after reconnect failed: ${probe.error}`);
    }
  }
  async function probeThroughForward(instance) {
    try {
      const res = await fetch(`${instanceUrl(instance.localPort)}/api/version`, { signal: AbortSignal.timeout(5e3) });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const payload = await res.json();
      return judgeInstanceVersion(payload);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  async function freeLocalPort() {
    return await new Promise((resolve2, reject) => {
      const srv = net2.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => port > 0 ? resolve2(port) : reject(new Error("no free loopback port")));
      });
    });
  }
  async function withTempForward(instance, fn) {
    const port = await freeLocalPort();
    const temp = { ...instance, localPort: port };
    const args = buildForwardArgs({
      ...sshFields(instance),
      localPort: port,
      remotePort: instance.instancePort
    });
    const child = spawn3("ssh", args, { stdio: ["ignore", "ignore", "pipe"], env: askpassEnv(instance) });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    const deadline = Date.now() + 8e3;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const detail = cleanSshNoise(stderr).trim() || `exit ${child.exitCode}`;
        const hint = hostKeyFailureHint(instance.host, stderr);
        throw new Error(`temporary forward failed to start: ${detail}${hint ? `
${hint}` : ""}`);
      }
      if (await isListening(port)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!await isListening(port)) {
      try {
        child.kill();
      } catch {
      }
      throw new Error("temporary forward not listening within 8s");
    }
    try {
      return await fn(temp);
    } finally {
      try {
        child.kill();
      } catch {
      }
    }
  }
  async function ensurePairingForwardAsync(instance) {
    if ((await probeThroughForward(instance)).ok) return true;
    const r = rt(instance.id);
    const pairHolder = holderOf(instance, "pair");
    if (pairHolder) pushLog(instance.id, `the pairing -L is held by another holder (pid ${pairHolder.pid}, ${pairHolder.owner}) \u2014 waiting for it, not fighting for the port`);
    if (!pairHolder && !(r.pairForward && r.pairForward.exitCode === null)) {
      const args = buildForwardArgs({
        ...sshFields(instance),
        localPort: instance.localPort,
        remotePort: instance.instancePort
      });
      pushLog(instance.id, `$ ssh -N -L 127.0.0.1:${instance.localPort}:127.0.0.1:${instance.instancePort} ${instance.user ? `${instance.user}@` : ""}${instance.host}`);
      const child = spawn3("ssh", args, { stdio: ["ignore", "ignore", openSync(forwardLogPath, "a")], detached: true, env: askpassEnv(instance) });
      child.unref();
      r.pairForward = child;
      markForward(instance, "pair", child, { localPort: instance.localPort });
    }
    const deadline = Date.now() + 1e4;
    while (Date.now() < deadline) {
      if ((await probeThroughForward(instance)).ok) return true;
      if (r.pairForward && r.pairForward.exitCode !== null) return false;
      await new Promise((res) => setTimeout(res, 250));
    }
    return (await probeThroughForward(instance)).ok;
  }
  async function lanReachable(address, port, timeoutMs = 4e3) {
    return new Promise((resolve2) => {
      const socket = net2.connect({ host: address, port, timeout: timeoutMs });
      const done = (ok) => {
        socket.destroy();
        resolve2(ok);
      };
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => done(false));
    });
  }
  async function ensureLanPort(instance, address, sudoPassword) {
    const port = instance.instancePort;
    if (await lanReachable(address, port)) return { state: "open" };
    const fp = await ssh(instance, buildFirewallProbeCommand(port), 3e4);
    const firewall = parseFirewallProbe(fp.stdout);
    if (firewall.backend === "none") {
      return { state: "closed", firewall, reason: `${address}:${port} unreachable; the remote machine reports no firewalld/ufw \u2014 open ${port}/tcp manually` };
    }
    if (firewall.backend === "unknown") {
      return { state: "closed", firewall, reason: `${address}:${port} unreachable and the firewall backend cannot be determined \u2014 open ${port}/tcp manually` };
    }
    if (firewall.portOpen === "open") {
      return { state: "closed", firewall, reason: `${address}:${port} unreachable, but the remote machine has already opened ${port}/tcp \u2014 check that the instance was restarted with "access scope = LAN"` };
    }
    if (firewall.sudo === "needed" && !sudoPassword) {
      return { state: "needs-sudo", firewall, reason: `${firewall.backend === "firewalld" ? "firewalld" : "ufw"} is blocking ${port}/tcp and the current user has no passwordless sudo` };
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, true, !!sudoPassword);
    const r = sudoPassword ? await sshRunWithStdin(instance, cmd, `${sudoPassword}
`, { timeoutMs: 6e4 }) : await ssh(instance, cmd, 6e4);
    if (!r.stdout.includes("FW_DONE")) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, " ").slice(-200);
      return { state: "closed", firewall, reason: `the command to open ${port}/tcp did not succeed: ${why}` };
    }
    if (await lanReachable(address, port)) return { state: "open", opened: true, firewall };
    return { state: "closed", firewall, reason: `opened ${port}/tcp and reloaded, but ${address}:${port} is still unreachable \u2014 confirm the instance listens on 0.0.0.0 and the route works` };
  }
  async function lanInfo(id) {
    const instance = opts.store.get(id);
    if (!instance) return { ok: false, detail: `no such instance: ${id}` };
    const env = await probeEnv(instance);
    if (!env) return { ok: false, detail: "cannot reach the remote machine; no address list available" };
    const addresses = env.ips ?? [];
    if (!addresses.length) return { ok: true, port: instance.instancePort, bind: instance.bind ?? "loopback", addresses, reachable: {}, detail: "the remote machine reported no addresses (hostname -I is empty)" };
    const reachable = {};
    for (const a of addresses) reachable[a] = await lanReachable(a, instance.instancePort);
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(instance.instancePort), 3e4)).stdout);
    return { ok: true, port: instance.instancePort, bind: instance.bind ?? "loopback", addresses, reachable, firewall };
  }
  async function closeLanPort(instance, sudoPassword) {
    const port = instance.instancePort;
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 3e4)).stdout);
    if (firewall.backend === "none") {
      return { state: "closed", firewall, reason: `the remote machine reports no firewalld/ufw \u2014 there is no ${port}/tcp rule of ours to withdraw` };
    }
    if (firewall.backend === "unknown") {
      return { state: "closed", firewall, reason: `firewall backend cannot be determined \u2014 confirm the ${port}/tcp rule manually` };
    }
    if (firewall.portOpen === "closed") {
      return { state: "closed", firewall, reason: `${port}/tcp was never opened \u2014 nothing to do` };
    }
    if (firewall.sudo === "needed" && !sudoPassword) {
      return { state: "needs-sudo", firewall, reason: `withdrawing the ${port}/tcp rule needs sudo (${firewall.backend}) and the current user has no passwordless sudo` };
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, false, !!sudoPassword);
    const r = sudoPassword ? await sshRunWithStdin(instance, cmd, `${sudoPassword}
`, { timeoutMs: 6e4 }) : await ssh(instance, cmd, 6e4);
    if (!r.stdout.includes("FW_DONE")) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, " ").slice(-200);
      return { state: "failed", firewall, reason: `the command to withdraw ${port}/tcp did not succeed: ${why}` };
    }
    const after = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 3e4)).stdout);
    if (after.portOpen !== "closed") {
      return { state: "failed", firewall: after, reason: `the command reported success, but the re-probe still shows ${port}/tcp as ${after.portOpen} \u2014 confirm manually` };
    }
    return { state: "closed", changed: true, firewall: after };
  }
  async function pairLink(id, linkOpts = {}) {
    const instance = opts.store.get(id);
    if (!instance) return { ok: false, detail: `no such instance: ${id}` };
    const address = linkOpts.address?.trim();
    let serverUrl;
    if (address) {
      if (instance.bind !== "lan") {
        return { ok: false, detail: 'the instance is not in "access scope = LAN" mode \u2014 set bind to lan and restart the instance before LAN address candidates mean anything' };
      }
      if (!isLanAddress(address)) {
        return { ok: false, detail: `invalid address: ${address}` };
      }
      const lan = await ensureLanPort(instance, address, linkOpts.sudoPassword);
      if (lan.state === "needs-sudo") {
        return { ok: false, detail: lan.reason ?? `sudo is required to open ${instance.instancePort}/tcp`, needsSudo: true, backend: lan.firewall?.backend };
      }
      if (lan.state !== "open") {
        return { ok: false, detail: lan.reason ?? `${address}:${instance.instancePort} unreachable \u2014 not minting a link that cannot work` };
      }
      serverUrl = `http://${address}:${instance.instancePort}`;
    }
    const forwarded = await ensurePairingForwardAsync(instance);
    if (!forwarded) {
      return { ok: false, detail: `the local forward 127.0.0.1:${instance.localPort} failed to start or the remote machine is unreachable \u2014 start the instance first (the pairing link requires it to run)` };
    }
    await ensureExternalRelayAsync(instance);
    startExternalMonitor(id);
    const url = instanceUrl(instance.localPort);
    const r = await ssh(instance, buildPairLinkCommand({
      appVersion: instance.appVersion,
      instancePort: instance.instancePort,
      serverUrl: serverUrl ?? url,
      label: instance.name?.trim() || instance.id,
      lan: instance.bind === "lan"
    }), 45e3);
    const link = parsePairLink(r.stdout);
    if (!link) {
      return { ok: false, detail: `the remote machine produced no pairing link: ${(r.stdout + r.stderr).replace(/\s+/g, " ").slice(-200)}` };
    }
    const info = describePairLink(link);
    pushLog(id, serverUrl ? `pairing link generated (direct-connection candidate ${serverUrl})` : `pairing link generated (single-use${info?.expiresAt ? `, expires ${info.expiresAt}` : ""}, ${info?.candidates ?? 0} routes)`);
    return { ok: true, detail: serverUrl ? `pairing link generated \u2014 direct-connection candidate ${serverUrl}; open it in the desktop app or paste it into "import link"` : 'pairing link generated \u2014 open it in the desktop app or paste it into "import link"', link, ...info?.expiresAt ? { expiresAt: info.expiresAt } : {}, url };
  }
  function ensureExternalRelay(instance) {
    void ensureExternalRelayAsync(instance);
  }
  async function ensureExternalRelayAsync(instance) {
    const cfg = proxyConfig(instance);
    if (!cfg.enabled) return;
    if (!(await egressFor(instance)).relay) return;
    const r = rt(instance.id);
    if (r.forward && r.forward.exitCode === null) return;
    const relayHolder = holderOf(instance, "relay");
    if (relayHolder) {
      pushLog(instance.id, `the egress leg is held by another holder (pid ${relayHolder.pid}, ${relayHolder.owner}) \u2014 reusing it, no second -R`);
      return;
    }
    if (r.relayPending) return;
    r.relayPending = true;
    try {
      if (await remoteRelayPresent(instance)) {
        pushLog(instance.id, `remote ${cfg.remotePort} is already listening (egress relay provided by an existing tunnel; reusing)`);
        return;
      }
    } finally {
      r.relayPending = false;
    }
    const args = buildRelayForwardArgs({
      ...sshFields(instance),
      localPort: cfg.localPort,
      remotePort: instance.instancePort,
      reverse: { remotePort: cfg.remotePort, localPort: cfg.localPort }
    });
    pushLog(instance.id, `$ ssh -N -R 127.0.0.1:${cfg.remotePort}:127.0.0.1:${cfg.localPort} ${instance.user ? `${instance.user}@` : ""}${instance.host}`);
    const child = spawn3("ssh", args, { stdio: ["ignore", "pipe", "pipe"], env: askpassEnv(instance) });
    r.forward = child;
    r.forwardPid = child.pid;
    markForward(instance, "relay", child, { localPort: cfg.localPort, remotePort: cfg.remotePort });
    child.stdout?.on("data", (d) => pushLog(instance.id, d.toString()));
    child.stderr?.on("data", (d) => pushLog(instance.id, d.toString()));
    child.on("error", (err) => {
      pushLog(instance.id, `ssh -R: ${err.message}`);
      setState(instance.id, "error", `egress relay failed to start: ${err.message}`);
    });
    child.on("exit", (code) => {
      const current = rt(instance.id);
      if (current.forward === child) {
        current.forward = void 0;
        current.forwardPid = void 0;
      }
      if (current.stopping) return;
      if (code === 0) {
        setState(instance.id, "offline", "egress relay exited");
        return;
      }
      try {
        opts.store.reload();
      } catch {
      }
      const fresh = opts.store.get(instance.id);
      if (!fresh?.enabled || fresh.reconnect === false) {
        const why = fresh?.enabled === false ? "the instance is disabled" : "auto reconnect is off";
        setState(instance.id, "offline", `egress relay exited (${why}): exit ${code}`);
        return;
      }
      current.forwardAttempts += 1;
      const delay = nextRetryDelay(current.forwardAttempts);
      setState(instance.id, "offline", `egress relay dropped; reconnecting in ${Math.round(delay / 1e3)}s (attempt ${current.forwardAttempts})`);
      current.forwardTimer = setTimeout(() => {
        current.forwardTimer = void 0;
        const again = opts.store.get(instance.id);
        if (!again || again.enabled === false || again.reconnect === false || current.stopping) return;
        ensureExternalRelay(again);
      }, delay);
      current.forwardTimer.unref?.();
    });
  }
  async function probeEngineCompat(instance) {
    const base = instanceUrl(instance.localPort);
    try {
      const headers = {};
      if (instance.uiPassword) {
        const login = await fetch(`${base}/auth/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: instance.uiPassword, trustDevice: true }),
          signal: AbortSignal.timeout(8e3)
        });
        const cookie = login.headers.getSetCookie?.()[0] ?? login.headers.get("set-cookie") ?? "";
        if (!login.ok || !cookie) return { ok: false, error: `instance login failed: HTTP ${login.status}` };
        headers.cookie = cookie.split(";")[0];
      }
      const res = await fetch(`${base}/api/opencode/compatibility`, { headers, signal: AbortSignal.timeout(1e4) });
      if (!res.ok) return { ok: false, error: `compatibility endpoint HTTP ${res.status}` };
      return judgeEngineCompat(await res.json());
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  const manager = {
    async plan(id) {
      const instance = need(id);
      const target = `${instance.user ? `${instance.user}@` : ""}${instance.host}:${instance.port}`;
      const actions = [];
      const url = instanceUrl(instance.localPort);
      if (instance.enabled === false) {
        return { id, target, reachable: false, sshError: `the instance is disabled \u2014 run ocrc remote set ${id} --enabled true first, then check`, engineCandidates: [], actions, url };
      }
      setState(id, "checking");
      const env = await probeEnv(instance);
      if (!env) {
        setState(id, "error", "cannot reach the remote machine");
        const how = instance.sshAuth === "password" ? "password login" : "key login with no prompt";
        return { id, target, reachable: false, sshError: `login to ${target} failed (${how})`, engineCandidates: [], actions, url };
      }
      rt(id).inspected = env;
      const engineCmd = await ssh(instance, buildEngineProbeCommand(instance.enginePath ? [instance.enginePath] : DEFAULT_ENGINE_CANDIDATES), 45e3);
      const candidates = parseEngineProbe(engineCmd.stdout);
      const pick = await resolveEngine(instance);
      if (pick.ok) rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version };
      const runtimeProbe = await ssh(instance, buildRuntimeProbeCommand(), 25e3);
      const runtimeRaw = runtimeProbe.stdout.trim().split("\n").pop() ?? "";
      const runtime = runtimeRaw && runtimeRaw !== "MISSING" ? runtimeRaw : void 0;
      rt(id).runtimeVersion = runtime;
      const appProbe = await ssh(instance, buildAppProbeCommand(instance.appVersion), 45e3);
      const appRaw = appProbe.stdout.trim().split("\n").pop() ?? "";
      const app = appRaw && appRaw !== "MISSING" ? appRaw : void 0;
      rt(id).appVersion = app;
      if (app) {
        const termProbe = await ssh(instance, buildTerminalProbeCommand(instance.appVersion), 25e3);
        const terminal = parseTerminalProbe(termProbe.stdout);
        rt(id).terminal = terminal.ok ? { ok: true } : { ok: false, reason: terminal.reason };
      }
      const derivedPin = resolveEnginePinWithSource();
      const recordPin = instance.engineVersion?.trim() || void 0;
      const enginePinNote = recordPin && recordPin !== derivedPin.version ? { pin: derivedPin.version, note: `${enginePinSourceNote(derivedPin.source)}; the previous deployment record ${recordPin} will be superseded and written back` } : { pin: derivedPin.version, note: enginePinSourceNote(derivedPin.source) };
      actions.push(...provisionActions({
        provision: instance.provision,
        runtime,
        app,
        targetAppVersion: instance.appVersion,
        engineOk: pick.ok,
        engineError: pick.ok ? void 0 : pick.error,
        enginePin: enginePinNote.pin,
        engineSourceNote: enginePinNote.note
      }));
      if (!pick.ok) {
        const hint = engineGlibcHintLine(enginePinNote.pin, appPackTierForGlibc(env.glibc));
        if (hint) actions.push(hint);
      }
      const term = rt(id).terminal;
      if (term && term.ok === false) {
        actions.push(`note: the terminal is temporarily unavailable (${term.reason ?? "unknown reason"}) \u2014 the rest of the instance is unaffected`);
      }
      if (pick.ok) {
        actions.push(`start instance: OpenChamber listening on ${instance.bind === "lan" ? "0.0.0.0" : "127.0.0.1"}:${instance.instancePort} (OpenCode ${pick.candidate.path} \u2192 ${pick.candidate.version})`);
      } else if (instance.provision !== "reuse") {
        actions.push(`install OpenCode before starting the instance: opencode ${enginePinNote.pin} (${enginePinNote.note}) \u2192 ~/.ocrc/remote/engine/opencode (any existing v1 on the remote machine is left untouched)`);
      }
      actions.push(`create forward: local 127.0.0.1:${instance.localPort} \u2192 remote machine 127.0.0.1:${instance.instancePort} (open ${url})`);
      if (instance.bind === "lan") {
        const ips = env.ips?.length ? env.ips : [];
        const lanHint = ips.length ? ips.map((ip) => `http://${ip}:${instance.instancePort}`).join(" / ") : `http://<remote machine IP>:${instance.instancePort}`;
        actions.push(`note: the instance binds 0.0.0.0 and is exposed to the LAN at ${lanHint} \u2014 the UI password is the only gate (no TLS); whichever address a link is generated for is the one the firewall opens (port ${instance.instancePort}/tcp)`);
      }
      const egress = await egressFor(instance);
      actions.push(`network mode: ${egress.relay ? "via the control side's relay" : "direct"} (${egress.reason})`);
      const portOut = await ssh(instance, buildPeerPortProbeCommand(instance.appVersion, instance.instancePort), 2e4);
      const peerPort = parsePortProbe(portOut.stdout);
      if (peerPort === "open") actions.push(`note: instance port ${instance.instancePort} is already taken on the remote machine \u2014 pick another instance port, or confirm it is the previous instance (start will reuse it)`);
      if (peerPort === "unknown") actions.push(`instance port ${instance.instancePort}: the remote machine has neither our runtime nor ss/netstat; occupancy cannot be determined (it will be known at start)`);
      const live = await probeThroughForward(instance).catch(() => ({ ok: false, error: "forward not up" }));
      noteLiveApp(id, live.ok ? live.version : void 0);
      const auth = await authSyncFor(instance, { bust: true });
      if (rt(id).state !== "online") setState(id, "offline", "checked (not started)");
      const latest = await latestPublishedPack();
      return {
        id,
        target,
        reachable: true,
        inspected: env,
        runtime,
        app,
        liveApp: live.ok ? live.version : void 0,
        auth,
        latestPack: latest.ok ? { version: latest.pack.version } : { error: latest.error },
        engine: pick.ok ? { path: pick.candidate.path, version: pick.candidate.version } : void 0,
        engineError: pick.ok ? void 0 : pick.error,
        engineCandidates: candidates,
        actions,
        url,
        instancePort: instance.instancePort,
        egress: { mode: instance.egress ?? EGRESS_DEFAULT, relay: egress.relay, reason: egress.reason, probe: egress.probe },
        provision: instance.provision ?? "push",
        bind: instance.bind ?? "loopback",
        tier: appPackTierForGlibc(env.glibc),
        peerPort
      };
    },
    /**
     * Upgrade target = the latest pack published on the release channel (a
     * release with the full asset set of `app-pack.yml`), never a build-time
     * constant — constants rot inside old extensions; the channel does not.
     * `to` pins explicitly. Three honest gates: channel unreadable is said,
     * missing target pack is said, same-version is said; failing any gate
     * writes nothing to the remote machine.
     */
    async upgrade(id, upgradeOpts = {}) {
      const instance = need(id);
      const from = instance.appVersion;
      if (instance.enabled === false) return { ok: false, changed: false, from, to: upgradeOpts.to?.trim() ?? "", detail: `the instance is disabled \u2014 run ocrc remote set ${id} --enabled true first, then upgrade` };
      let run;
      let engineLatest;
      let engineOnlyMode = false;
      if (upgradeOpts.engineOnly === true) {
        if (upgradeOpts.to?.trim()) {
          return { ok: false, changed: false, from, to: "", detail: "engineOnly upgrade cannot be combined with an explicit target version \u2014 writing nothing" };
        }
        if (upgradeOpts.keepOld === true) {
          return { ok: false, changed: false, from, to: from, detail: "engineOnly upgrade cannot be combined with keepOld \u2014 writing nothing" };
        }
        const latest = await latestPublishedPack({ bust: true });
        if (!latest.ok) {
          return { ok: false, changed: false, from, to: from, detail: `cannot verify the channel's latest OpenChamber pack (${latest.error}) \u2014 writing nothing` };
        }
        if (latest.pack.version !== from) {
          return { ok: false, changed: false, from, to: from, detail: `OpenChamber channel latest is ${latest.pack.version}, but this record is pinned to ${from} \u2014 upgrade OpenChamber instead; writing nothing` };
        }
        engineLatest = await latestEngineVersion({ bust: true });
        if (!engineLatest.ok) {
          return { ok: false, changed: false, from, to: from, detail: `cannot read the latest OpenCode version (${engineLatest.error}) \u2014 writing nothing` };
        }
        const decision = decideUpgrade({ from, to: from });
        if (decision.action === "refuse") {
          return { ok: false, changed: false, from, to: decision.to, detail: decision.detail };
        }
        if (!instance.engineVersion) {
          return { ok: false, changed: false, from, to: from, detail: 'remote OpenCode version is not recorded in the store pin \u2014 run "Check updates" or a full upgrade instead; writing nothing' };
        }
        const planned = planUpgradeRun({
          decision,
          engineCurrent: instance.engineVersion,
          enginePin: resolveEnginePin(),
          engineLatest: engineLatest.version
        });
        if (planned.kind === "refuse") {
          return { ok: false, changed: false, from, to: planned.to, detail: planned.detail };
        }
        if (planned.kind === "noop") {
          return {
            ok: false,
            changed: false,
            from,
            to: from,
            detail: `OpenCode is already at channel latest (${engineLatest.version}) per the store pin (${instance.engineVersion}); if the remote machine reports an older version, run "Check updates" to reconcile the record`
          };
        }
        if (planned.kind !== "engine-only") {
          return { ok: false, changed: false, from, to: from, detail: `engineOnly upgrade resolved unexpected kind ${planned.kind} \u2014 writing nothing` };
        }
        engineOnlyMode = true;
        run = planned;
        pushLog(id, `engine-only upgrade: ${instance.engineVersion} \u2192 ${run.engineTo}`);
      } else {
        const explicit = upgradeOpts.to?.trim();
        const latest = explicit ? void 0 : await latestPublishedPack();
        const decision = decideUpgrade({
          from,
          to: explicit,
          latest: latest ? latest.ok ? { version: latest.pack.version } : { error: latest.error } : void 0
        });
        if (decision.action === "refuse") {
          return { ok: false, changed: false, from, to: decision.to, detail: decision.detail };
        }
        engineLatest = await latestEngineVersion();
        const planned = planUpgradeRun({
          decision,
          engineCurrent: instance.engineVersion,
          enginePin: resolveEnginePin(),
          engineLatest: engineLatest.ok ? engineLatest.version : void 0
        });
        if (planned.kind === "refuse" || planned.kind === "noop") {
          return { ok: planned.kind === "noop", changed: false, from, to: planned.to, detail: planned.detail };
        }
        run = planned;
      }
      const to = run.to;
      if (run.kind !== "engine-only" && !await packReleaseAvailable(to)) {
        return { ok: false, changed: false, from, to, detail: `the pack for ${to} is not published yet (ocrc-openchamber-pack-${to} missing or incomplete) \u2014 writing nothing` };
      }
      const wasOnline = rt(id).state === "online" || await remoteHealth(instance).catch(() => "000") === "200";
      if (!engineOnlyMode && (run.kind === "engine-only" || run.kind === "app+engine")) {
        pushLog(id, `engine follows the channel: ${instance.engineVersion ?? "(unset)"} \u2192 ${run.engineTo}${engineLatest.ok ? "" : " (channel probe failed; keeping the effective pin)"}`);
      }
      if (run.kind === "app" || run.kind === "app+engine") {
        pushLog(id, `upgrade: ${from} \u2192 ${to} (old version slots cleaned automatically on success; --keep-old keeps them)`);
        opts.store.update(id, { appVersion: to });
      } else if (!engineOnlyMode) {
        pushLog(id, `OpenChamber is already ${to} \u2014 installing only the engine, not reinstalling the app`);
      }
      const engineTo = "engineTo" in run ? run.engineTo : instance.engineVersion;
      const result = await manager.apply(id, {
        force: false,
        engineVersion: engineTo,
        ...upgradeOpts.onStep ? { onStep: upgradeOpts.onStep } : {},
        ...upgradeOpts.onProgress ? { onProgress: upgradeOpts.onProgress } : {}
      });
      if (!result.ok) return { ...result, changed: false, from, to };
      const sweep = async () => {
        if (run.kind === "engine-only") {
          return "; OpenChamber unchanged (old version slots untouched)";
        }
        if (upgradeOpts.keepOld) {
          pushLog(id, "--keep-old: keeping old version slots (rollback / prune still available)");
          return "; old version slots kept per --keep-old";
        }
        const clean = await manager.prune(id).catch((err) => ({ ok: false, detail: err.message }));
        return clean.ok ? `; sweep: ${clean.detail}` : `; sweep failed (${clean.detail}) \u2014 run ocrc remote prune ${id} manually`;
      };
      if (wasOnline) {
        pushLog(id, "instance was online \u2014 restarting to load the new version");
        await manager.down(id).catch(() => {
        });
        const restarted = await manager.up(id, { healthTimeoutMs: upgradeOpts.healthTimeoutMs });
        if (!restarted.ok) {
          const hint = ` \u2014 health check failed; the old version is still in place: run ocrc remote rollback ${id} to go back to ${from}`;
          return { ok: false, changed: true, from, to, detail: `${result.detail}; restart load: ${restarted.detail}${hint}` };
        }
        const cleanNote2 = await sweep();
        return { ok: true, changed: true, from, to, detail: `${result.detail}; restart load: ${restarted.detail}${cleanNote2}` };
      }
      const cleanNote = await sweep();
      return { ...result, changed: true, from, to, detail: `${result.detail}${cleanNote}` };
    },
    /**
     * The rollback half of "upgrade keeps the old version + a rollback command
     * (mutual exclusion resolved)". The slot mechanism is the status quo (each
     * app version occupies its own `~/.ocrc/remote/openchamber/<version>`
     * directory and upgrade never deletes old ones); this only consumes it:
     * list slots, pick the highest version strictly below the current pin,
     * verify that tree reports its own version, flip the pin back; an instance
     * that was online before the upgrade restarts to load it and runs the
     * health check (the same down→up as upgrade's restart). With no old version
     * or an incomplete slot it fails clearly — **no action** (pin and peer
     * files untouched).
     */
    async rollback(id, rbOpts = {}) {
      const instance = need(id);
      const from = instance.appVersion;
      if (instance.enabled === false) {
        return { ok: false, changed: false, from, detail: `the instance is disabled \u2014 run ocrc remote set ${id} --enabled true first, then roll back` };
      }
      const ls = await ssh(instance, buildListAppSlotsCommand(), 2e4);
      const slots = parseAppSlots(ls.stdout);
      const target = pickRollbackTarget(slots, from);
      if (!target) {
        const detail = `no rollback target: the old version directories the remote machine kept (openchamber/) = ${slots.length ? slots.join(", ") : "(empty)"}, current pin ${from} \u2014 nothing was touched`;
        pushLog(id, detail);
        return { ok: false, changed: false, from, detail };
      }
      const probe = await ssh(instance, buildAppProbeCommand(target), 6e4);
      const probed = (probe.stdout ?? "").trim().split("\n")[0] ?? "";
      if (probed !== target) {
        const detail = `the retained old version directory openchamber/${target} is incomplete (probe ${probed || "MISSING"}) \u2014 nothing was touched; to reinstall run ocrc remote apply <id>`;
        pushLog(id, detail);
        return { ok: false, changed: false, from, detail };
      }
      const wasOnline = rt(id).state === "online" || await remoteHealth(instance).catch(() => "000") === "200";
      opts.store.update(id, { appVersion: target });
      pushLog(id, `rollback: ${from} \u2192 ${target} (old version directory openchamber/${target}; ${from}'s directory kept as-is)`);
      if (!wasOnline) {
        setState(id, "offline", `rolled back to ${target} (instance was not running; not restarted)`);
        return { ok: true, changed: true, from, to: target, detail: `pin returned to ${target} (instance not running, no restart; next up loads ${target})` };
      }
      pushLog(id, "instance was online \u2014 restarting to load the rolled-back version");
      await manager.down(id).catch(() => {
      });
      const restarted = await manager.up(id, { healthTimeoutMs: rbOpts.healthTimeoutMs });
      return {
        ok: restarted.ok,
        changed: true,
        from,
        to: target,
        detail: `rolled back ${from} \u2192 ${target}; restart load: ${restarted.detail}`
      };
    },
    /**
     * The sweep half of the upgrade plan (realizing "only the current version
     * remains"): clears retained old version slots after the upgrade has passed
     * acceptance. Only version-shaped slots (the closed set from
     * `parseAppSlots`) are deleted; the running version itself and its
     * `.ocrc-bak` repair backup are always kept, and unrecognized names are
     * never touched; `--dry-run` only reports, deleting not a single byte.
     */
    async prune(id, pruneOpts = {}) {
      const instance = need(id);
      const ls = await ssh(instance, buildListAppSlotsCommand(), 2e4);
      const slots = parseAppSlots(ls.stdout);
      const victims = pruneVictims(slots, instance.appVersion);
      const kept = slots.filter((s) => !victims.includes(s));
      if (!victims.length) {
        const detail2 = `no old version directories to clear (openchamber/ holds only: ${kept.join(", ") || "nothing"})`;
        pushLog(id, detail2);
        return { ok: true, removed: [], wouldRemove: [], kept, detail: detail2 };
      }
      if (pruneOpts.dryRun) {
        const detail2 = `--dry-run: would delete ${victims.join(", ")}; keeping ${kept.join(", ")} (the running version ${instance.appVersion} is untouched) \u2014 nothing was deleted`;
        pushLog(id, detail2);
        return { ok: true, removed: [], wouldRemove: [...victims], kept, dryRun: true, detail: detail2 };
      }
      const r = await ssh(instance, buildPruneAppSlotsCommand(victims), 6e4);
      if (r.code !== 0) {
        const detail2 = `failed to clear old version directories: ${cleanSshNoise(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}`}`;
        pushLog(id, detail2);
        return { ok: false, removed: [], wouldRemove: [], kept, detail: detail2 };
      }
      const removed = victims.filter((v) => r.stdout.includes(`pruned: ${v}`));
      const detail = `cleared ${removed.join(", ")}; kept ${kept.join(", ")} (running version ${instance.appVersion} untouched)`;
      pushLog(id, detail);
      return { ok: true, removed, wouldRemove: [...removed], kept, detail };
    },
    async apply(id, applyOpts = {}) {
      const instance = need(id);
      if (instance.enabled === false) return { ok: false, detail: `the instance is disabled \u2014 run ocrc remote set ${id} --enabled true first, then install` };
      if (instance.provision === "reuse" && !applyOpts.force) {
        setState(id, "provisioning", "reuse installed: check only, writes nothing to the remote machine");
        applyOpts.onStep?.("runtime", "start");
        const runtime = (await ssh(instance, buildRuntimeProbeCommand(), 25e3)).stdout.trim().split("\n").pop() ?? "MISSING";
        applyOpts.onStep?.("runtime", runtime === "MISSING" ? "failed" : "done");
        applyOpts.onStep?.("app", "start");
        const appRaw = (await ssh(instance, buildAppProbeCommand(instance.appVersion), 45e3)).stdout.trim().split("\n").pop() ?? "";
        applyOpts.onStep?.("app", "done");
        applyOpts.onStep?.("engine", "start");
        const pick = await resolveEngine(instance);
        if (!pick.ok) applyOpts.onStep?.("engine", "failed");
        const detail = `reuse installed: runtime ${runtime === "MISSING" ? "missing" : runtime}; OpenChamber ${appRaw === instance.appVersion ? instance.appVersion : `mismatch (${appRaw || "missing"})`}; OpenCode ${pick.ok ? `${pick.candidate.version} @ ${pick.candidate.path}` : "no acceptable version (a v2 engine is required)"}`;
        pushLog(id, detail);
        if (runtime === "MISSING" || appRaw !== instance.appVersion || !pick.ok) {
          if (appRaw !== instance.appVersion) applyOpts.onStep?.("app", "failed");
          else if (!pick.ok) applyOpts.onStep?.("engine", "failed");
          setState(id, "error", "reuse-installed check did not pass");
          return { ok: false, detail: `${detail} \u2014 reuse-installed writes no bytes; switch to push-install or install ${instance.appVersion} on the remote machine first` };
        }
        applyOpts.onStep?.("engine", "done");
        if (pick.ok) {
          opts.store.update(id, { enginePath: pick.candidate.path, engineVersion: pick.candidate.version });
          rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version };
        }
        setState(id, "offline", "reuse-installed check passed (not started)");
        const components2 = await installComponentsIfRequested(instance, applyOpts);
        if (components2) {
          const full2 = `${detail}; components: ${components2.details.join("; ")}`;
          setState(id, components2.ok ? "offline" : "error", components2.ok ? "reuse check + component install done (not started)" : "component install did not fully pass");
          return { ok: components2.ok, detail: full2 };
        }
        return { ok: true, detail };
      }
      applyOpts.onStep?.("probe", "start");
      const inspected = await probeEnv(instance);
      const tier = applyOpts.tier ?? appPackTierForGlibc(inspected?.glibc);
      applyOpts.onStep?.("probe", "done");
      pushLog(id, `OpenChamber pack compatibility tier: ${tier}${inspected?.glibc ? ` (remote machine glibc ${inspected.glibc})` : ""}`);
      applyOpts.onLog?.(`OpenChamber pack compatibility tier: ${tier}${inspected?.glibc ? ` (remote machine glibc ${inspected.glibc})` : ""}`);
      const ourEngine = `${instancePaths("x").engineDir}/opencode`;
      const foreignPin = instance.enginePath && instance.enginePath !== ourEngine ? instance.enginePath : void 0;
      const cliPin = applyOpts.engineVersion?.trim() || void 0;
      const derived = !cliPin && !foreignPin ? resolveEnginePinWithSource() : void 0;
      const recordPin = derived ? instance.engineVersion?.trim() || void 0 : void 0;
      if (foreignPin) {
        setState(id, "provisioning", "verifying the pinned OpenCode");
        applyOpts.onStep?.("engine", "start");
        const pick = await resolveEngine(instance);
        if (!pick.ok) {
          applyOpts.onStep?.("engine", "failed");
          setState(id, "error", "OpenCode version does not meet the requirement (v2 required)");
          return { ok: false, detail: `${pick.error} (OpenCode v2 required; will not fall back to v1)` };
        }
        applyOpts.onStep?.("engine", "done");
        rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version };
      } else {
        setState(id, "provisioning", "pushing runtime / OpenCode / OpenChamber");
        const sayPin = (line) => {
          pushLog(id, line);
          applyOpts.onLog?.(line);
        };
        if (cliPin) sayPin(`engine version ${cliPin} (--engine-version explicitly given)`);
        else if (derived) {
          sayPin(enginePinLine(derived.version, derived.source));
          if (recordPin && recordPin !== derived.version) {
            sayPin(`the previous deployment record was ${recordPin}, which differs from this derivation \u2014 the derivation wins; the record is written back afterwards`);
          }
        }
        const hint = derived ? engineGlibcHintLine(derived.version, tier) : void 0;
        if (hint) sayPin(hint);
      }
      const result = await provisionOffline(instance, instance.appVersion, {
        force: applyOpts.force,
        skipEngine: !!foreignPin,
        // Explicit name wins; without one use the derived value (the control
        // machine's follow chain) — a stale record no longer outranks derivation
        // (with foreignPin, skipEngine is set and this value is not used to
        // install anyway).
        engineVersion: cliPin ?? derived?.version ?? instance.engineVersion,
        guard: applyOpts.guard,
        trace: applyOpts.trace,
        tier,
        onLog: (line) => {
          pushLog(id, line);
          applyOpts.onLog?.(line);
        },
        onStep: applyOpts.onStep,
        onProgress: applyOpts.onProgress
      });
      const enginePath = result.engine.path ?? ourEngine;
      if (result.engine.ok && !foreignPin) {
        opts.store.update(id, { enginePath, engineVersion: result.engine.version });
        rt(id).engine = { path: enginePath, version: result.engine.version ?? "" };
      }
      if (result.runtime.ok) rt(id).runtimeVersion = result.runtime.detail.replace(/^pushed |^already in place /, "");
      if (result.app.ok) rt(id).appVersion = instance.appVersion;
      const parts = `runtime: ${result.runtime.detail}; OpenCode: ${result.engine.detail}; OpenChamber: ${result.app.detail}`;
      if (!result.ok) {
        setState(id, "error", parts);
        return { ok: false, detail: parts };
      }
      const componentsRequested = (applyOpts.components?.length ?? 0) > 0;
      if (componentsRequested) applyOpts.onStep?.("components", "start");
      const components = await installComponentsIfRequested(instance, applyOpts);
      if (componentsRequested) applyOpts.onStep?.("components", components && !components.ok ? "failed" : "done");
      const full = components ? `${parts}; components: ${components.details.join("; ")}` : parts;
      setState(id, components && !components.ok ? "error" : "offline", components && !components.ok ? "component install did not fully pass" : "install complete (not started)");
      return { ok: components ? components.ok : true, detail: full };
    },
    async up(id, upOpts = {}) {
      const instance = need(id);
      if (instance.enabled === false) return { ok: false, detail: `the instance is disabled \u2014 run ocrc remote set ${id} --enabled true first, then start` };
      setState(id, "starting");
      if (externalTunnel) startExternalMonitor(id);
      let live = opts.store.get(id) ?? instance;
      let pick = await resolveEngine(live);
      if (await remoteHealth(live) !== "200") {
        const runtimeRaw = (await ssh(live, buildRuntimeProbeCommand(), 25e3)).stdout.trim().split("\n").pop() ?? "MISSING";
        const runtimeMissing = runtimeRaw === "MISSING";
        const appRaw = runtimeMissing ? "" : (await ssh(live, buildAppProbeCommand(live.appVersion), 45e3)).stdout.trim().split("\n").pop() ?? "";
        const appMissing = appRaw !== live.appVersion;
        if ((!pick.ok || runtimeMissing || appMissing) && live.provision !== "reuse") {
          if (upOpts.noProvision === true) {
            pushLog(id, "--no-provision: skipping auto provisioning, starting directly");
          } else {
            const upDerived = resolveEnginePinWithSource();
            const upRecord = live.engineVersion?.trim();
            const upPin = upRecord && upRecord !== upDerived.version ? { pin: upDerived.version, note: `${enginePinSourceNote(upDerived.source)}; the previous deployment record ${upRecord} will be superseded and written back` } : { pin: upDerived.version, note: enginePinSourceNote(upDerived.source) };
            const actions = provisionActions({
              provision: live.provision,
              runtime: runtimeMissing ? void 0 : runtimeRaw,
              app: appMissing ? void 0 : appRaw,
              targetAppVersion: live.appVersion,
              engineOk: pick.ok,
              engineError: pick.ok ? void 0 : pick.error,
              enginePin: upPin.pin,
              engineSourceNote: upPin.note
            });
            const missing = [
              runtimeMissing ? "runtime" : "",
              appMissing ? `OpenChamber ${live.appVersion}` : "",
              pick.ok ? "" : "OpenCode engine"
            ].filter(Boolean).join(" + ");
            if (!upOpts.yes && !upOpts.confirm) {
              const detail = `pre-start conditions are not met (missing ${missing}) \u2014 ${missing} would be pushed to the remote machine; pass --yes to proceed (or --dry-run to preview)`;
              setState(id, "error", detail);
              return { ok: false, needsConsent: true, actions, detail };
            }
            if (upOpts.confirm) {
              const go = await upOpts.confirm(actions);
              if (!go) {
                const detail = "cancelled (nothing written to the remote machine)";
                setState(id, "error", detail);
                return { ok: false, actions, detail };
              }
            }
            pushLog(id, `auto provisioning: missing ${missing} \u2014 taking the same push path as apply (the remote machine stays offline)`);
            const applied = await manager.apply(id, { guard: upOpts.guard, onLog: (line) => pushLog(id, line) });
            if (!applied.ok) {
              const detail = `auto provisioning failed: ${applied.detail}`;
              setState(id, "error", detail);
              return { ok: false, detail };
            }
            live = opts.store.get(id) ?? live;
            pick = await resolveEngine(live);
          }
        }
        if (!pick.ok) {
          setState(id, "error", "OpenCode version does not meet the requirement (v2 required)");
          return { ok: false, detail: `${pick.error} (OpenCode v2 required; will not fall back to v1)` };
        }
        if (runtimeMissing) {
          setState(id, "error", "runtime missing");
          return { ok: false, detail: "the remote machine has no runtime/app yet \u2014 run ocrc remote apply <id> first" };
        }
        const relay = await ensureProxy(live);
        if (relay !== "off") pushLog(live.id, `egress relay: ${relay}`);
        if (externalTunnel) ensureExternalRelay(live);
        const started = await startInstance(live, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs);
        if (!started.ok) {
          setState(id, "error", started.detail);
          return started;
        }
        pushLog(id, started.detail);
      } else {
        if (!pick.ok) {
          setState(id, "error", "OpenCode version does not meet the requirement (v2 required)");
          return { ok: false, detail: `${pick.error} (OpenCode v2 required; will not fall back to v1)` };
        }
        const wantsRelay = (await egressFor(instance)).relay;
        const running = await probeInstanceProxy(instance);
        const expected = wantsRelay ? relayProxyUrl(proxyConfig(instance).remotePort) : "none";
        if (running === "unknown") {
          pushLog(id, `instance already serving on :${instance.instancePort} (reused; the remote process's env is unreadable, so whether its network matches the policy is unknown)`);
        } else if (running === expected) {
          pushLog(id, `instance already serving on :${instance.instancePort} (reused, not restarted; egress ${running === "none" ? "direct" : running} matches the policy)`);
        } else {
          const why = wantsRelay ? "the policy requires the control-side relay (the remote machine cannot reach the internet), but the instance was started in direct mode" : "the policy is direct, but the instance is still on our relay";
          pushLog(id, `${why} \u2014 restarting the instance so its env catches up (now ${running}, expected ${expected})`);
          const stopped = await stopInstance(instance);
          if (!stopped.ok) {
            setState(id, "error", stopped.detail);
            return stopped;
          }
          const relay = await ensureProxy(instance);
          if (relay !== "off") pushLog(instance.id, `egress relay: ${relay}`);
          if (externalTunnel) ensureExternalRelay(instance);
          const restarted = await startInstance(instance, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs);
          if (!restarted.ok) {
            setState(id, "error", restarted.detail);
            return restarted;
          }
          pushLog(id, `${restarted.detail} (restarted because the egress policy changed)`);
        }
      }
      if (proxyConfig(instance).enabled) await ensureProxy(instance);
      if (externalTunnel) {
        ensureExternalRelay(instance);
        const verified = await withTempForward(instance, async (temp) => {
          let probe2 = await probeThroughForward(temp);
          const deadline2 = Date.now() + 2e4;
          while (!probe2.ok && Date.now() < deadline2) {
            await new Promise((r3) => setTimeout(r3, 1e3));
            probe2 = await probeThroughForward(temp);
          }
          if (!probe2.ok) return { ok: false, detail: `instance started but the forward liveness probe failed: ${probe2.error}` };
          const compat2 = await withCompatRetry(() => probeEngineCompat(temp));
          if (!compat2.ok) return { ok: false, detail: `instance is running but its OpenCode version does not meet the requirement: ${compat2.error}` };
          return { ok: true, version: probe2.version, compat: compat2 };
        }).catch((err) => ({ ok: false, detail: err.message }));
        if (!verified.ok) {
          setState(id, "error", verified.detail);
          return { ok: false, detail: verified.detail };
        }
        const r2 = rt(id);
        r2.forwardAttempts = 0;
        r2.engine = { path: verified.compat.binary, version: verified.compat.version };
        noteLiveApp(id, verified.version);
        setState(id, "online", `OpenChamber ${verified.version} (OpenCode ${verified.compat.version} @ ${verified.compat.binary}; forward held by the desktop app)`);
        return { ok: true, detail: `the remote instance is online; the forward is held by the desktop app (${instanceUrl(instance.localPort)}; OpenChamber ${verified.version}, OpenCode ${verified.compat.version} @ ${verified.compat.binary})` };
      }
      if (await isListening(instance.localPort)) {
        const relayLive = proxyConfig(instance).enabled ? (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 2e4)).stdout.trim().endsWith("open") : true;
        if (relayLive) {
          pushLog(id, `local ${instance.localPort} is already listening and carries the -R relay \u2014 reusing that tunnel`);
        } else {
          const detail = `local 127.0.0.1:${instance.localPort} is already taken, but it carries no -R egress forward (most likely a tunnel left by an earlier command) \u2014 stop it first, then run up`;
          setState(id, "error", detail);
          return { ok: false, detail };
        }
      }
      ensureForward(instance);
      const deadline = Date.now() + 2e4;
      let probe = await probeThroughForward(instance);
      while (!probe.ok && Date.now() < deadline) {
        await new Promise((r2) => setTimeout(r2, 1e3));
        probe = await probeThroughForward(instance);
      }
      if (!probe.ok) {
        setState(id, "error", `forward liveness probe failed: ${probe.error}`);
        return { ok: false, detail: `instance started but the forward liveness probe failed: ${probe.error}` };
      }
      const compat = await withCompatRetry(() => probeEngineCompat(instance));
      if (!compat.ok) {
        setState(id, "error", `OpenCode version does not meet the requirement: ${compat.error}`);
        return { ok: false, detail: `instance is running but its OpenCode version does not meet the requirement: ${compat.error}` };
      }
      const r = rt(id);
      r.forwardAttempts = 0;
      r.engine = { path: compat.binary, version: compat.version };
      noteLiveApp(id, probe.version);
      setState(id, "online", `OpenChamber ${probe.version} (OpenCode ${compat.version} @ ${compat.binary})`);
      return { ok: true, detail: `online ${instanceUrl(instance.localPort)} (OpenChamber ${probe.version}, OpenCode ${compat.version} @ ${compat.binary})` };
    },
    async down(id) {
      const instance = need(id);
      const r = rt(id);
      r.stopping = true;
      stopExternalMonitor(id);
      try {
        stopForward(id);
        stopPairForward(id);
        const stopped = await stopInstance(instance);
        setState(id, stopped.ok ? "offline" : "error", stopped.detail);
        return stopped;
      } finally {
        r.stopping = false;
      }
    },
    async probe(id) {
      const instance = opts.store.get(id);
      if (!instance) return { online: false, detail: "no such instance" };
      if (instance.enabled === false) {
        const r = rt(id);
        if (r.state !== "disabled") setState(id, "disabled");
        return { online: false, detail: `disabled \u2014 no auto probe/restore (ocrc remote set ${id} --enabled true re-enables)` };
      }
      if (externalTunnel) {
        const health2 = await remoteHealth(instance);
        if (health2 !== "200") {
          const r2 = rt(id);
          if (r2.state === "online") setState(id, "offline", `remote instance not responding (health ${health2})`);
          return { online: false, detail: `remote instance not responding (health ${health2})` };
        }
        await ensureExternalRelayAsync(instance);
        const relayUp = !(await egressFor(instance)).relay || (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 2e4)).stdout.trim().endsWith("open");
        if (!relayUp) return { online: false, detail: `remote instance is running but the egress relay :${proxyConfig(instance).remotePort} is not established` };
        const r = rt(id);
        const probe2 = await withTempForward(instance, (temp) => probeThroughForward(temp)).catch(() => ({ ok: false, error: "temporary forward failed" }));
        const version = probe2.ok ? probe2.version : void 0;
        noteLiveApp(id, version);
        const ui = await isListening(instance.localPort) ? `; local forward :${instance.localPort} is also listening` : "; forward held by the desktop app";
        if (r.state !== "online") setState(id, "online", version ? `OpenChamber ${version} (measured on the far side)` : `remote machine HTTP healthy${ui}`);
        return { online: true, version, detail: `remote instance online${ui}` };
      }
      const probe = await probeThroughForward(instance);
      if (probe.ok) {
        const r = rt(id);
        noteLiveApp(id, probe.version);
        if (r.state !== "online") setState(id, "online", `OpenChamber ${probe.version} (measured)`);
        return { online: true, version: probe.version };
      }
      const health = await remoteHealth(instance);
      if (health === "200") {
        return {
          online: false,
          remote: true,
          detail: `the remote instance is online (health 200); the local forward :${instance.localPort} is not up \u2014 the tunnel may be held by the desktop app or another process`
        };
      }
      return { online: false, detail: probe.error };
    },
    pairLink(id, linkOpts) {
      return pairLink(id, linkOpts);
    },
    lanInfo(id) {
      return lanInfo(id);
    },
    async closeLanPort(id, closeOpts) {
      const instance = opts.store.get(id);
      if (!instance) return { ok: false, detail: `no such instance: ${id}` };
      const r = await closeLanPort(instance, closeOpts?.sudoPassword);
      if (r.state === "needs-sudo") {
        return { ok: false, detail: r.reason ?? `withdrawing ${instance.instancePort}/tcp needs sudo`, needsSudo: true, backend: r.firewall?.backend };
      }
      if (r.state === "failed") {
        return { ok: false, detail: r.reason ?? `withdrawing ${instance.instancePort}/tcp did not succeed`, backend: r.firewall?.backend };
      }
      if (r.changed) pushLog(id, `firewall rule withdrawn: ${instance.instancePort}/tcp no longer open to the LAN`);
      return {
        ok: true,
        detail: r.reason ?? (r.changed ? `withdrew ${instance.instancePort}/tcp \u2014 LAN direct disconnects immediately; the instance listener must restart (down && up) to return to 127.0.0.1` : `nothing to do for ${instance.instancePort}/tcp`),
        changed: r.changed
      };
    },
    status(id) {
      const instance = opts.store.get(id);
      const r = runtimes.get(id);
      if (!instance) return void 0;
      if (r && instance.enabled !== false && r.state === "disabled") {
        r.state = "unknown";
        r.detail = void 0;
        r.since = Date.now();
      }
      const cfg = proxyConfig(instance);
      const proxy = proxies.get(cfg.localPort);
      return {
        id,
        // enabled=false is a configuration fact (where CLI `set --enabled
        // false` lands) — it precedes the runtime state judgment, otherwise an
        // instance probed before being disabled still shows online/stopped and
        // the disabled state becomes unreachable.
        state: instance.enabled === false ? "disabled" : r?.state ?? "unknown",
        detail: instance.enabled === false ? `disabled \u2014 no auto probe/restore (ocrc remote set ${instance.id} --enabled true re-enables)` : r?.detail,
        since: r?.since,
        url: instanceUrl(instance.localPort),
        tunnelOwner: externalTunnel ? "external" : "self",
        forwardPid: r?.forwardPid,
        forwardAttempts: r?.forwardAttempts,
        /** Who holds each leg, so "port busy" has a name attached. */
        holders: describeHolders(instance.id, opts.home),
        engine: r?.engine ?? (instance.enginePath ? { path: instance.enginePath, version: instance.engineVersion ?? "" } : void 0),
        runtime: r?.runtimeVersion,
        /** Measured version of the pinned tree; falls back to the store's pin
         *  once the service restart wiped the in-memory table. */
        app: r?.appVersion ?? instance.appVersion,
        /** Version the running instance reports (persisted in store.observed,
         *  visible across restarts). */
        liveApp: r?.liveApp ?? instance.observed?.app,
        inspected: r?.inspected,
        terminal: r?.terminal,
        proxy: {
          ...cfg,
          listening: !!proxy,
          connects: (proxy?.connects ?? []).slice(-20).map((t) => `${t.host}:${t.port}`)
        },
        egress: egressView(instance),
        auth: authView(instance),
        cred: r?.lastCred,
        logTail: r?.logs.slice(-40) ?? []
      };
    },
    statusAll() {
      return opts.store.list().map((i) => manager.status(i.id)).filter((s) => !!s);
    },
    async egress(id) {
      const instance = need(id);
      const decision = await egressFor(instance);
      return { mode: instance.egress ?? EGRESS_DEFAULT, ...decision };
    },
    async authSyncState(id) {
      return authSyncFor(need(id));
    },
    // ── C1–C4: config and credentials for the peer's engine ────────────────────
    async configDiff(id, diffOpts = {}) {
      const instance = need(id);
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      const read = await ssh(instance, buildPeerConfigReadScript(), 45e3);
      const peer = parsePeerConfigRead(read.stdout);
      const ignore = applyInstanceIgnore(instance, local, peer);
      const peerError = read.code === 0 ? void 0 : cleanSshNoise(read.stderr || read.stdout).trim().split("\n").pop();
      const diff = diffConfig(local, peer);
      const resolution = diffOpts.componentResolution ?? await resolveComponentSources({ syncOnly: true, configDir: opts.localConfigDir });
      const component = await componentPluginsFor(instance, resolution);
      const plan = planConfigSync(local, peer, {
        diff,
        providerBaseUrl: instance.providerBaseUrl,
        componentPlugins: component.plugins,
        componentNames: component.names,
        componentSpecNames: component.specNames,
        localPluginDrops: resolution.excludedLocal
      });
      plan.notes.push(...component.notes);
      const notConfig = (rel) => rel !== "opencode.json" && rel !== "opencode.jsonc";
      return {
        localDir: local.dir,
        add: diff.add.filter(notConfig),
        change: diff.change.filter(notConfig),
        same: diff.same.filter(notConfig),
        peerOnly: diff.peerOnly.filter(notConfig),
        unknown: diff.unknown.filter(notConfig),
        auth: diff.auth,
        ignore,
        syncEntries: INSTANCE_SYNC_ENTRIES.map((e) => e.entry),
        syncScope: sanitizeSyncScope(instance.syncScope),
        plan: {
          basename: plan.basename,
          configChanged: plan.configChanged,
          files: plan.files,
          deletes: plan.deletes,
          keyDeletes: plan.keyDeletes,
          keyDeleteCandidates: plan.keyDeleteCandidates,
          managedPlugins: plan.managedPlugins,
          droppedManagedKeys: plan.droppedManagedKeys,
          secretsReplaced: plan.secretsReplaced,
          baseUrlRewrites: plan.baseUrlRewrites,
          commentsWillBeLost: plan.commentsWillBeLost,
          shadowed: plan.shadowed,
          notes: plan.notes
        },
        peerError
      };
    },
    async syncConfig(id, syncOpts = {}) {
      const instance = need(id);
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      const read = await ssh(instance, buildPeerConfigReadScript(), 45e3);
      if (read.code !== 0) {
        const detail = `failed to read the remote machine's config: ${cleanSshNoise(read.stderr || read.stdout).trim().split("\n").pop() ?? `exit ${read.code}`}`;
        pushLog(id, detail);
        return { ok: false, detail };
      }
      const peer = parsePeerConfigRead(read.stdout);
      applyInstanceIgnore(instance, local, peer);
      const diff = diffConfig(local, peer);
      const resolution = syncOpts.componentResolution ?? await resolveComponentSources({ syncOnly: true, configDir: opts.localConfigDir });
      const component = await componentPluginsFor(instance, resolution);
      const plan = planConfigSync(local, peer, {
        diff,
        deletes: syncOpts.deletes,
        keyDeletes: syncOpts.keyDeletes,
        providerBaseUrl: instance.providerBaseUrl,
        preferCommentedTarget: syncOpts.preferCommentedTarget,
        componentPlugins: component.plugins,
        componentNames: component.names,
        componentSpecNames: component.specNames,
        localPluginDrops: resolution.excludedLocal
      });
      plan.notes.push(...component.notes);
      const notes = [...new Set(component.notes)];
      const withNotes = (detail) => notes.length > 0 ? `${detail}; ${notes.join("; ")}` : detail;
      let scopeExcluded = 0;
      let scopeDocGated = false;
      if (syncOpts.only !== void 0) {
        const only = syncOpts.only.filter(isSafeConfigRel);
        const covered = (rel) => only.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
        plan.files = plan.files.filter((rel) => rel === plan.basename || covered(rel));
      } else {
        const scope = sanitizeSyncScope(instance.syncScope);
        if (scope) {
          const filter = pushScopeFileFilter(scope);
          if (filter) {
            const before = plan.files.length;
            plan.files = plan.files.filter(filter);
            scopeExcluded = before - plan.files.length;
            if (scopeExcluded > 0) {
              const note = `sync scope: ${scopeExcluded} file(s) are outside the default push scope and were not staged (an explicit --only overrides the scope)`;
              plan.notes.push(note);
              notes.push(note);
            }
          }
          const docEntry = syncEntryCovering(plan.basename)?.entry;
          if (docEntry && !scopeAllowsPush(syncScopeDirection(scope, docEntry))) {
            plan.merged = void 0;
            plan.configChanged = false;
            scopeDocGated = true;
            const note = `sync scope: ${docEntry} is outside the default push scope \u2014 the config document was left untouched`;
            plan.notes.push(note);
            notes.push(note);
          }
        }
      }
      const scopeSuppressed = scopeExcluded > 0 || scopeDocGated;
      const nothing = plan.files.length === 0 && plan.deletes.length === 0;
      if (nothing) {
        if (scopeSuppressed) {
          pushLog(id, "sync-config: every difference is outside the default push scope, nothing written to the remote machine");
          for (const note of notes) pushLog(id, note);
          return { ok: true, detail: withNotes("sync scope: every difference is outside the default push scope \u2014 nothing written (an explicit --only overrides the scope)") };
        }
        pushLog(id, "sync-config: no differences, nothing written to the remote machine");
        for (const note of notes) pushLog(id, note);
        return { ok: true, detail: withNotes("no differences: the remote machine already matches local (no file written)") };
      }
      if (syncOpts.dryRun) {
        return {
          ok: true,
          detail: `dry run: would write ${plan.files.length} file(s)${plan.deletes.length ? `, delete ${plan.deletes.length}` : ""}${configDocNote(plan, local, scopeDocGated)}; ${plan.notes.join("; ")}`
        };
      }
      const staging = mkdtempSync(join13(tmpdir2(), "ocrc-cfgsync-"));
      try {
        const content = plan.merged && plan.configChanged ? renderConfig(plan.merged) : void 0;
        const staged = stageConfigFiles({
          sourceDir: local.dir,
          destDir: staging,
          files: plan.files,
          // Plan-A source map: source-mapped entries (skills) stage from their
          // localSource root, not from the config dir — which keeps zero links
          // and zero shadow copies.
          sources: syncEntrySources(),
          mergedConfig: content ? { basename: plan.basename, content } : void 0
        });
        if (staged.length === 0 && plan.deletes.length === 0) {
          pushLog(id, "sync-config: no differences, nothing written to the remote machine");
          return { ok: true, detail: "no differences: the remote machine already matches local (no file written)" };
        }
        pushLog(id, `$ sync-config ${staged.join(" ")}${plan.deletes.length ? ` (delete ${plan.deletes.join(" ")})` : ""}`);
        const result = await pipeTarToSsh(instance, staging, buildConfigApplyScript(plan.deletes), 12e4);
        for (const line of result.stdout.split("\n")) if (line.trim()) pushLog(id, line.trim());
        if (result.code !== 0) {
          const detail2 = `sync-config failed (exit ${result.code}): ${cleanSshNoise(result.stderr || result.stdout).trim().split("\n").pop() ?? ""}`;
          pushLog(id, detail2);
          return { ok: false, detail: detail2 };
        }
        const written2 = result.stdout.split("\n").filter((l) => l.startsWith("new:") || l.startsWith("backup:")).length;
        const backedUp = result.stdout.split("\n").filter((l) => l.startsWith("backup:")).length;
        const deleted = result.stdout.split("\n").filter((l) => l.startsWith("deleted:")).length;
        const detail = withNotes(`synced ${written2} file(s)${backedUp ? ` (${backedUp} old file(s) backed up first)` : ""}${deleted ? `, deleted ${deleted} (also backed up before deletion)` : ""}${configDocNote(plan, local, scopeDocGated)}` + (plan.droppedManagedKeys.length ? `; skipped ${plan.droppedManagedKeys.join("/")} (the remote machine's own plugin layer)` : ""));
        pushLog(id, detail);
        for (const note of notes) pushLog(id, note);
        if (plan.secretsReplaced.length > 0) pushLog(id, `secrets rewritten to {env:\u2026}: ${plan.secretsReplaced.map((s) => s.env).join(", ")} (values never land in remote files)`);
        return { ok: true, detail };
      } finally {
        discardStaging(staging);
      }
    },
    async pullFiles(id, pullOpts = {}) {
      const instance = need(id);
      const paths = [...new Set((pullOpts.paths ?? []).filter(isSafeConfigRel))];
      if (paths.length === 0) return { ok: false, detail: "pull list is empty (no acceptable paths)" };
      const sourceMapped = paths.filter((p) => syncEntryCovering(p)?.localSource !== void 0);
      if (sourceMapped.length > 0) {
        const detail2 = `skills are control-authoritative; these entries are not pulled back: ${sourceMapped.join(", ")} (the control-side entities live in ~/.agents/skills) \u2014 edit the control side and sync down`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      const scope = sanitizeSyncScope(instance.syncScope);
      if (scope) {
        const blocked = [...new Set(paths.map((p) => syncEntryCovering(p)?.entry).filter((e) => e !== void 0 && !scopeAllowsPull(syncScopeDirection(scope, e))))];
        if (blocked.length > 0) {
          const detail2 = `sync scope: these entries do not take part in pulls (push-only or excluded): ${blocked.join(", ")} \u2014 adjust the scope in the panel's Sync scope card or pull entries that participate`;
          pushLog(id, detail2);
          return { ok: false, detail: detail2 };
        }
      }
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      const read = await ssh(instance, buildPeerConfigReadScript(), 45e3);
      if (read.code !== 0) {
        const detail2 = `failed to read the remote machine's config: ${cleanSshNoise(read.stderr || read.stdout).trim().split("\n").pop() ?? `exit ${read.code}`}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      const peer = parsePeerConfigRead(read.stdout);
      applyInstanceIgnore(instance, local, peer);
      const ignore = instanceIgnore(instance);
      const diff = diffConfig(local, peer);
      const known = [...diff.peerOnly, ...diff.change];
      const pullable = (p) => known.some((rel) => rel === p || rel.startsWith(`${p}/`));
      const rejected = paths.filter((p) => !pullable(p));
      if (rejected.length > 0) {
        const detail2 = `these paths are not in "remote-only / differs on both sides", not pulling: ${rejected.join(", ")}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      const fmt = (n) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;
      const res = await sshCaptureBinary(instance, buildPeerPullScript(paths, { dryRun: pullOpts.dryRun }), 18e4);
      if (res.code !== 0) {
        const detail2 = `pull failed (exit ${res.code}): ${parsePullFailures(cleanSshNoise(res.stderr || res.stdoutBuf.toString("utf-8")).trim())}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      let preamble;
      try {
        preamble = parsePullSize(res.stdoutBuf);
      } catch (err) {
        const detail2 = `pull failed: ${err.message}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      if (preamble.bytes > MAX_PULL_BYTES) {
        const detail2 = `pending pull ${fmt(preamble.bytes)} exceeds the 512MB cap; refused (pull less at once)`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2, bytes: preamble.bytes };
      }
      if (pullOpts.dryRun) {
        return {
          ok: true,
          bytes: preamble.bytes,
          detail: `dry run: would pull ${paths.length} path(s), about ${fmt(preamble.bytes)}; overwritten local files are snapshotted to ~/.ocrc/pull-backup-<timestamp>/ first`
        };
      }
      let tarBuf;
      try {
        tarBuf = gunzipCapped(preamble.gzip);
      } catch (err) {
        const detail2 = `unpack failed (corrupt or over the 512MB cap): ${err.message}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      let extracted;
      try {
        extracted = extractConfigTar(tarBuf, paths);
      } catch (err) {
        const detail2 = `failed to parse the remote machine's tar: ${err.message}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      if (ignore.patterns.length > 0) {
        const kept = extracted.files.filter((f) => !ignore.matcher(f.rel));
        const dropped = extracted.files.length - kept.length;
        if (dropped > 0) extracted.skipped.push({ name: `${dropped} filtered by the ignore table`, type: "ignored" });
        extracted.files = kept;
      }
      if (extracted.files.length === 0) {
        const detail2 = "no landable files in the remote machine's bundle (all rejected by scope/safety filtering)";
        pushLog(id, detail2);
        return { ok: false, detail: detail2, skipped: extracted.skipped };
      }
      const ts = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
      const backupRoot = join13(opts.home ?? ocrcHome(), `pull-backup-${ts}`, instance.id);
      const backedUp = [];
      const pulled = [];
      for (const f of extracted.files) {
        const dest = join13(local.dir, f.rel);
        if (existsSync8(dest)) {
          const bak = join13(backupRoot, f.rel);
          mkdirSync10(dirname5(bak), { recursive: true });
          copyFileSync3(dest, bak);
          backedUp.push(f.rel);
        }
        mkdirSync10(dirname5(dest), { recursive: true });
        writeFileSync8(dest, f.content);
        pulled.push(f.rel);
      }
      const skippedNote = extracted.skipped.length > 0 ? `; skipped ${extracted.skipped.length} non-regular-file/out-of-scope entries` : "";
      const backupNote = backedUp.length > 0 ? `, ${backedUp.length} local previous files snapshotted at ${backupRoot}` : "";
      const detail = `pulled back ${pulled.length} file(s) (about ${fmt(preamble.bytes)})${backupNote}${skippedNote} \u2014 they land in the config dir and become the official declaration after commit`;
      pushLog(id, detail);
      return { ok: true, detail, bytes: preamble.bytes, pulled, backedUp, backupRoot: backedUp.length > 0 ? backupRoot : void 0, skipped: extracted.skipped };
    },
    // ── OpenChamber extensions + preference carry ────────────────────────────
    async extensionsList(id) {
      const instance = need(id);
      const local = readLocalOpenchamberExtensions(openchamberDir);
      if (!instance.uiPassword) {
        return {
          ok: false,
          entries: buildExtensionListEntries(local.extensions, null),
          notes: local.notes,
          detail: "this record has no UI password \u2014 remote extension state unavailable"
        };
      }
      const read = await runGuestList(instance);
      if (!read.ok) {
        return { ok: false, entries: buildExtensionListEntries(local.extensions, null), notes: local.notes, detail: read.detail };
      }
      return {
        ok: true,
        entries: buildExtensionListEntries(local.extensions, read.guests),
        notes: local.notes,
        detail: `${local.extensions.length} local extension(s), ${read.guests.length} on the remote`
      };
    },
    async syncExtensions(id, syncOpts = {}) {
      const instance = need(id);
      const local = readLocalOpenchamberExtensions(openchamberDir);
      const notes = [...local.notes];
      const addNote = (note) => {
        if (!notes.includes(note)) notes.push(note);
      };
      const localById = new Map(local.extensions.map((ext) => [ext.id, ext]));
      let selected;
      if (syncOpts.ids === void 0) {
        selected = local.extensions.filter((ext) => ext.defaultSelected);
        if (selected.length === 0) {
          return {
            ok: true,
            detail: "nothing to sync: no default-selected local extension (ocrc is skipped unless named with --only)",
            results: [],
            notes
          };
        }
      } else {
        if (syncOpts.ids.length === 0) return { ok: false, detail: "no extensions selected", results: [], notes };
        const ids = [...new Set(syncOpts.ids)];
        const unknown = ids.filter((extId) => !isSafeExtensionId(extId) || !localById.has(extId));
        if (unknown.length > 0) {
          return { ok: false, detail: `unknown extension ids: ${unknown.join(", ")}`, results: [], notes };
        }
        selected = ids.map((extId) => localById.get(extId));
      }
      if (!instance.uiPassword) {
        return { ok: false, detail: "this record has no UI password \u2014 remote extension state unavailable", results: [], notes };
      }
      const read = await runGuestList(instance);
      if (!read.ok) {
        return {
          ok: false,
          detail: read.detail,
          results: selected.map((ext) => ({ id: ext.id, version: ext.version, action: "skipped", detail: "remote state unreadable" })),
          notes
        };
      }
      const homeRes = await ssh(instance, 'printf %s "$HOME"', 2e4);
      const home = (homeRes.stdout ?? "").trim();
      if (homeRes.code !== 0 || home === "" || !home.startsWith("/")) {
        const reason = homeRes.code !== 0 ? lastOutputLine(homeRes.stderr) ?? `exit ${homeRes.code}` : home === "" ? "empty HOME" : `non-absolute HOME: ${home}`;
        return {
          ok: false,
          detail: `failed to read the remote home directory: ${reason}`,
          results: selected.map((ext) => ({ id: ext.id, version: ext.version, action: "skipped", detail: "remote home unreadable" })),
          notes
        };
      }
      const cleanHome = home.replace(/\/+$/, "");
      const targetPathOf = (extId) => `${cleanHome}/.ocrc/extensions/${extId}`;
      const remoteById = new Map(read.guests.map((guest) => [guest.id, guest]));
      const carryGrants = syncOpts.carryGrants === true;
      const toCarry = (ext) => carryGrants ? ext.grants : [];
      const disabledNote = "remote guest is disabled \u2014 enable it in the remote OpenChamber UI";
      const isUnchanged = (ext, guest) => {
        if (!guest) return false;
        if (guest.version !== ext.version) return false;
        if (guest.path != null && guest.path !== targetPathOf(ext.id)) return false;
        const granted = guest.capabilities?.granted ?? [];
        return toCarry(ext).every((entry) => granted.includes(entry));
      };
      if (syncOpts.dryRun) {
        const results2 = selected.map((ext) => {
          const guest = remoteById.get(ext.id);
          if (isUnchanged(ext, guest)) {
            if (guest?.enabled === false) {
              addNote(disabledNote);
              return { id: ext.id, version: ext.version, action: "unchanged", detail: disabledNote };
            }
            return { id: ext.id, version: ext.version, action: "unchanged" };
          }
          const parts = [];
          if (!guest) {
            parts.push(`would install v${ext.version}`);
          } else {
            if (guest.version !== ext.version) parts.push(`would update v${guest.version ?? "?"} -> v${ext.version}`);
            if (guest.path != null && guest.path !== targetPathOf(ext.id)) parts.push(`would install to ${targetPathOf(ext.id)}`);
            const missing = toCarry(ext).filter((entry) => !(guest.capabilities?.granted ?? []).includes(entry));
            if (missing.length > 0) parts.push(`would grant ${missing.join(", ")}`);
            if (parts.length === 0) parts.push(`would install v${ext.version}`);
          }
          return { id: ext.id, version: ext.version, action: "dry-run", detail: parts.join("; ") };
        });
        const summary = results2.map((result) => `${result.id} ${result.action === "unchanged" ? "unchanged" : result.detail ?? result.action}`);
        return { ok: true, detail: `dry run: ${summary.join("; ")}`, results: results2, notes };
      }
      const say = (line) => {
        pushLog(id, line);
        syncOpts.onLog?.(line);
      };
      say(`$ sync-extensions ${selected.map((ext) => ext.id).join(" ")}`);
      const resultById = /* @__PURE__ */ new Map();
      const toInstall = [];
      let sentBase = 0;
      for (let index = 0; index < selected.length; index += 1) {
        const ext = selected[index];
        const guest = remoteById.get(ext.id);
        if (isUnchanged(ext, guest)) {
          if (guest?.enabled === false) {
            addNote(disabledNote);
            resultById.set(ext.id, { id: ext.id, version: ext.version, action: "unchanged", detail: disabledNote });
          } else {
            resultById.set(ext.id, { id: ext.id, version: ext.version, action: "unchanged" });
          }
          continue;
        }
        let pushSent = 0;
        const push = await pipeTarOverSsh(instance, ext.path, buildExtensionPushScript(ext.id), 12e4, {
          exclude: [".git"],
          // The hook rides opts only when someone listens (the push layer's
          // opts shape stays byte-identical for callers without progress).
          ...syncOpts.onProgress ? {
            onProgress: (sent) => {
              pushSent = sent;
              syncOpts.onProgress?.(sentBase + sent);
            }
          } : {}
        });
        sentBase += pushSent;
        if (push.code !== 0 || !push.stdout.includes("OCRC_EXT_PUSHED")) {
          const reason = lastOutputLine(push.stderr) ?? (push.code === 0 ? "missing OCRC_EXT_PUSHED marker" : `exit ${push.code}`);
          resultById.set(ext.id, { id: ext.id, version: ext.version, action: "failed", detail: `push failed: ${reason}` });
          say(`extension push failed: ${ext.id}: ${reason}`);
          for (const rest of selected.slice(index + 1)) {
            resultById.set(rest.id, { id: rest.id, version: rest.version, action: "skipped", detail: "not attempted after a previous push failed" });
          }
          break;
        }
        say(`extension pushed: ${ext.id}@${ext.version}`);
        toInstall.push(ext);
      }
      if (toInstall.length > 0) {
        const steps = [];
        const meta = /* @__PURE__ */ new Map();
        for (const ext of toInstall) {
          const guest = remoteById.get(ext.id);
          const target = targetPathOf(ext.id);
          steps.push({
            tag: `install:${ext.id}`,
            method: "POST",
            urlPath: "/api/guests",
            bodyB64: Buffer.from(JSON.stringify({ path: target, replace: true }), "utf8").toString("base64")
          });
          let granted = [.../* @__PURE__ */ new Set([...guest?.capabilities?.granted ?? [], ...toCarry(ext)])];
          const requested = guest?.capabilities?.requested ?? [];
          if (requested.length > 0) granted = granted.filter((entry) => requested.includes(entry));
          if (granted.length > 0) {
            steps.push({
              tag: `caps:${ext.id}`,
              method: "PUT",
              urlPath: `/api/guests/${encodeURIComponent(ext.id)}/capabilities`,
              bodyB64: Buffer.from(JSON.stringify({ granted }), "utf8").toString("base64")
            });
          }
          meta.set(ext.id, { guest, target, granted });
        }
        const installScript = buildGuestInstallScript({ port: instance.instancePort, loginB64: loginBodyB64(instance.uiPassword), steps });
        const res = await runStdinScript(instance, installScript, 12e4);
        const failAll = (detail2) => {
          for (const ext of toInstall) {
            resultById.set(ext.id, { id: ext.id, version: ext.version, action: "failed", detail: detail2 });
            say(`install failed: ${ext.id}: ${detail2}`);
          }
        };
        const loginCurlFail = /^OCRC_CURL_FAIL\s+login\s+(\d+)\s*$/m.exec(res.stdout);
        const transport = guestTransportFailure(instance, res, loginCurlFail ? Number(loginCurlFail[1]) : void 0);
        const loginCode = /^OCRC_LOGIN\s+(\d+)\s*$/m.exec(res.stdout);
        if (transport) {
          failAll(transport);
        } else if (loginCode && loginCode[1] !== "200") {
          failAll(`login to the remote OpenChamber failed (HTTP ${loginCode[1]})`);
        } else if (res.code !== 0 || !loginCode) {
          const stderrLine = lastOutputLine(res.stderr);
          failAll(`the remote OpenChamber did not answer on 127.0.0.1:${instance.instancePort} \u2014 is the remote instance running? (curl exit ${res.code ?? "unknown"})${stderrLine ? `: ${stderrLine}` : ""}`);
        } else {
          const responses = /* @__PURE__ */ new Map();
          for (const match of res.stdout.matchAll(/^OCRC_RESP\s+(\S+)\s+(\d+)(?:\s+(\S*))?\s*$/gm)) {
            responses.set(match[1], { code: Number(match[2]), bodyB64: match[3] ?? "" });
          }
          const curlFailures = /* @__PURE__ */ new Map();
          for (const match of res.stdout.matchAll(/^OCRC_CURL_FAIL\s+(\S+)\s+(\d+)\s*$/gm)) {
            curlFailures.set(match[1], Number(match[2]));
          }
          const bodySummary = (bodyB64) => {
            try {
              return Buffer.from(bodyB64, "base64").toString("utf8").replace(/\s+/g, " ").trim().slice(0, 300);
            } catch {
              return "";
            }
          };
          const guestsCode = /^OCRC_GUESTS\s+(\d+)\s*$/m.exec(res.stdout);
          const guestsRead = guestsCode && guestsCode[1] === "200" ? parseGuestBlock(res.stdout) : { ok: false };
          for (const ext of toInstall) {
            const info = meta.get(ext.id);
            const missingDetail = (tag) => {
              const curlCode = curlFailures.get(tag);
              return `no response for ${tag}` + (curlCode !== void 0 ? ` (curl exit ${curlCode})` : "");
            };
            const failOne = (detail2) => {
              resultById.set(ext.id, { id: ext.id, version: ext.version, action: "failed", detail: detail2 });
              say(`install failed: ${ext.id}: ${detail2}`);
            };
            const installResp = responses.get(`install:${ext.id}`);
            if (!installResp) {
              failOne(missingDetail(`install:${ext.id}`));
              continue;
            }
            if (installResp.code !== 200 && installResp.code !== 201) {
              const body = bodySummary(installResp.bodyB64);
              let detail2 = `install failed: HTTP ${installResp.code}${body ? `: ${body}` : ""}`;
              if (info.guest?.path) detail2 += `; remote lived at ${info.guest.path}`;
              detail2 += `; target ${info.target}`;
              failOne(detail2);
              continue;
            }
            if (info.granted.length > 0) {
              const capsResp = responses.get(`caps:${ext.id}`);
              if (!capsResp) {
                failOne(missingDetail(`caps:${ext.id}`));
                continue;
              }
              if (capsResp.code !== 200) {
                const body = bodySummary(capsResp.bodyB64);
                failOne(`capabilities failed: HTTP ${capsResp.code}${body ? `: ${body}` : ""}`);
                continue;
              }
            }
            if (!guestsRead.ok) {
              const code = guestsCode ? guestsCode[1] : "none";
              failOne(code !== "none" ? `readback failed: guest API read failed (HTTP ${code})` : "readback failed: guest API returned an unexpected document");
              continue;
            }
            const readback = guestsRead.guests.find((candidate) => candidate.id === ext.id);
            if (!readback) {
              failOne("readback: guest missing after install");
              continue;
            }
            if (readback.version !== ext.version) {
              failOne(`readback: version ${readback.version ?? "(none)"} != ${ext.version}`);
              continue;
            }
            const missingGrants = toCarry(ext).filter((entry) => !(readback.capabilities?.granted ?? []).includes(entry));
            if (missingGrants.length > 0) {
              failOne(`readback: granted [${missingGrants.join(", ")}] missing`);
              continue;
            }
            const detailParts = [];
            if (readback.enabled === false) {
              addNote(disabledNote);
              detailParts.push(disabledNote);
            }
            if (readback.path && readback.path !== info.target) {
              detailParts.push(`remote guest lived at ${readback.path}; installed to ${info.target}`);
            }
            const action = info.guest ? "updated" : "installed";
            resultById.set(ext.id, {
              id: ext.id,
              version: ext.version,
              action,
              ...detailParts.length > 0 ? { detail: detailParts.join("; ") } : {}
            });
            say(action === "installed" ? `installed ${ext.id} v${ext.version}` : `updated ${ext.id} v${info.guest?.version ?? "?"} -> v${ext.version}`);
            if (info.granted.length > 0) say(`granted: ${info.granted.join(", ")}`);
          }
        }
      }
      const results = selected.map((ext) => resultById.get(ext.id) ?? { id: ext.id, version: ext.version, action: "skipped", detail: "not attempted" });
      const counts = [];
      for (const action of ["installed", "updated", "unchanged", "failed", "skipped"]) {
        const count = results.filter((result) => result.action === action).length;
        if (count > 0) counts.push(`${count} ${action}`);
      }
      const ok = !results.some((result) => result.action === "failed");
      const detail = `sync-extensions: ${counts.length > 0 ? counts.join(", ") : "nothing done"}`;
      say(detail);
      return { ok, detail, notes, results };
    },
    async prefsInfo(id) {
      const instance = need(id);
      const local = readLocalPrefsDir(openchamberDir);
      const notes = [];
      const remote = await readRemotePrefs(instance);
      const plan = planPrefsCarry({ local: local.files, remote: remote.ok ? remote.files : {}, remoteUnreadable: !remote.ok });
      if (!remote.ok) {
        return { ok: false, detail: remote.detail, files: plan.plans, notes };
      }
      if (plan.errors.length > 0) {
        return { ok: false, detail: plan.errors.map((error) => error.message).join("; "), files: plan.plans, notes };
      }
      return { ok: true, detail: `${plan.plans.length} preference file(s) checked`, files: plan.plans, notes: [...plan.notes, ...notes] };
    },
    async syncPrefs(id, syncOpts = {}) {
      const instance = need(id);
      const notes = [];
      const say = (line) => {
        pushLog(id, line);
        syncOpts.onLog?.(line);
      };
      const local = readLocalPrefsDir(openchamberDir);
      const localPresent = (file) => typeof local.files[file] === "string";
      let selected;
      if (syncOpts.files !== void 0) {
        const requested = [...new Set(syncOpts.files)];
        const unknown = requested.filter((file) => !PREFS_CARRY_FILES.includes(file));
        if (unknown.length > 0) {
          return { ok: false, detail: `unknown preference files: ${unknown.join(", ")}`, wrote: [], notes };
        }
        if (requested.length === 0) {
          return { ok: false, detail: "no preference files selected", wrote: [], notes };
        }
        const missing = requested.filter((file) => !localPresent(file));
        if (missing.length > 0) {
          return { ok: false, detail: `control-side preference files missing: ${missing.join(", ")}`, wrote: [], notes };
        }
        selected = PREFS_CARRY_FILES.filter((file) => requested.includes(file));
      } else {
        selected = PREFS_CARRY_FILES.filter((file) => localPresent(file));
        if (selected.length === 0) {
          return { ok: true, detail: "nothing to sync: no control-side openchamber preference files", wrote: [], notes: [] };
        }
        for (const file of PREFS_CARRY_FILES) {
          if (!localPresent(file)) notes.push(`control-side ${file} is missing \u2014 skipped`);
        }
      }
      const localParsed = /* @__PURE__ */ new Map();
      for (const file of selected) {
        const parsed = parsePrefsJson(local.files[file], file);
        if (!parsed.ok) {
          return {
            ok: false,
            detail: `control-side ${file} is not valid JSON or not an object \u2014 refusing with zero writes; fix the local file first`,
            wrote: [],
            notes
          };
        }
        localParsed.set(file, parsed.value);
      }
      if (selected.includes("plugin-switches.json") && local.lastGood !== void 0) {
        const parsed = parsePrefsJson(local.lastGood, PREFS_LAST_GOOD_FILE);
        if (!parsed.ok) {
          return {
            ok: false,
            detail: "control-side plugin-switches.json.last-good is not valid JSON \u2014 refusing with zero writes; fix the local file first",
            wrote: [],
            notes
          };
        }
      }
      const remoteRead = await readRemotePrefs(instance);
      if (!remoteRead.ok) {
        return { ok: false, detail: remoteRead.detail, wrote: [], notes };
      }
      const remoteFiles = remoteRead.files;
      const remoteParsed = /* @__PURE__ */ new Map();
      for (const file of selected) {
        const text = remoteFiles[file];
        if (text === void 0) continue;
        const parsed = parsePrefsJson(text, file);
        if (!parsed.ok) {
          return { ok: false, detail: `remote ${file} is not valid JSON \u2014 refusing with zero writes`, wrote: [], notes };
        }
        remoteParsed.set(file, parsed.value);
      }
      const planResult = planPrefsCarry({ local: local.files, remote: remoteFiles });
      const selectedErrors = planResult.errors.filter((error) => selected.includes(error.file));
      if (selectedErrors.length > 0) {
        return { ok: false, detail: selectedErrors.map((error) => error.message).join("; "), wrote: [], notes };
      }
      const plans = planResult.plans;
      const applyFiles = prefsApplyOrder(selected);
      if (syncOpts.dryRun) {
        return { ok: true, detail: prefsDryRunDetail(plans, selected), wrote: [], plan: plans, notes };
      }
      const content = /* @__PURE__ */ new Map();
      const expected = {};
      if (selected.includes("settings.json")) {
        const mergedSettings = mergeSettings(remoteParsed.get("settings.json") ?? {}, filterCarriedSettings(localParsed.get("settings.json")));
        content.set("settings.json", JSON.stringify(mergedSettings, null, 2) + "\n");
        expected["settings.json"] = mergedSettings;
      }
      if (selected.includes("preferences.json")) {
        const mergedPrefs = mergePreferences(remoteParsed.get("preferences.json") ?? {}, localParsed.get("preferences.json"));
        content.set("preferences.json", JSON.stringify(mergedPrefs, null, 2) + "\n");
        expected["preferences.json"] = mergedPrefs;
      }
      if (selected.includes("routing.json")) {
        content.set("routing.json", local.files["routing.json"]);
        expected["routing.json"] = localParsed.get("routing.json");
      }
      if (selected.includes("plugin-switches.json")) {
        const switchesText = local.files["plugin-switches.json"];
        content.set("plugin-switches.json", switchesText);
        expected["plugin-switches.json"] = localParsed.get("plugin-switches.json");
        const lastGoodText = local.lastGood ?? switchesText;
        content.set(PREFS_LAST_GOOD_FILE, lastGoodText);
        expected[PREFS_LAST_GOOD_FILE] = local.lastGood !== void 0 ? parsePrefsJson(lastGoodText, PREFS_LAST_GOOD_FILE).value : localParsed.get("plugin-switches.json");
      }
      const staging = mkdtempSync(join13(tmpdir2(), "ocrc-prefsync-"));
      const backupTag = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
      say(`$ sync-prefs ${selected.join(" ")}`);
      try {
        for (const file of applyFiles) writeFileSync8(join13(staging, file), content.get(file) ?? "", "utf8");
        const res = await pipeTarOverSsh(instance, staging, buildPrefsApplyScript({ applyFiles, backupTag }), 12e4, { onProgress: syncOpts.onProgress });
        const echoed = res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const wroteAll = echoed.filter((line) => line.startsWith("wrote: ")).map((line) => line.slice("wrote: ".length).trim());
        const wrote = wroteAll.filter((file) => PREFS_CARRY_FILES.includes(file));
        const backupLine = echoed.find((line) => line.startsWith("backup: "));
        const backup = backupLine ? backupLine.slice("backup: ".length).trim() : void 0;
        for (const line of echoed) if (line.startsWith("wrote: ") || line.startsWith("backup: ")) say(line);
        const backupRef = backup ?? "<backup>";
        if (res.code !== 0) {
          const reason = lastOutputLine(res.stderr || res.stdout) ?? `exit ${res.code}`;
          const detail2 = `sync-prefs failed (exit ${res.code}): ${reason}; backup: ${backup ?? "unknown"}; ${prefsRestoreLine(backupRef, wroteAll.length > 0 ? wroteAll : applyFiles)}`;
          say(detail2);
          return { ok: false, detail: detail2, wrote, ...backup ? { backup } : {}, plan: plans, notes };
        }
        if (wroteAll.includes("plugin-switches.json") || selected.includes("plugin-switches.json")) {
          notes.push("plugin-switches.json denials take effect after the instance refreshes or restarts");
        }
        await new Promise((resolve2) => setTimeout(resolve2, 2e3));
        const readback = await readRemotePrefs(instance);
        if (!readback.ok) {
          const detail2 = `read-back verification failed: ${readback.detail}; backup: ${backup ?? "unknown"}; ${prefsRestoreLine(backupRef, applyFiles)}`;
          say(detail2);
          return { ok: false, detail: detail2, wrote, ...backup ? { backup } : {}, plan: plans, notes };
        }
        const problems = [];
        for (const file of applyFiles) {
          const text = readback.files[file];
          if (text === void 0) {
            problems.push(`${file} missing after write`);
            continue;
          }
          if (file === "preferences.json") {
            const parsed2 = parsePrefsJson(text, file);
            if (!parsed2.ok) {
              problems.push(`${file} unreadable after write`);
              continue;
            }
            const localFieldsRaw = localParsed.get("preferences.json")?.fields;
            const localFieldsObj = isPlainRecord(localFieldsRaw) ? localFieldsRaw : {};
            const readStripped = stripPreferenceUpdatedAt(parsed2.value);
            const localStripped = stripPreferenceUpdatedAt({ fields: localFieldsObj });
            const readFields = isPlainRecord(readStripped.fields) ? readStripped.fields : {};
            const localFields = isPlainRecord(localStripped.fields) ? localStripped.fields : {};
            let differing;
            for (const [key, value] of Object.entries(localFields)) {
              if (!(key in readFields)) {
                differing = key;
                break;
              }
              if (!isDeepStrictEqual2(readFields[key], value)) {
                differing = key;
                break;
              }
            }
            if (differing) problems.push(`${file} field ${differing} differs after write`);
            const extra = Object.keys(readFields).filter((key) => !(key in localFields)).length;
            if (extra > 0) notes.push(`preferences.json has ${extra} remote-only field(s) kept (not overwritten)`);
            continue;
          }
          const parsed = parsePrefsJson(text, file);
          if (!parsed.ok) {
            problems.push(`${file} unreadable after write`);
            continue;
          }
          if (!isDeepStrictEqual2(parsed.value, expected[file])) problems.push(`${file} differs after write`);
        }
        if (problems.length > 0) {
          const detail2 = `read-back verification failed (${problems.join("; ")}); backup: ${backup ?? "unknown"}; ${prefsRestoreLine(backupRef, applyFiles)}`;
          say(detail2);
          return { ok: false, detail: detail2, wrote, ...backup ? { backup } : {}, plan: plans, notes };
        }
        const detail = `synced ${wroteAll.length} file(s): ${wroteAll.join(", ")}; backup: ${backup ?? "unknown"}`;
        say(detail);
        return { ok: true, detail, wrote, ...backup ? { backup } : {}, plan: plans, notes };
      } finally {
        rmSync6(staging, { recursive: true, force: true });
      }
    },
    /** sync-auth (explicit sync): binding → read credentials → generation
     *  re-check → submit → post-write read-back → generation re-check again,
     *  all inside **one ssh program**. A binding failure is rejected before any
     *  change (the remote program does not consume the payload; zero POSTs); no
     *  reconnect-and-resend; a lost receipt after submit or a generation change
     *  at submit time → "result cannot be confirmed" (unknown), never a claim
     *  of zero writes or a completed rollback. The auth.json whitelist merge
     *  write is retired from this flow (a shared file is not a write target); a
     *  stopped instance is always refused with "start the target instance
     *  first". */
    async syncAuth(id) {
      const instance = need(id);
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      if (!local.authPresent) {
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: [], detail: `no ${local.authPath} on this machine \u2014 log in to the provider locally first (opencode auth login)` };
      }
      const raw = readFileSync9(local.authPath);
      let doc;
      try {
        doc = JSON.parse(raw.toString("utf8"));
      } catch (err) {
        const detail2 = `control-side auth.json is not valid JSON (${err.message}) \u2014 refusing with zero writes; fix the local file first`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: [], detail: detail2 };
      }
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        const detail2 = "control-side auth.json top level is not an object \u2014 refusing with zero writes";
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: [], detail: detail2 };
      }
      const entries = enginePushEntries(JSON.stringify(doc));
      if (entries.providers.length === 0) {
        const named = entries.skippedOauth.length ? ` (skipping oauth-type: ${entries.skippedOauth.join(", ")})` : "";
        const detail2 = `the control side has no pushable api credentials${named} \u2014 refusing with zero writes (oauth credentials are not in the sync surface)`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const pushedFp = {};
      for (const p of entries.providers) pushedFp[p.id] = fp12(p.key);
      const total = entries.providers.length;
      const skippedNote = entries.skippedOauth.length ? `; skipped oauth-type: ${entries.skippedOauth.join(", ")}` : "";
      let reply;
      try {
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: "sync",
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: false,
          providersJson: JSON.stringify({ providers: entries.providers })
        });
        reply = await sshRunWithStdin(
          instance,
          run.command,
          run.payload,
          { timeoutMs: 45e3 }
        );
      } catch (err) {
        const detail2 = `credential result cannot be confirmed: connection error (${err.message}) \u2014 the submit result is unknown; rerun sync-auth to settle it`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const view = parseAuthSyncRun(reply.stdout);
      if (reply.code !== 0 || !view.runDone) {
        const why = reply.code === 0 ? "the remote program did not finish (no RUN_DONE)" : `connection interrupted (exit ${reply.code ?? "?"})`;
        const detail2 = `credential result cannot be confirmed: ${why} \u2014 the submit result is unknown; rerun sync-auth to settle it`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const bind = judgeBindConsistent(view, instance);
      if (!bind.ok) {
        const detail2 = `credentials not synced: target binding failed (${bind.reason}) \u2014 start the target instance before syncing; nothing was submitted this run`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      if (view.engine === "no-password") {
        const detail2 = "credentials not synced: the engine is running but its API password is unreachable (external instance) \u2014 engine credentials cannot be written and the binding cannot be proven";
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      if (view.gen?.pre === false || view.gen?.pre === void 0) {
        const detail2 = "credential result cannot be confirmed: the pre-submit generation re-check did not pass \u2014 the submit did not happen or its result is unknown; rerun sync-auth to settle it";
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const controlFp = {};
      try {
        for (const p of enginePushEntries(readFileSync9(local.authPath, "utf8")).providers) controlFp[p.id] = fp12(p.key);
      } catch {
      }
      const c = classifyAuthSync({ replies: view.replies, post: view, pushedFp, controlFp });
      rt(id).lastCred = { state: c.credentialState, at: Date.now() };
      const live = opts.store.get(instance.id) ?? instance;
      opts.store.update(instance.id, {
        observed: { ...live.observed, auth: { sync: decideAuthSyncV2({ local: Object.entries(controlFp).map(([pid, fp]) => ({ id: pid, fp })), probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail } }).sync, at: Date.now() } }
      });
      let detail;
      switch (c.credentialState) {
        case "verified":
          detail = `credentials verified ${c.effective.length}/${total} (submitted to the same instance at the same generation)${c.notes.length ? `; ${c.notes.join("; ")}` : ""}; fingerprint cross-check agrees${skippedNote}`;
          break;
        case "partial":
          detail = `credentials partially effective ${c.effective.length}/${total}; ${[...c.notes].join("; ")}${skippedNote}`;
          break;
        case "unknown":
          detail = `credential state cannot be confirmed: ${[...c.notes].join("; ") || "read-back evidence unusable"} \u2014 rerun sync-auth to verify${skippedNote}`;
          break;
        default:
          detail = `credentials not synced: ${c.notes.join("; ") || "not confirmed on the engine side"}${skippedNote}`;
      }
      pushLog(id, `sync-auth: ${detail}`);
      const ok = c.credentialState === "verified";
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: entries.skippedOauth, detail, pushedFp };
    },
    /** verify-auth (read-only re-check): **always read-only** — no push, no
     *  file write, no automatic retry, no catch-up push path. Entry parses the
     *  control-side expectation first: an invalid source config → refused, zero
     *  ssh, zero engine requests, zero writes. Then it runs through the **same
     *  bound runner** (mode=verify: binding + credential read-back +
     *  definition-surface read-only endpoints); the binding verdict is
     *  cross-checked between the remote embedded judge and the control side's
     *  same-source judge; missing items / ambiguity / parse failure / process
     *  change never trigger any write. */
    async verifyAuth(id, vopts = {}) {
      const instance = need(id);
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      const expectation = extractProviderExpectation(local);
      const controlFp = {};
      let controlProviders = [];
      if (local.authPresent) {
        try {
          controlProviders = enginePushEntries(readFileSync9(local.authPath, "utf8")).providers;
          for (const p of controlProviders) controlFp[p.id] = fp12(p.key);
        } catch {
        }
      }
      const pushedFp = vopts.pushed && Object.keys(vopts.pushed).length > 0 ? { ...vopts.pushed } : controlFp;
      const total = Object.keys(pushedFp).length;
      const providerSkipped = (reason) => ({ state: "unknown", checks: [], detail: reason });
      const refused = (detail2, provider2) => ({
        ok: false,
        credentialState: "refused",
        effective: [],
        failed: [],
        pending: [],
        skippedOauth: [],
        detail: detail2,
        provider: provider2
      });
      if (expectation.state === "refused") {
        return refused(`verify-auth: ${expectation.refusedReason ?? "the control-side expectation cannot be formalized"} \u2014 zero ssh, zero engine requests, zero writes`, { state: "refused", checks: [], detail: expectation.refusedReason ?? "the definition-surface expectation cannot be formalized" });
      }
      if (total === 0) {
        return refused("verify-auth: no credential baseline to compare against (the first connect pushed none and the control side holds no api credentials) \u2014 zero ssh, zero engine requests, zero writes", providerSkipped("credential baseline missing \u2014 definition surface unverified"));
      }
      const hasProviders = expectation.state === "ok";
      let reply;
      try {
        const run = buildAuthSyncRunScript(NODE_RUNTIME.version, {
          mode: "verify",
          appVersion: instance.appVersion,
          instancePort: instance.instancePort,
          enginePath: instance.enginePath,
          providers: hasProviders,
          expected: hasProviders && expectation.model ? { pairs: [[expectation.model.providerID, expectation.model.modelID]], providerIds: expectation.providerKeys } : { pairs: [], providerIds: hasProviders ? expectation.providerKeys : [] }
        });
        reply = await sshRunWithStdin(instance, run.command, run.payload, { timeoutMs: 45e3 });
      } catch (err) {
        const detail2 = `failed to reach the remote machine (${err.message}) \u2014 read-back cannot be confirmed`;
        pushLog(id, `verify-auth: ${detail2}`);
        rt(id).lastCred = { state: "unknown", at: Date.now() };
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail: detail2, provider: providerSkipped("read-back interrupted \u2014 definition surface unverified") };
      }
      const view = parseAuthSyncRun(reply.stdout);
      if (reply.code !== 0 || !view.runDone) {
        const detail2 = `remote program did not finish (${reply.code === 0 ? "no RUN_DONE" : `exit ${reply.code ?? "?"}`}) \u2014 read-back cannot be confirmed`;
        pushLog(id, `verify-auth: ${detail2}`);
        rt(id).lastCred = { state: "unknown", at: Date.now() };
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail: detail2, provider: providerSkipped("read-back interrupted \u2014 definition surface unverified") };
      }
      const bind = judgeBindConsistent(view, instance);
      const c = classifyAuthReadback({ view, bindOk: bind.ok, bindReason: bind.reason, baselineFp: pushedFp, controlFp });
      let provider;
      if (expectation.state === "n/a") {
        provider = classifyProviderVerify({
          expectation,
          probe: { docs: [], providers: [], models: [], endpoints: [], envFail: [] },
          effectiveIds: c.effective,
          credentialIds: controlProviders.map((p) => p.id)
        });
      } else if (!bind.ok) {
        provider = providerSkipped(`target binding failed (${bind.reason}) \u2014 definition surface unverified`);
      } else if (view.engine !== "running") {
        provider = providerSkipped(view.engine === "no-password" ? "the engine is running but its API password is unreachable (external instance) \u2014 definition surface unverified" : "engine state unavailable \u2014 definition surface unverified");
      } else {
        provider = classifyProviderVerify({
          expectation,
          probe: view.probe,
          effectiveIds: c.effective,
          credentialIds: controlProviders.map((p) => p.id)
        });
      }
      rt(id).lastCred = { state: c.credentialState, providerState: provider.state, at: Date.now() };
      const live = opts.store.get(instance.id) ?? instance;
      opts.store.update(instance.id, {
        observed: { ...live.observed, auth: { sync: decideAuthSyncV2({ local: controlProviders.map((p) => ({ id: p.id, fp: controlFp[p.id] })).filter((x) => x.fp), probe: { authFile: view.authFile, db: view.db, engine: view.engine, creds: view.creds, credsParseFail: view.credsParseFail } }).sync, at: Date.now() } }
      });
      let detail;
      switch (c.credentialState) {
        case "verified":
          detail = `credentials verified ${c.effective.length}/${total} (read-only re-check of the same instance at the same generation)${c.notes.length ? `; ${c.notes.join("; ")}` : ""}`;
          break;
        case "partial":
          detail = `credentials partially effective ${c.effective.length}/${total}; ${[...c.notes].join("; ")}`;
          break;
        case "refused":
          detail = `credentials not synced: ${c.notes.join("; ") || "binding failed"}`;
          break;
        default:
          detail = `credential state cannot be confirmed: ${c.notes.join("; ") || "read-back evidence unusable"}`;
      }
      pushLog(id, `verify-auth: ${detail}; definition surface ${provider.state}`);
      const ok = c.credentialState === "verified";
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: [], detail, pushedFp, provider };
    },
    logs(id) {
      return rt(id).logs.slice(-LOG_CAP);
    },
    async peerLogs(id, logOpts = {}) {
      const instance = need(id);
      const lines = logOpts.lines && logOpts.lines > 0 ? Math.min(logOpts.lines, 400) : 40;
      const r = await ssh(instance, buildPeerLogCommand(instance.appVersion, instance.instancePort, lines), 3e4);
      const parsed = parsePeerLogs(r.stdout);
      if (r.code !== 0) {
        return { ...parsed, ok: false, error: cleanSshNoise(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}` };
      }
      return { ...parsed, ok: true };
    },
    /** The one sanctioned outside write path into the state table (see the
     *  interface note): the service layer's prune / delete+cleanup jobs
     *  announce `cleaning` so a remounted panel can re-attach. */
    announceState(id, state, detail) {
      setState(id, state, detail);
    },
    ensureAll() {
      for (const instance of opts.store.list()) {
        if (!instance.enabled) {
          setState(instance.id, "disabled");
          continue;
        }
        if (instance.restoreOnStart === false) {
          pushLog(instance.id, "restoreOnStart off: not auto-starting");
          continue;
        }
        void manager.up(instance.id).catch((err) => {
          setState(instance.id, "error", `self-restore failed: ${err.message}`);
        });
      }
    },
    probeColdAll() {
      const now = Date.now();
      for (const instance of opts.store.list()) {
        if (!instance.enabled) continue;
        if (!coldProbeDue(coldProbeAt.get(instance.id), now)) continue;
        coldProbeAt.set(instance.id, now);
        void manager.probe(instance.id).catch((err) => {
          setState(instance.id, "error", `cold probe failed: ${err.message}`);
        });
      }
    },
    dispose() {
      if (!detachedForwards) {
        for (const id of runtimes.keys()) {
          const r = rt(id);
          r.stopping = true;
          stopExternalMonitor(id);
          stopForward(id);
        }
      }
      for (const [port, proxy] of proxies) {
        void proxy.close().catch(() => {
        });
        proxies.delete(port);
      }
    }
  };
  const terminalOnThrow = (id, run) => run().catch((err) => {
    setState(id, "error", err.message);
    throw err;
  });
  const applyInner = manager.apply.bind(manager);
  manager.apply = (id, opts2) => terminalOnThrow(id, () => applyInner(id, opts2));
  const upgradeInner = manager.upgrade.bind(manager);
  manager.upgrade = (id, opts2) => terminalOnThrow(id, () => upgradeInner(id, opts2));
  const upInner = manager.up.bind(manager);
  manager.up = (id, opts2) => terminalOnThrow(id, () => upInner(id, opts2));
  const planInner = manager.plan.bind(manager);
  manager.plan = (id) => terminalOnThrow(id, () => planInner(id));
  return manager;
}

// ../../src/remote-instance/index.ts
init_instance_config();
init_components();
init_remote_instance_push();

// src/service/main.ts
init_paths();

// src/service/remote-instance-ops.ts
import { homedir as homedir5 } from "node:os";
import { randomUUID } from "node:crypto";
import net3 from "node:net";
import { basename as basename2 } from "node:path";
async function firstFreeLocalPort(from = DEFAULT_LOCAL_PORT, window = 40) {
  for (let port = from; port < from + window; port += 1) {
    if (!await isPortListening(port)) return port;
  }
  return from;
}
function isPortListening(port) {
  return new Promise((resolve2) => {
    const socket = net3.connect(port, "127.0.0.1");
    const done = (listening) => {
      socket.destroy();
      resolve2(listening);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(700, () => done(false));
  });
}
function validateInstancePayload(payload) {
  const auth = payload?.sshAuth;
  if (auth !== void 0 && auth !== null && auth !== "key" && auth !== "password") {
    return `invalid sshAuth: ${String(auth)} (accepted: key, password)`;
  }
  const egress = payload?.egress;
  if (egress !== void 0 && egress !== null && egress !== "auto" && egress !== "relay" && egress !== "direct") {
    return `invalid egress: ${String(egress)} (accepted: auto, relay, direct)`;
  }
  const provision = payload?.provision;
  if (provision !== void 0 && provision !== null && provision !== "push" && provision !== "reuse") {
    return `invalid provision: ${String(provision)} (accepted: push, reuse)`;
  }
  const bind = payload?.bind;
  if (bind !== void 0 && bind !== null && bind !== "loopback" && bind !== "lan") {
    return `invalid bind: ${String(bind)} (accepted: loopback, lan)`;
  }
  const keyPath = payload?.sshKeyPath;
  if (keyPath !== void 0 && keyPath !== null && typeof keyPath !== "string") {
    return "invalid sshKeyPath: expected a string (empty string restores the default identity)";
  }
  const alias = payload?.sshAlias;
  if (alias !== void 0 && alias !== null && typeof alias !== "string") {
    return "invalid sshAlias: expected a string (empty string restores the default identity)";
  }
  const scope = payload?.syncScope;
  if (scope !== void 0 && scope !== null) {
    if (typeof scope !== "object" || Array.isArray(scope)) {
      return "invalid syncScope: expected an object (entry name \u2192 push/pull/skip; {} resets to the default)";
    }
    for (const [entry, direction] of Object.entries(scope)) {
      if (!INSTANCE_SYNC_ENTRIES.some((e) => e.entry === entry)) {
        return `invalid syncScope entry: ${entry} (accepted: ${INSTANCE_SYNC_ENTRIES.map((e) => e.entry).join(", ")})`;
      }
      if (!SYNC_ENTRY_DIRECTIONS.includes(direction)) {
        return `invalid syncScope direction for ${entry}: ${String(direction)} (accepted: ${SYNC_ENTRY_DIRECTIONS.join(", ")})`;
      }
    }
  }
  return void 0;
}
function createJobProgress() {
  const progress = { sent: 0, total: 0, steps: [] };
  const frozen = /* @__PURE__ */ new Set();
  let activeKey;
  const openSegment = (key) => {
    let seg = progress.steps.find((s) => s.key === key && !frozen.has(s));
    if (!seg) {
      seg = { key, sent: 0, total: null };
      progress.steps.push(seg);
    }
    return seg;
  };
  const closeSegment = (key) => {
    const seg = progress.steps.find((s) => s.key === key && !frozen.has(s));
    if (seg) frozen.add(seg);
  };
  const recompute = () => {
    progress.sent = progress.steps.reduce((acc, s) => acc + s.sent, 0);
    progress.total = progress.steps.some((s) => s.total === null) ? null : progress.steps.reduce((acc, s) => acc + (s.total ?? 0), 0);
  };
  return {
    progress,
    onStep(key, phase) {
      if (phase === "start") activeKey = key;
      else if (activeKey === key) {
        closeSegment(key);
        activeKey = void 0;
      }
      recompute();
    },
    onProgress(sent, total = null) {
      const seg = openSegment(activeKey ?? "transfer");
      seg.sent = sent;
      if (total !== null && total > 0) seg.total = total;
      recompute();
    }
  };
}
function applyStepEvent(job, key, phase) {
  if (!job.steps) return;
  let step = job.steps.find((s) => s.key === key);
  if (!step) {
    step = { key, state: "pending" };
    job.steps.push(step);
  }
  step.state = phase === "start" ? "active" : phase === "failed" ? "failed" : "done";
}
function seedApplySteps(provision) {
  const keys = provision === "reuse" ? ["runtime", "engine", "app"] : ["probe", "runtime", "engine", "app"];
  return keys.map((key) => ({ key, state: "pending" }));
}
function reconcileStepsAtExit(job, result) {
  if (!job.steps) return;
  const ok = result?.ok !== false;
  for (const step of job.steps) {
    if (step.state === "failed") continue;
    if (ok) step.state = "done";
    else if (step.state === "active") step.state = "failed";
  }
}
function verifyUnavailable(message) {
  return {
    ok: false,
    credentialState: "unknown",
    effective: [],
    failed: [],
    pending: [],
    skippedOauth: [],
    detail: `post-start read-only verification did not complete: ${message} \u2014 re-run verify-auth later`,
    provider: { state: "unknown", checks: [], detail: "verification evidence unavailable \u2014 re-run verify-auth later" }
  };
}
var withStatus = (manager) => (i) => ({
  ...redactInstance(i),
  status: manager.status(i.id) ?? null
});
function createRemoteInstanceOps({
  store,
  manager,
  jobTtlMs = 10 * 6e4,
  latestPack = () => latestPublishedPack(),
  latestEngine = () => latestEngineVersion(),
  sshIdentities = () => enumerateSshIdentities(homedir5()),
  resolveAlias = (alias) => resolveSshAlias(homedir5(), alias)
}) {
  const jobs = /* @__PURE__ */ new Map();
  const prune = () => {
    const cutoff = Date.now() - jobTtlMs;
    for (const [id, job] of jobs) {
      if (job.state !== "running" && job.startedAt < cutoff) jobs.delete(id);
    }
    if (jobs.size > 100) {
      for (const id of jobs.keys()) {
        if (jobs.size <= 100) break;
        if (jobs.get(id)?.state !== "running") jobs.delete(id);
      }
    }
  };
  const start = (fn, instanceId, kind) => {
    prune();
    const jobId = randomUUID();
    const job = { state: "running", startedAt: Date.now(), instanceId, op: kind };
    jobs.set(jobId, job);
    void fn(job).then((result) => {
      job.state = "done";
      job.result = result;
      reconcileStepsAtExit(job, result);
    }).catch((err) => {
      job.state = "error";
      job.error = err.message;
      reconcileStepsAtExit(job, void 0);
    });
    return { status: 202, body: { jobId } };
  };
  const statusFor = (id) => manager.status(id);
  return {
    async handle(op) {
      try {
        store.reload();
      } catch {
      }
      switch (op.op) {
        case "list":
          return { status: 200, body: { instances: store.list().map(withStatus(manager)) } };
        case "add": {
          const body = op.payload;
          if (!body?.host || typeof body.host !== "string") return { status: 400, body: { error: "host is required" } };
          for (const [key, value] of [["port", body.port], ["instancePort", body.instancePort], ["localPort", body.localPort]]) {
            if (value != null && (!Number.isFinite(value) || value < 1 || value > 65535)) {
              return { status: 400, body: { error: `${key} is not a valid port` } };
            }
          }
          const authError = validateInstancePayload(body);
          if (authError) return { status: 400, body: { error: authError } };
          const saved = store.upsert({ ...body, host: body.host });
          return { status: 200, body: { instance: { ...redactInstance(saved), status: statusFor(saved.id) ?? null } } };
        }
        case "patch": {
          const authError = validateInstancePayload(op.payload);
          if (authError) return { status: 400, body: { error: authError } };
          const updated = store.update(op.id, op.payload);
          if (!updated) return { status: 404, body: { error: "no such instance" } };
          return { status: 200, body: { instance: { ...redactInstance(updated), status: statusFor(updated.id) ?? null } } };
        }
        case "delete": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          if (op.payload?.cleanup !== void 0 && typeof op.payload.cleanup !== "boolean") {
            return { status: 400, body: { error: "cleanup must be a boolean" } };
          }
          const cleanup = op.payload?.cleanup === true;
          const cleanupOut = cleanup ? { ok: false, removed: [], kept: [], verified: false, detail: "cleanup was not performed" } : void 0;
          return start(async () => {
            const stopped = { ok: false, detail: "" };
            manager.announceState(op.id, "cleaning", "removing: stopping the instance and cleaning up");
            const down = await manager.down(op.id).catch((err) => ({ ok: false, detail: err.message }));
            stopped.ok = down.ok !== false;
            stopped.detail = down.detail ?? (down.ok === false ? "stop did not report a result" : "");
            manager.announceState(op.id, "cleaning", cleanup ? "removing: clearing old version directories" : "removing: instance stopped, removing the record");
            if (cleanup && cleanupOut) {
              try {
                const pruned = await manager.prune(op.id);
                cleanupOut.ok = pruned.ok !== false;
                cleanupOut.removed = pruned.removed ?? [];
                cleanupOut.kept = pruned.kept ?? [];
                cleanupOut.verified = pruned.ok !== false;
                cleanupOut.detail = pruned.detail ?? "";
              } catch (err) {
                cleanupOut.ok = false;
                cleanupOut.verified = false;
                cleanupOut.detail = err.message;
              }
            }
            store.remove(op.id);
            return { ok: true, record: "removed", stopped, ...cleanup ? { cleanup: cleanupOut } : {} };
          }, op.id, "delete");
        }
        case "prune": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "no such instance" } };
          if (op.payload?.dryRun !== void 0 && typeof op.payload.dryRun !== "boolean") {
            return { status: 400, body: { error: "dryRun must be a boolean" } };
          }
          const dryRun = op.payload?.dryRun === true;
          return start(async () => {
            if (dryRun) return manager.prune(op.id, { dryRun: true });
            const prev = manager.status(op.id);
            manager.announceState(op.id, "cleaning", "clearing old version directories");
            try {
              return await manager.prune(op.id);
            } finally {
              const after = manager.status(op.id);
              if (after?.state === "cleaning") {
                manager.announceState(op.id, prev?.state && prev.state !== "cleaning" ? prev.state : "offline", prev?.detail);
              }
            }
          }, op.id, dryRun ? void 0 : "prune");
        }
        case "plan": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "no such instance" } };
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled \u2014 run ocrc remote set ${op.id} --enabled true first, then check` } };
          return start(() => manager.plan(op.id), op.id, "plan");
        }
        case "apply": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "no such instance" } };
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled \u2014 run ocrc remote set ${op.id} --enabled true first, then install` } };
          if (op.payload?.confirm !== true) {
            return { status: 409, body: { error: "writing to the remote host requires explicit confirmation (confirm: true)", dryRun: true } };
          }
          return start((job) => {
            const mode = inst.provision === "reuse" && op.payload?.force !== true ? "reuse" : "push";
            job.steps = seedApplySteps(mode);
            job.stepsMode = mode;
            const bytes = createJobProgress();
            job.progress = bytes.progress;
            return manager.apply(op.id, {
              force: op.payload?.force === true,
              onStep: (key, phase) => {
                applyStepEvent(job, key, phase);
                bytes.onStep(key, phase);
              },
              onProgress: (sent, total) => bytes.onProgress(sent, total)
            });
          }, op.id, "apply");
        }
        case "upgrade": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "no such instance" } };
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled \u2014 run ocrc remote set ${op.id} --enabled true first, then upgrade` } };
          const engineOnly = op.payload?.engineOnly;
          if (engineOnly !== void 0 && typeof engineOnly !== "boolean") {
            return { status: 400, body: { error: "invalid engineOnly: expected a boolean" } };
          }
          if (engineOnly === true && op.payload?.to !== void 0) {
            return { status: 400, body: { error: "engineOnly cannot be combined with an explicit target version" } };
          }
          if (engineOnly === true && op.payload?.keepOld === true) {
            return { status: 400, body: { error: "engineOnly cannot be combined with keepOld" } };
          }
          const to = !engineOnly && typeof op.payload?.to === "string" ? op.payload.to.trim() : "";
          if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
            return { status: 400, body: { error: `invalid to: ${to} (expected x.y.z)` } };
          }
          return start((job) => {
            const mode = inst.provision === "reuse" ? "reuse" : "push";
            job.steps = seedApplySteps(mode);
            job.stepsMode = mode;
            const bytes = createJobProgress();
            job.progress = bytes.progress;
            return manager.upgrade(op.id, {
              ...engineOnly ? { engineOnly: true } : { ...to ? { to } : {}, ...op.payload?.keepOld === true ? { keepOld: true } : {} },
              onStep: (key, phase) => {
                applyStepEvent(job, key, phase);
                bytes.onStep(key, phase);
              },
              onProgress: (sent, total) => bytes.onProgress(sent, total)
            });
          }, op.id, "upgrade");
        }
        case "up": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "no such instance" } };
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled \u2014 run ocrc remote set ${op.id} --enabled true first, then start` } };
          return start(async () => {
            const up = await manager.up(op.id, op.payload?.confirm === true ? { yes: true } : {});
            if (up.needsConsent === true || up.ok === false) return up;
            try {
              const verify = await manager.verifyAuth(op.id);
              return { ...up, verify };
            } catch (err) {
              return { ...up, verify: verifyUnavailable(err.message) };
            }
          }, op.id, "up");
        }
        case "down":
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.down(op.id), op.id);
        case "probe":
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.probe(op.id), op.id);
        case "status": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          const status = statusFor(op.id);
          if (!status) return { status: 404, body: { error: "no such instance" } };
          const live = await manager.probe(op.id);
          if (status.state === "disabled") {
            return { status: 200, body: { status: { ...status, detail: live.detail ?? status.detail } } };
          }
          if (live.online) {
            return {
              status: 200,
              body: {
                status: {
                  ...status,
                  state: "online",
                  detail: live.version ? `OpenChamber ${live.version} (live probe)` : live.detail ?? status.detail
                }
              }
            };
          }
          return {
            status: 200,
            body: {
              status: {
                ...status,
                state: status.state === "online" ? "offline" : status.state,
                detail: live.detail ?? status.detail
              }
            }
          };
        }
        case "logs": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          const lines = manager.logs(op.id);
          const tail = Number(op.tail ?? 100);
          return { status: 200, body: { lines: Number.isFinite(tail) && tail > 0 ? lines.slice(-tail) : lines } };
        }
        case "peerlog": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.peerLogs(op.id, { lines: op.lines }), op.id);
        }
        case "url": {
          const instance = store.get(op.id);
          if (!instance) return { status: 404, body: { error: "no such instance" } };
          return {
            status: 200,
            body: { url: `http://127.0.0.1:${instance.localPort}`, online: manager.status(op.id)?.state === "online" }
          };
        }
        case "pairlink": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          for (const field of ["address", "sudoPassword"]) {
            const v = op.payload?.[field];
            if (v !== void 0 && typeof v !== "string") {
              return { status: 400, body: { error: `${field} must be a string` } };
            }
          }
          const address = op.payload?.address?.trim();
          const sudoPassword = op.payload?.sudoPassword;
          return start(() => manager.pairLink(op.id, {
            ...address ? { address } : {},
            ...sudoPassword ? { sudoPassword } : {}
          }), op.id);
        }
        case "laninfo": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.lanInfo(op.id), op.id);
        }
        case "lanclose": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          const pw = op.payload?.sudoPassword;
          if (pw !== void 0 && typeof pw !== "string") {
            return { status: 400, body: { error: "sudoPassword must be a string" } };
          }
          return start(() => manager.closeLanPort(op.id, pw ? { sudoPassword: pw } : {}), op.id);
        }
        case "defaults": {
          const localPort = await firstFreeLocalPort();
          const [latest, engineLatest] = await Promise.all([latestPack(), latestEngine()]);
          return {
            status: 200,
            body: {
              localPort,
              instancePort: DEFAULT_INSTANCE_PORT,
              appVersion: DEFAULT_APP_VERSION,
              latestPack: latest.ok ? { version: latest.pack.version } : { error: latest.error },
              // The add form's default pin follows the same derivation chain
              // (tracking the control host's own engine) instead of a stale
              // hard-coded constant — panel and CLI defaults must agree.
              enginePin: resolveEnginePin(),
              engineLatest: engineLatest.ok ? { version: engineLatest.version } : { error: engineLatest.error },
              nodeRuntime: NODE_RUNTIME.version,
              // Two records must not share the control-side forward port, so the
              // suggestion also avoids what the store already claims.
              taken: store.list().map((i) => i.localPort)
            }
          };
        }
        case "uipassword": {
          const instance = store.get(op.id);
          if (!instance) return { status: 404, body: { error: "no such instance" } };
          if (!instance.uiPassword) return { status: 404, body: { error: "this instance has no UI password" } };
          return { status: 200, body: { uiPassword: instance.uiPassword, url: `http://127.0.0.1:${instance.localPort}` } };
        }
        case "configdiff": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.configDiff(op.id), op.id);
        }
        case "syncconfig": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          for (const field of ["deletes", "keyDeletes", "only"]) {
            const value = op.payload?.[field];
            if (value !== void 0 && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
              return { status: 400, body: { error: `${field} must be a string[]` } };
            }
          }
          return start(() => manager.syncConfig(op.id, {
            deletes: op.payload?.deletes,
            keyDeletes: op.payload?.keyDeletes,
            only: op.payload?.only,
            dryRun: op.payload?.dryRun === true
          }), op.id);
        }
        case "pullfiles": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          const paths = op.payload?.paths;
          if (paths !== void 0 && (!Array.isArray(paths) || paths.some((v) => typeof v !== "string"))) {
            return { status: 400, body: { error: "paths must be a string[]" } };
          }
          return start(() => manager.pullFiles(op.id, {
            paths,
            dryRun: op.payload?.dryRun === true
          }), op.id);
        }
        case "ignoreadd":
        case "ignoreremove": {
          const instance = store.get(op.id);
          if (!instance) return { status: 404, body: { error: "no such instance" } };
          const pattern = op.payload?.pattern;
          if (typeof pattern !== "string" || !pattern.trim() || pattern.length > 256) {
            return { status: 400, body: { error: "pattern must be 1-256 characters" } };
          }
          const current = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS];
          const next = op.op === "ignoreadd" ? sanitizeIgnorePaths([...current, pattern.trim()]) : current.filter((p) => p !== pattern.trim());
          store.update(op.id, { ignorePaths: next });
          return { status: 200, body: { ignorePaths: next } };
        }
        case "syncauth": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.syncAuth(op.id), op.id);
        }
        case "extlist": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.extensionsList(op.id), op.id);
        }
        case "extsync": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          const ids = op.payload?.ids;
          if (ids !== void 0) {
            if (!Array.isArray(ids) || ids.some((v) => typeof v !== "string")) {
              return { status: 400, body: { error: "ids must be a string[]" } };
            }
            if (ids.length > 64) return { status: 400, body: { error: "ids must contain at most 64 entries" } };
            if (ids.some((v) => v.length < 1 || v.length > 128)) {
              return { status: 400, body: { error: "each extension id must be 1-128 characters" } };
            }
          }
          if (op.payload?.carryGrants !== void 0 && typeof op.payload.carryGrants !== "boolean") {
            return { status: 400, body: { error: "carryGrants must be a boolean" } };
          }
          if (op.payload?.dryRun !== void 0 && typeof op.payload.dryRun !== "boolean") {
            return { status: 400, body: { error: "dryRun must be a boolean" } };
          }
          return start((job) => {
            if (op.payload?.dryRun === true) {
              return manager.syncExtensions(op.id, {
                ids,
                carryGrants: op.payload?.carryGrants,
                dryRun: true
              });
            }
            const bytes = createJobProgress();
            job.progress = bytes.progress;
            return manager.syncExtensions(op.id, {
              ids,
              carryGrants: op.payload?.carryGrants,
              dryRun: false,
              onProgress: (sent) => bytes.onProgress(sent)
            });
          }, op.id);
        }
        case "prefsinfo": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          return start(() => manager.prefsInfo(op.id), op.id);
        }
        case "prefssync": {
          if (!store.get(op.id)) return { status: 404, body: { error: "no such instance" } };
          const files = op.payload?.files;
          if (files !== void 0) {
            if (!Array.isArray(files) || files.some((v) => typeof v !== "string")) {
              return { status: 400, body: { error: "files must be a string[]" } };
            }
            const unknown = files.filter((file) => !PREFS_CARRY_FILES.includes(file));
            if (unknown.length > 0) {
              return { status: 400, body: { error: `unknown preference files: ${unknown.join(", ")} (accepted: ${PREFS_CARRY_FILES.join(", ")})` } };
            }
          }
          if (op.payload?.dryRun !== void 0 && typeof op.payload.dryRun !== "boolean") {
            return { status: 400, body: { error: "dryRun must be a boolean" } };
          }
          return start((job) => {
            if (op.payload?.dryRun === true) {
              return manager.syncPrefs(op.id, {
                files,
                dryRun: true
              });
            }
            const bytes = createJobProgress();
            job.progress = bytes.progress;
            return manager.syncPrefs(op.id, {
              files,
              dryRun: false,
              onProgress: (sent) => bytes.onProgress(sent)
            });
          }, op.id);
        }
        case "job": {
          let job;
          let jobKey;
          if ("jobId" in op) {
            job = jobs.get(op.jobId);
            jobKey = op.jobId;
          } else {
            prune();
            const writeOps = /* @__PURE__ */ new Set(["apply", "upgrade", "up", "prune", "delete"]);
            let runningWrite;
            let runningPlan;
            let terminalWrite;
            let terminalPlan;
            for (const [key, j] of jobs) {
              if (j.instanceId !== op.id) continue;
              if (j.op === void 0) continue;
              const isWrite = writeOps.has(j.op);
              if (!isWrite && j.op !== "plan") continue;
              if (j.state === "running") {
                if (isWrite) {
                  if (!runningWrite || j.startedAt >= runningWrite.job.startedAt) runningWrite = { key, job: j };
                } else if (!runningPlan || j.startedAt >= runningPlan.job.startedAt) {
                  runningPlan = { key, job: j };
                }
              } else if (isWrite) {
                if (!terminalWrite || j.startedAt >= terminalWrite.job.startedAt) terminalWrite = { key, job: j };
              } else if (!terminalPlan || j.startedAt >= terminalPlan.job.startedAt) {
                terminalPlan = { key, job: j };
              }
            }
            const running = runningWrite ?? runningPlan;
            const terminal = terminalWrite ?? terminalPlan;
            job = (running ?? terminal)?.job;
            jobKey = (running ?? terminal)?.key;
          }
          if (!job) {
            return { status: 404, body: { error: "jobId" in op ? "no such instance" : "no job for this instance" } };
          }
          return {
            status: 200,
            body: {
              // The poll already knows its jobId; the re-attach reply needs it
              // to resume the normal poll loop after a remount.
              jobId: jobKey,
              // `op`: which runner this job belongs to — the re-attach path
              // needs it to recognize a re-attached delete job and render its
              // page verdict banner (the card dies with the record before any
              // card-scoped verdict could render).
              job: {
                op: job.op,
                state: job.state,
                result: job.result,
                error: job.error,
                startedAt: job.startedAt,
                steps: job.steps ? { mode: job.stepsMode ?? "push", items: job.steps } : void 0,
                progress: job.progress
              },
              // The operation console stream: the instance's control-side log while
              // the job runs (and once more on the final poll). This is the same
              // log `op:logs` serves — milestones the manager itself wrote, never
              // raw ssh output.
              logTail: job.instanceId ? manager.logs(job.instanceId).slice(-120) : void 0
            }
          };
        }
        case "sshidentities": {
          const wanted = typeof op.resolve === "string" ? op.resolve.trim() : "";
          if (wanted) {
            const resolution = await resolveAlias(wanted);
            return { status: 200, body: { resolution } };
          }
          const list = sshIdentities();
          const recent = [...new Set(store.list().map((i) => (i.sshKeyPath ?? "").trim()).filter(Boolean))].filter((p) => !list.candidates.some((c) => c.value === p)).map((p) => ({ kind: "key", value: p, label: basename2(p), recent: true }));
          return { status: 200, body: { ...list, candidates: [...list.candidates, ...recent] } };
        }
        default: {
          const exhaustive = op;
          return { status: 400, body: { error: `unknown op: ${JSON.stringify(exhaustive)}` } };
        }
      }
    },
    dispose() {
      jobs.clear();
    }
  };
}

// src/service/park-cwd.ts
init_paths();
import { mkdirSync as mkdirSync11 } from "node:fs";
import { homedir as homedir6 } from "node:os";
function parkProcessCwd() {
  const preferred = ocrcHome();
  const candidates = [preferred, homedir6()];
  for (const dir of candidates) {
    try {
      if (dir === preferred) mkdirSync11(dir, { recursive: true });
      process.chdir(dir);
      return;
    } catch {
    }
  }
}

// src/service/main.ts
parkProcessCwd();
var PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT ?? 0);
var TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
var INSECURE_NO_AUTH = process.env.OCRC_SERVICE_INSECURE_NO_AUTH === "1" || process.env.OCRC_SERVICE_INSECURE_NO_AUTH === "true";
var MAX_REQUEST_BODY_BYTES = 1024 * 1024;
var remoteInstances = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false });
var remoteManager = createRemoteInstanceManager({ store: remoteInstances, tunnelOwner: "external" });
var remoteOps = createRemoteInstanceOps({ store: remoteInstances, manager: remoteManager });
function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { "content-type": "application/json", "content-length": buf.length });
  res.end(buf);
}
var BodyTooLarge = class extends Error {
};
async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    const buf = c;
    total += buf.length;
    if (total > MAX_REQUEST_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
}
var server = http2.createServer(async (req, res) => {
  if (!TOKEN && !INSECURE_NO_AUTH) {
    json(res, 401, {
      error: "service token not configured \u2014 set OPENCHAMBER_SERVICE_TOKEN (openchamber launches this service with one); to run an explicitly unauthenticated loopback (dev/tests only), set OCRC_SERVICE_INSECURE_NO_AUTH=1"
    });
    return;
  }
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      json(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/remote-instance") {
      const body = await readBody(req);
      if (!body?.op) {
        json(res, 400, { error: "op required" });
        return;
      }
      const reply = await remoteOps.handle(body);
      json(res, reply.status, reply.body);
      return;
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof BodyTooLarge) {
      res.writeHead(413, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: `payload too large (limit ${MAX_REQUEST_BODY_BYTES} bytes)` }));
      return;
    }
    json(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});
if (process.env.OPENCHAMBER_SERVICE_PORT === void 0 || process.env.OPENCHAMBER_SERVICE_PORT === "") {
  console.error("[ocrc] OPENCHAMBER_SERVICE_PORT missing \u2014 not launched by openchamber?");
  process.exit(1);
}
server.listen(PORT, "127.0.0.1", () => {
  const addr = server.address();
  const bound = addr && typeof addr !== "string" ? addr.port : PORT;
  console.log(`[ocrc] service listening on 127.0.0.1:${bound}`);
  remoteManager.ensureAll();
  remoteManager.probeColdAll();
});
var shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  remoteInstances.flush();
  remoteOps.dispose();
  remoteManager.dispose();
}
process.on("SIGTERM", () => {
  shutdown();
  process.exit(0);
});
process.on("SIGINT", () => {
  shutdown();
  process.exit(0);
});
export {
  MAX_REQUEST_BODY_BYTES
};
