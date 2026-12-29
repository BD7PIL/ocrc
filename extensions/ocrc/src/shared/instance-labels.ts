/**
 * State and network words for one remote server — **one shared source** for
 * the panel and the status rail, so the two surfaces never drift apart.
 *
 * Version and network are facts about the machine itself: the version comes
 * from the instance's own report (unknown is written when it cannot be
 * observed, never guessed), the network word comes from the egress decision
 * (direct / relayed through this machine; "not probed" until measured).
 *
 * Every word resolves through the UI word lists for the active locale —
 * nothing here hardcodes copy.
 */
import { wordlist, type UiLocale } from './i18n.js'
import type { Wordlist } from './locales/en.js'

export type StateTone = 'success' | 'warning' | 'error' | 'info' | 'neutral'

export interface StateLabel {
  label: string
  tone: StateTone
}

type WordKey = keyof Wordlist

/** Known state → word-list key + tone. Absent keys render the raw state.
 *  (`as string`: the key table only references plain-string wordlist entries,
 *  but the Wordlist type also carries parameterized functions, so a general
 *  key lookup widens to the union.) */
const STATE: Record<string, { key: WordKey; tone: StateTone }> = {
  online: { key: 'stateOnline', tone: 'success' },
  starting: { key: 'stateStarting', tone: 'info' },
  provisioning: { key: 'stateProvisioning', tone: 'info' },
  checking: { key: 'stateChecking', tone: 'info' },
  cleaning: { key: 'stateCleaning', tone: 'info' },
  offline: { key: 'stateOffline', tone: 'neutral' },
  disabled: { key: 'stateDisabled', tone: 'neutral' },
  unknown: { key: 'stateNotChecked', tone: 'neutral' },
  error: { key: 'stateError', tone: 'error' },
}

/** Unknown states render as-is — never translated into "all fine". */
export function stateLabel(state: string | undefined, locale: UiLocale): StateLabel {
  const words = wordlist(locale)
  const spec = STATE[state ?? 'unknown']
  if (spec) return { label: words[spec.key] as string, tone: spec.tone }
  return { label: state ?? words.commonUnknown, tone: 'neutral' }
}

/**
 * Semantic phase words for the operation-console track: upgrades the row
 * state words **observed** between job polls into a phase label (checking /
 * installing / starting / done / failed).
 *
 * Known limitation, stated plainly rather than hidden: the phase sequence is
 * stitched together client-side from `status.state` changes read in the gaps
 * between job polls — intermediate states inside the 1 s sampling window can
 * be missed (e.g. a provisioning → online jump never records "installing").
 * The service's job polling contract only exposes running/done/error, with
 * no phase enumeration to report; observation is the only data source.
 */
const PHASE: Record<string, WordKey> = {
  checking: 'phaseChecking',
  provisioning: 'phaseProvisioning',
  starting: 'phaseStarting',
  cleaning: 'phaseCleaning',
  online: 'phaseOnline',
  error: 'phaseError',
  offline: 'stateOffline',
  disabled: 'stateDisabled',
}

export function phaseLabel(state: string | undefined, locale: UiLocale): string {
  const words = wordlist(locale)
  const key = state === undefined ? undefined : PHASE[state]
  return key ? (words[key] as string) : stateLabel(state, locale).label
}

export function networkLabel(egress: { relay: boolean } | undefined | null, locale: UiLocale): string {
  const words = wordlist(locale)
  if (!egress) return words.netNotProbed
  return egress.relay ? words.netRelay : words.netDirect
}

/** Human words for the egress policy enum — the raw auto/relay/direct values
 *  stay out of the UI. */
export function egressModeLabel(mode: string | undefined, locale: UiLocale): string {
  const words = wordlist(locale)
  if (mode === 'auto') return words.egressAuto
  if (mode === 'relay') return words.egressRelay
  if (mode === 'direct') return words.egressDirect
  return mode ?? words.commonUnknown
}

/** The compatibility tier is a package picked for the peer's glibc, not a
 *  version number — so the UI shows what it means, not what it is called.
 *  Internal component names stay out of the wording. */
export function tierLabel(tier: string | undefined, locale: UiLocale): string {
  const words = wordlist(locale)
  if (!tier) return words.tierUndecided
  if (tier === 'legacy-glibc217') return words.tierLegacy
  if (tier === 'modern') return words.tierModern
  return tier
}

/** The status rail styles with CSS classes, not kit tone names — this mapping
 *  is the single place the two vocabularies meet. `info` owns `.oc-info`
 *  (status-info blue) instead of borrowing the `oc-warn` amber, matching the
 *  panel's KitBadge tone=info color family across both surfaces. */
export const TONE_CLASS: Record<StateTone, string> = {
  success: 'oc-ok',
  info: 'oc-info',
  warning: 'oc-warn',
  error: 'oc-err',
  neutral: 'oc-off',
}
