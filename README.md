# OCRC — provision and drive remote openchamber instances

**One machine runs the panel, another machine runs the work.** The control side is the
**openchamber desktop app** (Win/Mac) with the **OCRC** extension; the controlled side runs a
full **openchamber** instance that we install for it — runtime, a pinned opencode, and the app
itself — reachable either directly or through the control side, depending on what that machine
can reach. You then pair it and it shows up in the app as **another OpenChamber server**.

> Status: this is the whole product. Verified end to end on two peer classes — a RHEL 7 box
> with **no outbound network** (relayed through the control side) and an Ubuntu box with its own
> internet (direct). Everything else ocrc used to be — its own Telegram/Web cockpit, workflows,
> schedules, skills, engine-level remote hosts — was removed from this repo and is being rebuilt
> as separate openchamber extensions elsewhere (see [docs/PRODUCT.md](docs/PRODUCT.md) for the
> boundary).

[![Release (pack)](https://img.shields.io/github/v/release/BD7PIL/ocrc?color=10b981)](https://github.com/BD7PIL/ocrc/releases)
[![License: MIT](https://img.shields.io/github/license/BD7PIL/ocrc?color=10b981)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/BD7PIL/ocrc/ci.yml?branch=main&label=CI)](https://github.com/BD7PIL/ocrc/actions)

npm `@bd7pil/ocrc@next` · CLI `ocrc` · state `~/.ocrc/` · extension `extensions/ocrc`

## Versions

| Artifact | Current |
|---|---|
| CLI / npm (stable, unified release) | `0.27.0` — npm and the OpenChamber extension ship **together**, one `vX.Y.Z` tag, one pipeline (closed by default until the go-live preconditions in [docs/OPS.md](docs/OPS.md) are met) |
| CLI / npm (`next`) | `2.0.0-alpha.26` — the 2.0 line stays on `next`, untouched by stable releases |
| OpenChamber extension | `0.27.0` (same number as npm, released together) |
| OpenChamber pack | `2.11.2` |
| Components | whatever the control side's `opencode.json(c)` `plugins` lists (`--with-components`); entries with a `provision.json` ship as packages |

## What it does

- **Installs a whole cockpit on the other machine.** Runtime, a pinned opencode, and openchamber
  itself, pushed over ssh — the remote machine needs no internet and no package manager
  (`push`), or we adopt what is already installed (`reuse`) without writing a byte.
- **Decides egress by probing, not by a setting.** We ask the controlled machine whether it can
  reach a model catalogue; if it cannot, its engine talks through a relay leg on the control side
  (`-R` + a local proxy). The card and the status rail always show which of the two is in effect,
  and why.
- **Takes identity from upstream.** A pairing link (one-time, per-device, revocable) is pasted
  into the app's server list → **Import link**; the machine appears under *other OpenChamber
  servers*. We store no credentials for it.
- **Keeps config and credentials in sync.** Diff this machine's `~/.config/opencode` against the
  remote's, push files, deep-merge the config document, ship `auth.json` over stdin at 0600 —
  with deletions opt-in per item and `.ocrc-bak` backups.
- **Assembles components it does not know.** `--with-components` reads the control side's own
  `opencode.json(c)` `plugins` array — there is no ocrc-maintained component list. Entries whose
  bytes carry a `provision.json` (engine plugin, optional artifacts, console extension) are fetched,
  pushed and installed, and their peer entry becomes the installed directory; npm specs without a
  `provision.json` are only synced as entries for the peer's engine to self-install; control-side
  local paths are never written to the peer. Adding a component is a manifest, not an ocrc change;
  pin exact versions in the config (the engine auto-upgrades `@latest`/range specs).
- **One name, one repo.** Brand `OCRC`; machine identifiers are just `ocrc` — extension
  directory, `panel.id`, release asset, tags, mirror branch. The rename changed `panel.id`,
  so installs made before it hold a *different* extension: uninstall the old one
  (id `ocrc-remote`) in Settings → Extensions before installing this one — the old
  service process does not go away on its own.

## Install the extension

Settings → Extensions → paste a URL:

```
https://github.com/BD7PIL/ocrc#ocrc        # git install — the app can update it for you
https://github.com/BD7PIL/ocrc/releases/download/ocrc-latest/ocrc.zip   # pinned, no self-update
```

The git form is the only shape openchamber self-updates: the extension lives at the root of the
`ocrc` branch (`git subtree split` publishes it — now the mirror job of the unified release
pipeline), which is what the app's update check needs. The version in `extensions/ocrc/package.json`
**is** the update signal — a release that does not bump it is invisible to git-installed copies.
Since the unified release, npm `@bd7pil/ocrc` and this extension always carry the **same version**,
shipped together by one `vX.Y.Z` tag and one pipeline (`.github/workflows/release.yml`); the
fixed zip rides the same-name `vX.Y.Z` GitHub Release and the `ocrc-latest` channel (the old
per-extension `ocrc-<ver>` tags were removed from the remote on 2026-12-26). Then approve the
**service** capability once (the extension runs `ssh` on the host); an in-app update asks again.

The five workflows (`ci`, `release-request`, `release`, `engine-pin`, `app-pack`) are tabulated
in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (CI and artifacts).

> An older install with `panel.id = ocrc-remote` (≤ 0.8.2) is a *different* extension: remove it
> before installing this one, or both stay in the list.

## Use it

1. **Add server** — ssh target, login (key or password), install mode, network mode. The login
   form quick-picks local ssh identities: `~/.ssh/config` aliases show their `user@host:port`,
   stay searchable, land a linked-Host badge with a read-only summary of what the alias supplies
   (corrected once via a read-only `ssh -G`), and unlink themselves on any field edit — an escape
   button lands those values in the fields for explicit-field dialing. Derived
   values (compat tier, runtime, pins, bind) are shown, not asked: the target's glibc decides
   them.
2. **Review and install** — a read-only inspection first (uname, glibc, what is already there,
   what would be written, and the ssh-reachability verdict). Nothing is written until you confirm
   in that card.
3. **Start** — the instance runs on the remote loopback; the control side holds the forward.
4. **Create pairing link → Copy link** — paste it into the app's **Import link** and confirm.
   (The panel cannot open `openchamber://` itself: the guest bridge only forwards http/https
   URLs.)
5. **Config diff and sync** — diff, then push files / merge the config / ship credentials, as
   above.

The status rail (right edge of the app) is a read-only readout, one line per machine: state,
OpenChamber version, and `direct` / `relayed through this machine`.

## CLI

The same library's headless entry — for machines without a panel (Node.js >= 20):

```bash
npm i -g @bd7pil/ocrc@next   # the 2.0 line is on the `next` tag; `latest` still names the legacy
                             # 0.26 line until the unified 0.27.0 stable line starts shipping
                             # (the production switch is off by default — see docs/OPS.md)
ocrc remote add --host H [--user U] [--ssh-auth key|password] [--egress auto|relay|direct]
                        [--provision push|reuse] [--instance-port 2610] [--local-port 4610]
ocrc remote list|status <id>
ocrc remote plan <id>                # read-only dry run: ssh, environment, engine gate, actions
ocrc remote apply <id> [--force]     # push runtime + pinned opencode + app
                        [--with-components | --component <dir|tgz|spec>]
                                     # + each component's provision.json (plugin/artifacts/console)
ocrc remote up|down <id>             # start / stop (relay leg + forwards come with it);
                                     # up auto-provisions missing runtime/app/engine first
                                     # (--yes for non-interactive, --no-provision to skip)
ocrc remote pairlink <id>            # one-time pairing link
ocrc remote config-diff|sync-config|sync-auth <id>
ocrc remote extensions <id> [--json]   # control-side openchamber extensions + remote state (read-only)
ocrc remote sync-extensions <id> [--only <ext-id>]... [--grants] [--dry-run]
                                      # install via the remote openchamber extension API (install-only by default)
ocrc remote prefs <id> [--json]        # openchamber preference carry plan (read-only)
ocrc remote sync-prefs <id> [--only <file>]... [--dry-run]
                                      # carry settings/preferences/routing/plugin-switches (backed up first)
ocrc remote peerlog <id> | logs <id> | upgrade <id> | remove <id>
ocrc remote rollback <id>             # back to the retained previous version slot + restart + health check
ocrc remote prune <id> [--dry-run]    # drop retained old version slots; the running version is never touched
ocrc remote upgrade <id> [--to V] [--keep-old]   # successful upgrades auto-prune old slots (--keep-old keeps them)
ocrc remote prepare [--app-version V]        # pre-fetch packs on the control side
ocrc remote bootstrap <id> --with-components --yes   # the whole takeover, in order
ocrc remote offline-proof | trace-check F    # prove an install made no outbound calls
```

## One command from Windows

`ocrc remote bootstrap` is a sequencer over the commands above, not a new capability:

```
record → plan → apply → sync-auth → sync-config → up → pairlink
```

```bash
# first look — read-only, writes nothing to the peer
ocrc remote bootstrap user@host --with-components --dry-run

# the takeover
ocrc remote bootstrap user@host --with-components --yes
```

What it does differently from running the seven commands yourself:

- **Only the fields you named are written.** An existing record keeps its `uiPassword`, pinned
  engine path, ports and stored ssh password; `--target` registers the host first, then drives it.
- **Fatal vs warning steps.** A failed `plan`/`apply`/`up` stops the sequence and exits 1. A
  missing local `auth.json`, a config merge problem, or a failed pairing link is printed as `WARN`
  and the rest still runs.
- **No silent writes.** Without `--yes`, a TTY asks `[y/N]`; a non-TTY run refuses (use
  `--dry-run` to preview).
- **The pairing link pops the desktop.** When the `pairlink` step succeeds, the one-time link is
  handed straight to the OS protocol handler (`cmd /c start` on Windows — reaching the registered
  `openchamber://` handler — `open` on macOS, `xdg-open` elsewhere), so the OpenChamber desktop
  opens its pair confirmation without a manual copy-paste. Headless boxes: `--no-open-pairlink`.
  A failed launch is one stderr line, never a failed takeover. This is CLI-only by design: the
  panel host validates extension open-url payloads as http(s), so a `openchamber://` deep link can
  only ever be fired from here.

It does **not** touch an engine the host already adopted (the instance lives under `~/.ocrc`), does
not install a desktop extension, and cannot make Windows the controlled side — the peer must be
Linux.

## Compatibility

| | |
|---|---|
| opencode | the packed peer engine is **v2** (`2.0.32`); the v2 gate is enforced (`major=2`, `>= 2.0.20`) |
| controlled side | Linux x86_64; **RHEL7 / glibc 2.17** is a supported floor (CI builds a legacy pack) |
| control side | Windows / macOS desktop app; the service runs on that host |
| ssh | system OpenSSH (ProxyJump / `~/.ssh/config` work as-is) |

## Development

```bash
npm install && npm run build         # CLI (tsc) — no runtime dependencies
npm test                             # 904 tests (the instance line; 1 runtime-conditional skip)
npm run test:coverage && npm run check:coverage
                                     # coverage gate: floors pinned in scripts/coverage-baseline.json
                                     # (global + src/cli/ + the bootstrap sequencer). Only raise a
                                     # floor together with the tests that raised it — never lower it.
npm run typecheck && npm run typecheck:tests
node --test tests/release/ocrc-release.test.mjs   # release-gate logic, 124 tests (zero-dep node --test;
                                                  # the modules the release workflows call; in ci.yml + preflight)
npm run preflight                    # BEFORE COMMITTING: lint, doc links, rebuilds the ocrc extension,
                                     # typechecks, tests, release-gate tests, coverage gate,
                                     # guest-bundle invariants, stages artifacts
```

The extension is the only thing installed from a URL, and its artifacts (`panel/ status/ service/
shared/`) are **committed** so a folder install needs no build — which is why `preflight` exists:
edit `src/` without rebuilding and CI's dist check fails.

> **Why committed bundles are kept (Binary-Artifacts exception).** Automated supply-chain
> scorecards flag committed build outputs (OpenSSF Scorecard's `Binary-Artifacts` check reports
> this repository). The flag is a deliberate, documented exception, not an oversight: the product
> is a **zero-build folder install** — the app installs the extension by copying a directory, and
> the `#ocrc` git-install channel is published by `git subtree split` **without any build step**, so
> the artifacts must be in the tree or the self-update channel dies. The committed bytes are
> built from the same commit's sources (CI's dist-consistency check fails on drift), are covered
> by the guest-bundle/style-token/hygiene gates, and no other binary ships: the npm package is
> pure TypeScript transpiled at publish time.

```bash
npm --prefix extensions/ocrc run typecheck && npm --prefix extensions/ocrc test   # 240 tests
bash scripts/accept-remote-instance.sh --target user@host   # end-to-end acceptance on a real peer
```

UI changes follow the acceptance contract in
[CONTRIBUTING.md](CONTRIBUTING.md) ("For panel or status changes"): bilingual
rendering tests + guest-bundle/style-token gates + a visual pass in the
desktop host.

Where to read next: [AGENTS.md](AGENTS.md) (orientation, naming, dev rules) ·
[docs/PRODUCT.md](docs/PRODUCT.md) (product boundaries — read this before proposing a feature) ·
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (how it fits together, plus the design contracts
absorbed from internal decision records) · [docs/OPS.md](docs/OPS.md) (operations, upgrades,
the egress verdict) · [docs/README.md](docs/README.md) (documentation index).

## Credits & license

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE). ocrc began as a fork of
[opencode-remote-control](https://github.com/agentjoey/opencode-remote-control) and has since been
rebuilt well past that origin; the panel is upstream
[openchamber](https://github.com/openchamber/openchamber) (used as-is, not forked).

Project links: [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) ·
[SECURITY.md](SECURITY.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) ·
[AGENTS.md](AGENTS.md) · [docs/PRODUCT.md](docs/PRODUCT.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ·
[docs/OPS.md](docs/OPS.md).

## History replacement notice

This repository was deleted and recreated under the same name on 2026-12-28
with a clean, audited tree. ALL prior git history, pull-request refs and
workflow-run history were removed together with the old repository; stars,
issues and pull-request conversations were not migrated. Former cloners must
treat any retained copy of the earlier repository as containing personal
infrastructure details.

The release face (Releases, tags and the `ocrc` install-channel branch) is
being rebuilt from this clean tree. Nothing in the current tree carries
credentials or private values; if you believe you found residual material,
report it via private vulnerability reporting.
