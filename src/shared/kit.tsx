import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import {
  mountBadge, mountBanner, mountButton, mountCheckbox, mountEmpty, mountMenu,
  mountSeparator, mountSpinner, mountSwitch, mountTabs, mountTextField,
  type BadgeProps, type BannerProps, type ButtonProps, type CheckboxProps, type EmptyProps,
  type Handle, type MenuProps, type SeparatorProps, type SpinnerProps,
  type TabItem, type TextFieldProps, type TabsProps,
} from '@openchamber/sdk/ui'

/** Every kit mount has this shape: `update` merges props, `dispose` unpaints. */
type Mount<P> = (root: Element, props: P) => Handle<P>

/**
 * Bind one kit primitive to React.
 *
 * The kit is imperative by design — mount once, then push prop changes through
 * `update`, which repaints in place. That matters beyond style: rebuilding the
 * text field on every keystroke would drop the caret, and rebuilding the select
 * would close its popup. So mount happens in a `[]`-deps effect and everything
 * after it goes through `update`.
 */
function useKit<P>(mount: Mount<P>, props: P) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const handle = useRef<Handle<P> | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount once; later renders go through update
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const mounted = mount(root, props)
    handle.current = mounted
    return () => {
      handle.current = null
      mounted.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- first props only; later renders use update
  }, [])

  useEffect(() => { handle.current?.update(props) })

  return ref
}

/** The kit paints the host's own components; the wrapper only has to stay out of layout.
 *  `title` is not part of the kit contract (ButtonProps/BadgeProps have none), but a
 *  disabled control must explain itself — the wrapping span carries it. Note: `.oc-kit`
 *  is display:contents in guest.css (no generated box); Chromium engines still hit the
 *  ancestor through the flat tree and pop the tooltip (blink HitTestResult::Title),
 *  but cross-engine that is not dependable. KitMenu therefore moves the title onto the
 *  trigger button itself (see below); the span-carried title on the other controls is
 *  the established behavior and stays. */
export function KitButton(props: ButtonProps & { title?: string }) {
  const { title, ...rest } = props
  return <span ref={useKit(mountButton, rest)} className="oc-kit" title={title} />
}

export function KitBadge(props: BadgeProps & { title?: string }) {
  const { title, ...rest } = props
  return <span ref={useKit(mountBadge, rest)} className="oc-kit" title={title} />
}

export function KitField(props: TextFieldProps) {
  return <span ref={useKit(mountTextField, props)} className="oc-kit" />
}

export function KitEmpty(props: EmptyProps) {
  return <span ref={useKit(mountEmpty, props)} className="oc-kit" />
}

export function KitSpinner(props: SpinnerProps) {
  return <span ref={useKit(mountSpinner, props)} className="oc-kit" />
}

export function KitBanner(props: BannerProps) {
  return <span ref={useKit(mountBanner, props)} className="oc-kit" />
}

export function KitCheck(props: CheckboxProps) {
  return <span ref={useKit(mountCheckbox, props)} className="oc-kit" />
}

export function KitSwitch(props: CheckboxProps & { title?: string }) {
  const { title, ...rest } = props
  return <span ref={useKit(mountSwitch, rest)} className="oc-kit" title={title} />
}

export function KitSeparator(props: SeparatorProps) {
  return <span ref={useKit(mountSeparator, props)} className="oc-kit" />
}

/**
 * SubCard primitive: a collapsible section inside a card = head row (chevron
 * with a 150 ms rotation, aria-expanded) + a **collapsed-state summary line**
 * + expanded children. The semantics follow the official "leave one status
 * line visible when collapsed" pattern — replacing the old idiom where
 * collapsing made the whole card disappear (six panel sub-card toggles and
 * detail-text buttons used it).
 *
 * Children mount **conditionally**: collapsed means out of the DOM (same
 * shape as the replaced implementation, so tests asserting "invisible after
 * collapse" keep waiting on real text); mounting on expand plays the existing
 * `.oc-in` 150 ms fade+rise (a motion-v2 tier, not a new duration).
 *
 * Collapse no longer unmounts the card, so session-state resets (e.g. the
 * pair-link / UI-password mask reset) hook into `onOpenChange(false)` — the
 * panel clears its "revealed" flags when a card collapses. The collapsed
 * summary line is the only visible state while folded: one sentence.
 */
