import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  OCRC_EXTENSION_ID, buildExtensionListEntries, buildExtensionPushScript, buildGuestInstallScript,
  buildGuestListScript, compareExtensionState, isSafeExtensionId, parseRemoteGuests,
  readLocalOpenchamberExtensions, type LocalOpenchamberExtension, type RemoteGuest,
} from '../../src/core/openchamber-extensions.js'
import * as api from '../../src/remote-instance/index.js'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-ext-test-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writePkg(dir: string, pkg: unknown): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
}

function localExt(over: Partial<LocalOpenchamberExtension> = {}): LocalOpenchamberExtension {
  return {
    id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', source: 'git',
    path: '/home/demo/.config/openchamber/extensions/resource-monitor', grants: ['service'], defaultSelected: true, ...over,
  }
}

describe('readLocalOpenchamberExtensions', () => {
  it('maps paths to ids through installedIds (directory name != id), reads the manifest and grants', () => {
    const dir = tempDir()
    const extDir = join(dir, 'extensions', 'odd-dir-name')
    writePkg(extDir, {
      name: 'pkg-name',
      version: '1.2.3',
      openchamber: { contributes: { panel: { id: 'resource-monitor', name: 'Resource Monitor' } } },
    })
    writeFileSync(join(dir, 'extensions.json'), JSON.stringify({
      paths: [extDir],
      installedIds: { [extDir]: 'resource-monitor' },
      sources: { [extDir]: 'git' },
      capabilityGrants: { 'resource-monitor': ['service', 42, 'net'] },
    }))
    const result = readLocalOpenchamberExtensions(dir)
    expect(result.notes).toEqual([])
    expect(result.extensions).toHaveLength(1)
    expect(result.extensions[0]).toMatchObject({
      id: 'resource-monitor', name: 'Resource Monitor', version: '1.2.3', source: 'git',
      path: extDir, grants: ['service', 'net'], defaultSelected: true,
    })
  })

  it('falls back to pkg.name then id for the name; ocrc defaults to unselected', () => {
    const dir = tempDir()
    const a = join(dir, 'a')
    const b = join(dir, 'b')
    writePkg(a, { name: 'pkg-a', version: '1.0.0', openchamber: { contributes: { panel: { id: 'ext-a' } } } })
    writePkg(b, { name: 'ocrc', version: '2.0.0', openchamber: { contributes: { panel: { id: 'ocrc' } } } })
    writeFileSync(join(dir, 'extensions.json'), JSON.stringify({
      paths: [a, b],
      installedIds: { [a]: 'ext-a', [b]: 'ocrc' },
    }))
    const result = readLocalOpenchamberExtensions(dir)
    expect(result.extensions.map((e) => [e.id, e.name, e.defaultSelected])).toEqual([
      ['ext-a', 'pkg-a', true],
      ['ocrc', 'ocrc', false],
    ])
    expect(result.extensions[0].grants).toEqual([])
    expect(OCRC_EXTENSION_ID).toBe('ocrc')
  })

  it('deduplicates ids keeping the first path entry', () => {
    const dir = tempDir()
    const first = join(dir, 'first')
    const second = join(dir, 'second')
    writePkg(first, { version: '1.0.0', openchamber: { contributes: {} } })
    writePkg(second, { version: '2.0.0', openchamber: { contributes: {} } })
    writeFileSync(join(dir, 'extensions.json'), JSON.stringify({
      paths: [first, second],
      installedIds: { [first]: 'dup', [second]: 'dup' },
    }))
    const result = readLocalOpenchamberExtensions(dir)
    expect(result.extensions).toHaveLength(1)
    expect(result.extensions[0].version).toBe('1.0.0')
    expect(result.extensions[0].name).toBe('dup')
    expect(result.notes.some((n) => n.includes('duplicate extension id dup'))).toBe(true)
  })

  it('never throws on a missing registry, bad JSON or malformed shapes', () => {
    const missing = readLocalOpenchamberExtensions(tempDir())
    expect(missing.extensions).toEqual([])
    expect(missing.notes.length).toBeGreaterThan(0)

    const badJsonDir = tempDir()
    writeFileSync(join(badJsonDir, 'extensions.json'), '{nope')
    const badJson = readLocalOpenchamberExtensions(badJsonDir)
    expect(badJson.extensions).toEqual([])
    expect(badJson.notes.join(' ')).toContain('not valid JSON')

    for (const doc of [{ paths: 'nope' }, { paths: [], installedIds: [] }, [], 'str']) {
      const dir = tempDir()
      writeFileSync(join(dir, 'extensions.json'), JSON.stringify(doc))
      const result = readLocalOpenchamberExtensions(dir)
      expect(result.extensions).toEqual([])
      expect(result.notes.length).toBeGreaterThan(0)
    }
  })

  it('skips entries with an unsafe/missing id, unreadable manifest, no openchamber section, empty version or mismatched panel id', () => {
    const dir = tempDir()
    const badId = join(dir, 'bad-id')
    writePkg(badId, { version: '1.0.0', openchamber: { contributes: {} } })
    const nonStringId = join(dir, 'non-string-id')
    writePkg(nonStringId, { version: '1.0.0', openchamber: { contributes: {} } })
    const traversal = join(dir, 'traversal')
    writePkg(traversal, { version: '1.0.0', openchamber: { contributes: {} } })
    const noPkg = join(dir, 'no-pkg')
    mkdirSync(noPkg, { recursive: true })
    const noSection = join(dir, 'no-section')
    writePkg(noSection, { version: '1.0.0' })
    const emptyVersion = join(dir, 'empty-version')
    writePkg(emptyVersion, { version: '  ', openchamber: { contributes: {} } })
    const mismatch = join(dir, 'mismatch')
    writePkg(mismatch, { version: '1.0.0', openchamber: { contributes: { panel: { id: 'other-id' } } } })
    const good = join(dir, 'good')
    writePkg(good, { version: '1.0.0', openchamber: { contributes: { panel: { id: 'good', name: 'Good' } } } })
    writeFileSync(join(dir, 'extensions.json'), JSON.stringify({
      paths: [42, badId, nonStringId, traversal, noPkg, noSection, emptyVersion, mismatch, good],
      installedIds: {
        [badId]: 'MissingUpper',
        [nonStringId]: 7,
        [traversal]: '../evil',
        [noPkg]: 'no-pkg',
        [noSection]: 'no-section',
        [emptyVersion]: 'empty-version',
        [mismatch]: 'mismatch',
        [good]: 'good',
      },
    }))
    const result = readLocalOpenchamberExtensions(dir)
    expect(result.extensions.map((e) => e.id)).toEqual(['good'])
    expect(result.notes.length).toBeGreaterThanOrEqual(8)
    expect(result.notes.join('\n')).toContain('skipping empty-version: package.json has no version')
    expect(result.notes.join('\n')).toContain('skipping mismatch: package.json panel id is other-id')
  })
})

