# Changelog

All notable changes to OCRC are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Earlier history.** This project started as opencode-remote-control (Telegram remote
> control, v0.1.0–v0.26.x) followed by a short-lived "cockpit" generation
> (2.0.0-alpha.1–alpha.7); on 2026-10-19 both were removed from the repository and the project
> converged into OCRC: provisioning and driving remote openchamber instances. The extension was
> renamed to `ocrc` (new `panel.id`) in the same convergence, so pre-rename installs must be
> uninstalled and reinstalled. Early-version details remain in git history only.

## [0.27.9] - 2027-01-03

### Fixed

- Extension updates no longer fail with "cannot replace the installed files" while the panel service is running. The panel host spawns the service with its CWD on the package root and swaps update checkouts in by renaming that directory — a rename Windows refuses while any process holds it as CWD — and the update flow's stop-then-swap window races the panel's status polls, which re-spawn the service mid-update and re-take the lock. The service now parks its CWD on the ocrc data root at startup (home directory as the last-resort fallback, never throwing), so the rename succeeds under a running service and the next spawn picks up the new checkout.

## [0.27.8] - 2027-01-02

### Added

- Discoverable in-row upgrade buttons in the card's `Details` disclosure for both OpenChamber and OpenCode, plus an OpenCode-only menu entry (`Upgrade OpenCode to Y`) when only the OpenCode engine trails the channel. OpenChamber app upgrade and OpenCode engine-only upgrade open distinct itemized confirmation modals (`role="alertdialog"`) showing version transitions and old-version-slot impact; engine-only upgrades send `{ engineOnly: true }`, omit the rollback switch, and never touch OpenChamber version slots.
- Dedicated `size="lg"` management dialogs (`role="dialog"`) for **Config & credentials** (`Config diff & sync`), **OpenChamber extensions**, and **OpenChamber preferences**, entered from three single-line compact summary rows (`Manage`) at the bottom of each server card. Zero SSH runs on mount; first open auto-fetches once and lifts fetched state and drafted edits onto per-card state so closing and reopening preserves selections without redundant SSH.
- Explicit pending-deletions preview row inside Config diff's `"What this sync will do"` summary block, covering checked remote files and config keys in singular/plural/zero forms across both locales.
- Panel-wide single-dialog exclusivity across servers, monotonic sequence guards (`configDiffSeqRef`, `extGateSeqRef`, `prefsGateSeqRef`), kind-guarded async completions, and inline `.oc-modal-confirm` destructive-plan confirmation blocks inside scrollable `.oc-modal-body` (with zero nested alertdialogs).

### Changed

- Replaced dense run-on upgrade/remove confirmation prose with itemized KV tables (`.oc-modal-kv`) and bordered option blocks (`.oc-modal-block`), upgraded dialog headings to proportional `calc(15rem / 14)` (`600`), softened the modal scrim to `rgba(0, 0, 0, 0.32)` paired with `backdrop-filter: blur(calc(2rem / 14))`, and added a stacked narrow-viewport (`<= 460px`) fallback for diff trees so management dialogs render without horizontal overflow at `354×640`.
- Hardened `KitModal` accessibility: consolidated Escape handling into a single document-level listener, added `tabIndex={-1}` fallback when every footer button is disabled, enforced `e.preventDefault()` first in the Tab trap with full disabled/aria-disabled/tabindex=-1/hidden/inert filtering and deterministic `current === -1` handling, and guarded focus restoration against disabled or detached triggers.
- Kept management dialog `Refresh` / `Refresh list` / `Refresh plan` buttons write-lock exempt while disarming stale armed confirmations on refresh or checkbox/grant edits.

### Fixed