export function SubCard(props: {
  title: string
  /** Collapsed-state summary line — the only visible state while folded (one sentence). */
  summary?: ReactNode
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}) {
  const [open, setOpen] = useState(props.defaultOpen ?? false)
  // The collapsible body's id: the head exposes aria-controls so assistive
  // tech can name the region the disclosure toggles (the body mounts only
  // when open — the reference is a dangling id while collapsed, which is the
  // documented APG disclosure shape).
  const bodyId = useId()
  const toggle = () => {
    const next = !open
    setOpen(next)
    props.onOpenChange?.(next)
  }
  return (
    <div className="oc-subcard">
      <button type="button" className="oc-subcard-head" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
        <KitIcon name="chevron" size={12} />
        <span className="oc-card-title oc-truncate">{props.title}</span>
        {open ? null : (
          <span className="oc-subcard-summary oc-xs oc-muted oc-truncate">{props.summary}</span>
        )}
      </button>
      {open ? <div id={bodyId} className="oc-subcard-body oc-col oc-in">{props.children}</div> : null}
    </div>
  )
}

/**
 * SDK tabs React binding with a **shallow-compare guard** (the guard lives in
 * the binding layer, never in the SDK). tabs.js update() is a full rebuild
 * (clearNode then remount of every tab button), while useKit's update runs on
 * every render — high-frequency re-renders like the panel's 5 s peerlog poll
 * would repeatedly blow away keyboard focus on the tab track. So when the
 * visual props (items id/label/count, activeId, trackBackground) are all
 * equal, update is skipped.
 *
 * When skipped, the old listeners still capture the previous paint's props,
 * so **onChange closures must not depend on changing render values** (the
 * panel updates cards through a functional patch, which satisfies this by
 * construction — a contract of this component).
 */
/**
 * Minimal confirm dialog, WAI-ARIA APG alert-dialog shape: role="alertdialog"
 * over a fixed overlay (the background is non-interactive for the dialog's
 * lifetime), Escape and the cancel action dismiss, initial focus lands on the
 * least-destructive action and returns to the trigger on close. The box rides
 * the SDK's own floating popup layer (.oc-sdk-popup) and paints nothing over
 * it — edge/shadow/radius/background are the host float language as-is;
 * .oc-modal (guest.css) adds only centering, width and the panel's RM density
 * rhythm. No local colors anywhere.
 *
 * Generalized shell (0.27.7): the footer is a slot. Without one the compat
 * path renders the historical Cancel/Confirm pair (the two modals that predate
 * the shell keep working unchanged); popups with richer footers (a confirm
 * that carries its own loading/guard state, a three-button layout) pass
 * `footer` and keep the cancel-side control first in it — that order IS the
 * focus contract: initial focus resolves to the footer's first control (the
 * cancel side), never "the first button in DOM order" of the whole dialog
 * (bodies render kit checkboxes before the footer, and a generic first-button
 * query would land focus on one of them). `busy` keeps cancel alive while the
 * confirm side works (preparation reads are read-only — aborting stays safe).
 * The Tab trap enumerates light-DOM `button/input/[tabindex]` — kit checkboxes
 * and switches paint real controls into `span.oc-kit`, which a button-only
 * query never saw — and cycles; controls it cannot reach (kit internals inside
 * a shadow root, if a host ever uses one) keep native Tab order and rely on
 * the scrim being non-interactive for the dialog's lifetime.
 */