describe('isSafeExtensionId', () => {
  it('accepts the closed id grammar and rejects shell/quote/space/traversal shapes', () => {
    for (const ok of ['ocrc', 'resource-monitor', 'a.b_c-1', 'a', '0start', 'a'.repeat(64)]) {
      expect(isSafeExtensionId(ok)).toBe(true)
    }
    for (const bad of ['', 'Upper', '-lead', '.lead', 'bad/id', 'bad id', 'bad;id', "a'b", '$(id)', 'a b', 'a'.repeat(65), 'bad"id', 'bad\\id']) {
      expect(isSafeExtensionId(bad)).toBe(false)
    }
  })
})

describe('parseRemoteGuests', () => {
  it('keeps the real nested capabilities shape and drops unknown fields', () => {
    const guests = parseRemoteGuests({
      guests: [
        {
          id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0', source: 'path',
          path: '/home/demo/.ocrc/extensions/resource-monitor', enabled: true,
          capabilities: { requested: ['service', 5], granted: ['service'] },
          revision: 1,
        },
        { id: '' },
        { id: 42 },
        null,
        { id: 'no-caps', name: 7, version: false, enabled: 'yes' },
      ],
      opencodePlugins: {},
    })
    expect(guests).toEqual([
      {
        id: 'resource-monitor', name: 'Resource Monitor', version: '1.6.0',
        path: '/home/demo/.ocrc/extensions/resource-monitor', enabled: true,
        capabilities: { requested: ['service'], granted: ['service'] },
      },
      { id: 'no-caps', capabilities: { requested: [], granted: [] } },
    ])
  })

  it('accepts a bare array and malformed documents without throwing', () => {
    expect(parseRemoteGuests([{ id: 'a', capabilities: { granted: 'nope' } }])).toEqual([
      { id: 'a', capabilities: { requested: [], granted: [] } },
    ])
    expect(parseRemoteGuests(null)).toEqual([])
    expect(parseRemoteGuests({ guests: 'nope' })).toEqual([])
    expect(parseRemoteGuests('str')).toEqual([])
  })
})

