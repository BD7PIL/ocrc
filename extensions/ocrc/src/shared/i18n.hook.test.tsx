import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { act } from 'react'
import type { HostClient } from '@openchamber/sdk'
import { makeHost } from '../test/host-mock.js'
import { resolveUiLocale, useHostLocale } from './i18n.js'

/** Stand-in component: the only thing it renders is the resolved locale, so
 *  every assertion reads the hook output straight off the DOM. */
function LocaleProbe({ host }: { host: HostClient | null }) {
  const locale = useHostLocale(host)
  return <span>{locale}</span>
}

describe('useHostLocale — host subscription', () => {
  it('resolves from navigator while there is no host', () => {
    render(<LocaleProbe host={null} />)
    // jsdom's navigator.language is en-US.
    expect(screen.getByText('en')).toBeTruthy()
  })

  it('replays the host locale at subscribe time', () => {
    const fake = makeHost({}, { locale: 'zh-CN' })
    render(<LocaleProbe host={fake.client} />)
    expect(screen.getByText('zh-CN')).toBeTruthy()
  })

  it('follows locale changes pushed by the host', async () => {
    const fake = makeHost({}, { locale: 'en' })
    render(<LocaleProbe host={fake.client} />)
    expect(screen.getByText('en')).toBeTruthy()
    await act(async () => { fake.emitLocale('zh-CN') })
    expect(screen.getByText('zh-CN')).toBeTruthy()
    await act(async () => { fake.emitLocale('en') })
    expect(screen.getByText('en')).toBeTruthy()
  })

  it('unsubscribes from onLocale on unmount', () => {
    const fake = makeHost({}, { locale: 'en' })
    const view = render(<LocaleProbe host={fake.client} />)
    expect(fake.localeListenerCount()).toBe(1)
    view.unmount()
    expect(fake.localeListenerCount()).toBe(0)
  })

  it('survives hosts without the onLocale face (older SDK)', () => {
    const fake = makeHost({}, { locale: 'zh-CN' })
    const faceless = { ...fake.client, onLocale: undefined } as HostClient
    render(<LocaleProbe host={faceless} />)
    // No face → no replay → the navigator fallback carries the render.
    expect(screen.getByText('en')).toBeTruthy()
  })
})

describe('resolveUiLocale — navigator fallback (jsdom)', () => {
  it('falls back to navigator.language when the host published nothing', () => {
    const nav = window.navigator as { language?: string }
    const original = nav.language
    Object.defineProperty(nav, 'language', { value: 'zh-CN', configurable: true })
    try {
      expect(resolveUiLocale(null)).toBe('zh-CN')
      expect(resolveUiLocale('')).toBe('zh-CN')
      Object.defineProperty(nav, 'language', { value: 'fr-FR', configurable: true })
      expect(resolveUiLocale(null)).toBe('en')
    } finally {
      Object.defineProperty(nav, 'language', { value: original, configurable: true })
    }
  })
})
