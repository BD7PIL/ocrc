import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parkProcessCwd } from './park-cwd.js'

// park-cwd.ts moves the PROCESS CWD, so the whole file runs its cases against
// scratch directories and restores the original CWD after each one. The
// preferred target is read through ocrcHome() at call time, so tests aim it
// with OCRC_HOME (the same override the sandbox installs use).

const originalCwd = process.cwd()
let ws: string | null = null

afterEach(() => {
  process.chdir(originalCwd)
  if (ws) {
    rmSync(ws, { recursive: true, force: true })
    ws = null
  }
})

function scratch(): string {
  ws = mkdtempSync(join(tmpdir(), 'ocrc-park-cwd-'))
  return ws
}

describe('parkProcessCwd', () => {
  it('parks the CWD on OCRC_HOME, creating it when missing', () => {
    const root = scratch()
    const target = join(root, 'data', 'ocrc-home')
    process.env.OCRC_HOME = target
    parkProcessCwd()
    expect(realpathSync(process.cwd())).toBe(realpathSync(target))
  })

  it('falls back to the home directory when the preferred target cannot be created', () => {
    const root = scratch()
    const blocked = join(root, 'file')
    writeFileSync(blocked, 'a file, not a directory', 'utf8')
    // OCRC_HOME points INSIDE a regular file: mkdirSync and chdir both fail,
    // which is exactly the fallback path.
    process.env.OCRC_HOME = join(blocked, 'sub', 'ocrc-home')
    parkProcessCwd()
    expect(realpathSync(process.cwd())).toBe(realpathSync(homedir()))
  })
})
