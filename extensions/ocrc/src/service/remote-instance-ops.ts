/**
 * Remote-instance operations for the extension service.
 *
 * The service is the only long-lived OCRC process on the control side, so it
 * owns the manager directly (no :4099 hop). Long operations (`plan`, `apply`,
 * `up`, `down`, `probe`) return a job id: openchamber's host proxy gives each
 * service request 20 seconds, while provisioning easily takes minutes. The
 * panel polls `{op:'job', jobId}` and gets the final result.
 */
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { basename } from 'node:path'
import {
  DEFAULT_APP_VERSION, DEFAULT_IGNORE_PATHS, DEFAULT_INSTANCE_PORT, DEFAULT_LOCAL_PORT, NODE_RUNTIME,
  INSTANCE_SYNC_ENTRIES, PREFS_CARRY_FILES, SYNC_ENTRY_DIRECTIONS, enumerateSshIdentities, latestEngineVersion, latestPublishedPack,
  redactInstance, resolveEnginePin, resolveSshAlias, sanitizeIgnorePaths,
  type ApplyStepKey, type ApplyStepPhase, type InstanceStatus, type PrefsCarryFile, type RemoteInstance, type RemoteInstanceManager,
  type RemoteInstancesStore,
  type SshAliasResolution,
  type SshIdentityList,
} from '../../../../src/remote-instance/index.js'

/**
 * The first control-side port nothing is listening on, starting at the default.
 * A record whose local port is already taken fails at `up` with an
 * `ExitOnForwardFailure` message; suggesting a free one up front is cheaper than
 * that error. Bounded to a small window so a machine with many busy ports still
 * answers instead of scanning 65k.
 */
export async function firstFreeLocalPort(from = DEFAULT_LOCAL_PORT, window = 40): Promise<number> {
  for (let port = from; port < from + window; port += 1) {
    if (!(await isPortListening(port))) return port
  }
  return from
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    const done = (listening: boolean) => {
      socket.destroy()
      resolve(listening)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(700, () => done(false))
  })
}

export type RemoteInstanceOp =
  | { op: 'list' }
  | { op: 'add'; payload: Partial<RemoteInstance> & { host: string } }
  | { op: 'patch'; id: string; payload: Partial<RemoteInstance> }
  | { op: 'plan'; id: string }
  | { op: 'apply'; id: string; payload?: { confirm?: boolean; force?: boolean } }
  /** Upgrade to the channel-latest version (payload.to pins an explicit one;
   *  payload.engineOnly upgrades only the OpenCode engine while keeping
   *  OpenChamber unchanged); writes to the peer host, so the panel must confirm
   *  first. */
  | { op: 'upgrade'; id: string; payload?: { to?: string; keepOld?: boolean; engineOnly?: boolean } }
  /** Start or reuse. When spares are missing, the bridge side automatically
   *  runs the same push as apply first — that step writes to the peer host,
   *  and payload.confirm === true is the panel's explicit consent to that
   *  write (same handshake as apply). Unconfirmed with spares missing, the
   *  job result carries needsConsent + actions for the panel to guide the
   *  user through "install" first. */
  | { op: 'up'; id: string; payload?: { confirm?: boolean } }
  | { op: 'down'; id: string }
  | { op: 'probe'; id: string }
  | { op: 'status'; id: string }
  | { op: 'logs'; id: string; tail?: number }
  /** The peer-side logs (our serve redirect + the instance's own). A job: two
   *  ssh round trips on a slow peer. */
  | { op: 'peerlog'; id: string; lines?: number }
  | { op: 'url'; id: string }
  /** Suggest ports for a **new** record: the control-side local port is probed
   *  for real (we can see it), and the peer's instance port gets a default plus
   *  whatever the peer itself says about that port (see `plan`). */
  | { op: 'defaults' }
  /** The instance's UI password, so the panel can show/copy it for the
   *  browser-open path. Same trust domain as `ocrc remote connect`, which has
   *  always printed it. */
  | { op: 'uipassword'; id: string }
  /** Local-vs-peer config diff (both directions) + what one sync would do. */
  | { op: 'configdiff'; id: string }
  /** Push the whitelisted config. A job: two ssh round trips plus a tar
   *  stream, and the peer may be slow. `deletes` are peer-only files the user
   *  explicitly chose — never implied by the diff. `only` narrows the push to
   *  the tree's checkbox selection (file paths exact, directory paths cover);
   *  `only` absent means the record's per-entry sync scope is the default
   *  (the panel's "Sync scope" card — the same default the CLI's `--only`
   *  absence follows). */
  | { op: 'syncconfig'; id: string; payload?: { deletes?: string[]; keyDeletes?: string[]; only?: string[]; dryRun?: boolean } }
  /** Pull from the peer (peer → control side): peerOnly paths land
   *  zero-conflict; paths that differ on both sides overwrite after a
   *  snapshot. A job (ssh + tar stream). */
  | { op: 'pullfiles'; id: string; payload?: { paths?: string[]; dryRun?: boolean } }
  /** Per-instance ignore table: add/remove one pattern (immediate —
   *  store write, no ssh). The diff/push/pull view follows it at once. */
  | { op: 'ignoreadd'; id: string; payload: { pattern: string } }
  | { op: 'ignoreremove'; id: string; payload: { pattern: string } }
  /** Copy provider credentials (`auth.json`) — stdin, 0600, never echoed. */
  | { op: 'syncauth'; id: string }
  /** Ask the peer's own openchamber for a pairing link. A job, not a plain
   *  request: it ensures the `-L` for the link's URL, re-establishes the egress
   *  leg and starts monitoring, each of which is an ssh round trip — together
   *  they outlive the host proxy's 20 s budget. `address` names a LAN
   *  direct-connect candidate; `sudoPassword` only travels in this request's
   *  memory, never hits disk. When the result is `{ needsSudo: true, backend }`
   *  the panel collects the password and retries. */
  | { op: 'pairlink'; id: string; payload?: { address?: string; sudoPassword?: string } }
  /** The pairing-address menu: every peer address + a per-address reachability
   *  probe + the firewall truth. A job (two ssh round trips + per-address TCP
   *  probes). Picking an address is the user's call; this only lists the menu. */
  | { op: 'laninfo'; id: string }
  /** Revoke the firewall rule previously opened for the instance port (the
   *  follow-up when bind switches back to loopback). A job (probe + sudo +
   *  re-probe); without sudo it answers needsSudo, same handshake as pairlink. */
  | { op: 'lanclose'; id: string; payload?: { sudoPassword?: string } }
  /** Ssh identity quick-pick: metadata about this machine's ssh identity
   *  material (private-key candidates + ~/.ssh/config alias blocks). Read-only
   *  and zero key content — returns paths/aliases/field names, never the
   *  material itself. `resolve` names ONE picked alias: instead of the
   *  enumeration it runs the lazy `ssh -G` correction (read-only probe,
   *  BatchMode, no askpass, 1.5s cap) and answers that alias's effective
   *  host/port/user for the panel's display-only summary. The key path never
   *  rides the answer (`-G` reports default identities even when the alias
   *  configures none). */
  | { op: 'sshidentities'; resolve?: string }
  /** Control-side OpenChamber extensions + remote state (read-only). A job:
   *  one ssh round trip through the remote guest extension API. */
  | { op: 'extlist'; id: string }
  /** Push selected extensions and install/update them through the remote
   *  OpenChamber's own guest API (possibly one tar push per extension + one
   *  API round trip — a job). */
  | { op: 'extsync'; id: string; payload?: { ids?: string[]; carryGrants?: boolean; dryRun?: boolean } }
  /** Control-side openchamber preference files + the carry plan (read-only). */
  | { op: 'prefsinfo'; id: string }
  /** Carry the selected preference files to the remote ~/.config/openchamber
   *  (backup → replace → read-back; a job). */
  | { op: 'prefssync'; id: string; payload?: { files?: string[]; dryRun?: boolean } }
  /** Delete retained old version directories on the peer (the standalone
   *  "Clean up old versions" flow). `payload.dryRun` only reports. The real run
   *  is a job with the `prune` kind; the dry-run registers no kind, so
   *  preparation reads stay out of the re-attach ranking. The reply's
   *  `wouldRemove` carries the deletion plan (populated by a dry-run, mirrored
   *  from `removed` by a real run) — the popups itemize consent from it;
   *  `removed` is what WAS deleted (empty on a dry-run). */
  | { op: 'prune'; id: string; payload?: { dryRun?: boolean } }
  /** Remove the record (stopping the instance first). `payload.cleanup` opts
   *  into pruning the peer's old version directories in the same job — stop →
   *  prune → record removal, one verdict. A job (202 + poll), not a plain 200:
   *  the stop alone can outlive the host proxy's request budget. */
  | { op: 'delete'; id: string; payload?: { cleanup?: boolean } }
  /** Poll one started job by id (the panel's 1s loop; the reply carries the
   *  terminal result, the step track and the instance's log tail). */
  | { op: 'job'; jobId: string }
  /** Re-attach lookup for the SAME op (no new surface): with `id` and no
   *  jobId it answers that instance's current re-attachable job — a running
   *  write runner (apply / upgrade / up / prune / delete) outranks a running
   *  plan ("Check updates" is not write-lock blocked and can run mid-install),
   *  else the most recent terminal one with the same preference, still inside
   *  the TTL (prune has already dropped older ones). The reply carries the
   *  jobId so the panel can resume the normal poll loop after a remount had
   *  dropped it; the service-side job runs to completion regardless of the
   *  panel. */
  | { op: 'job'; id: string }

