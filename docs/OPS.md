# Operations Guide

> The ocrc operations manual: **this repository does remote openchamber
> instances only** — install the whole of openchamber onto a remote Linux
> machine, start it, pair it into the desktop app, keep config and credentials
> in sync. Architecture in [ARCHITECTURE.md](ARCHITECTURE.md), product boundary
> in [PRODUCT.md](PRODUCT.md).

## Install (control-side CLI)

```bash
# The 2.0 line is currently alpha and ships on the `next` tag; `latest` still
# names the legacy 0.26.x cockpit line. From 0.27.0 the stable line is
# delivered by the unified release pipeline (see "Unified release" below;
# production is currently off, the smoke lane is open for isolated drills).
npm i -g @bd7pil/ocrc@next   # Node built-ins only, zero runtime dependencies
ocrc remote list             # registered remote instances
ocrc remote add --host 192.0.2.10 --user user --ssh-auth key
```

Requirements: Node 20+. The **control side** is the machine with the
openchamber desktop app (Win/Mac); the **controlled side** is Linux x86_64
(EL7 / glibc 2.17 is the supported floor). Extension install/upgrade: see
"Install the extension" below. From source: `npm install && npm run build`,
CLI entry `node dist/cli/index.js`.

## Remote openchamber instances (the 2.0 line)

Run an openchamber instance on the controlled side; the control side only
builds the forward and opens it — the project added via *Add project* is the
remote machine, and the middle column connects to it. The contract is in
[PRODUCT.md](PRODUCT.md); the real-peer acceptance methodology is the Testing
section of [CONTRIBUTING.md](../CONTRIBUTING.md).

```bash
# Register one (generates a UI password, stored only in
# ~/.ocrc/remote-instances.json at 0600)
ocrc remote add --host 192.0.2.10 --user user

# Read-only inspection: connection / environment / engine version / install
# steps (writes nothing to the remote machine)
ocrc remote plan user@192.0.2.10

# Install: push runtime (node24-glibc217) + engine (opencode v2, pinned) +
# app (@openchamber/web). Control side fetches → pushes over ssh stdin →
# atomic placement on the remote machine; zero network commands there.
ocrc remote apply user@192.0.2.10

# Start instance + forwards + egress relay, then open http://127.0.0.1:4610
# (missing pieces are auto-provisioned first: non-interactive needs --yes;
# --no-provision starts without provisioning)
ocrc remote up user@192.0.2.10 --open
```

| Operation | Command | Notes |
|---|---|---|
| Status | `ocrc remote status [id]` | The peer engine's **path and version**, tunnel pid/reconnect count, relay port, and the **network mode** (`direct` / `relayed through this machine` + policy and reason). In a cold process `status` probes first — egress is a decision, not an in-memory switch |
| Egress policy | `ocrc remote add … --egress auto\|relay\|direct` | `auto` (default) probes the peer: direct when it can reach the internet itself, relayed otherwise; `relay`/`direct` force. **A peer with its own internet is never pulled through the control side by reflex** (default behavior since its introduction) |
| Access scope | `ocrc remote add … --bind loopback\|lan`, `ocrc remote set <id> --bind …` | `loopback` (default): the instance listens only on the peer's 127.0.0.1 — every access goes through the ssh tunnel/official relay, never exposed; `lan`: the instance listens on 0.0.0.0 so the peer's LAN can reach `http://<peer-ip>:<instance-port>` directly. **`lan` is an explicit opt-in exposure: single-factor UI password, no TLS** — trusted LANs only; `plan` spells out the exposure together with the peer address. Changes take effect on the next `up` |
| LAN direct link + firewall | `ocrc remote laninfo <id>`, `ocrc remote pairlink <id> --lan <addr>`, per-address buttons in the panel's pairing card | One pairing-card row per peer address (`hostname -I`, full list, each with a control-side reachability badge); **which address is used is always the user's button/flag, never auto-picked** (the old first-address guess is retired). Before `--lan` generates a link, ocrc probes and opens `<addr>:<instance-port>`: closed-set backend detection (firewalld/ufw/none/unknown — a polkit denial records `unknown`, never guessed), exactly one rule for the instance port; missing sudo returns `needsSudo`, the panel collects one password (`sudo -S` over ssh stdin — not argv, not disk, not echoed), the CLI feeds stdin without echo; an unbudging firewall means **no link**. The port stays open afterwards; ssh/22 is never touched |
| Official relay (paired remote access) | automatic (no switch) | Whether the instance acts as a relay host is openchamber's own call: `OPENCHAMBER_RELAY_HOST=off` (no passive hosting) is **only injected when probing concluded the peer has no egress and no egress proxy is configured** (conditional injection; the earlier unconditional form silently cut the hosted relay of online peers on every restart — the contract is in [ARCHITECTURE.md](ARCHITECTURE.md) §8.3). The panel's *Create pairing link* / the app's enable-relay are explicit actions that can force-claim at any time |
| Install mode | `ocrc remote add … --provision push\|reuse` | `push` (default) pushes control-side artifacts; `reuse` pushes **not a single byte** — only checks runtime/app/engine and pins the engine to the installed version, failing explicitly when something is missing |
| Auth profile | `ocrc remote add … --ssh-auth key\|password` | `key` (default) uses the local `~/.ssh` and agent; `password` feeds the password via askpass and **disables public-key auth** (otherwise a passphrase-protected key would be tried first and its error would look unrelated to the password). The password lands only in a 0600 record and is never echoed; without `--ssh-password` it is read from the terminal (no echo) or stdin |
| Logs | `ocrc remote logs <id>` | Local tunnel/reconnect log tail (same screen when supervised) |
| Credentials | The instance card's *Sync credentials* / the `bootstrap` chain's sync-auth | **Dual-write**: (1) the whole `auth.json` is written to the peer at 0600 (first migration for a fresh engine DB); (2) control-side type=api credentials are pushed through the engine's `POST /api/credential` into **opencode v2's real store (the credential table of `~/.local/share/opencode/opencode.db`)** — v2 reads auth.json only when initializing a fresh DB, so for a migrated DB writing auth.json alone has no effect. **Hot effect**: while the engine runs, a push takes effect immediately, no restart; if the engine is not running the tool says so and defers to the next start. Peer-created credentials are reported, never deleted. Drift is visible: check/sync self-verification compares the engine's real credentials (fingerprinted on the peer; plaintext never leaves it) and raises a *credentials differ* badge; `ocrc remote status` prints a credentials line |
| Switches | `ocrc remote switches <id> [--reconnect on\|off] [--restore on\|off] [--replay on\|off]` | Three connection switches; **changes take effect on the running supervisor immediately** |
| Enable/disable | `ocrc remote set <id> --enabled true\|false` | `--enabled false` persists immediately (`set` accepts closed-set fields only); a disabled instance reports `disabled`, is not auto-probed or auto-recovered, probes short-circuit, the panel's main button reads *Disabled*, and the CLI/service `plan`/`apply`/`upgrade`/`up` refuse with a hint to run `set --enabled true` first; re-running `add` does not undo a disable |
| Egress | `ocrc remote proxy <id> on\|off` / `relay-status <id>` / `proxy-log <file>` | The relay log `~/.ocrc/remote-relay.log` records every CONNECT |
| Allowlist | `ocrc remote proxy <id> allow api.example.com,provider.example.com` / `allow-clear` | Suffix match at the point of boundary; **empty = deny loopback only**. After tightening, both the model providers and the engine's infrastructure domains (e.g. its catalogue host) must stay allowlisted, or the engine starts but cannot work; restart the relay with `down`/`up` after a change |
| Upgrade | `ocrc remote upgrade <id> [--to <ver>]` | Target = **the channel's newest published pack** (the newest `ocrc-openchamber-pack-<semver>` release with all seven assets; contract in [ARCHITECTURE.md](ARCHITECTURE.md) §8.4). `--to` pins an exact version; channel unreachable / target unpackaged / already at target all **write nothing** and say why. **The engine follows the channel**: the upgrade also raises OpenCode to max(installed, npm `@opencode/cli-<target>` latest), upgrade-only, never a downgrade; when the app is current but the engine lags, **only the engine** is upgraded and the instance restarts (no app reinstall); a plain `apply` keeps the stored pin. An instance online before the upgrade restarts onto the new version automatically. **Old versions are not kept**: after a successful upgrade (apply done / restart + health check passed) a **prune runs automatically** (pass `--keep-old` to keep); no step deletes the old slot before the post-restart health check passes — a failed check fails the upgrade and names `rollback` (the old slot is still there) |
| Rollback | `ocrc remote rollback <id>` | The escape hatch when an upgrade's health check fails: pick the **highest retained version strictly below the current pin** from the peer's `openchamber/` tree, verify that tree self-reports a version, and flip the pin back; instances online before the upgrade restart onto it with a health check. With nothing to roll back to (or an incomplete tree / unprobed CLI) it **fails explicitly and changes nothing** (pin and peer files untouched). Note: only the app version directory rolls back; the engine keeps its upgraded pin (the pre-replacement engine binary stays as `engine/opencode.ocrc-bak`, one copy) |
| Prune old versions | `ocrc remote prune <id> [--dry-run]` | The manual tail of the automatic post-upgrade prune (after a `--keep-old` upgrade, or to reclaim disk when several versions coexist): deletes version-shaped directories under `openchamber/` — **the running version and its same-version repair backup (`<version>.ocrc-bak`) are never touched**, unrecognized names are never touched. `--dry-run` only reports what it would delete. Runtime/engine/`.staging` are out of scope (`.staging` is swept by the successful-install path) |
| One-shot external | `ocrc remote connect <id> [--json] [--open]` | Address/password/port for the desktop's Remote Instances in one shot; `--open` opens the browser entry directly. The desktop external mode works against our installed instance; the list is owned by the desktop shell and **never auto-written** (manual merge below) |
| Stop | `ocrc remote down <id>` | Stops the instance + removes forwards (record kept) |
| Delete record | `ocrc remote remove <id>` | Deletes the local record only; the peer's `~/.ocrc/remote` is untouched (use the acceptance script's `--teardown --purge` to clean) |
| Offline proof | `ocrc remote offline-proof` / `trace-check <file>` | Structural zero-network assertion / strace verdict |
| Warm artifacts | `ocrc remote prepare [--app-version V]` | Fetch+pack on the control side only (warm the cache before an offline deploy) |
| One-command takeover | `ocrc remote bootstrap <id> [--with-components] [--dry-run] [--yes]` | Chains record → plan → apply → sync-auth → sync-config → up → pairlink. **Only explicitly given fields are overwritten** (`uiPassword`/ports/engine pin/existing password preserved); `plan`/`apply`/`up` failure stops the chain (exit 1), `sync-auth`/`sync-config`/`pairlink` failures only warn (exit 0); non-TTY runs require explicit `--yes`, otherwise exit 2 |
| Supervise | `ocrc remote supervise` | Runs the connection supervisor in the foreground (for machines without the panel) |

