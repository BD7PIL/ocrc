# ARCHITECTURE — the remote openchamber instance

> The code is the source of truth. This repository does one thing: **install the
> whole of openchamber onto a remote Linux machine, start it, pair it into the
> desktop app, and keep config and credentials in sync.** The product boundary
> is in [PRODUCT.md](PRODUCT.md), operations in [OPS.md](OPS.md). The former
> cockpit generation (Telegram/Web channels, workflows, schedules, skills,
> engine-level remote hosts) was removed; see [AGENTS.md](../AGENTS.md).

## 1. Topology (one sentence)

The **control side** is the machine running the openchamber desktop app
(Win/Mac); the **controlled side** is the openchamber instance we install there
(Linux). The control side does three things only: **install** (push runtime +
pinned opencode + the app), **connect** (forward legs / egress relay), and
**pair** (hand the one-time link to upstream). The peer's openchamber serves
its own UI and its own sessions — we do not change a line of it.

```
Control side (Win/Mac)                              Controlled side (Linux x86_64)
┌──────────────────────────────┐                  ┌──────────────────────────────┐
│ openchamber desktop app       │                  │ openchamber (we installed)    │
│  ├─ panel iframe: extensions/ocrc/panel          │  ├─ UI :2610 (loopback)       │
│  ├─ status iframe: …/status   │   ssh -L/-R      │  ├─ opencode v2 (pin 2.0.32)  │
│  └─ service process: …/service│◄────────────────►│  └─ ~/.ocrc/remote/…           │
│       (the only thing that runs ssh on the host) │                                │
│  ~/.ocrc/remote-instances.json│                  │                                │
└──────────────────────────────┘                  └──────────────────────────────┘
         │                                                      ▲
         └── egress relay (when the peer has no internet): local :4711 ── ssh -R ──► peer :2711 ──► engine's HTTPS_PROXY
```

## 2. The extension's three slots, and why the service must exist

openchamber's guest model gives an extension three slots; we use all of them:

| Slot | Entry | What it does |
| --- | --- | --- |
| `panel` | `extensions/ocrc/panel/` | Server list: add / review and install / start / pair / config sync / logs / UI password |
| `statusSection` | `extensions/ocrc/status/` | Read-only right rail, one line per machine (state · version · direct or relayed through this machine) |
| `service` | `extensions/ocrc/service/` | Long-lived process spawned on the host; **the only place allowed to execute `ssh`** (`permissions.exec: ["ssh"]`) |

iframes run inside `sandbox="allow-scripts"` — they cannot start processes or
run ssh, so "drawing the UI" and "doing the work" must be separate. Panel and
status rail both reach the service through `host.serviceRequest(...)`.

**The service has exactly two routes** (`extensions/ocrc/src/service/main.ts`):

- `GET /health` — required by the host contract (200 within 15 seconds)
- `POST /remote-instance` — every operation (see below)

`extensions/ocrc/src/service/remote-instance-ops.ts` is the op layer:
closed-set field validation, long operations become jobs + polling, password
redaction. Op list (summary, not exhaustive — the closed union lives in
`remote-instance-ops.ts`): `list / add / patch / delete / plan / apply /
upgrade / up / down / probe / status / logs / peerlog / url / pairlink /
laninfo / lanclose / sshidentities / defaults / uipassword / configdiff /
syncconfig / pullfiles / ignoreadd / ignoreremove / syncauth / extlist / extsync /
prefsinfo / prefssync / job`.

## 3. The CLI-side modules (`src/`, 28 files, zero runtime dependencies)