export interface OpsReply {
  status: number
  body: unknown
}

/**
 * The closed-set fields are checked here, not in the store. A typo
 * (`sshAuth: "Password"`, `egress: "directt"`) would otherwise be stored as-is
 * and read back as `undefined` by the arg builders, i.e. silently **key** mode
 * or **auto** policy — the user would see a "Permission denied" or an
 * unexpected detour and have nothing pointing at the cause.
 */
export function validateInstancePayload(payload: Partial<RemoteInstance> | undefined): string | undefined {
  const auth = payload?.sshAuth
  if (auth !== undefined && auth !== null && auth !== 'key' && auth !== 'password') {
    return `invalid sshAuth: ${String(auth)} (accepted: key, password)`
  }
  const egress = payload?.egress
  if (egress !== undefined && egress !== null && egress !== 'auto' && egress !== 'relay' && egress !== 'direct') {
    return `invalid egress: ${String(egress)} (accepted: auto, relay, direct)`
  }
  const provision = payload?.provision
  if (provision !== undefined && provision !== null && provision !== 'push' && provision !== 'reuse') {
    return `invalid provision: ${String(provision)} (accepted: push, reuse)`
  }
  const bind = payload?.bind
  if (bind !== undefined && bind !== null && bind !== 'loopback' && bind !== 'lan') {
    return `invalid bind: ${String(bind)} (accepted: loopback, lan)`
  }
  // The quick-pick fields are type-checked only (string, or empty = restore
  // the default identity); path content / alias existence is reported honestly
  // by the ssh/enumeration layer — this gate never invents what it cannot verify.
  const keyPath = payload?.sshKeyPath
  if (keyPath !== undefined && keyPath !== null && typeof keyPath !== 'string') {
    return 'invalid sshKeyPath: expected a string (empty string restores the default identity)'
  }
  const alias = payload?.sshAlias
  if (alias !== undefined && alias !== null && typeof alias !== 'string') {
    return 'invalid sshAlias: expected a string (empty string restores the default identity)'
  }
  // The sync scope is a closed set on both axes: only whitelist entry names
  // with a known direction survive. `{}` is the explicit "reset to default"
  // shape the panel's reset button sends; unknown names/values are refused
  // here (the store's normalize would silently drop them, and a silent drop
  // is how a typo'd scope looks like it works).
  const scope = payload?.syncScope
  if (scope !== undefined && scope !== null) {
    if (typeof scope !== 'object' || Array.isArray(scope)) {
      return 'invalid syncScope: expected an object (entry name → push/pull/skip; {} resets to the default)'
    }
    for (const [entry, direction] of Object.entries(scope)) {
      if (!INSTANCE_SYNC_ENTRIES.some((e) => e.entry === entry)) {
        return `invalid syncScope entry: ${entry} (accepted: ${INSTANCE_SYNC_ENTRIES.map((e) => e.entry).join(', ')})`
      }
      if (!SYNC_ENTRY_DIRECTIONS.includes(direction as never)) {
        return `invalid syncScope direction for ${entry}: ${String(direction)} (accepted: ${SYNC_ENTRY_DIRECTIONS.join(', ')})`
      }
    }
  }
  return undefined
}