- Fixed modal CSS cascade against SDK `.oc-sdk-popup` rules injected after `guest.css` using compound `.oc-sdk-popup.oc-modal` specificity, overlay flexbox centering + `box-sizing: border-box` width clamping (eliminating `.oc-in` transform jumps and `100vw` width math), scoped footer right-alignment (`.oc-modal-footer > .oc-row`), and scoped switch width override (`.oc-modal-block .oc-sdk-check[role='switch']`).
- Fixed core upgrade safety bugs: `decideUpgrade` now refuses explicit downgrades (`to < from`) via numeric semver comparison pointing to `rollback`; `bridge.ts` skips `sweep()` / `manager.prune()` on `engine-only` upgrades so OpenChamber version slots stay untouched; and `engineOnly: true` busts channel caches, refuses with zero writes if channel latest moved ahead of `appVersion`, refuses store-pin `noop` divergence explicitly, and refuses incompatible `to`/`keepOld` combinations.
- Fixed the panel's OpenChamber upgrade eligibility check to use numeric semver-newer (`isNewerSemver`) instead of `!==`, preventing false upgrade prompts when a local pin is newer than the channel.

## [0.27.7] - 2026-12-30

### Added

- Five self-drawn confirm popups on the server card, one generalized shell: the alert dialog gains a footer slot (the existing upgrade/remove modals keep working through the compatibility path), a busy state (confirm loading, cancel alive), an explicit initial-focus contract (the footer's cancel-side control, never "the first button in DOM order") and a Tab trap that reaches the kit-painted checkboxes and switches.
- Install confirmation is a popup now: the plan card's arm button opens an itemized dialog (the three-sentence body variant plus the full "what will happen" action list; FAIL rows render red and disable the confirm). The arm trigger no longer disables while another write runs — popup opens are read-only gestures and only the consent stays gated.
- Conditional gating for extensions sync and preferences carry: every click first reads a fresh read-only plan (a ctx-less dry-run — the trigger button shows an inline spinner with "Reading the plan…", never a modal). A provably safe plan (everything unchanged / new / same) runs immediately with no popup and no second click; a plan with any destructive row (would install / would update / would grant / changed / merged / unknown / missing-local) opens the popup showing that fresh plan, and the run starts only on confirm. The click-time selection snapshot — both the file set and the carry-grants flag — is what the real op runs, so a checkbox ticked while the gate read is in flight can never join it. The missing-local preference checkbox renders disabled (a file the control side does not have cannot be carried).
- Standalone "Clean up old versions" (new "···" menu item, every provisioned card): an itemized popup listing the old version directories that will be deleted and the kept slots worded record-faith ("the version this record last installed, and its repair backup"); zero victims is an honest dead end with the confirm disabled; an unreadable peer shows the popup's own failure banner with Retry.
- Remove-with-cleanup: the removal dialog is itemized in two zones — the record removal (stop first, `~/.ocrc/remote` untouched, forward tunnel and egress relay leg torn down with the stop) and an optional "also clean up old version directories on the remote machine" checkbox, enabled immediately, whose victims list is fetched lazily on first toggle-on. Confirm is disabled while that probe is in flight; a zero-victim landing keeps it enabled beside the honest "nothing to clear" row; an unreachable peer disables the checkbox with plain wording and removal stays available. The removal itself is one service-side job now (stop → prune → record removal, one verdict), and the verdict renders as a page-level banner that survives the card's death — success when cleanup verified, warning with the manager's own reason when the stop or the opted cleanup could not be performed/verified — dismissible with Done, bilingual. A panel switch mid-job recovers the same banner through job re-attach.
- Byte-weighted transfer progress on the operation console: installs and upgrades report real bytes per transfer (a segment-scoped percent under the active step, the exact per-transfer readout "app pack: 42% of this transfer" as the collapsed chip's middle slot, and an unclamped job aggregate in the console head whose label states its own basis — "of the transfer bytes already underway"); extension/preference syncs report bytes with the honest "total size unknown" line and no percent anywhere. Values are always exactly what the poll carried, never interpolated or clamped.

### Changed

- Extensions/preference gate reads, the cleanup plan and the remove popup's cleanup probe run without the write lock and without touching the operation console (read-only ssh work, the same exemption class as check-updates/logs); popup confirms still carry the write-lock reason, and a safe-plan gate that lands under a lock that appeared mid-read falls through to the popup instead of auto-starting a write.

## [0.27.6] - 2026-12-29

### Changed

- Picking a `~/.ssh/config` alias in the key quick-pick now fills the form with what the alias dials: host, login user, port and key path mirror the alias (the lazy `ssh -G` answer refines them in place), editing any of the four fields unlinks the alias and dials exactly what is filled, and the badge ✕ resets the whole pick. The read-only summary row and the "dial fields directly" escape button are gone.
- The alias-in-force marker de-grayed: it is now a bordered two-row chip on the transparent surface with a success-colored check (row 1: check + "Linked to Host X" + ✕ reset; row 2: the edit-unlink hint). The selected candidate row in the listbox carries an info-colored leading check on top of the host's selection fill, whose detail line inherits the selection foreground (opacity-muted).
- Install progress survives switching extension panels: returning to the page re-attaches the running job (step track and operation console keep living until the job settles, including one that finished while the page was away), and a check/start/install that throws — the peer going unreachable mid-install is the observed case — now lands a terminal state, so a card can no longer read "installing" forever next to an already-failed job.
- The head Refresh button now runs a live status probe per server and shows the verdict on the card: pass with the check time, failure with the manager's own reason — no more silent flash on an unreachable peer.
- The candidate list gained keyboard navigation (roving tabindex): ↑/↓ move focus, Home/End jump, Enter/Space pick, Tab leaves the list normally and re-entry lands on the last focused position, ↓/↑ on the filter input enter the list at the first/last option, and the position clamps when a filter edit shrinks the list. The filter input also separates its visible placeholder from its accessible label.
- The add/edit form footer follows the dialog convention: cancel sits left of the primary save/add button.
- Copy pass: the collapsed log toggle reads "Console log (N)"; the key-path and alias-filter placeholders carry the "…" hint; the extensions/preferences cards' resting summaries say the remote state has not been read yet instead of "unknown".
- Panel heading order is real markup now: "Servers" is the page heading (h1) and card titles are h2 — visuals unchanged. Icon-only controls gained accessible names (diff-tree carets, ignore-rule removal); the truncated card and status-rail server names expose their full text on hover; collapsible card bodies expose `aria-controls` from their heads.
- The confirm dialog clamps to the viewport: at narrow window widths it shrinks below its fixed width instead of overflowing, and a tall body scrolls while the title and the action row stay visible.
- The config-diff "Ignore" action stays visible on touch devices (no hover to reveal it).

### Fixed

- Fact-row labels no longer truncate the "OpenChamber" lead to "OpenChamb…"; the lead column is wide enough at the narrow acceptance width and at full panel width alike.
- The preview harness (dev tool) no longer ships hand-approximated host palettes: scripts/preview-theme.mjs generates the light/dark token tables from the real local openchamber host palettes (provenance in the generated blocks), and the add-form preview fixture injects the channel-latest pack version so the upgrade menu renders.

## [0.27.5] - 2026-12-28

### Added

- OpenChamber extension sync: `ocrc remote extensions <id>` (read-only listing of control-side extensions and their remote guest state) and `ocrc remote sync-extensions <id> [--only <ext-id>]... [--grants] [--dry-run]` push extension directories to `~/.ocrc/extensions/<id>` and install/update them through the remote OpenChamber's own guest extension API. Install-only by default (`--grants` opts in to carrying approved grants; the remote grant set only grows and an empty `granted` array is never sent); the remote `extensions.json` is never copied and remote-only extensions are never removed. The panel gains an unconditional **OpenChamber extensions** card (explicit Refresh, no automatic ssh).
- OpenChamber preference carry: `ocrc remote prefs <id>` and `ocrc remote sync-prefs <id> [--only <file>]... [--dry-run]` carry the control side's `settings.json` (remote ∪ filtered local; credential and machine-local keys never travel), `preferences.json` (field-level merge keeping remote-only fields/top-level keys), `routing.json` and `plugin-switches.json` (+ `.last-good`) to the remote `~/.config/openchamber`. Remote originals are backed up under `~/.ocrc/backups/openchamber-prefs/<timestamp>/`, writes are verified by read-back, corrupt JSON is refused with zero writes, and the panel gains an unconditional **OpenChamber preferences** card.

## [0.27.4] - 2026-12-28

### Added

- Live install progress: an install (apply) now reports its real sub-steps while running — environment probe, Node runtime, OpenCode, OpenChamber (and components when explicitly requested; reuse-installs show the three checks) — as a step track on the operation console with the current step spinning, finished steps ticked, a failed step in red, and an N/M counter. The step list is seeded from the record's install mode and flips only on real manager events fired at each deploy's own start/completion boundary; a stretch nothing can observe simply keeps the current step active — no invented percentages or timing estimates.

## [0.27.3] - 2026-12-28

### Fixed

- Picking a `~/.ssh/config` alias in the key quick-pick now shows the pick loudly (an alias-in-force marker line naming the alias sits right above the path field, in the same selection color as the chip) and stays picked: empty keystrokes on the path field (a focus poke, an IME composition, an autofill pass) no longer silently clear the alias, clicking the selected alias again is the explicit way back to the default identity, and a brand-new record created with an alias pick no longer loses the alias in the record store (the add path whitelisted the quick-pick fields away, so the record dialed the default key and login failed).
- The confirm dialog matches the host design language: the dialog no longer repaints the SDK popup layer it rides on — it inherits the host's float look (hairline edge, float radius and shadow, elevated surface) and keeps only the panel's density rhythm for padding/gap and the card-title tier for the title.

## [0.27.2] - 2026-12-28

### Fixed

- The removal/upgrade alert dialog reads as a proper modal: the overlay scrim is a fixed translucent black (dark in both themes, so the dialog lifts off the page instead of washing it grey), the dialog is an opaque elevated surface with its own raised shadow at 440 design px, the title sits one tier above the body, and the action row right-aligns.

## [0.27.1] - 2026-12-28

### Fixed

- The ssh quick-pick enumerates the real user `~/.ssh` again: the scan was pointed at the controller's data root (`~/.ocrc/.ssh`), where no identities ever exist, so key and config-alias candidates never appeared on real machines. The quick pick reads read-only metadata (key filenames and config aliases) and never touches private key contents.
- The credentials row no longer renders a dangling empty pair of parentheses after a probe-failure reason (a reason that already ends in its own parentheses no longer gets wrapped in another pair; en and zh-CN).

### Changed

- Removal and upgrade confirmations follow the standard WAI-ARIA APG alert-dialog pattern (role="alertdialog" over a non-interactive overlay): Escape and Cancel dismiss, initial focus lands on the least destructive action and returns to the trigger on close, and the destructive confirm uses the destructive variant.

## [0.27.0] - 2026-12-26

### Added

- Unified release line: pushing a stable `vX.Y.Z` tag publishes npm `@bd7pil/ocrc` and the extension `ocrc` together at the same version, with the fixed extension ZIP attached to the same GitHub Release (`#ocrc` and `ocrc-latest` preserved).
- Pre-write reconciliation: npm, fixed-ZIP and mirror writes proceed only after verified candidates match public state; any mismatch blocks all writes, and failed runs reuse their original artifacts on retry instead of rebuilding.

### Changed

- Publishing stays off by default via a strict policy file until release identity and baseline are configured; npm `next` still points at 2.0.0-alpha.26.
- Renamed the daily pack workflow and the engine-follow workflow to `app-pack.yml` and `engine-pin.yml` with no behavior change; releases are now marked as latest explicitly.

### Removed

- The old release workflows: a tag-push npm-publish workflow and a manual-dispatch extension-ZIP workflow, both disabled by id and removed from the repository.
- 63 stale releases, 146 tags, 14 PRs and 17 branches from the remote (the `ocrc-latest`, `ocrc-0.13.0` and pack anchors were kept).

## [0.13.0] - 2026-12-25

### Added

- `sync-auth` reports one of six explicit states (verified / preset pending verification / partially applied / sync failed / not synced / cannot confirm); unknown outcomes stay informational instead of faking success or failure.
- One automatic read-only verification per healthy machine page, and running instances can be read-only verified against their pinned upstream contracts (provider and default-model definitions included).

### Fixed

- Nine locator and verification bugs that made real machines report false "credentials inconsistent" or "binary unmanaged" conclusions (multi-digit locator arguments, hex port padding, transcript truncation, trailing newlines in exe/bin projection, definition alignment, delayed provider list re-reads).
- `sync-auth` no longer leaves half-executed dead-letter states, and auth-sync payloads go through ssh stdin to respect the win32 argument limit.
- Tool-written engine pin records no longer override on-site inference, and win32-shaped engine paths are assembled correctly on Linux/CI hosts.
- The panel's config-diff tree now actually sends checked deletions; the request previously read a stale prefix, so deletions never went out.

### Changed

- The config-diff card became a table layout with segmented switches instead of dropdowns, and the panel was re-aligned: collapsible subcards, one action badge per header, structured one-fact-per-row fields, three-part forms, and masked passwords and pairing links.

## [2.0.0-alpha.26] - 2026-12-24

### Added

- `ocrc remote bootstrap` auto-opens the one-time pairing link in the desktop app via the OS protocol handler (`--no-open-pairlink` disables this); if launching fails the manual link path still works.
- `ocrc remote up` auto-provisions missing prerequisites (runtime, target OpenChamber slot, engine gate) through the same path as `apply`: interactive runs confirm the list first, non-interactive runs without `--yes` exit 2, and `--no-provision` skips provisioning.
- Successful upgrades prune old version slots unless `--keep-old` is passed, with a matching switch on the panel's upgrade confirmation.
- The panel shows a consent card listing the components to be pushed when `up` must provision first.

### Fixed

- Startup failures report the first error line of the remote log tail instead of closing noise lines.
- Terminal detection finds hoisted `node-pty` installs, `plan` only probes installed trees, boolean flags no longer swallow values (`up --yes <id>` works), tar extraction works with Windows bsdtar, and the default engine pin follows the controller's own opencode version.

## [2.0.0-alpha.25] - 2026-12-23

### Added

- `ocrc remote set --enabled true|false` disables an instance as a producer: nothing is ssh'd into or probed while disabled.
- Panel overhaul (extension 0.12.0): failed runs refresh state and disable their button with the reason, three primary actions per card with the rest in a menu, required fields first with the rest under "Advanced (optional)", status skeleton/retry/empty states, and the host design system with a reduced-motion switch.

### Changed

- Terminology was unified across CLI and panel (remote machine, locked version), and non-interactive writes to remote machines now require `--yes`.
- Passwords and pairing tokens are masked by default with reveal toggles, LAN exposure is called out, and firewalld changes get a confirmation block.

### Fixed

- Credential conclusions survive probe-result merges, and background log polling no longer skips the end-of-run refresh.

## [2.0.0-alpha.24] - 2026-12-21

### Added

- New `ocrc remote rollback <id>` (roll the pinned OpenChamber back to the newest strictly older installed version, then restart and health-check) and `ocrc remote prune <id> [--dry-run]` (delete old version slots only; the running version and repair backups are never touched).
- Upgrades keep old version directories until the health check passes; a failed check names `rollback` and deletes nothing.

### Changed

- `--with-components` reads bundled components from the controller's `opencode.json(c)` `plugins` array: entries with a `provision.json` install on the remote, plain npm entries only sync (the engine self-installs when online), and fetch failures are fatal for `apply`/`prepare`/`bootstrap` but informational elsewhere.
- Each component keeps exactly one `plugins` entry on the remote, coalescing same-package entries into the deployed directory entry with options deep-merged.
- The sync whitelist shrank from twelve to six entries with explicit local sources: skills read directly from `~/.agents/skills`, missing sources are reported in `plan` notes, and `config-pull` refuses to write back source-mapped entries.

## [2.0.0-alpha.23] - 2026-11-26

### Changed

- Bundled reeve updated to 0.4.1 (stricter done criteria, output validation for declared steps, step data via `{{outputs.<stepId>}}`, TypeScript script frontend).

## [2.0.0-alpha.22] - 2026-11-16

### Fixed

- Panel-driven `remote apply` no longer wipes deployment-fact keys (such as `gate.port`) — options deep-merge had only existed in the CLI.
- The engine-pin follow pipeline recovered from an eleven-day outage (a force-push error and an off-by-one version comparison), and the pinned engine moved to 2.2.4 as upstream requires.

### Changed

- The mirror branch and the `ocrc-latest` ZIP are published by one workflow, so installs and self-updates always get the service that matches `main`.

## [2.0.0-alpha.21] - 2026-10-29

### Added

- Online instances show an "Upgrade to X" action in the panel; upgrading no longer requires stopping the instance first.
- `provision.json` can declare `pluginOptions`, letting ocrc upgrade remote plugin entries in place (for example reeve's `agents.hideBuiltins`).

### Removed

- The `ocrc-omo-view` extension was removed with its retired engine-side data source; hosts that installed it should uninstall it.

## [2.0.0-alpha.20] - 2026-10-24

Covers the extension 0.10.0–0.11.4 releases shipped in quick succession on this date.

### Added

- LAN direct access: `ocrc remote laninfo <id>` lists remote addresses with reachability probes, `ocrc remote pairlink <id> --lan <address>` generates a direct pairing link, and ocrc can open the instance port in firewalld/ufw itself (the sudo password is asked once and fed over ssh stdin, never stored).
- Per-instance `bind` setting (`loopback` by default, opt-in `lan`): `lan` serves on `0.0.0.0` for direct LAN access and requires a UI password; `ocrc remote set <id>` changes it, and binding back to loopback offers `ocrc remote lan-close <id>` to withdraw the firewall rule.
- `ocrc remote config-pull <id> <path>...` pulls remote-only and differing files back to the controller (differing files are snapshotted under `~/.ocrc/pull-backup-<timestamp>/<id>/` first; malformed or path-escaping archives are rejected outright), with a unified diff tree, directory-level checkboxes and per-row push/pull direction.
- Per-instance `ignorePaths` (gitignore-style) filters noise such as `__pycache__` out of diff, push and pull alike.
- A live operation console in the panel for `plan`/`apply`/`upgrade`/`up`/`down` with per-stage status and a collapsible log stream, plus the actually running version shown next to the pinned one.

### Changed

- Upgrades follow the release channels: `ocrc remote upgrade <id> [--to <version>]` installs the newest published pack, the engine follows its own channel upward only, and the panel's "check for updates" now really upgrades.
- `sync-auth` writes credentials to both `auth.json` and the engine credential store, takes effect without a restart, and drift detection compares engine-side fingerprints (hashes only).
- Credential drift is visible via a panel warning badge and a line in `ocrc remote status`.
- Panel cards are owned per server: cards coexist across machines, removing a server clears its cards, and operation consoles belong to the machine that triggered them.
- Config-diff probing batches hashes instead of spawning one process per file (roughly 49s to 11s for ~14k files on EL7), and freshly started services proactively probe enabled instances.

### Fixed

- An unconditional `OPENCHAMBER_RELAY_HOST=off` injection broke the official relay for online remotes; it is now injected only when no egress is confirmed.
- Pairing links no longer auto-pick the remote's first IP address; the address is always chosen explicitly.

## [2.0.0-alpha.19] - 2026-10-24

### Changed

- Bundled reeve updated to 0.2.4 (reasoning-effort variants low/medium/high/xhigh/max; panel wording "Free lane" changed to "Free pool").
- Packaged defaults dropped two never-triggering `chain_for_model` provider aliases; provider removal is now full-field deletion instead of `disabled_providers`.

## [2.0.0-alpha.18] - 2026-10-23

### Fixed

- Bundled reeve updated to 0.2.3 (skill descriptions are no longer replaced by a folded `>` character), deep-memory at 0.16.5.

## [2.0.0-alpha.17] - 2026-10-23

### Changed

- Bundled reeve updated to 0.2.2 (its panel follows the host language en / zh-CN), deep-memory at 0.16.5.

## [2.0.0-alpha.16] - 2026-10-23

### Changed

- Bundled reeve updated to 0.2.1 (English tier display names, card layout for its panel), deep-memory at 0.16.5.

## [2.0.0-alpha.15] - 2026-10-23

### Added

- Config sync understands opencode v2's plural `providers` shape: `providers.<id>` participates in peer-only reports and `--delete-key` (`providers:x`), and `--provider-baseurl` rewrites both the new and the legacy shape.
- A new `npm run check:links` validates documentation links in CI and `preflight`, fixing the stale links it found.

### Changed

- Bundled reeve updated to 0.2.0.

## [2.0.0-alpha.14] - 2026-10-23

### Changed

- `LICENSE` is now canonical MIT with the Telegram attribution moved to `NOTICE` (which ships in the npm tarball), and bundled pins moved to reeve 0.1.15 / deep-memory 0.16.5.
- Open-source release hygiene: README and install docs refreshed, issue templates fixed, CI hardened (permissions, concurrency, timeouts, retries); extension and pack releases no longer take over the repository's Latest release.
- The extension service (0.9.4) was rebuilt so config sync follows symlinked directories, and its ZIP now includes `LICENSE` and a sha256 checksum.

## [2.0.0-alpha.13] - 2026-10-20

### Changed

- Bundled component pins moved to published releases (reeve 0.1.3, deep-memory 0.16.4), so `--with-components` fetches real packages by default.

## [2.0.0-alpha.12] - 2026-10-20

### Added

- `ocrc remote bootstrap` chains record → plan → apply → sync-auth → sync-config → up → pairlink into one command: fatal steps (`plan`/`apply`/`up`) exit 1, the rest warn and continue; `--dry-run` only rehearses; non-interactive runs need `--yes`; re-runs keep explicitly passed fields and never touch an adopted remote engine.

### Fixed

- Config sync strips the controller's bundled-component plugin entries before merging, since package-name entries cannot load on air-gapped remotes (only directory entries can).

## [2.0.0-alpha.11] - 2026-10-20

### Added

- `OCRC_INSTANCE_ENV=NAME[,NAME]` forwards selected controller environment variables into the remote instance's serve command, so remote config resolves `{env:NAME}` while secrets stay on the controller.

## [2.0.0-alpha.10] - 2026-10-20

First release of the converged OCRC line (see Earlier history).

### Added

- Component provisioning: `ocrc remote apply --component <dir|tgz|spec>` and `--with-components` push, verify and unpack component tarballs under `~/.ocrc/components/<name>/`, register them as v2 `plugins` directory entries (usable on air-gapped remotes) and install their OpenChamber extensions; versions are pinned in `ops/components.json` with `OCRC_<NAME>_PIN` overrides.
- Config sync keeps the remote's `plugins` document as the union of peer, local and component entries instead of dropping it, and pairing links are copied for import in the desktop app instead of being opened in-app (the host only accepts http(s) URLs).

### Changed

- The engine pin moved to opencode 2.0.32; npm packages declare types correctly, publish validates tag/version/tarball, prereleases publish under `next`, and internal addresses and personal paths were removed from the public tree.
