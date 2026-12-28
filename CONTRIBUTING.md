# Contributing to OCRC

Thanks for taking a look. OCRC does one thing: **provision and drive a complete
openchamber instance on a remote Linux host, then pair it into the desktop app
and keep its config and credentials in sync.** New features have to fit that
boundary — read [docs/PRODUCT.md](docs/PRODUCT.md) before proposing one. The
explicit non-goals list there is a decision record, not a suggestion list.

## Setup

Requirements: Node.js >= 20 and npm. The runtime package has **no runtime
dependencies** — everything under `src/` uses Node built-ins. Please keep it
that way; a new dependency needs a reason in the PR.

```bash
npm install
npm run build
npm test
```

## Checks before you open a PR

```bash
npm run typecheck         # src
npm run typecheck:tests   # tests are typechecked too
npm run lint              # Biome, lint-only (formatting is not enforced)
npm test                  # 894 tests (1 runtime-conditional skip)
npm run preflight         # rebuilds the ocrc extension + typechecks + tests + guest invariants
```

`npm run preflight` is the gate that matters. It rebuilds
`extensions/ocrc/panel|status|service|shared` from `src/`. Those artifacts are
committed so a folder install needs no build; editing `extensions/ocrc/src/`
without rebuilding makes CI's dist-consistency check fail.

For panel or status changes, the **UI acceptance contract** applies:

- the extension suite's **bilingual rendering tests** (`en` / `zh-CN`, jsdom)
  stay green;
- `npm run preflight` re-runs the guest-bundle invariants
  (`scripts/check-guest-bundles.mjs`) and the style-token gate
  (`scripts/check-style-tokens.mjs`);
- when the change is visible in the UI, give it one **visual pass in the real
  desktop host** before sending the PR (hierarchy / alignment / wrapping /
  clipping / contrast / terminology / flow).

## Tests

- Unit tests live in `tests/unit/*.test.ts` (Vitest): `npm test`, 894 tests
  (one runtime-conditional skip).
- The extension suite runs separately: `npm --prefix extensions/ocrc test` — 232 tests, including the `en` / `zh-CN` rendering assertions.
- The release-gate logic is a zero-dependency `node --test` suite:
  `node --test tests/release/ocrc-release.test.mjs`, 124 tests — the same
  modules the release workflows call; CI and `preflight` run it too.
- Add a test with each behaviour change; the suite is the contract for
  argument builders, config merging, gates and the bootstrap sequence.
- A test must not need a real peer. Real-machine acceptance uses
  `scripts/accept-remote-instance.sh --target user@host` and is run manually.

### Real-peer acceptance methodology

The end-to-end layer is a scripted acceptance run against a real peer, with
these ground rules:

- **Two-tier peer matrix.** Anything touching install or launch is exercised
  on both peer classes — a legacy tier (glibc 2.17, e.g. RHEL 7) and a modern
  tier (current glibc). `plan` picks the pack tier from the probed glibc;
  both tiers must reach `ACCEPTANCE OK`.
- **Layered discipline.** Pure unit tests (no network, no peer) cover every
  "fail honestly" branch — no ssh, missing artifact, checksum mismatch, port
  occupied, engine version rejected. Contract tests start the real local HTTP
  surface and assert status/error codes, the `confirm:true` gate, and that
  status never claims readiness while a forward is down.
- **The acceptance script is fail-fast and honest.** Steps for not-yet-
  implemented capabilities print an explicit `SKIP` — never a fake green. An
  "undecidable" probe result is never reported as success.
- **Offline is structural, then verified.** Remote scripts must contain zero
  egress commands (`ocrc remote offline-proof` asserts this structurally);
  a real run under a poisoned-proxy environment plus an strace verdict
  (`ocrc remote trace-check`) proves no non-loopback `connect()` happened.
- **No side effects on the peer.** Existing engines, configs and files on the
  target must be untouched (asserted by checksum); teardown restores the
  machine (`--teardown`, optionally `--purge`).
- **Capability acceptance is end-to-end.** The project browser must list the
  *peer's* directories and a prompt sent through the forwarded UI must appear
  in the *peer engine's* session list — that is the product's defining
  clause and it is accepted on a real machine, with a real message.

## Code style

- TypeScript strict mode; match the surrounding code rather than importing a
  new style.
- Comments explain **why** a rule exists (often a past failure), not what the
  next line does.
- Keep public functions typed and small.

## Public-repo writing conventions

These keep the tree publishable; the CI hygiene gate enforces the mechanical
parts.

- **Language.** Documentation, source comments, logs and error messages, CLI
  output, workflow comments and test titles are **English-only**. The extension
  UI is the one bilingual surface (`en` / `zh-CN`, via the word-list files under
  `extensions/ocrc/src/shared/locales/`); its zh-CN word list is the only file
  allowed to carry Chinese.
- **No internal codenames or process records.** No internal project, plan or
  section identifiers; no review-round numbering; no decision or process
  narrative in comments, docs or commit messages. State the technical fact
  instead. History belongs in [CHANGELOG.md](CHANGELOG.md).
- **Removal, not banners.** Superseded material is deleted from the tree rather
  than annotated as deprecated/historical. A statement that no longer matches
  the code is a bug: fix it or delete it.
