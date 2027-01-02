# Motion design contract (v2) — agent-tool surfaces

> v2 re-anchors every duration/easing on the **host motion fingerprint**
> (measured from the `@openchamber/sdk` dist artifacts, read line by line)
> instead of v1's survey-derived values. Additional references: GetStream
> "purposeful animations", Material Motion, Apple HIG Reduce Motion (see the
> end).

## Core claim

In agent tools, motion is not decoration — it is **the visibility of work**.
The user is waiting for a working agent: streaming text, tool rows, the
operation console's phase track are themselves feedback. Every other entrance
or decorative animation must be extremely restrained, and **history is never
replayed with motion**.

What changed in v2: v1's durations/easings were survey-scale guesses
(120–220ms, decelerate); v2 takes the **host (openchamber app) measured
fingerprint as the baseline** — the guest is the host's tenant, and its motion
tempo must match the landlord's, otherwise one screen carries two time senses
(the old ocrc had zero transitions vs the host's 150ms control states; the
host's design language calls a visible difference "missing, not conflicting" —
and any new value must still come from the fingerprint table).

## Host motion fingerprint (baseline table, all anchored in the SDK dist)

| Category | Duration / easing | Host anchor (`@openchamber/sdk` dist) |
| --- | --- | --- |
| Control states (buttons/inputs/triggers/checkbox/tabs) | 150ms `ease-out` / `ease-in-out` (Tailwind default curve = `cubic-bezier(.4,0,.2,1)`) | `ui/style.ts`: the 150ms control-state rows |
| List rows / icon swaps | 120ms `ease-out` | `ui/style.ts` (list row) |
| Progress bars / height-expansion tier | 0.2s (=200ms) `ease-out` | `ui/style.ts` (progress bar `transform 200ms ease-out`) |
| Popup enter (menu/Select/Tooltip) | 251ms `linear()` spring (33-point sampling; iOS fallback `cubic-bezier(.26,.2,.13,1)`) | `--oc-motion-popup-duration`, design-system stylesheet |
| Popup exit | 110ms `ease-in` | design-system stylesheet |
| Layout morph (width/height/open-close) | 280–294ms `cubic-bezier(.22,1,.36,1)` or `linear()` spring | `--oc-motion-layout-duration` 294ms, `.28s` streaming finalize |
| Ambient looping animation (spinner ring) | `.8s linear infinite` (kit-owned); second-scale linear loops (a 4s toast countdown) are magnitude references only | `oc-sdk-spin`; `oc-toast-countdown` |
| History mounts | **zero animation** (the only mount-class animation, `oc-inline-picker-in` 90ms, is the inline picker popup) | fingerprint row "history mounts get no entrance animation" (inferred, marked as such) |
| Animated properties | only `opacity / transform / scale / translate` | design-system stylesheet |
| reduced-motion | popups keep opacity only; the global kill switch is below | design-system stylesheet |

**Admission rule**: a new motion first looks for an anchor in this table; if
none fits, say why one must be added and which tier it takes (the source is
written in the `guest.css` comment), then add it to `MOTION_TABLE` in
`scripts/check-style-tokens.mjs` — an off-table literal fails the gate.

## The seven rules (guest-side judgment)

1. **History mounts instantly.** Opening the panel renders the existing
   server-card list in one shot, zero entrance animation. Motion belongs to
   new events that arrive while you watch — the nested card/confirm block you
   just opened, the operation console expanding as a job starts. Replaying
   history in motion = flicker (v1's entrance cascade flickered multi-session
   opens; that lesson is baked in here).
2. **Progress is the animation.** The operation console's phase track
   (running→done→failed recolors/re-icons in place) and the log stream
   landing are the main feedback; the container mounts once, and polled
   content updates never re-trigger a container animation.
3. **Waiting is narrative, not a big spinner.** Busy = the console / button
   loading / a pulsing dot (narrative forms), never a full-screen spinner.
   The first list read gets a skeleton shaped like the real cards + a slow
   shimmer (1.4s linear — the one value taken from survey practice, since the
   host Skeleton has no animation and no shimmer anchor; the `guest.css`
   comment and the gate table both state this honestly).
4. **Entrances are fade+rise 150ms, transform/opacity only, control-state
   curve** (`oc-in`). Only the newly mounted element enters (single element,
   no cascade, no delay); never a full-page cascade; history mounts get zero
   animation (rule 1).
5. **State changes re-dress in place.** Console↔chip swaps content inside a
   persistent container (the container never unmounts); the phase-row icons
   (⟳/✓/✗) keep three persistent faces and flip only opacity (120ms
   crossfade); chevrons rotate via transform only. No "delete old + insert
   new" enter/exit pairs.
6. **Motion serves readability.** A state expressed by animation must have a
   non-motion redundancy (color/text/badge); weakening motion jumps every
   entrance/loop/transition straight to its end state (kill switch, below).
