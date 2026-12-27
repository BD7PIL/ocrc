import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { authMergeProgram, buildAuthPushScript } from '../../src/core/instance-config.js'

/**
 * auth.json downstream allowlist merge-write with a peer-side sha256 CAS.
 *
 * These tests execute the peer merge program for real (authMergeProgram's source
 * is written to disk as a .cjs file and run with the test host's node), with no
 * mocking of the script behavior:
 *   · CAS: if the peer file changes between read and mv → CONFLICT, auth.json
 *     byte-identical, no backup produced;
 *   · merge: peer-only entries are preserved, a same-name entry updates only
 *     explicitly authorized ids, unauthorized ids never enter the payload;
 *   · 0600 permission semantics (on win32 chmod only toggles the read-only bit,
 *     so the permission assertion runs on POSIX only).
 */

// Synthetic non-secret placeholder keys — the merge program treats key values as
// opaque strings; distinctness between the three is all that matters here.
const KEY_A_OLD = 'example-secret-a-old'
const KEY_A_NEW = 'example-secret-a-new'
const KEY_B = 'example-secret-b-0001'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

function runMerge(dir: string, peerDoc: unknown | 'missing', casExpect: string, entries: Record<string, string>) {
  const authPath = join(dir, '.local', 'share', 'opencode', 'auth.json')
  if (peerDoc !== 'missing') {
    mkdirSync(join(dir, '.local', 'share', 'opencode'), { recursive: true })
    writeFileSync(authPath, typeof peerDoc === 'string' ? peerDoc : JSON.stringify(peerDoc))
  }
  const prog = join(dir, 'auth-merge.cjs')
  writeFileSync(prog, authMergeProgram())
  const r = spawnSync(process.execPath, [prog], {
    input: JSON.stringify({ entries }),
    encoding: 'utf8',
    env: { ...process.env, AUTH_PATH: authPath, CAS_EXPECT: casExpect },
  })
  return { r, authPath, stdout: r.stdout.trim() }
}

describe('auth.json allowlist merge-write + CAS (peer program executed for real)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ocrc-authmerge-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('CAS: peer file changed between read and mv → CONFLICT, auth.json untouched, no .ocrc-bak', () => {
    const peerDoc = JSON.stringify({ 'remote-only': { type: 'api', key: KEY_B } })
    // expected fingerprint = the old content, but the disk already holds modified content (another writer raced first)
    const { stdout, authPath } = runMerge(dir, peerDoc, sha('stale-bytes'), { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('CONFLICT')
    // untouched: byte-identical
    expect(readFileSync(authPath, 'utf8')).toBe(peerDoc)
    // no backup (the write never happened)
    expect(existsSync(authPath + '.ocrc-bak')).toBe(false)
  })

  it('peer file vanished (CAS expectation non-missing but the file is gone) → CONFLICT with zero writes', () => {
    const { stdout, authPath } = runMerge(dir, 'missing', sha('was-here'), { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('CONFLICT')
    expect(existsSync(authPath)).toBe(false)
  })

  it('successful merge: peer-only entries preserved, authorized same-name id updated, unauthorized ids kept out of the payload', () => {
    const peerDoc = {
      'remote-only': { type: 'api', key: KEY_B },
      'synth-a': { type: 'api', key: KEY_A_OLD, note: 'keep-extra' },
    }
    const { stdout, authPath } = runMerge(dir, peerDoc, sha(JSON.stringify(peerDoc)), { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('MERGED')
    const merged = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, { type: string; key: string; note?: string }>
    // the authorized same-name id gets the new key and keeps its unknown fields
    expect(merged['synth-a']!.key).toBe(KEY_A_NEW)
    expect(merged['synth-a']!.note).toBe('keep-extra')
    // the peer-only entry is preserved verbatim
    expect(merged['remote-only']!.key).toBe(KEY_B)
    // an unauthorized id (absent from the payload) never appears
    expect(merged['not-authorized']).toBeUndefined()
    // the backup holds the pre-write content
    expect(readFileSync(authPath + '.ocrc-bak', 'utf8')).toBe(JSON.stringify(peerDoc))
    if (process.platform !== 'win32') {
      expect((statSync(authPath).mode & 0o777).toString(8)).toBe('600')
    } else {
      // win32: chmod semantics differ, so only require the file to exist and the program not to crash (the program calls chmodSync itself)
      chmodSync(authPath, 0o600)
      expect(existsSync(authPath)).toBe(true)
    }
  })

  it('peer file missing (expect=missing) → created from scratch containing only authorized entries', () => {
    const { stdout, authPath } = runMerge(dir, 'missing', 'missing', { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('MERGED')
    const merged = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, { key: string }>
    expect(merged).toEqual({ 'synth-a': { type: 'api', key: KEY_A_NEW } })
    expect(existsSync(authPath + '.ocrc-bak')).toBe(false)
  })

  it('non-JSON payload / empty payload → exit with zero writes (no file produced)', () => {
    const prog = join(dir, 'auth-merge.cjs')
    writeFileSync(prog, authMergeProgram())
    const authPath = join(dir, 'auth.json')
    const r1 = spawnSync(process.execPath, [prog], { input: 'not-json', encoding: 'utf8', env: { ...process.env, AUTH_PATH: authPath, CAS_EXPECT: 'missing' } })
    expect(r1.stdout).toContain('PAYLOAD-PARSE-FAIL')
    const r2 = spawnSync(process.execPath, [prog], { input: JSON.stringify({ entries: {} }), encoding: 'utf8', env: { ...process.env, AUTH_PATH: authPath, CAS_EXPECT: 'missing' } })
    expect(r2.stdout).toContain('EMPTY-PAYLOAD')
    expect(existsSync(authPath)).toBe(false)
  })

  it('a missing peer node is reported by the sh layer (the script carries a NODE-MISSING early exit and the program is never invoked)', () => {
    // this only pins the script-text contract: the NODE-MISSING early exit sits after the node probe and before any write
    const script = buildAuthPushScript('24.22.0', 'missing')
    const nodeCheckIdx = script.indexOf('NODE-MISSING')
    expect(nodeCheckIdx).toBeGreaterThan(-1)
    // the early exit sits before the merge program invocation
    expect(script.indexOf('-e "$(echo')).toBeGreaterThan(nodeCheckIdx)
  })
})
