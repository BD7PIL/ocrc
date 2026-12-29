import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { HostClient } from '@openchamber/sdk'
import { useHostLocale, wordlist } from '../shared/i18n.js'
import { connectThemedHost } from '../shared/host-theme.js'
import { networkLabel, stateLabel, TONE_CLASS } from '../shared/instance-labels.js'
import { post, type RequestFn } from '../shared/service-client.js'

/**
 * Status rail: **one read-only row of readings per server**
 * (name · state · OpenChamber version · direct / relayed).
 *
 * The rail is read-only not for lack of ability but for lack of room: the
 * host gives this section a single row, where registration controls (dropdown
 * + start/stop) would wrap into an orphaned second row and duplicate the
 * panel's own buttons ("the settings live in another panel").
 *
 * The title is not duplicated either: the host already renders the manifest
 * title, so writing "OCRC Remote" a second time here would be two titles for
 * one section.
 *
 * Version and network are **facts about this machine**: the version comes
 * from the instance's own report (unknown is written when it cannot be
 * observed, never guessed), the network word comes from the egress decision
 * (direct / relayed through this machine).
 */

interface InstanceRow {
  id: string
  name?: string
  /** Per-entry sync scope (the panel's "Sync scope" card): present and
   *  non-empty = this record's default scope is customized. */
  syncScope?: Record<string, string>
  status: {
    state: string
    app?: string
    egress?: { relay: boolean }
  } | null
}

/** State words and tones: defined once, shared verbatim by panel and rail. */

export function StatusMain() {
  const [host, setHost] = useState<HostClient | null>(null)
  const [rows, setRows] = useState<InstanceRow[]>([])
  const [offline, setOffline] = useState(false)
  const wrap = useRef<HTMLDivElement | null>(null)
  const locale = useHostLocale(host)
  const words = wordlist(locale)

  useEffect(() => {
    document.title = words.docTitle
  }, [words.docTitle])

  useEffect(() => {
    try { setHost(connectThemedHost()) } catch { /* the bridge never came up */ }
  }, [])

  const request: RequestFn = useCallback((path, method = 'GET', body) => {
    if (!host) return Promise.reject(new Error(wordlist(locale).bridgeNotReady))
    return host.serviceRequest({ method, path, body: body === undefined ? undefined : JSON.stringify(body) })
  }, [host, locale])

  const poll = useCallback(async () => {
    if (!host) return
    try {
      const reply = await post<{ instances: InstanceRow[] }>(request, '/remote-instance', { op: 'list' })
      setRows(reply.instances ?? [])
      setOffline(false)
    } catch {
      setOffline(true)
    }
  }, [host, request])

  useEffect(() => {
    if (!host) return
    void poll()
    const t = setInterval(() => void poll(), 15_000)
    return () => clearInterval(t)
  }, [host, poll])

  // The host sizes this frame from the number we report; observing the content
  // is what keeps it right as servers are added or a name wraps.
  useEffect(() => {
    const node = wrap.current
    if (!host || !node) return
    let last = -1
    const report = () => {
      const height = Math.ceil(node.getBoundingClientRect().height)
      if (height > 0 && height !== last) {
        last = height
        void host.setHeight(height).catch(() => { /* older host clamps it itself */ })
      }
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(node)
    return () => ro.disconnect()
  }, [host])

  return (
    <div ref={wrap} className="oc-rail">
      {/* One plain sentence about what happened + how to bring it back —
          no internal jargon. */}
      {offline ? <span className="oc-xs oc-err">{words.statusOfflineHint}</span> : null}
      {!offline && rows.length === 0 ? <span className="oc-xs oc-off">{words.statusNoServers}</span> : null}
      {!offline && rows.map((row) => {
        const state = stateLabel(row.status?.state, locale)
        return (
          <div className="oc-rail-peer" key={row.id}>
            <div className="oc-row oc-row-nowrap">
              <span className="oc-sm oc-truncate" title={row.name ?? row.id}>{row.name ?? row.id}</span>
              <span className="oc-push" />
              <span className={`oc-xs oc-rail-state ${TONE_CLASS[state.tone]}`}>
                <span className="oc-dot" aria-hidden="true" />
                {state.label}
              </span>
              {/* Read-only pointer, not a control: a customized sync scope is
                  a fact about this record (the card in the panel owns the
                  setting itself). */}
              {Object.keys(row.syncScope ?? {}).length > 0 ? (
                <span className="oc-xs oc-off oc-row-nowrap">{words.scopeBadge}</span>
              ) : null}
            </div>
            <span className="oc-xs oc-off oc-truncate">
              {`OpenChamber ${row.status?.app ?? words.commonUnknown} · ${networkLabel(row.status?.egress, locale)}`}
            </span>
          </div>
        )
      })}
    </div>
  )
}

const el = document.getElementById('root')
if (el) createRoot(el).render(<StatusMain />)