/** One install sub-step in a job record. `state` advances only on real events
 *  from the manager (`onStep`) — pending rows are the honest "not started
 *  yet", never a timer-derived guess. The `key` set is the manager's
 *  ApplyStepKey; the panel owns localization. */
export interface JobStep {
  key: ApplyStepKey
  state: 'pending' | 'active' | 'done' | 'failed'
}

interface Job {
  state: 'running' | 'done' | 'error'
  result?: unknown
  error?: string
  startedAt: number
  /** Which instance this job operates on — `op:job` uses it to stream that
   *  instance's control-side log tail while the job runs (the operation console). */
  instanceId?: string
  /** The originating op name — only the long-lived, step-carrying runners set
   *  it (plan / apply / upgrade / up / prune / delete). The by-instance
   *  re-attach lookup filters on it: without the kind, a short peerlog job
   *  started during an install would win the lookup on recency and the
   *  re-attached console would follow the wrong job. Dry-run preparation reads
   *  deliberately omit it (they must never re-attach). */
  op?: string
  /** Install sub-step progress (apply jobs only): the full expected list is
   *  seeded up front from record facts (push vs reuse — the record decides),
   *  then flipped by manager events as each step really starts/finishes. */
  steps?: JobStep[]
  /** How the steps read: push-install pushes bytes; reuse-install only checks.
   *  The panel picks the label set from this mode (a reuse job must not say
   *  "push"). */
  stepsMode?: 'push' | 'reuse'
  /** Byte-weighted transfer progress. Bytes are counted where they enter the
   *  wire (the control side); the panel only renders what the poll carried.
   *  `total` is null while any open segment's size is unknown (tar paths) —
   *  no percent is fabricated for those. Absent until the first segment
   *  opens (before that the panel shows only the phase track). */
  progress?: JobProgress
}

/** One byte-weighted transfer segment (per-transfer readout). Closed segments
 *  freeze their sent/total; the open one tracks the running transfer. */
export interface JobProgressSegment {
  key: string
  sent: number
  total: number | null
}

export interface JobProgress {
  /** Bytes handed to ssh stdin so far (this job, all segments). */
  sent: number
  /** Sum of known transfer sizes; null while any open segment's total is
   *  unknown. */
  total: number | null
  steps: JobProgressSegment[]
}

/** Byte-progress accumulator for one job (§ the progress spec): a segment opens
 *  when bytes actually move under a step (`onStep` marks the active step;
 *  `onProgress` feeds the open segment), and closes when the step settles —
 *  closed segments freeze. Cache hits / "already in place" steps never open a
 *  segment (no `onProgress` fires), so the percent stays over bytes that really
 *  moved. Sent-only hooks (tar paths) feed a segment whose total stays null:
 *  the extsync/prefssync handlers open it by keeping the step context unset —
 *  the first `onProgress` opens the active segment directly. Frozen segments
 *  are tracked out-of-band, so the wire shape stays exactly { key, sent, total }. */
function createJobProgress(): {
  progress: JobProgress
  onStep: (key: string, phase: 'start' | 'done' | 'failed') => void
  onProgress: (sent: number, total?: number | null) => void
} {
  const progress: JobProgress = { sent: 0, total: 0, steps: [] }
  const frozen = new Set<JobProgressSegment>()
  let activeKey: string | undefined
  const openSegment = (key: string): JobProgressSegment => {
    let seg = progress.steps.find((s) => s.key === key && !frozen.has(s))
    if (!seg) {
      seg = { key, sent: 0, total: null }
      progress.steps.push(seg)
    }
    return seg
  }
  const closeSegment = (key: string): void => {
    const seg = progress.steps.find((s) => s.key === key && !frozen.has(s))
    if (seg) frozen.add(seg)
  }
  const recompute = (): void => {
    progress.sent = progress.steps.reduce((acc, s) => acc + s.sent, 0)
    progress.total = progress.steps.some((s) => s.total === null)
      ? null
      : progress.steps.reduce((acc, s) => acc + (s.total ?? 0), 0)
  }
  return {
    progress,
    onStep(key, phase) {
      if (phase === 'start') activeKey = key
      else if (activeKey === key) { closeSegment(key); activeKey = undefined }
      recompute()
    },
    onProgress(sent, total = null) {
      // The open segment: the active step when there is one (apply/upgrade),
      // otherwise the tar-sync segment (a single unnamed-context feed).
      const seg = openSegment(activeKey ?? 'transfer')
      seg.sent = sent
      if (total !== null && total > 0) seg.total = total
      recompute()
    },
  }
}

/** Apply an onStep event to the job's step list. An unknown key appends its
 *  row (defensive: the seeded list comes from record facts, the events come
 *  from the manager — a key the seeder did not predict is still real). */
function applyStepEvent(job: Job, key: ApplyStepKey, phase: ApplyStepPhase): void {
  if (!job.steps) return
  let step = job.steps.find((s) => s.key === key)
  if (!step) {
    step = { key, state: 'pending' }
    job.steps.push(step)
  }
  step.state = phase === 'start' ? 'active' : phase === 'failed' ? 'failed' : 'done'
}

/** The install's expected step list, from facts the service already holds: the
 *  record's provision mode decides push (probe → runtime → engine → app) vs
 *  reuse (three package checks). No fabricated entries: `components` is seeded
 *  only for an explicit component list, and unanticipated keys still append on
 *  their real events. */
