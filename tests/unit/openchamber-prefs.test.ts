import { describe, expect, it } from 'vitest'
import {
  PREFS_CARRY_FILES, PREFS_LAST_GOOD_FILE, PREFS_REMOTE_FILES, SETTINGS_BLOCKED_KEYS, SETTINGS_BLOCKED_PREFIXES,
  SETTINGS_DEVICE_LOCAL_KEYS, buildPrefsApplyScript, buildPrefsReadScript, filterCarriedSettings,
  isCarriedSettingKey, mergePreferences, mergeSettings, parsePrefsReadOutput, planPrefsCarry, prefsApplyOrder,
  stripPreferenceUpdatedAt,
} from '../../src/core/openchamber-prefs.js'
import * as api from '../../src/remote-instance/index.js'

describe('settings blacklist', () => {
  it('rejects exact blocked keys, prefix families and device-local keys; keeps portable keys', () => {
    for (const key of ['desktopUiPassword', 'lastDirectory', 'autoDeleteAfterDays', 'terminalShell', 'githubClientId', 'mobileKeyboardMode']) {
      expect(isCarriedSettingKey(key)).toBe(false)
    }
    for (const key of ['desktopFoo', 'auth.sshPassword', 'auth', 'tunnelPort', 'managedRemoteTunnelExtra', 'sttEngine', 'sessionRetentionDays']) {
      expect(isCarriedSettingKey(key)).toBe(false)
    }
    for (const key of ['theme', 'isSidebarOpen', 'sidebarWidth', 'lastSelectedModelOrigin', 'settingsPage', 'questionsInChat']) {
      expect(isCarriedSettingKey(key)).toBe(false)
    }
    for (const key of ['language', 'followUpBehavior', 'notificationsEnabled', 'customPortableKey']) {
      expect(isCarriedSettingKey(key)).toBe(true)
    }
    expect(SETTINGS_BLOCKED_KEYS).toHaveLength(34)
    expect(SETTINGS_DEVICE_LOCAL_KEYS).toHaveLength(43)
    expect(SETTINGS_BLOCKED_PREFIXES).toEqual(['desktop', 'auth', 'tunnel', 'managedRemoteTunnel', 'stt', 'sessionRetention'])
  })

  it('filterCarriedSettings keeps only carried keys and tolerates non-objects', () => {
    expect(filterCarriedSettings({ language: 'en', desktopUiPassword: 'x', theme: 'dark', authToken: 'y', keep: 1 }))
      .toEqual({ language: 'en', keep: 1 })
    expect(filterCarriedSettings(null)).toEqual({})
    expect(filterCarriedSettings([])).toEqual({})
    expect(filterCarriedSettings('x')).toEqual({})
  })

  it('mergeSettings: local overrides, remote-only keys survive, blacklist never enters, remote blocked keys are preserved', () => {
    const merged = mergeSettings(
      { keep: 'remote', shared: 'remote', desktopUiPassword: 'remote-secret', theme: 'dark' },
      { shared: 'local', added: 1, desktopUiPassword: 'local-secret', authToken: 'local-token', theme: 'light' },
    )
    expect(merged).toEqual({
      keep: 'remote', shared: 'local', desktopUiPassword: 'remote-secret', theme: 'dark', added: 1,
    })
    expect(merged).not.toHaveProperty('authToken')
  })
})

describe('preferences merge + updatedAt stripping', () => {
  it('merges fields with local winning and keeps remote-only fields and unknown top-level keys', () => {
    const merged = mergePreferences(
      { version: 1, unknownTop: { a: 1 }, fields: { a: { value: 1, updatedAt: 1 }, remoteOnly: { value: 2, updatedAt: 1 } } },
      { version: 1, extraLocalTop: true, fields: { a: { value: 9, updatedAt: 2 }, localOnly: { value: 3, updatedAt: 2 } } },
    )
    expect(merged).toEqual({
      version: 1,
      unknownTop: { a: 1 },
      fields: {
        a: { value: 9, updatedAt: 2 },
        remoteOnly: { value: 2, updatedAt: 1 },
        localOnly: { value: 3, updatedAt: 2 },
      },
    })
  })

  it('stripPreferenceUpdatedAt removes updatedAt recursively (field + surfaces) but keeps values', () => {
    const stripped = stripPreferenceUpdatedAt({
      version: 1,
      fields: {
        a: { value: 1, updatedAt: 5 },
        b: {
          updatedAt: 6,
          surfaces: {
            desktop: { value: 'x', updatedAt: 7 },
            web: { value: 'y' },
          },
        },
      },
    })
    expect(stripped).toEqual({
      version: 1,
      fields: {
        a: { value: 1 },
        b: { surfaces: { desktop: { value: 'x' }, web: { value: 'y' } } },
      },
    })
  })
})

