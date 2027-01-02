/** ocrc service entry — openchamber spawns this on the PANEL HOST (Win/Mac) with
 *  OPENCHAMBER_SERVICE_PORT / OPENCHAMBER_SERVICE_TOKEN env.
 *  Contract (packages/sdk/GUEST_SERVICES.md): loopback only, /health must
 *  return 200 within 15 s, every request carries Authorization: Bearer <token>.
 *
 *  **Two routes, on purpose.** The panel does one thing — install openchamber
 *  onto a remote machine, start it, and hand over a pairing link — so this
 *  process serves exactly that: `/health` and `/remote-instance` (manager +
 *  store belong to it directly, no :4099 hop).
 *
 *  A previous generation also hung more endpoints off this process (ssh
 *  profile tunnels, fs/git over ssh, per-project config bridge, runtime
 *  install, omo orchestration editing). They belonged to a different topology
 *  (the panel host's openchamber reaching a bare engine on the remote machine
 *  over `-L`) and had no panel entry anymore, so they were removed along with
 *  their endpoints. The extension was renamed to `ocrc` in the same
 *  consolidation (`panel.id` change): old installs (id `ocrc-remote`) are a
 *  different extension and must be uninstalled before reinstalling — an old
 *  service process does not go away on its own; see docs/OPS.md.
 */
import http from 'node:http'

import {
  createRemoteInstanceManager, createRemoteInstancesStore, remoteInstancesPath,
} from '../../../../src/remote-instance/index.js'
import { ocrcHome } from '../../../../src/utils/paths.js'
import { createRemoteInstanceOps, type RemoteInstanceOp } from './remote-instance-ops.js'
import { parkProcessCwd } from './park-cwd.js'

// Update-swap safety: the host spawns us with the package root as CWD, and
// its updater renames that directory to swap a checkout in — a rename Windows
// refuses while any process holds it as CWD. Park the CWD on the ocrc data
// root first; see park-cwd.ts for the full mechanism.
parkProcessCwd()

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT ?? 0)
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? ''
/**
 * Auth is **fail-closed**: previously a missing TOKEN disabled the guard
 * entirely (an unauthenticated service carrying ssh credentials on loopback).
 * Now a missing TOKEN always answers 401 with configuration guidance; only an
 * operator's explicit "this loopback is intentionally unauthenticated"
 * declaration (`OCRC_SERVICE_INSECURE_NO_AUTH=1`, dev/test escape hatch) lets
 * requests through.
 */
const INSECURE_NO_AUTH = process.env.OCRC_SERVICE_INSECURE_NO_AUTH === '1' || process.env.OCRC_SERVICE_INSECURE_NO_AUTH === 'true'

/**
 * Hard request-body limit. The largest legitimate op payload is the add/patch
 * instance record (hostname/user/paths/key fields, on the order of KB), so
 * 1 MiB leaves two orders of magnitude of headroom. Over the limit = something
 * is wrong: stop buffering as soon as the limit is crossed (do not wait for
 * the rest of the body), answer 413 and ask for a disconnect
 * (`Connection: close`) — the threat is an unbounded body exhausting memory.
 */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024

/**
 * Remote instances: the service is the control side's only long-lived ocrc
 * process, so the store/manager belong to it directly, no :4099 hop. The UI's
 * `-L` is owned by the desktop shell; this process owns the reverse egress leg
 * and the local relay listener.
 */
const remoteInstances = createRemoteInstancesStore(remoteInstancesPath(ocrcHome()), { flushOnExit: false })
const remoteManager = createRemoteInstanceManager({ store: remoteInstances, tunnelOwner: 'external' })
const remoteOps = createRemoteInstanceOps({ store: remoteInstances, manager: remoteManager })

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body))
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': buf.length })
  res.end(buf)
}

class BodyTooLarge extends Error {}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const c of req) {
    const buf = c as Buffer
    total += buf.length
    if (total > MAX_REQUEST_BODY_BYTES) throw new BodyTooLarge()
    chunks.push(buf)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
}

const server = http.createServer(async (req, res) => {
  // Guest-service contract: bearer token on everything (including /health) —
  // and **fail-closed** when the token was never configured (see INSECURE_NO_AUTH).
  if (!TOKEN && !INSECURE_NO_AUTH) {
    json(res, 401, {
      error: 'service token not configured — set OPENCHAMBER_SERVICE_TOKEN (openchamber launches this service with one); '
        + 'to run an explicitly unauthenticated loopback (dev/tests only), set OCRC_SERVICE_INSECURE_NO_AUTH=1',
    })
    return
  }
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
    json(res, 401, { error: 'unauthorized' })
    return
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      json(res, 200, { ok: true })
      return
    }
    // Remote instances: the service owns the manager directly (no :4099 hop).
    if (req.method === 'POST' && url.pathname === '/remote-instance') {
      const body = (await readBody(req)) as RemoteInstanceOp
      if (!body?.op) { json(res, 400, { error: 'op required' }); return }
      const reply = await remoteOps.handle(body)
      json(res, reply.status, reply.body)
      return
    }

    json(res, 404, { error: 'not found' })
  } catch (e) {
    if (e instanceof BodyTooLarge) {
      // 413 + ask for a disconnect: answer before the body has been fully
      // read; `close` drains the remaining upload bytes.
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify({ error: `payload too large (limit ${MAX_REQUEST_BODY_BYTES} bytes)` }))
      return
    }
    json(res, 500, { error: e instanceof Error ? e.message : String(e) })
  }
})

// `0` is a legitimate value (let the kernel pick a free port): tests use it to
// eliminate port collisions. A missing variable is the error.
if (process.env.OPENCHAMBER_SERVICE_PORT === undefined || process.env.OPENCHAMBER_SERVICE_PORT === '') {
  console.error('[ocrc] OPENCHAMBER_SERVICE_PORT missing — not launched by openchamber?')
  process.exit(1)
}
server.listen(PORT, '127.0.0.1', () => {
  // Report the **actual** bound port (with PORT=0 that is the kernel-assigned
  // one): callers/tests aim their requests by it.
  const addr = server.address()
  const bound = addr && typeof addr !== 'string' ? addr.port : PORT
  console.log(`[ocrc] service listening on 127.0.0.1:${bound}`)
  // Restore remote instances in the background; the UI tunnel belongs to the
  // desktop shell, so this only starts the far-side servers and the relay leg.
  // Cold-state detection: instances restore does not cover (or reuse) are no
  // longer stuck "unchecked" forever — enabled instances get a live probe
  // round right at startup (fire-and-forget, 5-minute cooldown).
  remoteManager.ensureAll()
  remoteManager.probeColdAll()
})

let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  remoteInstances.flush()
  remoteOps.dispose()
  remoteManager.dispose()
}
process.on('SIGTERM', () => { shutdown(); process.exit(0) })
process.on('SIGINT', () => { shutdown(); process.exit(0) })
