import { useCallback, useEffect, useState } from 'react'
import type { HostClient } from '@openchamber/sdk'
import { useHostLocale, wordlist } from '../shared/i18n.js'
import { connectThemedHost } from '../shared/host-theme.js'
import { KitBanner } from '../shared/kit.js'
import type { RequestFn } from '../shared/service-client.js'
import { RemoteInstance } from './RemoteInstance.js'

/**
 * The panel is the **server list** — that one thing, nothing else.
 *
 * The previous generation had three more blocks side by side (connection /
 * remote workspaces / config sync) with four tabs. Their premise was the
 * control-side openchamber reaching a bare engine over `ssh -L`; today the
 * remote machine runs openchamber itself and the desktop app pairs to it, so
 * those blocks either sat empty forever or duplicated this card.
 *
 * One flow remains: add server → check & install → start → create pair link.
 */
export function Panel() {
  const [host, setHost] = useState<HostClient | null>(null)
  const [err, setErr] = useState('')
  const locale = useHostLocale(host)
  const words = wordlist(locale)

  useEffect(() => {
    document.title = words.docTitle
  }, [words.docTitle])

  useEffect(() => {
    let disposed = false
    try {
      const h = connectThemedHost()
      if (!disposed) setHost(h)
    } catch (e) {
      if (!disposed) setErr(e instanceof Error ? e.message : String(e))
    }
    return () => { disposed = true }
  }, [])

  const request: RequestFn = useCallback((path, method = 'GET', body) => {
    if (!host) return Promise.reject(new Error(wordlist(locale).bridgeNotReady))
    return host.serviceRequest({
      method,
      path,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }, [host, locale])

  return (
    <div className="oc-page">
      {err ? <KitBanner tone="error" title={words.panelBridgeErrorTitle} body={err} /> : null}
      {/* No requests go out before the host bridge is ready: RemoteInstance's
          first render has no host, and a request fired then would only come
          back with "host bridge not ready" — normally masked by the first
          successful reply, but left on screen while the service is slow. The
          panel says "still connecting" itself instead. */}
      {host
        ? <RemoteInstance request={request} host={host} />
        : <span className="oc-muted oc-sm">{words.connectingToHost}</span>}
    </div>
  )
}
