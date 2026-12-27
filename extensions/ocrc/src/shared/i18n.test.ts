import { describe, expect, it } from 'vitest'
import { resolveUiLocale, wordlist } from './i18n.js'
import { en } from './locales/en.js'
import { zhCN } from './locales/zh-CN.js'

describe('resolveUiLocale — classification matrix', () => {
  it('maps zh-prefixed tags to zh-CN regardless of case or region suffix', () => {
    for (const raw of ['zh', 'zh-CN', 'zh-TW', 'zh-HK', 'zh-Hans', 'zh-Hans-CN', 'ZH', 'Zh-cn']) {
      expect(resolveUiLocale(raw), raw).toBe('zh-CN')
    }
  })

  it('maps every other non-empty tag to en', () => {
    for (const raw of ['en', 'en-US', 'EN', 'fr', 'de-DE', 'ja', 'zhx', 'zh_CN', ' zh', 'zhx-CN']) {
      // zh_CN pins the word-boundary contract (underscore glues the token);
      // zhx/z-prefixes must not leak into the zh table.
      expect(resolveUiLocale(raw), raw).toBe('en')
    }
  })

  it('falls back to navigator.language when the host published nothing', () => {
    // Node (>=21) and jsdom both expose a navigator whose language follows the
    // host OS/locale, so the stub decides the fallback in this test. Node 20
    // has no global navigator: define a minimal stub there so the fallback
    // contract is exercised on every leg of the test matrix.
    const hadNavigator = typeof globalThis.navigator !== 'undefined'
    if (!hadNavigator) {
      Object.defineProperty(globalThis, 'navigator', {
        value: { language: 'en-US' } as unknown,
        configurable: true,
        writable: true,
      })
    }
    const nav = globalThis.navigator as { language?: string }
    const original = nav.language
    Object.defineProperty(nav, 'language', { value: 'zh-CN', configurable: true })
    try {
      for (const raw of [null, undefined, '']) {
        expect(resolveUiLocale(raw)).toBe('zh-CN')
      }
      Object.defineProperty(nav, 'language', { value: 'en-US', configurable: true })
      expect(resolveUiLocale(null)).toBe('en')
    } finally {
      Object.defineProperty(nav, 'language', { value: original, configurable: true })
      if (!hadNavigator) {
        delete (globalThis as { navigator?: unknown }).navigator
      }
    }
  })
})

describe('word lists — en/zh-CN key parity', () => {
  it('zh-CN carries exactly the en key set', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort())
  })

  it('every key is a non-empty string or a parameterized function in both tables', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      // Parameterized copy is a function in both tables (same signature, since
      // zhCN: Wordlist is type-enforced); plain copy is a non-empty string.
      expect(['string', 'function'], key).toContain(typeof en[key])
      expect(String(en[key]).length, key).toBeGreaterThan(0)
      expect(['string', 'function'], key).toContain(typeof zhCN[key])
      expect(String(zhCN[key]).length, key).toBeGreaterThan(0)
      expect(typeof en[key], key).toBe(typeof zhCN[key])
    }
  })

  it('wordlist() hands out the table for the resolved locale', () => {
    expect(wordlist('en')).toBe(en)
    expect(wordlist('zh-CN')).toBe(zhCN)
  })
})
