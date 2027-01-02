# Guest visual contract (v2 · re-anchored on `@openchamber/sdk` 2.11.1)

> The tokens that **actually exist** inside a guest frame = SDK injection + kit
> internal quantities. This document describes the contract itself; the gate
> `scripts/check-style-tokens.mjs` (v2) **derives the whitelist at runtime from
> the installed SDK's dist artifacts** and keeps no second hardcoded copy — when
> the host bumps the devDependency, the gate follows. Where this document and
> the gate disagree, the gate's derivation wins.
>
> The previous generation's type-scale/weight/radius table (from the 2.5.1
> era) is void: those tokens (`--text-*`, `--font-weight-*`,
> `--radius-sm/md/xl`, `--border`, `--foreground`, `--muted-foreground`,
> `--background`) are **not injected into the guest**, so any fallback
> referencing them is permanently in effect; and `--font-weight-normal` lost
> even its name in 2.11.0.

## 1. Where tokens come from (measured on SDK 2.11.1 dist)

| Source | Artifact | What the guest gets |
| --- | --- | --- |
| `applyHostReady` (`dist/ui/theme.js`: `TOKEN_VARS` + `SYNTAX_TOKEN_VARS`) | repainted on every host onReady snapshot | 27 semantic tokens × (host name + `--oc-*` alias) + 8 syntax tokens ×2; root `font-family` / `font-size` (= the host UI font size, default `.875rem`) / `line-height:1.45` / `color`; `colorScheme`, `data-oc-surface`, `data-oc-theme` |
| Kit styles (`dist/ui/style.js`: `GUEST_UI_LOOK_CSS`) | injected on first kit mount | `.oc-sdk-*` component classes + internal quantities `--oc-sdk-{edge,field-bg,raised-bg,field-lift,raised-lift,lit,float-edge,float,tone,tone-text}` (light/dark pairs) |
| Guest scrollbar (`dist/scrollbar-style.js`) | frame-level | `--oc-scrollbar-thumb(-hover)` + a 6px thin scrollbar |

ocrc-side entry: `src/shared/host-theme.ts` (`connectThemedHost()` =
`connectHost()` + `applyHostReady(ctx, document.documentElement)` in the first
onReady).

## 2. The contract vocabulary (keys with injected values; values follow the theme)

| Group | Tokens (host names) | Guest use (actual ocrc usage) |
| --- | --- | --- |
| Surfaces | `--surface-background` / `--surface-elevated` / `--surface-subtle` / `--surface-muted` | panel frame background / **card face (.oc-card)** / spare middle layer / **nested surfaces (log blocks, result chips)** |
| Text on surfaces | `--surface-foreground` / `--surface-muted-foreground` / `--surface-elevated-foreground` | body / secondary text (counts, times, icon rings) / body on elevated surfaces |
| Lines and controls | `--interactive-{border,hover,active,selection,selection-foreground,focus-ring}` | hairlines (card edges, dividers, track connectors) / hover overlay / selection / focus ring |
| Status | `--status-{success,warning,error,info}` | badges, phase-track icons, error banners, result chips, status dots |
| Readability fixes | `--primary(-foreground,-text)`, `--{success,warning,error,info}-text` | primary family / text variants for status colors sitting on their own background |
| Fonts | `--font-sans` / `--font-mono` (+ `--oc-*` aliases) | body / logs, timestamps, links |
| Radii | `--radius` (single value; no -sm/md/xl family) | card = `var(--radius)`; second level inside a card = `calc(var(--radius) - 2px)` (kit `controlRadius`, same form) |

All tokens also have `--oc-*` aliases (`--oc-bg/--oc-elevated/--oc-fg/--oc-muted/--oc-border/…`,
full table in `theme.js` `TOKEN_VARS`). A fallback is a single value and cannot
serve both themes: the normal path is the host injecting live values; a
fallback only acts when previewing away from the host, and **is pinned to the
default theme's (light) live values** (source: the SDK's openchamber-light
theme definition).

## 3. Value-range rules (each row enforced by gate v2)

