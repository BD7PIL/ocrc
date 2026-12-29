/**
 * Local visual preview for the panel (dev tool, not part of the build).
 *
 *   node scripts/preview.mjs [port]
 *
 * Serves the real panel sources through vite's dev server and mounts
 * RemoteInstance with in-memory fixtures (the same shapes the panel tests
 * use — no host app and no network involved). Pick a state with ?scenario=:
 *
 *   remove-modal   opens the "···" menu and picks Remove server (alert dialog)
 *   upgrade-modal  runs a check, then picks the upgrade item (alert dialog)
 *   edit-alias     opens the edit form and presses the alias candidate (the
 *                  key quick-pick's alias-in-force marker, 0.27.3)
 *   apply-progress install with the live step track (0.27.4, engine installing)
 *   apply-progress-done  the same install after the job lands done
 *   extensions-card  expand the OpenChamber extensions SubCard and refresh it
 *   prefs-card       expand the OpenChamber preferences SubCard and refresh it
 *   add-form-default the add-server form (key mode) with the quick-pick list
 *                    (the ssh auto-fill preview batch)
 *   add-form-picked  the same form after selecting the V93000VM alias row:
 *                    linked chip + the four prefilled fields (host/user/port/
 *                    key path)
 *   add-form-filter  10 candidates: the filter input plus a typed filter
 *                    mid-state (host substring)
 *   add-form-empty   the form's honest no-~/.ssh/config line
 *   (no scenario)  plain card list
 *
 * Add `&theme=dark` to any URL for the dark host token table.
 * Point a browser at the printed URL and take screenshots from there.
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

console.log('preview ready:')
console.log(`  plain         http://localhost:${port}/scripts/preview.html`)
console.log(`  remove modal  http://localhost:${port}/scripts/preview.html?scenario=remove-modal`)
console.log(`  upgrade modal http://localhost:${port}/scripts/preview.html?scenario=upgrade-modal`)
console.log(`  edit alias    http://localhost:${port}/scripts/preview.html?scenario=edit-alias`)
console.log(`  apply progress      http://localhost:${port}/scripts/preview.html?scenario=apply-progress`)
console.log(`  apply progress done http://localhost:${port}/scripts/preview.html?scenario=apply-progress-done`)
console.log(`  extensions card     http://localhost:${port}/scripts/preview.html?scenario=extensions-card  (add &theme=dark for dark)`)
console.log(`  prefs card          http://localhost:${port}/scripts/preview.html?scenario=prefs-card  (add &theme=dark for dark)`)
console.log(`  add form default    http://localhost:${port}/scripts/preview.html?scenario=add-form-default  (add &theme=dark for dark)`)
console.log(`  add form picked     http://localhost:${port}/scripts/preview.html?scenario=add-form-picked  (add &theme=dark for dark)`)
console.log(`  add form filter     http://localhost:${port}/scripts/preview.html?scenario=add-form-filter  (add &theme=dark for dark)`)
console.log(`  add form empty      http://localhost:${port}/scripts/preview.html?scenario=add-form-empty  (add &theme=dark for dark)`)
