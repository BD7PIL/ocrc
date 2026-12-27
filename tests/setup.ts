import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Route every test-process write (logger, token persistence, election lock)
// into a per-worker temp home so tests never touch the real ~/.ocrc.
process.env.OCRC_HOME ??= mkdtempSync(join(tmpdir(), 'ocrc-test-home-'))

// Skills source mapping: the skills localSource (`~/.agents/skills`) expands
// from HOME ?? USERPROFILE — on Windows HOME is often empty and falls back to
// the real USERPROFILE. Left unpinned, every readLocalConfig test would hash
// the machine's real skills tree (thousands of files, and it drifts with
// machine state). HOME is pinned to the same temp home (which has no .agents,
// so the source mapping takes its explicit-warning path); tests that need real
// source content override and restore it inside the test.
process.env.HOME = process.env.OCRC_HOME