| Dimension | Rule | Guest spelling |
| --- | --- | --- |
| Color | hex/rgb/named only as the fallback of a whitelisted token, and the value = the default theme's (light) live value (currently the 4 status colors: error `#b7493f` / warning `#886914` / success `#517734` / info `#2c6ebd`), plus the single sanctioned modal scrim literal `rgba(0, 0, 0, 0.32)` (paired with `backdrop-filter: blur(calc(2rem / 14))`) | `var(--status-success, #517734)`; `transparent/currentColor/inherit` keywords unrestricted |
| Font size | relative `rem` or `len()` geometry (`calc(Nrem / 14)`) or the RM density-tier px whitelist (`11px` / `12px` / `13px`) | `1rem` (= the guest root size = the host UI font size); `calc(12rem / 14)` (= SDK `len(12)`); dialog titles use proportional `calc(15rem / 14)` (`15px` at the default 14px root, accepted by `FONT_SIZE_OK`); no other px literals, no `--text-*` |
| Spacing / box sizes | no px literals; scales with the host font size (guards "text grows, boxes don't") | `calc(Nrem / 14)`; exemptions: hairline widths ≤1px, `--radius` fallback and `calc(var(--radius) ± Npx)` offsets, `@media` viewport assertions |
| Duration / easing | constant table (off-table fails; anchor new values against the host motion fingerprint first) | control states `150ms ease-out` (or `ease-in-out`, = `--transition-fast`); popups `251ms` linear() spring in / `110ms ease-in` out; layout morph `280ms`/`294ms` `cubic-bezier(.22,1,.36,1)` or linear(). Note: `--oc-motion-*` is **not injected into the guest** — write the in-table literals only |

No weight tokens are injected: the guest uses literals (400/500/600 — the
host's fixed typographic convention).

## 4. Kit geometry and the reference language (SDK `style.js`)

Kit token resolution is always `var(--host-name, var(--oc-alias, fallback))`
(27 aliases); the geometry unit is `len(px) = calc(px rem / 14)` (exported by
`style.js`). Buttons 32/28/24px (default/sm/xs) × weight 500; inputs 32,
trigger 28, tab 28, row padding 6×8; under `pointer:coarse` buttons/inputs ≥36px
and rows/options 44px. Five button variants
(default/secondary/outline/ghost/destructive) + a loading spinner built in.
Icons: 4 embedded paths only (`icon()` is not exported from the ui entry; the
guest re-creates paths verbatim).

## 5. Interaction timing (timing is learned from the reference stack, pixels are not)

- Long operation starts → the operation console auto-expands: a phase track
  (state transitions as actually measured per tick) + a monospaced log,
  collapsed by default (auto-expands on failure; auto-follows while pinned to
  bottom ≤2px; expansion offers copy).
- Success → collapses to a result chip after 3 seconds (click to reopen);
  failure → stays expanded + a red banner.
- Three action tiers: exactly one primary (advances the flow) / outline
  secondary / ghost for tertiary and collapsers; destructive for dangerous
  items + a separate confirm block.
- Group headers = title + count (muted) + right-aligned actions.

## 6. Type-scale baseline: the Resource-Monitor density tier (since 2026-12-25)

The panel's type scale deliberately follows a Resource-Monitor-style density
tier instead of the upstream core-page scale — that density was chosen as the
reference because Resource Monitor is a guest-frame panel plugin of the same
shape as ours, so the density comparison is direct.

- Baseline: `html, body` pinned to absolute `12px/1.4` — **not** a host
  font-size token. The host's `applyHostReady` inlines a font-size on `html`;
  the body-level rule wins for everything inside body, which is how the
  panel keeps its density while still inheriting host colors/fonts.
- Tier table: card/region titles `13px/600`; dialog titles `calc(15rem / 14)` (`15px/600` at the 14px root, proportional to host UI scale); rows and body text `12px`;
  notes / labels / footnotes / quiet text / counts `11px`; mono details and
  logs `11px/1.35`; chips and buttons `11–12px`.
- Modal scrim: `rgba(0, 0, 0, 0.32)` paired with `backdrop-filter: blur(calc(2rem / 14))`
  (the single sanctioned scrim literal in `scripts/check-style-tokens.mjs` `MODAL_SCRIM`,
  lifting the elevated dialog cleanly in both light and dark themes).
- px literals are allowed **only** in the RM body/heading tiers (`11px`/`12px`/`13px`); the font-size whitelist in
  `scripts/check-style-tokens.mjs` rejects anything outside those three values and `FONT_SIZE_OK` (`rem` / `calc(Nrem / 14)`). Spacing
  and box sizing still scale via `rem`/`len()` with the host font size.
- Colors, radii and the mono font all keep coming from host `--oc-*` tokens;
  the tier changes font sizes only.

## Historical notes

- The 0.9.x defects (an `oc-xs:11px` below the guest's own floor, bare
  `<strong>` outside the type scale, reliance on undocumented host classes)
  were eliminated when 0.10.0 rewrote `guest.css` as a pure layout layer.
- The 0.10.x–0.11.x gate (v1) covered only color and font size and treated
  `--text-*` as contract — exactly why "tokens referenced but absent from the
  guest" could happen. v2 moved to the SDK-derived whitelist + value-range
  rules, and `guest.css` cleaned off-contract tokens in the same pass: status
  fallbacks aligned to the default light theme, cards moved to surface
  vocabulary, spacing went through `len()`.