> EL7 terminal repair: `bash scripts/remote-node-pty-glibc217.sh <ssh-target> [--verify\|--rollback]`
> — rebuilds node-pty against the host glibc (see the last troubleshooting item).

**HTTP surface** (panel/automation): `GET/POST /api/remote-instance`,
`PATCH /api/remote-instance/:id`,
`:id/plan|apply|up|down|status|logs|url|delete`. The op layer also exposes
`extlist` / `extsync` (OpenChamber extension sync) and `prefsinfo` /
`prefssync` (preference carry) as jobs, plus the config-sync ops
(`configdiff`, `syncconfig`, `pullfiles`, `ignoreadd`/`ignoreremove`,
`laninfo`/`lanclose`, `sshidentities` — the last also takes a `resolve` payload
that runs the lazy one-alias `ssh -G` correction behind the panel's alias
summary). `apply`/`upgrade` need
confirmation (`apply` is `confirm:true`, otherwise 409 + dryRun; `upgrade`
uses a second confirmation block in the panel, an explicit CLI command is the
confirmation). `op:job` polling carries `logTail` (the console's log stream).
Passwords are never echoed (`hasUiPassword`).

**Panel quick tour**: *Check updates* = a read-only `plan` check + the upgrade
entry (an *upgradable by X* badge + *OpenCode upgradable by X* → write
confirmation — the confirmation text includes "OpenCode will follow the
channel to X (upgrade only)" → upgrade job). **A credentials-differ warning
badge** (the OpenCode real-credential comparison verdict; the hint explains
the fix and that the OpenCode runtime applies it immediately). Long operations
auto-expand the **operation console** in the card (phase track + live log,
auto-expand on failure, collapse to a result chip 3 seconds after success);
the version row shows `observed version (pin X)` — observed comes from the
instance's self-report (survives service restarts). Two additional collapsed
cards sit on every instance card and fetch nothing until *Refresh* is pressed:
**OpenChamber extensions** (control-side extensions + remote state, install-only
by default) and **OpenChamber preferences** (the four-file carry plan). The Logs
card polls every 5 seconds while open. All visuals come from host tokens (token
table and rules: [design/panel-tokens-2026-10-24.md](design/panel-tokens-2026-10-24.md)).

**One-command takeover (bootstrap)**

```bash
# New machine: register + install + sync + start + pairing link in one command
ocrc remote bootstrap --target user@192.0.2.10 --with-components --yes

# Existing record: only re-fill components / re-run (fields not explicitly
# overridden are all preserved)
ocrc remote bootstrap user@192.0.2.10 --with-components --dry-run   # look first
ocrc remote bootstrap user@192.0.2.10 --with-components --yes       # then do
```

- Fixed order: `record → plan → apply → sync-auth → sync-config → up → pairlink`.
- Fatal steps: `plan` (unreachable / engine version), `apply`, `up`; failure
  stops the chain, exit 1.
- Warning steps: `sync-auth` (no local `auth.json`), `sync-config` (merge
  conflict), `pairlink` (no link produced); print `WARN` and continue, final
  exit stays 0.
- `--dry-run` only merges the local record + `plan`, writes nothing to the
  peer; a non-TTY call without `--yes` is refused (exit 2).
- An engine the peer already adopted is untouched: instance, runtime and
  engine all live under `~/.ocrc`; a peer's v1 setup on its own port is left
  as-is.
- Component sources: `--component <dir|tgz|npm-spec>` explicit sources, or
  `--with-components` — reads the **control side's** `opencode.json(c)`
  `plugins` array and classifies each entry: entries with a `provision.json`
  install as packages (the peer gets a **directory entry**); npm specs without
  one are only synced as entries for the peer's engine to self-install (such a
  plugin will not appear when the peer cannot reach the network, directly or
  through the relay); local paths are never written to the peer; git/URL
  entries are synced verbatim. A fetch failure is fatal for
  `apply`/`prepare`/`bootstrap` (names the entry index and the original text;
  fall back to `--component <dir>` without flags); `config-diff`/`sync-config`/the
  panel only surface a hint and leave that entry untouched. Same-package
  detection is by `nameOf` (npm specs lose the version but keep the scope;
  directory entries take `.ocrc/components/<n>`) — a component's npm spec is no
  longer synced to the peer as a config entry (the directory entry replaces
  it), and different packages such as a differently-named or differently-scoped
  spec do not match and are never deleted.
- **Liveness rule**: one component keeps exactly **one** `plugins` entry on the
  peer, and it is a directory entry — provided the peer already has the
  component's directory or this run installs it. When that holds, other forms
  of the same package (local npm spec, `{package, options}` object, the
  directory entry generated this run) do not become separate entries; their
  options deep-merge into the directory entry (peer-only keys survive, new
  same-named keys win) and the peer's entry survives in place. When it does
  not hold (no peer directory), the local npm spec is synced verbatim. For a
  **bare sync** (no `--with-components`/`--component`) the component name is
  inferred from directory entries in the peer's `plugins` — only directory
  entries prove "the peer has this component's directory". A bare sync has no
  manifest, so scoped npm names are matched by "same name without scope"
  (this only decides whether a local entry stays separate; the peer's entry is
  never deleted; several distinct scoped names with the same stem stay
  unmerged, synced verbatim, and the hint says so); use `--with-components`
  for exact detection. Every `plan` hint names the entries it folded. Local
  path entries are never written to the peer (the peer cannot resolve them).

**Connecting to the openchamber desktop (multi-machine aggregation)**

1. Install the official desktop app (per-user install; no administrator
   needed).
2. Desktop app → Settings → Remote Instances → Add:
   - **SSH command**: `ssh user@192.0.2.10` (key or password; see the
     credential policy below)
   - **Mode**: **must be `external`**. `managed` installs a **second**
     openchamber on the peer and starts its own service (via the peer's
     bun/npm + the public registry), competing with our instance for ports and
     engine ownership — never mix them on one machine.
   - **Remote port**: `2610`; **Bind**: `127.0.0.1`
   - **UI password**: as needed; tick **"don't save"** (`store: "never"`), or
     delete it after use
3. After connecting, the desktop shell builds
   `ssh -L 127.0.0.1:<local>:127.0.0.1:2610` itself. Verify:
   `curl -s http://127.0.0.1:<local>/api/system/info` returns the peer's
   `openchamberVersion` and pid; a request with the login cookie to
   `http://127.0.0.1:<local>/api/fs/list?path=%2Fhome%2Fdemo` lists the peer's
   directories; the Add-project browser is exactly that, and sessions run on
   the peer engine.
4. **Versions need not match**: external mode only requires major=2 and the
   `api.runtime-url.v1` capability; a version mismatch surfaces as
   update-recommended and still connects.
5. **Recommended path: `ocrc remote pairlink <id>`** (the panel's *Create
   pairing link* → *Copy link*) — **paste** the link into the app's server
   list → *Import link* and confirm. Identity is issued upstream (one-time
   link → per-device, revocable token without expiry), and the machine
   appears under *other OpenChamber servers*. **We never write the desktop
   app's `settings.json`** (that surface belongs to the desktop shell; the
   corresponding CLI flag and helper module were removed). A manual merge into
   `desktopSshInstances` is on you: back up the `.ocrc-bak`, upsert only, set
   `desktopDefaultHostId`, and **never write a clientToken**.