function seedApplySteps(provision: 'push' | 'reuse'): JobStep[] {
  const keys: ApplyStepKey[] = provision === 'reuse'
    ? ['runtime', 'engine', 'app']
    : ['probe', 'runtime', 'engine', 'app']
  return keys.map((key) => ({ key, state: 'pending' as const }))
}

/** Final reconciliation at job exit, from the job's own verdict only: an ok
 *  apply means every seeded step ran (active/pending → done); an errored job
 *  marks the active step failed and leaves never-started rows pending. */
function reconcileStepsAtExit(job: Job, result: unknown): void {
  if (!job.steps) return
  const ok = (result as { ok?: boolean } | undefined)?.ok !== false
  for (const step of job.steps) {
    if (step.state === 'failed') continue
    if (ok) step.state = 'done'
    else if (step.state === 'active') step.state = 'failed'
  }
}

/**
 * Payload shape of verifyAuth (the post-start read-only re-check): the
 * credential six-state + the provider definition face. The service layer only
 * passes it through — no interpretation, no retry, no extra push — verifyAuth
 * itself has no write path, and when refused it costs zero SSH and zero
 * engine requests.
 */
type VerifyAuthPayload = Awaited<ReturnType<RemoteInstanceManager['verifyAuth']>>

/**
 * Degraded fallback for the post-start read-only verification (when verifyAuth
 * throws or times out and escapes up to this layer): synthesizes the `unknown`
 * six-state + provider unknown. This is an **informational** payload — up's
 * outcome belongs to manager.up alone, and a verification that did not run
 * never turns the start into a failure (the panel renders unknown as an
 * "verification evidence unavailable — re-run verify-auth later" info line,
 * not an error banner).
 */
function verifyUnavailable(message: string): VerifyAuthPayload {
  return {
    ok: false,
    credentialState: 'unknown',
    effective: [],
    failed: [],
    pending: [],
    skippedOauth: [],
    detail: `post-start read-only verification did not complete: ${message} — re-run verify-auth later`,
    provider: { state: 'unknown', checks: [], detail: 'verification evidence unavailable — re-run verify-auth later' },
  }
}

export interface RemoteInstanceOps {
  handle(op: RemoteInstanceOp): Promise<OpsReply>
  dispose(): void
}

const withStatus = (manager: RemoteInstanceManager) => (i: RemoteInstance) => ({
  ...redactInstance(i),
  status: manager.status(i.id) ?? null,
})

