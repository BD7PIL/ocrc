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

// ../../src/core/remote-instance.ts
function engineErrorLine(reason) {
  const why = reason?.trim() || "\u539F\u56E0\u672A\u77E5";
  return /OpenCode 版本(?:都)?不符合要求（需要 v2/.test(why) ? why : `OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF09\uFF1A${why}`;
}
function provisionActions(f) {
  const appOk = !!f.app && f.app === f.targetAppVersion;
  if (f.provision === "reuse") {
    const out2 = ["\u590D\u7528\u5DF2\u5B89\u88C5\uFF1A\u4E0D\u63A8\u9001\u4EFB\u4F55\u5B57\u8282\uFF08\u8FD0\u884C\u65F6 / OpenChamber / OpenCode \u90FD\u4FDD\u6301\u8FDC\u7A0B\u673A\u5668\u73B0\u72B6\uFF09"];
    if (!f.runtime) out2.push("FAIL \u8FD0\u884C\u65F6\u7F3A\u5931\u2014\u2014\u590D\u7528\u5DF2\u5B89\u88C5\u4E0B\u65E0\u6CD5\u7EE7\u7EED\uFF0C\u628A\u5B89\u88C5\u65B9\u5F0F\u6539\u56DE\u300C\u63A8\u9001\u5B89\u88C5\u300D");
    if (!appOk) out2.push(`FAIL OpenChamber \u7F3A\u5931\u6216\u7248\u672C\u4E0D\u7B26\uFF08\u8FDC\u7A0B\u673A\u5668 ${f.app ?? "\u7F3A\u5931"} \u2260 ${f.targetAppVersion}\uFF09\u2014\u2014\u6539\u56DE\u300C\u63A8\u9001\u5B89\u88C5\u300D`);
    if (!f.engineOk) out2.push(`FAIL ${engineErrorLine(f.engineError)}`);
    if (f.runtime && appOk && f.engineOk) out2.push("\u68C0\u67E5\u901A\u8FC7\uFF0C\u53EF\u4EE5\u76F4\u63A5\u542F\u52A8");
    return out2;
  }
  const out = [];
  if (!f.runtime) out.push(`\u63A8\u9001\u8FD0\u884C\u65F6 node v${f.runtime ?? NODE_RUNTIME.version}\uFF08\u63A7\u5236\u7AEF\u5DF2\u5907\u4EF6\uFF0C\u79BB\u7EBF\uFF09`);
  if (!appOk) out.push(`\u63A8\u9001 OpenChamber ${f.targetAppVersion} \u5230 ~/.ocrc/remote/openchamber/${f.targetAppVersion}\uFF08\u6309\u7248\u672C\u5206\u76EE\u5F55\uFF1B\u5347\u7EA7\u6210\u529F\u540E\u81EA\u52A8\u6E05\u7406\u65E7\u7248\u672C\u69FD\u4F4D\uFF0C--keep-old \u53EF\u4FDD\u7559\uFF09`);
  if (f.runtime && appOk) out.push("\u8FD0\u884C\u65F6\u4E0E OpenChamber \u90FD\u5728\u4F4D\uFF0C\u63A8\u9001\u4F1A\u8DF3\u8FC7");
  if (!f.engineOk) {
    const pin = f.enginePin ?? DEFAULT_ENGINE_PIN;
    const tail = f.engineSourceNote ? `\uFF08${f.engineSourceNote}\uFF1B\u8FDC\u7A0B\u673A\u5668\u73B0\u6709 v1 \u4E00\u5F8B\u4E0D\u52A8\uFF09` : "\uFF08\u8FDC\u7A0B\u673A\u5668\u73B0\u6709 v1 \u4E00\u5F8B\u4E0D\u52A8\uFF09";
    out.push(`\u5B89\u88C5\u9501\u5B9A\u7248\u672C\u7684 OpenCode ${pin} \u5230 ~/.ocrc/remote/engine/opencode${tail}`);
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
  if (!o.relayAllowed) return { relay: false, reason: "relay \u5DF2\u5173\u95ED" };
  if (mode === "direct") return { relay: false, reason: "\u6309\u914D\u7F6E\u76F4\u8FDE" };
  if (mode === "relay") return { relay: true, reason: "\u6309\u914D\u7F6E\u7ECF\u672C\u673A\u8F6C\u53D1" };
  switch (o.probe) {
    case "direct":
      return { relay: false, reason: "\u8FDC\u7A0B\u673A\u5668\u81EA\u5DF1\u80FD\u51FA\u7F51" };
    case "dns-only":
      return { relay: true, reason: "\u8FDC\u7A0B\u673A\u5668\u6709\u8DEF\u7531\u4F46 DNS \u4E0D\u901A" };
    case "none":
      return { relay: true, reason: "\u8FDC\u7A0B\u673A\u5668\u51FA\u4E0D\u4E86\u7F51" };
    default:
      return { relay: true, reason: "\u63A2\u6D4B\u672A\u6210\u529F\u2014\u2014\u4FDD\u5B88\u7ECF\u672C\u673A\u8F6C\u53D1" };
  }
}
function decideUpgrade(o) {
  const to = o.to?.trim();
  if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
    return { action: "refuse", to: o.from, detail: `\u76EE\u6807\u7248\u672C\u4E0D\u5408\u6CD5\uFF1A${to}\uFF08\u8981 x.y.z\uFF09` };
  }
  const target = to ?? (o.latest && "version" in o.latest ? o.latest.version : void 0);
  if (!target) {
    const reason = o.latest && "error" in o.latest ? o.latest.error : "\u6CA1\u6709\u6E20\u9053\u4FE1\u606F";
    return { action: "refuse", to: o.from, detail: `\u67E5\u4E0D\u5230\u6E20\u9053\u6700\u65B0\u5305\uFF08${reason}\uFF09\u2014\u2014\u4E0D\u5199\u4EFB\u4F55\u4E1C\u897F\uFF1B\u53EF\u663E\u5F0F\u6307\u5B9A\u7248\u672C` };
  }
  if (o.from === target) {
    return { action: "noop", to: target, detail: `\u5DF2\u7ECF\u662F\u8FD9\u4E00\u7248\uFF1A${target}` };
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
    return { ok: false, error: `\u8FDC\u7A0B\u673A\u5668\u4E0A\u6CA1\u6709\u627E\u5230\u7B26\u5408\u8981\u6C42\u7684 OpenCode v2\uFF08\u5019\u9009\uFF1A${DEFAULT_ENGINE_CANDIDATES.join(", ")}\uFF09`, seen: [] };
  }
  const seen = candidates.map((c) => `${c.path} \u2192 ${c.raw || "\uFF08\u7248\u672C\u672A\u77E5\uFF09"}`).join("\uFF1B");
  return {
    ok: false,
    error: `\u8FDC\u7A0B\u673A\u5668\u4E0A\u7684 OpenCode \u7248\u672C\u90FD\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF0C\u4E14 \u2265 ${MIN_ENGINE_VERSION}\uFF09\uFF1A${seen}`,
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
    throw new Error("bind=lan \u4F1A\u628A\u5B9E\u4F8B\u66B4\u9732\u5230\u8FDC\u7A0B\u673A\u5668\u5C40\u57DF\u7F51\uFF0C\u5FC5\u987B\u5148\u8BBE\u7F6E\u754C\u9762\u5BC6\u7801\uFF08\u65E0 TLS\uFF0C\u5BC6\u7801\u662F\u552F\u4E00\u95E8\uFF09");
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
    // renderExports drops undefined: 没给 relayHost 就一个字都不注入，
    // 跟随 app 默认（被动 hosting 允许，relay 状态由它自己的配置跨重启存活）。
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
    "-o",
    "StrictHostKeyChecking=no",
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
    `if [ ! -x ${node} ]; then echo terminal-unavailable: \u8FD0\u884C\u65F6\u4E0D\u5728\u4F4D; exit 0; fi`,
    `for d in ${nested} ${hoisted}; do`,
    '  [ -d "$d" ] || continue',
    `  ${node} -e "${js}" "$d"`,
    "  exit 0",
    "done",
    "echo terminal-unavailable: \u5E94\u7528\u6811\u91CC\u6CA1\u6709 node-pty"
  ].join("\n");
}
function parseTerminalProbe(stdout) {
  const line = (stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  if (line === "terminal-ok") return { ok: true };
  const reason = line.startsWith("terminal-unavailable:") ? line.slice("terminal-unavailable:".length).trim() : line || "\uFF08\u65E0\u8F93\u51FA\uFF09";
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
    "-o",
    "StrictHostKeyChecking=no",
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
  if (!payload || typeof payload !== "object") return { ok: false, error: "\u5B9E\u4F8B\u6CA1\u6709\u8FD4\u56DE OpenCode \u517C\u5BB9\u6027" };
  const state = String(payload.state ?? "");
  const version = normalizeEngineVersion(String(payload.version ?? ""));
  const binary = String(payload.binary ?? "");
  if (state !== "compatible") {
    const terminal = state === "incompatible";
    return { ok: false, error: `\u5B9E\u4F8B\u7684 OpenCode \u517C\u5BB9\u6027 state=${state || "\uFF08\u7A7A\uFF09"}\uFF08\u9700\u8981 compatible\uFF09`, state: state || void 0, terminal };
  }
  if (!isSupportedEngineVersion(version)) {
    return { ok: false, error: `\u5B9E\u4F8B\u7528\u7684 OpenCode ${version || "\uFF08\u7248\u672C\u672A\u77E5\uFF09"} \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF0C\u4E14 \u2265 ${MIN_ENGINE_VERSION}\uFF09${binary ? `\uFF1B\u4E8C\u8FDB\u5236 ${binary}` : ""}`, terminal: true };
  }
  if (!binary.startsWith("/")) {
    return { ok: false, error: `\u5B9E\u4F8B\u62A5\u7684 OpenCode \u8DEF\u5F84\u4E0D\u662F\u7EDD\u5BF9\u8DEF\u5F84\uFF1A${binary || "\uFF08\u7A7A\uFF09"}`, terminal: true };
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
  if (!payload || typeof payload !== "object") return { ok: false, error: "\u5B9E\u4F8B\u6CA1\u6709\u8FD4\u56DE\u7248\u672C\u4FE1\u606F" };
  const version = String(payload.openchamberVersion ?? "");
  if (payload.status !== "ok" || !version) {
    return { ok: false, error: `\u5B9E\u4F8B\u7248\u672C\u54CD\u5E94\u4E0D\u662F OpenChamber\uFF08\u6536\u5230 ${JSON.stringify(payload).slice(0, 120)}\uFF09` };
  }
  const capabilities = payload.compatibility?.capabilities ?? [];
  if (!capabilities.includes(REQUIRED_INSTANCE_CAPABILITY)) {
    return { ok: false, error: `\u5B9E\u4F8B\u7F3A\u5C11\u80FD\u529B ${REQUIRED_INSTANCE_CAPABILITY}\uFF08\u7248\u672C ${version}\uFF09\u2014\u2014\u5347\u7EA7\u5B9E\u4F8B` };
  }
  if (Number(version.split(".")[0]) < 2) return { ok: false, error: `\u5B9E\u4F8B\u7248\u672C ${version} \u8FC7\u65E7\uFF08\u9700\u8981 major=2\uFF09` };
  return { ok: true, version, capabilities, serverId: payload.serverId };
}
var PROXY_DEFAULTS, EGRESS_DEFAULT, EGRESS_PROBE_URL, RECONNECT_DEFAULTS, DEFAULT_APP_VERSION, DEFAULT_INSTANCE_PORT, DEFAULT_LOCAL_PORT, MIN_ENGINE_VERSION, ENGINE_MAJOR, DEFAULT_ENGINE_PIN, NODE_RUNTIME, APP_CLI_REL, DEFAULT_ENGINE_CANDIDATES, q, REQUIRED_INSTANCE_CAPABILITY;
var init_remote_instance = __esm({
  "../../src/core/remote-instance.ts"() {
    "use strict";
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
  ring.push(line);
  if (ring.length > RING_SIZE) ring.shift();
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
var LEVELS, DEFAULT_MAX_LOG_BYTES, logFileReady, RING_SIZE, ring;
var init_logger = __esm({
  "../../src/utils/logger.ts"() {
    "use strict";
    init_paths();
    LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
    DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
    logFileReady = false;
    RING_SIZE = 500;
    ring = [];
  }
});

// ../../src/core/remote-common.ts
function parseGlibcVersion(firstLine) {
  const m = firstLine?.match(/(\d+\.\d+)/);
  return m?.[1];
}
function nextRetryDelay(attempt) {
  return Math.min(6e4, 2e3 * 2 ** Math.max(0, attempt - 1));
}
function compareSemver(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  }
  return 0;
}
var init_remote_common = __esm({
  "../../src/core/remote-common.ts"() {
    "use strict";
  }
});

// ../../src/utils/tar.ts
import { mkdirSync as mkdirSync3 } from "node:fs";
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
  mkdirSync3(opts.destDir, { recursive: true });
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
import { existsSync as existsSync2, mkdirSync as mkdirSync4, readFileSync as readFileSync3, writeFileSync as writeFileSync2, rmSync, chmodSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join5 } from "node:path";
function bundleDir() {
  return process.env.OCRC_BUNDLE_DIR ?? join5(binCacheRoot(), "bundle");
}
function readBundleManifest(dir = bundleDir()) {
  const p = join5(dir, "manifest.json");
  if (!existsSync2(p)) return void 0;
  try {
    return JSON.parse(readFileSync3(p, "utf-8"));
  } catch {
    return void 0;
  }
}
function bundleArtifactPath(version, target, dir = bundleDir()) {
  return join5(dir, `cli-${target}-${version}.tgz`);
}
function takeBundleArtifact(version, target, dir = bundleDir()) {
  const file = bundleArtifactPath(version, target, dir);
  if (!existsSync2(file)) return void 0;
  const digest = readBundleManifest(dir)?.digests?.[target]?.sha512;
  if (!digest) {
    log3.warn(`bundle has ${file} but no digest for ${target} \u2014 ignoring it (unverified bytes are not worth using)`);
    return void 0;
  }
  const expected = digest.startsWith("sha512-") ? digest.slice(7) : digest;
  const actual = createHash("sha512").update(readFileSync3(file)).digest("base64");
  if (actual !== expected) {
    throw new Error(`bundle artifact digest mismatch for ${target}@${version}\uFF1A${file} \u4E0D\u662F CI \u4EA7\u51FA\u7684\u90A3\u4E00\u4EFD\uFF08\u62D2\u7EDD\u4F7F\u7528\uFF09`);
  }
  return { file, sha512: actual };
}
function binCacheRoot() {
  const ocrcHome2 = process.env.OCRC_HOME ?? join5(homedir2(), ".ocrc");
  return join5(ocrcHome2, "bin-cache");
}
function npmTargetFor(platform, arch) {
  const a = arch === "arm64" || arch === "aarch64" ? "arm64" : "x64";
  return `${platform}-${a}`;
}
function verifyIntegrity(file, integrity) {
  const expected = integrity.startsWith("sha512-") ? integrity.slice(7) : integrity;
  const actual = createHash("sha512").update(readFileSync3(file)).digest("base64");
  return actual === expected;
}
function proxyAwareFetch(url, timeoutMs) {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (proxy) log3.warn(`HTTPS_PROXY=${proxy} is set but not applied to registry fetch (no proxy agent dependency); direct fetch attempted`);
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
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
  const dir = join5(root, version);
  const dest = join5(dir, `cli-${target}-${version}.tgz`);
  if (existsSync2(dest)) {
    log3.info(`cache hit: ${dest}`);
    return dest;
  }
  mkdirSync4(dir, { recursive: true });
  const bundled = takeBundleArtifact(version, target);
  if (bundled) {
    writeFileSync2(dest, readFileSync3(bundled.file), { mode: 420 });
    log3.info(`bundle hit: ${bundled.file} \u2192 ${dest}\uFF08sha512 \u6821\u9A8C\u901A\u8FC7\uFF0C\u672A\u8D70\u7F51\u7EDC\uFF09`);
    return dest;
  }
  const integrity = await fetchIntegrity(version, target);
  const url = `${REGISTRY}/@opencode/cli-${target}/-/cli-${target}-${version}.tgz`;
  log3.info(`downloading ${url}`);
  const res = await proxyAwareFetch(url, timeoutMs);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${dest}.part`;
  writeFileSync2(tmp, buf);
  if (!verifyIntegrity(tmp, integrity)) {
    rmSync(tmp, { force: true });
    throw new Error(`integrity mismatch for cli-${target}@${version} \u2014 cache poisoned?`);
  }
  writeFileSync2(dest, buf, { mode: 420 });
  rmSync(tmp, { force: true });
  return dest;
}
async function extractBinary(tgzPath, destDir) {
  mkdirSync4(destDir, { recursive: true });
  await extractTarArchive({ tgzPath, destDir, members: ["package/bin/opencode"] });
  const bin = join5(destDir, "package", "bin", "opencode");
  if (!existsSync2(bin)) throw new Error(`binary missing after extract: ${bin}`);
  chmodSync(bin, 493);
  return bin;
}
function resolveV2Pin() {
  return process.env.OCRC_V2_PIN ?? void 0;
}
var log3, REGISTRY;
var init_bin_cache = __esm({
  "../../src/core/bin-cache.ts"() {
    "use strict";
    init_logger();
    init_tar();
    log3 = createLogger("bin-cache");
    REGISTRY = "https://registry.npmjs.org";
  }
});

// ../../src/core/ssh-askpass.ts
import { chmodSync as chmodSync2, mkdirSync as mkdirSync5, writeFileSync as writeFileSync3 } from "node:fs";
import { join as join6 } from "node:path";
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
  return join6(home, "ssh");
}
function ensureAskpassFiles(dir = askpassDir(), platform = process.platform) {
  const wrapper = platform === "win32" ? join6(dir, "askpass.cmd") : join6(dir, "askpass.sh");
  if (written.has(wrapper)) return wrapper;
  mkdirSync5(dir, { recursive: true, mode: 448 });
  if (platform === "win32") {
    writeFileSync3(join6(dir, "askpass.ps1"), askpassPowerShellScript());
    writeFileSync3(wrapper, askpassCmdWrapper());
  } else {
    writeFileSync3(wrapper, askpassShellScript(), { mode: 448 });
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
    [ASKPASS_VALUE_ENV]: String(spec.sshPassword).trim()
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
  existsSync as existsSync3,
  mkdirSync as mkdirSync6,
  readFileSync as readFileSync4,
  renameSync as renameSync3,
  rmSync as rmSync2,
  statSync as statSync3,
  writeFileSync as writeFileSync4
} from "node:fs";
import { dirname as dirname2, join as join7, win32 as win32Path } from "node:path";
function appCacheDir(appVersion) {
  return join7(binCacheRoot(), "remote-app", appVersion);
}
function appTreeDir(appVersion) {
  return join7(appCacheDir(appVersion), "tree");
}
function appPayloadPath(appVersion) {
  return join7(appCacheDir(appVersion), `app-${appVersion}.tar.gz`);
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
  return join7(appCacheDir(appVersion), appPackName(appVersion, tier));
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
  if (!existsSync3(file) || !existsSync3(marker)) return void 0;
  const sha = readFileSync4(marker, "utf-8").trim();
  if (!sha || sha512Base64(file) !== sha) return void 0;
  return { sha, shaHex: sha512Hex(file) };
}
async function ensureAppPack(appVersion, tier, opts = {}) {
  const file = appPackPath(appVersion, tier);
  const marker = `${file}.sha512`;
  if (!opts.force) {
    const cached = verifiedPack(file, marker);
    if (cached) return { file, bytes: statSync3(file).size, sha: cached.sha, shaHex: cached.shaHex, prepared: false, tier };
  }
  for (const dir of [opts.packDir, process.env.OCRC_PACK_DIR].filter((d) => !!d?.trim())) {
    const candidate = join7(dir, appPackName(appVersion, tier));
    if (!existsSync3(candidate)) continue;
    const sha = sha512Base64(candidate);
    mkdirSync6(dirname2(file), { recursive: true });
    copyFileSync(candidate, file);
    writeFileSync4(marker, `${sha}
`);
    opts.onLog?.(`\u5E94\u7528\u5305\u5DF2\u5C31\u4F4D\uFF1A${appPackName(appVersion, tier)}\uFF08\u672C\u5730\u76EE\u5F55\uFF09`);
    return { file, bytes: statSync3(file).size, sha, shaHex: sha512Hex(file), prepared: false, tier };
  }
  try {
    const doFetch = opts.fetchImpl ?? fetch;
    const manifestUrl = appPackManifestUrl(appVersion);
    const res = await doFetch(manifestUrl, { signal: AbortSignal.timeout(2e4) });
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
    const entry = parseAppPackManifest(await res.json(), tier);
    if (!entry) throw new Error(`manifest \u91CC\u6CA1\u6709 ${tier} \u6863`);
    const url = new URL(entry.asset, manifestUrl).toString();
    const dl = await doFetch(url, { signal: AbortSignal.timeout(6e5) });
    if (!dl.ok) throw new Error(`pack HTTP ${dl.status}`);
    const bytes = Buffer.from(await dl.arrayBuffer());
    const sha = createHash2("sha512").update(bytes).digest("base64");
    if (sha !== entry.sha512Base64) throw new Error("pack sha512 mismatch");
    mkdirSync6(dirname2(file), { recursive: true });
    writeFileSync4(file, bytes);
    writeFileSync4(marker, `${sha}
`);
    opts.onLog?.(`\u5E94\u7528\u5305\u5DF2\u53D6\u4EF6\uFF1A${appPackName(appVersion, tier)}\uFF08${(bytes.length / 1e6).toFixed(1)}MB\uFF09`);
    return { file, bytes: bytes.length, sha, shaHex: sha512Hex(file), prepared: false, tier };
  } catch (err) {
    opts.onLog?.(`\u5E94\u7528\u5305\u4E0D\u53EF\u7528\uFF08${err.message}\uFF09\u2014\u2014\u56DE\u9000\u63A7\u5236\u7AEF\u8DE8\u88C5`);
    return void 0;
  }
}
function runtimeCacheDir() {
  return join7(binCacheRoot(), "remote-runtime", NODE_RUNTIME.version);
}
function runtimePayloadPath() {
  return join7(runtimeCacheDir(), NODE_RUNTIME.tarball);
}
function npmBinary(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}
function buildWindowsCommandLine(cmd, args) {
  const quote = (a) => /[\s"&|<>^()%]/.test(a) ? `"${a.replaceAll('"', '""')}"` : a;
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
    const dir = join7(treeDir, rel, "@openchamber", "web");
    if (existsSync3(join7(dir, "package.json"))) return dir;
  }
  return void 0;
}
function normalizeTreeLayout(treeDir) {
  const app = findAppPackageDir(treeDir);
  if (!app) throw new Error(`app package not found in tree: ${treeDir}\uFF08\u5148\u8DD1\u4EA4\u53C9\u5B89\u88C5\uFF09`);
  if (app.startsWith(join7(treeDir, "lib"))) return { appPackageDir: app, moved: false };
  const src = join7(treeDir, "node_modules");
  const dest = join7(treeDir, "lib", "node_modules");
  mkdirSync6(join7(treeDir, "lib"), { recursive: true });
  if (existsSync3(dest)) rmSync2(dest, { recursive: true, force: true });
  renameSync3(src, dest);
  for (const shim of ["openchamber", "openchamber.cmd", "openchamber.ps1"]) {
    rmSync2(join7(treeDir, shim), { force: true });
  }
  return { appPackageDir: join7(dest, "@openchamber", "web"), moved: true };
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
    '  echo "payload sha256 mismatch (\u4F20\u8F93\u635F\u574F\u6216\u7F13\u5B58\u88AB\u6C61\u67D3)" >&2',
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
    `if [ ! -x "$N" ]; then echo "runtime missing: $N\uFF08\u5148\u63A8\u8FD0\u884C\u65F6\uFF09" >&2; exit 6; fi`,
    'rm -rf "$S"',
    'mkdir -p "$S/unpacked"',
    'cat > "$S/payload.tar.gz"',
    `if ! printf '%s  %s\\n' '${sha512Base642}' "$S/payload.tar.gz" | sha512sum -c - >/dev/null 2>&1; then`,
    '  echo "payload sha512 mismatch (\u4F20\u8F93\u635F\u574F\u6216\u7F13\u5B58\u88AB\u6C61\u67D3)" >&2',
    "  exit 4",
    "fi",
    'tar xzf "$S/payload.tar.gz" -C "$S/unpacked"',
    `if [ ! -f "$S/unpacked/${cliRel}" ]; then`,
    '  echo "payload shape unexpected: ' + cliRel + ' \u4E0D\u5728\u5305\u91CC" >&2',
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
  return join7(binCacheRoot(), "remote-engine", `${version}-${target}`);
}
function engineBinaryPath(version, target = ENGINE_TARGET) {
  return join7(engineCacheDir(version, target), "package", "bin", "opencode");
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
      return "--engine-version \u663E\u5F0F\u6307\u5B9A";
    case "env":
      return "OCRC_V2_PIN \u73AF\u5883\u53D8\u91CF\u9489\u7248";
    case "control-desktop":
      return "\u8DDF\u968F\u63A7\u5236\u673A OpenChamber \u684C\u9762\u5185\u5D4C\u5F15\u64CE";
    case "control-path":
      return "\u8DDF\u968F\u63A7\u5236\u673A PATH \u4E0A\u7684 opencode";
    case "fallback":
      return "\u515C\u5E95 pin\uFF08\u63A7\u5236\u673A\u5F15\u64CE\u63A2\u6D4B\u5931\u8D25\uFF09";
  }
}
function enginePinLine(version, source) {
  return `\u5F15\u64CE\u7248\u672C ${version}\uFF08${enginePinSourceNote(source)}\uFF09`;
}
function engineGlibcHintLine(version, tier) {
  if (version === DEFAULT_ENGINE_PIN) return void 0;
  if (tier !== "legacy-glibc217") return void 0;
  return `\u6CE8\u610F\uFF1A\u5F15\u64CE ${version} \u5BF9 legacy-glibc217\uFF08glibc 2.17\uFF09\u76EE\u6807\u7684\u517C\u5BB9\u6027\u9700\u76EE\u6807\u673A\u9A8C\u8BC1\uFF08\u5DF2\u9A8C\u8BC1\u57FA\u7EBF\u662F ${DEFAULT_ENGINE_PIN}\uFF09`;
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
    '  echo "payload sha256 mismatch (\u4F20\u8F93\u635F\u574F\u6216\u7F13\u5B58\u88AB\u6C61\u67D3)" >&2',
    "  exit 4",
    "fi",
    'chmod 755 "$S/opencode"',
    'V=$("$S/opencode" --version 2>&1 | head -1)',
    `case "$V" in *'${version}'*) ;; *) echo "engine version gate failed: $V (\u9700\u8981 ${version})" >&2; exit 7 ;; esac`,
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
function assertOfflineSafe(script, what = "\u8FDC\u7A0B\u811A\u672C") {
  const hits = findEgressCommands(script);
  if (hits.length > 0) throw new Error(`${what} \u542B\u8054\u7F51\u547D\u4EE4\uFF08${hits.join(", ")}\uFF09\u2014\u2014\u79BB\u7EBF\u5DE5\u51B5\u4E0B\u4E0D\u8BB8\u51FA\u73B0`);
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
  return createHash2("sha512").update(readFileSync4(file)).digest("base64");
}
function sha512Hex(file) {
  return createHash2("sha512").update(readFileSync4(file)).digest("hex");
}
function sha256Hex(file) {
  return createHash2("sha256").update(readFileSync4(file)).digest("hex");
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
    const total = statSync3(file).size;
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
function pipeTarOverSsh(target, dir, script, timeoutMs = 12e4) {
  return new Promise((resolve2) => {
    const tar = spawn2("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "pipe"] });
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
    child.on("close", (code) => code === 0 ? resolve2() : reject(new Error(`${inv.cmd} ${inv.args.join(" ")} \u9000\u51FA\u7801 ${code}
${err.trim().slice(-2e3)}`)));
  });
}
async function ensureAppTree(appVersion, opts = {}) {
  const treeDir = appTreeDir(appVersion);
  if (opts.force) rmSync2(treeDir, { recursive: true, force: true });
  if (findAppPackageDir(treeDir)) {
    const layout2 = normalizeTreeLayout(treeDir);
    if (layout2.moved) opts.onLog?.(`tree \u5DF2\u5F52\u4E00\u5230 lib/node_modules\uFF1A${layout2.appPackageDir}`);
    return { treeDir, installed: false };
  }
  mkdirSync6(dirname2(treeDir), { recursive: true });
  const inv = buildCrossInstallInvocation(appVersion, treeDir);
  opts.onLog?.(`$ ${inv.cmd} ${inv.args.join(" ")}`);
  await runInvocation(inv, dirname2(treeDir));
  const layout = normalizeTreeLayout(treeDir);
  opts.onLog?.(`tree ready: ${layout.appPackageDir}${layout.moved ? "\uFF08\u5DF2\u5F52\u4E00\u5230 lib/node_modules\uFF09" : ""}`);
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
  const fresh = existsSync3(payload) && existsSync3(marker) && statSync3(payload).mtimeMs >= statSync3(treeDir).mtimeMs;
  if (fresh && !opts.force) {
    const bytes = statSync3(payload).size;
    return { file: payload, bytes, sha: readFileSync4(marker, "utf-8").trim(), shaHex: sha512Hex(payload), prepared: false };
  }
  const inv = buildPackInvocation("tree", `app-${appVersion}.tar.gz`);
  opts.onLog?.(`$ tar czf ${payload} -C ${treeDir} .`);
  await runInvocation(inv, appCacheDir(appVersion));
  const sha = sha512Base64(payload);
  writeFileSync4(marker, `${sha}
`);
  return { file: payload, bytes: statSync3(payload).size, sha, shaHex: sha512Hex(payload), prepared: true };
}
async function ensureRuntimePayload(opts = {}) {
  const file = runtimePayloadPath();
  const sums = join7(runtimeCacheDir(), "SHASUMS256.txt");
  const marker = `${file}.sha256`;
  if (existsSync3(file) && existsSync3(marker) && !opts.force) {
    const sha2 = readFileSync4(marker, "utf-8").trim();
    if (sha256Hex(file) === sha2) return { file, bytes: statSync3(file).size, sha: sha2, shaHex: sha2, prepared: false };
    opts.onLog?.(`\u7F13\u5B58\u6821\u9A8C\u4E0D\u7B26\uFF0C\u91CD\u65B0\u53D6\u4EF6\uFF1A${file}`);
    rmSync2(file, { force: true });
  }
  mkdirSync6(runtimeCacheDir(), { recursive: true });
  const fetchTo = async (url, dest) => {
    opts.onLog?.(`$ curl -fsSL ${url}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(6e5) });
    if (!res.ok) throw new Error(`GET ${url} \u2192 HTTP ${res.status}`);
    writeFileSync4(dest, Buffer.from(await res.arrayBuffer()));
  };
  await fetchTo(`${NODE_RUNTIME.base}/SHASUMS256.txt`, sums);
  await fetchTo(`${NODE_RUNTIME.base}/${NODE_RUNTIME.tarball}`, file);
  const expected = parseShasumsLine(readFileSync4(sums, "utf-8"), NODE_RUNTIME.tarball);
  if (!expected) throw new Error(`SHASUMS256.txt \u91CC\u6CA1\u6709 ${NODE_RUNTIME.tarball}`);
  const sha = sha256Hex(file);
  if (sha !== expected) {
    rmSync2(file, { force: true });
    throw new Error(`\u8FD0\u884C\u65F6\u5305 sha256 \u4E0D\u7B26\uFF1A\u671F\u671B ${expected.slice(0, 16)}\u2026\uFF0C\u5B9E\u5F97 ${sha.slice(0, 16)}\u2026`);
  }
  writeFileSync4(marker, `${sha}
`);
  return { file, bytes: statSync3(file).size, sha, shaHex: sha, prepared: true };
}
function decorate(script, what, diag, label) {
  assertOfflineSafe(script, `${label}\u8FDC\u7A0B\u811A\u672C`);
  let out = diag?.guard ? `${buildOfflineGuardExports()}${script}` : script;
  if (diag?.trace) out = wrapForTrace(out, `${diag.trace}.${what}`);
  return out;
}
function tailLine(r) {
  const text = `${r.stdout}
${r.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return text[text.length - 1] ?? `exit ${r.code}`;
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
    opts.onLog?.(`runtime \u5DF2\u5728\u4F4D\uFF1A${existing}\uFF08\u8DF3\u8FC7\u63A8\u9001\uFF09`);
    return { ok: true, detail: `\u5DF2\u5728\u4F4D ${existing}` };
  }
  const payload = await ensureRuntimePayload(opts);
  const script = decorate(buildRuntimePushScript(payload.shaHex), "runtime", opts, "\u8FD0\u884C\u65F6\u63A8\u9001");
  opts.onLog?.(`\u63A8\u9001 runtime ${(payload.bytes / 1e6).toFixed(1)}MB\uFF08sha256 ${payload.shaHex.slice(0, 12)}\u2026\uFF09`);
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 9e5, onProgress: opts.onProgress });
  if (r.code !== 0) return { ok: false, detail: `\u8FD0\u884C\u65F6\u63A8\u9001\u5931\u8D25\uFF1A${tailLine(r)}` };
  const version = r.stdout.trim().split("\n").filter((l) => /^v\d/.test(l)).pop() ?? "";
  if (version !== `v${NODE_RUNTIME.version}`) return { ok: false, detail: `\u8FD0\u884C\u65F6\u7248\u672C\u4E0D\u7B26\uFF1A${version || "\uFF08\u65E0\u8F93\u51FA\uFF09"}` };
  return { ok: true, detail: `\u5DF2\u63A8\u9001 ${version}` };
}
async function deployAppToRemote(target, appVersion, opts = {}) {
  const existing = await probeRemoteApp(target, appVersion);
  if (existing === appVersion && !opts.force) {
    opts.onLog?.(`\u5E94\u7528\u5DF2\u5728\u4F4D\uFF1A${existing}\uFF08\u8DF3\u8FC7\u63A8\u9001\uFF09`);
    return { ok: true, detail: `\u5DF2\u5728\u4F4D ${existing}` };
  }
  const payload = await ensureAppPayload(appVersion, opts);
  const script = decorate(buildAppPushScript(appVersion, payload.shaHex), "app", opts, "\u5E94\u7528\u63A8\u9001");
  opts.onLog?.(`\u63A8\u9001 app ${(payload.bytes / 1e6).toFixed(1)}MB\uFF08sha512 ${payload.shaHex.slice(0, 12)}\u2026\uFF09`);
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 18e5, onProgress: opts.onProgress });
  if (r.code !== 0) return { ok: false, detail: `\u5E94\u7528\u63A8\u9001\u5931\u8D25\uFF1A${tailLine(r)}` };
  const version = r.stdout.trim().split("\n").filter((l) => /^\d+\.\d+\.\d+/.test(l)).pop() ?? "";
  if (version !== appVersion) return { ok: false, detail: `\u5E94\u7528\u7248\u672C\u4E0D\u7B26\uFF1A${version || "\uFF08\u65E0\u8F93\u51FA\uFF09"}` };
  return { ok: true, detail: `\u5DF2\u63A8\u9001 ${version}` };
}
async function ensureEngineBinary(opts = {}) {
  const resolution = resolveEnginePinWithSource(opts.version);
  if (!opts.version?.trim()) opts.onLog?.(enginePinLine(resolution.version, resolution.source));
  const version = resolution.version;
  const target = opts.target ?? npmTargetFor("linux", "x64");
  const bin = engineBinaryPath(version, target);
  const marker = `${bin}.sha256`;
  if (existsSync3(bin) && existsSync3(marker) && !opts.force) {
    const sha2 = sha256Hex(bin);
    if (sha2 === readFileSync4(marker, "utf-8").trim()) {
      return { file: bin, bytes: statSync3(bin).size, sha: sha2, shaHex: sha2, prepared: false, version, target };
    }
    opts.onLog?.(`\u5F15\u64CE\u7F13\u5B58\u6821\u9A8C\u4E0D\u7B26\uFF0C\u91CD\u65B0\u53D6\u4EF6\uFF1A${bin}`);
    rmSync2(bin, { force: true });
  }
  opts.onLog?.(`$ bin-cache: @opencode/cli-${target}@${version}`);
  const tgz = await cacheArtifact(version, target);
  const extracted = await extractBinary(tgz, engineCacheDir(version, target));
  const sha = sha256Hex(extracted);
  writeFileSync4(`${extracted}.sha256`, `${sha}
`);
  return { file: extracted, bytes: statSync3(extracted).size, sha, shaHex: sha, prepared: true, version, target };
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
    opts.onLog?.(`\u5F15\u64CE\u5DF2\u5728\u4F4D\uFF1A${existing}\uFF08\u8DF3\u8FC7\u63A8\u9001\uFF09`);
    return { ok: true, detail: `\u5DF2\u5728\u4F4D ${expected}`, version: payload.version, path };
  }
  const script = decorate(buildEnginePushScript(payload.version, payload.shaHex), "engine", opts, "\u5F15\u64CE\u63A8\u9001");
  opts.onLog?.(`\u63A8\u9001 engine ${payload.version} ${(payload.bytes / 1e6).toFixed(0)}MB\uFF08sha256 ${payload.shaHex.slice(0, 12)}\u2026\uFF09`);
  const r = await pushFileOverSsh(target, payload.file, script, { timeoutMs: 9e5, onProgress: opts.onProgress });
  if (r.code !== 0) return { ok: false, detail: `\u5F15\u64CE\u63A8\u9001\u5931\u8D25\uFF1A${tailLine(r)}`, version: payload.version, path };
  const printed = r.stdout.trim().split("\n").filter((l) => /opencode v/.test(l)).pop() ?? "";
  if (printed !== expected) return { ok: false, detail: `\u5F15\u64CE\u7248\u672C\u4E0D\u7B26\uFF1A${printed || "\uFF08\u65E0\u8F93\u51FA\uFF09"}\uFF08\u9700\u8981 ${expected}\uFF09`, version: payload.version, path };
  return { ok: true, detail: `\u5DF2\u63A8\u9001 ${printed}`, version: payload.version, path };
}
async function provisionOffline(target, appVersion, opts = {}) {
  const runtime = await deployRuntimeToRemote(target, opts);
  if (!runtime.ok) {
    const why = { version: resolveEnginePin(opts.engineVersion), path: `${instancePaths("x").engineDir}/opencode` };
    return {
      ok: false,
      runtime,
      engine: { ok: false, detail: "\u8FD0\u884C\u65F6\u672A\u5C31\u7EEA\uFF0C\u8DF3\u8FC7\u5F15\u64CE", ...why },
      app: { ok: false, detail: "\u8FD0\u884C\u65F6\u672A\u5C31\u7EEA\uFF0C\u8DF3\u8FC7\u5E94\u7528" }
    };
  }
  const engine = opts.skipEngine ? { ok: true, detail: "\u6309\u663E\u5F0F\u9501\u5B9A\u7684\u7248\u672C\u8DF3\u8FC7\uFF08\u7528\u8FDC\u7A0B\u673A\u5668\u65E2\u6709\u5F15\u64CE\uFF09", version: opts.engineVersion ?? "", path: "" } : await deployEngineToRemote(target, { ...opts, version: opts.engineVersion });
  const app = await deployAppToRemote(target, appVersion, opts);
  const ok = runtime.ok && engine.ok && app.ok;
  if (ok) {
    const r = await sshRun(target, buildStagingCleanupCommand(), { timeoutMs: 3e4 });
    if (r.code !== 0) opts.onLog?.("staging \u6E05\u7406\u672A\u6210\u529F\uFF08\u4E0D\u963B\u585E\u88C5\u673A\uFF1B\u4E0B\u6B21\u6210\u529F\u5B89\u88C5\u4F1A\u518D\u626B\uFF09");
  }
  return { ok, runtime, engine, app };
}
var log4, APP_PACKAGE, APP_SLOT_NAME, ENGINE_TARGET, defaultControlEngineDeps, controlEngineMemo, EGRESS_PATTERNS;
var init_remote_instance_push = __esm({
  "../../src/core/remote-instance-push.ts"() {
    "use strict";
    init_logger();
    init_bin_cache();
    init_remote_common();
    init_ssh_askpass();
    init_remote_instance();
    log4 = createLogger("remote-instance-push");
    APP_PACKAGE = "@openchamber/web";
    APP_SLOT_NAME = /^(\d+\.\d+\.\d+)(\.ocrc-bak)?$/;
    ENGINE_TARGET = "linux-x64";
    defaultControlEngineDeps = {
      platform: process.platform,
      env: process.env,
      exists: (p) => existsSync3(p),
      readText: (p) => {
        try {
          return readFileSync4(p, "utf8");
        } catch {
          return void 0;
        }
      },
      versionOut: (bin, via) => {
        try {
          const stdio = ["ignore", "pipe", "pipe"];
          if (via === "path" && process.platform === "win32") {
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

// ../../src/utils/jsonc.ts
function stripJsonc(text) {
  let out = "";
  let i = 0;
  let inStr = false;
  let strCh = "";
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
    out += ch;
    i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}
function parseConfig(raw) {
  try {
    const parsed = JSON.parse(stripJsonc(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "\u9876\u5C42\u4E0D\u662F\u5BF9\u8C61" };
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

// ../../src/core/components.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
import { cpSync, existsSync as existsSync5, mkdirSync as mkdirSync7, readFileSync as readFileSync5, readdirSync as readdirSync2, rmSync as rmSync3, statSync as statSync4, writeFileSync as writeFileSync5 } from "node:fs";
import { homedir as homedir3, tmpdir } from "node:os";
import { basename, dirname as dirname3, isAbsolute, join as join9, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
function fail(source, message) {
  throw new Error(`${source}: ${message}`);
}
function requireString(source, value, field) {
  if (typeof value !== "string" || value.trim().length === 0) fail(source, `${field} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  return value;
}
function parseComponentManifest(raw, source = "provision.json") {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(source, "\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  const doc = raw;
  if (doc.schema !== COMPONENT_SCHEMA) fail(source, `schema \u5FC5\u987B\u662F ${COMPONENT_SCHEMA}\uFF08\u6536\u5230 ${String(doc.schema)}\uFF09`);
  const manifest = {
    schema: COMPONENT_SCHEMA,
    name: requireString(source, doc.name, "name"),
    version: requireString(source, doc.version, "version")
  };
  if (doc.license !== void 0) manifest.license = requireString(source, doc.license, "license");
  if (doc.host !== void 0) {
    if (typeof doc.host !== "object" || doc.host === null) fail(source, "host \u5FC5\u987B\u662F\u5BF9\u8C61");
    const host = doc.host;
    manifest.host = {
      node: host.node === void 0 ? void 0 : requireString(source, host.node, "host.node"),
      os: Array.isArray(host.os) ? host.os.map((v) => requireString(source, v, "host.os[]")) : void 0,
      arch: Array.isArray(host.arch) ? host.arch.map((v) => requireString(source, v, "host.arch[]")) : void 0
    };
  }
  if (doc.enginePlugin !== void 0) {
    if (typeof doc.enginePlugin !== "object" || doc.enginePlugin === null) fail(source, "enginePlugin \u5FC5\u987B\u662F\u5BF9\u8C61");
    const plugin = doc.enginePlugin;
    const kind = plugin.kind;
    if (kind !== "package" && kind !== "directory") fail(source, "enginePlugin.kind \u53EA\u8BA4 package | directory");
    manifest.enginePlugin = {
      spec: requireString(source, plugin.spec, "enginePlugin.spec"),
      kind,
      entry: plugin.entry === void 0 ? void 0 : requireString(source, plugin.entry, "enginePlugin.entry"),
      requiresPeer: Array.isArray(plugin.requiresPeer) ? plugin.requiresPeer.map((v) => requireString(source, v, "enginePlugin.requiresPeer[]")) : void 0
    };
  }
  if (doc.artifacts !== void 0) {
    if (!Array.isArray(doc.artifacts)) fail(source, "artifacts \u5FC5\u987B\u662F\u6570\u7EC4");
    manifest.artifacts = doc.artifacts.map((entry, i) => {
      if (typeof entry !== "object" || entry === null) fail(source, `artifacts[${i}] \u5FC5\u987B\u662F\u5BF9\u8C61`);
      const a = entry;
      const sha256 = requireString(source, a.sha256, `artifacts[${i}].sha256`).toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha256)) fail(source, `artifacts[${i}].sha256 \u5FC5\u987B\u662F 64 \u4F4D\u5341\u516D\u8FDB\u5236`);
      const dest = requireString(source, a.dest, `artifacts[${i}].dest`);
      if (!dest.startsWith("~/") && !dest.startsWith("/")) fail(source, `artifacts[${i}].dest \u5FC5\u987B\u662F ~/ \u6216\u7EDD\u5BF9\u8DEF\u5F84`);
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
    if (typeof doc.extension !== "object" || doc.extension === null) fail(source, "extension \u5FC5\u987B\u662F\u5BF9\u8C61");
    const e = doc.extension;
    const zip = requireString(source, e.zip, "extension.zip");
    if (!/^https:\/\//.test(zip) || !zip.endsWith(".zip")) fail(source, "extension.zip \u5FC5\u987B\u662F https .zip URL");
    manifest.extension = {
      apiVersion: typeof e.apiVersion === "number" ? e.apiVersion : fail(source, "extension.apiVersion \u5FC5\u987B\u662F\u6570\u5B57"),
      id: requireString(source, e.id, "extension.id"),
      zip,
      tag: e.tag === void 0 ? void 0 : requireString(source, e.tag, "extension.tag"),
      capabilities: Array.isArray(e.capabilities) ? e.capabilities.map((v) => requireString(source, v, "extension.capabilities[]")) : void 0,
      filesystem: Array.isArray(e.filesystem) ? e.filesystem.map((v) => requireString(source, v, "extension.filesystem[]")) : void 0
    };
  }
  if (doc.configSync !== void 0) {
    if (!Array.isArray(doc.configSync)) fail(source, "configSync \u5FC5\u987B\u662F\u6570\u7EC4");
    manifest.configSync = doc.configSync.map((v) => requireString(source, v, "configSync[]"));
  }
  if (doc.pluginOptions !== void 0) {
    if (typeof doc.pluginOptions !== "object" || doc.pluginOptions === null || Array.isArray(doc.pluginOptions)) {
      fail(source, "pluginOptions \u5FC5\u987B\u662F\u5BF9\u8C61");
    }
    manifest.pluginOptions = doc.pluginOptions;
  }
  if (doc.verify !== void 0) {
    if (!Array.isArray(doc.verify)) fail(source, "verify \u5FC5\u987B\u662F\u6570\u7EC4");
    manifest.verify = doc.verify.map((entry, i) => {
      if (typeof entry !== "object" || entry === null) fail(source, `verify[${i}] \u5FC5\u987B\u662F\u5BF9\u8C61`);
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
      return fail(source, `verify[${i}].kind \u8BA4\u4E0D\u51FA\uFF08${String(v.kind)}\uFF09`);
    });
  }
  return manifest;
}
function tarBinary() {
  return process.platform === "win32" ? join9(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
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
  const file = join9(dir, "provision.json");
  if (!existsSync5(file)) throw new Error(`${dir}: \u6CA1\u6709 provision.json\uFF08\u7EC4\u4EF6\u5FC5\u987B\u81EA\u5E26\u5B89\u88C5\u5951\u7EA6\uFF09`);
  const manifest = parseComponentManifest(JSON.parse(readFileSync5(file, "utf8")), file);
  const pkgFile = join9(dir, "package.json");
  return reconcileVersion(manifest, existsSync5(pkgFile) ? readFileSync5(pkgFile, "utf8") : null);
}
function readManifestFromTarball(tarball) {
  let text;
  try {
    text = tarReadMember(tarball, "package/provision.json");
  } catch {
    throw new Error(`${tarball}: \u5305\u91CC\u6CA1\u6709 package/provision.json`);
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
  const home = process.env.OCRC_HOME ?? join9(homedir3(), ".ocrc");
  return join9(home, "component-cache");
}
function sha256File(file) {
  return createHash3("sha256").update(readFileSync5(file)).digest("hex");
}
function packDirectory(dir) {
  const staging = join9(tmpdir(), `ocrc-component-${process.pid}-${Date.now()}`);
  const target = join9(staging, "package");
  mkdirSync7(target, { recursive: true });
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
function packNpmSpec(spec) {
  const dir = join9(tmpdir(), `ocrc-npm-${process.pid}-${Date.now()}`);
  mkdirSync7(dir, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync2(npm, ["pack", spec, "--silent", "--pack-destination", dir], {
    stdio: ["ignore", "ignore", "pipe"],
    // Node 24 on Windows refuses to spawn .cmd files without a shell.
    shell: process.platform === "win32"
  });
  const tgz = readdirSync2(dir).find((f) => f.endsWith(".tgz"));
  if (!tgz) throw new Error(`npm pack ${spec}: \u6CA1\u6709\u4EA7\u51FA tgz`);
  return join9(dir, tgz);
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
      return { kind: "corrupt", message: `provision.json \u4E0D\u5408\u6CD5\uFF1A${err.message}` };
    }
  }
  try {
    execFileSync2(tarBinary(), ["-xOf", tarball, "package/package.json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { kind: "corrupt", message: "tgz \u635F\u574F\u6216\u4E0D\u662F npm \u6253\u5305\u5E03\u5C40\uFF08\u5E94\u6709 package/ \u524D\u7F00\uFF09" };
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
    const cached = join9(cache2, `${exact.scopeless}-${exact.version}.tgz`);
    if (existsSync5(cached)) {
      const probe2 = probeTarball(cached);
      if (probe2.kind === "component") return { kind: "component", manifest: probe2.manifest, tarball: cached, sha256: sha256File(cached) };
      if (probe2.kind === "plain") return { kind: "plain", tarball: cached };
    }
  }
  const packed = packNpmSpec(spec);
  const probe = probeTarball(packed);
  if (probe.kind === "corrupt") throw new Error(`${spec}: ${probe.message}`);
  mkdirSync7(cache2, { recursive: true });
  if (probe.kind === "component") {
    const cached = join9(cache2, `${probe.manifest.name}-${probe.manifest.version}.tgz`);
    if (!existsSync5(cached) || sha256File(cached) !== sha256File(packed)) {
      writeFileSync5(cached, readFileSync5(packed), { mode: 420 });
    }
    return { kind: "component", manifest: probe.manifest, tarball: cached, sha256: sha256File(cached) };
  }
  try {
    const pkg = JSON.parse(tarReadMember(packed, "package/package.json"));
    const name = typeof pkg.name === "string" && pkg.name ? pkg.name.includes("/") ? pkg.name.split("/").pop() : pkg.name : void 0;
    if (name && typeof pkg.version === "string" && pkg.version) {
      const cached = join9(cache2, `${name}-${pkg.version}.tgz`);
      if (!existsSync5(cached) || sha256File(cached) !== sha256File(packed)) {
        writeFileSync5(cached, readFileSync5(packed), { mode: 420 });
      }
      return { kind: "plain", tarball: cached };
    }
  } catch {
  }
  return { kind: "plain" };
}
async function prepareComponent(source) {
  let tarball;
  let temporary;
  let directory;
  let manifest;
  if (existsSync5(source) && statSync4(source).isDirectory()) {
    directory = source;
    manifest = readManifestFromDir(source);
    tarball = packDirectory(source);
    temporary = tarball;
  } else if (existsSync5(source)) {
    manifest = readManifestFromTarball(source);
    tarball = source;
  } else {
    const fetched = fetchNpmSpec(source);
    if (fetched.kind === "plain") throw new Error(`${source}: \u5305\u91CC\u6CA1\u6709 provision.json\uFF08\u7EC4\u4EF6\u5FC5\u987B\u81EA\u5E26\u5B89\u88C5\u5951\u7EA6\uFF09`);
    manifest = fetched.manifest;
    tarball = fetched.tarball;
  }
  const cache2 = componentCacheDir();
  mkdirSync7(cache2, { recursive: true });
  const cached = join9(cache2, `${manifest.name}-${manifest.version}.tgz`);
  if (!existsSync5(cached) || sha256File(cached) !== sha256File(tarball)) {
    writeFileSync5(cached, readFileSync5(tarball), { mode: 420 });
  }
  if (temporary) rmSync3(temporary, { force: true });
  return { manifest, tarball: cached, sha256: sha256File(cached), directory };
}
async function resolveComponentSources(opts = {}) {
  const out = { components: [], syncEntries: [], excludedLocal: [], names: [], notes: [], failures: [] };
  for (const source of opts.components ?? []) {
    const prepared = await prepareComponent(source);
    const isDir = existsSync5(source) && statSync4(source).isDirectory();
    out.components.push({
      prepared,
      explicit: true,
      index: out.components.length + 1,
      raw: source,
      sourceKind: isDir ? "directory" : existsSync5(source) ? "tarball" : "npm"
    });
    out.names.push(prepared.manifest.name);
  }
  if (!opts.componentsFromConfig) return out;
  const cfg = readLocalEffectiveConfig({ dir: opts.configDir });
  if (cfg.layers.length === 0) {
    if (opts.syncOnly) {
      out.notes.push(`\u63A7\u5236\u7AEF\u6CA1\u6709 opencode.json/jsonc\uFF08${cfg.dir}\uFF09\uFF0C\u672A\u5E26\u7EC4\u4EF6`);
      return out;
    }
    throw new Error(`\u63A7\u5236\u7AEF\u914D\u7F6E\u8BFB\u4E0D\u51FA\u6765\uFF1A${cfg.dir} \u4E0B\u6CA1\u6709 opencode.json/jsonc\u2014\u2014--with-components \u6CA1\u6709\u53EF\u8BFB\u7684\u7EC4\u4EF6\u6E90`);
  }
  if (cfg.layerErrors.length > 0) {
    const detail = cfg.layerErrors.join("\uFF1B");
    if (opts.syncOnly) {
      out.notes.push(`\u63A7\u5236\u7AEF\u914D\u7F6E\u6709\u89E3\u6790\u9519\u8BEF\uFF08${detail}\uFF09\uFF0C\u672A\u5E26\u7EC4\u4EF6`);
      return out;
    }
    throw new Error(`\u63A7\u5236\u7AEF\u914D\u7F6E\u89E3\u6790\u5931\u8D25\uFF1A${detail}\u2014\u2014\u672A\u5E26\u7EC4\u4EF6`);
  }
  const plugins = cfg.effective.plugins;
  if (plugins === void 0) return out;
  if (!Array.isArray(plugins)) {
    out.notes.push("\u63A7\u5236\u7AEF\u914D\u7F6E\u7684 plugins \u4E0D\u662F\u6570\u7EC4\u2014\u2014\u672A\u5E26\u7EC4\u4EF6");
    return out;
  }
  const layersWithPlugins = cfg.layers.filter((l) => l.parsed && Array.isArray(l.parsed.plugins));
  if (layersWithPlugins.length > 1) {
    out.notes.push(`\u63A7\u5236\u7AEF opencode.json \u4E0E opencode.jsonc \u90FD\u6709 plugins\uFF1A\u4EE5 ${cfg.layers[cfg.layers.length - 1]?.basename ?? "opencode.jsonc"} \u4E3A\u51C6`);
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
          out.notes.push(`\u7B2C ${fetch2.index} \u6761 \`${fetch2.raw}\` \u4E0D\u662F ocrc \u7EC4\u4EF6\uFF1A\u53EA\u540C\u6B65\u4E86\u6761\u76EE\uFF0C\u672A\u5E26\u5305\uFF08\u8FDC\u7A0B\u673A\u5668\u6709\u7F51\u3001\u6216\u7ECF\u4E2D\u7EE7\u8FDE\u7740\u63A7\u5236\u7AEF\u65F6\u5F15\u64CE\u81EA\u88C5\uFF1B\u90FD\u4E0D\u6EE1\u8DB3\u65F6\u8BE5\u63D2\u4EF6\u4E0D\u4F1A\u51FA\u73B0\uFF09`);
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
          out.notes.push(`\u7B2C ${fetch2.index} \u6761 \`${fetch2.raw}\`\uFF1A\u63A7\u5236\u7AEF\u672C\u5730\u63D2\u4EF6\u5305\uFF08\u4E0D\u5E26 provision.json\uFF09\uFF0C\u8FDC\u7A0B\u673A\u5668\u65E0\u6B64\u6587\u4EF6\u2014\u2014\u4E0D\u5199\u5165\u8FDC\u7A0B\u673A\u5668`);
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
        out.notes.push(`\u7B2C ${fetch2.index} \u6761 \`${fetch2.raw}\` \u53D6\u4EF6\u5931\u8D25\uFF0C\u5DF2\u8DF3\u8FC7\uFF1A\u8BE5\u6761\u76EE\u539F\u6837\u672A\u52A8\uFF08${message}\uFF09`);
      } else {
        throw new Error(`\u7B2C ${fetch2.index} \u6761 \`${fetch2.raw}\`\uFF08\u63A7\u5236\u7AEF\u914D\u7F6E plugins\uFF09\u53D6\u4EF6\u5931\u8D25\uFF1A${message}\u2014\u2014\u515C\u5E95\uFF1A\u6539\u7528\u663E\u5F0F\u6E90\uFF08\u5982 apply <id> --component <\u76EE\u5F55>\uFF09\uFF0C\u4E0D\u5E26 --with-components`);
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
    return join9(process.env.HOME ?? process.env.USERPROFILE ?? "", s.slice(1));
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
      return { kind: "unusable", entry, reason: "\u5BF9\u8C61\u6761\u76EE\u7684 package \u4E0D\u662F\u975E\u7A7A\u5B57\u7B26\u4E32" };
    }
    if (o.options !== void 0 && (!o.options || typeof o.options !== "object" || Array.isArray(o.options))) {
      return { kind: "unusable", entry, reason: "\u5BF9\u8C61\u6761\u76EE\u7684 options \u4E0D\u662F\u5BF9\u8C61" };
    }
    options = o.options;
    spec = o.package.trim();
  } else if (typeof value === "string" && value.trim() !== "") {
    entry = value;
    spec = value.trim();
  } else {
    return { kind: "unusable", entry: String(value), reason: "\u6761\u76EE\u4E0D\u662F\u5B57\u7B26\u4E32\u4E5F\u4E0D\u662F {package, options} \u5BF9\u8C61" };
  }
  if (spec === "-") return { kind: "unusable", entry, reason: "\u79FB\u9664\u7B97\u5B50\u7F3A\u76EE\u6807\uFF08\u5F15\u64CE source.ts \u8981\u6C42 - \u540E\u6709 target\uFF09" };
  if (spec.startsWith("-")) return { kind: "pass-through", entry, pkg: spec };
  if (spec.startsWith("opencode.")) return { kind: "pass-through", entry, pkg: spec };
  if (isLocalPathSpec(spec)) {
    const abs = resolveLocalPathSpec(spec, configDir);
    const exists = existsSync5(abs);
    const isDir = exists && statSync4(abs).isDirectory();
    const hasProvision = isDir && existsSync5(join9(abs, "provision.json"));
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
        out.notes.push(`\u7B2C ${index} \u6761 \`${raw}\`\uFF1Agit/URL \u63D2\u4EF6\u672A\u643A\u5E26\u5305\uFF0C\u53EA\u540C\u6B65\u6761\u76EE\uFF08\u8FDC\u7A0B\u673A\u5668\u81EA\u53D6\uFF09`);
        break;
      case "unusable":
        out.excluded.push(c.entry);
        out.notes.push(`\u7B2C ${index} \u6761 \`${raw}\`\uFF1A\u8BA4\u4E0D\u51FA\u7684\u6761\u76EE\uFF08${c.reason}\uFF09\u2014\u2014\u4E0D\u5199\u5165\u8FDC\u7A0B\u673A\u5668`);
        break;
      case "npm-spec":
        out.fetches.push({ index, raw, spec: c.pkg, entry: c.entry, options: c.options, sourceKind: "npm" });
        break;
      case "local-path":
        if (!c.exists) {
          out.excluded.push(c.entry);
          out.notes.push(`\u7B2C ${index} \u6761 \`${raw}\`\uFF1A\u672C\u5730\u8DEF\u5F84\u4E0D\u5B58\u5728\u2014\u2014\u4E0D\u5199\u5165\u8FDC\u7A0B\u673A\u5668`);
          break;
        }
        if (!c.isDir) {
          out.fetches.push({ index, raw, spec: c.abs, entry: c.entry, options: c.options, sourceKind: "tarball" });
          break;
        }
        if (!c.hasProvision) {
          out.excluded.push(c.entry);
          out.notes.push(`\u7B2C ${index} \u6761 \`${raw}\`\uFF1A\u63A7\u5236\u7AEF\u672C\u5730\u63D2\u4EF6\uFF08\u4E0D\u5E26 provision.json\uFF09\uFF0C\u8FDC\u7A0B\u673A\u5668\u65E0\u6B64\u8DEF\u5F84\u2014\u2014\u4E0D\u5199\u5165\u8FDC\u7A0B\u673A\u5668`);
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
    `D="${dirname3(f)}"`,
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
  const cache2 = join9(componentCacheDir(), "artifacts");
  mkdirSync7(cache2, { recursive: true });
  const dest = join9(cache2, `${artifact.id}-${artifact.version}`);
  if (existsSync5(dest) && sha256File(dest) === artifact.sha256) return dest;
  const buf = /^https?:/.test(artifact.url) ? await (async () => {
    const res = await proxyAwareFetch(artifact.url, 9e5);
    if (!res.ok || !res.body) throw new Error(`\u4E0B\u8F7D ${artifact.id} \u5931\u8D25\uFF1AHTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  })() : readFileSync5(artifact.url);
  if (artifact.size !== void 0 && buf.length !== artifact.size) {
    throw new Error(`${artifact.id} \u5927\u5C0F\u4E0D\u7B26\uFF1A\u671F\u671B ${artifact.size}\uFF0C\u6536\u5230 ${buf.length}`);
  }
  const actual = createHash3("sha256").update(buf).digest("hex");
  if (actual !== artifact.sha256) throw new Error(`${artifact.id} sha256 \u4E0D\u7B26\uFF1A\u671F\u671B ${artifact.sha256}\uFF0C\u6536\u5230 ${actual}`);
  writeFileSync5(dest, buf, { mode: 420 });
  return dest;
}
async function installPreparedComponent(target, component, opts) {
  const details = [];
  const plugins = [];
  const { manifest } = component;
  const dir = componentRemoteDir(manifest);
  const tarballName = `${manifest.name}-${manifest.version}.tgz`;
  mkdirSync7(componentCacheDir(), { recursive: true });
  const push = await pushFileOverSsh(target, component.tarball, [
    "set -e",
    `mkdir -p "${dir}"`,
    `cat > "${dir}/${tarballName}.part"`,
    `mv "${dir}/${tarballName}.part" "${dir}/${tarballName}"`,
    "echo tarball-ok"
  ].join("\n"), { timeoutMs: 3e5 });
  if (push.code !== 0) return { ok: false, details: [`${manifest.name}: \u63A8\u9001\u5B89\u88C5\u5305\u5931\u8D25\uFF08${push.stderr.trim() || `exit ${push.code}`}\uFF09`], plugins, extensionInstalled: false };
  const unpack = await sshRun(target, buildComponentUnpackScript(manifest, tarballName), { timeoutMs: 12e4 });
  if (unpack.code !== 0) return { ok: false, details: [`${manifest.name}: \u89E3\u5305\u5931\u8D25\uFF08${unpack.stderr.trim() || `exit ${unpack.code}`}\uFF09`], plugins, extensionInstalled: false };
  details.push(`${manifest.name} ${manifest.version} \u2192 ${dir}/package`);
  if (manifest.enginePlugin) {
    const spec = pluginEntryFor(manifest, opts.remoteHome, "directory");
    if (spec) {
      const finalOptions = manifest.pluginOptions && opts.entryOptions ? mergeOptionsDeep(manifest.pluginOptions, opts.entryOptions) : manifest.pluginOptions ?? opts.entryOptions;
      plugins.push(finalOptions ? { package: spec, options: finalOptions } : spec);
      details.push(finalOptions ? `\u63D2\u4EF6\u6761\u76EE\uFF08\u5E26 options\uFF09\uFF1A${spec}` : `\u63D2\u4EF6\u6761\u76EE\uFF1A${spec}`);
    }
  }
  for (const artifact of manifest.artifacts ?? []) {
    const local = await fetchArtifact(artifact);
    const want = artifact.sha256;
    const have = await remoteSha(target, artifact.dest);
    if (have === want) {
      details.push(`${artifact.id} ${artifact.version} \u5DF2\u5728\u4F4D\uFF08sha256 \u547D\u4E2D\uFF09`);
      continue;
    }
    const pushed = await pushFileOverSsh(target, local, buildArtifactPushScript(artifact.dest, want, artifact.mode), { timeoutMs: 9e5 });
    if (pushed.code !== 0) {
      return { ok: false, details: [...details, `${artifact.id}: \u843D\u4F4D\u5931\u8D25\uFF08${pushed.stderr.trim() || `exit ${pushed.code}`}\uFF09`], plugins, extensionInstalled: false };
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
      else details.push(`\u6269\u5C55 ${ext.id}\uFF1A\u4E0B\u8F7D\u5931\u8D25 HTTP ${res.status}\uFF08\u4E0D\u963B\u65AD\u5B9E\u4F8B\u542F\u52A8\uFF09`);
    } else {
      try {
        buf = readFileSync5(source);
      } catch {
        details.push(`\u6269\u5C55 ${ext.id}\uFF1A\u8BFB\u4E0D\u5230 ${source}\uFF08\u4E0D\u963B\u65AD\u5B9E\u4F8B\u542F\u52A8\uFF09`);
      }
    }
    if (buf) {
      if (buf.subarray(0, 2).toString() !== "PK") {
        details.push(`\u6269\u5C55 ${ext.id}\uFF1A\u62FF\u5230\u7684\u4E0D\u662F zip\uFF08\u4E0D\u963B\u65AD\u5B9E\u4F8B\u542F\u52A8\uFF09`);
      } else {
        const zipLocal = join9(componentCacheDir(), `${ext.id}-${manifest.version}.zip`);
        writeFileSync5(zipLocal, buf);
        const p = await pushFileOverSsh(target, zipLocal, [
          "set -e",
          `cat > "${zipPath}.part"`,
          `mv "${zipPath}.part" "${zipPath}"`,
          "echo zip-ok"
        ].join("\n"), { timeoutMs: 3e5 });
        if (p.code !== 0) {
          details.push(`\u6269\u5C55 ${ext.id}\uFF1A\u63A8\u9001\u5931\u8D25\uFF08\u4E0D\u963B\u65AD\u5B9E\u4F8B\u542F\u52A8\uFF09`);
        } else if (!opts.instanceRunning) {
          details.push(`\u6269\u5C55 ${ext.id}\uFF1A\u5305\u5DF2\u5C31\u4F4D\uFF08${zipPath}\uFF09\uFF0C\u5B9E\u4F8B\u672A\u8FD0\u884C\uFF0C\u542F\u52A8\u540E\u518D\u88C5`);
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
            details.push(`\u6269\u5C55 ${ext.id} \u5DF2\u5B89\u88C5\u5E76\u6388\u6743\uFF1A${(ext.capabilities ?? ["sessions"]).join("+")}`);
          } else {
            details.push(`\u6269\u5C55 ${ext.id}\uFF1A\u5B89\u88C5\u672A\u5B8C\u6210\uFF08${(install.stderr || install.stdout).trim().split("\n").pop() || `exit ${install.code}`}\uFF1B\u4E0D\u963B\u65AD\u5B9E\u4F8B\u542F\u52A8\uFF09`);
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
  if (read.code !== 0) return { ok: false, detail: `\u8BFB\u53D6\u8FDC\u7A0B\u673A\u5668\u914D\u7F6E\u5931\u8D25\uFF1A${read.stderr.trim() || `exit ${read.code}`}` };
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
    return { ok: true, detail: `plugins \u5DF2\u662F\u5E76\u96C6\uFF08${merged.length} \u6761\uFF09` };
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
  if (written2.code !== 0) return { ok: false, detail: `\u5199\u5165 ${file} \u5931\u8D25\uFF1A${written2.stderr.trim() || `exit ${written2.code}`}` };
  log6(`\u5DF2\u767B\u8BB0 ${merged.length} \u4E2A\u63D2\u4EF6\uFF08${file}${file.endsWith(".jsonc") ? "\uFF0C\u6CE8\u91CA\u4F1A\u4E22\u5931\uFF0C\u65E7\u4EF6\u5728 .ocrc-bak" : ""}\uFF09`);
  return {
    ok: true,
    detail: layer ? `plugins \u5DF2\u5E76\u96C6\u5199\u5165 ${file}` : `\u5DF2\u521B\u5EFA ${file} \u5E76\u767B\u8BB0 ${merged.length} \u4E2A\u63D2\u4EF6`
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
  readLocalConfig: () => readLocalConfig,
  readLocalEffectiveConfig: () => readLocalEffectiveConfig,
  resolveManagedPaths: () => resolveManagedPaths,
  stageConfigFiles: () => stageConfigFiles,
  syncEntryCovering: () => syncEntryCovering,
  syncEntrySources: () => syncEntrySources
});
import { copyFileSync as copyFileSync2, existsSync as existsSync6, mkdirSync as mkdirSync8, readFileSync as readFileSync6, readdirSync as readdirSync3, rmSync as rmSync4, statSync as statSync5, writeFileSync as writeFileSync6 } from "node:fs";
import { createHash as createHash4 } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { dirname as dirname4, join as join10, relative, sep as sep2 } from "node:path";
function expandTilde(p) {
  if (p !== "~" && !p.startsWith("~/") && !p.startsWith(`~${sep2}`)) return p;
  return join10(process.env.HOME ?? process.env.USERPROFILE ?? "", p.slice(1));
}
function syncEntryCovering(rel) {
  return INSTANCE_SYNC_ENTRIES.find((e) => rel === e.entry || rel.startsWith(`${e.entry}/`));
}
function syncEntrySources() {
  return INSTANCE_SYNC_ENTRIES.filter((e) => e.localSource !== void 0).map((e) => ({ entry: e.entry, root: expandTilde(e.localSource) }));
}
function mergeConfigLayers(layers) {
  let effective = {};
  const errors = [];
  for (const layer of layers) {
    if (layer.parseError) {
      errors.push(`${layer.basename} \u89E3\u6790\u5931\u8D25\uFF1A${layer.parseError}`);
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
  const abs = sub === "" ? root : join10(root, sub);
  if (!existsSync6(abs)) return;
  const st = statSync5(abs);
  if (st.isFile()) {
    out.push({ rel: toPosix(emit), hash: shortHash(readFileSync6(abs)) });
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync3(abs)) {
    const child = sub === "" ? name : `${sub}/${name}`;
    const childAbs = join10(root, child);
    const childStat = statSync5(childAbs);
    if (childStat.isDirectory()) walkEntry(root, `${emit}/${name}`, child, out);
    else if (childStat.isFile()) out.push({ rel: toPosix(`${emit}/${name}`), hash: shortHash(readFileSync6(childAbs)) });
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
  const dir = opts.dir ?? join10(process.env.HOME ?? process.env.USERPROFILE ?? "", ".config", "opencode");
  const layers = [];
  for (const name of CONFIG_CANDIDATES) {
    const abs = join10(dir, name);
    if (!existsSync6(abs)) continue;
    layers.push(parseLayer(name, readFileSync6(abs, "utf-8")));
  }
  const { effective, errors } = mergeConfigLayers(layers);
  return { dir, layers, effective, layerErrors: errors };
}
function readLocalConfig(opts = {}) {
  const cfg = readLocalEffectiveConfig({ dir: opts.dir });
  const dir = cfg.dir;
  const authPath = opts.authPath ?? join10(process.env.HOME ?? process.env.USERPROFILE ?? "", ".local", "share", "opencode", "auth.json");
  const files = [];
  const warnings = [];
  for (const entry of INSTANCE_SYNC_ENTRIES) {
    const root = entry.localSource === void 0 ? dir : expandTilde(entry.localSource);
    if (entry.localSource !== void 0 && !existsSync6(root)) {
      warnings.push(`\u540C\u6B65\u6761\u76EE ${entry.entry} \u7684\u672C\u5730\u6E90 ${entry.localSource} \u4E0D\u5B58\u5728\uFF1A\u8BE5\u6761\u76EE\u6309\u7A7A\u5904\u7406\uFF0C\u4E0D\u4F1A\u5411\u8FDC\u7A0B\u673A\u5668\u63A8\u9001 ${entry.entry}/ \u4E0B\u7684\u4EFB\u4F55\u6587\u4EF6`);
      continue;
    }
    if (entry.localSource === void 0) walkEntry(dir, entry.entry, entry.entry, files);
    else walkEntry(root, entry.entry, "", files);
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { dir, authPath, authPresent: existsSync6(authPath), layers: cfg.layers, effective: cfg.effective, layerErrors: cfg.layerErrors, warnings, files };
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
  for (const err of local.layerErrors) notes.push(`\u672C\u5730 ${err}\u2014\u2014\u8BE5\u5C42\u672A\u53C2\u4E0E\u5408\u5E76`);
  for (const w of local.warnings) notes.push(w);
  for (const err of peer.layerErrors) notes.push(`\u8FDC\u7A0B\u673A\u5668 ${err}\u2014\u2014\u8BE5\u5C42\u672A\u53C2\u4E0E\u5408\u5E76`);
  const otherLayers = CONFIG_CANDIDATES.filter((name) => name !== plan.basename && peer.layers.some((l) => l.basename === name));
  plan.files = [...diff.add, ...diff.change].filter((rel) => !CONFIG_CANDIDATES.includes(rel));
  if (otherLayers.length > 0 && !commentedTarget) {
    notes.push(`\u8FDC\u7A0B\u673A\u5668\u7684 ${otherLayers.join("/")} \u662F\u4F4E\u4F18\u5148\u7EA7\u5C42\uFF08\u88AB ${plan.basename} \u8986\u76D6\uFF09\uFF0C\u53EA\u53C2\u4E0E\u5408\u5E76\u3001\u4E0D\u5355\u72EC\u63A8`);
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
      if (applied.removed.length > 0) notes.push(`\u6309\u4F60\u7684\u9009\u62E9\u5220\u9664\uFF1A${applied.removed.join("\u3001")}\uFF08\u65E7\u914D\u7F6E\u5DF2\u5148\u5907\u4EFD\uFF09`);
      const missed = plan.keyDeletes.requested.filter((spec) => !applied.removed.includes(spec));
      if (missed.length > 0) notes.push(`\u4EE5\u4E0B\u5220\u9664\u8BF7\u6C42\u6CA1\u6709\u5BF9\u5E94\u9879\uFF08\u5DF2\u5FFD\u7565\uFF09\uFF1A${missed.join("\u3001")}`);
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
          fold(dir, entry, fromComponent ? "\u7EC4\u4EF6\u58F0\u660E\u7684\u76EE\u5F55\u6761\u76EE" : `\`${pluginEntryRaw(entry)}\``);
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
      notes.push(`\u672C\u5730\u8DEF\u5F84\u63D2\u4EF6\u6761\u76EE\u4E0D\u4F1A\u540C\u6B65\u5230\u8FDC\u7A0B\u673A\u5668\uFF1A${barePathDropped.map((r) => `\`${r}\``).join("\u3001")}\uFF08\u8FDC\u7A0B\u673A\u5668\u6CA1\u6709\u63A7\u5236\u7AEF\u7684\u6587\u4EF6\u7CFB\u7EDF\u8DEF\u5F84\uFF1B\u79BB\u7EBF\u643A\u5E26\u7528 apply --with-components\uFF09`);
    }
    for (const [owner, labels] of folded) {
      const loose = looseOwners.has(owner) ? '\uFF1B\u88F8 sync \u624B\u91CC\u6CA1\u6709\u7EC4\u4EF6 manifest\uFF0C\u5E26 scope \u7684 npm \u540D\u6309"\u53BB scope \u540C\u540D"\u5224\u540C\u5305\uFF08\u8981\u7CBE\u786E\u5224\u5B9A\u8BF7\u5E26 --with-components\uFF09' : "";
      notes.push(`\u7EC4\u4EF6 \`${owner}\` \u53EA\u7559\u4E00\u6761\u76EE\u5F55\u6761\u76EE\uFF1A${labels.join("\u3001")} \u4E0D\u5355\u72EC\u6210\u6761${foldedOptions.has(owner) ? "\uFF08options \u5DF2\u5E76\u5165\u76EE\u5F55\u6761\u76EE\uFF09" : ""}${loose}`);
    }
    for (const [owner, candidates] of looseCandidates) {
      if (candidates.size > 1) {
        notes.push(`\u5224\u4E0D\u51FA\u54EA\u6761\u662F\u7EC4\u4EF6 \`${owner}\` \u7684 npm \u540D\uFF08\u53BB scope \u540C\u540D\uFF1A${[...candidates].map((c) => `\`${c}\``).join("\u3001")}\uFF09\u2014\u2014\u8FD9\u4E9B\u6761\u76EE\u539F\u6837\u540C\u6B65\uFF1B\u8981\u7CBE\u786E\u5224\u5B9A\u8BF7\u5E26 --with-components`);
      }
    }
    if (plugins.length > 0) merged.plugins = plugins;
    else delete merged.plugins;
    plan.managedPlugins = [...opts.componentPlugins ?? []];
    if (plan.preservedPluginKey) notes.push("\u8FDC\u7A0B\u673A\u5668\u7684 v1 plugin \u952E\u7531\u5B83\u81EA\u5DF1\u7684 OpenChamber \u7BA1\u7406\uFF0C\u539F\u6837\u4FDD\u7559");
    if (plan.managedPlugins.length > 0) notes.push(`\u7EC4\u4EF6\u63D2\u4EF6\u6761\u76EE\uFF1A${plan.managedPlugins.map((e) => typeof e === "string" ? e : `${e.package}\uFF08\u5E26 options\uFF09`).join("\u3001")}`);
    plan.merged = merged;
    plan.configChanged = hasChanges(peer.effective, merged);
    if (plan.configChanged) plan.files.unshift(plan.basename);
    if (commentedTarget) {
      if (opts.preferCommentedTarget) {
        plan.commentsWillBeLost = true;
        notes.push(`\u8FDC\u7A0B\u673A\u5668 ${peer.targetBasename} \u91CC\u6709\u6CE8\u91CA\uFF0C\u6309\u4F60\u7684\u9009\u62E9\u5199\u56DE\uFF08\u6CE8\u91CA\u4F1A\u4E22\uFF09`);
      } else {
        plan.shadowed = findShadowedKeys(jsoncLayer?.parsed ?? {}, merged).filter((key) => key.split(".")[0] !== "plugin" && key.split(".")[0] !== "plugins");
        notes.push(`\u8FDC\u7A0B\u673A\u5668 ${peer.targetBasename} \u6709\u6CE8\u91CA\uFF0C\u4E0D\u91CD\u5199\u5B83\uFF08\u6CE8\u91CA\u662F\u4F60\u7684\u6587\u6863\uFF09\uFF1B\u672C\u6B21\u5199 opencode.json`);
        if (plan.shadowed.length > 0) {
          notes.push(`\u4EE5\u4E0B\u952E\u4F1A\u88AB\u8FDC\u7A0B\u673A\u5668 ${peer.targetBasename} \u7684\u73B0\u503C\u8986\u76D6\uFF0C\u540C\u6B65\u540E\u4E0D\u751F\u6548\uFF1A${plan.shadowed.join("\u3001")}\u2014\u2014\u66F4\u65B0\u6216\u5220\u6389\u90A3\u4E2A\u6587\u4EF6\u624D\u751F\u6548`);
        }
      }
    }
  } else {
    notes.push("\u672C\u5730\u6CA1\u6709 opencode.json/jsonc \u2014\u2014 \u53EA\u540C\u6B65\u76EE\u5F55\u7C7B\u6761\u76EE");
  }
  if (diff.unknown.length > 0) notes.push(`${diff.unknown.length} \u4E2A\u6587\u4EF6\u8FDC\u7A0B\u673A\u5668\u6CA1\u7B97\u51FA\u6587\u4EF6\u6307\u7EB9\uFF08\u7F3A sha256sum\uFF09\uFF1A\u6309"\u4E0D\u53EF\u5224\u5B9A"\u5904\u7406\uFF0C\u4E0D\u5F53\u4F5C\u76F8\u540C`);
  if (diff.peerOnly.length > 0 && plan.deletes.length === 0) {
    notes.push(`\u8FDC\u7A0B\u673A\u5668\u72EC\u6709\u7684 ${diff.peerOnly.length} \u4E2A\u6587\u4EF6\u4E0D\u4F1A\u88AB\u52A8\uFF08\u8981\u5220\u5F97\u663E\u5F0F\u52FE\u9009\uFF09`);
  }
  if (plan.keyDeleteCandidates.length > 0 && plan.keyDeletes.requested.length === 0) {
    const list = plan.keyDeleteCandidates.map((c) => c.collection ? `${c.collection}:${c.key}` : c.key);
    notes.push(`\u8FDC\u7A0B\u673A\u5668\u72EC\u6709\u3001\u672C\u5730\u6CA1\u6709\u7684\u914D\u7F6E\u9879\u4E0D\u4F1A\u88AB\u52A8\uFF08\u8981\u5220\u5F97\u663E\u5F0F\u52FE\u9009\uFF09\uFF1A${list.join("\u3001")}`);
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
  mkdirSync8(opts.destDir, { recursive: true });
  const staged = [];
  for (const rel of opts.files) {
    if (!isSafeConfigRel(rel)) continue;
    if (CONFIG_CANDIDATES.includes(rel)) continue;
    const mapped = opts.sources?.find((s) => rel === s.entry || rel.startsWith(`${s.entry}/`));
    const sub = mapped ? rel.slice(mapped.entry.length + 1) : rel;
    const src = join10(mapped ? mapped.root : opts.sourceDir, sub);
    if (!existsSync6(src)) continue;
    const dest = join10(opts.destDir, rel);
    mkdirSync8(dirname4(dest), { recursive: true });
    copyFileSync2(src, dest);
    staged.push(rel);
  }
  if (opts.mergedConfig) {
    writeFileSync6(join10(opts.destDir, opts.mergedConfig.basename), opts.mergedConfig.content);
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
  if (nl < 0) throw new Error("\u62C9\u53D6\u8F93\u51FA\u91CC\u6CA1\u6709 PULL_SIZE \u884C");
  const line = buf.subarray(0, nl).toString("utf-8").trim();
  const m = /^PULL_SIZE (\d+)$/.exec(line);
  if (!m) throw new Error(`\u62C9\u53D6\u8F93\u51FA\u5934\u4E0D\u662F PULL_SIZE\uFF1A${line.slice(0, 80)}`);
  return { bytes: Number(m[1]), gzip: buf.subarray(nl + 1) };
}
function parsePullFailures(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const missing = lines.filter((l) => l.startsWith("PULL_MISSING ")).map((l) => l.slice("PULL_MISSING ".length));
  const errs = lines.filter((l) => l.startsWith("PULL_ERR ")).map((l) => l.slice("PULL_ERR ".length));
  const parts = [];
  if (missing.length > 0) parts.push(`\u8FDC\u7A0B\u673A\u5668\u5DF2\u4E0D\u5B58\u5728\uFF1A${missing.join("\u3001")}`);
  if (errs.length > 0) parts.push(errs.join("\uFF1B"));
  return parts.join("\uFF1B") || text.split("\n").filter(Boolean).slice(-1)[0] || "\u62C9\u53D6\u5931\u8D25";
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
    if (!tarChecksumOk(header)) throw new Error(`tar \u5934\u6821\u9A8C\u5931\u8D25\uFF08\u504F\u79FB ${off}\uFF09\uFF1A\u6D41\u88AB\u622A\u65AD\u6216\u635F\u574F`);
    const rawName = fieldString(header, 0, 100);
    const size = fieldOctal(header, 124, 12);
    if (size < 0) throw new Error("tar \u5C3A\u5BF8\u5B57\u6BB5\u975E\u6CD5\uFF1A\u6D41\u88AB\u622A\u65AD\u6216\u635F\u574F");
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = fieldString(header, 345, 155);
    const magic = fieldString(header, 257, 6);
    let name = magic.startsWith("ustar") && prefix ? `${prefix}/${rawName}` : rawName;
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new Error("tar \u6570\u636E\u6BB5\u622A\u65AD\uFF1A\u6D41\u4E0D\u5B8C\u6574");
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
    // 没有运行时 node 就无法安全合并 JSON——零写入回报；绝不退回整份覆盖。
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
        // exe/bin 是标量：剥一个尾 \n，兼容旧行式发射（readlink/sed 输出的尾
        // 换行被 base64 进载荷）——新发射端已在源头规整，此处是双端收口的容错。
        // args 是 \n 分隔列表，尾 \n 属列表语义，不剥离。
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
    // 监听套接字（仅 LISTEN）：先全量吐（封顶 200），应用端口 inode 另集。
    // ⚠️ 第 10 字段必须写 ${10}：POSIX sh 里 $10 解析成 ${1}0（26.101 实证
    // "SOCK 0:0" → 转录解析失败 → 一切核验恒 probe-fail）。同理 /proc stat
    // 的 starttime 是第 20 字段，必须 ${20}。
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
    // 应用端口监听者：inode ↔ /proc/<pid>/fd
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
    // 候选行发射器（app/serve/engine 三类共用）：分列 cmdline、启动时刻、uid、
    // 监听 inode、OPENCODE_BINARY、祖先链标记。
    "emit_cand() {",
    "  _kind=$1; _pid=$2",
    `  _args=$(tr '\\0' '\\n' < "/proc/$_pid/cmdline" 2>/dev/null | base64 2>/dev/null | tr -d '\\n')`,
    '  [ -n "$_args" ] || return 0',
    "  # exe/bin \u662F\u5355\u503C\u6807\u91CF\uFF1Areadlink/sed \u8F93\u51FA\u7684\u5C3E \\n \u4F1A\u88AB base64 \u8FDB\u8F7D\u8377\uFF08\u89E3\u7801\u7AEF",
    "  # \u9010\u5B57\u6BD4\u5BF9\u5373 bin-mismatch/app-not-managed\uFF09\u2014\u2014\u5148\u7ECF\u547D\u4EE4\u66FF\u6362\u6355\u83B7\uFF08\u5929\u7136\u5265\u5C3E",
    "  # \u6362\u884C\uFF09\u518D\u7F16\u7801\u3002args \u662F \\n \u5206\u9694\u5217\u8868\uFF0C\u5C3E \\n \u5C5E\u5217\u8868\u8BED\u4E49\uFF0C\u4E0D\u5728\u6B64\u89C4\u6574\u3002",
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
    "// location \u4FE1\u5C01\uFF1A\u8FD4\u56DE {location,data} \u7684\u7AEF\u70B9\u5FC5\u987B\u5E26\u5339\u914D\u7684\u89C4\u8303\u5316 directory\u3002",
    "// \u57FA\u51C6 = \u8FDC\u7AEF\u89C4\u8303\u5316 HOME\uFF1B\u4E24\u4FA7\u540C\u7528 lexical posix \u89C4\u5219\uFF08\u5F15\u64CE\u81EA\u62A5 directory",
    "// \u7ECF\u540C\u4E00\u89C4\u8303\u5316\u540E\u5FC5\u987B\u4E0E HOME \u4E00\u81F4\uFF09\uFF1B\u7F3A\u5931\u6216\u4E0D\u7B26\u90FD ENVFAIL\u3002",
    "const ocEnvelope = (j, state) => {",
    '  if (!j || typeof j !== "object" || Array.isArray(j)) return { fail: "no-envelope" };',
    '  const dir = j.location && typeof j.location === "object" ? j.location.directory : undefined;',
    '  if (typeof dir !== "string" || !dir) return { fail: "no-envelope" };',
    "  const nd = ocNorm(dir);",
    '  if (!nd) return { fail: "bad-envelope" };',
    '  if (nd !== state.dir) return { fail: "env-mismatch" };',
    "  return { fail: null, data: j.data };",
    "};",
    "// \u9ED8\u8BA4\u6A21\u578B\u58F0\u660E\u6295\u5F71\uFF1A`p/m[#v]`\uFF08\u9996\u4E2A / \u62C6 Provider\uFF0C\u6A21\u578B ID \u5176\u4F59 / \u4FDD\u7559\uFF0C",
    "// # \u5355\u72EC\u63D0\u53D6\u53D8\u4F53\uFF09\u6216 {providerID, model, variant?}\uFF1B\u5F62\u72B6\u4E0D\u7B26 \u2192 null\u3002",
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
    "    // D-9 \u9884\u70ED\u7F1D\uFF1A\u5F15\u64CE\u9884\u70ED\u672A\u5B8C\u65F6\u9996\u67E5\u5076\u53D1\u7A7A\u5217\u8868\uFF08\u671F\u671B\u884C\u7F3A\u5931\uFF09\u2192 \u4E0E model \u6BB5",
    "    // \u540C\u6B3E\u7684\u4E00\u6B21 \u22642s \u5EF6\u8FDF\u53EA\u8BFB\u91CD\u67E5\uFF08\u8BA1\u5165\u603B\u9884\u7B97\uFF09\uFF1B\u9519\u8BEF\u8DEF\u5F84\uFF08\u975E 200/\u89E3\u6790\u5931\u8D25\uFF09",
    "    // \u4E0D\u91CD\u67E5\uFF0C\u7EF4\u6301 unknown\u3002\u91CD\u67E5\u884C\u6574\u6BB5\u66FF\u6362\u9996\u67E5\u884C\uFF08PROV_DELAYRE \u6807\u8BB0\uFF09\u3002",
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
    "        // av \u6295\u5F71\u5217\u4FDD\u7559\uFF08\u534F\u8BAE\u884C\u683C\u5F0F\u96F6\u53D8\u5316\uFF09\uFF1A\u9489\u7248 2.6.6 \u5951\u7EA6\u91CC\u884C\u5BF9\u8C61\u65E0",
    '        // available \u5B57\u6BB5\u2014\u2014\u672C\u5217\u5BF9\u9489\u7248\u5F15\u64CE\u6052 "-"\uFF0C\u4EC5\u8BCA\u65AD\u7528\uFF1B\u5224\u5B9A\u5668\u4E0D\u8BFB\u5B83\u3002',
    '        const av = row.available === true ? "1" : row.available === false ? "0" : row.available === undefined ? "-" : "?";',
    '        out("PROV " + row.id + " " + act + " " + field(row.package) + " " + field(row.integrationID) + " " + av);',
    "        n++;",
    "      }",
    "      // \u671F\u671B provider \u9996\u67E5\u7F3A\u5931\u4E14\u9884\u7B97\u5141\u8BB8 \u2192 \u4E00\u6B21\u5EF6\u8FDF\u91CD\u67E5\uFF08\u9884\u7B97\u5C01\u9876\u540C model \u6BB5\uFF09\u3002",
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
    "      // \u6A21\u578B\u5FEB\u7167\u7ADE\u6001\u7F1D\uFF1A\u671F\u671B\u5BF9\u9996\u67E5\u65E0\u884C\u4E14\u9884\u7B97\u5141\u8BB8 \u2192 \u4E00\u6B21 \u22642s \u5EF6\u8FDF\u53EA\u8BFB\u91CD\u8BFB\u3002",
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
        // '-' = 真缺失 → undefined；'?' = 不可用 → 原样保留（判定 unknown）；
        // 其余 token 原样（'active' 等未知值由判定器定界）。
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
  if (o.local.length === 0) return { sync: "unknown", reason: "\u63A7\u5236\u7AEF\u6CA1\u6709\u53EF\u63A8\u9001\u7684 api \u51ED\u636E" };
  if (o.probe.engine !== "running") {
    const why = {
      "not-running": "\u5F15\u64CE\u672A\u8FD0\u884C\uFF08\u542F\u52A8\u540E\u8DD1\u4E00\u6B21\u68C0\u67E5\u6216\u540C\u6B65\u5373\u53EF\u6838\u5BF9\uFF09",
      "no-password": "\u5F15\u64CE\u5728\u8DD1\u4F46\u53D6\u4E0D\u5230\u5B83\u7684 API \u5BC6\u7801\uFF08\u5916\u90E8\u5B9E\u4F8B\uFF1F\uFF09",
      "runtime-missing": "\u8FDC\u7A0B\u673A\u5668\u7F3A\u8FD0\u884C\u65F6 node\u2014\u2014\u5148\u5B89\u88C5",
      "probe-fail": "\u5F15\u64CE\u51ED\u636E\u63A2\u6D4B\u5931\u8D25\uFF08\u8FDE\u63A5\u8FDC\u7A0B\u673A\u5668\u6216\u8F93\u51FA\u5F02\u5E38\uFF09"
    };
    return { sync: "unknown", reason: why[o.probe.engine] };
  }
  if (o.probe.credsParseFail) return { sync: "unknown", reason: "\u5F15\u64CE /api/credential \u8F93\u51FA\u89E3\u6790\u5931\u8D25" };
  if (o.probe.creds.some((c) => c.id === "?")) return { sync: "unknown", reason: "\u5F15\u64CE\u51ED\u636E\u884C integrationID \u4E0D\u53EF\u7528\uFF08?\uFF09\u2014\u2014\u751F\u6548\u503C\u4E0D\u80FD\u786E\u8BA4\uFF0C\u4E0D\u56DE\u9000 entry.id" };
  if (o.probe.creds.some((c) => c.active === "?")) return { sync: "unknown", reason: "\u5F15\u64CE\u51ED\u636E\u884C\u7684\u6D3B\u52A8\u4F4D\u4E0D\u53EF\u8BFB\u2014\u2014\u751F\u6548\u503C\u4E0D\u80FD\u786E\u8BA4" };
  const activeById = /* @__PURE__ */ new Map();
  for (const c of o.probe.creds) {
    if (c.active !== "1") continue;
    const list = activeById.get(c.id) ?? [];
    list.push(c);
    activeById.set(c.id, list);
  }
  for (const [id, rows] of activeById) {
    if (rows.length > 1) return { sync: "unknown", reason: `\u5F15\u64CE\u91CC ${id} \u6709 ${rows.length} \u884C\u6D3B\u52A8\u51ED\u636E\u2014\u2014\u751F\u6548\u503C\u4E0D\u80FD\u786E\u8BA4` };
  }
  const problems = [];
  for (const want of o.local) {
    const rows = activeById.get(want.id);
    if (!rows || rows.length === 0) problems.push(`${want.id}\uFF08\u5F15\u64CE\u91CC\u6CA1\u6709\u6D3B\u52A8\u51ED\u636E\uFF09`);
    else if (!rows[0].fp) problems.push(`${want.id}\uFF08\u5F15\u64CE\u5B58\u7684\u4E0D\u662F api key\uFF09`);
    else if (rows[0].fp !== want.fp) problems.push(`${want.id}\uFF08\u65E7 key\uFF0C\u5C3E\u53F7 ${rows[0].tail4 ?? "?"}\uFF09`);
  }
  if (problems.length) return { sync: "drift", reason: `\u5F15\u64CE\u51ED\u636E\u4E0E\u63A7\u5236\u7AEF\u4E0D\u4E00\u81F4\uFF1A${problems.join("\u3001")}` };
  const extra = o.probe.creds.filter((c) => c.active === "1" && !o.local.some((l) => l.id === c.id)).length;
  return { sync: "match", reason: extra ? `\u5F15\u64CE\u53E6\u6709 ${extra} \u4E2A\u8FDC\u7A0B\u673A\u5668\u81EA\u5EFA\u51ED\u636E\uFF08\u4E0D\u52A8\uFF09` : void 0 };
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
    // 代际采样：/proc 重读应用/引擎 PID 启动时刻 + 引擎仍持有目标端口监听。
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
    "// AUTHFILE \u6307\u7EB9 + DB \u5728\u4F4D\uFF08\u6F02\u79FB\u663E\u793A\u8BFB\u4FA7\uFF1B\u65E9\u9000\u8DEF\u5F84\u4E5F\u5982\u5B9E\u62A5\uFF09\u3002",
    "function ocAuthfile() {",
    '  const home = process.env.HOME || "";',
    '  const A = home + "/.local/share/opencode/auth.json";',
    '  try { const b = fs.readFileSync(A); out("AUTHFILE " + crypto.createHash("sha256").update(b).digest("hex")); out(String(Math.floor(fs.statSync(A).mtime.getTime() / 1000))); }',
    '  catch { out("AUTHFILE=MISSING"); }',
    '  try { if (fs.existsSync(home + "/.local/share/opencode/opencode.db")) out("DB=present"); else out("DB=missing"); } catch { out("DB=missing"); }',
    "}",
    "// \u5F15\u64CE\u7AEF\u53E3/\u5BC6\u7801\uFF1A\u53EA\u4ECE**\u5DF2\u7ED1\u5B9A**\u7684\u5F15\u64CE\u8FDB\u7A0B\u73AF\u5883\u4E0E\u542F\u52A8\u53C2\u6570\u8BFB\uFF08\u4E0D\u51FA\u5BF9\u7AEF\uFF09\u3002",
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
    "  // stdin \u53EA\u5728 sync \u627F\u8F7D\u8F7D\u8377\uFF1B\u5176\u4F59\u6A21\u5F0F\u4E5F\u5FC5\u987B\u6392\u7A7A\uFF08ssh \u7BA1\u9053\u4E0D\u60AC\uFF09\u3002",
    '  let payload = "";',
    '  const stdinDone = new Promise((res) => { process.stdin.on("data", (d) => { payload += d }); process.stdin.on("end", res); process.stdin.on("error", res); });',
    "  ocAuthfile();",
    '  const t = parseLocatorTranscript(Buffer.from(process.env.LOC_B64 || "", "base64").toString("utf8"));',
    '  if (!t) { out("LOCBAD"); out("ENGINE=probe-fail"); out("RUN_DONE"); return; }',
    "  // \u8F6C\u5F55\u539F\u6837\u56DE\u5410\uFF08\u767D\u540D\u5355\u884C\uFF1B\u63A7\u5236\u7AEF\u5224\u5B9A\u5668\u7528\u5B83\u505A\u540C\u6E90\u4EA4\u53C9\u6838\u9A8C\uFF09\u3002",
    "  // \u7AEF\u53E3 hex \u4E0E\u5B9A\u4F4D\u5668\u540C\u89C4\u5219 4 \u4F4D\u8865\u96F6\uFF08/proc \u5730\u5740\u5217\u6052 %04X\uFF09\uFF1A\u8F6C\u5F55\u662F\u7ED1\u5B9A",
    "  // \u8BC1\u636E\uFF0C\u4E24\u7AEF\u540C\u5F62\u624D\u53EF\u9010\u5B57\u5BF9\u8D26\uFF1B\u89E3\u6790\u7AEF\u53EA\u53D6\u6570\u503C\uFF0C\u4F46\u683C\u5F0F\u4E0D\u5F97\u6F02\u79FB\u3002",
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
    "  // \u53D6\u8BC1\u7ED3\u675F\u4EE3\u9645\u590D\u9A8C\uFF08verify/sync \u901A\u7528\uFF09\uFF1A\u8FDE\u63A5\u524D\u540E\u4E0E\u7ED3\u675F\u5404\u91C7\u6837\u4E00\u6B21\u3002",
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
    // 转录必须整段落盘：locatorScriptBody 是多行脚本，行尾拼接 `> "$LOC"` 只
    // 重定向最后一行（echo LOCEND）——真机实证 $LOC 仅剩 LOCEND、整份转录漏到
    // stdout → 解析恒 LOCBAD。花括号组把重定向作用于整段（body 含函数定义与
    // 循环，组内原样展开）。
    "{\n" + locatorScriptBody({ appVersion: o.appVersion, instancePort: o.instancePort, enginePath: o.enginePath }) + '\n} > "$LOC"',
    `N="${p.node}"`,
    `if [ ! -x "$N" ]; then echo 'ENGINE=runtime-missing'; rm -f "$LOC" "$PROG"; exit 0; fi`,
    // 程序体落临时文件后由 node 按文件执行：node 的 argv 里只有路径，无程序体。
    `printf %s '${progB64}' | base64 -d > "$PROG"`,
    // sync 的提交载荷解码后直通 node stdin（与程序体同一份 stdin 载荷）；
    // 其余模式 node stdin 恒 EOF（启动器已排空，ssh 管道不悬）。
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
    for (const name of readdirSync3(base)) {
      const abs = join10(base, name);
      const st = statSync5(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(toPosix(relative(dir, abs)));
    }
  };
  if (existsSync6(dir)) walk(dir);
  return out.sort();
}
var PEER_CONFIG_DIR, PEER_AUTH_PATH, INSTANCE_SYNC_ENTRIES, CONFIG_CANDIDATES, MANAGED_COLLECTIONS, MAX_PULL_BYTES, BINDING_REASON_TEXT, PROVIDER_PROBE_MARKER, AUTHSYNC_RUN_MARKER;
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
      // 技能本体在控制端是 ~/.agents/skills 的实体目录（方案 A：清单明写来源，配置目录零链接、
      // 零影子副本）。localSource 只作用于本机读取；对端仍是相对名 `skills/`，目标路径不变。
      { entry: "skills", localSource: "~/.agents/skills" }
    ];
    CONFIG_CANDIDATES = ["opencode.json", "opencode.jsonc"];
    MANAGED_COLLECTIONS = [
      { id: "provider", path: ["provider"] },
      // opencode v2 的复数形状（custom provider 写这里：providers.<id>.settings.baseURL）。
      // legacy 单数仍在列表里：老配置/老 CLI 还在用它，两边都要纳入"peer-only 报告"。
      { id: "providers", path: ["providers"] },
      { id: "mcp.servers", path: ["mcp", "servers"] }
    ];
    MAX_PULL_BYTES = 512 * 1024 * 1024;
    BINDING_REASON_TEXT = {
      "no-managed-paths": "\u53D7\u7BA1\u8DEF\u5F84\u6216\u5F15\u64CE pin \u7F3A\u5931\u2014\u2014\u65E0\u6CD5\u8BC1\u5B9E\u5F52\u5C5E\uFF08\u5148 apply/plan \u56FA\u5B9A\u5F15\u64CE\uFF09",
      "no-app-listener": "\u5E94\u7528\u7AEF\u53E3\u65E0\u76D1\u542C\u8005\u2014\u2014\u76EE\u6807\u5B9E\u4F8B\u672A\u8FD0\u884C\uFF08\u542F\u52A8\u540E\u518D\u8BD5\uFF09",
      "multi-app-listener": "\u5E94\u7528\u7AEF\u53E3\u76D1\u542C\u8005\u4E0D\u552F\u4E00\u2014\u2014\u4E0D\u80FD\u786E\u8BA4\u76EE\u6807\u5B9E\u4F8B",
      "app-not-managed": "\u7AEF\u53E3\u76D1\u542C\u8005\u4E0D\u5728\u53D7\u7BA1\u8DEF\u5F84\u2014\u2014\u4E0D\u662F\u672C\u5DE5\u5177\u7BA1\u7406\u7684\u5B9E\u4F8B",
      "uid-mismatch": "\u8FDB\u7A0B\u5C5E\u4E3B\u4E0E SSH \u4F1A\u8BDD\u4E0D\u4E00\u81F4\u2014\u2014\u4E0D\u505A\u5F52\u5C5E\u731C\u6D4B",
      "no-opencode-binary": "serve \u542F\u52A8\u8FDB\u7A0B\u6CA1\u6709 OPENCODE_BINARY \u8BC1\u636E\u2014\u2014\u5F52\u5C5E\u4E0D\u53EF\u8BC1\u5B9E",
      "bin-mismatch": "OPENCODE_BINARY \u4E0E\u6863\u6848 pin \u4E0D\u4E00\u81F4\u2014\u2014\u5F15\u64CE\u5DF2\u88AB\u6362\u51FA",
      "no-serve": "\u6CA1\u6709\u627E\u5230\u53D7\u7BA1 serve \u542F\u52A8\u8FDB\u7A0B",
      "multi-serve": "\u53D7\u7BA1 serve \u542F\u52A8\u8FDB\u7A0B\u4E0D\u552F\u4E00\u2014\u2014\u4E0D\u80FD\u786E\u8BA4\u76EE\u6807",
      "chain-broken": "\u8FDB\u7A0B\u94FE\u8DEF\u65E0\u6CD5\u8BC1\u5B9E\uFF08\u7956\u5148\u94FE\u7F3A\u5931\u6216\u4E0D\u8FDE\u7EED\uFF09",
      "no-engine": "\u53D7\u7BA1\u94FE\u4E0A\u6CA1\u6709\u5F15\u64CE\u8FDB\u7A0B\u2014\u2014\u5F15\u64CE\u672A\u8FD0\u884C\u6216\u5DF2\u6362\u51FA",
      "multi-engine": "\u5F15\u64CE\u5019\u9009\u4E0D\u552F\u4E00\u2014\u2014\u4E0D\u505A\u9996\u8FDB\u7A0B\u56DE\u9000",
      "engine-no-listen": "\u5F15\u64CE\u672A\u6301\u6709\u76EE\u6807\u73AF\u56DE\u76D1\u542C\u5957\u63A5\u5B57",
      "engine-port-unknown": "\u5F15\u64CE\u7AEF\u53E3\u65E0\u6CD5\u5B9A\u4F4D"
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
import { existsSync, mkdirSync as mkdirSync2, readFileSync, renameSync as renameSync2, writeFileSync } from "node:fs";
import { dirname, join as join3 } from "node:path";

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
init_remote_instance();
var log = createLogger("remote-instances");
function remoteInstancesPath(home) {
  return join3(home, "remote-instances.json");
}
function createRemoteInstancesStore(path, opts = {}) {
  let instances = [];
  function load() {
    if (!existsSync(path)) return;
    try {
      const raw = JSON.parse(readFileSync(path, "utf-8"));
      if (!Array.isArray(raw.instances)) return;
      instances = raw.instances.filter((i) => i && typeof i.id === "string" && typeof i.host === "string" && i.host);
    } catch (err) {
      log.warn(`failed to load ${path}: ${err.message}`);
    }
  }
  let writeQueued;
  let pending;
  function writeNow() {
    if (!pending) return;
    const snapshot = pending;
    pending = void 0;
    try {
      mkdirSync2(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ instances: snapshot }, null, 2), { mode: 384 });
      renameSync2(tmp, path);
    } catch (err) {
      log.warn(`persist failed: ${err.message}`);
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
      sshAuth,
      sshPassword,
      port: i.port > 0 ? i.port : 22,
      instancePort: i.instancePort > 0 ? i.instancePort : DEFAULT_INSTANCE_PORT,
      localPort: i.localPort > 0 ? i.localPort : DEFAULT_LOCAL_PORT,
      appVersion: i.appVersion?.trim() || DEFAULT_APP_VERSION,
      enabled: i.enabled ?? true,
      provision: i.provision === "reuse" ? "reuse" : void 0,
      // 出口策略是闭集：认不出来的值等于没设（= auto，由探测决定），
      // 不能让一个拼错的值悄悄变成"总是经控制端"。
      egress: i.egress === "relay" || i.egress === "direct" ? i.egress : void 0,
      // 绑定面同款闭集纪律：认不出 = 未设 = loopback。lan 是显式 opt-in
      // （对端局域网暴露），绝不能让一个拼错的值悄悄开过去。
      bind: i.bind === "lan" ? "lan" : void 0,
      // C2b: per-peer provider URL rewrites — only non-empty strings survive, so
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
      // undefined → 默认种子；[] 是用户显式清空，必须原样保留。
      ignorePaths: sanitizeIgnorePaths(i.ignorePaths ?? DEFAULT_IGNORE_PATHS),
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
import { readFileSync as readFileSync2, readdirSync, statSync as statSync2 } from "node:fs";
import { join as join4 } from "node:path";
var NON_KEY = /(^|\.)(pub|bak|old)$|^(known_hosts|authorized_keys|config)/;
function enumerateSshIdentities(home) {
  const sshDir = join4(home, ".ssh");
  const candidates = [];
  let dirEntries = [];
  try {
    dirEntries = readdirSync(sshDir, { withFileTypes: true }).map((e) => ({ name: e.name, isFile: e.isFile() }));
  } catch {
    return { candidates, error: `\u8BFB\u4E0D\u4E86 ${sshDir}\uFF08\u4E0D\u5B58\u5728\u6216\u4E0D\u53EF\u8BFB\uFF09` };
  }
  for (const entry of dirEntries) {
    if (!entry.isFile || NON_KEY.test(entry.name)) continue;
    const full = join4(sshDir, entry.name);
    try {
      if (!statSync2(full).isFile()) continue;
    } catch {
      continue;
    }
    const hasPub = dirEntries.some((e) => e.isFile && e.name === `${entry.name}.pub`);
    candidates.push({
      kind: "key",
      value: full,
      label: hasPub ? `${entry.name}\uFF08\u6709 .pub\uFF09` : entry.name,
      hasPub
    });
  }
  let configText = "";
  try {
    configText = readFileSync2(join4(sshDir, "config"), "utf-8");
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
      active = literal ? { kind: "alias", value: literal, label: `${literal}\uFF08\u522B\u540D\xB7\u81EA\u5E26 IdentityFile\uFF09` } : null;
      if (active) candidates.push(active);
      continue;
    }
    if (keyword === "match") {
      active = null;
      continue;
    }
    if (!active) continue;
    if (keyword === "hostname" && value) active.hostName = value;
    else if (keyword === "user" && value) active.user = value;
    else if (keyword === "identityfile" && value) active.identityFile ??= value;
    else if (keyword === "identitiesonly" && value) active.identitiesOnly = /^yes$/i.test(value);
  }
  return { candidates };
}

// ../../src/core/remote-instance-bridge.ts
init_paths();
init_logger();
init_remote_common();
import { spawn as spawn3 } from "node:child_process";
import { createHash as createHash5 } from "node:crypto";
import net2 from "node:net";
import { copyFileSync as copyFileSync3, existsSync as existsSync8, mkdirSync as mkdirSync10, mkdtempSync, openSync, readFileSync as readFileSync8, writeFileSync as writeFileSync8 } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { dirname as dirname5, join as join12 } from "node:path";

// ../../src/core/remote-instance-proxy.ts
init_logger();
import http from "node:http";
import net from "node:net";
var log2 = createLogger("remote-instance-proxy");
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
function isLocalTarget(host) {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
  if (/^127\./.test(h)) return true;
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
    log2.info(line);
    opts.onLog?.(line);
  };
  const server2 = http.createServer((req, res) => {
    const target = parseAbsoluteUrlTarget(req.url ?? "");
    if (!target) {
      res.writeHead(400, { "content-type": "text/plain" }).end("absolute-form http:// URL required\n");
      return;
    }
    if (!isTargetAllowed(target.host, opts.allow)) {
      say(`refused target ${target.host}\uFF08\u4E0D\u5728\u767D\u540D\u5355\uFF1A${(opts.allow ?? []).join(", ") || "\uFF08\u7A7A\uFF09"}\uFF09`);
      res.writeHead(403, { "content-type": "text/plain" }).end("target not in relay allowlist\n");
      return;
    }
    if (!opts.allowLocal && isLocalTarget(target.host)) {
      say(`refused local target ${target.host}:${target.port}\uFF08\u4EE3\u7406\u662F\u7ED9\u5BF9\u7AEF\u51FA\u7F51\u7528\u7684\uFF0C\u4E0D\u662F\u901A\u5F80\u63A7\u5236\u7AEF\u7684\u95E8\uFF09`);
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
      say(`refused target ${target.host}\uFF08\u4E0D\u5728\u767D\u540D\u5355\uFF1A${(opts.allow ?? []).join(", ") || "\uFF08\u7A7A\uFF09"}\uFF09`);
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
import { existsSync as existsSync4 } from "node:fs";
import { join as join8 } from "node:path";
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
    if (!latest || !/^\d+\.\d+\.\d+/.test(latest)) throw new Error("registry \u5143\u6570\u636E\u91CC\u6CA1\u6709\u53EF\u7528\u7684 latest \u5F15\u64CE");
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
  if (d.action === "refuse") return { kind: "refuse", to: d.to, detail: d.detail ?? "\u62D2\u7EDD\u5347\u7EA7" };
  const engineTo = decideEngineTarget({ current: o.engineCurrent ?? o.enginePin, latest: o.engineLatest });
  const engineBehind = !!engineTo && engineTo !== o.engineCurrent;
  if (d.action === "noop") {
    if (!engineBehind) return { kind: "noop", to: d.to, detail: d.detail ?? `\u5DF2\u7ECF\u662F\u8FD9\u4E00\u7248\uFF1A${d.to}` };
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
    if (!packs.length) throw new Error("\u6E20\u9053\u91CC\u6CA1\u6709\u5B8C\u6574\u7684 ocrc-openchamber-pack release");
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
      if (existsSync4(join8(dir, appPackName(version, tier)))) return true;
    }
  }
  for (const tier of TIERS) {
    const file = appPackPath(version, tier);
    if (existsSync4(file) && existsSync4(`${file}.sha512`)) return true;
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
init_ssh_askpass();

// ../../src/core/forward-ownership.ts
init_paths();
import { existsSync as existsSync7, mkdirSync as mkdirSync9, readFileSync as readFileSync7, readdirSync as readdirSync4, rmSync as rmSync5, writeFileSync as writeFileSync7 } from "node:fs";
import { join as join11 } from "node:path";
function forwardMarkerDir(home = ocrcHome()) {
  return join11(home, "forwards");
}
function forwardMarkerPath(instanceId, kind, home = ocrcHome()) {
  const safe = instanceId.replace(/[^A-Za-z0-9._@-]/g, "-").replace(/^\.+/, "_") || "_";
  return join11(forwardMarkerDir(home), `${safe}.${kind}.json`);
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
    return JSON.parse(readFileSync7(path, "utf-8"));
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
    lines.push(`${kind}: pid ${marker.pid}\uFF08${marker.owner}${marker.localPort ? `\uFF0C\u672C\u5730 :${marker.localPort}` : ""}${marker.remotePort ? `\uFF0C\u8FDC\u7A0B :${marker.remotePort}` : ""}\uFF09${alive ? "" : "\u2014\u2014\u8FDB\u7A0B\u5DF2\u4E0D\u5728\uFF08\u9648\u65E7\u6807\u8BB0\uFF09"}`);
  }
  return lines;
}

// ../../src/core/remote-instance-bridge.ts
var log5 = createLogger("remote-instance");
function configDocNote(plan, local) {
  if (plan.configChanged) return `\uFF1B\u914D\u7F6E\u6587\u6863\u5DF2\u5408\u5E76\u5199\u5165 ${plan.basename}`;
  if (local && local.layers.length === 0) return "";
  return "\uFF1B\u914D\u7F6E\u6587\u6863\u65E0\u5DEE\u5F02\uFF08provider \u7B49\u952E\u8FDC\u7A0B\u673A\u5668\u5DF2\u4E0E\u63A7\u5236\u7AEF\u4E00\u81F4\uFF0C\u672A\u91CD\u5199\uFF09";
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
    return { state: "refused", providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `\u63A7\u5236\u7AEF\u914D\u7F6E\u89E3\u6790\u5931\u8D25\uFF08${local.layerErrors.join("\uFF1B")}\uFF09\u2014\u2014\u671F\u671B\u4E0D\u53EF\u516C\u5F0F\u5316\uFF0C\u5B9A\u4E49\u9762\u96F6\u8BF7\u6C42\u62D2\u7EDD` };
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
    return { state: "refused", providerKeys: [], packageById: {}, legacyNpmById: {}, refusedReason: `\u63A7\u5236\u7AEF model \u5F62\u72B6\u4E0D\u652F\u6301\uFF08${Array.isArray(rawModel) ? "\u6570\u7EC4" : typeof rawModel === "object" ? "\u5BF9\u8C61\u5B57\u6BB5\u6B8B\u7F3A" : JSON.stringify(rawModel)}\uFF1A\u987B\u4E3A <provider>/<model> \u6216 {providerID, model}\uFF0C\u6BB5\u975E\u7A7A\uFF09\u2014\u2014\u671F\u671B\u4E0D\u53EF\u516C\u5F0F\u5316\uFF0C\u5B9A\u4E49\u9762\u96F6\u8BF7\u6C42\u62D2\u7EDD` };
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
    const detail = state === "verified" ? "Provider/\u9ED8\u8BA4\u6A21\u578B\u5B9A\u4E49\u5DF2\u6838\u9A8C\uFF08\u8FD0\u884C\u4E2D\u5F15\u64CE\u9010\u9879\u8BFB\u56DE\u4E00\u81F4\uFF09" : state === "n/a" ? "\u63A7\u5236\u7AEF\u672A\u914D\u7F6E Provider/\u9ED8\u8BA4\u6A21\u578B\u2014\u2014\u5B9A\u4E49\u9762\u7A7A\u96C6\uFF0C\u65E0\u53EF\u6838\u9A8C" : state === "refused" ? exp.refusedReason ?? "\u5B9A\u4E49\u9762\u671F\u671B\u4E0D\u53EF\u516C\u5F0F\u5316" : state === "unknown" ? `\u5B9A\u4E49\u6838\u9A8C\u8BC1\u636E\u4E0D\u53EF\u5F97\uFF1A${[...failures, ...checks.filter((c) => c.ok && c.reason)].slice(0, 3).map((c) => c.reason ?? c.id).join("\uFF1B") || "\u7AEF\u70B9\u5E94\u7B54\u4E0D\u53EF\u7528"}` : `\u5B9A\u4E49\u6838\u9A8C\u672A\u5168\u8FC7\uFF1A${failures.map((c) => `${c.id}\uFF08${c.reason ?? ""}\uFF09`).join("\uFF1B")}`;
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
    unknownBecause("location", `location \u4FE1\u5C01\u7F3A\u5931\u6216\u4E0D\u5339\u914D\uFF08${probe.envFail.join("\u3001")}\uFF09\u2014\u2014\u5DE5\u4F5C\u4F4D\u7F6E\u4E0D\u80FD\u786E\u8BA4`);
    return finish();
  }
  if (probe.deadline) {
    unknownBecause("budget", "\u8FDC\u7AEF\u63A2\u6D4B\u9884\u7B97\u5230\u671F\uFF08DEADLINE\uFF09\u2014\u2014\u540E\u7EED\u8BF7\u6C42\u672A\u5B8C\u6210");
    return finish();
  }
  const badEndpoint = probe.endpoints.find((e) => PROVIDER_PROBE_ENDPOINTS.includes(e.endpoint));
  if (badEndpoint) {
    const wording = badEndpoint.code === "404" ? "\u5F15\u64CE\u7248\u672C\u65E0\u6B64\u81EA\u7701\u7AEF\u70B9" : badEndpoint.code === "503" ? "\u5F15\u64CE\u672A\u5C31\u7EEA\uFF08HTTP 503\uFF09\uFF0C\u7A0D\u540E\u91CD\u8DD1 verify-auth" : `\u5F15\u64CE\u7AEF\u70B9 HTTP ${badEndpoint.code}`;
    unknownBecause(`endpoint:${badEndpoint.endpoint}`, `${wording}\uFF08${badEndpoint.endpoint}\uFF09`);
    return finish();
  }
  if (probe.docsBad || probe.docsDone === void 0) {
    unknownBecause("cfgdoc", "/api/config \u8BC1\u636E\u7F3A\u5931\u6216\u4E0D\u53EF\u89E3\u6790\uFF08\u542B\u6BB5\u843D\u8BA1\u6570\u4E0D\u7B26\uFF09");
    return finish();
  }
  if (probe.provBad || probe.provDone === void 0) {
    unknownBecause("providers", "/api/provider \u8BC1\u636E\u7F3A\u5931\u6216\u4E0D\u53EF\u89E3\u6790\uFF08\u542B\u6BB5\u843D\u8BA1\u6570\u4E0D\u7B26/\u540C id \u77DB\u76FE\uFF09");
    return finish();
  }
  if (probe.modelBad) {
    unknownBecause("model", "/api/model \u8BC1\u636E\u7F3A\u5931\u3001\u4E0D\u53EF\u89E3\u6790\u6216\u540C\u6A21\u578B\u5BF9\u77DB\u76FE");
    return finish();
  }
  if (probe.def === void 0) {
    unknownBecause("model", "/api/model/default \u8BFB\u56DE\u7F3A\u5931");
    return finish();
  }
  if (probe.truncated !== void 0) {
    unknownBecause("cfgdoc", `\u914D\u7F6E\u6587\u6863 ${probe.truncated} \u6761\u8D85\u51FA 16 \u6761\u4E0A\u9650\uFF0C\u8BC1\u636E\u88AB\u622A\u65AD\uFF08CFGDOC_TRUNC\uFF09\u2014\u2014\u4E0D\u80FD\u5224\u5B9A`);
  } else {
    const targetDocs = probe.docs.filter((d) => d.cls === "TARGET_SYNC");
    const modelDecls = targetDocs.filter((d) => d.hasModel);
    const adjudicated = modelDecls.length > 0 ? [...modelDecls].sort((a, b) => a.seq - b.seq).at(-1) : void 0;
    if (exp.model) {
      if (!targetDocs.length) {
        failPartial("cfgdoc", "\u914D\u7F6E\u6587\u6863\u6CA1\u6709 TARGET_SYNC\uFF08opencode.json/jsonc\uFF09\u5206\u7C7B\u884C\u2014\u2014\u58F0\u660E\u8BC1\u636E\u7F3A\u5931\uFF0C\u4E0D\u4F5C\u8BC1\u636E");
      } else if (!adjudicated) {
        failPartial("cfgdoc", `TARGET \u6587\u6863\u672A\u58F0\u660E model\u2014\u2014\u671F\u671B ${exp.model.raw} \u65E0\u58F0\u660E\u8BC1\u636E`);
      } else {
        const adjudicatedPair = adjudicated.model;
        if (adjudicated.modelUnusable || !adjudicatedPair) {
          unknownBecause("cfgdoc", `TARGET \u6587\u6863 ${adjudicated.sha8} \u7684 model \u58F0\u660E\u4E0D\u53EF\u89E3\u6790\u2014\u2014\u5E94\u7B54\u4E0D\u53EF\u89E3\u6790\u4E3A unknown`);
        } else if (adjudicatedPair !== `${exp.model.providerID}/${exp.model.modelID}`) {
          const others = modelDecls.filter((d) => d !== adjudicated).map((d) => `doc ${d.sha8} \u58F0\u660E ${d.model ?? "?"}`);
          failPartial("cfgdoc", `TARGET \u58F0\u660E\u6309\u6700\u540E\u6587\u6863\u88C1\u51B3\u4E3A ${adjudicatedPair}\uFF08doc ${adjudicated.sha8}\uFF09\u2260 \u671F\u671B ${exp.model.raw}${others.length ? `\uFF1B\u5176\u4F59\u58F0\u660E\uFF1A${others.join("\u3001")}` : ""}`);
        } else {
          const variantNote = adjudicated.variant !== void 0 && adjudicated.variant !== exp.model.variant ? `\uFF1B\u58F0\u660E\u53D8\u4F53 #${adjudicated.variant} \u2260 \u671F\u671B${exp.model.variant ? ` #${exp.model.variant}` : "\uFF08\u65E0\uFF09"}` : "";
          if (variantNote) failPartial("cfgdoc", `TARGET \u58F0\u660E ${adjudicatedPair} \u5339\u914D\uFF0C\u4F46\u53D8\u4F53\u4E0D\u7B26${variantNote}`);
          else note("cfgdoc", `TARGET \u58F0\u660E\u6309\u6700\u540E\u6587\u6863\uFF08\u6700\u9AD8\u4F18\u5148\u7EA7\uFF09\u88C1\u51B3\u4E3A ${adjudicatedPair}\uFF08doc ${adjudicated.sha8}\uFF09\uFF0C\u4E0E\u671F\u671B\u4E00\u81F4\uFF08${targetDocs.length} \u4EFD TARGET \u6587\u6863\uFF09`);
        }
        const adjPair = adjudicated ? adjudicated.model : void 0;
        for (const d of probe.docs) {
          if (d.cls === "TARGET_SYNC" || d.cls === "DIR" || !d.hasModel || d.modelUnusable || !d.model) continue;
          if (d.model !== adjPair) {
            unknownBecause("cfgdoc", `${d.cls === "MANAGED_LAYER" ? "\u53D7\u7BA1\u5C42" : d.cls === "ORIGIN_UNKNOWN" ? "\u6765\u6E90\u4E0D\u660E\u6587\u6863" : "\u5176\u5B83\u5DF2\u52A0\u8F7D\u6587\u6863"} ${d.sha8} \u58F0\u660E ${d.model}\uFF0C\u4E0E TARGET \u88C1\u51B3 ${adjPair ?? "?"} \u51B2\u7A81\u4E14\u4F18\u5148\u7EA7\u4E0D\u53EF\u5EFA\u7ACB\u2014\u2014\u4E0D\u80FD\u5224\u5B9A`);
          }
        }
      }
    } else {
      if (adjudicated) note("cfgdoc", `\u63A7\u5236\u7AEF\u672A\u6307\u5B9A\u9ED8\u8BA4\u6A21\u578B\uFF1BTARGET \u6587\u6863 ${adjudicated.sha8} \u58F0\u660E\u4E86 ${adjudicated.model ?? "?"}\uFF08\u4E0D\u6784\u6210\u51B2\u7A81\uFF09`);
    }
    const union = new Set(targetDocs.flatMap((d) => d.providerKeys));
    if (targetDocs.some((d) => d.providerKeysUnusable)) {
      unknownBecause("cfgdoc", "TARGET \u6587\u6863 provider \u952E\u6295\u5F71\u8D85\u8FC7 4096 \u5B57\u8282\uFF08?\uFF09\u2014\u2014\u952E\u6E05\u5355\u4E0D\u53EF\u7528");
    }
    for (const key of exp.providerKeys) {
      if (!union.has(key)) failPartial("cfgdoc", `\u914D\u7F6E\u6587\u6863 providers \u5E76\u96C6\u7F3A\u5C11\u671F\u671B\u952E ${key}`);
    }
    if (!checks.some((c) => c.id === "cfgdoc")) note("cfgdoc", `\u914D\u7F6E\u6587\u6863 providers \u5E76\u96C6\u4E0E\u671F\u671B\u4E00\u81F4\uFF08${targetDocs.length} \u4EFD TARGET \u6587\u6863\uFF09`);
  }
  for (const key of exp.providerKeys) {
    const row = probe.providers.find((p) => p.id === key);
    if (!row) {
      const warmup = probe.provDelayedReread ? "\uFF08\u5EF6\u8FDF\u91CD\u8BFB\u540E\u4ECD\u7F3A\u2014\u2014\u5F15\u64CE provider \u5FEB\u7167\u53EF\u80FD\u672A\u5B9A\u578B\uFF09" : "";
      failPartial(`provider:${key}`, `provider ${key} \u4E0D\u5728\u5F15\u64CE /api/provider${warmup}`);
      continue;
    }
    const act = row.activation;
    if (act === void 0) {
      note(`provider:${key}`, `provider ${key} \u7F3A activation\uFF08\u6CE8\u8BB0\uFF0C\u4E0D\u963B\u65AD\uFF09`);
    } else if (act === "?") {
      unknownBecause(`provider:${key}`, `provider ${key} activation \u4E0D\u53EF\u8BFB\uFF08?\uFF09\u2014\u2014\u4E0D\u80FD\u5224\u5B9A`);
    } else if (act === "disabled") {
      failPartial(`provider:${key}`, `provider ${key} activation=disabled\u2014\u2014\u660E\u786E\u4E0D\u901A\u8FC7`);
    } else if (act === "auto" || act === "enabled") {
      note(`provider:${key}`, `provider ${key} activation=${act}\uFF0C\u5728\u53EF\u7528\u5217\u8868\uFF08\u8FD4\u56DE\u5217\u8868\u5373\u53EF\u7528\u5217\u8868\uFF09`);
    } else {
      unknownBecause(`provider:${key}`, `provider ${key} activation=${act} \u4E0D\u662F auto/enabled/disabled\u2014\u2014\u503C\u57DF\u5916\uFF0C\u4E0D\u80FD\u5224\u5B9A`);
    }
    const wantPkg = exp.packageById[key];
    const legacyNpm = exp.legacyNpmById[key];
    if (wantPkg !== void 0) {
      if (row.package === "?") unknownBecause(`provider:${key}`, `provider ${key} package \u4E0D\u53EF\u8BFB\uFF08?\uFF09\u2014\u2014\u4E0D\u80FD\u5224\u5B9A`);
      else if (row.package === void 0) unknownBecause(`provider:${key}`, `provider ${key} \u914D\u7F6E\u4E86 package=${wantPkg} \u4F46\u5F15\u64CE package \u7F3A\u5931`);
      else if (row.package !== wantPkg) failPartial(`provider:${key}`, `provider ${key} package=${row.package} \u2260 \u914D\u7F6E ${wantPkg}`);
      else note(`provider:${key}`, `provider ${key} package \u4E0E\u914D\u7F6E\u4E00\u81F4`);
    } else if (legacyNpm !== void 0) {
      unknownBecause(`provider:${key}`, `provider ${key} \u914D\u7F6E\u7684\u662F\u65E7\u683C\u5F0F npm=${legacyNpm}\u2014\u2014\u65E7\u683C\u5F0F\u5305\u6765\u6E90\u672A\u6838\u9A8C\uFF0C\u7EF4\u6301 unknown`);
    } else {
      note(`provider:${key}`, `provider ${key} \u672A\u914D\u7F6E\u5305\u6765\u6E90\u2014\u2014package=${row.package ?? "-"}\uFF08\u6CE8\u8BB0\uFF0C\u4E0D\u5224\u5931\u8D25\uFF09`);
    }
  }
  for (const key of exp.providerKeys) {
    if (!o.credentialIds.includes(key)) {
      note(`hook:${key}`, `provider ${key} \u65E0\u5BF9\u5E94\u63A7\u5236\u7AEF api \u51ED\u636E\u2014\u2014\u6302\u63A5\u4E0D\u9002\u7528\uFF08\u6CE8\u8BB0\uFF09`);
      continue;
    }
    const row = probe.providers.find((p) => p.id === key);
    if (row?.integrationID === "?") {
      unknownBecause(`hook:${key}`, `provider ${key} \u7684 integrationID \u4E0D\u53EF\u7528\uFF08?\uFF09\u2014\u2014\u4E0D\u56DE\u9000 entry.id`);
      continue;
    }
    const hookKey = row?.integrationID ?? key;
    if (o.effectiveIds.includes(hookKey)) {
      note(`hook:${key}`, `provider ${key} \u6302\u63A5\u51ED\u636E ${hookKey} \u5728\u672C\u6B21\u751F\u6548\u5217\u8868`);
    } else {
      failPartial(`hook:${key}`, `provider ${key} \u6302\u63A5\u51ED\u636E ${hookKey} \u4E0D\u5728\u672C\u6B21\u751F\u6548\u5217\u8868\u2014\u2014\u91CD\u8DD1 sync-auth/verify-auth`);
    }
  }
  if (!exp.model) {
    failPartial("default-model", "\u9ED8\u8BA4\u6A21\u578B\u672A\u6BD4\u5BF9\u2014\u2014\u63A7\u5236\u7AEF\u672A\u6307\u5B9A\u9ED8\u8BA4\u6A21\u578B");
  } else {
    const pair = exp.model;
    const row = probe.models.find((mo) => mo.providerID === pair.providerID && mo.modelID === pair.modelID);
    const defPairOk = probe.def !== void 0 && !("missing" in probe.def) && !("unusable" in probe.def) && probe.def.providerID === pair.providerID && probe.def.modelID === pair.modelID;
    if (!row) {
      if (defPairOk && !checks.some((c) => c.id === "cfgdoc" && !c.ok)) {
        failPartial("default-model", `\u5F15\u64CE\u6A21\u578B\u5FEB\u7167\u53EF\u80FD\u672A\u5B9A\u578B\u2014\u2014\u7A0D\u540E\u91CD\u8DD1 verify-auth\uFF08\u671F\u671B\u5BF9 ${pair.raw} \u5728 /api/model \u4ECD\u65E0\u884C${probe.delayedReread ? "\uFF0C\u5EF6\u8FDF\u91CD\u8BFB\u540E\u4ECD\u7F3A" : ""}\uFF1BTARGET \u58F0\u660E\u4E0E DEF \u5747\u4E00\u81F4\uFF09`);
      } else {
        failPartial("default-model", `\u671F\u671B\u5BF9 ${pair.raw} \u5728 /api/model 200 \u5E94\u7B54\u4E2D\u65E0\u884C`);
      }
    } else if (row.enabled === false) {
      failPartial("default-model", `\u671F\u671B\u5BF9 ${pair.raw} enabled=false\uFF08\u660E\u786E\u7981\u7528\uFF09`);
    } else if (row.enabled === "?") {
      unknownBecause("default-model", `\u671F\u671B\u5BF9 ${pair.raw} \u7684 enabled \u4E0D\u53EF\u8BFB\uFF08?\uFF09\u2014\u2014\u4E0D\u80FD\u5224\u5B9A`);
    } else if (row.enabled === void 0) {
      unknownBecause("default-model", `\u671F\u671B\u5BF9 ${pair.raw} \u5728\u6A21\u578B\u5217\u8868\u7F3A enabled \u5B57\u6BB5\u2014\u2014\u4E0D\u80FD\u5224\u5B9A\uFF08DEF \u547D\u4E2D\u4E0D\u6784\u6210\u8BC1\u660E\uFF09`);
    }
    if (probe.def === void 0) {
      unknownBecause("default-model", "/api/model/default \u8BFB\u56DE\u7F3A\u5931");
    } else if ("missing" in probe.def) {
      failPartial("default-model", `\u5F15\u64CE\u6CA1\u6709\u9ED8\u8BA4\u6A21\u578B\uFF08DEF -\uFF09\u2014\u2014\u4E0E\u671F\u671B ${pair.raw} \u4E0D\u4E00\u81F4`);
    } else if ("unusable" in probe.def) {
      unknownBecause("default-model", "DEF \u5B57\u6BB5\u7F3A\u5931\uFF0C\u5B9E\u9645\u9ED8\u8BA4\u6A21\u578B\u4E0D\u80FD\u786E\u8BA4");
    } else if (probe.def.providerID !== pair.providerID || probe.def.modelID !== pair.modelID) {
      failPartial("default-model", `\u5B9E\u9645\u9ED8\u8BA4\u6A21\u578B DEF ${probe.def.providerID}/${probe.def.modelID} \u2260 \u671F\u671B ${pair.raw}`);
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
  if (!view.bind) return { ok: false, reason: "\u8FDC\u7AEF\u6CA1\u6709 BIND \u88C1\u51B3\u884C\uFF08\u7A0B\u5E8F\u672A\u5B8C\u6210\uFF09" };
  if (!view.bind.ok) return { ok: false, reason: BINDING_REASON_TEXT[view.bind.reason ?? ""] ?? `\u7ED1\u5B9A\u5931\u8D25\uFF08${view.bind.reason ?? "\u539F\u56E0\u672A\u77E5"}\uFF09` };
  if (view.locBad || !view.transcript) return { ok: false, reason: "\u8FDB\u7A0B\u8F6C\u5F55\u7F3A\u5931\u6216\u8D8A\u754C\u2014\u2014\u8BC1\u636E\u94FE\u4E0D\u53EF\u7528" };
  const managed = resolveManagedPaths({ appVersion: instance.appVersion, home: view.transcript.home, enginePath: instance.enginePath });
  if (!managed) return { ok: false, reason: BINDING_REASON_TEXT["no-managed-paths"] };
  const local = judgeInstanceBinding(view.transcript, managed);
  if (!local.ok) return { ok: false, reason: BINDING_REASON_TEXT[local.reason] ?? `\u7ED1\u5B9A\u5224\u5B9A\u672A\u8FC7\uFF08${local.reason}\uFF09` };
  return { ok: true };
}
function classifyAuthSync(o) {
  const ids = Object.keys(o.pushedFp);
  const { byId, unusable } = indexActiveReadback(o.post.credsPost.length > 0 ? o.post.credsPost : o.post.creds);
  const failedById = new Map(o.replies.filter((r) => !r.ok).map((r) => [r.id, r.reason ?? "\u5F15\u64CE\u5E94\u7B54\u9519\u8BEF"]));
  const effective = [];
  const failed = [];
  const pending = [];
  const notes = [];
  let ambiguous = false;
  const finishUnknown = () => ({ credentialState: "unknown", effective, failed, pending, notes });
  if (o.post.gen?.post !== true) {
    notes.push("\u63D0\u4EA4\u540E\u4EE3\u9645\u590D\u9A8C\u7F3A\u5931\u6216\u5931\u8D25\u2014\u2014\u7ED3\u679C\u4E0D\u80FD\u786E\u8BA4");
    return finishUnknown();
  }
  if (o.post.gen?.pre !== true) {
    notes.push("\u63D0\u4EA4\u524D\u4EE3\u9645\u590D\u9A8C\u7F3A\u5931\u6216\u5931\u8D25\u2014\u2014\u7ED3\u679C\u4E0D\u80FD\u786E\u8BA4");
    return finishUnknown();
  }
  if (o.post.engine !== "running") {
    notes.push("\u63D0\u4EA4\u540E\u5F15\u64CE\u72B6\u6001\u4E0D\u53EF\u7528\uFF0C\u4E0D\u80FD\u786E\u8BA4");
    return finishUnknown();
  }
  if (o.post.credsParseFail) {
    notes.push("\u5F15\u64CE /api/credential \u5199\u540E\u8BFB\u56DE\u89E3\u6790\u5931\u8D25");
    return finishUnknown();
  }
  if (unusable) {
    notes.push("\u8BFB\u56DE\u884C integrationID \u6216\u6D3B\u52A8\u4F4D\u4E0D\u53EF\u7528\uFF08?\uFF09\u2014\u2014\u751F\u6548\u503C\u4E0D\u80FD\u786E\u8BA4\uFF0C\u4E0D\u56DE\u9000");
    return finishUnknown();
  }
  const anyRows = ids.some((id) => (byId.get(id)?.length ?? 0) > 0);
  if (!anyRows && ids.length > 0 && o.replies.some((r) => r.ok)) {
    notes.push("\u5199\u540E\u8BFB\u56DE\u4E0D\u53EF\u7528\uFF08\u65E0\u6D3B\u52A8\u884C\uFF09\u2014\u2014\u7ED3\u679C\u4E0D\u80FD\u786E\u8BA4");
    return finishUnknown();
  }
  for (const id of ids) {
    const reason = failedById.get(id);
    if (reason !== void 0) {
      failed.push({ id, reason });
      continue;
    }
    if (!o.replies.some((r) => r.ok && r.id === id)) {
      failed.push({ id, reason: "\u672A\u51FA\u73B0\u5728\u5F15\u64CE\u5E94\u7B54\u7684\u63D0\u4EA4\u6210\u529F\u5217\u8868" });
      continue;
    }
    const fps = byId.get(id);
    if (!fps || fps.length === 0) {
      pending.push(id);
      notes.push(`${id}\uFF1A\u63D0\u4EA4\u5E94\u7B54 OK \u4F46\u5199\u540E\u8BFB\u56DE\u65E0\u6D3B\u52A8\u884C\u2014\u2014\u5F15\u64CE\u4FA7\u72B6\u6001\u5F85\u786E\u8BA4`);
      continue;
    }
    if (fps.length > 1) {
      ambiguous = true;
      notes.push(`${id}\uFF1A\u5F15\u64CE\u91CC\u6709 ${fps.length} \u884C\u6D3B\u52A8\u51ED\u636E\uFF0C\u751F\u6548\u503C\u4E0D\u80FD\u786E\u8BA4`);
      continue;
    }
    const a = fps[0] === o.pushedFp[id];
    const b = fps[0] === o.controlFp[id];
    if (a && b) effective.push(id);
    else if (!a && b) {
      effective.push(id);
      notes.push(`${id}\uFF1A\u5BF9\u7AEF\u5DF2\u662F\u5F53\u524D key\uFF08\u53E6\u4E00\u5199\u5165\u65B9\u751F\u6548\uFF09\uFF0C\u672C\u6B21\u63A8\u9001\u672A\u6838\u2014\u2014\u65E0\u9700\u91CD\u8DD1`);
    } else if (a && !b) {
      pending.push(id);
      notes.push(`${id}\uFF1A\u5BF9\u7AEF\u5DF2\u751F\u6548\u9996\u8FDE\u65F6\u7684 key\uFF0C\u63A7\u5236\u7AEF\u671F\u95F4\u5DF2\u66F4\u6362\uFF08${id}\uFF09\u2014\u2014\u91CD\u8DD1 sync-auth`);
    } else {
      ambiguous = true;
      notes.push(`${id}\uFF1A\u8BFB\u56DE\u6307\u7EB9\u4E0E\u63D0\u4EA4\u8F7D\u8377\u3001\u63A7\u5236\u7AEF\u90FD\u4E0D\u4E00\u81F4`);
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
    return { credentialState: "unknown", effective: [], failed, pending, notes: [o.bindReason ?? "\u76EE\u6807\u7ED1\u5B9A\u5931\u8D25\u2014\u2014\u4E0D\u80FD\u786E\u8BA4"] };
  }
  if (o.view.gen?.bind !== true) {
    notes.push("\u7ED1\u5B9A\u65F6\u70B9\u4EE3\u9645\u590D\u9A8C\u7F3A\u5931\u2014\u2014\u8BC1\u636E\u94FE\u4E0D\u5B8C\u6574");
    return unknown();
  }
  if (o.view.gen?.post !== true) {
    notes.push("\u53D6\u8BC1\u7ED3\u675F\u4EE3\u9645\u590D\u9A8C\u7F3A\u5931\u6216\u5931\u8D25\u2014\u2014\u8FDB\u7A0B\u66F4\u6362\u4E0D\u80FD\u6392\u9664");
    return unknown();
  }
  if (o.view.engine !== "running") {
    notes.push(o.view.engine === "not-running" ? "\u5F15\u64CE\u672A\u8FD0\u884C\uFF0C\u8BFB\u56DE\u4E0D\u53EF\u7528" : o.view.engine === "no-password" ? "\u5F15\u64CE\u5728\u8DD1\u4F46\u53D6\u4E0D\u5230\u5B83\u7684 API \u5BC6\u7801\uFF08\u5916\u90E8\u5B9E\u4F8B\uFF09" : "\u5F15\u64CE\u72B6\u6001\u4E0D\u53EF\u7528\uFF0C\u8BFB\u56DE\u4E0D\u80FD\u786E\u8BA4");
    return unknown();
  }
  if (o.view.credsParseFail) {
    notes.push("\u5F15\u64CE /api/credential \u8BFB\u56DE\u89E3\u6790\u5931\u8D25");
    return unknown();
  }
  const { byId, unusable } = indexActiveReadback(o.view.creds);
  if (unusable) {
    notes.push("\u8BFB\u56DE\u884C integrationID \u6216\u6D3B\u52A8\u4F4D\u4E0D\u53EF\u7528\uFF08?\uFF09\u2014\u2014\u4E0D\u56DE\u9000\uFF0C\u4E0D\u80FD\u786E\u8BA4");
    return unknown();
  }
  let ambiguous = false;
  for (const id of ids) {
    const fps = byId.get(id);
    if (!fps || fps.length === 0) {
      pending.push(id);
      notes.push(`${id}\uFF1A\u5F15\u64CE\u91CC\u6CA1\u6709\u6D3B\u52A8\u51ED\u636E\u884C\u2014\u2014\u91CD\u8DD1 sync-auth \u8865\u9F50`);
      continue;
    }
    if (fps.length > 1) {
      ambiguous = true;
      notes.push(`${id}\uFF1A\u5F15\u64CE\u91CC\u6709 ${fps.length} \u884C\u6D3B\u52A8\u51ED\u636E\uFF0C\u751F\u6548\u503C\u4E0D\u80FD\u786E\u8BA4`);
      continue;
    }
    if (fps[0] === o.baselineFp[id]) effective.push(id);
    else {
      pending.push(id);
      notes.push(`${id}\uFF1A\u8BFB\u56DE\u6307\u7EB9\u4E0E\u57FA\u51C6\u4E0D\u4E00\u81F4\u2014\u2014\u91CD\u8DD1 sync-auth \u5BF9\u9F50`);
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
    // bind=lan 的地址菜单用：对端全部地址（只展示，永不自动替用户选）。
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
    sshAlias: instance.sshAlias
  };
}
function createRemoteInstanceManager(opts) {
  const runtimes = /* @__PURE__ */ new Map();
  const detachedForwards = opts.forwards === "detached";
  const externalTunnel = opts.tunnelOwner === "external";
  const forwardLogPath = opts.forwardLogPath ?? join12(opts.home ?? ocrcHome(), "remote-forward.log");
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
    if (lookup.staleCleared) pushLog(instance.id, `${kind} \u7684\u6301\u6709\u8005\u6807\u8BB0\u662F\u9648\u65E7\u7684\uFF08\u8FDB\u7A0B\u5DF2\u4E0D\u5728\uFF09\uFF0C\u5DF2\u6E05\u7406`);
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
        error: `\u9501\u5B9A\u7248\u672C\u7684 OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF09\uFF1A${parsed.map((c) => `${c.path} \u2192 ${c.raw || "\uFF08\u7248\u672C\u672A\u77E5\uFF09"}`).join("\uFF1B") || instance.enginePath}`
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
      // 只在「探测确认出不了网且没走 R9」时注入 off（relayHostFor 钉死判据）；
      // 其余对端跟随 app 默认，relay 状态由它自己的配置跨重启存活。
      relayHost: relayHostFor(eg.probe, eg.relay),
      proxy: relay ? { httpProxy: relay, httpsProxy: relay } : void 0,
      extraEnv: passthroughEnv(),
      detached: true
    })}`;
    pushLog(instance.id, `$ instance serve :${instance.instancePort}\uFF08engine ${enginePath}\uFF09`);
    const r = await ssh(instance, script, 6e4);
    if (r.code !== 0) return { ok: false, detail: `\u542F\u52A8\u5B9E\u4F8B\u5931\u8D25\uFF1A${cleanSshNoise(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}`}` };
    if (!await waitHealthy(instance, healthTimeoutMs)) {
      const tail = await tailRemoteLog(instance);
      return { ok: false, detail: `\u5B9E\u4F8B\u542F\u52A8\u540E\u5065\u5EB7\u68C0\u67E5\u672A\u901A\u8FC7${tail ? `\uFF1B\u8FDC\u7AEF\u65E5\u5FD7\u5C3E\uFF1A${tail}` : ""}` };
    }
    return { ok: true, detail: `\u5B9E\u4F8B\u5728 :${instance.instancePort} HTTP \u5065\u5EB7\uFF08\u51ED\u636E\u9762\u4EE5 sync-auth/verify-auth \u7684 credentialState \u4E3A\u51C6\uFF09` };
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
    if (code) return { ok: false, detail: `\u5B9E\u4F8B\u4ECD\u5728 :${instance.instancePort} \u4E0A\u54CD\u5E94\uFF08stop \u672A\u751F\u6548\uFF09` };
    pushLog(instance.id, `$ instance stop :${instance.instancePort}`);
    return { ok: true, detail: r.stdout.trim().split("\n").pop() || "\u5DF2\u505C" };
  }
  async function installComponents(instance, resolution, onLog) {
    const log6 = (line) => {
      pushLog(instance.id, line);
      onLog?.(line);
    };
    for (const note of resolution.notes) log6(note);
    const home = (await ssh(instance, 'printf %s "$HOME"', 2e4)).stdout.trim();
    if (!home) return { ok: false, details: ["\u8BFB\u4E0D\u5230\u8FDC\u7A0B\u673A\u5668\u7684 $HOME"], plugins: [] };
    const running = await remoteHealth(instance) === "200";
    const details = [];
    const plugins = [];
    let ok = true;
    let extensionInstalled = false;
    for (const derived of resolution.components) {
      const component = derived.prepared;
      log6(`\u7EC4\u4EF6\uFF1A\u5B89\u88C5 ${component.manifest.name} ${component.manifest.version}`);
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
            details.push(`\u9A8C\u8BC1\u5931\u8D25\uFF1A${check.path} \u4E0D\u5B58\u5728`);
            ok = false;
          } else if (check.mode && out.replace(/^0+/, "") !== check.mode.replace(/^0+/, "")) {
            details.push(`\u9A8C\u8BC1\u5931\u8D25\uFF1A${check.path} \u6A21\u5F0F ${out} \u2260 ${check.mode}`);
            ok = false;
          } else {
            details.push(`\u9A8C\u8BC1\u901A\u8FC7\uFF1A${check.path}`);
          }
        } else if (check.kind === "engine-plugin-loaded") {
          const dir = `$HOME/.ocrc/components/${component.manifest.name}/package`;
          const r = await ssh(instance, `test -f "${dir}/package.json" && { test -e "${dir}/index.js" || test -e "${dir}/server.js"; } && echo ok`, 3e4);
          if (!/ok/.test(r.stdout)) {
            details.push(`\u9A8C\u8BC1\u5931\u8D25\uFF1A${component.manifest.name} \u7684\u63D2\u4EF6\u6811\u4E0D\u5728 ${dir}`);
            ok = false;
          } else {
            details.push(`\u9A8C\u8BC1\u901A\u8FC7\uFF1A${component.manifest.name} \u63D2\u4EF6\u6811\u5DF2\u5C31\u4F4D`);
          }
        } else if (check.kind === "guest-installed") {
          details.push(extensionInstalled ? `\u9A8C\u8BC1\u901A\u8FC7\uFF1A\u6269\u5C55 ${check.id} \u5DF2\u5B89\u88C5` : `\u6CE8\u610F\uFF1A\u6269\u5C55 ${check.id} \u672A\u786E\u8BA4\u5B89\u88C5\uFF08\u4E0D\u963B\u65AD\u5B9E\u4F8B\u542F\u52A8\uFF09`);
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
    if (!home) throw new Error("\u8BFB\u4E0D\u5230\u8FDC\u7A0B\u673A\u5668\u7684 $HOME");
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
          notes.push(`\u7EC4\u4EF6 \`${name}\` \u672A\u88C5\u5230\u8FDC\u7A0B\u673A\u5668\uFF1A\u4FDD\u7559 npm \u4E32 \`${item.raw}\`\uFF0C\u7531\u8FDC\u7A0B\u673A\u5668\u5F15\u64CE\u81EA\u88C5\uFF1B\u79BB\u7EBF\u643A\u5E26\u8BF7\u8DD1 \`apply --with-components\``);
        } else {
          notes.push(`\u7EC4\u4EF6 \`${name}\` \u672A\u88C5\u5230\u8FDC\u7A0B\u673A\u5668\uFF08\u8FDC\u7A0B\u673A\u5668\u6CA1\u6709 ~/.ocrc/components/${name}/package\uFF09\uFF1A\u672C\u6B21\u4E0D\u5199\u6761\u76EE\uFF1B\u79BB\u7EBF\u643A\u5E26\u8BF7\u8DD1 \`apply --with-components\``);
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
    pushLog(instance.id, `\u8054\u7F51\u65B9\u5F0F\uFF1A${decision.relay ? "\u7ECF\u672C\u673A\u8F6C\u53D1" : "\u76F4\u8FDE"}\uFF08${decision.reason}\uFF09`);
    return r.egress;
  }
  function egressView(instance) {
    const mode = instance.egress ?? EGRESS_DEFAULT;
    const cached = rt(instance.id).egress;
    if (instance.enabled === false) return { mode, relay: false, reason: "\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u4E0D\u63A2\u6D4B", cached: false };
    if (!cached) return { mode, relay: false, reason: "\u5C1A\u672A\u63A2\u6D4B\uFF08\u8DD1\u4E00\u6B21\u68C0\u67E5\u6216\u542F\u52A8\u5C31\u4F1A\u51B3\u5B9A\uFF09", cached: false };
    return { mode, relay: cached.relay, reason: cached.reason, probe: cached.probe, cached: true };
  }
  async function authSyncFor(instance, probeOpts = {}) {
    const r = rt(instance.id);
    if (!probeOpts.bust && r.authSync && Date.now() - r.authSync.at < EGRESS_TTL_MS) return r.authSync;
    const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
    let localLines;
    if (local.authPresent) {
      const raw = readFileSync8(local.authPath, "utf8");
      try {
        localLines = enginePushEntries(raw).providers.map((p) => ({ id: p.id, fp: createHash5("sha256").update(p.key).digest("hex").slice(0, 12) }));
      } catch {
      }
    }
    let verdict;
    if (!localLines) {
      verdict = { sync: "unknown", reason: `\u672C\u673A\u6CA1\u6709\u53EF\u7528\u7684 auth.json\uFF08${local.authPath}\uFF09\u2014\u2014\u5148\u5728\u672C\u673A\u767B\u5F55 provider` };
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
        verdict = { sync: "unknown", reason: `\u63A2\u6D4B\u5931\u8D25\uFF08\u8FDE\u63A5\u8FDC\u7A0B\u673A\u5668\uFF1A${err.message}\uFF09` };
      }
    }
    const value = { ...verdict, at: Date.now() };
    r.authSync = value;
    const live = opts.store.get(instance.id) ?? instance;
    opts.store.update(instance.id, {
      observed: { ...live.observed, auth: { sync: value.sync, at: value.at } }
    });
    if (value.sync === "drift") pushLog(instance.id, `\u51ED\u636E\u4E0D\u4E00\u81F4\uFF1A${value.reason ?? "\u5F15\u64CE\u51ED\u636E\u4E0E\u63A7\u5236\u7AEF\u4E0D\u540C"}\uFF08sync-auth \u53EF\u5BF9\u9F50\uFF09`);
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
      pushLog(instance.id, `\u51FA\u7F51\u8F6C\u53D1\u5DF2\u5728 :${cfg.localPort} \u4E0A\u76D1\u542C\uFF08\u5916\u90E8\u8FDB\u7A0B\uFF0C\u590D\u7528\uFF09`);
      return "external";
    }
    try {
      const proxy = await createInstanceProxy({
        port: cfg.localPort,
        allow: cfg.allow,
        onLog: (line) => pushLog(instance.id, `relay: ${line}`)
      });
      proxies.set(cfg.localPort, proxy);
      pushLog(instance.id, `\u51FA\u7F51\u8F6C\u53D1\u8D77\u5728 127.0.0.1:${cfg.localPort}\uFF08\u8FDC\u7A0B\u673A\u5668\u7ECF ssh -R 127.0.0.1:${cfg.remotePort} \u8FDB\u6765\u5230\u8FD9\uFF09`);
      return "in-process";
    } catch (err) {
      pushLog(instance.id, `\u51FA\u7F51\u8F6C\u53D1\u8D77\u4E0D\u6765\uFF1A${err.message}`);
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
          setState(id, "offline", "\u8FDC\u7A0B\u5B9E\u4F8B\u6CA1\u6709\u54CD\u5E94\u2014\u2014\u5DF2\u5173\u95ED\u300C\u81EA\u52A8\u91CD\u8FDE\u300D\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u91CD\u542F");
          return;
        }
        const pick = await resolveEngine(fresh);
        if (!pick.ok) {
          setState(id, "error", engineErrorLine(pick.error));
          return;
        }
        const relay = await ensureProxy(fresh);
        if (relay !== "off") pushLog(id, `\u51FA\u7F51\u8F6C\u53D1\uFF1A${relay}`);
        await ensureExternalRelayAsync(fresh);
        const started = await startInstance(fresh, pick.candidate.path);
        setState(id, started.ok ? "online" : "error", started.ok ? `\u5B9E\u4F8B\u5DF2\u91CD\u65B0\u62C9\u8D77\uFF08${instanceUrl(fresh.localPort)}\uFF09` : started.detail);
        if (started.ok) pushLog(id, started.detail);
        return;
      }
      await ensureExternalRelayAsync(fresh);
      if (here.state !== "online") setState(id, "online", "\u8FDC\u7A0B\u5B9E\u4F8B HTTP \u5065\u5EB7\uFF08\u8F6C\u53D1\u7531\u684C\u9762\u5E94\u7528\u6301\u6709\uFF09");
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
      pushLog(instance.id, `\u672C\u5730 :${uiHolder.localPort ?? instance.localPort} \u7531\u53E6\u4E00\u4E2A\u6301\u6709\u8005\u5360\u7740\uFF08pid ${uiHolder.pid}\uFF0C${uiHolder.owner}\uFF09\u2014\u2014\u672C\u8FDB\u7A0B\u4E0D\u518D\u8D77 -L\uFF0C\u6309 external \u65B9\u5F0F\u5BF9\u5F85`);
      setState(instance.id, "online", `\u8F6C\u53D1\u7531\u53E6\u4E00\u4E2A\u6301\u6709\u8005\uFF08pid ${uiHolder.pid}\uFF0C${uiHolder.owner}\uFF09\u6301\u6709`);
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
    if (adopted) pushLog(instance.id, `\u8FDC\u7AEF ${cfg.remotePort} \u5DF2\u5728\u76D1\u542C\u2014\u2014\u4E3B\u96A7\u9053\u4E0D\u5E26 -R\uFF08\u590D\u7528\u65E2\u6709\u51FA\u7F51\u8F6C\u53D1\uFF09`);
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
      pushLog(instance.id, `\u96A7\u9053\u4EE5 detached \u65B9\u5F0F\u8D77\uFF08stderr \u2192 ${forwardLogPath}\uFF09\uFF0C\u672C\u8FDB\u7A0B\u9000\u51FA\u540E\u7EE7\u7EED\u6D3B\u7740`);
      return;
    }
    child.stdout?.on("data", (d) => pushLog(instance.id, d.toString()));
    child.stderr?.on("data", (d) => pushLog(instance.id, d.toString()));
    child.on("error", (err) => {
      pushLog(instance.id, `ssh: ${err.message}`);
      setState(instance.id, "error", `\u8F6C\u53D1\u8FDB\u7A0B\u8D77\u4E0D\u6765\uFF1A${err.message}`);
    });
    child.on("exit", (code) => {
      const current = rt(instance.id);
      if (current.forward === child) {
        current.forward = void 0;
        current.forwardPid = void 0;
      }
      if (current.stopping) return;
      if (code === 0) {
        setState(instance.id, "offline", "\u8F6C\u53D1\u5DF2\u9000\u51FA");
        return;
      }
      try {
        opts.store.reload();
      } catch {
      }
      const fresh = opts.store.get(instance.id);
      if (!fresh?.enabled || fresh.reconnect === false) {
        const why = fresh?.enabled === false ? "\u5B9E\u4F8B\u5DF2\u505C\u7528" : "\u300C\u81EA\u52A8\u91CD\u8FDE\u300D\u5DF2\u5173\u95ED";
        setState(instance.id, "offline", `\u672C\u673A\u8F6C\u53D1\u9000\u51FA\uFF08${why}\uFF09\uFF1Aexit ${code}`);
        return;
      }
      current.forwardAttempts += 1;
      const delay = nextRetryDelay(current.forwardAttempts);
      setState(instance.id, "offline", `\u8F6C\u53D1\u65AD\u5F00\uFF0C${Math.round(delay / 1e3)}s \u540E\u91CD\u8FDE\uFF08\u7B2C ${current.forwardAttempts} \u6B21\uFF09`);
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
      setState(instance.id, "online", `\u8F6C\u53D1\u5DF2\u6062\u590D\uFF08${probe.version}\uFF09`);
      rt(instance.id).forwardAttempts = 0;
    } else {
      pushLog(instance.id, `\u91CD\u8FDE\u540E\u63A2\u6D3B\u5931\u8D25\uFF1A${probe.error}`);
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
        throw new Error(`\u4E34\u65F6\u8F6C\u53D1\u8D77\u4E0D\u6765\uFF1A${cleanSshNoise(stderr).trim() || `exit ${child.exitCode}`}`);
      }
      if (await isListening(port)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!await isListening(port)) {
      try {
        child.kill();
      } catch {
      }
      throw new Error("\u4E34\u65F6\u8F6C\u53D1\u672A\u5728 8s \u5185\u76D1\u542C");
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
    if (pairHolder) pushLog(instance.id, `\u914D\u5BF9\u7528\u7684 -L \u7531\u53E6\u4E00\u4E2A\u6301\u6709\u8005\u5360\u7740\uFF08pid ${pairHolder.pid}\uFF0C${pairHolder.owner}\uFF09\u2014\u2014\u7B49\u5B83\u901A\uFF0C\u4E0D\u62A2\u7AEF\u53E3`);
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
      return { state: "closed", firewall, reason: `${address}:${port} \u8FDE\u4E0D\u4E0A\uFF0C\u8FDC\u7A0B\u673A\u5668\u6CA1\u6709\u8BC6\u522B\u5230 firewalld/ufw\u2014\u2014\u9700\u8981\u624B\u5DE5\u653E\u884C ${port}/tcp` };
    }
    if (firewall.backend === "unknown") {
      return { state: "closed", firewall, reason: `${address}:${port} \u8FDE\u4E0D\u4E0A\uFF0C\u9632\u706B\u5899\u540E\u7AEF\u5224\u5B9A\u4E0D\u4E86\u2014\u2014\u9700\u8981\u624B\u5DE5\u653E\u884C ${port}/tcp` };
    }
    if (firewall.portOpen === "open") {
      return { state: "closed", firewall, reason: `${address}:${port} \u8FDE\u4E0D\u4E0A\uFF0C\u4F46\u8FDC\u7A0B\u673A\u5668\u5DF2\u653E\u884C ${port}/tcp\u2014\u2014\u68C0\u67E5\u5B9E\u4F8B\u662F\u5426\u4EE5\u300C\u8BBF\u95EE\u8303\u56F4=\u5C40\u57DF\u7F51\u300D\u91CD\u542F\u8FC7` };
    }
    if (firewall.sudo === "needed" && !sudoPassword) {
      return { state: "needs-sudo", firewall, reason: `${firewall.backend === "firewalld" ? "firewalld" : "ufw"} \u62E6\u7740 ${port}/tcp\uFF0C\u4E14\u5F53\u524D\u7528\u6237\u6CA1\u6709\u514D\u5BC6 sudo` };
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, true, !!sudoPassword);
    const r = sudoPassword ? await sshRunWithStdin(instance, cmd, `${sudoPassword}
`, { timeoutMs: 6e4 }) : await ssh(instance, cmd, 6e4);
    if (!r.stdout.includes("FW_DONE")) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, " ").slice(-200);
      return { state: "closed", firewall, reason: `\u653E\u884C ${port}/tcp \u7684\u547D\u4EE4\u6CA1\u6210\u529F\uFF1A${why}` };
    }
    if (await lanReachable(address, port)) return { state: "open", opened: true, firewall };
    return { state: "closed", firewall, reason: `\u5DF2\u653E\u884C ${port}/tcp \u5E76\u91CD\u8F7D\uFF0C\u4F46 ${address}:${port} \u4ECD\u8FDE\u4E0D\u4E0A\u2014\u2014\u786E\u8BA4\u5B9E\u4F8B\u76D1\u542C 0.0.0.0 \u4E0E\u8DEF\u7531\u53EF\u8FBE\u6027` };
  }
  async function lanInfo(id) {
    const instance = opts.store.get(id);
    if (!instance) return { ok: false, detail: `\u6CA1\u6709\u8FD9\u4E2A\u5B9E\u4F8B\uFF1A${id}` };
    const env = await probeEnv(instance);
    if (!env) return { ok: false, detail: "\u8FDE\u4E0D\u4E0A\u8FDC\u7A0B\u673A\u5668\uFF0C\u62FF\u4E0D\u5230\u5730\u5740\u5217\u8868" };
    const addresses = env.ips ?? [];
    if (!addresses.length) return { ok: true, port: instance.instancePort, bind: instance.bind ?? "loopback", addresses, reachable: {}, detail: "\u8FDC\u7A0B\u673A\u5668\u6CA1\u62A5\u544A\u4EFB\u4F55\u5730\u5740\uFF08hostname -I \u4E3A\u7A7A\uFF09" };
    const reachable = {};
    for (const a of addresses) reachable[a] = await lanReachable(a, instance.instancePort);
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(instance.instancePort), 3e4)).stdout);
    return { ok: true, port: instance.instancePort, bind: instance.bind ?? "loopback", addresses, reachable, firewall };
  }
  async function closeLanPort(instance, sudoPassword) {
    const port = instance.instancePort;
    const firewall = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 3e4)).stdout);
    if (firewall.backend === "none") {
      return { state: "closed", firewall, reason: `\u8FDC\u7A0B\u673A\u5668\u6CA1\u6709\u8BC6\u522B\u5230 firewalld/ufw\u2014\u2014\u6CA1\u6709\u6211\u4EEC\u5F00\u7684 ${port}/tcp \u89C4\u5219\u53EF\u6536` };
    }
    if (firewall.backend === "unknown") {
      return { state: "closed", firewall, reason: `\u9632\u706B\u5899\u540E\u7AEF\u5224\u5B9A\u4E0D\u4E86\u2014\u2014${port}/tcp \u7684\u89C4\u5219\u8BF7\u624B\u5DE5\u786E\u8BA4` };
    }
    if (firewall.portOpen === "closed") {
      return { state: "closed", firewall, reason: `${port}/tcp \u672C\u6765\u5C31\u6CA1\u653E\u884C\u2014\u2014\u65E0\u4E8B\u53EF\u505A` };
    }
    if (firewall.sudo === "needed" && !sudoPassword) {
      return { state: "needs-sudo", firewall, reason: `\u6536\u56DE ${port}/tcp \u89C4\u5219\u9700\u8981 sudo\uFF08${firewall.backend}\uFF09\uFF0C\u4E14\u5F53\u524D\u7528\u6237\u6CA1\u6709\u514D\u5BC6 sudo` };
    }
    const cmd = buildFirewallPortCommand(firewall.backend, port, false, !!sudoPassword);
    const r = sudoPassword ? await sshRunWithStdin(instance, cmd, `${sudoPassword}
`, { timeoutMs: 6e4 }) : await ssh(instance, cmd, 6e4);
    if (!r.stdout.includes("FW_DONE")) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, " ").slice(-200);
      return { state: "failed", firewall, reason: `\u6536\u56DE ${port}/tcp \u7684\u547D\u4EE4\u6CA1\u6210\u529F\uFF1A${why}` };
    }
    const after = parseFirewallProbe((await ssh(instance, buildFirewallProbeCommand(port), 3e4)).stdout);
    if (after.portOpen !== "closed") {
      return { state: "failed", firewall: after, reason: `\u547D\u4EE4\u62A5\u6210\u529F\uFF0C\u4F46\u590D\u6D4B ${port}/tcp \u4ECD\u662F ${after.portOpen}\u2014\u2014\u8BF7\u624B\u5DE5\u786E\u8BA4` };
    }
    return { state: "closed", changed: true, firewall: after };
  }
  async function pairLink(id, linkOpts = {}) {
    const instance = opts.store.get(id);
    if (!instance) return { ok: false, detail: `\u6CA1\u6709\u8FD9\u4E2A\u5B9E\u4F8B\uFF1A${id}` };
    const address = linkOpts.address?.trim();
    let serverUrl;
    if (address) {
      if (instance.bind !== "lan") {
        return { ok: false, detail: "\u5B9E\u4F8B\u4E0D\u662F\u300C\u8BBF\u95EE\u8303\u56F4=\u5C40\u57DF\u7F51\u300D\u2014\u2014\u5148\u628A bind \u8BBE\u4E3A lan \u5E76\u91CD\u542F\u5B9E\u4F8B\uFF0CLAN \u5730\u5740\u5019\u9009\u624D\u6709\u610F\u4E49" };
      }
      if (!isLanAddress(address)) {
        return { ok: false, detail: `\u5730\u5740\u4E0D\u5408\u6CD5\uFF1A${address}` };
      }
      const lan = await ensureLanPort(instance, address, linkOpts.sudoPassword);
      if (lan.state === "needs-sudo") {
        return { ok: false, detail: lan.reason ?? `\u9700\u8981 sudo \u624D\u80FD\u653E\u884C ${instance.instancePort}/tcp`, needsSudo: true, backend: lan.firewall?.backend };
      }
      if (lan.state !== "open") {
        return { ok: false, detail: lan.reason ?? `${address}:${instance.instancePort} \u8FDE\u4E0D\u4E0A\u2014\u2014\u4E0D\u751F\u6210\u5230\u4E0D\u4E86\u7684\u94FE\u63A5` };
      }
      serverUrl = `http://${address}:${instance.instancePort}`;
    }
    const forwarded = await ensurePairingForwardAsync(instance);
    if (!forwarded) {
      return { ok: false, detail: `\u672C\u5730\u8F6C\u53D1 127.0.0.1:${instance.localPort} \u8D77\u4E0D\u6765\u6216\u8FDC\u7A0B\u673A\u5668\u4E0D\u53EF\u8FBE\u2014\u2014\u5148\u542F\u52A8\u5B9E\u4F8B\uFF08\u914D\u5BF9\u94FE\u63A5\u8981\u6C42\u5B83\u5728\u8DD1\uFF09` };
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
      return { ok: false, detail: `\u8FDC\u7A0B\u673A\u5668\u6CA1\u7ED9\u51FA\u914D\u5BF9\u94FE\u63A5\uFF1A${(r.stdout + r.stderr).replace(/\s+/g, " ").slice(-200)}` };
    }
    const info = describePairLink(link);
    pushLog(id, serverUrl ? `\u914D\u5BF9\u94FE\u63A5\u5DF2\u751F\u6210\uFF08\u76F4\u8FDE\u5019\u9009 ${serverUrl}\uFF09` : `\u914D\u5BF9\u94FE\u63A5\u5DF2\u751F\u6210\uFF08\u4E00\u6B21\u6027${info?.expiresAt ? `\uFF0C${info.expiresAt} \u8FC7\u671F` : ""}\uFF0C${info?.candidates ?? 0} \u6761\u8DEF\u7531\uFF09`);
    return { ok: true, detail: serverUrl ? `\u914D\u5BF9\u94FE\u63A5\u5DF2\u751F\u6210\u2014\u2014\u76F4\u8FDE\u5019\u9009 ${serverUrl}\uFF0C\u5728\u684C\u9762\u7248\u91CC\u6253\u5F00\u5B83\uFF0C\u6216\u590D\u5236\u5230\u300C\u5BFC\u5165\u94FE\u63A5\u300D` : "\u914D\u5BF9\u94FE\u63A5\u5DF2\u751F\u6210\u2014\u2014\u5728\u684C\u9762\u7248\u91CC\u6253\u5F00\u5B83\uFF0C\u6216\u590D\u5236\u5230\u300C\u5BFC\u5165\u94FE\u63A5\u300D", link, ...info?.expiresAt ? { expiresAt: info.expiresAt } : {}, url };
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
      pushLog(instance.id, `\u51FA\u7F51\u817F\u7531\u53E6\u4E00\u4E2A\u6301\u6709\u8005\u5360\u7740\uFF08pid ${relayHolder.pid}\uFF0C${relayHolder.owner}\uFF09\u2014\u2014\u590D\u7528\uFF0C\u4E0D\u518D\u8D77 -R`);
      return;
    }
    if (r.relayPending) return;
    r.relayPending = true;
    try {
      if (await remoteRelayPresent(instance)) {
        pushLog(instance.id, `\u8FDC\u7AEF ${cfg.remotePort} \u5DF2\u5728\u76D1\u542C\uFF08\u51FA\u7F51\u8F6C\u53D1\u7531\u65E2\u6709\u96A7\u9053\u63D0\u4F9B\uFF0C\u590D\u7528\uFF09`);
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
      setState(instance.id, "error", `\u51FA\u7F51\u8F6C\u53D1\u8D77\u4E0D\u6765\uFF1A${err.message}`);
    });
    child.on("exit", (code) => {
      const current = rt(instance.id);
      if (current.forward === child) {
        current.forward = void 0;
        current.forwardPid = void 0;
      }
      if (current.stopping) return;
      if (code === 0) {
        setState(instance.id, "offline", "\u51FA\u7F51\u8F6C\u53D1\u5DF2\u9000\u51FA");
        return;
      }
      try {
        opts.store.reload();
      } catch {
      }
      const fresh = opts.store.get(instance.id);
      if (!fresh?.enabled || fresh.reconnect === false) {
        const why = fresh?.enabled === false ? "\u5B9E\u4F8B\u5DF2\u505C\u7528" : "\u300C\u81EA\u52A8\u91CD\u8FDE\u300D\u5DF2\u5173\u95ED";
        setState(instance.id, "offline", `\u51FA\u7F51\u8F6C\u53D1\u9000\u51FA\uFF08${why}\uFF09\uFF1Aexit ${code}`);
        return;
      }
      current.forwardAttempts += 1;
      const delay = nextRetryDelay(current.forwardAttempts);
      setState(instance.id, "offline", `\u51FA\u7F51\u8F6C\u53D1\u65AD\u5F00\uFF0C${Math.round(delay / 1e3)}s \u540E\u91CD\u8FDE\uFF08\u7B2C ${current.forwardAttempts} \u6B21\uFF09`);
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
        if (!login.ok || !cookie) return { ok: false, error: `\u767B\u5F55\u5B9E\u4F8B\u5931\u8D25\uFF1AHTTP ${login.status}` };
        headers.cookie = cookie.split(";")[0];
      }
      const res = await fetch(`${base}/api/opencode/compatibility`, { headers, signal: AbortSignal.timeout(1e4) });
      if (!res.ok) return { ok: false, error: `\u517C\u5BB9\u6027\u63A5\u53E3 HTTP ${res.status}` };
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
        return { id, target, reachable: false, sshError: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${id} --enabled true \u542F\u7528\uFF0C\u518D\u68C0\u67E5`, engineCandidates: [], actions, url };
      }
      setState(id, "checking");
      const env = await probeEnv(instance);
      if (!env) {
        setState(id, "error", "\u8FDE\u4E0D\u4E0A\u8FDC\u7A0B\u673A\u5668");
        const how = instance.sshAuth === "password" ? "\u5BC6\u7801\u767B\u5F55" : "\u5BC6\u94A5\u767B\u5F55\uFF0C\u4E0D\u5F39\u63D0\u793A";
        return { id, target, reachable: false, sshError: `\u767B\u5F55 ${target} \u5931\u8D25\uFF08${how}\uFF09`, engineCandidates: [], actions, url };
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
      const enginePinNote = recordPin && recordPin !== derivedPin.version ? { pin: derivedPin.version, note: `${enginePinSourceNote(derivedPin.source)}\uFF1B\u4E0A\u6B21\u90E8\u7F72\u8BB0\u5F55 ${recordPin} \u5C06\u88AB\u53D6\u4EE3\u5E76\u56DE\u5199` } : { pin: derivedPin.version, note: enginePinSourceNote(derivedPin.source) };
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
        actions.push(`\u6CE8\u610F\uFF1A\u7EC8\u7AEF\u6682\u4E0D\u53EF\u7528\uFF08${term.reason ?? "\u539F\u56E0\u672A\u77E5"}\uFF09\u2014\u2014\u5B9E\u4F8B\u5176\u4F59\u529F\u80FD\u4E0D\u53D7\u5F71\u54CD`);
      }
      if (pick.ok) {
        actions.push(`\u542F\u52A8\u5B9E\u4F8B\uFF1AOpenChamber \u76D1\u542C ${instance.bind === "lan" ? "0.0.0.0" : "127.0.0.1"}:${instance.instancePort}\uFF08OpenCode ${pick.candidate.path} \u2192 ${pick.candidate.version}\uFF09`);
      } else if (instance.provision !== "reuse") {
        actions.push(`\u542F\u52A8\u5B9E\u4F8B\u524D\u5148\u88C5 OpenCode\uFF1Aopencode ${enginePinNote.pin}\uFF08${enginePinNote.note}\uFF09\u2192 ~/.ocrc/remote/engine/opencode\uFF08\u8FDC\u7A0B\u673A\u5668\u73B0\u6709 v1 \u4E00\u5F8B\u4E0D\u52A8\uFF09`);
      }
      actions.push(`\u5EFA\u8F6C\u53D1\uFF1A\u672C\u673A 127.0.0.1:${instance.localPort} \u2192 \u8FDC\u7A0B\u673A\u5668 127.0.0.1:${instance.instancePort}\uFF08\u6253\u5F00 ${url}\uFF09`);
      if (instance.bind === "lan") {
        const ips = env.ips?.length ? env.ips : [];
        const lanHint = ips.length ? ips.map((ip) => `http://${ip}:${instance.instancePort}`).join(" / ") : `http://<\u8FDC\u7A0B\u673A\u5668IP>:${instance.instancePort}`;
        actions.push(`\u6CE8\u610F\uFF1A\u5B9E\u4F8B\u7ED1\u5B9A 0.0.0.0\uFF0C\u5BF9\u5C40\u57DF\u7F51\u66B4\u9732\u5728 ${lanHint}\u2014\u2014\u754C\u9762\u5BC6\u7801\u662F\u552F\u4E00\u95E8\uFF08\u65E0 TLS\uFF09\uFF1B\u70B9\u54EA\u4E2A\u5730\u5740\u751F\u6210\u94FE\u63A5\uFF0C\u9632\u706B\u5899\u5C31\u653E\u884C\u54EA\u4E2A\uFF08\u7AEF\u53E3 ${instance.instancePort}/tcp\uFF09`);
      }
      const egress = await egressFor(instance);
      actions.push(`\u8054\u7F51\u65B9\u5F0F\uFF1A${egress.relay ? "\u7ECF\u672C\u673A\u8F6C\u53D1" : "\u76F4\u8FDE"}\uFF08${egress.reason}\uFF09`);
      const portOut = await ssh(instance, buildPeerPortProbeCommand(instance.appVersion, instance.instancePort), 2e4);
      const peerPort = parsePortProbe(portOut.stdout);
      if (peerPort === "open") actions.push(`\u6CE8\u610F\uFF1A\u5B9E\u4F8B\u7AEF\u53E3 ${instance.instancePort} \u5728\u8FDC\u7A0B\u673A\u5668\u5DF2\u88AB\u5360\u7528\u2014\u2014\u6362\u4E2A\u5B9E\u4F8B\u7AEF\u53E3\uFF0C\u6216\u786E\u8BA4\u90A3\u662F\u4E0A\u4E00\u6B21\u7684\u5B9E\u4F8B\uFF08\u542F\u52A8\u4F1A\u590D\u7528\uFF09`);
      if (peerPort === "unknown") actions.push(`\u5B9E\u4F8B\u7AEF\u53E3 ${instance.instancePort}\uFF1A\u8FDC\u7A0B\u673A\u5668\u65E2\u6CA1\u6709\u6211\u4EEC\u7684\u8FD0\u884C\u65F6\u4E5F\u6CA1\u6709 ss/netstat\uFF0C\u5360\u7528\u60C5\u51B5\u65E0\u6CD5\u5224\u5B9A\uFF08\u542F\u52A8\u65F6\u624D\u4F1A\u77E5\u9053\uFF09`);
      const live = await probeThroughForward(instance).catch(() => ({ ok: false, error: "\u8F6C\u53D1\u672A\u8D77" }));
      noteLiveApp(id, live.ok ? live.version : void 0);
      const auth = await authSyncFor(instance, { bust: true });
      if (rt(id).state !== "online") setState(id, "offline", "\u5DF2\u68C0\u67E5\uFF08\u672A\u542F\u52A8\uFF09");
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
     * D5 + 裁决 2026-10-24：升级目标 = 渠道最新已发布的 pack（`ocrc-pack.yml`
     * 七资产齐全的 release），不再跟随构建期常量——常量会烂在旧扩展里，渠道
     * 不会。`to` 可显式钉死。三道诚实闸：查不到渠道说不查到、目标没包说没包、
     * 同版本说同版本；任何一道不过都不写远程机器。
     */
    async upgrade(id, upgradeOpts = {}) {
      const instance = need(id);
      const from = instance.appVersion;
      if (instance.enabled === false) return { ok: false, changed: false, from, to: upgradeOpts.to?.trim() ?? "", detail: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${id} --enabled true \u542F\u7528\uFF0C\u518D\u5347\u7EA7` };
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
      const engineLatest = await latestEngineVersion();
      const run = planUpgradeRun({
        decision,
        engineCurrent: instance.engineVersion,
        enginePin: resolveEnginePin(),
        engineLatest: engineLatest.ok ? engineLatest.version : void 0
      });
      if (run.kind === "refuse" || run.kind === "noop") {
        return { ok: run.kind === "noop", changed: false, from, to: run.to, detail: run.detail };
      }
      const to = run.to;
      if (run.kind !== "engine-only" && !await packReleaseAvailable(to)) {
        return { ok: false, changed: false, from, to, detail: `${to} \u7684\u5305\u8FD8\u6CA1\u53D1\u5E03\uFF08ocrc-openchamber-pack-${to} \u7F3A\u5931\u6216\u4E0D\u5B8C\u6574\uFF09\u2014\u2014\u4E0D\u5199\u4EFB\u4F55\u4E1C\u897F` };
      }
      const wasOnline = rt(id).state === "online" || await remoteHealth(instance).catch(() => "000") === "200";
      if (run.kind === "engine-only" || run.kind === "app+engine") {
        pushLog(id, `\u5F15\u64CE\u8DDF\u968F\u6E20\u9053\uFF1A${instance.engineVersion ?? "\uFF08\u672A\u5B9A\uFF09"} \u2192 ${run.engineTo}${engineLatest.ok ? "" : "\uFF08\u6E20\u9053\u63A2\u6D4B\u5931\u8D25\uFF0C\u6CBF\u7528\u751F\u6548\u7684\u9501\u5B9A\u7248\u672C\uFF09"}`);
      }
      if (run.kind === "app" || run.kind === "app+engine") {
        pushLog(id, `\u5347\u7EA7\uFF1A${from} \u2192 ${to}\uFF08\u6210\u529F\u540E\u81EA\u52A8\u6E05\u7406\u65E7\u7248\u672C\u69FD\u4F4D\uFF1B--keep-old \u53EF\u4FDD\u7559\uFF09`);
        opts.store.update(id, { appVersion: to });
      } else {
        pushLog(id, `OpenChamber \u5DF2\u662F ${to}\u2014\u2014\u53EA\u8865\u5F15\u64CE\uFF0C\u4E0D\u91CD\u88C5\u5E94\u7528`);
      }
      const engineTo = "engineTo" in run ? run.engineTo : instance.engineVersion;
      const result = await manager.apply(id, { force: false, engineVersion: engineTo });
      if (!result.ok) return { ...result, changed: false, from, to };
      const sweep = async () => {
        if (upgradeOpts.keepOld) {
          pushLog(id, "--keep-old\uFF1A\u4FDD\u7559\u65E7\u7248\u672C\u69FD\u4F4D\uFF08\u53EF rollback / prune\uFF09");
          return "\uFF1B\u6309 --keep-old \u4FDD\u7559\u65E7\u7248\u672C\u69FD\u4F4D";
        }
        const clean = await manager.prune(id).catch((err) => ({ ok: false, detail: err.message }));
        return clean.ok ? `\uFF1B\u6E05\u5C3E\uFF1A${clean.detail}` : `\uFF1B\u6E05\u5C3E\u5931\u8D25\uFF08${clean.detail}\uFF09\u2014\u2014\u53EF\u7528 ocrc remote prune ${id} \u624B\u52A8\u6E05`;
      };
      if (wasOnline) {
        pushLog(id, "\u5B9E\u4F8B\u539F\u5148\u5728\u7EBF\u2014\u2014\u91CD\u542F\u88C5\u8F7D\u65B0\u7248\u672C");
        await manager.down(id).catch(() => {
        });
        const restarted = await manager.up(id, { healthTimeoutMs: upgradeOpts.healthTimeoutMs });
        if (!restarted.ok) {
          const hint = `\u2014\u2014\u5065\u5EB7\u68C0\u67E5\u672A\u8FC7\uFF0C\u65E7\u7248\u8FD8\u5728\uFF1A\u8FD0\u884C ocrc remote rollback ${id} \u53EF\u56DE\u6EDA\u5230 ${from}`;
          return { ok: false, changed: true, from, to, detail: `${result.detail}\uFF1B\u91CD\u542F\u88C5\u8F7D\uFF1A${restarted.detail}${hint}` };
        }
        const cleanNote2 = await sweep();
        return { ok: true, changed: true, from, to, detail: `${result.detail}\uFF1B\u91CD\u542F\u88C5\u8F7D\uFF1A${restarted.detail}${cleanNote2}` };
      }
      const cleanNote = await sweep();
      return { ...result, changed: true, from, to, detail: `${result.detail}${cleanNote}` };
    },
    /**
     * 计划 §2.4「升级保留旧版 + 回滚命令（解互斥）」的回滚半边。槽位机制 =
     * 现状（app 按版本各占 `~/.ocrc/remote/openchamber/<version>` 一个目录，
     * upgrade 从不删旧目录），这里只做消费：列出槽位、挑「严格低于当前 pin 的
     * 最高版」、验证那棵树能自报版本、把 pin 翻回去；升级前在线的实例重启
     * 装载并做健康检查（与 upgrade 的重启同一套 down→up）。没有旧版、或槽位
     * 不完整时明确报错——**不动作**（pin、对端文件都不动）。
     */
    async rollback(id, rbOpts = {}) {
      const instance = need(id);
      const from = instance.appVersion;
      if (instance.enabled === false) {
        return { ok: false, changed: false, from, detail: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${id} --enabled true \u542F\u7528\uFF0C\u518D\u56DE\u6EDA` };
      }
      const ls = await ssh(instance, buildListAppSlotsCommand(), 2e4);
      const slots = parseAppSlots(ls.stdout);
      const target = pickRollbackTarget(slots, from);
      if (!target) {
        const detail = `\u6CA1\u6709\u53EF\u56DE\u6EDA\u7684\u65E7\u7248\uFF1A\u8FDC\u7A0B\u673A\u5668\u4FDD\u7559\u7684\u65E7\u7248\u672C\u76EE\u5F55\uFF08openchamber/\uFF09= ${slots.length ? slots.join("\u3001") : "\uFF08\u7A7A\uFF09"}\uFF0C\u5F53\u524D\u9501\u5B9A\u7248\u672C ${from}\u2014\u2014\u4E0D\u52A8\u4EFB\u4F55\u4E1C\u897F`;
        pushLog(id, detail);
        return { ok: false, changed: false, from, detail };
      }
      const probe = await ssh(instance, buildAppProbeCommand(target), 6e4);
      const probed = (probe.stdout ?? "").trim().split("\n")[0] ?? "";
      if (probed !== target) {
        const detail = `\u4FDD\u7559\u7684\u65E7\u7248\u672C\u76EE\u5F55 openchamber/${target} \u4E0D\u5B8C\u6574\uFF08\u63A2\u6D4B ${probed || "MISSING"}\uFF09\u2014\u2014\u4E0D\u52A8\u4EFB\u4F55\u4E1C\u897F\uFF1B\u8981\u91CD\u88C5\u8DD1 ocrc remote apply <id>`;
        pushLog(id, detail);
        return { ok: false, changed: false, from, detail };
      }
      const wasOnline = rt(id).state === "online" || await remoteHealth(instance).catch(() => "000") === "200";
      opts.store.update(id, { appVersion: target });
      pushLog(id, `\u56DE\u6EDA\uFF1A${from} \u2192 ${target}\uFF08\u65E7\u7248\u672C\u76EE\u5F55 openchamber/${target}\uFF1B${from} \u7684\u76EE\u5F55\u539F\u6837\u4FDD\u7559\uFF09`);
      if (!wasOnline) {
        setState(id, "offline", `\u5DF2\u56DE\u6EDA\u5230 ${target}\uFF08\u5B9E\u4F8B\u672A\u5728\u8DD1\uFF0C\u672A\u91CD\u542F\uFF09`);
        return { ok: true, changed: true, from, to: target, detail: `\u9501\u5B9A\u7248\u672C\u5DF2\u56DE\u5230 ${target}\uFF08\u5B9E\u4F8B\u672A\u5728\u8DD1\uFF0C\u6CA1\u6709\u91CD\u542F\uFF1B\u4E0B\u6B21 up \u88C5\u8F7D ${target}\uFF09` };
      }
      pushLog(id, "\u5B9E\u4F8B\u539F\u5148\u5728\u7EBF\u2014\u2014\u91CD\u542F\u88C5\u8F7D\u56DE\u6EDA\u7248\u672C");
      await manager.down(id).catch(() => {
      });
      const restarted = await manager.up(id, { healthTimeoutMs: rbOpts.healthTimeoutMs });
      return {
        ok: restarted.ok,
        changed: true,
        from,
        to: target,
        detail: `\u56DE\u6EDA ${from} \u2192 ${target}\uFF1B\u91CD\u542F\u88C5\u8F7D\uFF1A${restarted.detail}`
      };
    },
    /**
     * 计划 §2.4 的清尾半边（§4.10 的「只剩当前版」由它落地）：升级验收过了
     * 之后清掉保留的旧版槽位。只删版本形状的槽位（`parseAppSlots` 的闭集），
     * 在跑版本本身与它的 `.ocrc-bak` 修复备份永远保留，认不出的名字一律不碰；
     * `--dry-run` 只报清单，一个字节都不删。
     */
    async prune(id, pruneOpts = {}) {
      const instance = need(id);
      const ls = await ssh(instance, buildListAppSlotsCommand(), 2e4);
      const slots = parseAppSlots(ls.stdout);
      const victims = pruneVictims(slots, instance.appVersion);
      const kept = slots.filter((s) => !victims.includes(s));
      if (!victims.length) {
        const detail2 = `\u6CA1\u6709\u8981\u6E05\u7684\u65E7\u7248\u672C\u76EE\u5F55\uFF08openchamber/ \u53EA\u6709\uFF1A${kept.join("\u3001") || "\u7A7A"}\uFF09`;
        pushLog(id, detail2);
        return { ok: true, removed: [], kept, detail: detail2 };
      }
      if (pruneOpts.dryRun) {
        const detail2 = `--dry-run\uFF1A\u4F1A\u5220 ${victims.join("\u3001")}\uFF1B\u4FDD\u7559 ${kept.join("\u3001")}\uFF08\u5728\u8DD1\u7248\u672C ${instance.appVersion} \u4E0D\u52A8\uFF09\u2014\u2014\u4EC0\u4E48\u90FD\u6CA1\u5220`;
        pushLog(id, detail2);
        return { ok: true, removed: [], kept, dryRun: true, detail: detail2 };
      }
      const r = await ssh(instance, buildPruneAppSlotsCommand(victims), 6e4);
      if (r.code !== 0) {
        const detail2 = `\u6E05\u65E7\u7248\u672C\u76EE\u5F55\u5931\u8D25\uFF1A${cleanSshNoise(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}`}`;
        pushLog(id, detail2);
        return { ok: false, removed: [], kept, detail: detail2 };
      }
      const removed = victims.filter((v) => r.stdout.includes(`pruned: ${v}`));
      const detail = `\u5DF2\u6E05 ${removed.join("\u3001")}\uFF1B\u4FDD\u7559 ${kept.join("\u3001")}\uFF08\u5728\u8DD1\u7248\u672C ${instance.appVersion} \u4E0D\u52A8\uFF09`;
      pushLog(id, detail);
      return { ok: true, removed, kept, detail };
    },
    async apply(id, applyOpts = {}) {
      const instance = need(id);
      if (instance.enabled === false) return { ok: false, detail: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${id} --enabled true \u542F\u7528\uFF0C\u518D\u5B89\u88C5` };
      if (instance.provision === "reuse" && !applyOpts.force) {
        setState(id, "provisioning", "\u590D\u7528\u5DF2\u5B89\u88C5\uFF1A\u53EA\u68C0\u67E5\uFF0C\u4E0D\u5199\u8FDC\u7A0B\u673A\u5668");
        const runtime = (await ssh(instance, buildRuntimeProbeCommand(), 25e3)).stdout.trim().split("\n").pop() ?? "MISSING";
        const appRaw = (await ssh(instance, buildAppProbeCommand(instance.appVersion), 45e3)).stdout.trim().split("\n").pop() ?? "";
        const pick = await resolveEngine(instance);
        const detail = `\u590D\u7528\u5DF2\u5B89\u88C5\uFF1A\u8FD0\u884C\u65F6 ${runtime === "MISSING" ? "\u7F3A\u5931" : runtime}\uFF1BOpenChamber ${appRaw === instance.appVersion ? instance.appVersion : `\u4E0D\u7B26\uFF08${appRaw || "\u7F3A\u5931"}\uFF09`}\uFF1BOpenCode ${pick.ok ? `${pick.candidate.version} @ ${pick.candidate.path}` : "\u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF09"}`;
        pushLog(id, detail);
        if (runtime === "MISSING" || appRaw !== instance.appVersion || !pick.ok) {
          setState(id, "error", "\u590D\u7528\u5DF2\u5B89\u88C5\u68C0\u67E5\u672A\u901A\u8FC7");
          return { ok: false, detail: `${detail} \u2014\u2014 \u590D\u7528\u5DF2\u5B89\u88C5\u4E0D\u5199\u4EFB\u4F55\u5B57\u8282\uFF1B\u6539\u7528\u300C\u63A8\u9001\u5B89\u88C5\u300D\u6216\u5148\u5728\u8FDC\u7A0B\u673A\u5668\u4E0A\u88C5\u597D ${instance.appVersion}` };
        }
        if (pick.ok) {
          opts.store.update(id, { enginePath: pick.candidate.path, engineVersion: pick.candidate.version });
          rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version };
        }
        setState(id, "offline", "\u590D\u7528\u5DF2\u5B89\u88C5\u68C0\u67E5\u901A\u8FC7\uFF08\u672A\u542F\u52A8\uFF09");
        const components2 = await installComponentsIfRequested(instance, applyOpts);
        if (components2) {
          const full2 = `${detail}\uFF1B\u7EC4\u4EF6\uFF1A${components2.details.join("\uFF1B")}`;
          setState(id, components2.ok ? "offline" : "error", components2.ok ? "\u590D\u7528\u68C0\u67E5 + \u7EC4\u4EF6\u5B89\u88C5\u5B8C\u6210\uFF08\u672A\u542F\u52A8\uFF09" : "\u7EC4\u4EF6\u5B89\u88C5\u672A\u5B8C\u5168\u901A\u8FC7");
          return { ok: components2.ok, detail: full2 };
        }
        return { ok: true, detail };
      }
      const inspected = await probeEnv(instance);
      const tier = applyOpts.tier ?? appPackTierForGlibc(inspected?.glibc);
      pushLog(id, `OpenChamber \u5305\u517C\u5BB9\u6863\uFF1A${tier}${inspected?.glibc ? `\uFF08\u8FDC\u7A0B\u673A\u5668 glibc ${inspected.glibc}\uFF09` : ""}`);
      applyOpts.onLog?.(`OpenChamber \u5305\u517C\u5BB9\u6863\uFF1A${tier}${inspected?.glibc ? `\uFF08\u8FDC\u7A0B\u673A\u5668 glibc ${inspected.glibc}\uFF09` : ""}`);
      const ourEngine = `${instancePaths("x").engineDir}/opencode`;
      const foreignPin = instance.enginePath && instance.enginePath !== ourEngine ? instance.enginePath : void 0;
      const cliPin = applyOpts.engineVersion?.trim() || void 0;
      const derived = !cliPin && !foreignPin ? resolveEnginePinWithSource() : void 0;
      const recordPin = derived ? instance.engineVersion?.trim() || void 0 : void 0;
      if (foreignPin) {
        setState(id, "provisioning", "\u6821\u9A8C\u9501\u5B9A\u7248\u672C\u7684 OpenCode");
        const pick = await resolveEngine(instance);
        if (!pick.ok) {
          setState(id, "error", "OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF09");
          return { ok: false, detail: `${pick.error}\uFF08\u9700\u8981 OpenCode v2\uFF0C\u4E0D\u4F1A\u56DE\u843D\u5230 v1\uFF09` };
        }
        rt(id).engine = { path: pick.candidate.path, version: pick.candidate.version };
      } else {
        setState(id, "provisioning", "\u63A8\u9001\u8FD0\u884C\u65F6 / OpenCode / OpenChamber");
        const sayPin = (line) => {
          pushLog(id, line);
          applyOpts.onLog?.(line);
        };
        if (cliPin) sayPin(`\u5F15\u64CE\u7248\u672C ${cliPin}\uFF08--engine-version \u663E\u5F0F\u6307\u5B9A\uFF09`);
        else if (derived) {
          sayPin(enginePinLine(derived.version, derived.source));
          if (recordPin && recordPin !== derived.version) {
            sayPin(`\u4E0A\u6B21\u90E8\u7F72\u8BB0\u5F55\u662F ${recordPin}\uFF0C\u4E0E\u672C\u6B21\u63A8\u5BFC\u4E0D\u4E00\u81F4\u2014\u2014\u4EE5\u63A8\u5BFC\u4E3A\u51C6\uFF0C\u5B8C\u6210\u540E\u56DE\u5199\u8BB0\u5F55`);
          }
        }
        const hint = derived ? engineGlibcHintLine(derived.version, tier) : void 0;
        if (hint) sayPin(hint);
      }
      const result = await provisionOffline(instance, instance.appVersion, {
        force: applyOpts.force,
        skipEngine: !!foreignPin,
        // 显式点名最高；无点名时用推导（控制机跟随链）——record 旧值不再压过
        // 推导（foreignPin 时 skipEngine，这个值不会被用来安装）。
        engineVersion: cliPin ?? derived?.version ?? instance.engineVersion,
        guard: applyOpts.guard,
        trace: applyOpts.trace,
        tier,
        onLog: (line) => {
          pushLog(id, line);
          applyOpts.onLog?.(line);
        }
      });
      const enginePath = result.engine.path ?? ourEngine;
      if (result.engine.ok && !foreignPin) {
        opts.store.update(id, { enginePath, engineVersion: result.engine.version });
        rt(id).engine = { path: enginePath, version: result.engine.version ?? "" };
      }
      if (result.runtime.ok) rt(id).runtimeVersion = result.runtime.detail.replace(/^已推送 |^已在位 /, "");
      if (result.app.ok) rt(id).appVersion = instance.appVersion;
      const parts = `\u8FD0\u884C\u65F6\uFF1A${result.runtime.detail}\uFF1BOpenCode\uFF1A${result.engine.detail}\uFF1BOpenChamber\uFF1A${result.app.detail}`;
      if (!result.ok) {
        setState(id, "error", parts);
        return { ok: false, detail: parts };
      }
      const components = await installComponentsIfRequested(instance, applyOpts);
      const full = components ? `${parts}\uFF1B\u7EC4\u4EF6\uFF1A${components.details.join("\uFF1B")}` : parts;
      setState(id, components && !components.ok ? "error" : "offline", components && !components.ok ? "\u7EC4\u4EF6\u5B89\u88C5\u672A\u5B8C\u5168\u901A\u8FC7" : "\u5B89\u88C5\u5B8C\u6210\uFF08\u672A\u542F\u52A8\uFF09");
      return { ok: components ? components.ok : true, detail: full };
    },
    async up(id, upOpts = {}) {
      const instance = need(id);
      if (instance.enabled === false) return { ok: false, detail: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${id} --enabled true \u542F\u7528\uFF0C\u518D\u542F\u52A8` };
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
            pushLog(id, "--no-provision\uFF1A\u8DF3\u8FC7\u81EA\u52A8\u5907\u8D27\uFF0C\u76F4\u63A5\u542F\u52A8");
          } else {
            const upDerived = resolveEnginePinWithSource();
            const upRecord = live.engineVersion?.trim();
            const upPin = upRecord && upRecord !== upDerived.version ? { pin: upDerived.version, note: `${enginePinSourceNote(upDerived.source)}\uFF1B\u4E0A\u6B21\u90E8\u7F72\u8BB0\u5F55 ${upRecord} \u5C06\u88AB\u53D6\u4EE3\u5E76\u56DE\u5199` } : { pin: upDerived.version, note: enginePinSourceNote(upDerived.source) };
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
              runtimeMissing ? "\u8FD0\u884C\u65F6" : "",
              appMissing ? `OpenChamber ${live.appVersion}` : "",
              pick.ok ? "" : "OpenCode \u5F15\u64CE"
            ].filter(Boolean).join(" + ");
            if (!upOpts.yes && !upOpts.confirm) {
              const detail = `\u542F\u52A8\u524D\u7F6E\u6761\u4EF6\u4E0D\u6EE1\u8DB3\uFF08\u7F3A ${missing}\uFF09\u2014\u2014\u5C06\u63A8\u9001 ${missing} \u5230\u8FDC\u7AEF\uFF0C\u52A0 --yes \u6267\u884C\uFF08\u6216 --dry-run \u9884\u6F14\uFF09`;
              setState(id, "error", detail);
              return { ok: false, needsConsent: true, actions, detail };
            }
            if (upOpts.confirm) {
              const go = await upOpts.confirm(actions);
              if (!go) {
                const detail = "\u5DF2\u53D6\u6D88\uFF08\u672A\u5199\u8FDC\u7A0B\u673A\u5668\uFF09";
                setState(id, "error", detail);
                return { ok: false, actions, detail };
              }
            }
            pushLog(id, `\u81EA\u52A8\u5907\u8D27\uFF1A\u7F3A ${missing}\u2014\u2014\u8D70\u4E0E apply \u76F8\u540C\u7684\u63A8\u9001\u8DEF\u5F84\uFF08\u8FDC\u7A0B\u673A\u5668\u96F6\u8054\u7F51\uFF09`);
            const applied = await manager.apply(id, { guard: upOpts.guard, onLog: (line) => pushLog(id, line) });
            if (!applied.ok) {
              const detail = `\u81EA\u52A8\u5907\u8D27\u5931\u8D25\uFF1A${applied.detail}`;
              setState(id, "error", detail);
              return { ok: false, detail };
            }
            live = opts.store.get(id) ?? live;
            pick = await resolveEngine(live);
          }
        }
        if (!pick.ok) {
          setState(id, "error", "OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF09");
          return { ok: false, detail: `${pick.error}\uFF08\u9700\u8981 OpenCode v2\uFF0C\u4E0D\u4F1A\u56DE\u843D\u5230 v1\uFF09` };
        }
        if (runtimeMissing) {
          setState(id, "error", "\u8FD0\u884C\u65F6\u7F3A\u5931");
          return { ok: false, detail: "\u8FDC\u7A0B\u673A\u5668\u4E0A\u8FD8\u6CA1\u6709\u8FD0\u884C\u65F6/\u5E94\u7528\u2014\u2014\u5148\u8DD1 ocrc remote apply <id>" };
        }
        const relay = await ensureProxy(live);
        if (relay !== "off") pushLog(live.id, `\u51FA\u7F51\u8F6C\u53D1\uFF1A${relay}`);
        if (externalTunnel) ensureExternalRelay(live);
        const started = await startInstance(live, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs);
        if (!started.ok) {
          setState(id, "error", started.detail);
          return started;
        }
        pushLog(id, started.detail);
      } else {
        if (!pick.ok) {
          setState(id, "error", "OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF08\u9700\u8981 v2\uFF09");
          return { ok: false, detail: `${pick.error}\uFF08\u9700\u8981 OpenCode v2\uFF0C\u4E0D\u4F1A\u56DE\u843D\u5230 v1\uFF09` };
        }
        const wantsRelay = (await egressFor(instance)).relay;
        const running = await probeInstanceProxy(instance);
        const expected = wantsRelay ? relayProxyUrl(proxyConfig(instance).remotePort) : "none";
        if (running === "unknown") {
          pushLog(id, `\u5B9E\u4F8B\u5DF2\u5728 :${instance.instancePort} \u4E0A\u670D\u52A1\uFF08\u590D\u7528\uFF1B\u8BFB\u4E0D\u5230\u8FDC\u7A0B\u673A\u5668\u8FDB\u7A0B\u7684 env\uFF0C\u8054\u7F51\u662F\u5426\u4E0E\u7B56\u7565\u4E00\u81F4\u672A\u77E5\uFF09`);
        } else if (running === expected) {
          pushLog(id, `\u5B9E\u4F8B\u5DF2\u5728 :${instance.instancePort} \u4E0A\u670D\u52A1\uFF08\u590D\u7528\uFF0C\u4E0D\u91CD\u542F\uFF1B\u51FA\u53E3 ${running === "none" ? "\u76F4\u8FDE" : running} \u4E0E\u7B56\u7565\u4E00\u81F4\uFF09`);
        } else {
          const why = wantsRelay ? "\u7B56\u7565\u8981\u6C42\u7ECF\u672C\u673A\u8F6C\u53D1\uFF08\u8FDC\u7A0B\u673A\u5668\u51FA\u4E0D\u4E86\u7F51\uFF09\uFF0C\u4F46\u5B9E\u4F8B\u662F\u5728\u76F4\u8FDE\u6863\u8D77\u7684" : "\u7B56\u7565\u662F\u76F4\u8FDE\uFF0C\u4F46\u5B9E\u4F8B\u8FD8\u6302\u5728\u6211\u4EEC\u8F6C\u53D1\u4E0A";
          pushLog(id, `${why}\u2014\u2014\u91CD\u542F\u5B9E\u4F8B\u8BA9 env \u8DDF\u4E0A\uFF08\u73B0\u5728 ${running}\uFF0C\u671F\u671B ${expected}\uFF09`);
          const stopped = await stopInstance(instance);
          if (!stopped.ok) {
            setState(id, "error", stopped.detail);
            return stopped;
          }
          const relay = await ensureProxy(instance);
          if (relay !== "off") pushLog(instance.id, `\u51FA\u7F51\u8F6C\u53D1\uFF1A${relay}`);
          if (externalTunnel) ensureExternalRelay(instance);
          const restarted = await startInstance(instance, pick.candidate.path, upOpts.guard, upOpts.healthTimeoutMs);
          if (!restarted.ok) {
            setState(id, "error", restarted.detail);
            return restarted;
          }
          pushLog(id, `${restarted.detail}\uFF08\u56E0\u51FA\u53E3\u7B56\u7565\u53D8\u5316\u800C\u91CD\u542F\uFF09`);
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
          if (!probe2.ok) return { ok: false, detail: `\u5B9E\u4F8B\u5DF2\u8D77\u4F46\u8F6C\u53D1\u63A2\u6D3B\u5931\u8D25\uFF1A${probe2.error}` };
          const compat2 = await withCompatRetry(() => probeEngineCompat(temp));
          if (!compat2.ok) return { ok: false, detail: `\u5B9E\u4F8B\u5728\u8DD1\uFF0C\u4F46 OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF1A${compat2.error}` };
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
        setState(id, "online", `OpenChamber ${verified.version}\uFF08OpenCode ${verified.compat.version} @ ${verified.compat.binary}\uFF1B\u8F6C\u53D1\u7531\u684C\u9762\u5E94\u7528\u6301\u6709\uFF09`);
        return { ok: true, detail: `\u8FDC\u7AEF\u5B9E\u4F8B\u5728\u7EBF\uFF1B\u8F6C\u53D1\u7531\u684C\u9762\u5E94\u7528\u6301\u6709\uFF08${instanceUrl(instance.localPort)}\uFF1BOpenChamber ${verified.version}\uFF0COpenCode ${verified.compat.version} @ ${verified.compat.binary}\uFF09` };
      }
      if (await isListening(instance.localPort)) {
        const relayLive = proxyConfig(instance).enabled ? (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 2e4)).stdout.trim().endsWith("open") : true;
        if (relayLive) {
          pushLog(id, `\u672C\u5730 ${instance.localPort} \u5DF2\u5728\u76D1\u542C\u4E14\u5E26 -R \u8F6C\u53D1\u2014\u2014\u590D\u7528\u8FD9\u6761\u96A7\u9053`);
        } else {
          const detail = `\u672C\u5730 127.0.0.1:${instance.localPort} \u5DF2\u88AB\u5360\u7528\uFF0C\u4F46\u5B83\u6CA1\u6709 -R \u51FA\u7F51\u8F6C\u53D1\uFF08\u591A\u534A\u662F\u65E7\u547D\u4EE4\u7559\u4E0B\u7684\u96A7\u9053\uFF09\u2014\u2014\u5148\u505C\u6389\u5B83\u518D up`;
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
        setState(id, "error", `\u8F6C\u53D1\u63A2\u6D3B\u5931\u8D25\uFF1A${probe.error}`);
        return { ok: false, detail: `\u5B9E\u4F8B\u5DF2\u8D77\u4F46\u8F6C\u53D1\u63A2\u6D3B\u5931\u8D25\uFF1A${probe.error}` };
      }
      const compat = await withCompatRetry(() => probeEngineCompat(instance));
      if (!compat.ok) {
        setState(id, "error", `OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF1A${compat.error}`);
        return { ok: false, detail: `\u5B9E\u4F8B\u5728\u8DD1\uFF0C\u4F46 OpenCode \u7248\u672C\u4E0D\u7B26\u5408\u8981\u6C42\uFF1A${compat.error}` };
      }
      const r = rt(id);
      r.forwardAttempts = 0;
      r.engine = { path: compat.binary, version: compat.version };
      noteLiveApp(id, probe.version);
      setState(id, "online", `OpenChamber ${probe.version}\uFF08OpenCode ${compat.version} @ ${compat.binary}\uFF09`);
      return { ok: true, detail: `\u5728\u7EBF ${instanceUrl(instance.localPort)}\uFF08OpenChamber ${probe.version}\uFF0COpenCode ${compat.version} @ ${compat.binary}\uFF09` };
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
        return { online: false, detail: `\u5DF2\u505C\u7528\u2014\u2014\u4E0D\u81EA\u52A8\u63A2\u6D4B/\u6062\u590D\uFF08ocrc remote set ${id} --enabled true \u91CD\u65B0\u542F\u7528\uFF09` };
      }
      if (externalTunnel) {
        const health2 = await remoteHealth(instance);
        if (health2 !== "200") {
          const r2 = rt(id);
          if (r2.state === "online") setState(id, "offline", `\u8FDC\u7A0B\u5B9E\u4F8B\u672A\u54CD\u5E94\uFF08health ${health2}\uFF09`);
          return { online: false, detail: `\u8FDC\u7A0B\u5B9E\u4F8B\u672A\u54CD\u5E94\uFF08health ${health2}\uFF09` };
        }
        await ensureExternalRelayAsync(instance);
        const relayUp = !(await egressFor(instance)).relay || (await ssh(instance, buildRemotePortProbeCommand(instance.appVersion, proxyConfig(instance).remotePort), 2e4)).stdout.trim().endsWith("open");
        if (!relayUp) return { online: false, detail: `\u8FDC\u7A0B\u5B9E\u4F8B\u5728\u8DD1\uFF0C\u4F46\u51FA\u7F51\u8F6C\u53D1 :${proxyConfig(instance).remotePort} \u672A\u5EFA\u7ACB` };
        const r = rt(id);
        const probe2 = await withTempForward(instance, (temp) => probeThroughForward(temp)).catch(() => ({ ok: false, error: "\u4E34\u65F6\u8F6C\u53D1\u5931\u8D25" }));
        const version = probe2.ok ? probe2.version : void 0;
        noteLiveApp(id, version);
        const ui = await isListening(instance.localPort) ? `\uFF1B\u672C\u5730\u8F6C\u53D1 :${instance.localPort} \u4E5F\u5728\u542C` : "\uFF1B\u8F6C\u53D1\u7531\u684C\u9762\u5E94\u7528\u6301\u6709";
        if (r.state !== "online") setState(id, "online", version ? `OpenChamber ${version}\uFF08\u8FDC\u7AEF\u5B9E\u6D4B\uFF09` : `\u8FDC\u7A0B\u673A\u5668 HTTP \u5065\u5EB7${ui}`);
        return { online: true, version, detail: `\u8FDC\u7A0B\u5B9E\u4F8B\u5728\u7EBF${ui}` };
      }
      const probe = await probeThroughForward(instance);
      if (probe.ok) {
        const r = rt(id);
        noteLiveApp(id, probe.version);
        if (r.state !== "online") setState(id, "online", `OpenChamber ${probe.version}\uFF08\u5B9E\u6D4B\uFF09`);
        return { online: true, version: probe.version };
      }
      const health = await remoteHealth(instance);
      if (health === "200") {
        return {
          online: false,
          remote: true,
          detail: `\u8FDC\u7AEF\u5B9E\u4F8B\u5728\u7EBF\uFF08health 200\uFF09\uFF1B\u672C\u5730\u8F6C\u53D1 :${instance.localPort} \u672A\u8D77\u2014\u2014\u96A7\u9053\u53EF\u80FD\u7531\u684C\u9762\u7248\u6216\u53E6\u4E00\u4E2A\u8FDB\u7A0B\u6301\u6709`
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
      if (!instance) return { ok: false, detail: `\u6CA1\u6709\u8FD9\u4E2A\u5B9E\u4F8B\uFF1A${id}` };
      const r = await closeLanPort(instance, closeOpts?.sudoPassword);
      if (r.state === "needs-sudo") {
        return { ok: false, detail: r.reason ?? `\u6536\u56DE ${instance.instancePort}/tcp \u9700\u8981 sudo`, needsSudo: true, backend: r.firewall?.backend };
      }
      if (r.state === "failed") {
        return { ok: false, detail: r.reason ?? `\u6536\u56DE ${instance.instancePort}/tcp \u6CA1\u6210\u529F`, backend: r.firewall?.backend };
      }
      if (r.changed) pushLog(id, `\u9632\u706B\u5899\u89C4\u5219\u5DF2\u6536\u56DE\uFF1A${instance.instancePort}/tcp \u4E0D\u518D\u5BF9\u5C40\u57DF\u7F51\u653E\u884C`);
      return {
        ok: true,
        detail: r.reason ?? (r.changed ? `\u5DF2\u6536\u56DE ${instance.instancePort}/tcp\u2014\u2014\u5C40\u57DF\u7F51\u76F4\u8FDE\u7ACB\u5373\u65AD\uFF1B\u5B9E\u4F8B\u76D1\u542C\u8981\u91CD\u542F\uFF08down && up\uFF09\u624D\u56DE\u5230 127.0.0.1` : `${instance.instancePort}/tcp \u65E0\u4E8B\u53EF\u505A`),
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
        // 终审R5#16：enabled=false 是配置事实（CLI `set --enabled false` 的落点）——
        // 先于运行时状态判断，否则曾探测过的实例停用后仍显示在线/已停止、disabled 态不可达。
        state: instance.enabled === false ? "disabled" : r?.state ?? "unknown",
        detail: instance.enabled === false ? `\u5DF2\u505C\u7528\u2014\u2014\u4E0D\u81EA\u52A8\u63A2\u6D4B/\u6062\u590D\uFF08ocrc remote set ${instance.id} --enabled true \u91CD\u65B0\u542F\u7528\uFF09` : r?.detail,
        since: r?.since,
        url: instanceUrl(instance.localPort),
        tunnelOwner: externalTunnel ? "external" : "self",
        forwardPid: r?.forwardPid,
        forwardAttempts: r?.forwardAttempts,
        /** D7: who holds each leg, so "端口被占" has a name attached. */
        holders: describeHolders(instance.id, opts.home),
        engine: r?.engine ?? (instance.enginePath ? { path: instance.enginePath, version: instance.engineVersion ?? "" } : void 0),
        runtime: r?.runtimeVersion,
        /** pin 那棵树的实测版本；service 重启后内存表空了回退 store 的 pin。 */
        app: r?.appVersion ?? instance.appVersion,
        /** 正在跑的实例自报的版本（实测持久化在 store.observed，重启可见）。 */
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
        const detail = `\u8BFB\u8FDC\u7A0B\u673A\u5668\u914D\u7F6E\u5931\u8D25\uFF1A${cleanSshNoise(read.stderr || read.stdout).trim().split("\n").pop() ?? `exit ${read.code}`}`;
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
      const withNotes = (detail) => notes.length > 0 ? `${detail}\uFF1B${notes.join("\uFF1B")}` : detail;
      if (syncOpts.only !== void 0) {
        const only = syncOpts.only.filter(isSafeConfigRel);
        const covered = (rel) => only.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
        plan.files = plan.files.filter((rel) => rel === plan.basename || covered(rel));
      }
      const nothing = plan.files.length === 0 && plan.deletes.length === 0;
      if (nothing) {
        pushLog(id, "sync-config: \u65E0\u5DEE\u5F02\uFF0C\u672A\u5199\u8FDC\u7A0B\u673A\u5668");
        for (const note of notes) pushLog(id, note);
        return { ok: true, detail: withNotes("\u65E0\u5DEE\u5F02\uFF1A\u8FDC\u7A0B\u673A\u5668\u5DF2\u7ECF\u548C\u672C\u5730\u4E00\u81F4\uFF08\u672A\u5199\u4EFB\u4F55\u6587\u4EF6\uFF09") };
      }
      if (syncOpts.dryRun) {
        return {
          ok: true,
          detail: `\u8BD5\u8FD0\u884C\uFF1A\u5C06\u5199 ${plan.files.length} \u4E2A\u6587\u4EF6${plan.deletes.length ? `\u3001\u5220 ${plan.deletes.length} \u4E2A` : ""}${configDocNote(plan, local)}\uFF1B${plan.notes.join("\uFF1B")}`
        };
      }
      const staging = mkdtempSync(join12(tmpdir2(), "ocrc-cfgsync-"));
      try {
        const content = plan.merged && plan.configChanged ? renderConfig(plan.merged) : void 0;
        const staged = stageConfigFiles({
          sourceDir: local.dir,
          destDir: staging,
          files: plan.files,
          // 方案 A source map: source-mapped entries (skills) stage from their
          // localSource root, not from the config dir — which keeps zero links
          // and zero shadow copies.
          sources: syncEntrySources(),
          mergedConfig: content ? { basename: plan.basename, content } : void 0
        });
        if (staged.length === 0 && plan.deletes.length === 0) {
          pushLog(id, "sync-config: \u65E0\u5DEE\u5F02\uFF0C\u672A\u5199\u8FDC\u7A0B\u673A\u5668");
          return { ok: true, detail: "\u65E0\u5DEE\u5F02\uFF1A\u8FDC\u7A0B\u673A\u5668\u5DF2\u7ECF\u548C\u672C\u5730\u4E00\u81F4\uFF08\u672A\u5199\u4EFB\u4F55\u6587\u4EF6\uFF09" };
        }
        pushLog(id, `$ sync-config ${staged.join(" ")}${plan.deletes.length ? ` (delete ${plan.deletes.join(" ")})` : ""}`);
        const result = await pipeTarToSsh(instance, staging, buildConfigApplyScript(plan.deletes), 12e4);
        for (const line of result.stdout.split("\n")) if (line.trim()) pushLog(id, line.trim());
        if (result.code !== 0) {
          const detail2 = `sync-config \u5931\u8D25\uFF08exit ${result.code}\uFF09\uFF1A${cleanSshNoise(result.stderr || result.stdout).trim().split("\n").pop() ?? ""}`;
          pushLog(id, detail2);
          return { ok: false, detail: detail2 };
        }
        const written2 = result.stdout.split("\n").filter((l) => l.startsWith("new:") || l.startsWith("backup:")).length;
        const backedUp = result.stdout.split("\n").filter((l) => l.startsWith("backup:")).length;
        const deleted = result.stdout.split("\n").filter((l) => l.startsWith("deleted:")).length;
        const detail = withNotes(`\u540C\u6B65 ${written2} \u4E2A\u6587\u4EF6${backedUp ? `\uFF08${backedUp} \u4E2A\u65E7\u6587\u4EF6\u5DF2\u5148\u5907\u4EFD\uFF09` : ""}${deleted ? `\uFF0C\u5220 ${deleted} \u4E2A\uFF08\u5220\u524D\u4E5F\u5DF2\u5907\u4EFD\uFF09` : ""}${configDocNote(plan, local)}` + (plan.droppedManagedKeys.length ? `\uFF1B\u8DF3\u8FC7 ${plan.droppedManagedKeys.join("/")}\uFF08\u8FDC\u7A0B\u673A\u5668\u81EA\u5DF1\u7684\u63D2\u4EF6\u5C42\uFF09` : ""));
        pushLog(id, detail);
        for (const note of notes) pushLog(id, note);
        if (plan.secretsReplaced.length > 0) pushLog(id, `\u5BC6\u94A5\u6539\u5199\u4E3A {env:\u2026}\uFF1A${plan.secretsReplaced.map((s) => s.env).join(", ")}\uFF08\u503C\u4E0D\u843D\u8FDC\u7A0B\u673A\u5668\u6587\u4EF6\uFF09`);
        return { ok: true, detail };
      } finally {
        discardStaging(staging);
      }
    },
    async pullFiles(id, pullOpts = {}) {
      const instance = need(id);
      const paths = [...new Set((pullOpts.paths ?? []).filter(isSafeConfigRel))];
      if (paths.length === 0) return { ok: false, detail: "\u62C9\u53D6\u5217\u8868\u4E3A\u7A7A\uFF08\u6CA1\u6709\u53EF\u63A5\u53D7\u7684\u8DEF\u5F84\uFF09" };
      const sourceMapped = paths.filter((p) => syncEntryCovering(p)?.localSource !== void 0);
      if (sourceMapped.length > 0) {
        const detail2 = `\u6280\u80FD\u4EE5\u63A7\u5236\u7AEF\u4E3A\u6E90\u5934\uFF0C\u4EE5\u4E0B\u6761\u76EE\u4E0D\u62C9\u56DE\uFF1A${sourceMapped.join("\u3001")}\uFF08\u63A7\u5236\u7AEF\u5B9E\u4F53\u5728 ~/.agents/skills\uFF09\u2014\u2014\u6539\u63A7\u5236\u7AEF\u540E sync \u4E0B\u53D1`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      const read = await ssh(instance, buildPeerConfigReadScript(), 45e3);
      if (read.code !== 0) {
        const detail2 = `\u8BFB\u8FDC\u7A0B\u673A\u5668\u914D\u7F6E\u5931\u8D25\uFF1A${cleanSshNoise(read.stderr || read.stdout).trim().split("\n").pop() ?? `exit ${read.code}`}`;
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
        const detail2 = `\u4EE5\u4E0B\u8DEF\u5F84\u4E0D\u5728\u300C\u53EA\u5728\u8FDC\u7A0B\u673A\u5668/\u4E24\u8FB9\u4E0D\u540C\u300D\u91CC\uFF0C\u4E0D\u62C9\uFF1A${rejected.join("\u3001")}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      const fmt = (n) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;
      const res = await sshCaptureBinary(instance, buildPeerPullScript(paths, { dryRun: pullOpts.dryRun }), 18e4);
      if (res.code !== 0) {
        const detail2 = `\u62C9\u53D6\u5931\u8D25\uFF08exit ${res.code}\uFF09\uFF1A${parsePullFailures(cleanSshNoise(res.stderr || res.stdoutBuf.toString("utf-8")).trim())}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      let preamble;
      try {
        preamble = parsePullSize(res.stdoutBuf);
      } catch (err) {
        const detail2 = `\u62C9\u53D6\u5931\u8D25\uFF1A${err.message}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      if (preamble.bytes > MAX_PULL_BYTES) {
        const detail2 = `\u5F85\u62C9\u53D6 ${fmt(preamble.bytes)} \u8D85\u8FC7\u4E0A\u9650 512MB\uFF0C\u5DF2\u62D2\u7EDD\uFF08\u4E00\u6B21\u62C9\u5C11\u4E00\u70B9\uFF09`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2, bytes: preamble.bytes };
      }
      if (pullOpts.dryRun) {
        return {
          ok: true,
          bytes: preamble.bytes,
          detail: `\u8BD5\u8FD0\u884C\uFF1A\u5C06\u62C9 ${paths.length} \u6761\uFF0C\u7EA6 ${fmt(preamble.bytes)}\uFF1B\u88AB\u8986\u76D6\u7684\u672C\u673A\u6587\u4EF6\u5148\u5FEB\u7167\u5230 ~/.ocrc/pull-backup-<\u65F6\u95F4\u6233>/`
        };
      }
      let tarBuf;
      try {
        tarBuf = gunzipCapped(preamble.gzip);
      } catch (err) {
        const detail2 = `\u89E3\u5305\u5931\u8D25\uFF08\u635F\u574F\u6216\u8D85\u8FC7 512MB \u4E0A\u9650\uFF09\uFF1A${err.message}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      let extracted;
      try {
        extracted = extractConfigTar(tarBuf, paths);
      } catch (err) {
        const detail2 = `\u89E3\u6790\u8FDC\u7A0B\u673A\u5668 tar \u5931\u8D25\uFF1A${err.message}`;
        pushLog(id, detail2);
        return { ok: false, detail: detail2 };
      }
      if (ignore.patterns.length > 0) {
        const kept = extracted.files.filter((f) => !ignore.matcher(f.rel));
        const dropped = extracted.files.length - kept.length;
        if (dropped > 0) extracted.skipped.push({ name: `${dropped} \u4E2A\u88AB\u5FFD\u7565\u8868\u8FC7\u6EE4`, type: "ignored" });
        extracted.files = kept;
      }
      if (extracted.files.length === 0) {
        const detail2 = "\u8FDC\u7A0B\u673A\u5668\u6587\u4EF6\u5305\u91CC\u6CA1\u6709\u53EF\u843D\u5730\u7684\u6587\u4EF6\uFF08\u5168\u90E8\u88AB\u8303\u56F4/\u5B89\u5168\u6027\u8FC7\u6EE4\u62D2\u7EDD\uFF09";
        pushLog(id, detail2);
        return { ok: false, detail: detail2, skipped: extracted.skipped };
      }
      const ts = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
      const backupRoot = join12(opts.home ?? ocrcHome(), `pull-backup-${ts}`, instance.id);
      const backedUp = [];
      const pulled = [];
      for (const f of extracted.files) {
        const dest = join12(local.dir, f.rel);
        if (existsSync8(dest)) {
          const bak = join12(backupRoot, f.rel);
          mkdirSync10(dirname5(bak), { recursive: true });
          copyFileSync3(dest, bak);
          backedUp.push(f.rel);
        }
        mkdirSync10(dirname5(dest), { recursive: true });
        writeFileSync8(dest, f.content);
        pulled.push(f.rel);
      }
      const skippedNote = extracted.skipped.length > 0 ? `\uFF1B\u8DF3\u8FC7 ${extracted.skipped.length} \u4E2A\u975E\u666E\u901A\u6587\u4EF6/\u8D8A\u754C\u6761\u76EE` : "";
      const backupNote = backedUp.length > 0 ? `\uFF0C${backedUp.length} \u4E2A\u672C\u673A\u65E7\u4EF6\u5FEB\u7167\u5728 ${backupRoot}` : "";
      const detail = `\u62C9\u56DE ${pulled.length} \u4E2A\u6587\u4EF6\uFF08\u7EA6 ${fmt(preamble.bytes)}\uFF09${backupNote}${skippedNote}\u2014\u2014\u843D\u70B9\u5728\u914D\u7F6E\u76EE\u5F55\uFF0Ccommit \u540E\u6210\u4E3A\u6B63\u5F0F\u58F0\u660E`;
      pushLog(id, detail);
      return { ok: true, detail, bytes: preamble.bytes, pulled, backedUp, backupRoot: backedUp.length > 0 ? backupRoot : void 0, skipped: extracted.skipped };
    },
    /** sync-auth（显式同步，核验修正规格 §2）：**一个 ssh 程序内**完成
     *  绑定 → 读凭据 → 代际复验 → 提交 → 写后读回 → 代际再核。绑定失败在
     *  任何变更之前拒绝（远端程序不消费载荷，零 POST）；不重连重发；提交后
     *  回执丢失或提交时发生代际变化 → 「结果不能确认」（unknown），绝不声称
     *  零写或已回滚。auth.json 白名单合并写已退役出本流程（共享文件不作写
     *  目标）；停机实例一律 refused +「启动目标实例后再同步」。 */
    async syncAuth(id) {
      const instance = need(id);
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      if (!local.authPresent) {
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: [], detail: `\u672C\u673A\u6CA1\u6709 ${local.authPath}\u2014\u2014\u5148\u5728\u672C\u673A\u767B\u5F55 provider\uFF08opencode auth login\uFF09` };
      }
      const raw = readFileSync8(local.authPath);
      let doc;
      try {
        doc = JSON.parse(raw.toString("utf8"));
      } catch (err) {
        const detail2 = `\u63A7\u5236\u7AEF auth.json \u4E0D\u662F\u5408\u6CD5 JSON\uFF08${err.message}\uFF09\u2014\u2014\u96F6\u5199\u5165\u62D2\u7EDD\uFF1B\u5148\u4FEE\u597D\u672C\u673A\u6587\u4EF6\u518D\u540C\u6B65`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: [], detail: detail2 };
      }
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        const detail2 = "\u63A7\u5236\u7AEF auth.json \u9876\u5C42\u4E0D\u662F\u5BF9\u8C61\u2014\u2014\u96F6\u5199\u5165\u62D2\u7EDD";
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: [], detail: detail2 };
      }
      const entries = enginePushEntries(JSON.stringify(doc));
      if (entries.providers.length === 0) {
        const named = entries.skippedOauth.length ? `\uFF08\u8DF3\u8FC7 oauth \u7C7B\uFF1A${entries.skippedOauth.join("\u3001")}\uFF09` : "";
        const detail2 = `\u63A7\u5236\u7AEF\u6CA1\u6709\u53EF\u63A8\u9001\u7684 api \u51ED\u636E${named}\u2014\u2014\u96F6\u5199\u5165\u62D2\u7EDD\uFF08oauth \u51ED\u636E\u4E0D\u5728\u540C\u6B65\u9762\uFF09`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const pushedFp = {};
      for (const p of entries.providers) pushedFp[p.id] = fp12(p.key);
      const total = entries.providers.length;
      const skippedNote = entries.skippedOauth.length ? `\uFF1B\u8DF3\u8FC7 oauth \u7C7B\uFF1A${entries.skippedOauth.join("\u3001")}` : "";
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
        const detail2 = `\u51ED\u636E\u7ED3\u679C\u4E0D\u80FD\u786E\u8BA4\uFF1A\u8FDE\u63A5\u5F02\u5E38\uFF08${err.message}\uFF09\u2014\u2014\u63D0\u4EA4\u7ED3\u679C\u672A\u77E5\uFF0C\u91CD\u8DD1 sync-auth \u6536\u53E3`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const view = parseAuthSyncRun(reply.stdout);
      if (reply.code !== 0 || !view.runDone) {
        const why = reply.code === 0 ? "\u8FDC\u7AEF\u7A0B\u5E8F\u672A\u5B8C\u6210\uFF08\u65E0 RUN_DONE\uFF09" : `\u8FDE\u63A5\u4E2D\u65AD\uFF08exit ${reply.code ?? "?"}\uFF09`;
        const detail2 = `\u51ED\u636E\u7ED3\u679C\u4E0D\u80FD\u786E\u8BA4\uFF1A${why}\u2014\u2014\u63D0\u4EA4\u7ED3\u679C\u672A\u77E5\uFF0C\u91CD\u8DD1 sync-auth \u6536\u53E3`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const bind = judgeBindConsistent(view, instance);
      if (!bind.ok) {
        const detail2 = `\u51ED\u636E\u672A\u540C\u6B65\uFF1A\u76EE\u6807\u7ED1\u5B9A\u5931\u8D25\uFF08${bind.reason}\uFF09\u2014\u2014\u542F\u52A8\u76EE\u6807\u5B9E\u4F8B\u540E\u518D\u540C\u6B65\uFF1B\u672C\u6B21\u672A\u63D0\u4EA4\u4EFB\u4F55\u51ED\u636E`;
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      if (view.engine === "no-password") {
        const detail2 = "\u51ED\u636E\u672A\u540C\u6B65\uFF1A\u5F15\u64CE\u5728\u8DD1\u4F46\u53D6\u4E0D\u5230\u5B83\u7684 API \u5BC6\u7801\uFF08\u5916\u90E8\u5B9E\u4F8B\uFF09\u2014\u2014\u5F15\u64CE\u51ED\u636E\u65E0\u6CD5\u5199\u5165\uFF0C\u7ED1\u5B9A\u4E0D\u53EF\u8BC1\u5B9E";
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "refused", effective: [], failed: [], pending: [], skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      if (view.gen?.pre === false || view.gen?.pre === void 0) {
        const detail2 = "\u51ED\u636E\u7ED3\u679C\u4E0D\u80FD\u786E\u8BA4\uFF1A\u63D0\u4EA4\u524D\u4EE3\u9645\u590D\u9A8C\u672A\u901A\u8FC7\u2014\u2014\u63D0\u4EA4\u672A\u53D1\u751F\u6216\u7ED3\u679C\u672A\u77E5\uFF0C\u91CD\u8DD1 sync-auth \u6536\u53E3";
        pushLog(id, `sync-auth: ${detail2}`);
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: entries.providers.map((p) => p.id), skippedOauth: entries.skippedOauth, detail: detail2 };
      }
      const controlFp = {};
      try {
        for (const p of enginePushEntries(readFileSync8(local.authPath, "utf8")).providers) controlFp[p.id] = fp12(p.key);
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
          detail = `\u51ED\u636E\u5DF2\u9A8C\u8BC1 ${c.effective.length}/${total}\uFF08\u7ED1\u5B9A\u540C\u4E00\u5B9E\u4F8B\u540C\u4EE3\u9645\u63D0\u4EA4\uFF09\uFF1B${c.notes.length ? `${c.notes.join("\uFF1B")}\uFF1B` : ""}\u6307\u7EB9\u590D\u6838\u4E00\u81F4${skippedNote}`;
          break;
        case "partial":
          detail = `\u51ED\u636E\u90E8\u5206\u751F\u6548 ${c.effective.length}/${total}\uFF1B${[...c.notes].join("\uFF1B")}${skippedNote}`;
          break;
        case "unknown":
          detail = `\u51ED\u636E\u72B6\u6001\u4E0D\u80FD\u786E\u8BA4\uFF1A${[...c.notes].join("\uFF1B") || "\u8BFB\u56DE\u8BC1\u636E\u4E0D\u53EF\u7528"}\u2014\u2014\u91CD\u8DD1 sync-auth \u590D\u6838${skippedNote}`;
          break;
        default:
          detail = `\u51ED\u636E\u672A\u540C\u6B65\uFF1A${c.notes.join("\uFF1B") || "\u5F15\u64CE\u4FA7\u672A\u786E\u8BA4"}${skippedNote}`;
      }
      pushLog(id, `sync-auth: ${detail}`);
      const ok = c.credentialState === "verified";
      return { ok, credentialState: c.credentialState, effective: c.effective, failed: c.failed, pending: c.pending, skippedOauth: entries.skippedOauth, detail, pushedFp };
    },
    /** verify-auth（只读复核，核验修正规格 §2）：**永远只读**——无推送、无
     *  文件写、无自动重试、无补推路径。入口先解析控制端期望：无效源端配置
     *  → refused，零 SSH、零引擎请求、零写。通过后走**同一个绑定运行程序**
     *  （mode=verify：绑定 + 凭据读回 + 定义面只读端点），绑定裁决由远端内嵌
     *  判定器与控制端同源判定器交叉核验；缺项/歧义/解析失败/换进程一律不
     *  触发任何写。 */
    async verifyAuth(id, vopts = {}) {
      const instance = need(id);
      const local = readLocalConfig({ dir: opts.localConfigDir, authPath: opts.localAuthPath });
      const expectation = extractProviderExpectation(local);
      const controlFp = {};
      let controlProviders = [];
      if (local.authPresent) {
        try {
          controlProviders = enginePushEntries(readFileSync8(local.authPath, "utf8")).providers;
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
        return refused(`verify-auth\uFF1A${expectation.refusedReason ?? "\u63A7\u5236\u7AEF\u671F\u671B\u4E0D\u53EF\u516C\u5F0F\u5316"}\u2014\u2014\u96F6 SSH\u3001\u96F6\u5F15\u64CE\u8BF7\u6C42\u3001\u96F6\u5199`, { state: "refused", checks: [], detail: expectation.refusedReason ?? "\u5B9A\u4E49\u9762\u671F\u671B\u4E0D\u53EF\u516C\u5F0F\u5316" });
      }
      if (total === 0) {
        return refused("verify-auth\uFF1A\u6CA1\u6709\u53EF\u6838\u5BF9\u7684\u51ED\u636E\u57FA\u51C6\uFF08\u9996\u8FDE\u6CA1\u6709\u63A8\u9001\u3001\u63A7\u5236\u7AEF\u4E5F\u6CA1\u6709 api \u51ED\u636E\uFF09\u2014\u2014\u96F6 SSH\u3001\u96F6\u5F15\u64CE\u8BF7\u6C42\u3001\u96F6\u5199", providerSkipped("\u51ED\u636E\u57FA\u51C6\u7F3A\u5931\u2014\u2014\u5B9A\u4E49\u9762\u672A\u6838\u9A8C"));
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
        const detail2 = `\u8FDE\u63A5\u8FDC\u7A0B\u673A\u5668\u5931\u8D25\uFF08${err.message}\uFF09\u2014\u2014\u8BFB\u56DE\u4E0D\u80FD\u786E\u8BA4`;
        pushLog(id, `verify-auth: ${detail2}`);
        rt(id).lastCred = { state: "unknown", at: Date.now() };
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail: detail2, provider: providerSkipped("\u8BFB\u56DE\u4E2D\u65AD\u2014\u2014\u5B9A\u4E49\u9762\u672A\u6838\u9A8C") };
      }
      const view = parseAuthSyncRun(reply.stdout);
      if (reply.code !== 0 || !view.runDone) {
        const detail2 = `\u8FDC\u7AEF\u7A0B\u5E8F\u672A\u5B8C\u6210\uFF08${reply.code === 0 ? "\u65E0 RUN_DONE" : `exit ${reply.code ?? "?"}`}\uFF09\u2014\u2014\u8BFB\u56DE\u4E0D\u80FD\u786E\u8BA4`;
        pushLog(id, `verify-auth: ${detail2}`);
        rt(id).lastCred = { state: "unknown", at: Date.now() };
        return { ok: false, credentialState: "unknown", effective: [], failed: [], pending: Object.keys(pushedFp), skippedOauth: [], detail: detail2, provider: providerSkipped("\u8BFB\u56DE\u4E2D\u65AD\u2014\u2014\u5B9A\u4E49\u9762\u672A\u6838\u9A8C") };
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
        provider = providerSkipped(`\u76EE\u6807\u7ED1\u5B9A\u5931\u8D25\uFF08${bind.reason}\uFF09\u2014\u2014\u5B9A\u4E49\u9762\u672A\u6838\u9A8C`);
      } else if (view.engine !== "running") {
        provider = providerSkipped(view.engine === "no-password" ? "\u5F15\u64CE\u5728\u8DD1\u4F46\u53D6\u4E0D\u5230\u5B83\u7684 API \u5BC6\u7801\uFF08\u5916\u90E8\u5B9E\u4F8B\uFF09\u2014\u2014\u5B9A\u4E49\u9762\u672A\u6838\u9A8C" : "\u5F15\u64CE\u72B6\u6001\u4E0D\u53EF\u7528\u2014\u2014\u5B9A\u4E49\u9762\u672A\u6838\u9A8C");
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
          detail = `\u51ED\u636E\u5DF2\u9A8C\u8BC1 ${c.effective.length}/${total}\uFF08\u7ED1\u5B9A\u540C\u4E00\u5B9E\u4F8B\u540C\u4EE3\u9645\u53EA\u8BFB\u590D\u6838\uFF09${c.notes.length ? `\uFF1B${c.notes.join("\uFF1B")}` : ""}`;
          break;
        case "partial":
          detail = `\u51ED\u636E\u90E8\u5206\u751F\u6548 ${c.effective.length}/${total}\uFF1B${[...c.notes].join("\uFF1B")}`;
          break;
        case "refused":
          detail = `\u51ED\u636E\u672A\u540C\u6B65\uFF1A${c.notes.join("\uFF1B") || "\u7ED1\u5B9A\u5931\u8D25"}`;
          break;
        default:
          detail = `\u51ED\u636E\u72B6\u6001\u4E0D\u80FD\u786E\u8BA4\uFF1A${c.notes.join("\uFF1B") || "\u8BFB\u56DE\u8BC1\u636E\u4E0D\u53EF\u7528"}`;
      }
      pushLog(id, `verify-auth: ${detail}\uFF1B\u5B9A\u4E49\u9762 ${provider.state}`);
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
    ensureAll() {
      for (const instance of opts.store.list()) {
        if (!instance.enabled) {
          setState(instance.id, "disabled");
          continue;
        }
        if (instance.restoreOnStart === false) {
          pushLog(instance.id, "restoreOnStart \u5173\uFF1A\u4E0D\u81EA\u52A8\u62C9\u8D77\uFF08R10 \u5F00\u5173 \u2461\uFF09");
          continue;
        }
        void manager.up(instance.id).catch((err) => {
          setState(instance.id, "error", `\u81EA\u6062\u590D\u5931\u8D25\uFF1A${err.message}`);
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
          setState(instance.id, "error", `\u51B7\u63A2\u6D4B\u5931\u8D25\uFF1A${err.message}`);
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
  return manager;
}

// ../../src/remote-instance/index.ts
init_components();
init_remote_instance_push();

// src/service/main.ts
init_paths();

// src/service/remote-instance-ops.ts
import { randomUUID } from "node:crypto";
import net3 from "node:net";
import { basename as basename2 } from "node:path";
init_paths();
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
    return `\u767B\u5F55\u65B9\u5F0F\u4E0D\u5408\u6CD5\uFF1A${String(auth)}\uFF08\u53EA\u63A5\u53D7 key / password\uFF09`;
  }
  const egress = payload?.egress;
  if (egress !== void 0 && egress !== null && egress !== "auto" && egress !== "relay" && egress !== "direct") {
    return `\u8054\u7F51\u65B9\u5F0F\u4E0D\u5408\u6CD5\uFF1A${String(egress)}\uFF08\u53EA\u63A5\u53D7 auto / relay / direct\uFF09`;
  }
  const provision = payload?.provision;
  if (provision !== void 0 && provision !== null && provision !== "push" && provision !== "reuse") {
    return `\u5B89\u88C5\u65B9\u5F0F\u4E0D\u5408\u6CD5\uFF1A${String(provision)}\uFF08\u53EA\u63A5\u53D7 push / reuse\uFF09`;
  }
  const bind = payload?.bind;
  if (bind !== void 0 && bind !== null && bind !== "loopback" && bind !== "lan") {
    return `\u8BBF\u95EE\u8303\u56F4\u4E0D\u5408\u6CD5\uFF1A${String(bind)}\uFF08\u53EA\u63A5\u53D7 loopback / lan\uFF09`;
  }
  const keyPath = payload?.sshKeyPath;
  if (keyPath !== void 0 && keyPath !== null && typeof keyPath !== "string") {
    return "\u5BC6\u94A5\u8DEF\u5F84\u4E0D\u5408\u6CD5\uFF1A\u9700\u8981\u5B57\u7B26\u4E32\uFF08\u7A7A\u4E32 = \u6062\u590D\u9ED8\u8BA4\u8EAB\u4EFD\uFF09";
  }
  const alias = payload?.sshAlias;
  if (alias !== void 0 && alias !== null && typeof alias !== "string") {
    return "ssh \u522B\u540D\u4E0D\u5408\u6CD5\uFF1A\u9700\u8981\u5B57\u7B26\u4E32\uFF08\u7A7A\u4E32 = \u6062\u590D\u9ED8\u8BA4\u8EAB\u4EFD\uFF09";
  }
  return void 0;
}
function verifyUnavailable(message) {
  return {
    ok: false,
    credentialState: "unknown",
    effective: [],
    failed: [],
    pending: [],
    skippedOauth: [],
    detail: `\u542F\u52A8\u540E\u7684\u53EA\u8BFB\u6838\u9A8C\u672A\u5B8C\u6210\uFF1A${message}\u2014\u2014\u7A0D\u540E\u53EF\u91CD\u8DD1 verify-auth`,
    provider: { state: "unknown", checks: [], detail: "\u8BC1\u636E\u4E0D\u53EF\u5F97\u2014\u2014\u7A0D\u540E\u91CD\u8DD1 verify-auth" }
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
  sshIdentities = () => enumerateSshIdentities(ocrcHome())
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
  const start = (fn, instanceId) => {
    prune();
    const jobId = randomUUID();
    const job = { state: "running", startedAt: Date.now(), instanceId };
    jobs.set(jobId, job);
    void fn().then((result) => {
      job.state = "done";
      job.result = result;
    }).catch((err) => {
      job.state = "error";
      job.error = err.message;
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
          if (!body?.host || typeof body.host !== "string") return { status: 400, body: { error: "\u9700\u8981\u4E3B\u673A\u5730\u5740" } };
          for (const [key, value] of [["port", body.port], ["instancePort", body.instancePort], ["localPort", body.localPort]]) {
            if (value != null && (!Number.isFinite(value) || value < 1 || value > 65535)) {
              return { status: 400, body: { error: `${key} \u4E0D\u662F\u5408\u6CD5\u7AEF\u53E3` } };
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
          if (!updated) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return { status: 200, body: { instance: { ...redactInstance(updated), status: statusFor(updated.id) ?? null } } };
        }
        case "delete": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          await manager.down(op.id).catch(() => {
          });
          store.remove(op.id);
          return { status: 200, body: { ok: true } };
        }
        case "plan": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          if (inst.enabled === false) return { status: 409, body: { error: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${op.id} --enabled true \u542F\u7528\uFF0C\u518D\u68C0\u67E5` } };
          return start(() => manager.plan(op.id), op.id);
        }
        case "apply": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          if (inst.enabled === false) return { status: 409, body: { error: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${op.id} --enabled true \u542F\u7528\uFF0C\u518D\u5B89\u88C5` } };
          if (op.payload?.confirm !== true) {
            return { status: 409, body: { error: "\u5199\u8FDC\u7A0B\u673A\u5668\u9700\u8981\u4E00\u6B21\u663E\u5F0F\u786E\u8BA4\uFF08confirm:true\uFF09", dryRun: true } };
          }
          return start(() => manager.apply(op.id, { force: op.payload?.force === true }));
        }
        case "upgrade": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          if (inst.enabled === false) return { status: 409, body: { error: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${op.id} --enabled true \u542F\u7528\uFF0C\u518D\u5347\u7EA7` } };
          const to = typeof op.payload?.to === "string" ? op.payload.to.trim() : "";
          if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
            return { status: 400, body: { error: `to \u4E0D\u5408\u6CD5\uFF1A${to}\uFF08\u8981 x.y.z\uFF09` } };
          }
          return start(() => manager.upgrade(op.id, {
            ...to ? { to } : {},
            ...op.payload?.keepOld === true ? { keepOld: true } : {}
          }), op.id);
        }
        case "up": {
          const inst = store.get(op.id);
          if (!inst) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          if (inst.enabled === false) return { status: 409, body: { error: `\u5B9E\u4F8B\u5DF2\u505C\u7528\u2014\u2014\u5148\u8FD0\u884C ocrc remote set ${op.id} --enabled true \u542F\u7528\uFF0C\u518D\u542F\u52A8` } };
          return start(async () => {
            const up = await manager.up(op.id, op.payload?.confirm === true ? { yes: true } : {});
            if (up.needsConsent === true || up.ok === false) return up;
            try {
              const verify = await manager.verifyAuth(op.id);
              return { ...up, verify };
            } catch (err) {
              return { ...up, verify: verifyUnavailable(err.message) };
            }
          }, op.id);
        }
        case "down":
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return start(() => manager.down(op.id), op.id);
        case "probe":
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return start(() => manager.probe(op.id), op.id);
        case "status": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          const status = statusFor(op.id);
          if (!status) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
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
                  detail: live.version ? `OpenChamber ${live.version}\uFF08\u5B9E\u6D4B\uFF09` : live.detail ?? status.detail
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
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          const lines = manager.logs(op.id);
          const tail = Number(op.tail ?? 100);
          return { status: 200, body: { lines: Number.isFinite(tail) && tail > 0 ? lines.slice(-tail) : lines } };
        }
        case "peerlog": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return start(() => manager.peerLogs(op.id, { lines: op.lines }), op.id);
        }
        case "url": {
          const instance = store.get(op.id);
          if (!instance) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return {
            status: 200,
            body: { url: `http://127.0.0.1:${instance.localPort}`, online: manager.status(op.id)?.state === "online" }
          };
        }
        case "pairlink": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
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
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return start(() => manager.lanInfo(op.id), op.id);
        }
        case "lanclose": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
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
              // add 表单的默认 pin 走同一条推导链（跟随控制机自己的引擎），
              // 不再是会过期的写死常量——面板与 CLI 的默认值得一致。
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
          if (!instance) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          if (!instance.uiPassword) return { status: 404, body: { error: "\u8FD9\u53F0\u670D\u52A1\u5668\u6CA1\u6709\u754C\u9762\u5BC6\u7801" } };
          return { status: 200, body: { uiPassword: instance.uiPassword, url: `http://127.0.0.1:${instance.localPort}` } };
        }
        case "configdiff": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return start(() => manager.configDiff(op.id), op.id);
        }
        case "syncconfig": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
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
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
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
          if (!instance) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          const pattern = op.payload?.pattern;
          if (typeof pattern !== "string" || !pattern.trim() || pattern.length > 256) {
            return { status: 400, body: { error: "pattern \u5FC5\u987B\u662F 1\u2013256 \u5B57\u7B26" } };
          }
          const current = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS];
          const next = op.op === "ignoreadd" ? sanitizeIgnorePaths([...current, pattern.trim()]) : current.filter((p) => p !== pattern.trim());
          store.update(op.id, { ignorePaths: next });
          return { status: 200, body: { ignorePaths: next } };
        }
        case "syncauth": {
          if (!store.get(op.id)) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return start(() => manager.syncAuth(op.id), op.id);
        }
        case "job": {
          const job = jobs.get(op.jobId);
          if (!job) return { status: 404, body: { error: "\u6CA1\u6709\u8FD9\u53F0\u670D\u52A1\u5668" } };
          return {
            status: 200,
            body: {
              job: { state: job.state, result: job.result, error: job.error, startedAt: job.startedAt },
              // The operation console stream: the instance's control-side log while
              // the job runs (and once more on the final poll). This is the same
              // log `op:logs` serves — milestones the manager itself wrote, never
              // raw ssh output.
              logTail: job.instanceId ? manager.logs(job.instanceId).slice(-120) : void 0
            }
          };
        }
        case "sshidentities": {
          const list = sshIdentities();
          const recent = [...new Set(store.list().map((i) => (i.sshKeyPath ?? "").trim()).filter(Boolean))].filter((p) => !list.candidates.some((c) => c.value === p)).map((p) => ({ kind: "key", value: p, label: `${basename2(p)}\uFF08\u6700\u8FD1\u4F7F\u7528\uFF09` }));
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

// src/service/main.ts
var PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT ?? 0);
var TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
var remoteInstances = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false });
var remoteManager = createRemoteInstanceManager({ store: remoteInstances, tunnelOwner: "external" });
var remoteOps = createRemoteInstanceOps({ store: remoteInstances, manager: remoteManager });
function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { "content-type": "application/json", "content-length": buf.length });
  res.end(buf);
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
}
var server = http2.createServer(async (req, res) => {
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
