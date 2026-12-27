# Security Policy

## Reporting a vulnerability

Use GitHub's **[private vulnerability reporting](https://github.com/BD7PIL/ocrc/security/advisories/new)**
(Security tab → Report a vulnerability). Please do not open a public issue for a
security problem.

## Response targets

- Acknowledge within 48 hours
- Patch high-severity issues within 14 days
- Patch other issues within 30 days

## Scope

ocrc provisions and drives a remote openchamber instance over SSH. The security
boundaries are:

- **SSH credentials** used to reach the controlled host (key or password).
- **The remote instance's UI password** and the single-use pairing link.
- **The control-side egress relay** — the controlled host can reach its own
  loopback through it, so the target allowlist is a security boundary.
- **Provider credentials** synced by `sync-auth`: written `0600` on the peer,
  never printed, never copied into a config file.

In scope: bypassing the engine v2 gate, writing outside the documented remote
paths, leaking a credential into logs or config, the relay accepting a
non-allowlisted target, and the extension service executing anything beyond the
documented `ssh` commands.

Out of scope: vulnerabilities in opencode, openchamber, or model providers —
report those upstream.

## Committed extension artifacts (Binary-Artifacts exception)

Automated supply-chain scorecards flag committed build outputs (OpenSSF
Scorecard's `Binary-Artifacts` check reports this repository). The flag is a
deliberate, documented exception:

- The extension is a **zero-build folder install** — the desktop app installs
  it by copying a directory, so the build outputs (`panel/`, `status/`,
  `service/`, `shared/` under `extensions/ocrc/`) must be present in the tree.
- The `#ocrc` git-install channel is published by `git subtree split` **without
  any build step**; without committed artifacts the self-update channel would
  not exist.
- The committed bytes are built from the same commit's sources (CI's
  dist-consistency check fails on drift) and are covered by the guest-bundle,
  style-token and hygiene gates. No other binary ships: the npm package is
  pure TypeScript transpiled at publish time, and the npm publish pipeline
  builds from the verified source commit only.

## History replacement notice

This repository was deleted and recreated under the same name on 2026-12-28
with a clean, audited tree; ALL prior git history, pull-request refs and
workflow-run history were removed together with the old repository, and stars,
issues and pull-request conversations were not migrated. Former cloners must
treat any retained copy of the earlier repository as containing personal
infrastructure details. Nothing in the current tree carries credentials or
private values; if you believe you found residual material in the current
history, please report it via private vulnerability reporting.
