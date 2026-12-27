import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { remoteHelp } from '../../src/cli/remote.js'

/**
 * CLI entry contract (exit codes + help consistency):
 *   · an unknown top-level command is a usage error → help goes to stderr and
 *     exit 2 (it used to exit 0, so scripts read a typo'd command as success);
 *   · `-h`/`--help`/no arguments → help goes to stdout and exit 0, consistent
 *     at every level (`ocrc remote -h` used to fall into the "unknown
 *     subcommand" exit 2);
 *   · the remote HELP must list every implemented subcommand
 *     (switches/supervise/guard-env/payload-sha were implemented but missing
 *     from the help);
 *   · the removed top-level command `ocrc start` must not appear in help or
 *     user-visible text (its replacement is `ocrc remote supervise`).
 *
 * Runs the real CLI from dist (built before tests; skipped when dist is
 * absent rather than faking a failure).
 */

const cli = join(process.cwd(), 'dist', 'cli', 'index.js')

describe('cli entry contract', () => {
  it('unknown top-level command: help goes to stderr, exit 2', () => {
    if (!existsSync(cli)) return
    const r = spawnSync(process.execPath, [cli, 'definitely-not-a-command'], { encoding: 'utf-8' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('unknown command: definitely-not-a-command')
    expect(r.stderr).toContain('USAGE')
  })

  it('no arguments / -h / --help: help goes to stdout, exit 0', () => {
    if (!existsSync(cli)) return
    for (const argv of [[], ['-h'], ['--help'], ['help']]) {
      const r = spawnSync(process.execPath, [cli, ...argv], { encoding: 'utf-8' })
      expect(r.status, `argv=${JSON.stringify(argv)}`).toBe(0)
      expect(r.stdout).toContain('USAGE')
    }
  })

  it('ocrc remote -h: the full remote help and exit 0 (no longer reports an unknown subcommand)', () => {
    if (!existsSync(cli)) return
    for (const argv of [['remote', '-h'], ['remote', '--help']]) {
      const r = spawnSync(process.execPath, [cli, ...argv], { encoding: 'utf-8' })
      expect(r.status, `argv=${JSON.stringify(argv)}`).toBe(0)
      expect(r.stdout).toContain('ocrc remote')
      expect(r.stderr).not.toContain('unknown subcommand')
    }
  })

  it('remote HELP lists switches / supervise / guard-env / payload-sha', () => {
    if (!existsSync(cli)) return
    const r = spawnSync(process.execPath, [cli, 'remote', '--help'], { encoding: 'utf-8' })
    for (const name of ['switches', 'supervise', 'guard-env', 'payload-sha']) {
      expect(r.stdout).toContain(`ocrc remote ${name}`)
    }
  })

  it('unknown remote subcommand exits 2 (established contract)', () => {
    if (!existsSync(cli)) return
    const r = spawnSync(process.execPath, [cli, 'remote', 'no-such-sub'], { encoding: 'utf-8' })
    expect(r.status).toBe(2)
  })

  it('help text does not recommend the removed ocrc start (replacement: ocrc remote supervise)', () => {
    expect(remoteHelp).not.toMatch(/ocrc start\b/)
    expect(remoteHelp).toContain('ocrc remote supervise')
  })

  it('runtime text likewise no longer mentions the removed ocrc start (checked across the compiled dist output)', () => {
    if (!existsSync(cli)) return
    const built = readFileSync(join(process.cwd(), 'dist', 'cli', 'remote.js'), 'utf-8')
    expect(built).not.toMatch(/ocrc start/)
  })
})
