# Documentation index

The product is one line: **provision and drive a complete openchamber instance
on a remote Linux host, pair it into the desktop app, and keep its config and
credentials in sync.** Everything here describes the current code; the tree
carries no internal process records.

## Current (kept in sync with the code)

| Document | What it answers |
| --- | --- |
| [PRODUCT.md](PRODUCT.md) | What is in scope and what is explicitly not. Read before proposing a feature. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the control side, the service process, the tunnel and the peer fit together — plus the design contracts absorbed from the removed internal decision records (final section). |
| [OPS.md](OPS.md) | How to install, operate, upgrade, diagnose; bootstrap and its exit codes. |
| [motion-design.md](motion-design.md) | The motion/animation contract referenced by the panel CSS, components and the style checks. |
| [design/panel-tokens-2026-10-24.md](design/panel-tokens-2026-10-24.md) | The guest visual contract: where tokens come from, value-range rules, the density-tier type scale. |
| [../AGENTS.md](../AGENTS.md) | Orientation for AI agents: naming, repo map, dev rules, writing conventions. |
| [../README.md](../README.md) | User-facing overview and the one-command path. |
| [../CHANGELOG.md](../CHANGELOG.md) | User-visible changes, newest first. |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | How to build, test and accept changes (incl. the real-peer acceptance methodology and the public-repo writing conventions). |