describe('extension list entries + compare', () => {
  const local = [
    localExt(),
    localExt({ id: 'ocrc', name: 'OCRC', version: '0.27.4', defaultSelected: false, grants: [] }),
  ]

  it('matches by id: installed, absent, differs, disabled and remoteGrants', () => {
    const remote: RemoteGuest[] = [
      { id: 'resource-monitor', version: '1.6.0', enabled: true, path: '/home/demo/.ocrc/extensions/resource-monitor', capabilities: { requested: ['service'], granted: ['service'] } },
    ]
    const entries = buildExtensionListEntries(local, remote)
    expect(entries[0]).toMatchObject({ id: 'resource-monitor', state: 'installed', disabled: false, remoteGrants: ['service'] })
    expect(entries[0].remote).toBe(remote[0])
    expect(entries[1]).toMatchObject({ id: 'ocrc', state: 'absent', disabled: false, remoteGrants: [] })
    expect('remote' in entries[1]).toBe(false)

    const differs = buildExtensionListEntries(local, [{ id: 'resource-monitor', version: '1.5.0', enabled: false }])
    expect(differs[0]).toMatchObject({ state: 'differs', disabled: true, remoteGrants: [] })
  })

  it('remote === null marks every entry unknown (never absent)', () => {
    const entries = buildExtensionListEntries(local, null)
    expect(entries.map((e) => e.state)).toEqual(['unknown', 'unknown'])
    expect(entries.every((e) => e.disabled === false && e.remoteGrants.length === 0)).toBe(true)
  })

  it('compareExtensionState is absent/installed/differs', () => {
    expect(compareExtensionState(local[0], undefined)).toBe('absent')
    expect(compareExtensionState(local[0], { id: 'resource-monitor', version: '1.6.0' })).toBe('installed')
    expect(compareExtensionState(local[0], { id: 'resource-monitor', version: '1.6.1' })).toBe('differs')
  })
})