export function KitModal(props: {
  title: string
  body: ReactNode
  /** Footer slot. Absent → the compat Cancel/Confirm pair below. */
  footer?: ReactNode
  // Compat path (footer absent): the historical pair, destructive confirm.
  confirmLabel?: string
  cancelLabel?: string
  onConfirm?: () => void
  onCancel: () => void
  /** Confirm-side loading: the confirm button shows its spinner and stays
   *  disabled, cancel stays alive. */
  busy?: boolean
  /** Compat confirm guard (write lock / FAIL gate): disabled with a reason. */
  confirmDisabled?: boolean
  confirmTitle?: string
}) {
  const titleId = useId()
  const bodyId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const restoreRef = useRef<Element | null>(null)

  useEffect(() => {
    restoreRef.current = document.activeElement
    // Initial focus: the least-destructive action — by contract the footer's
    // FIRST control (the cancel side sits first in every footer this panel
    // builds; the compat pair below renders Cancel first). Never a generic
    // "first button in the dialog": popup bodies mount kit controls before the
    // footer, and focusing one of those on open reads as a misfire.
    const footer = dialogRef.current?.querySelector('.oc-modal-footer')
    footer?.querySelector<HTMLElement>('button')?.focus()
    return () => { (restoreRef.current as HTMLElement | null)?.focus?.() }
  }, [])

  // Click-to-dismiss: a document-level listener (no handler on the overlay
  // element itself — a click handler on a static div is an a11y anti-pattern
  // the recommended lint rules reject). Only a click whose target IS the
  // scrim dismisses; clicks inside the dialog never reach it as target.
  const onCancelRef = useRef(props.onCancel)
  onCancelRef.current = props.onCancel
  useEffect(() => {
    const el = overlayRef.current
    if (!el) return
    const onDocumentClick = (e: MouseEvent) => {
      if (e.target === el) onCancelRef.current()
    }
    document.addEventListener('click', onDocumentClick)
    return () => document.removeEventListener('click', onDocumentClick)
  }, [])

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      props.onCancel()
      return
    }
    if (e.key === 'Tab') {
      // Cycle every focusable the dialog light DOM exposes — buttons AND the
      // kit's painted inputs (checkbox/switch/text field), disabled ones
      // excluded — so focus never leaves the dialog while it is open.
      const focusables = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button, input, [tabindex]') ?? [])
        .filter((el) => !el.hasAttribute('disabled'))
      if (focusables.length === 0) return
      const current = focusables.indexOf(document.activeElement as HTMLElement)
      e.preventDefault()
      focusables[(current + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length].focus()
    }
  }

  const footerNode = props.footer ?? (
    // Compat pair: Cancel (the escape hatch) left, destructive confirm right —
    // the exact shape the pre-generalization modals rendered.
    <div className="oc-row">
      <KitButton size="sm" variant="ghost" label={props.cancelLabel ?? ''} onClick={props.onCancel} />
      <KitButton
        size="sm"
        variant="destructive"
        label={props.confirmLabel ?? ''}
        loading={props.busy}
        disabled={props.confirmDisabled || props.busy}
        title={props.confirmDisabled || props.busy ? props.confirmTitle : undefined}
        onClick={() => props.onConfirm?.()}
      />
    </div>
  )

  return (
    <div ref={overlayRef} className="oc-modal-overlay">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className="oc-sdk-popup oc-modal oc-in"
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className="oc-card-title oc-modal-title">{props.title}</h2>
        <div id={bodyId} className="oc-modal-body">{props.body}</div>
        <div className="oc-modal-footer">{footerNode}</div>
      </div>
    </div>
  )
}

export function KitTabs(props: TabsProps) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const handle = useRef<Handle<TabsProps> | null>(null)
  const painted = useRef<{ items: TabItem[]; activeId: string; trackBackground: boolean } | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount once; later renders go through the guarded update
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const mounted = mountTabs(root, props)
    handle.current = mounted
    painted.current = { items: props.items, activeId: props.activeId, trackBackground: props.trackBackground === true }
    return () => {
      handle.current = null
      painted.current = null
      mounted.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- first props only; later renders use the guarded update
  }, [])

  useEffect(() => {
    const prev = painted.current
    const next = { items: props.items, activeId: props.activeId, trackBackground: props.trackBackground === true }
    const same = prev !== null
      && prev.activeId === next.activeId
      && prev.trackBackground === next.trackBackground
      && prev.items.length === next.items.length
      && prev.items.every((it, i) => {
        const cur = next.items[i]
        return cur.id === it.id && cur.label === it.label && cur.count === it.count
      })
    if (same) return
    painted.current = next
    handle.current?.update(props)
  })

  return <span ref={ref} className="oc-kit" />
}

/** `title` (a disabled control must explain itself): goes on the **trigger
 *  button body** created by mountMenu. Both wrapper spans — span.oc-kit and
 *  the outer .oc-menu-more — are display:contents in guest.css, so neither
 *  generates a box and a title on either equals a title on a boxless element;
 *  the SDK trigger button (.oc-sdk-btn, inline-flex) is the only element here
 *  guaranteed to generate one. update() repaints the button without recreating
 *  the node (menu.js creates the triggerNode once at mount), so the attribute
 *  is written back after every render. */
