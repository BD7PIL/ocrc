/**
 * Local visual preview for the panel (dev tool, not part of the build).
 *
 *   node extensions/ocrc/scripts/preview.mjs [port]
 *
 * Serves the real panel sources through vite's dev server and mounts
 * RemoteInstance with in-memory fixtures (the same shapes the panel tests
 * use — no host app and no network involved). Pick a state with ?scenario=:
 *
 *   plain                   resting server card with 3 compact management rows
 *   upgrade-details         Details expanded with both OpenChamber & OpenCode upgrade rows
 *   upgrade-modal           app+engine upgrade alertdialog (itemized KV + switch block)
 *   upgrade-engine-modal    engine-only upgrade alertdialog (OpenChamber unchanged, switch hidden)
 *   remove-modal            "···" menu -> Remove server alertdialog
 *   configdiff-dialog       Config diff & sync management dialog (size="lg")
 *   extensions-dialog       Extensions management dialog (size="lg", 3 rows loaded)
 *   extensions-dialog-armed Extensions dialog after destructive dry-run (inline confirm + armed footer)
 *   prefs-dialog            Preferences management dialog (size="lg", 4 rows loaded)
 *   prefs-dialog-armed      Preferences dialog after destructive dry-run (inline confirm + armed footer)
 *   edit-alias              edit form with linked alias chip + prefilled fields
 *   apply-progress          install with live step track (engine installing)
 *   apply-progress-done     the same install after the job lands done
 *   add-form-default        add-server form (key mode) with the quick-pick list
 *   add-form-picked         same form after selecting the V93000VM alias row
 *   add-form-filter         10 candidates: filter input plus typed host mid-state
 *   add-form-empty          form's honest no-~/.ssh/config line
 *
 * Add `&theme=dark` to any URL for the dark host token table.
 * Verify every scenario at BOTH `354×640` (narrow panel width) and `~900px`
 * desktop width, in light and dark themes.
 */
import { createServer } from 'vite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.argv[2] ?? 4173)

const server = await createServer({
  root,
  server: { port, strictPort: true },
  logLevel: 'error',
})
await server.listen()

console.log('preview ready (verify at 354x640 and ~900px, light and &theme=dark):')
console.log(`  plain                   http://localhost:${port}/scripts/preview.html?scenario=plain`)
console.log(`  upgrade-details         http://localhost:${port}/scripts/preview.html?scenario=upgrade-details`)
console.log(`  upgrade-modal           http://localhost:${port}/scripts/preview.html?scenario=upgrade-modal`)
console.log(`  upgrade-engine-modal    http://localhost:${port}/scripts/preview.html?scenario=upgrade-engine-modal`)
console.log(`  remove-modal            http://localhost:${port}/scripts/preview.html?scenario=remove-modal`)
console.log(`  configdiff-dialog       http://localhost:${port}/scripts/preview.html?scenario=configdiff-dialog`)
console.log(`  extensions-dialog       http://localhost:${port}/scripts/preview.html?scenario=extensions-dialog`)
console.log(`  extensions-dialog-armed http://localhost:${port}/scripts/preview.html?scenario=extensions-dialog-armed`)
console.log(`  prefs-dialog            http://localhost:${port}/scripts/preview.html?scenario=prefs-dialog`)
console.log(`  prefs-dialog-armed      http://localhost:${port}/scripts/preview.html?scenario=prefs-dialog-armed`)
console.log(`  edit-alias              http://localhost:${port}/scripts/preview.html?scenario=edit-alias`)
console.log(`  apply-progress          http://localhost:${port}/scripts/preview.html?scenario=apply-progress`)
console.log(`  apply-progress-done     http://localhost:${port}/scripts/preview.html?scenario=apply-progress-done`)
console.log(`  add-form-default        http://localhost:${port}/scripts/preview.html?scenario=add-form-default  (add &theme=dark for dark)`)
console.log(`  add-form-picked         http://localhost:${port}/scripts/preview.html?scenario=add-form-picked  (add &theme=dark for dark)`)
console.log(`  add-form-filter         http://localhost:${port}/scripts/preview.html?scenario=add-form-filter  (add &theme=dark for dark)`)
console.log(`  add-form-empty          http://localhost:${port}/scripts/preview.html?scenario=add-form-empty  (add &theme=dark for dark)`)