describe('planPrefsCarry state table', () => {
  const localDocs = {
    'settings.json': JSON.stringify({ keep: 'new', sameKey: 'v', added: 1, theme: 'dark', desktopUiPassword: 'local-secret' }),
    'preferences.json': JSON.stringify({ version: 1, fields: { a: { value: 2, updatedAt: 20 } } }),
    'routing.json': JSON.stringify({ enabled: false, mode: 'local' }),
    'plugin-switches.json': JSON.stringify({ version: 1, disabled: ['b'] }),
  }
  const remoteDocs = {
    'settings.json': JSON.stringify({ keep: 'old', sameKey: 'v', desktopUiPassword: 'remote-secret' }),
    'preferences.json': JSON.stringify({ version: 1, fields: { a: { value: 1, updatedAt: 10 }, remoteOnly: { value: 7, updatedAt: 10 } } }),
    'routing.json': JSON.stringify({ enabled: true, mode: 'local', extraTop: 1 }),
    'plugin-switches.json': JSON.stringify({ version: 1, disabled: ['a'], extraTop: 1 }),
  }

  it('computes new / same / changed / merged counts / missing-local', () => {
    const plan = planPrefsCarry({ local: localDocs, remote: remoteDocs })
    expect(plan.errors).toEqual([])
    const byFile = new Map(plan.plans.map((p) => [p.file, p]))

    const settings = byFile.get('settings.json')!
    expect(settings).toMatchObject({ local: true, remote: true, state: 'merged', settings: { changed: 1, added: 1, keptRemote: 1 } })
    expect(settings.detail).toBe('changed 1, added 1, keptRemote 1')

    expect(byFile.get('preferences.json')).toMatchObject({ state: 'changed', local: true, remote: true })

    const routing = byFile.get('routing.json')!
    expect(routing).toMatchObject({ state: 'changed' })
    expect(routing.detail).toBe('will be dropped: extraTop')

    const plugin = byFile.get('plugin-switches.json')!
    expect(plugin).toMatchObject({ state: 'changed' })
    expect(plugin.detail).toContain('will be dropped: extraTop')
    expect(plugin.detail).toContain('disabled differs: local state overrides (local 1, remote 1)')

    // remote absent → new; local absent → missing-local
    const newPlan = planPrefsCarry({
      local: { 'settings.json': JSON.stringify({ language: 'en' }), 'preferences.json': localDocs['preferences.json'] },
      remote: {},
    })
    expect(newPlan.plans.find((p) => p.file === 'settings.json')).toMatchObject({ state: 'new', local: true, remote: false })
    expect(newPlan.plans.find((p) => p.file === 'routing.json')).toMatchObject({ state: 'missing-local', local: false, remote: false })
  })

  it('declares settings/preferences/routing same independent of key order and updatedAt (including surfaces)', () => {
    const local = {
      'settings.json': JSON.stringify({ b: { y: 2, x: 1 }, a: 1 }),
      'preferences.json': JSON.stringify({ version: 1, fields: { a: { value: 'x', updatedAt: 99, surfaces: { desktop: { value: 'd', updatedAt: 100 } } } } }),
      'routing.json': JSON.stringify({ left: 1, right: 2 }),
      'plugin-switches.json': JSON.stringify({ version: 1, disabled: [] }),
    }
    const remote = {
      'settings.json': JSON.stringify({ a: 1, b: { x: 1, y: 2 } }),
      'preferences.json': JSON.stringify({ version: 1, fields: { a: { value: 'x', updatedAt: 1, surfaces: { desktop: { value: 'd', updatedAt: 2 } } } } }),
      'routing.json': JSON.stringify({ right: 2, left: 1 }),
      'plugin-switches.json': JSON.stringify({ disabled: [], version: 1 }),
    }
    const plan = planPrefsCarry({ local, remote })
    expect(plan.plans.map((p) => p.state)).toEqual(['same', 'same', 'same', 'same'])
  })

  it('remote unreadable marks all four unknown (even missing-local), and corrupt JSON names the file', () => {
    const unreadable = planPrefsCarry({ local: { 'settings.json': '{}' }, remote: {}, remoteUnreadable: true })
    expect(unreadable.plans.map((p) => p.state)).toEqual(['unknown', 'unknown', 'unknown', 'unknown'])
    expect(unreadable.plans.find((p) => p.file === 'settings.json')?.local).toBe(true)
    expect(unreadable.plans.find((p) => p.file === 'routing.json')?.local).toBe(false)

    const corruptRemote = planPrefsCarry({
      local: localDocs,
      remote: { ...remoteDocs, 'settings.json': '{bad' },
    })
    expect(corruptRemote.errors).toEqual([{ file: 'settings.json', message: 'remote settings.json is not valid JSON' }])
    expect(corruptRemote.plans.find((p) => p.file === 'settings.json')).toMatchObject({ state: 'unknown', detail: 'remote settings.json is not valid JSON' })
    expect(corruptRemote.plans.find((p) => p.file === 'preferences.json')?.state).toBe('changed')

    const corruptLocal = planPrefsCarry({
      local: { ...localDocs, 'preferences.json': '{bad' },
      remote: remoteDocs,
    })
    expect(corruptLocal.errors).toEqual([{ file: 'preferences.json', message: 'control-side preferences.json is not valid JSON' }])
  })
})