| Module | Responsibility |
| --- | --- |
| `core/remote-instance.ts` | Domain model + arg builders: id, paths, forward args, relay args, engine v2 gate, terminal-probe parsing, redaction |
| `core/remote-instance-bridge.ts` | **Manager**: start/stop instance, forward legs, egress relay, reconcile (restarts the instance when policy changed), plan/apply/upgrade, logs |
| `core/remote-instance-push.ts` | Artifact push: both app-pack tiers (`legacy-glibc217` / `modern`), runtime, pinned engine; offline (peer never touches the network) |
| `core/remote-instance-proxy.ts` | Control-side egress relay (CONNECT proxy + logging); the peer engine reaches it over `-R` |
| `core/remote-instances.ts` | Instance record store (`~/.ocrc/remote-instances.json`, 100ms debounce + tmp/rename, 0600) |
| `core/instance-config.ts` | Read the peer's `~/.config/opencode` layers, diff, deep merge, explicit deletes, credential push (ssh stdin → 0600) |
| `core/config-merge.ts` | One merge engine: panel-scope leaves override, peer-only keys survive, literal keys swap to `{env:…}` |
| `core/openchamber-extensions.ts` | Read the control side's openchamber extension registry, parse remote guests, compare states, build the guest API / tar-push scripts |
| `core/openchamber-prefs.ts` | Settings blacklist + merge, preferences field merge, carry plan, B1/B2 remote scripts |
| `core/forward-ownership.ts` | Each forward leg writes a marker (pid/role/port); checked before starting a leg (reuse live, clean dead) |
| `core/ssh-askpass.ts` | Password files: askpass helper (no secrets in the script, values via env), POSIX 0700 / Windows variants |
| `core/remote-common.ts` | Shared small parts: glibc parsing, retry backoff, ssh options (EL7-compatible) |
| `core/bin-cache.ts` | Artifact cache: cache → bundle → registry; digest mismatch errors, missing digest is ignored |
| `utils/{paths,logger,secret,jsonc}.ts` | `~/.ocrc` paths, logging, random passwords, JSONC parsing |
| `cli/remote.ts` | `ocrc remote …`: the headless equivalent of everything above |
| `remote-instance/index.ts` | Explicit library boundary (service and CLI share one implementation) |

## 4. Install and start (what one `up` does)

1. **Probe**: one ssh round-trip gets uname/glibc/HOME, whether a runtime
   exists, whether an opencode satisfying the v2 gate exists, and whether the
   instance port is free.
2. **Egress verdict**: the peer fetches `https://models.dev/api.json` (the
   address openchamber itself uses for the provider catalogue). An
   address-family-aware chain: `curl -4` → `curl -6` → `wget` → the Node we
   pushed; every attempt is wrapped in `timeout 5` (curl's `--max-time`
   cannot interrupt a blocked `getaddrinfo`). Verdict: `direct | dns-only |
   none | unknown` — **only `direct` goes direct**; everything else is relayed
   through the control side (`unknown` is relayed conservatively and the card
   says the probe could not decide).
3. **Push** (`push` mode): runtime tarball, one of the two app packs, the
   pinned opencode — all over ssh stdin; the peer never touches the network.
   `reuse` mode pushes not a single byte: only checks + pins the engine, and
   fails explicitly when something is missing.
4. **Start the instance**: `serve --port <instance-port>` on the loopback; env
   follows the verdict from step 2 (relay mode injects
   `HTTPS_PROXY=http://127.0.0.1:2711`).
5. **Forward**: control-side `-L <local-port> → peer instance port` (the UI
   leg is held by the desktop shell) + `-R` when needed (the egress relay
   leg). Every leg leaves a marker under `~/.ocrc/forwards/`; `status` reports
   the holder.
6. **Liveness**: the instance self-reports version and engine compatibility
   (`major=2` and `>= 2.0.20`); anything else is an error state.

**Reconcile**: if `up` finds the instance running with an env that no longer
matches the current policy (e.g. the policy flipped from relay to direct), the
instance is restarted — "online but without egress" is not an allowed state.

## 5. State and files