**SSH credential policy (plaintext passwords are allowed in the desktop shell)**

- Storing SSH passwords in the desktop shell is **allowed** (the native UI's
  `auth.sshPassword`, `store: "settings"`, **plaintext inside the desktop
  app's own `settings.json`**). The native shell generates an `SSH_ASKPASS`
  helper and hands the password over via `OPENCHAMBER_SSH_ASKPASS_VALUE`
  (`SSH_ASKPASS_REQUIRE=force`) — no sshpass needed, works on Windows. The
  benefit: a fresh machine no longer needs a manual `authorized_keys` detour.
- **Our own paths (`plan/apply/up/probe`) remain key-only**: push and probe
  need no interactive password and no askpass helper; the peer's
  `authorized_keys` is already in place.
- **The peer openchamber's UI password** (`auth.openchamberPassword`) **stays
  `store: "never"`** — it is a different secret (it logs into the peer's UI);
  the only cost is typing it once on first open. Do not conflate the two.
- **Disclosure discipline**: the desktop `settings.json` (and its `.ocrc-bak`)
  may now contain plaintext passwords; the `~/.ocrc` record stays 0600. Before
  any backup/screenshot/log paste, make sure `sshPassword.value` is not in it;
  **it never goes into a repository**.

> **Who owns the egress relay**: the control-side **relay listener**
> (`ocrc remote proxy-serve`, port 4711) plus the peer's
> `-R 127.0.0.1:2711` leg together form the egress channel. Whoever starts the
> instance brings the legs: the panel service starts the control-side listener
> and its own `-R` on `up`; the CLI's `up` tunnel brings `-L`+`-R`. When an
> `-R` leg is already listening it is **reused, never contended**. The
> service's `status` therefore never treats a configured localPort as "connected"
> in external mode — it probes the peer instance's health and checks whether
> `-R` is listening; the CLI's `status` also says honestly when a local forward
> belongs to someone else. The service itself is **lazily started** by
> openchamber (first panel open / first service request), then self-checks the
> peer every 20s and re-pulls a dropped instance — it manages "is the peer
> instance still there", not "is the tunnel up".
> **Known gap**: when the desktop shell holds `-L`, the CLI's `up` fails on the
> busy local port (`ExitOnForwardFailure`), so "rebuild the egress relay" is
> currently panel-service-only; `ocrc remote proxy-serve` can start the
> control-side listener as a detached process to cover that half.

> **Embedded-iframe conclusion**: the extension page cannot iframe the peer —
> the guest CSP `frame-src 'self' data: blob:` and the peer's
> `frame-ancestors` both block it; the guest sandbox also lacks
> `allow-popups`, so `window.open` is blocked too. The extension's *Open* must
> use the SDK's `host.openUrl` (the system browser).

> **The web build cannot do this**: openchamber's web build has a Remote
> Instances settings page too, but its ssh tunnels ride the Electron main
> process's `desktop_ssh_*` IPC — the browser has no such bridge. That is "the
> desktop shell is required", not "it does not work": the desktop external
> mode accepts our installed instance and needs nothing extra to install it.

**CI compat packs (Linux x64, two tiers)**

> **Naming rule**: names derive from the **machine identifier**, not a display
> name; the second segment is the artifact kind. Which side carries the
> version follows how the artifact is addressed — **flat-directory-addressed
> artifacts carry the version in the name; tag-addressed artifacts lean on the
> tag**.

| Artifact | Asset name | Version axis |
|---|---|---|
| Peer openchamber app pack | `ocrc-openchamber-pack-<ver>-linux-x64-<tier>.tar.gz` | tag `ocrc-openchamber-pack-<ver>`, also in the filename |
| Control-side extension | `ocrc.zip` | fixed zip rides the same-name `vX.Y.Z` Release (same version as npm); `ocrc-latest` (channel); legacy per-extension anchors were removed on 2026-12-26 |

App-pack filenames **must** carry the version: `OCRC_PACK_DIR` is a flat
directory where an offline mirror keeps several versions side by side — the
tag is not the only version axis. The extension is the opposite: it has one
entry URL, so the filename is constant and the version belongs entirely to the
tag. `ocrc` henceforth names only the extension, never the app pack (that
prefix is `ocrc-openchamber-pack-*`).

- **Artifacts**: `ocrc-openchamber-pack-<ver>-linux-x64-modern.tar.gz` and
  `...legacy-glibc217.tar.gz`, each with a `.sha512` (base64), a tier manifest,
  and a `.lock.json` (dependency graph frozen at build time); published on the
  GitHub Release `ocrc-openchamber-pack-<ver>`.
- **Tier rule**: peer glibc **< 2.31 → legacy** (node-pty rebuilt against 2.17
  + glibc-217 Node); **≥ 2.31 → modern**. `ocrc remote apply` probes and picks
  automatically.
- **Two tiers, honestly**:
  - **node-pty (whether the terminal works) = two tiers**: modern uses the
    official prebuild; legacy uses the one rebuilt in CI's `centos:7`
    container. After install, the peer can also rebuild node-pty against its
    own glibc with `scripts/remote-node-pty-glibc217.sh <ssh-target>` (re-run
    after an openchamber version change).
  - **Node runtime = one tier**: a single **glibc-217 unofficial build** of the
    pinned Node line (no other glibc-217 artifact exists on that line), so
    **modern peers run this glibc-217 Node too** — "modern/legacy" separates
    the pty source only, not Node. Upstream publishes no glibc-217 official
    artifact; this tier is ours to supply.
- **Control-side fetch**: default is download from the release manifest with a
  sha512 check, then cache; offline/intranet uses `OCRC_PACK_DIR=<dir>`; when
  neither is available it falls back to a cross-install on the control side
  (`npm install --os=linux`).
- **Engine (opencode v2) fetch**: default npm registry → sha512 check →
  cache; offline/intranet uses **`OCRC_BUNDLE_DIR=<dir>`** pointing at the
  `engine-pin.yml` `bundle` artifact (`cli-<target>-<ver>.tgz` +
  `manifest.json` with per-target sha512/sha256/bytes). Order is **cache →
  bundle → registry**: a bundle hit with a matching digest never touches the
  network; **bundle files without a digest in the manifest are ignored**
  (unverified bytes are never installed); a digest mismatch **errors** instead
  of silently falling back to download.
- **`ocrc remote prepare` warms all three** (runtime + app + engine; the
  engine used to be missed, and an offline `apply` would fail midway).
  `--engine-version` pins an engine version; `--force` re-fetches.
- **Build**: `node scripts/build-app-pack.mjs --version <ver> --tier modern
  --out pack`; legacy runs in CI's `centos:7` container
  (`scripts/build-pty-legacy-local.sh` rebuilds the pty; `objdump` asserts
  GLIBC ≤ 2.17 and zero GLIBCXX/CXXABI references). Workflow:
  [`.github/workflows/app-pack.yml`](../.github/workflows/app-pack.yml)
  (daily + manual).
- **One version is built exactly once (the detect gate)**: `detect` treats the
  release tag as the build identity — a `ocrc-openchamber-pack-<ver>` release
  already carrying all 7 core assets **skips the whole chain**, so the daily
  cron costs seconds on days without a new upstream version and **published
  packs are never silently replaced**. A release that exists but misses assets
  is incomplete → the gate lets the chain through and refills — the only path
  that ever runs `--clobber`. To deliberately rebuild a published version,
  first `gh release delete ocrc-openchamber-pack-<ver> -R BD7PIL/ocrc --yes`
  (or delete one asset) and dispatch. The gate judges "are the asset names
  all there"; it does not verify content — the control side's sha512 check is
  the content backstop.
- **Reproducibility**: install is `npm install --package-lock-only` + `npm ci`
  (never a bare install), packing uses a deterministic tar. Three hard-won
  rules: (1) the dependency graph must be frozen, or the "same version" resolves
  different transitive dependencies every day; (2) do not use tar's `-z` — the
  old container's tar writes the current time into the gzip header, so
  byte-identical content produced different bytes every run; use `gzip -n`;
  (3) mtime is **1980-01-01** (`--mtime=@315532800`), not epoch 0 — older tar
  warns per file for pre-1980 timestamps, and epoch 0 floods EL7 deploy logs.
  A sorted file list replaces `--sort` (old tar lacks the option). The
  `.lock.json` ships with the pack: same version + same bytes is auditable,
  and a pruned version can be rebuilt identically. **Note the npm ci tree is
  the hoisted layout** (`lib/node_modules/node-pty`), different from the old
  nested `-g` layout; both rebuild scripts probe both.
- **Retention**: intermediate artifacts 3 days (enough for one retry of a
  failed publish); this workflow keeps its 30 most recent runs; pack releases
  older than 90 days are cleaned — **versions pinned by `DEFAULT_APP_VERSION`
  are never cleaned** (and could be re-dispatched byte-identically anyway).
- **Legacy tag compatibility (retired)**: the old pack tag was once a fallback
  for extensions built before the pack rename (they embedded the old pack
  name); its bytes matched the new tag's. That release+tag was removed from
  the remote on 2026-12-26. If you ever need a pinned/offline distribution,
  rebuild with `app-pack.yml` from the lock file (byte-identical); the prune
  task only matches the new prefix.

**Install the extension (control side, paste a URL)**

Panel Settings → Extensions → paste the URL; **do not** clone the repo for a
folder install. Two shapes, by whether you want self-update:

```
# (1) self-updating (recommended for daily use): git install — the app discovers
#    and applies updates itself
https://github.com/BD7PIL/ocrc#ocrc

# (2) pinned / offline distribution: the zip channel (immutable), no self-update
https://github.com/BD7PIL/ocrc/releases/download/ocrc-latest/ocrc.zip

# (2)' reproduce "which version is installed here": a pinned zip (immutable;
#    the fixed zip rides the same-name vX.Y.Z Release / the ocrc-latest
#    channel)
https://github.com/BD7PIL/ocrc/releases/download/ocrc-0.13.0/ocrc.zip
https://github.com/BD7PIL/ocrc/releases/download/v0.27.0/ocrc.zip
```

`ocrc` is **the extension's own branch**: each release, the unified line's
`release.yml` mirror job runs `git subtree split` on `extensions/ocrc` and
force-pushes that branch. Why the branch exists: the app's installer parses
`url#ref` and then runs `git clone --depth 1 --branch <ref>`, treating the
**clone root** as the guest root — a monorepo subdirectory cannot be a guest;
the subtree branch's root *is* the extension (a `package.json` at the root
satisfies both conditions).

**How self-update actually works (source-level)**:

- Install records `origin` (url + ref); the update check runs
  `git fetch --depth 1 -- origin <ref>` inside the installed clone, reads
  `package.json` from `FETCH_HEAD`, and compares semver against the local
  version.
- So **the extension's version number is the update signal**: if
  `extensions/<name>/package.json`'s `version` is not raised, git-installed
  copies never see the update (the same rule as "a pinned tag would be
  skipped").
- Zip installs have **no** self-update, and the panel cannot even detect that
  a newer version exists: the first check in the update logic returns
  `not-git` when the guest has no git origin — "Check updates" answers
  **not-git**, not "already latest". The upgrade path for a zip install is
  **pasting the same channel URL again** (a conflict confirmation pops up;
  confirming overwrites with `replace:true`; capability approvals and the
  enabled state are preserved).
- **The URL is live**: the `-latest` tag is overwritten with
  `gh release upload --clobber` on every unified release (the `release.yml`
  `channel-latest` job, only after the mirror branch read-back passes), so the
  same zip URL always serves the newest build.

- After install there is **one service-capability approval** (the extension
  runs `ssh` on the host) — approve it; the git install asks **again** after
  an update applies (the capability list rides in `requested`) — upstream
  behavior, not a regression.
- To confirm which version is installed after an upgrade: the panel's
  extension card, or the release asset's label.

**Unified release (npm and the extension: one stable version, one pipeline)**

The contract: one OCRC stable version = the same main-CI-passed source (**S**)
+ one `vX.Y.Z` tag + one `release` pipeline delivering npm `@bd7pil/ocrc` and
the OpenChamber extension `ocrc` together — same version, published together,
no per-version manual dispatch. The six version points across the two
manifests and two lockfiles must be equal (`package.json` /
`package-lock.json` / `extensions/ocrc/package.json` /
`extensions/ocrc/package-lock.json`, each at top level and
`packages[""].version`; `tests/release/ocrc-release.test.mjs` asserts it
in-repo). The npm `next` channel is unaffected (still 2.0.0-alpha.26); stable
releases only ever tag `latest`.

```bash
# Publish a stable version (after production is opened; currently off — see
# the preconditions below). The single user action = push the tag:
# pushing a stable vX.Y.Z tag starts the read-only entry, the rest is automatic
git tag vX.Y.Z <verified main head> && git push origin vX.Y.Z
# Smoke pushes into its own tag namespace: ocrc-guard-smoke-<suffix>
# (distinct from the smoke branch name)
git push origin refs/tags/ocrc-guard-smoke-<suffix>
```

- **Entry** (`release-request.yml`, the only release entry): triggered only by
  **tag push** (`on.push.tags` = `v[0-9]+.[0-9]+.[0-9]+` /
  `ocrc-guard-smoke-*`); **no workflow_dispatch, no manual rerun path**.
  Coarse filter (full tag name + ref type must be tag + stable versions have
  no leading zeros / no prerelease + smoke suffixes constrained and distinct
  from the smoke branch) → read-only strict validation (exact tag exists,
  same-named branch ambiguity refused in both modes, dereferenced commit bound
  to this run's head_sha — an annotated tag's Actions sha is the immutable tag
  object itself and the binding is equivalent, both manifest versions in the
  tag tree must match); no checkout, credentials, artifacts, or remote writes.
  **Only a 404 means "does not exist"**: permission/network/rate-limit API
  errors fail verbatim, never disguised as 404; insufficient head-ref data is
  refused with each unknown named. The real push → workflow_run → write chain
  still needs its isolated field drill (see the preconditions below).
- **Gate** (`release.yml`'s gate job): read-only, checks GitHub server-side
  metadata — the entry workflow's id and full path, this repo == head repo,
  the original actor's numeric id, the entry run must be a **push event**
  (manual events refused) and successful; exact tag, unambiguous same-named
  ref, dereference to a unique complete S with S == entry head_sha
  (annotated-tag binding equivalence); production additionally verifies S is
  reachable from the protected main, is after the takeover baseline, and came
  from **the same actual main-push `ci.yml` run** (exact workflow id/path,
  event=push, main, same S, completed/success) **and its current completed
  attempt**: via `actions/runs/<id>/jobs?filter=latest`, each test job's
  `check_run_url` is reconciled (head_sha=S, `app.id` ==
  `policy.baseline.ci_app_id`, completed/success, same check_suite), then the
  suite detail is verified (head_branch=main, head_sha=S) — phantom fields the
  real responses do not carry are never read; same-named checks from other
  workflows, wrong suite/attempt never count. **D = the GITHUB_SHA frozen when
  the downstream release run triggered** (reconciled against that run's
  server-side head_sha; a live main tip never substitutes; main moving after
  the trigger does not affect D). Unknown facts are refused; **only a 404
  means "does not exist"**, other errors are named verbatim.
- **Mirror preflight and read-back (subtree root = install root)**: the
  `#ocrc` branch's **root** `package.json` is the install manifest (the nested
  `extensions/ocrc/...` path is a 404) — preflight and public read-back only
  read the root manifest. Semantics: branch itself 404 = definitively
  unpublished; branch exists but the root manifest is 404 / bad JSON / no
  version / **name is not the extension id (e.g. the whole-repo CLI manifest
  was pushed by mistake)** = **broken, never reported as "unpublished" or
  valid**; other API errors = unknown, refused. The mirror read-back also
  verifies **tree identity** (mirror head root tree == `S:extensions/ocrc`)
  and the SDK-accepted id/version/three entries.
- **Policy**: `.github/ocrc-release-policy.json` (strict schema) — the
  `production` / `smoke` switches stay closed unless `allowed_actor_ids` and
  `baseline_commit` (the pinned commit the lane must be strictly ahead of) are
  all configured; **upstream input cannot open it**, only reviewed commits on
  main can change it.
- **Same-source artifacts**: the build job holds no publish credentials and
  rebuilds from the explicit S (bare checkout forbidden), one `npm pack`
  (verifying `dist/index.js`, `dist/index.d.ts`, `dist/cli/index.js`,
  `NOTICE`); the extension zip is packed to the install shape (a single
  top-level `ocrc/`) and verified against the root manifest with the
  OpenChamber SDK (`panel.id=ocrc`, version, panel/status/service entries);
  the npm job publishes only the verified .tgz (`npm publish <verified.tgz>
  --ignore-scripts --provenance --access public --tag latest`, the pipeline's
  only `id-token: write`), never rebuilding in the source directory.
- **Mirror credentials**: the default token is read-only (`contents: read`,
  checkout/queries); the mirror push uses only a short-lived token exchanged
  from the **dedicated release App** — after the gate passes and the target
  ref/mode is verified, in the main-limited release environment `ocrc-release`,
  the officially pinned `actions/create-github-app-token` exchanges an
  installation token scoped to this repo's Contents write (auto-revoked when
  the job ends). The credential helper takes values via env; the token never
  enters a URL and is never printed; **the default token has no write
  fallback**. The dedicated App is installed on this repo; its client id /
  private key are configured at `ocrc-release` environment scope
  (`vars.OCRC_RELEASE_APP_CLIENT_ID` +
  `secrets.OCRC_RELEASE_APP_PRIVATE_KEY`).
- **Idempotence and no-overwrite (pre-write reconciliation + retries)**: the
  **reconcile** job (read-only) runs first; npm-publish, release-fixed and
  mirror all depend on its verdict. It reconciles the run's verified candidate
  against actual public state: the npm registry, the candidate tag source
  (**dereference must equal the approved S**; an existing release not matching
  the tag/S, a vanished tag, or an API error is refused), the fixed ZIP and
  sidecar, and the **official `#ocrc` mirror state** (same version with a
  different tree / broken tree / newer version / unknown are all public
  failures; same version + same tree skips the mirror write); **any
  same-version-different-bytes, unknown, or unverifiable public artifact →
  this job goes red → no official write proceeds** (an npm conflict never
  selectively unblocks other targets). npm / fixed ZIP / sidecar are
  **reconciled and repaired separately** — when a public artifact already
  exists it is **actually downloaded** and must match S and bytes (the sidecar
  must also name the bare `ocrc.zip` and hash to the verified candidate)
  before it may be skipped; the missing half is repaired (repair-zip /
  repair-sidecar); any conflicting existing fixed asset stops the run —
  nothing is overwritten; equal version (candidate == published) with matching
  bytes/origin = completed, skip; strictly lower or unknown status is refused.
  No tag moves, no official version is re-created; a final pre-write
  re-validation (policy still allows + trusted checkout == frozen D + tag
  still pins S + no downgrade + **the current protected-default-branch policy
  still allows the same identity and mode** — switches off, authorization
  removed, or policy unreadable all stop; D remains the trusted-code and
  provenance basis, never swapped for a live main SHA); after the mirror push
  the **root tree is read back first** (including **tree identity**: the
  mirror head root tree must equal the `S:extensions/ocrc` subtree object)
  before `ocrc-latest` advances; `ocrc-latest` (the moving channel) advances
  only after npm, the fixed ZIP, and the verified mirror all succeed; the
  final public read-back covers the npm tarball, the fixed and latest ZIPs
  (**with the `ocrc.zip.sha256` sidecar**), the mirror root manifest, the
  **mirror tree identity**, and previous-version discovery (baseline = the
  highest published release **carrying the extension asset `ocrc.zip`**
  strictly below the candidate — CLI-only, drafts, packs, channel pointers and
  the candidate itself never count; without reliable evidence of a previous
  extension release, or on a read failure, the item honestly fails), each with
  a status. **The read-back runs even on partial completion**
  (`always() && !cancelled()`, after reconcile/gate/build succeed); job and
  channel statuses are reported separately, a missing channel is recorded
  FAIL, never all-green. Production and smoke share the mirror implementation,
  strictly mapped to literal `refs/heads/ocrc` /
  `refs/heads/ocrc-guard-smoke`; the isolation path is structurally fenced off
  from real OIDC / Release / npm / #ocrc.
- **Smoke version passthrough**: smoke tags carry no version
  (`ocrc-guard-smoke-<suffix>`); the candidate version comes from the verified
  S manifest's six-point versionSync so SDK verification, build, and mirror
  read-back have a concrete candidate even on the smoke lane; a manifest
  mismatch is refused. The smoke reconciliation only checks tag/S binding and
  the isolation target's state; production npm/fixed Release/#ocrc/latest
  states are not smoke conditions; on the isolation target, absent/broken/
  different-tree → push (two verified subtree cases prove it is a real
  non-fast-forward update), same tree → skip (a rerun re-verifies read-only),
  unknown → refused.
- **Least read-only permissions**: the gate declares `contents: read` +
  `actions: read` (run/workflow/job listing and detail) + `checks: read`
  (check-run/check-suite); build declares `contents: read` + `actions: read`
  (artifact listing). Never widened to workflow level, no write permissions.
  Some public resources are readable unauthenticated, but the declarations
  stay minimal per scope; real GITHUB_TOKEN responses are left to the
  isolated drill.
- **Credentials bound to this attempt**: reconcile keeps
  attempt/run/tag/S/D/candidate digests, and all four write entries (npm,
  fixed Release, official mirror, latest) verify them before any public
  action — credentials retained by an older attempt (via Re-run failed jobs)
  are refused at the write entries; the minimal supported path is **Re-run all
  jobs** (build continues from cache, reconcile reruns and mints this
  attempt's credentials). The mirror job **never runs the candidate lifecycle
  scripts** (npm ci / SDK verification happen in the credential-free build);
  it only performs the tree-identity binding (after split, before App token
  issuance: `split^{tree}` == `S:extensions/ocrc`) and the post-publish real
  read-back.
- **Retries (same trusted run/tag/S/D, original artifacts only)**: GitHub's
  **Re-run all jobs wipes that run's artifacts** — so the first candidate is
  stored **unchanged into actions/cache** at upload time (key
  `ocrc-candidate-<run_id>-<tag>`; the run_id makes cross-run impersonation
  impossible; re-runs do not clear caches): attempt ≥ 2 hits the cache →
  skips the artifact decision (artifacts are gone and the decision would
  fail) → restores the original candidate → a fresh reverify (same
  run/original attempt/tag/version/S/D/bytes/sidecar; a missing digest fails,
  **npm pack is never re-run**) → **re-uploads as this attempt's artifact**
  for downstream download by id (`artifact_id` three-way fallback: first
  upload → cache retry re-upload → the decision's verified original id). A
  cache eviction with artifacts still present is covered by the **executable
  decision** (attempt × artifact matrix, `artifacts.mjs artifact-decision`:
  attempt 1 with no artifact builds exactly once; attempt ≥ 2 must find
  exactly one **unexpired** original artifact to reuse (download → fresh
  reverify before continuing); none/duplicate/all-expired/API-unknown → fail
  before any build or write; upload-artifact v4 cannot overwrite anyway — a
  second guard). (1) **Re-run failed jobs**: the original candidate artifacts
  survive under run-unique names (the verify summary carries run id, original
  attempt, tag/version/S/D, package and ZIP digests, sidecar) and the pre-write
  reverify checks them; but without reconcile rerunning, its write credentials
  belong to the old attempt and are refused at the write entries — **use
  (2) Re-run all jobs** (build continues from cache, reconcile reruns with this
  attempt's credentials and reconciles the original package read-only).
  Different runs have different run ids; impersonating a same-run retry is
  impossible; **a cross-run rebuild is not a retry** — npm pack preserves
  mtimes and bytes are not deterministic, so same-version-different-bytes
  always fails public reconciliation and stops every official write (a partial
  failure repairs only the missing piece = same-run original artifact present
  + the public plan judged skip/repair).
- **Retired predecessors**: the former tag-push npm-publish workflow and the
  former manual-dispatch extension-zip workflow were removed from the
  repository — each was disabled by id (read back as manually disabled) after
  confirming no in-flight runs, with their run history preserved (there is no
  official way to delete a workflow; old ids are never reused). The daily pack
  and engine-follow workflows were **renamed** (to `app-pack.yml` /
  `engine-pin.yml`) on 2026-12-26 with no behavior change.
- **Preconditions before production opens**: an isolated-lane drill —
  **including a real "push tag → workflow_run → write" end-to-end exercise**
  (the entry is push-triggered; the real event chain has not been field-proven
  and cannot be approved by inference). In place already: the release App is
  created and installed, the `ocrc-release` environment exists (main-only
  deployment protection), `OCRC_RELEASE_APP_CLIENT_ID` /
  `OCRC_RELEASE_APP_PRIVATE_KEY` are configured at environment scope, and the
  smoke-branch guard ruleset is active — **the smoke lane is open under policy**
  (`smoke: true`, `allowed_actor_ids` and `baseline_commit` configured,
  writing only the isolated mirror `refs/heads/ocrc-guard-smoke`) for that
  drill. Until the npm Trusted Publisher migration, the exact `#ocrc`
  protection read-back, and smoke/release tag-creation tightening are done and
  the policy is switched to `production: true` (identity/baseline are already
  configured per the current policy), this pipeline produces no public writes.

**Panel and status rail (one feature, one flow)**

The panel does one thing: **install openchamber onto the remote machine, then
connect the app to it**. Flow = Add server → Review and install → Start →
Create pairing link (confirmed in the desktop app, the machine appears under
*other OpenChamber servers*). Cards render a **fixed field order**, missing
values read "unknown":

1. `name · state` (online / stopped / not checked / error …)
2. `user@host:port · login method`
3. `OpenChamber <version> · OpenCode <version> · direct / relayed through this machine`

The main action **advances with state** (not installed → review and install;
stopped → start; online → open UI). Stop / upgrade to X / check updates live
in the "···" menu (grouped apart from low-frequency items like config diff);
"Details ▾" shows ports/paths/forwards/probe/last result; removing a server
asks twice. **Every fact appears exactly once** — the address is not in both
the title and the second row, and the network mode is not in the badge, the
summary and the details at once.

**The right-hand status rail is read-only**: one line per machine, `name ·
state` + `OpenChamber <version> · direct / relayed through this machine`. It
registers no controls (the host rail is one row wide — a dropdown + button
would wrap into two rows and leave an orphaned button, and duplicate the
panel's own), mounts no rail badge, and writes no title of its own (the
manifest's title already covers it).

**Server-side slimming went with it**: `extensions/ocrc/src/service/` is only
`main.ts` (two routes: `/health`, `/remote-instance`) and
`remote-instance-ops.ts`; the former tunnel/remote-fs/config-bridge/detect/
artifact/install capabilities and their endpoints were deleted together —
the panel had stopped calling them, and keeping them meant a second product
surface. The manifest no longer requests the `sessions` capability either:
the panel calls no session APIs, so installs ask one approval less.

**UI acceptance contract (panel/status-rail visual acceptance)**

The preview harness and per-component screenshot tooling are gone from the
public tree; panel/status-rail changes are accepted by the **UI acceptance
contract** (written out in CONTRIBUTING, "Checks before you open a PR"):

- the extension suite's **bilingual rendering tests** (`en` / `zh-CN`, jsdom)
  stay green — `npm --prefix extensions/ocrc test`;
- the **guest bundle invariants** (`scripts/check-guest-bundles.mjs`: no
  `process.env`, theme bridge intact, no `window.prompt`) and the **style
  token gate** (`scripts/check-style-tokens.mjs`: host tokens only, the
  reduced-motion density-tier type-scale whitelist) — both run inside
  `npm run preflight`;
- when the change is visible in the UI (panel cards / status rail / motion),
  give it one **visual pass in the desktop host** before opening the PR.

The visual pass checks seven things: hierarchy / alignment / wrapping /
clipping / contrast / terminology / flow. Green CI does not mean usable — the
bilingual rendering tests + the two gates + the visual pass together are the
acceptance.

**Pre-commit self-check**

```bash
npm run preflight   # disk/lint/doc links → rebuild extension → three typechecks →
                    # CLI + release-gate + extension tests and coverage → guest invariants /
                    # style tokens → artifact staging
```

The extension's install artifacts are committed (`panel/ status/ service/
shared/`); editing `src/` without rebuilding is caught by CI's dist
consistency — which is why the check is fixed as one command.

- Releases ride the unified line `release-request.yml` → `release.yml` (npm
  and the extension at the same version, one release; the fixed zip rides the
  same-name `vX.Y.Z` Release, no separate extension tags). Raise
  `extensions/<name>/package.json`'s `version` before an upgrade, or
  git-installed copies never see the update (the same rule as "a pinned tag
  would be skipped").
- One zip installs one extension: the installer's `unwrapGuestRoot` unwraps
  only when there is exactly one top-level directory with a `package.json`
  inside, so old multi-extension archives (two top-level directories) **do not
  install**.
- Evidence: the real installer (`installGuestFromUrl` in the app's guest
  install code) accepts both URLs above, recognizes the extension manifest,
  copies `package.json panel service status`, and requests the capabilities
  for approval.

**Egress verdict (the probe)**

The yardstick is **models.dev** (`https://models.dev/api.json`) — the address
openchamber itself fetches for the provider/model catalogue; if the peer
cannot fetch it, the panel has no providers, which is "no network" from the
panel's point of view. **Not** the npm registry: a peer that can reach npm but
not the catalogue is deliberately judged relay-needing.

The method is an **address-family-aware** chain, because one family is not
"the machine":

1. `curl -4` (it consumes the peer's own `http_proxy/HTTPS_PROXY`, so "the
   peer already has a proxy" is correctly judged as online);
2. on failure `curl -6`;
3. without curl, `wget` (also consumes the proxy env);
4. only then the Node we pushed (DNS+TCP only, **cannot see proxies** — the
   weakest tier).

Every attempt is wrapped in `timeout 5`: curl's own `--max-time` **cannot
interrupt a blocked `getaddrinfo`** — on an offline machine a stuck resolver
can keep curl busy through glibc's full retry cycle (about 10s per family).
Being killed by the timeout is not a verdict — it falls through to the Node
fallback (which bounds its own resolver), so "no route" and "no resolver" stay
distinguishable.

Verdicts and actions: `direct` → direct; `dns-only` / `none` → relayed;
`unknown` → relayed (conservative, and it says the probe could not decide —
**never claim "no egress"**). The exit-code mapping is a pure function with
unit tests; two cases never guess: proxy errors (5) and TLS (35) are always
`unknown`.

Cost: a reachable peer about 3-4s; an unreachable one needs both families to
fail before concluding, about 9-13s; results are cached per instance for 5
minutes. **After the egress policy flips, the instance must restart to pick up
the new env** — `up` detects the mismatch and restarts automatically.

**Config and credentials synced from local**

The peer engine reads **the peer's own** `~/.config/opencode` — the panel
host's config does not fly over by itself, and upstream's provider UI **has no
delete affordance** (only add/edit/disable), so sync is the only way to
express "the remote should match me".

| Layer | Owner | Does our sync touch it |
|---|---|---|
| `~/.config/openchamber/opencode.managed.json` | the peer's own openchamber (installs `plugins` only) | **Untouched**; `plugin`/`plugins` keys are dropped from the merge result with the reason stated |
| `~/.config/opencode/opencode.json` / `.jsonc` | the user (the `.jsonc` usually carries comments as documentation) | deep merge: only leaves we provide are overridden, **peer-only keys always survive**; old files get `.ocrc-bak` |
| `~/.local/share/opencode/auth.json` | user credentials (provider keys) | the whole file goes over ssh stdin to the peer at **0600**, never echoed, never logged |

```bash
ocrc remote config-diff <id>        # read-only: both directions (five-bucket tree + ignore table) + what one sync would do
ocrc remote sync-config <id>        # push the diff (opencode.json deep merge; only changed files written)
ocrc remote sync-config <id> --only skills/command --only AGENTS.md      # push only the named ones (the panel tree's terminal form; directories = prefix coverage)
ocrc remote sync-config <id> --delete-key provider:example,mcp.servers:example   # explicitly delete peer-only config entries
ocrc remote sync-config <id> --delete agent/old.md                       # explicitly delete peer-only files
ocrc remote config-pull <id> command/tokenscope.md --dry-run             # pull preview (sizes + cap check)
ocrc remote config-pull <id> skills/big/ command/tokenscope.md           # pull (peerOnly is conflict-free; "differing" rows snapshot before overwrite)
ocrc remote sync-auth <id>          # provider credentials → peer 0600
```

Three semantics you must know (all source-verified):

- **`.jsonc` beats `.json`** (upstream's config loader lets the jsonc layer
  override the json one). So the merge target is **the layer the peer wins
  with**; if that layer has comments we **do not rewrite it** (comments are
  the user's documentation) — we write to `opencode.json` instead and list
  "keys that would be shadowed". To make values truly effective: update/delete
  the peer's jsonc, or pass `--prefer-commented-target` to accept losing the
  comments.
- **Deletion is always explicit**: peer-only files and config entries are only
  **listed** by `config-diff`; a checkbox / `--delete-key` deletes, and both
  leave `.ocrc-bak`.
- **Keys never land in config files**: literal keys in MCP `environment` are
  written as `{env:VAR}` (the value itself is not written); provider keys go
  through `auth.json`. The `{env:VAR}` value is provided by **the peer's own
  environment** — we do not invent it for you.

**Bidirectional (pull-back)**

- **Pull**: `config-pull` (panel = tick "pull" on the diff-card tree). Scope is
  two buckets only: "peer-only" (pull = create locally, conflict-free) and
  "differing" rows switched to pull (**overwrites local, snapshotting the
  whole tree first to `~/.ocrc/pull-backup-<timestamp>/<id>/`** — git recovers
  what was committed; the snapshot covers what was not). Config documents
  (opencode.json/jsonc) are excluded from pull. Transport is the peer's
  `tar czf -` streamed over ssh stdout, parsed by a hand-written tar header
  reader (zero dependencies; a checksum mismatch rejects the whole transfer);
  512 MB uncompressed cap. The destination is the local config directory
  (when symlinks are in play, the git working tree) — **the commit is the
  declaration**.
- **Ignore table**: per-instance `ignorePaths` (seed `**/__pycache__/`).
  diff/push/pull/CLI filter by the **same** rule — "ignore this directory" in
  the tree removes it from both sides and from any transfer. Visible and
  removable in the panel's diff card.
- **Tree-shaped diff card**: three zones (would push / differing / peer-only)
  as directory trees + directory-level cascading checkboxes (<50 files expand
  one level by default); "differing" rows toggle push/pull inline (with
  directory cascade); action buttons split into push and pull batches.
- **Cold-state recognition**: on (re)start the service probes enabled
  instances fire-and-forget (5-minute cooldown) — cards no longer sit at "not
  checked"; the "next: start" hint becomes "was online before — start will
  reuse, not restart" when a previous probe saw it online.

**OpenChamber extensions (control side → remote)**

The control side's `~/.config/openchamber/extensions.json` lists installed
openchamber extensions (`installedIds`, `capabilityGrants`, …). Extension sync
reads that registry and each extension's own directory, pushes the directory to
`~/.ocrc/extensions/<id>` on the remote, and installs/updates it through the
**remote openchamber's own guest extension API** (`POST /api/guests`,
`PUT /api/guests/<id>/capabilities`) — the registry file itself is never
copied.

```bash
ocrc remote extensions <id> [--json]                       # read-only: local extensions + remote state
ocrc remote sync-extensions <id> [--only <ext-id>]... [--grants] [--dry-run]
```

- **Default selection**: every local extension except `ocrc` (the control-side
  panel extension itself is opt-in via `--only ocrc` / the panel checkbox). An
  explicit `--only` may name any local extension id; unknown or unsafe ids fail
  with zero ssh.
- **Install-only by default (grants off)**: without `--grants` (or the panel's
  "carry grants" switch) the remote guest is installed/updated and its
  capabilities are left alone. `--grants` carries the control side's approved
  grants: the PUT body is the **union** of the remote guest's existing
  `capabilities.granted` and the carried grants (filtered to a non-empty
  `capabilities.requested` list when the remote guest declares one); grants
  only ever grow, remote-only grants are never removed, and an empty union
  skips the PUT entirely — **we never send `granted: []`** (the endpoint
  replaces the whole set).
- **Non-destructive**: extensions are never uninstalled and remote-only
  extensions are never deleted. The push stages into
  `~/.ocrc/extensions/.<id>.stage.$$`, swaps into place, and restores the
  previous tree if the swap fails; `.git` is excluded from the tar stream.
  After a successful install the extension is read back from `GET /api/guests`
  and checked for id/version/grants before the run counts as ok.
- **Remote dependency**: the remote openchamber's loopback API is spoken to
  with the remote's `curl` (same dependency as the component installer); a
  missing `curl` fails with an explicit message. The UI password travels only
  in the base64 login body inside the ssh-stdin script (never argv, never
  logged, never returned). `extensions.json` is never written on the remote.
- **Honesty**: an unreachable remote, a missing UI password or a failed guest
  API read returns `ok:false` and marks every entry `unknown` — "could not
  ask" is never shown as "not installed". Without `--grants`, local approved
  grants are shown as "not carried".
- **Undo**: there is no remote uninstall from ocrc; re-sync to update, or
  remove the extension in the remote openchamber UI. The staged swap's
  previous tree is restored automatically if the final `mv` fails.

**OpenChamber preferences carry (control side → remote `~/.config/openchamber`)**

```bash
ocrc remote prefs <id> [--json]                            # read-only: carry plan per file
ocrc remote sync-prefs <id> [--dry-run]                    # carry all four files present locally
ocrc remote sync-prefs <id> --only settings.json --only preferences.json
```

Four files are planned and carried (the control side's copies are read-only
inputs; the remote `~/.config/openchamber` is created with `mkdir -p` when it
does not exist yet):

| File | Rule |
|---|---|
| `settings.json` | Remote ∪ filtered local (`{...remote, ...localFiltered}`): local wins, **remote-only keys survive** (including a blocked key the remote already holds), and machine-local/credential keys never enter. The blacklist lives in `src/core/openchamber-prefs.ts` (`SETTINGS_BLOCKED_KEYS`, `SETTINGS_BLOCKED_PREFIXES`, `SETTINGS_DEVICE_LOCAL_KEYS`); upstream additions of machine-only keys must update those tables. |
| `preferences.json` | Fields-level merge: `{...remoteDoc, version: 1, fields: {...remoteFields, ...localFields}}` — local fields win, remote-only fields and unknown top-level keys survive. `updatedAt` is ignored when comparing/reading back (including `surfaces.*.updatedAt`). |
| `routing.json` | Local text verbatim (remote schema is strict; no merge). Remote-only top-level keys are replaced and the plan says `will be dropped: <keys>`. |
| `plugin-switches.json` | Local text verbatim, plus `plugin-switches.json.last-good` (local `.last-good` when present, otherwise the same text as the main file). Remote-only top-level keys / a differing `disabled` list are named in the plan detail. |

- **Default selection**: every file present on the control side; explicitly
  naming a file that is missing locally fails with zero ssh. A missing remote
  JSON file is `new`.
- **Backup + read-back**: before replacing, existing remote files are copied to
  `~/.ocrc/backups/openchamber-prefs/<timestamp>/` (directory 0700, files
  0600), then the staged files are moved into place atomically (files 0600).
  After a 2s settle the files are read back and compared: settings must deep-equal
  the merged document, preferences must contain every local field with equal
  values (remote extra fields are kept and noted), routing/plugin-switches/
  `.last-good` must deep-equal the expected documents. Mismatch fails the run
  with the backup path and the restore line.
- **Refusals (zero writes)**: control-side `settings.json`/`preferences.json`
  (or a selected file) that is invalid JSON, or any **remote** selected JSON
  file that is corrupt — the detail names the file. Remote JSON is never
  silently overwritten when unreadable.
- **When it takes effect**: remote openchamber re-reads `settings.json` /
  `preferences.json` on each request and watches them, so external writes apply
  without a restart; "settings will update N keys" is shown for a merge.
  `plugin-switches.json` denials only refresh the managed config after the
  instance refreshes or restarts (the success notes say so). `routing.json` is
  read per request with no cache.
- **Restore/undo** (remote, via ssh): each backup directory holds the previous
  files, e.g.
  `ssh <host> 'cp -p ~/.ocrc/backups/openchamber-prefs/<timestamp>/settings.json ~/.config/openchamber/settings.json'`.
  Backups are kept; ocrc never deletes remote files or remote-only keys.

**Change and rollback**

- Restore remote openchamber preference files from a carry backup:
  `ssh <host> 'cp -p ~/.ocrc/backups/openchamber-prefs/<timestamp>/<file> ~/.config/openchamber/<file>'`
  (backups live under the remote home, directory 0700 / files 0600).
- Change version: `ocrc remote apply <id> --app-version 2.4.0 --engine-version 2.1.0`
  (the old tree is kept as `<prefix>.ocrc-bak` automatically).
- Engine only: same with `--engine-version`; or place the engine on the peer
  first and pass `--engine-path <absolute path>` (the pin is validated; a
  non-v2 version is refused outright).
- Turn off the egress relay: `ocrc remote proxy <id> off` + `ocrc remote down/up`
  (the serve process's env is only dropped on the next start).
- Remove everything: `ocrc remote down <id>` →
  `ssh <host> 'rm -rf ~/.ocrc/remote'` → `ocrc remote remove <id>` → delete
  the `~/.ocrc/remote-instances.json` record and `~/.ocrc/remote-relay.log`.
  The peer's pre-existing opencode is untouched throughout.

**Troubleshooting**

- `plan` says the version does not satisfy the requirement (v2 needed): the
  peer only has v1 (or none) — `apply` pushes our pinned v2 to
  `~/.ocrc/remote/engine/opencode`.
- `up` says the local port is taken but the holder has no `-R` egress relay:
  probably a tunnel left by an older command (no `-R`); stop it, then `up`.
- Terminal unavailable (common on EL7): the instance's node-pty prebuild needs
  `GLIBC_2.28` (host glibc 2.17) — **swapping libstdc++ does not fix it**.
  `ocrc remote plan` states this honestly in its checks. The real fix is
  `scripts/remote-node-pty-glibc217.sh <ssh-target>`: rebuild node-pty on the
  peer with devtoolset against the host glibc (`-static-libstdc++`), replace
  the prebuild and keep `.official-glibc228.bak`; `--verify` asserts the
  symbol ceiling and spawns a real PTY; `--rollback` restores.
  **Re-run after an openchamber version change.**
- **Dictation**: the local STT engine is unavailable on EL7 (needs a newer
  GLIBC; not rebuilt). Set the instance's dictation provider to
  `openai-compatible` (pointing at an OpenAI-compatible STT endpoint); with it
  selected the local engine is not loaded.
- The peer engine has no egress: `relay-status <id>` for the port and log.
  `-R` and `-L` share **one ssh**, so a dead tunnel kills the relay too; under
  supervision (panel/`supervise`) it reconnects automatically; the CLI's `up`
  tunnel is detached and will not come back after a reboot (run `up` or
  `supervise` again).
- Phone cannot see it: the control side must listen on an address the phone
  can reach (see the public-access notes); remember the phone's `127.0.0.1` is
  the phone itself.

## Enterprise intranet scenarios (air-gapped / proxied)

Three things — two are configuration, one is free:

**A. LLM requests egress through the corporate proxy** (the wizard's
"corporate proxy" field group, stored in remotes.json at 0600):

- `HTTP_PROXY` / `HTTPS_PROXY`: injected into the remote serve process (both
  cases).
- `NO_PROXY`: empty auto-sets `127.0.0.1,localhost`; a custom value still gets
  these two **force-appended** — tunnel and ocrc→serve loopback traffic must
  never ride the corporate proxy.
- `CA certificate path (remote)`: lets the remote trust the corporate
  gateway's MITM certificate (`NODE_EXTRA_CA_CERTS`).
- Model gateway: opencode providers support `options.baseURL` overrides —
  point the peer `opencode.json`'s provider at the corporate LLM gateway and
  push it with **sync-config**.

**B. Control channel through a jump host**: zero development. A `~/.ssh/config`
ProxyJump is inherited automatically because ocrc uses system ssh:

```
Host airgapped-01
    HostName 198.51.100.11
    ProxyJump bastion.corp
```

**C. Offline install**: with no peer internet, provisioning automatically
falls back to **scp of local binaries** (same official artifact, matching
platform, pinned to the local versions; cross-architecture is refused). The
"connecting" log in the wizard shows `falling back to scp`.

Credential sync (`sync-auth`) and config sync (`sync-config`) both ride the
ssh channel and never need the public internet; a proxy URL containing
credentials is shown redacted by the panel.

**Credential discipline (before pasting logs / taking backups)**

| File | What may be inside | Permissions |
|---|---|---|
| `~/.ocrc/remote-instances.json` | **SSH passwords (plaintext, when the password profile is used)**, instance UI passwords | 0600 (effective on POSIX; **on Windows an ACL decides, not 0600**) |
| `~/.ocrc/remote-instances.json`'s `.tmp` | same (mid-write state) | 0600 |
| `~/.config/openchamber/settings.json` (**the desktop shell's own** — we never write it) | the shell's stored `auth.sshPassword` (plaintext) | decided by the desktop shell |
| Peer `~/.local/share/opencode/auth.json` | provider API keys (the copy we synced) | we write 0600 |
| Peer `~/.config/opencode/opencode.json(.jsonc)` | config; **literal MCP `environment` secrets are rewritten to `{env:VAR}`**, values never land in the file | the peer's own permissions |

- `ocrc remote list --json`, the panel API, and `config-diff` output **never
  echo** passwords (only the `hasSshPassword`/`hasUiPassword` booleans).
- `ocrc remote connect <id>` and the panel's *Show UI password* **print the
  instance UI password in plaintext** — that is a control-side local read;
  do not paste the output into tickets/screenshots.
- The password profile's password reaches the ssh helper only via the
  environment (`OPENCHAMBER_SSH_ASKPASS_VALUE`); **the helper script contains
  no secrets** — but `ps` can see a child process's environment (same user),
  so do not use the password profile on shared machines.
- Before backing up `~/.ocrc`, make sure the destination is equally private;
  **it never goes into a repository**.

## Environment variables

| Variable | Default | Notes |
|------|------|------|
| `OCRC_HOME` | `~/.ocrc` | State directory (instance records, artifact cache, forward markers, logs) |
| `OCRC_PACK_DIR` | — | Flat mirror directory: offline deploys take `ocrc-openchamber-pack-*` from here instead of the registry |
| `OCRC_REGISTRY` / `OCRC_CACHE_DIR` | — | Fixture registry / cache dir used by the acceptance script (product paths never set these) |
| `OCRC_V2_PIN` | — (dynamic following when unset) | Runtime-line engine pin override (priority: `<OCRC_HOME>/bin-cache/manifest.json` > this variable > dynamic following). The same-named GitHub Actions repo variable only feeds the CI line (`engine-pin.yml`); the two never connect |
| `OPENCODE_SERVER_PASSWORD` | — | Carried by forwards/probes when the peer engine enables Basic auth |
| `LOG_LEVEL` | `warn` | `debug` is more verbose; file-only — stdout would pollute the TUI |

The panel service is spawned by openchamber and reads only the two variables
it provides (`OPENCHAMBER_SERVICE_PORT` / `OPENCHAMBER_SERVICE_TOKEN`) — never
set them by hand.

## Diagnostics quick reference

```bash
ocrc remote status <id>                    # state + egress decision + forward holders
ocrc remote peerlog <id>                   # both peer logs (our instance.log + the peer openchamber's)
ocrc remote proxy-log ~/.ocrc/remote-relay.log   # did the peer really ride our relay
ocrc remote plan <id>                      # read-only: connection / environment / engine version / install steps
```

Panel equivalents: the card's *Details* for ports/paths/forwards/probe/last
result, *Logs* for all three places. When the service is unreachable, the
panel banner says it cannot reach the OCRC background service and names
"restart the OpenChamber desktop app" as the next step; the status rail says
the same — it **never** pretends to be an empty list.

## Build and test (source development)

```bash
npm install && npm run build      # CLI (tsc); zero runtime dependencies
npm test                          # 915 tests (the instance line; 1 runtime-conditional skip)
npm run typecheck && npm run typecheck:tests
npm run preflight                 # before committing (lint/doc links + rebuild the ocrc extension +
                                  # three typechecks + CLI/extension suites + coverage floor +
                                  # guest/style gates + artifact staging)

npm --prefix extensions/ocrc test          # extension suite, 325 tests (includes en/zh-CN rendering assertions)
bash scripts/accept-remote-instance.sh --target user@host   # real-peer end-to-end acceptance
```

CI (`.github/workflows/ci.yml`) runs: typechecks (CLI + test tree), CLI tests,
the release-gate suite, extension typecheck/test/build, extension dist
consistency, guest bundle invariants, the style-token gate, and the four
publication hygiene gates (oss-hygiene against the checked-in baseline,
gitleaks, actionlint, zizmor — semantics and the baseline-update flow are in
[CONTRIBUTING.md](../CONTRIBUTING.md) "Hard gates"; the weekly schedule
sweeps the full gitleaks history). Local `preflight` runs the same set.