describe('remote script builders', () => {
  const password = 'pw-secret-123'
  const loginB64 = Buffer.from(JSON.stringify({ password })).toString('base64')

  it('A1 guest-list script embeds the base64 login body (never the plaintext password) and the guest markers', () => {
    const script = buildGuestListScript({ port: 2610, loginB64 })
    expect(script).toContain(loginB64)
    expect(script).not.toContain(password)
    expect(script).toContain("trap 'rm -f \"$C\" \"$B\" \"$O\"' EXIT")
    expect(script).toContain('http://127.0.0.1:2610/auth/session')
    expect(script).toContain('http://127.0.0.1:2610/api/guests')
    expect(script).toContain('OCRC_CURL_FAIL login $CRC')
    expect(script).toContain('OCRC_LOGIN $LCODE')
    expect(script).toContain('OCRC_GUESTS $GCODE')
    expect(script).toContain('echo OCRC_GUESTS_BEGIN; base64 < "$O"; echo; echo OCRC_GUESTS_END')
    expect(script).not.toContain('curl -f')
    expect(script).not.toContain('-fsS')
    expect(() => buildGuestListScript({ port: 0, loginB64 })).toThrow()
    expect(() => buildGuestListScript({ port: 2610, loginB64: 'not base64!' })).toThrow()
  })

  it('A2 install script runs every step in order with its method/url/base64 body, then reads guests back', () => {
    const installBody = Buffer.from(JSON.stringify({ path: '/home/demo/.ocrc/extensions/resource-monitor', replace: true })).toString('base64')
    const capsBody = Buffer.from(JSON.stringify({ granted: ['service'] })).toString('base64')
    const script = buildGuestInstallScript({
      port: 2610, loginB64,
      steps: [
        { tag: 'install:resource-monitor', method: 'POST', urlPath: '/api/guests', bodyB64: installBody },
        { tag: 'caps:resource-monitor', method: 'PUT', urlPath: '/api/guests/resource-monitor/capabilities', bodyB64: capsBody },
      ],
    })
    expect(script).toContain(loginB64)
    expect(script).not.toContain(password)
    expect(script).toContain("trap 'rm -f \"$C\" \"$B\" \"$O\"' EXIT")
    expect(script).toContain(`printf '%s' '${installBody}' | base64 -d > "$B"`)
    expect(script).toContain(`printf '%s' '${capsBody}' | base64 -d > "$B"`)
    expect(script).toContain('-X POST "http://127.0.0.1:2610/api/guests"')
    expect(script).toContain('-X PUT "http://127.0.0.1:2610/api/guests/resource-monitor/capabilities"')
    expect(script).toContain('OCRC_RESP install:resource-monitor $CODE')
    expect(script).toContain('OCRC_RESP caps:resource-monitor $CODE')
    expect(script.indexOf('OCRC_RESP install:resource-monitor')).toBeLessThan(script.indexOf('OCRC_RESP caps:resource-monitor'))
    expect(script.indexOf('OCRC_RESP caps:resource-monitor')).toBeLessThan(script.indexOf('GCODE=$(curl'))
    expect(script).toContain('echo OCRC_GUESTS_BEGIN; base64 < "$O"; echo; echo OCRC_GUESTS_END')
    expect(script).not.toContain('set -e')
    expect(() => buildGuestInstallScript({
      port: 2610, loginB64,
      steps: [{ tag: 'bad tag', method: 'POST', urlPath: '/api/guests', bodyB64: '' }],
    })).toThrow()
    expect(() => buildGuestInstallScript({
      port: 2610, loginB64,
      steps: [{ tag: 'install:x', method: 'POST', urlPath: '/api/guests"; rm -rf /', bodyB64: '' }],
    })).toThrow()
    expect(() => buildGuestInstallScript({
      port: 2610, loginB64,
      steps: [{ tag: 'install:x', method: 'DELETE' as never, urlPath: '/api/guests', bodyB64: '' }],
    })).toThrow()
  })

  it('A3 extension push script stages, swaps and restores on failure; unsafe ids throw', () => {
    const script = buildExtensionPushScript('resource-monitor')
    expect(script).toContain('D="$HOME/.ocrc/extensions/resource-monitor"')
    expect(script).toContain('S="$HOME/.ocrc/extensions/.resource-monitor.stage.$$"')
    expect(script).toContain('O="$HOME/.ocrc/extensions/.resource-monitor.old.$$"')
    expect(script).toContain("trap 'rm -rf \"$S\"' EXIT")
    expect(script).toContain('tar -xzf - -C "$S"')
    expect(script).toContain('test -f "$S/package.json"')
    expect(script).toContain('if ! mv "$S" "$D"; then')
    expect(script).toContain('restore: $D (previous tree put back)')
    expect(script).toContain('echo OCRC_EXT_PUSHED')
    for (const bad of ['../evil', 'a b', '; rm -rf /', '', 'Upper', "a'b"]) {
      expect(() => buildExtensionPushScript(bad)).toThrow()
    }
  })

  it('the library boundary exports every new extension symbol', () => {
    expect(api.OCRC_EXTENSION_ID).toBe('ocrc')
    for (const name of [
      'openchamberConfigDir', 'isSafeExtensionId', 'readLocalOpenchamberExtensions', 'parseRemoteGuests',
      'buildExtensionListEntries', 'compareExtensionState', 'buildGuestListScript', 'buildGuestInstallScript',
      'buildExtensionPushScript',
    ] as const) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe('function')
    }
  })
})