export function createRemoteInstanceOps({
  store,
  manager,
  jobTtlMs = 10 * 60_000,
  latestPack = () => latestPublishedPack(),
  latestEngine = () => latestEngineVersion(),
  sshIdentities = () => enumerateSshIdentities(homedir()),
  resolveAlias = (alias: string) => resolveSshAlias(homedir(), alias),
}: {
  store: RemoteInstancesStore
  manager: RemoteInstanceManager
  jobTtlMs?: number
  /** Injectable so tests never touch the network; production uses the registry. */
  latestPack?: () => Promise<{ ok: true; pack: { version: string; tag: string } } | { ok: false; error: string }>
  latestEngine?: () => Promise<{ ok: true; version: string } | { ok: false; error: string }>
  /** Ssh quick-pick injection point. The default enumerates the REAL user
   *  ~/.ssh (read-only metadata only — key filenames and config aliases; the
   *  production path never reads private key contents). ocrcHome() is ocrc's
   *  DATA root (~/.ocrc: store, locks, logs) and is not scanned here. Tests
   *  inject a fake home fixture or a pure stub and never touch the real
   *  ~/.ssh. */
  sshIdentities?: () => SshIdentityList
  /** The lazy `ssh -G` correction for one picked alias (same trust shape as
   *  sshIdentities: read-only metadata, one 1.5s-capped probe, no key path in
   *  the answer). Injectable so tests never spawn a real ssh. */
  resolveAlias?: (alias: string) => Promise<SshAliasResolution>
}): RemoteInstanceOps {
  const jobs = new Map<string, Job>()

  const prune = () => {
    const cutoff = Date.now() - jobTtlMs
    for (const [id, job] of jobs) {
      if (job.state !== 'running' && job.startedAt < cutoff) jobs.delete(id)
    }
    // Hard cap: a stuck panel must not grow this map without bound.
    if (jobs.size > 100) {
      for (const id of jobs.keys()) {
        if (jobs.size <= 100) break
        if (jobs.get(id)?.state !== 'running') jobs.delete(id)
      }
    }
  }

  const start = (fn: (job: Job) => Promise<unknown>, instanceId?: string, kind?: Job['op']): OpsReply => {
    prune()
    const jobId = randomUUID()
    const job: Job = { state: 'running', startedAt: Date.now(), instanceId, op: kind }
    jobs.set(jobId, job)
    void fn(job)
      .then((result) => {
        job.state = 'done'
        job.result = result
        reconcileStepsAtExit(job, result)
      })
      .catch((err: unknown) => {
        job.state = 'error'
        job.error = (err as Error).message
        reconcileStepsAtExit(job, undefined)
      })
    return { status: 202, body: { jobId } }
  }

  const statusFor = (id: string): InstanceStatus | undefined => manager.status(id)

  return {
    async handle(op) {
      // Closed-set fields the CLI writes to disk (--enabled/--bind/--egress
      // etc.) must be visible to the running service — re-read the store on
      // every request (store.reload itself guards unsaved local changes:
      // skipped while pending).
      try { store.reload() } catch { /* best effort */ }
      switch (op.op) {
        case 'list':
          return { status: 200, body: { instances: store.list().map(withStatus(manager)) } }

        case 'add': {
          const body = op.payload
          if (!body?.host || typeof body.host !== 'string') return { status: 400, body: { error: 'host is required' } }
          for (const [key, value] of [['port', body.port], ['instancePort', body.instancePort], ['localPort', body.localPort]] as const) {
            if (value != null && (!Number.isFinite(value) || value < 1 || value > 65535)) {
              return { status: 400, body: { error: `${key} is not a valid port` } }
            }
          }
          const authError = validateInstancePayload(body)
          if (authError) return { status: 400, body: { error: authError } }
          const saved = store.upsert({ ...body, host: body.host })
          return { status: 200, body: { instance: { ...redactInstance(saved), status: statusFor(saved.id) ?? null } } }
        }

        case 'patch': {
          const authError = validateInstancePayload(op.payload)
          if (authError) return { status: 400, body: { error: authError } }
          const updated = store.update(op.id, op.payload)
          if (!updated) return { status: 404, body: { error: 'no such instance' } }
          return { status: 200, body: { instance: { ...redactInstance(updated), status: statusFor(updated.id) ?? null } } }
        }

        case 'delete': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          if (op.payload?.cleanup !== undefined && typeof op.payload.cleanup !== 'boolean') {
            return { status: 400, body: { error: 'cleanup must be a boolean' } }
          }
          // One job, one verdict: stop → prune (when opted) → record removal.
          // The `cleaning` state is announced at job start AND re-announced
          // after down settles, before prune — down itself writes
          // offline/error when the stop completes, which would otherwise
          // overwrite the announcement mid-job and leave the prune phase
          // outside the panel's re-attach gate.
          const cleanup = op.payload?.cleanup === true
          const cleanupOut: { ok: boolean; removed: string[]; kept: string[]; verified: boolean; detail: string } | undefined = cleanup
            ? { ok: false, removed: [], kept: [], verified: false, detail: 'cleanup was not performed' }
            : undefined
          return start(async () => {
            const stopped = { ok: false, detail: '' }
            manager.announceState(op.id, 'cleaning', 'removing: stopping the instance and cleaning up')
            const down = await manager.down(op.id).catch((err: unknown) => ({ ok: false, detail: (err as Error).message }))
            stopped.ok = down.ok !== false
            stopped.detail = down.detail ?? (down.ok === false ? 'stop did not report a result' : '')
            // Re-announce (see the comment above): the prune phase must stay
            // inside the re-attach gate.
            manager.announceState(op.id, 'cleaning', cleanup ? 'removing: clearing old version directories' : 'removing: instance stopped, removing the record')
            if (cleanup && cleanupOut) {
              try {
                const pruned = await manager.prune(op.id)
                cleanupOut.ok = pruned.ok !== false
                cleanupOut.removed = pruned.removed ?? []
                cleanupOut.kept = pruned.kept ?? []
                cleanupOut.verified = pruned.ok !== false
                cleanupOut.detail = pruned.detail ?? ''
              } catch (err) {
                // The peer may be unreachable at this point: the record is
                // still removed and the cleanup is reported as not performed —
                // never as done.
                cleanupOut.ok = false
                cleanupOut.verified = false
                cleanupOut.detail = (err as Error).message
              }
            }
            store.remove(op.id)
            // Top-level ok is true whenever the record was removed — sub-
            // outcomes never paint a dishonest red banner for a removal that
            // did happen (the panel composes the human line from the fields).
            return { ok: true, record: 'removed', stopped, ...(cleanup ? { cleanup: cleanupOut } : {}) }
          }, op.id, 'delete')
        }

        case 'prune': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: 'no such instance' } }
          if (op.payload?.dryRun !== undefined && typeof op.payload.dryRun !== 'boolean') {
            return { status: 400, body: { error: 'dryRun must be a boolean' } }
          }
          const dryRun = op.payload?.dryRun === true
          return start(async () => {
            // The dry-run registers no job kind (the `start` kind argument above)
            // and announces no state — it is a preparation read, deliberately
            // invisible to the re-attach ranking. The real run announces
            // `cleaning` at job start so a remount mid-prune can re-attach, and
            // restores the pre-job state on the way out (prune itself never
            // touches the state table — leaving `cleaning` behind would lie
            // about an instance nothing is cleaning anymore).
            if (dryRun) return manager.prune(op.id, { dryRun: true })
            const prev = manager.status(op.id)
            manager.announceState(op.id, 'cleaning', 'clearing old version directories')
            try {
              return await manager.prune(op.id)
            } finally {
              const after = manager.status(op.id)
              if (after?.state === 'cleaning') {
                manager.announceState(op.id, prev?.state && prev.state !== 'cleaning' ? prev.state : 'offline', prev?.detail)
              }
            }
          }, op.id, dryRun ? undefined : 'prune')
        }

        case 'plan': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: 'no such instance' } }
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled — run ocrc remote set ${op.id} --enabled true first, then check` } }
          return start(() => manager.plan(op.id), op.id, 'plan')
        }

        case 'apply': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: 'no such instance' } }
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled — run ocrc remote set ${op.id} --enabled true first, then install` } }
          if (op.payload?.confirm !== true) {
            return { status: 409, body: { error: 'writing to the remote host requires explicit confirmation (confirm: true)', dryRun: true } }
          }
          return start((job) => {
            // Seed the expected step list from the record's provision mode —
            // push vs reuse is a record fact, so the panel can show N/M from
            // the first poll; every flip after that is a real manager event.
            const mode = inst.provision === 'reuse' && op.payload?.force !== true ? 'reuse' : 'push'
            job.steps = seedApplySteps(mode)
            job.stepsMode = mode
            // Byte-weighted transfer progress: segments open/close on the same
            // real manager events that flip the step track; the aggregate is
            // exposed on the job record for the poll reply.
            const bytes = createJobProgress()
            job.progress = bytes.progress
            return manager.apply(op.id, {
              force: op.payload?.force === true,
              onStep: (key: ApplyStepKey, phase: ApplyStepPhase) => {
                applyStepEvent(job, key, phase)
                bytes.onStep(key, phase)
              },
              onProgress: (sent, total) => bytes.onProgress(sent, total),
            })
          }, op.id, 'apply')
        }

        case 'upgrade': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: 'no such instance' } }
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled — run ocrc remote set ${op.id} --enabled true first, then upgrade` } }
          const engineOnly = op.payload?.engineOnly
          if (engineOnly !== undefined && typeof engineOnly !== 'boolean') {
            return { status: 400, body: { error: 'invalid engineOnly: expected a boolean' } }
          }
          if (engineOnly === true && op.payload?.to !== undefined) {
            return { status: 400, body: { error: 'engineOnly cannot be combined with an explicit target version' } }
          }
          if (engineOnly === true && op.payload?.keepOld === true) {
            return { status: 400, body: { error: 'engineOnly cannot be combined with keepOld' } }
          }
          const to = !engineOnly && typeof op.payload?.to === 'string' ? op.payload.to.trim() : ''
          if (to && !/^\d+\.\d+\.\d+$/.test(to)) {
            return { status: 400, body: { error: `invalid to: ${to} (expected x.y.z)` } }
          }
          // Same write-to-the-peer semantics as `apply`, so the same job pattern
          // (and the same "the panel must say it is writing" rule).
          // keepOld: the panel explicitly keeps the old version slot (by
          // default the old slot is cleaned up automatically after a
          // successful upgrade).
          // The step/byte hooks ride the delegation: an upgrade's transfers
          // used to be invisible to both the step track and byte progress. The
          // expected step list is seeded the same way the apply branch does —
          // the delegation lands in apply with force:false, so the record's
          // provision mode decides push vs reuse exactly as apply computes it;
          // without the seed, applyStepEvent drops every event and the upgrade
          // console would have no step track, no segment percent, no chip slot.
          return start((job) => {
            const mode: 'push' | 'reuse' = inst.provision === 'reuse' ? 'reuse' : 'push'
            job.steps = seedApplySteps(mode)
            job.stepsMode = mode
            const bytes = createJobProgress()
            job.progress = bytes.progress
            return manager.upgrade(op.id, {
              ...(engineOnly
                ? { engineOnly: true }
                : { ...(to ? { to } : {}), ...(op.payload?.keepOld === true ? { keepOld: true } : {}) }),
              onStep: (key, phase) => {
                applyStepEvent(job, key, phase)
                bytes.onStep(key, phase)
              },
              onProgress: (sent, total) => bytes.onProgress(sent, total),
            })
          }, op.id, 'upgrade')
        }

        case 'up': {
          const inst = store.get(op.id)
          if (!inst) return { status: 404, body: { error: 'no such instance' } }
          if (inst.enabled === false) return { status: 409, body: { error: `instance is disabled — run ocrc remote set ${op.id} --enabled true first, then start` } }
          // confirm === true is the panel's explicit consent to "auto-provision
          // writes the peer host" (up itself does not write; the write only
          // happens in the bridge's auto-provision step). Unconfirmed, the
          // bridge answers needsConsent when spares are missing — the job
          // result still lands on the front end, and the panel guides the user
          // through "install" first.
          return start(async () => {
            const up = await manager.up(op.id, op.payload?.confirm === true ? { yes: true } : {})
            // When up did not start (needsConsent from missing spares / start
            // failure) there is no running target to verify: verifyAuth is not
            // called at all — zero SSH, zero engine requests (not a failure
            // path; the panel renders up's own result).
            if (up.needsConsent === true || up.ok === false) return up
            // Post-start read-only verification: verifyAuth has no write path
            // and never retries or re-pushes; it already folds SSH timeouts
            // into the unknown six-state internally, and this adds one more
            // net — any throw degrades into an informational `verify` payload
            // passed through to the panel, never turning up fatal.
            try {
              const verify = await manager.verifyAuth(op.id)
              return { ...up, verify }
            } catch (err) {
              return { ...up, verify: verifyUnavailable((err as Error).message) }
            }
          }, op.id, 'up')
        }

        case 'down':
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.down(op.id), op.id)

        case 'probe':
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.probe(op.id), op.id)

        case 'status': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          const status = statusFor(op.id)
          if (!status) return { status: 404, body: { error: 'no such instance' } }
          // In-memory state is not enough: the desktop shell owns the UI tunnel
          // in this deployment, so only a live probe can say "online".
          const live = await manager.probe(op.id)
          // enabled=false is a configuration fact and comes before the live
          // probe — a disabled instance stays "disabled" even when probe
          // returns online; the state is never flipped back to online/offline.
          if (status.state === 'disabled') {
            return { status: 200, body: { status: { ...status, detail: live.detail ?? status.detail } } }
          }
          if (live.online) {
            return {
              status: 200,
              body: {
                status: {
                  ...status,
                  state: 'online',
                  detail: live.version ? `OpenChamber ${live.version} (live probe)` : (live.detail ?? status.detail),
                },
              },
            }
          }
          return {
            status: 200,
            body: {
              status: {
                ...status,
                state: status.state === 'online' ? 'offline' : status.state,
                detail: live.detail ?? status.detail,
              },
            },
          }
        }

        case 'logs': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          const lines = manager.logs(op.id)
          const tail = Number(op.tail ?? 100)
          return { status: 200, body: { lines: Number.isFinite(tail) && tail > 0 ? lines.slice(-tail) : lines } }
        }

        case 'peerlog': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.peerLogs(op.id, { lines: op.lines }), op.id)
        }

        case 'url': {
          const instance = store.get(op.id)
          if (!instance) return { status: 404, body: { error: 'no such instance' } }
          return {
            status: 200,
            body: { url: `http://127.0.0.1:${instance.localPort}`, online: manager.status(op.id)?.state === 'online' },
          }
        }

        case 'pairlink': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          for (const field of ['address', 'sudoPassword'] as const) {
            const v = op.payload?.[field]
            if (v !== undefined && typeof v !== 'string') {
              return { status: 400, body: { error: `${field} must be a string` } }
            }
          }
          const address = op.payload?.address?.trim()
          const sudoPassword = op.payload?.sudoPassword
          return start(() => manager.pairLink(op.id, {
            ...(address ? { address } : {}),
            ...(sudoPassword ? { sudoPassword } : {}),
          }), op.id)
        }

        case 'laninfo': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.lanInfo(op.id), op.id)
        }

        case 'lanclose': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          const pw = op.payload?.sudoPassword
          if (pw !== undefined && typeof pw !== 'string') {
            return { status: 400, body: { error: 'sudoPassword must be a string' } }
          }
          return start(() => manager.closeLanPort(op.id, pw ? { sudoPassword: pw } : {}), op.id)
        }

        case 'defaults': {
          const localPort = await firstFreeLocalPort()
          // Channel-latest (the add form's default pin and the "upgradable"
          // badge both come from here). On failure the error passes through
          // as-is; the panel shows "unknown" instead of guessing.
          // The two probes run concurrently: each has a 15 s cap, and serially
          // the worst case 30 s would blow the host proxy's 20 s request
          // budget (this is exactly how the add form's defaults died while the
          // control host was offline).
          const [latest, engineLatest] = await Promise.all([latestPack(), latestEngine()])
          return {
            status: 200,
            body: {
              localPort,
              instancePort: DEFAULT_INSTANCE_PORT,
              appVersion: DEFAULT_APP_VERSION,
              latestPack: latest.ok ? { version: latest.pack.version } : { error: latest.error },
              // The add form's default pin follows the same derivation chain
              // (tracking the control host's own engine) instead of a stale
              // hard-coded constant — panel and CLI defaults must agree.
              enginePin: resolveEnginePin(),
              engineLatest: engineLatest.ok ? { version: engineLatest.version } : { error: engineLatest.error },
              nodeRuntime: NODE_RUNTIME.version,
              // Two records must not share the control-side forward port, so the
              // suggestion also avoids what the store already claims.
              taken: store.list().map((i) => i.localPort),
            },
          }
        }

        case 'uipassword': {
          const instance = store.get(op.id)
          if (!instance) return { status: 404, body: { error: 'no such instance' } }
          if (!instance.uiPassword) return { status: 404, body: { error: 'this instance has no UI password' } }
          return { status: 200, body: { uiPassword: instance.uiPassword, url: `http://127.0.0.1:${instance.localPort}` } }
        }

        case 'configdiff': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.configDiff(op.id), op.id)
        }

        case 'syncconfig': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          for (const field of ['deletes', 'keyDeletes', 'only'] as const) {
            const value = op.payload?.[field]
            if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))) {
              return { status: 400, body: { error: `${field} must be a string[]` } }
            }
          }
          return start(() => manager.syncConfig(op.id, {
            deletes: op.payload?.deletes,
            keyDeletes: op.payload?.keyDeletes,
            only: op.payload?.only,
            dryRun: op.payload?.dryRun === true,
          }), op.id)
        }

        case 'pullfiles': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          const paths = op.payload?.paths
          if (paths !== undefined && (!Array.isArray(paths) || paths.some((v) => typeof v !== 'string'))) {
            return { status: 400, body: { error: 'paths must be a string[]' } }
          }
          return start(() => manager.pullFiles(op.id, {
            paths,
            dryRun: op.payload?.dryRun === true,
          }), op.id)
        }

        case 'ignoreadd':
        case 'ignoreremove': {
          const instance = store.get(op.id)
          if (!instance) return { status: 404, body: { error: 'no such instance' } }
          const pattern = op.payload?.pattern
          if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 256) {
            return { status: 400, body: { error: 'pattern must be 1-256 characters' } }
          }
          // sanitize is the single grammar gate: what it drops never enters the table.
          const current = instance.ignorePaths ?? [...DEFAULT_IGNORE_PATHS]
          const next = op.op === 'ignoreadd'
            ? sanitizeIgnorePaths([...current, pattern.trim()])
            : current.filter((p) => p !== pattern.trim())
          store.update(op.id, { ignorePaths: next })
          return { status: 200, body: { ignorePaths: next } }
        }

        case 'syncauth': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.syncAuth(op.id), op.id)
        }

        case 'extlist': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.extensionsList(op.id), op.id)
        }

        case 'extsync': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          const ids = op.payload?.ids
          if (ids !== undefined) {
            if (!Array.isArray(ids) || ids.some((v) => typeof v !== 'string')) {
              return { status: 400, body: { error: 'ids must be a string[]' } }
            }
            if (ids.length > 64) return { status: 400, body: { error: 'ids must contain at most 64 entries' } }
            if (ids.some((v) => v.length < 1 || v.length > 128)) {
              return { status: 400, body: { error: 'each extension id must be 1-128 characters' } }
            }
          }
          if (op.payload?.carryGrants !== undefined && typeof op.payload.carryGrants !== 'boolean') {
            return { status: 400, body: { error: 'carryGrants must be a boolean' } }
          }
          if (op.payload?.dryRun !== undefined && typeof op.payload.dryRun !== 'boolean') {
            return { status: 400, body: { error: 'dryRun must be a boolean' } }
          }
          return start((job) => {
            // Tar pushes have no denominator (§ the progress spec): one open
            // segment, total stays null throughout, sent is live. The dry-run
            // moves no bytes: progress stays undefined (nothing is rendered).
            if (op.payload?.dryRun === true) {
              return manager.syncExtensions(op.id, {
                ids,
                carryGrants: op.payload?.carryGrants,
                dryRun: true,
              })
            }
            const bytes = createJobProgress()
            job.progress = bytes.progress
            return manager.syncExtensions(op.id, {
              ids,
              carryGrants: op.payload?.carryGrants,
              dryRun: false,
              onProgress: (sent) => bytes.onProgress(sent),
            })
          }, op.id)
        }

        case 'prefsinfo': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          return start(() => manager.prefsInfo(op.id), op.id)
        }

        case 'prefssync': {
          if (!store.get(op.id)) return { status: 404, body: { error: 'no such instance' } }
          const files = op.payload?.files
          if (files !== undefined) {
            if (!Array.isArray(files) || files.some((v) => typeof v !== 'string')) {
              return { status: 400, body: { error: 'files must be a string[]' } }
            }
            const unknown = files.filter((file) => !(PREFS_CARRY_FILES as readonly string[]).includes(file))
            if (unknown.length > 0) {
              return { status: 400, body: { error: `unknown preference files: ${unknown.join(', ')} (accepted: ${PREFS_CARRY_FILES.join(', ')})` } }
            }
          }
          if (op.payload?.dryRun !== undefined && typeof op.payload.dryRun !== 'boolean') {
            return { status: 400, body: { error: 'dryRun must be a boolean' } }
          }
          return start((job) => {
            // Same tar-segment rule as extsync: sent-only, total null, and no
            // segment at all for a dry-run.
            if (op.payload?.dryRun === true) {
              return manager.syncPrefs(op.id, {
                files: files as PrefsCarryFile[] | undefined,
                dryRun: true,
              })
            }
            const bytes = createJobProgress()
            job.progress = bytes.progress
            return manager.syncPrefs(op.id, {
              files: files as PrefsCarryFile[] | undefined,
              dryRun: false,
              onProgress: (sent) => bytes.onProgress(sent),
            })
          }, op.id)
        }

        case 'job': {
          // One reply shape, two addressing modes: by jobId (the poll) or by
          // instance id (the re-attach lookup — running first, else the most
          // recent terminal still in the map). The header comment on the op
          // union documents the choice to extend `job` instead of adding a
          // lookup op name.
          let job: Job | undefined
          let jobKey: string | undefined
          if ('jobId' in op) {
            job = jobs.get(op.jobId)
            jobKey = op.jobId
          } else {
            prune()
            // Re-attach RANKING, not a flat recency filter. The write runners
            // (apply / upgrade / up / prune / delete) always outrank plan:
            // "Check updates" is deliberately exempt from the panel's write
            // lock, so it can run DURING an install, and a newer running plan
            // must never steal the re-attached console from the install. plan
            // itself is read-only and carries no steps — it is in the
            // candidate set only so a standalone "Check updates" remount
            // still finds its verdict. Terminal candidates rank the same way
            // (terminal write runner > terminal plan), because the verdict the
            // card needs is the install's. Plain/legacy jobs (op undefined —
            // peerlog, dry-runs and the other preparation reads) never win.
            const writeOps = new Set(['apply', 'upgrade', 'up', 'prune', 'delete'])
            let runningWrite: { key: string; job: Job } | undefined
            let runningPlan: { key: string; job: Job } | undefined
            let terminalWrite: { key: string; job: Job } | undefined
            let terminalPlan: { key: string; job: Job } | undefined
            for (const [key, j] of jobs) {
              if (j.instanceId !== op.id) continue
              if (j.op === undefined) continue
              const isWrite = writeOps.has(j.op)
              if (!isWrite && j.op !== 'plan') continue
              if (j.state === 'running') {
                if (isWrite) {
                  if (!runningWrite || j.startedAt >= runningWrite.job.startedAt) runningWrite = { key, job: j }
                } else if (!runningPlan || j.startedAt >= runningPlan.job.startedAt) {
                  runningPlan = { key, job: j }
                }
              } else if (isWrite) {
                if (!terminalWrite || j.startedAt >= terminalWrite.job.startedAt) terminalWrite = { key, job: j }
              } else if (!terminalPlan || j.startedAt >= terminalPlan.job.startedAt) {
                terminalPlan = { key, job: j }
              }
            }
            const running = runningWrite ?? runningPlan
            const terminal = terminalWrite ?? terminalPlan
            job = (running ?? terminal)?.job
            jobKey = (running ?? terminal)?.key
          }
          if (!job) {
            return { status: 404, body: { error: 'jobId' in op ? 'no such instance' : 'no job for this instance' } }
          }
          return {
            status: 200,
            body: {
              // The poll already knows its jobId; the re-attach reply needs it
              // to resume the normal poll loop after a remount.
              jobId: jobKey,
              // `op`: which runner this job belongs to — the re-attach path
              // needs it to recognize a re-attached delete job and render its
              // page verdict banner (the card dies with the record before any
              // card-scoped verdict could render).
              job: {
                op: job.op,
                state: job.state,
                result: job.result,
                error: job.error,
                startedAt: job.startedAt,
                steps: job.steps ? { mode: job.stepsMode ?? 'push', items: job.steps } : undefined,
                progress: job.progress,
              },
              // The operation console stream: the instance's control-side log while
              // the job runs (and once more on the final poll). This is the same
              // log `op:logs` serves — milestones the manager itself wrote, never
              // raw ssh output.
              logTail: job.instanceId ? manager.logs(job.instanceId).slice(-120) : undefined,
            },
          }
        }

        case 'sshidentities': {
          // The lazy `ssh -G` correction rides the SAME op (no new surface):
          // `resolve` names the one alias the user just picked; the answer
          // only enriches the panel's display summary (dialing keeps going
          // through the alias, the record is untouched, and the key path is
          // structurally absent from the resolution).
          const wanted = typeof op.resolve === 'string' ? op.resolve.trim() : ''
          if (wanted) {
            const resolution = await resolveAlias(wanted)
            return { status: 200, body: { resolution } }
          }
          const list = sshIdentities()
          // Recently used paths (an aid for hand-typed input): sshKeyPath values
          // from existing instance records, deduplicated, appended at the end
          // of the candidates — read from the records, zero new storage, key
          // content still never leaves the process. The structured `recent`
          // flag lets the UI render its own localized suffix.
          const recent = [...new Set(store.list().map((i) => (i.sshKeyPath ?? '').trim()).filter(Boolean))]
            .filter((p) => !list.candidates.some((c) => c.value === p))
            .map((p) => ({ kind: 'key' as const, value: p, label: basename(p), recent: true }))
          return { status: 200, body: { ...list, candidates: [...list.candidates, ...recent] } }
        }

        default: {
          // Compile-time exhaustiveness: every union member above has a case, so
          // `op` narrows to `never` here. Without this, a new op would silently
          // answer 400 and the panel would show "unknown op" for a feature that
          // looks implemented. The runtime test walks the same list.
          const exhaustive: never = op
          return { status: 400, body: { error: `unknown op: ${JSON.stringify(exhaustive)}` } }
        }
      }
    },

    dispose() {
      jobs.clear()
    },
  }
}