describe('remote script builders', () => {
  it('B1 reads the five remote files in fixed order with base64 markers and missing lines', () => {
    const script = buildPrefsReadScript()
    const indices = PREFS_REMOTE_FILES.map((name) => script.indexOf(`OCRC_FILE ${name} BEGIN`))
    expect(indices.every((i) => i >= 0)).toBe(true)
    expect([...indices].sort((a, b) => a - b)).toEqual(indices)
    expect(PREFS_REMOTE_FILES).toEqual(['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json', 'plugin-switches.json.last-good'])
    expect(script).toContain('OCRC_MISSING')
    expect(script).toContain('base64 < "$D/settings.json"')
    expect(script).toContain('D="$HOME/.config/openchamber"')
  })

  it('parsePrefsReadOutput decodes files and drops missing ones', () => {
    const files: Record<string, string> = {
      'settings.json': '{"language":"en"}\n',
      'preferences.json': '{"version":1,"fields":{}}',
      'plugin-switches.json.last-good': '{"version":1,"disabled":[]}',
    }
    let out = ''
    for (const name of PREFS_REMOTE_FILES) {
      const text = files[name]
      if (text === undefined) { out += `OCRC_MISSING ${name}\n`; continue }
      out += `OCRC_FILE ${name} BEGIN\n${Buffer.from(text).toString('base64')}\n\nOCRC_FILE ${name} END\n`
    }
    const parsed = parsePrefsReadOutput(out)
    expect(parsed['settings.json']).toBe(files['settings.json'])
    expect(parsed['preferences.json']).toBe(files['preferences.json'])
    expect(parsed['plugin-switches.json.last-good']).toBe(files['plugin-switches.json.last-good'])
    expect(parsed['routing.json']).toBeUndefined()
    expect(parsed['plugin-switches.json']).toBeUndefined()
  })

  it('prefsApplyOrder puts settings → preferences → … → last-good and the builder validates its inputs', () => {
    expect(PREFS_CARRY_FILES).toEqual(['settings.json', 'preferences.json', 'routing.json', 'plugin-switches.json'])
    expect(prefsApplyOrder(['plugin-switches.json', 'preferences.json', 'settings.json'])).toEqual([
      'settings.json', 'preferences.json', 'plugin-switches.json', PREFS_LAST_GOOD_FILE,
    ])
    expect(prefsApplyOrder(['plugin-switches.json'])).toEqual(['plugin-switches.json', PREFS_LAST_GOOD_FILE])
    expect(prefsApplyOrder(['routing.json'])).toEqual(['routing.json'])

    const applyFiles = prefsApplyOrder(['plugin-switches.json', 'settings.json'])
    const script = buildPrefsApplyScript({ applyFiles, backupTag: '2026-12-28T20-00-00-000Z' })
    expect(script).toContain('set -eu')
    expect(script).toContain('umask 077')
    expect(script).toContain('D="$HOME/.config/openchamber"')
    expect(script).toContain('B="$HOME/.ocrc/backups/openchamber-prefs/2026-12-28T20-00-00-000Z"')
    expect(script).toContain('S="$D/.ocrc-prefs-sync.$$"')
    expect(script).toContain("trap 'rm -rf \"$S\"' EXIT")
    expect(script).toContain('mkdir -p "$D" "$B" "$S"')
    expect(script).toContain('tar -xzf - -C "$S"')
    expect(script).toContain('chmod 600 "$B/$f"')
    expect(script).toContain('chmod 600 "$S/$f"')
    expect(script).toContain('for f in settings.json plugin-switches.json plugin-switches.json.last-good; do')
    expect(script).toContain('echo "wrote: $f"')
    expect(script).toContain('echo "backup: $B"')
    expect(script).toContain('echo "ocrc-prefs: applied"')

    expect(() => buildPrefsApplyScript({ applyFiles: ['settings.json'], backupTag: '../evil' })).toThrow()
    expect(() => buildPrefsApplyScript({ applyFiles: ['settings.json'], backupTag: '' })).toThrow()
    expect(() => buildPrefsApplyScript({ applyFiles: [], backupTag: 'ok' })).toThrow()
    expect(() => buildPrefsApplyScript({ applyFiles: ['preferences.json', 'settings.json'], backupTag: 'ok' })).toThrow()
    expect(() => buildPrefsApplyScript({ applyFiles: ['nope.json' as never], backupTag: 'ok' })).toThrow()
  })

  it('the library boundary exports every new preference symbol', () => {
    for (const name of [
      'PREFS_CARRY_FILES', 'PREFS_LAST_GOOD_FILE', 'PREFS_REMOTE_FILES', 'SETTINGS_BLOCKED_KEYS',
      'SETTINGS_BLOCKED_PREFIXES', 'SETTINGS_DEVICE_LOCAL_KEYS', 'prefsApplyOrder', 'buildPrefsReadScript',
      'parsePrefsReadOutput', 'buildPrefsApplyScript', 'planPrefsCarry', 'mergePreferences', 'stripPreferenceUpdatedAt',
    ] as const) {
      expect((api as Record<string, unknown>)[name]).toBeDefined()
    }
    for (const name of ['isCarriedSettingKey', 'filterCarriedSettings', 'mergeSettings'] as const) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe('function')
    }
  })
})