| Location | Contents |
| --- | --- |
| `~/.ocrc/remote-instances.json` | Instance records (0600; contains our generated UI password; never echoed by the API) |
| `~/.ocrc/bin-cache/` | Artifact cache (app packs / engine / runtime) |
| `~/.ocrc/forwards/` | Forward-holder markers |
| `~/.ocrc/remote-relay.log` / `remote-forward.log` | Relay and forward logs (the panel's Logs card reads them) |
| Peer `~/.ocrc/remote/` | Runtime, pinned engine, app tree, `instance.log` (untouched when the record is removed) |
| Peer `~/.config/opencode/` | The config the engine actually reads; we push diffs only, old files get `.ocrc-bak` |

## 6. CI and artifacts

| File | Display name | Purpose | Trigger | Artifacts / consumers |
| --- | --- | --- | --- | --- |
| `ci.yml` | CI | lint · both test lines · release-gate logic · extension typecheck/test/build · dist consistency and guest/style gates | push / PR → main | No writes; the release gate cites it by the App in `policy.baseline.ci_app_id` and reconciles against the same push run's test jobs |
| `release-request.yml` | release-request | The only release entry: tag-push coarse filter + read-only strict validation | push tag `vX.Y.Z` / `ocrc-guard-smoke-*` (no dispatch) | No writes; triggers `release.yml` via `workflow_run` |
| `release.yml` | release | Unified release: read-only gate → credential-free rebuild → npm publish → `vX.Y.Z` Release (fixed zip) → mirror the `ocrc` branch → `ocrc-latest` channel → public read-back | `workflow_run: [release-request]` completed | npm `@bd7pil/ocrc`, GitHub Release, `refs/heads/ocrc`; consumers = install users (git self-update / pinned zip) |
| `engine-pin.yml` | engine-pin | Follows upstream `MINIMUM_OPENCODE_VERSION`; rewrites `OCRC_V2_PIN` when crossed, otherwise produces an offline bundle | daily 03:17 UTC + manual | repo variable `OCRC_V2_PIN` (the CI line's pin); artifact `ocrc-offline-bundle-*` (7 days) → `bin-cache` (`OCRC_BUNDLE_DIR`) |
| `app-pack.yml` | app-pack | Builds both Linux x64 app packs daily, publishes `ocrc-openchamber-pack-<ver>` | daily 04:23 UTC + manual | release `ocrc-openchamber-pack-<ver>` (7 core assets) → `app-pack-registry` channel-latest + `DEFAULT_APP_VERSION` fallback; keeps 30 runs / pack releases 90 days (pinned versions exempt) |

Note: the release-gate test file keeps its `tests/release/ocrc-release.test.mjs`
name — `scripts/preflight.mjs`, `.github/workflows/ci.yml` and `AGENTS.md` pin
that path; renaming it would be a chain of changes for no benefit.

Unified-release constraints: one stable version = the same main-CI-passed
source (S) + the same `vX.Y.Z` tag + one pipeline delivering npm and the
extension (same version). Trusted scripts/policy come from the default-branch
SHA frozen when the run triggered (D); product content always comes from the
explicit S; real npm provenance requires D==S; a fixed asset that is
"same version, different bytes" is a stop condition — only identical bytes may
skip, missing assets are re-filled at their original digest. The policy file
`.github/ocrc-release-policy.json` (the `production` / `smoke` switches) stays
closed until identity and the baseline commit are configured; upstream input
cannot open it. The extension no longer ships separate `ocrc-<ver>` tags — the
fixed ZIP rides the same-name `vX.Y.Z` Release (the legacy per-extension tags
were removed from the remote on 2026-12-26).

The engine pin is two lines that never touch: **the CI line** = the GitHub
Actions repo variable `OCRC_V2_PIN` (exists only in Actions; `engine-pin.yml`
follows upstream MIN and rewrites it); **the runtime line** = the controlled
side's `<OCRC_HOME>/bin-cache/manifest.json` (no in-repo producer) > the
same-named env var `OCRC_V2_PIN` > dynamic following
(`src/core/bin-cache.ts` resolveV2Pin). The controlled side **never
self-updates** — the version source is the control side (we pin, it installs).

## 7. Deliberate choices (do not "fix" them in passing)

- **`StrictHostKeyChecking=accept-new`, not `no`:** every ssh we spawn records
  the host key on first connect (trust on first use) and hard-fails on any
  later key change; the error message names the fix
  (`ssh-keygen -R <host>`) so a re-imaged host is recoverable, and an explicit
  known_hosts pinning option exists for pre-seeded trust. The older `no`
  posture was a real EL7/OpenSSH 7.4 limitation at the time; `accept-new` is
  supported there and is the standing contract.
- **If ssh dies, everything it started dies with it:** the instance and the
  forward legs share one ssh lifecycle — anti-staleness, anti-drift.
- **Egress is a probe result, not a setting:** `auto` is the default;
  `relay`/`direct` are forced overrides; the reason is written on the card,
  never guessed.
- **The controlled side is zero-network:** no fetch commands may appear in any
  remote script — `ocrc remote offline-proof` is the structural assertion, and
  `trace-check` reads the strace verdict.
- **Passwords land at 0600 and are never echoed:** the API only exposes the
  `hasSshPassword` / `hasUiPassword` booleans; `redactInstance` is the only
  exit path.
- **The panel does not paint its own theme:** controls use the host kit,
  colors use host tokens (`shared/guest.css` keeps layout only).
- **Pairing cannot be opened by the panel:** the host only lets `open-url`
  through for http(s), so an `openchamber://` deep link is always refused —
  hence "copy the link → paste into the app's server list (Import link)".

## 8. Design contracts absorbed from internal decision records

The internal decision and research records were removed from the public tree;
their long-lived contract conclusions are consolidated in this section. The
code remains the source of truth; this section explains why each rule looks
the way it does.

### 8.1 Config sync: what is true, and how pull-back works

- The sync source is the engine config directory (`~/.config/opencode` by
  default, overridable via `OPENCODE_CONFIG_DIR`). Entries of that directory
  may be symlinks into a version-controlled working tree that the user
  maintains outside ocrc; ocrc consumes the post-symlink shape and **never
  manages the links itself** — creating and owning them is the user's setup's
  job. A pulled file landing behind such a symlink writes the working tree;
  committing it is a separate, explicit act (ocrc never auto-commits).
- Bidirectional sync exists for two reasons: adopting assets that evolved on
  the peer, and distributing them onward to other machines through the
  control side. Pull-back scope is deliberately narrow: peer-only files
  (conflict-free creates) plus "differing" rows switched to the pull
  direction. **Overwriting a local file from the peer always snapshots
  first** (`~/.ocrc/pull-backup-<timestamp>/<id>/`) — version control only
  recovers what was committed. Config documents (`opencode.json(c)`) are
  excluded from pull; a pull run is size-capped (512 MB), refreshes the diff
  afterwards, and requires one explicit confirmation (a second one when
  overwrites are involved).
- Each instance carries its own `ignorePaths`, honored identically by diff,
  push, pull and the CLI (seed: `**/__pycache__/`).
- Cold-state recognition: the service probes enabled instances
  fire-and-forget on start (5-minute cooldown); an instance that was observed
  online before says "previously online — start will reuse, not restart".
- Directory hashing at ten-thousand-file scale must batch
  (`find -print0 | sort -zu | xargs -0 -n50 -P4 sha256sum` joined with awk):
  per-file spawns take minutes, the batched form takes seconds. An
  "undecidable" hash result is never reported as "identical".

### 8.2 LAN direct: addresses only by explicit choice; firewall opened narrowly

- The peer's addresses are enumerated (`hostname -I`, full list) into the
  pairing card, one row per address with a control-side reachability badge.
  Which address a link's direct candidate uses is **only ever an explicit
  user selection** (button or `pairlink --lan <address>`); there is no
  automatic first-address guessing.
- Before a LAN link is generated, ocrc opens the instance port itself, with a
  deliberately narrow footprint: closed-set backend detection
  (firewalld / ufw / none / unknown — a polkit denial records *unknown*,
  never guessed), exactly one added rule for our instance port (permanent +
  reload, or `allow <port>/tcp`), then a re-check. Outcomes: reachable →
  link; `needsSudo` → one password prompt in the panel (fed to `sudo -S` over
  ssh stdin — never argv, never disk, never echoed) or the equivalent CLI
  stdin feed; unbudging → **no link** rather than a fake one. The port stays
  open afterwards (that is the requested state); ocrc never touches ssh/22,
  never closes rules it did not open, and only ever closes the port through
  the same explicit channel.

### 8.3 Relay injection is conditional; LAN bind is explicit opt-in

- Upstream's `OPENCHAMBER_RELAY_HOST=off` really means "never act as a
  passive relay host", not "air-gapped". Injected unconditionally it silently
  severed the hosted relay for online peers: the peer came back up in
  standby on every restart, and a persisted relay-enable did not survive that
  restart. The injection is therefore a pure predicate: inject `off` only
  when egress probing concluded the peer cannot reach the network **and** no
  egress proxy is configured. The asymmetry that justifies it: an offline
  peer dialing the relay a few extra times is harmless retry noise; taking
  the relay away from an online peer kills its remote access.
- `bind` is `loopback` (default) or `lan` (explicit opt-in →
  `--hostname 0.0.0.0`). Configuring `lan` without a UI password fails at
  construction time; the plan spells out the exposure (single-factor
  password, no TLS, firewall self-service) together with the peer address.
  Pairing links append the upstream LAN form with peer-generated candidates;
  `ocrc remote set` is the modification channel and changes take effect on
  the next `up`.

### 8.4 Upgrade target and engine following (two decoupled version lines)

- There are two decoupled version lines: the panel/openchamber line moves on
  its own (panel hosts self-update upstream), while the controlled hosts'
  opencode V2 pin moves only when upstream's `MINIMUM_OPENCODE_VERSION`
  crosses it. The panel moves **first**; the controlled side is never
  auto-upgraded — we pin what it installs.
- Upgrade target = the newest **published** pack in our own supply channel:
  a `ocrc-openchamber-pack-<semver>` GitHub release with all seven core
  assets (an incomplete release is not an installable version). Honesty
  gates: channel unreachable → error, target unpackaged → error, already at
  target → no-op; nothing is written to the peer unless one of the three
  resolved.
- The engine follows the channel on upgrade: target =
  max(installed/effective pin, npm `@opencode/cli-<target>`
  `dist-tags.latest`), **upgrade-only, never a downgrade**; a channel failure
  keeps the status quo. An app no-op must not short-circuit engine following
  (app current + engine behind → engine-only run). A regular `apply` keeps
  the stored engine pin and never changes versions silently; whether the
  upgraded engine actually works with the installed app is decided by the
  instance's own `/api/opencode/compatibility` gate — ocrc does not copy
  upstream version tables. Fallback chain: channel discovery (upgrade time) >
  manifest / `OCRC_V2_PIN` > the compiled-in constant.

### 8.5 App-pack CI: two tiers, publish gate at the chain head, reproducibility

- Two Linux x64 pack tiers: `modern` and `legacy-glibc217`. The legacy tier
  rebuilds `node-pty` inside a RHEL 7 / `centos:7` container (devtoolset) so
  the controlled side never needs a toolchain or network; glibc 2.17 is a
  supported floor by construction.
- The publish gate sits at the head of the chain: if the tagged release
  already carries all core assets, everything downstream skips; a release
  *missing* assets is the only path that may re-upload (`--clobber`). Daily
  runs are therefore idempotent instead of re-publishing unreviewed bytes.
- Reproducibility: the dependency graph is frozen (lockfile-driven install),
  the tarball is deterministic (sorted file list with fixed
  mtime/owner/group — old tar lacks `--sort`), gzip runs with `-n` (a
  timestamp in the gzip header was the last same-version-different-bytes
  culprit), and the pty build uses a fixed work directory so compiler paths
  cannot leak into the binary. The same version rebuilt twice must be
  byte-identical; "same tag ≠ same bytes" is a stop-the-line condition.

### 8.6 Related upstream provisioning mechanisms (survey summary)

How comparable remote-provisioning stacks do it, as context for ocrc's own
shape (facts observed in upstream sources, not endorsements):

- Deploy-on-connect: a resource-package manifest (server bundle, node
  runtime, native modules, tooling) is pinned by hash and installed via
  local-download-and-upload or remote-download; assets cache on the peer.
- LLM credentials are **copied, not proxied**: decrypt locally, allowlist the
  keys, re-encrypt on the remote (idempotent per sync id, automatic rollback
  on failure), pushed again as soon as the peer comes online. The remote ends
  up holding the keys.
- Skills / plugins / MCP config travel as selective export→import archives
  with explicit remote write-status checks — never a blind overwrite; agent
  configuration (subagents/commands/hooks) often has **no** sync channel at
  all.
- ssh/wsl-class targets ride stdio RPC over the existing ssh channel rather
  than extra TCP tunnels; the remote process lives and dies with the
  connection while its files persist.
- The deployment flow shape is stable across implementations: probe (single
  round-trip, structured sections) → tool preflight → fetch (remote-download
  vs local-upload dual mode, chosen by peer capability) → atomic staging with
  garbage collection → start → compatibility gate; plus stable error codes
  with phase attribution ("a transport failure must not be reported as an
  environment failure") and a redaction layer between user-visible logs and
  raw diagnostics.
- ocrc's deliberate differences: push-only provisioning (the peer never needs
  egress — air-gap is the core scenario), glibc-tiered packs instead of
  refusing old glibc, deep-merge config sync (the peer config holds a
  user-authored layer we must not clobber) instead of whole-file replacement,
  and forward-ownership markers instead of OS-service registration (peer
  self-healing after a reboot is a documented gap, not an accident).

### 8.7 OpenChamber extension sync and preference carry

- **The sync whitelist stays closed.** `INSTANCE_SYNC_ENTRIES` (the six
  `~/.config/opencode` entries), `syncScope`, and their tripwire tests are not
  touched by this feature: extension sync and preference carry are separate
  surfaces with their own commands, ops, panel management rows and dialogs, and tests.
- **No control-side writes.** `~/.config/openchamber/**` is read-only on the
  control side; extension sync never copies `extensions.json` and preference
  carry writes only remote copies (settings filtered through the blacklist in
  `core/openchamber-prefs.ts`).
- **Credentials and passwords travel on ssh stdin only.** The instance UI
  password used for the remote guest API login is sent as a base64 login body
  inside the ssh-stdin script (never in argv, logs, return values, error text or
  fixtures); the local login body is built in memory. Privileged or secret
  payloads share the same stdin-only rule.
- **Grants are explicit opt-in and only grow.** Extension sync installs
  without grants by default; with `--grants` / the panel switch it PUTs the
  union of remote and carried grants (filtered to a non-empty `requested` list)
  and never sends an empty `granted` array. Remote-only extensions, keys and
  grants are never deleted.
- **Backups and honesty.** Preference carry backs up remote files under
  `~/.ocrc/backups/openchamber-prefs/<timestamp>/` (0700/0600), verifies by
  read-back, and refuses corrupt remote or local JSON with zero writes. An
  unreadable remote (or missing UI password) reports `unknown`, never
  "absent"/"missing".