7. **Frame budget beats motion.** Interaction response p75 ≤ 200ms (LoAF
   >50ms counts) — durations are no exemption from the budget: a 150ms
   entrance + a layout commit within 50ms must land in the same frame;
   animating only transform/opacity (compositor path) is exactly what keeps
   the main-thread budget free. Height transitions are the single
   layout-type exception (below).

## Mapped surfaces in this repository (the guest's minimal set — less is more)

| Surface | Motion | Rule / fingerprint tier |
| --- | --- | --- |
| Server-card list (history) | zero entrance animation | rule 1 |
| Nested cards (check result / pairing / logs / password / LAN wrap-up / Sync scope) | fade+rise 150ms, newly mounted only | rule 4; control-state 150ms `cubic-bezier(.4,0,.2,1)` |
| Banners (card-level error / console failure / pairing failure / peer-log failure) | fade+rise 150ms, newly mounted only | same |
| Confirm modals & management dialogs (install / upgrade / remove / cleanup / config diff / extensions / prefs) | fade+rise 150ms, newly mounted only (flexbox-centered overlay, no `translate(-50%,-50%)` conflict with `.oc-in`) | same |
| Operation console ↔ result chip | in-place transition inside a persistent container (no unmount+mount); the chip mounts fade+rise 150ms; reopening expands instantly | rule 5 |
| Console log block expand/collapse | height transition 0.2s ease-out (grid `0fr↔1fr`) — the transition sits on the base class, so expand (0fr→1fr) and collapse (1fr→0fr) ride the **same** 0.2s transition; no "instant collapse" special case; failure auto-expand rides the same transition | rule 7's exception: layout-type, the only one, tier = kit progress-bar 200ms |
| List skeleton shimmer | 1.4s linear slow left→right sweep; stops under reduced-motion | rule 3 (no host anchor, stated honestly) |
| Phase-row icon swap (⟳/✓/✗) | three persistent faces, opacity crossfade 120ms ease-out | rule 5; kit list-row 120ms |
| Collapse chevron | transform rotation 150ms ease-out | control-state 150ms |
| Popups (kit menu/Select/Tooltip) | **no enter/exit animation on the kit side**: the installed SDK's style bundle has no popup transition/animation (only `oc-sdk-spin` and the 150/120/200ms control transitions), and the popup module calls no animate — open/close are instant; the 251ms spring / 110ms ease-in are the **host app's** `--oc-motion-popup-*` fingerprints, not guest kit behavior — the guest does not invent its own | recorded honestly; kit animation is not this repo's control surface |
| reduced-motion | the guest's global kill switch: `animation: none !important; transition: none !important` — every entrance/transition/loop jumps to its end state (skip, not slow down) | rule 6 |

## reduced-motion: the guest kill switch

The host's popups carry their own reduced-motion fallback (opacity only), but
the kit's mount components cannot govern the guest's own CSS — `guest.css`
therefore carries a global switch on the same principle:

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation: none !important;
    transition: none !important;
  }
}
```

The semantics are **jump to the end state**, not slow down: with the entrance
animation dead, content is directly visible (`oc-in` defines its initial state
only inside the keyframe's `from`, so a skipped animation lands at the final
state); the shimmer stops sweeping; height transitions open/close instantly.
`transition: none` is more thorough than the old `.01ms` trick and needs no
gate-table special case.

Known boundary (stated honestly): form-exclusive toggling unmounts and
remounts the list subtree wholesale, so nested cards and consoles the user
had open replay their 150ms entrance once as "newly mounted" — the DOM cannot
distinguish a first mount from a re-mount. Accepted: single card, single
time, no cascade.

## Gate linkage

The duration/easing constant table lives in `scripts/check-style-tokens.mjs`
(`MOTION_TABLE`): every duration appearing in `guest.css` must be in the
table, and its easing must match that duration's allowlist — "duration without
easing" is caught too. The table is the machine-readable mirror of the
fingerprint table above; the two sides are governed by this document, and a
change to one must sync the other.

## Frame budget

- Interaction response (click → visual feedback) p75 ≤ 200ms; Long Animation
  Frames (LoAF) >50ms count in.
- Animation rides transform/opacity (compositor path) only; the **one
  exception** is the log-block height transition (`grid-template-rows`,
  layout-type): 200ms, one shot, content does not reflow elsewhere — bought
  for the "expand logs" high-frequency flow (the fingerprint table spells out
  "height transition 0.2s").
- The skeleton shimmer is the only infinite loop; history and list paths carry
  zero looping animation.

## References

- The `@openchamber/sdk` dist artifacts (host motion fingerprint source for
  every duration/easing above)
- GetStream, "Purposeful iOS Animations" — animations should be nimble and
  precise, not add perceived latency
  (github.com/GetStream/purposeful-ios-animations)
- Material Motion — decelerate entrances, 150–300ms, transform/opacity only
  (m3.material.io/styles/motion)
- Apple HIG — Reduce Motion
  (developer.apple.com/design/human-interface-guidelines)
