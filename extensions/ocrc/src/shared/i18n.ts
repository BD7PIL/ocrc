/**
 * Locale resolution and subscription for the guest UI — the single policy
 * point for "which language does the UI speak".
 *
 * The host publishes the user's locale through `HostReadyContext.locale` and
 * `onLocale` (`@openchamber/sdk`): subscribing replays the current locale
 * immediately and pushes later changes. Resolution is intentionally simple:
 * any `zh*` value (region/script suffix, any case) maps to `zh-CN`, every
 * other non-empty value maps to `en`. Before the host has published anything,
 * `navigator.language` is consulted, then `en`.
 *
 * All user-visible copy lives in the per-language word lists
 * (`locales/en.ts`, `locales/zh-CN.ts`) — components never hardcode strings.
 * Error/detail channels stay English end to end: the backend returns English
 * messages, and unknown details pass through untranslated.
 */
import { useEffect, useState } from 'react'
import type { HostClient } from '@openchamber/sdk'
import { en, type Wordlist } from './locales/en.js'
import { zhCN } from './locales/zh-CN.js'

export type UiLocale = 'en' | 'zh-CN'

const WORDLISTS: Record<UiLocale, Wordlist> = { en, 'zh-CN': zhCN }

/** Word-boundared `zh` prefix: matches zh, zh-CN, zh-TW, zh-Hans; not zhx. */
const ZH_PREFIX = /^zh\b/i

/**
 * `raw` → UI locale. A non-empty value classifies directly (`zh*` → zh-CN,
 * everything else → en); null/undefined/empty means the host has not
 * published a locale yet, so fall back to `navigator.language`, then `en`.
 */
export function resolveUiLocale(raw?: string | null): UiLocale {
  if (raw) return ZH_PREFIX.test(raw) ? 'zh-CN' : 'en'
  const nav = typeof navigator !== 'undefined' ? navigator.language : undefined
  return nav && ZH_PREFIX.test(nav) ? 'zh-CN' : 'en'
}

/** Word list for a resolved locale — the only accessor components need. */
export function wordlist(locale: UiLocale): Wordlist {
  return WORDLISTS[locale]
}

/**
 * Subscribe the component to the host locale.
 *
 * `onLocale` replays the current locale at subscribe time, so the effect
 * simply forwards every delivery into state; before the first delivery (and
 * on hosts without the face, i.e. older SDKs) the value stays resolved from
 * `navigator.language`. The returned unsubscribe function is what the
 * cleanup disposes.
 */
export function useHostLocale(host: HostClient | null): UiLocale {
  const [locale, setLocale] = useState<UiLocale>(() => resolveUiLocale(null))

  useEffect(() => {
    if (!host) return
    const off = host.onLocale?.((raw: string) => setLocale(resolveUiLocale(raw)))
    return () => off?.()
  }, [host])

  return locale
}
