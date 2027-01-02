# OCRC — orientation for AI agents

**One line:** this repo does one thing — install a complete openchamber on a remote Linux
machine, start it, pair it into the desktop app, and keep its config and credentials in sync.
Everything else (the former cockpit generation) was removed from the repository; the product
boundary lives in [docs/PRODUCT.md](docs/PRODUCT.md) — read it before proposing a feature.

## Naming and artifacts

- Brand **OCRC**; every machine identifier is plain `ocrc`: CLI command `ocrc`, npm package
  `@bd7pil/ocrc`, extension directory `extensions/ocrc`, `panel.id = ocrc`, release asset
  `ocrc.zip`, stable tag `vX.Y.Z` (npm and the extension share the version and the same release
  pipeline), mirror branch `ocrc`.
- Pack artifacts are versioned in the filename because they are addressed from a flat mirror
  directory: `ocrc-openchamber-pack-<ver>-linux-x64-<tier>.tar.gz` (`OCRC_PACK_DIR`). Tag-addressed
  artifacts lean on the tag instead: `ocrc.zip` is pinned to the same-name `vX.Y.Z` Release and
  the `ocrc-latest` channel; legacy per-extension tags were removed from the remote on
  2026-12-26.
- Extension installs are URL-paste installs: the git form (`https://github.com/BD7PIL/ocrc#ocrc`)
  self-updates; the zip form is pinned and does not.
- The `panel.id` changed once (rename to `ocrc`): pre-rename installs (id `ocrc-remote`) hold a
  *different* extension and must be uninstalled before installing this one.

## Repo map

| Location | What it is |
| --- | --- |
| `extensions/ocrc/` | Panel extension: `panel/` (server list), `status/` (read-only right-rail readout), `service/` (the host-side process allowed to run ssh; two routes `/health` + `/remote-instance`). Build artifacts are committed so a folder install needs no build. |
| `src/core/` | Instance line: `remote-instance*` (arg builders / gates / bridge / push / egress proxy), `remote-instances` (store), `remote-instance-bootstrap` (the sequencer), `instance-config` + `config-merge` (config sync), `components` (manifest-driven assembly), `forward-ownership` (forward holder markers), `ssh-askpass`, `bin-cache` (artifact cache). |
| Component source | The control side's `~/.config/opencode/opencode.json(c)` `plugins` array — `--with-components` reads it; there is no in-repo component list. Entries with a `provision.json` install as packages; config sync leaves exactly one directory entry per component on the peer. |
| `src/cli/remote.ts` | `ocrc remote …` — the headless equivalent of the panel. `bootstrap` only sequences the other steps; it adds no capability of its own. |
| Engine pin | Two unconnected lines: CI = the GitHub Actions repo variable `OCRC_V2_PIN` (read/written by `engine-pin.yml`); runtime = the controlled side's `bin-cache` `manifest.json` (no in-repo producer). |
| `scripts/` | `accept-remote-instance.sh` (real-peer acceptance), `preflight.mjs` (pre-commit gate), `check-guest-bundles.mjs`, `check-style-tokens.mjs`, `build-app-pack.mjs`, `release/` (the trusted release scripts shared by the workflows and `tests/release/`), and the EL7 node-pty rebuild script. |
| `docs/` | [PRODUCT](docs/PRODUCT.md) (boundary) · [ARCHITECTURE](docs/ARCHITECTURE.md) (how it fits together + absorbed design contracts) · [OPS](docs/OPS.md) (operations) · `motion-design.md` and `design/` (current design contracts). |

## Development

```bash
npm install && npm run build          # CLI (tsc); zero runtime dependencies
npm test                              # 915 tests (the instance line; 1 runtime-conditional skip)
npm run test:coverage && npm run check:coverage   # coverage floors in scripts/coverage-baseline.json
npm run typecheck && npm run typecheck:tests
node --test tests/release/ocrc-release.test.mjs   # release-gate logic, 124 tests (zero-dep node --test)
npm run preflight                     # before committing: lint + doc links + extension rebuild +
                                      # three typechecks + both suites + release-gate tests +
                                      # coverage floor + guest/style gates + artifact staging
npm --prefix extensions/ocrc test     # extension suite, 323 tests (includes en/zh-CN rendering assertions)
bash scripts/accept-remote-instance.sh --target user@host   # real-peer end-to-end acceptance
```

`npm run preflight` is the gate that matters. After editing anything under `extensions/*/src/`,
the committed artifacts must be rebuilt (preflight does it) — otherwise CI's dist-consistency
check fails.

**Panel/status UI changes** follow the acceptance contract in
[CONTRIBUTING.md](CONTRIBUTING.md) ("For panel or status changes"): bilingual rendering tests +
`check-guest-bundles.mjs` + `check-style-tokens.mjs` + a visual pass in the desktop host.

## Writing conventions (public tree)

- **Language.** Documentation, source comments, logs and error messages, CLI output, workflow
  comments and test titles are **English-only**. The extension UI is bilingual (`en` / `zh-CN`)
  through per-locale word-list files under `extensions/ocrc/src/shared/locales/`; that zh-CN word
  list is the only file in the repository allowed to carry Chinese.
- **No internal codenames or process records.** No internal project/plan/section identifiers, no
  review-round numbering, no decision or process narrative. The public tree carries technical
  statements only; history lives in [CHANGELOG.md](CHANGELOG.md).
- **Removal, not banners.** Superseded material is deleted from the tree rather than annotated.
  A statement that no longer matches the code is a bug: fix it or delete it.
- **No real values anywhere.** Example hosts and addresses use RFC 5737 documentation ranges or
  `example.com`; fixtures that must exercise private-range classification use the reserved
  synthetic segment `10.255.0.x`, labeled as synthetic in a comment. No personal paths,
  hostnames, aliases or credential-shaped values in docs, fixtures or examples.

## More for humans

[CONTRIBUTING.md](CONTRIBUTING.md) (build, gates, real-peer acceptance methodology) ·
[README.md](README.md) (product overview and install) · [SECURITY.md](SECURITY.md) (reporting) ·
[docs/README.md](docs/README.md) (documentation index).
