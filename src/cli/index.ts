#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * ocrc CLI — one job: manage remote openchamber instances.
 *
 * `remote` is the only top-level command (see src/cli/remote.ts for its
 * subcommands); src/index.ts is the library entry that the panel extension's
 * service bundles and the CLI calls into directly.
 */
const VERSION = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '../../package.json')
    return (JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version: string }).version
  } catch {
    return 'unknown'
  }
})()

const HELP = `
ocrc v${VERSION}

USAGE:
  ocrc <command>

COMMANDS:
  remote <sub>  Remote openchamber instances (add / plan / apply / up / down / pairlink / …)
  --help, -h    Show this help
`

async function main() {
  const cmd = process.argv[2]

  if (cmd === 'remote') {
    await import('./remote.js').then((m) => m.main(process.argv.slice(3)))
    return
  }

  // No args / explicit help request: the usage text, exit 0. Anything else
  // (a misspelled top-level command) is a usage error — help goes to stderr
  // and we exit 2. Exit 0 would make scripts treat a typo as success.
  if (cmd === undefined || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(HELP)
    return
  }
  console.error(HELP)
  console.error(`unknown command: ${cmd}`)
  process.exit(2)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