export function KitMenu(props: MenuProps & { title?: string }) {
  const { title, ...rest } = props
  const ref = useKit(mountMenu, rest)
  useEffect(() => {
    const btn = ref.current?.querySelector('button')
    if (!btn) return
    if (title) btn.setAttribute('title', title)
    else btn.removeAttribute('title')
  })
  return <span ref={ref} className="oc-kit" />
}

/**
 * Segmented control (visible control instead of a dropdown, per the global
 * options rule: ≤5 mutually exclusive choices get visible controls). Real
 * radio inputs (the host-recommended semantic element; native arrow-key
 * navigation within one name group) + the label as the segment button: the
 * selected segment fills with --interactive-selection +
 * --interactive-selection-foreground (same tokens as the kit triggers,
 * driven by :has(:checked)), unselected segments mute to
 * --surface-muted-foreground. `hint` = the selected option's description —
 * the dropdown option hint text moves to under the selected state, nothing
 * lost. Switching is instant (no transitions outside the motion table).
 * `xs` = inline compact tier (diff-table control column); the default tier is
 * for form fields. The name is per-instance via useId — without a wrapping
 * form, same-name radios group at document level and cross-card selections
 * would knock each other out.
 */
export function KitSegmented(props: {
  label?: string
  value: string
  options: Array<{ id: string; label: string; hint?: string }>
  onChange: (id: string) => void
  size?: 'md' | 'xs'
}) {
  const group = useId()
  const selected = props.options.find((o) => o.id === props.value)
  const cls = `oc-seg${props.size === 'xs' ? ' oc-seg-xs' : ''}`
  return (
    <span className={cls}>
      {props.label ? <span className="oc-seg-label">{props.label}</span> : null}
      <span className="oc-seg-track" role="radiogroup" aria-label={props.label}>
        {props.options.map((o) => (
          <label key={o.id} className="oc-seg-btn" data-on={o.id === props.value ? 'true' : 'false'}>
            <input
              type="radio"
              className="oc-seg-input"
              name={`oc-seg-${group}`}
              value={o.id}
              checked={o.id === props.value}
              onChange={() => props.onChange(o.id)}
              aria-label={o.label}
            />
            {o.label}
          </label>
        ))}
      </span>
      {selected?.hint ? <span className="oc-seg-hint">{selected.hint}</span> : null}
    </span>
  )
}

/**
 * SDK icons (Remixicon outlines). The SDK's `icon()` is not exported from
 * `@openchamber/sdk/ui` (kit controls use it internally), so the paths are
 * replicated here from `icons.js` — one icon system, no second visual
 * language. Color follows `currentColor` (host tokens).
 */
const ICON_PATHS = {
  chevron: 'M12 13.172l4.95-4.95 1.414 1.414L12 16 5.636 9.636 7.05 8.222z',
  check: 'M10 15.172l9.192-9.193 1.415 1.414L10 18l-6.364-6.364 1.414-1.414z',
  close: 'M12 10.586l4.95-4.95 1.414 1.414-4.95 4.95 4.95 4.95-1.414 1.414-4.95-4.95-4.95 4.95-1.414-1.414 4.95-4.95-4.95-4.95L7.05 5.636z',
  /** ⚠ = Remixicon `alert-line` (System/alert-line.svg), path byte-identical to
   *  node_modules/@remixicon/react (dependency already in package.json — one
   *  path, reused); matches the host's `@remixicon/react ^4.7.0` same-name icon. */
  warn: 'M12.8659 3.00017L22.3922 19.5002C22.6684 19.9785 22.5045 20.5901 22.0262 20.8662C21.8742 20.954 21.7017 21.0002 21.5262 21.0002H2.47363C1.92135 21.0002 1.47363 20.5525 1.47363 20.0002C1.47363 19.8246 1.51984 19.6522 1.60761 19.5002L11.1339 3.00017C11.41 2.52187 12.0216 2.358 12.4999 2.63414C12.6519 2.72191 12.7782 2.84815 12.8659 3.00017ZM10.9999 16.0002V18.0002H12.9999V16.0002H10.9999ZM10.9999 9.00017V14.0002H12.9999V9.00017H10.9999Z',
} as const

export type KitIconName = keyof typeof ICON_PATHS

export function KitIcon({ name, size = 12 }: { name: KitIconName; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true" className="oc-icon">
      <path d={ICON_PATHS[name]} />
    </svg>
  )
}