- **No real values in examples or fixtures.** Hosts and addresses use RFC 5737
  documentation ranges or `example.com`. Fixtures that must exercise
  private-range classification use the reserved synthetic segment `10.255.0.x`,
  labeled as synthetic in a comment — never a documentation-range address, or
  the coverage would silently downgrade. No personal paths, hostnames, aliases
  or credential-shaped values anywhere.

## Hard gates (publication hygiene)

Four gates run in CI (`.github/workflows/ci.yml`) and locally through
`npm run preflight`. They are release-blocking, not advisory:

- **oss-hygiene** (`scripts/check-oss-hygiene.mjs`) — count-only scan of every
  git-tracked file for private-material shapes (home paths, identity forms,
  exact private-range addresses, key material, credential shapes, internal
  domains), internal process vocabulary, superseded workflow names, doc/test
  count drift, and CJK outside the bilingual word list (Unicode escapes are
  decoded before matching). It never prints or stores matched values.
- **gitleaks** — secret scanning. Pull requests scan the delta against the
  base; pushes and the weekly schedule sweep the full history.
- **actionlint** — schema/shell lint over `.github/workflows/`.
- **zizmor** — workflow security audit. Exactly two findings are accepted,
  both recorded risks: `dangerous-triggers` (the two-stage release line's
  `workflow_run` trigger, compensated by the release gate's server-side
  verification) and `adhoc-packages` (the publish job's npm upgrade, pinned
  inside the same step). Any other finding fails the job; if a risk is
  removed, drop its entry from the job's acceptance set in the same change.

### The hygiene baseline

`scripts/oss-hygiene-baseline.json` is the scanner's only tolerated exception
set, and the comparison is **exact**: a finding outside the baseline fails, a
count drift fails, and a baseline entry whose finding disappeared fails too —
update the baseline in the same change that made it stale. Entries are
restricted to generated registry metadata and verified library-level false
positives, each with a documented reason; never add prose, real values, or
path-convenience entries. The current entries are all generated bytes under
`extensions/ocrc/`: react-dom's bundled identifier RegExp carries CJK range
endpoint characters outside the UI word list (2 in the panel bundle, 2 in the
status bundle), and minifier/npm-metadata letter+digit tokens word-bound like
the banned internal codename shape (2 in the panel bundle, 1 in the extension
lockfile).

### Tuning discipline

Narrowing the scanner's vocabulary or adding exemptions respects a stop
condition: **a false-positive rate above 2% of active files means the rule is
too blunt — narrow the rule before shipping it, do not force the gate.** Every
rule carries synthetic positive and negative controls in the scanner's
self-test matrix (`node scripts/check-oss-hygiene.mjs --self-test`), which
asserts exact finding counts, so a calibration that silences real findings or
a tolerance that stopped working is caught there first.

### Repository-settings items (owner actions, not YAML)

Secret scanning, push protection, private vulnerability reporting, and
Dependabot security updates are GitHub repository settings, not files in this
tree. They are enabled outside the repo (push protection before any history
replacement); verify each is enabled after turning it on.

## Security rules (non-negotiable)

These are product constraints, not preferences:

- **Never write a secret into a config file.** Only `{env:VAR}` / `{file:path}`
  indirection is allowed. Secrets travel through the process environment
  (`OCRC_INSTANCE_ENV`) or `auth.json`.
- **Transport credentials (SSH keys/passwords) never leave the panel host.**
  They are stored in `~/.ocrc/remote-instances.json` (0600) and are never
  returned by the API.
- **No test traffic against a production engine.** Everything in this repo
  talks to an isolated stack (mock `:4098` + host `:4199`) or to a dedicated
  peer instance. Never kill or reconfigure an engine the user already adopted.
- **No code or prompt text from other projects.** Nothing is vendored from
  sibling or third-party projects without an explicit license reason (see
  `docs/PRODUCT.md`).
- Remote scripts must contain **zero egress commands** — `npm run
  offline-proof` is the structural check.

If a change needs one of these rules relaxed, open an issue first; the policy
is part of the product.

## Documentation

- `README.md` — what it is, install, the one-command path.
- `docs/PRODUCT.md` — boundaries; read before adding a feature.
- `docs/ARCHITECTURE.md`, `docs/OPS.md` — how it works, how to operate it.
- `docs/README.md` — the documentation index.
- `CHANGELOG.md` — user-visible changes, newest first, in English, following the
  [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.
- `AGENTS.md` — orientation for AI agents working in this repo.

Update the docs that would otherwise become false. The public tree carries no
internal process records: `docs/` holds only `PRODUCT.md`, `ARCHITECTURE.md`,
`OPS.md`, the index (`docs/README.md`), `motion-design.md` and the design
contract under `docs/design/`. Superseded material is removed from the tree
rather than banner-ed; the changelog keeps the user-visible history.

## Pull requests

- One logical change per commit; explain the failure the change fixes.
- Link the issue if there is one.
- CI must be green (lint, typecheck, tests, extension dist consistency, guest
  invariants).
- By contributing you agree that your changes are licensed under the MIT
  License of this repository.
