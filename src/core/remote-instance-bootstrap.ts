import { resolveComponentSources } from './components.js'
import type { ComponentSourceResolution } from './components.js'
import { instanceIdFor, type RemoteInstance } from './remote-instance.js'
import type { InstancePlan, RemoteInstanceManager, SyncAuthOutcome } from './remote-instance-bridge.js'
import type { RemoteInstancesStore } from './remote-instances.js'

/**
 * One-command takeover: the seven existing steps, in the order they have to run.
 *
 * This is a **sequencer, not a new capability** — every step is the same manager
 * call the panel and the individual CLI commands make. Its job is the thing a
 * sequence of shell commands gets wrong: the record has to survive later runs
 * (`uiPassword`, pinned engine path, custom ports), and a warning step
 * (`sync-auth` on a machine with no `auth.json`) must not abort a bootstrap that
 * can still finish.
 *
 * It never touches an adopted engine: `apply`/`up` only own the instance under
 * `~/.ocrc`, and `plan` is read-only.
 */

export type BootstrapStepName = 'record' | 'plan' | 'apply' | 'sync-auth' | 'sync-config' | 'up' | 'verify-auth' | 'pairlink'
export type BootstrapStepStatus = 'ok' | 'warn' | 'failed' | 'skipped'

/** The ready-state's only producers are verify-auth/bootstrap: verified =
 *  credentials verified ∧ definition surface verified; unverified = definition
 *  surface n/a (the control side has nothing configured — "not compared" is
 *  reported honestly) / partial / inconclusive; refused = refused; n/a =
 *  exclusive to explicit --no-sync-auth and dry-run. `up`/pairlink/plan must
 *  never compute readiness on their own. */
export type BootstrapReady = 'verified' | 'unverified' | 'refused' | 'n/a'

export interface BootstrapStep {
  name: BootstrapStepName
  status: BootstrapStepStatus
  detail: string
  /** Fatal steps decide `ok`; warning steps print and continue. */
  fatal: boolean
}

export interface BootstrapRecordInput extends Partial<Omit<RemoteInstance, 'id'>> {
  /** Existing record to update. Without it the id is derived from host + user. */
  id?: string
  host?: string
}

export interface BootstrapOptions {
  components?: string[]
  /** Component sources read the plugins array of the control side's
   *  opencode.json(c). Fatal semantics in the apply step; the sync-config step
   *  and --dry-run only collect a note. */
  componentsFromConfig?: boolean
  /** Default true: push the control side's provider credentials. */
  syncAuth?: boolean
  /** Default true: merge the whitelisted config onto the peer. */
  syncConfig?: boolean
  /** Default true: ask the peer for a fresh pairing link. */
  pairlink?: boolean
  force?: boolean
  engineVersion?: string
  /** Only the local record merge + `plan`; nothing is written to the peer. */
  dryRun?: boolean
  /** Called after `plan`. Returning false stops before `apply`. */
  confirm?: (plan: InstancePlan) => boolean | Promise<boolean>
  onStep?: (step: BootstrapStep) => void
  onLog?: (line: string) => void
}

export interface BootstrapResult {
  ok: boolean
  id: string
  /** The merged record as persisted (or as it would be, for `--dry-run`). */
  record?: RemoteInstance
  plan?: InstancePlan
  steps: BootstrapStep[]
  link?: string
  expiresAt?: string
  url?: string
  dryRun: boolean
  /** True when `confirm` said no — a cancellation, not a failure. */
  cancelled?: boolean
  /** Credential readiness (four-value enum, produced only by verify-auth).
   *  `credentialNote` is the human-readable clause of the completion line:
   *  verified = `credentials verified N/N; provider/default-model definitions
   *  verified`; n/a (control side unconfigured) = unverified + "provider /
   *  default-model not compared — control side has nothing configured";
   *  otherwise = the reason. */
  ready: BootstrapReady
  credentialNote: string
}

/** Drop `undefined` so a patch can never erase a stored field. */
function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/**
 * Merge the caller's explicit fields into the stored record — **never** a
 * fresh-record overwrite.
 *
 * `store.upsert` assigns its argument over the existing record, so an omitted
 * key passed as `undefined` (or a defaulted CLI flag) silently resets
 * `enginePath`, the ports and `uiPassword`. Bootstrap therefore sends only the
 * fields the user actually named; everything else stays as stored.
 */
export function mergeBootstrapRecord(store: RemoteInstancesStore, input: BootstrapRecordInput): RemoteInstance {
  const { id: inputId, ...fields } = input
  const explicit = defined(fields)
  const wantedId = inputId?.trim()
  const known = wantedId ? store.get(wantedId) : undefined
  const host = (typeof explicit.host === 'string' ? explicit.host.trim() : '') || known?.host
  if (!host) throw new Error('a host is required: pass an existing instance id, or --target/--host')
  const id = wantedId || instanceIdFor({ host, user: explicit.user ?? known?.user })
  const existing = known ?? store.get(id)

  // Password mode keeps the stored secret when the caller switched modes but
  // gave no new password; key mode still erases it (normalize does that too).
  if (explicit.sshAuth === 'password' && !explicit.sshPassword) {
    if (existing?.sshAuth !== 'password') {
      throw new Error('--ssh-auth password needs a password: pass --ssh-password, or feed one line from the terminal/stdin')
    }
    delete explicit.sshPassword
  }
  if (explicit.sshAuth === 'key') delete explicit.sshPassword

  return store.upsert({ ...explicit, host, id: existing?.id ?? id })
}

/** Component source resolution for bootstrap (syncOnly semantics — not fatal,
 *  notes collected). `--dry-run` uses it for dry-run notes; a real run feeds it
 *  to the sync-config step. The apply step's fatal semantics are carried by
 *  manager.apply's own strict resolution (installComponentsIfRequested). */
function componentSources(opts: BootstrapOptions): Promise<ComponentSourceResolution> {
  return resolveComponentSources({
    components: opts.components,
    componentsFromConfig: opts.componentsFromConfig,
    syncOnly: true,
  })
}

export async function bootstrapRemoteInstance(args: {
  store: RemoteInstancesStore
  manager: RemoteInstanceManager
  input: BootstrapRecordInput
  opts?: BootstrapOptions
}): Promise<BootstrapResult> {
  const { store, manager, input } = args
  const opts = args.opts ?? {}
  const dryRun = opts.dryRun === true
  const steps: BootstrapStep[] = []
  // Single readiness exit: only verify-auth may raise it to verified;
  // failure/cancel paths stay honestly at unverified, dry-run and
  // --no-sync-auth are n/a.
  let ready: BootstrapReady = 'unverified'
  let credentialNote = 'bootstrap did not complete credential handover'
  const record = (step: BootstrapStep): void => {
    steps.push(step)
    opts.onStep?.(step)
  }
  const skipped = (name: BootstrapStepName, fatal: boolean, detail: string): void => {
    record({ name, status: 'skipped', fatal, detail })
  }

  let merged: RemoteInstance
  try {
    merged = mergeBootstrapRecord(store, input)
    record({ name: 'record', status: 'ok', fatal: true, detail: `registered ${merged.id} → ${merged.host}:${merged.port}` })
  } catch (err) {
    record({ name: 'record', status: 'failed', fatal: true, detail: (err as Error).message })
    return { ok: false, id: input.id ?? '', steps, dryRun, ready, credentialNote }
  }
  const id = merged.id

  const skipRest = (from: BootstrapStepName, detail: string): void => {
    // Order: apply → sync-config → up → sync-auth → verify-auth → pairlink —
    // sync-auth runs only on the same live instance after up is healthy (no
    // pre-seeding, no reviving a staged write path).
    const order: BootstrapStepName[] = ['apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink']
    for (const name of order.slice(order.indexOf(from))) skipped(name, name === 'apply' || name === 'up', detail)
  }

  // ── plan ───────────────────────────────────────────────────────────────────
  let plan: InstancePlan
  try {
    plan = await manager.plan(id)
  } catch (err) {
    record({ name: 'plan', status: 'failed', fatal: true, detail: (err as Error).message })
    skipRest('apply', 'plan failed; not executed')
    return { ok: false, id, record: merged, steps, dryRun, ready, credentialNote }
  }
  if (!plan.reachable) {
    record({ name: 'plan', status: 'failed', fatal: true, detail: plan.sshError?.trim() || 'remote machine unreachable' })
    skipRest('apply', 'remote machine unreachable; not executed')
    return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
  }
  record({ name: 'plan', status: 'ok', fatal: true, detail: `reachable: ${plan.target} (${plan.actions.length} actions)` })
  if (dryRun) {
    // Surface the component-source classification notes on --dry-run too (not
    // fatal; a failed fetch hard-fails in a real run's apply step). Explicit
    // --component sources are only prepared here, never written to the peer.
    if (opts.componentsFromConfig || (opts.components?.length ?? 0) > 0) {
      try {
        const sources = await componentSources(opts)
        for (const note of sources.notes) opts.onLog?.(note)
        for (const f of sources.failures) opts.onLog?.(`entry ${f.index} \`${f.raw}\` failed to fetch: ${f.message} (a real apply would hard-fail)`)
      } catch (err) {
        opts.onLog?.(`component source resolution failed: ${(err as Error).message}`)
      }
    }
    skipRest('apply', '--dry-run: dry run, nothing written to the remote machine')
    return { ok: true, id, record: merged, plan, steps, dryRun: true, ready: 'n/a', credentialNote: 'dry run performs no credential handover' }
  }

  if (opts.confirm) {
    // A confirm that throws (tty vanished mid-prompt) is a failed terminal, not
    // a cancellation — and never an exception escaping to the CLI, which would
    // read it as a usage mistake.
    let yes: boolean
    try {
      yes = await opts.confirm(plan)
    } catch (err) {
      record({ name: 'apply', status: 'failed', fatal: true, detail: `confirm failed: ${(err as Error).message}` })
      skipRest('sync-config', 'confirm failed')
      return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
    }
    if (!yes) {
      record({ name: 'apply', status: 'skipped', fatal: true, detail: 'cancelled (nothing written to the remote machine)' })
      skipRest('sync-config', 'cancelled')
      return { ok: false, id, record: merged, plan, steps, dryRun, cancelled: true, ready, credentialNote }
    }
  }

  // ── apply ──────────────────────────────────────────────────────────────────
  let applied: { ok: boolean; detail: string }
  try {
    applied = await manager.apply(id, {
      components: opts.components,
      componentsFromConfig: opts.componentsFromConfig,
      force: opts.force,
      engineVersion: opts.engineVersion,
      onLog: opts.onLog,
    })
  } catch (err) {
    applied = { ok: false, detail: (err as Error).message }
  }
  record({ name: 'apply', status: applied.ok ? 'ok' : 'failed', fatal: true, detail: applied.detail })
  if (!applied.ok) {
    skipRest('sync-config', 'apply failed; not executed')
    return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
  }

  // ── sync-config (write the config first, then start — the engine loads the
  //    synced config on its very first start) ─────────────────────────────────
  if (opts.syncConfig === false) {
    skipped('sync-config', false, 'skipped by --no-sync-config')
  } else {
    try {
      // Component sources are resolved once here (syncOnly) and fed to
      // sync-config together with explicit --component sources — the bridge no
      // longer derives them a second time.
      const sources = await componentSources(opts)
      const config = await manager.syncConfig(id, { componentResolution: sources })
      record({ name: 'sync-config', status: config.ok ? 'ok' : 'warn', fatal: false, detail: config.detail })
    } catch (err) {
      record({ name: 'sync-config', status: 'warn', fatal: false, detail: (err as Error).message })
    }
  }

  // ── up ─────────────────────────────────────────────────────────────────────
  let up: { ok: boolean; detail: string }
  try {
    up = await manager.up(id)
  } catch (err) {
    up = { ok: false, detail: (err as Error).message }
  }
  record({ name: 'up', status: up.ok ? 'ok' : 'failed', fatal: true, detail: up.detail })
  if (!up.ok) {
    // A stopped host / fresh store has no pre-seeded shared auth.json:
    // sync-auth is refused right away (non-fatal warning), the HTTP health
    // state and a clear warning are kept, and no pairlink is generated either.
    skipped('sync-auth', false, 'the instance did not come up — credential sync refused (no shared auth.json pre-seeded)')
    skipped('verify-auth', false, 'instance did not come up — credentials cannot be handed over')
    skipped('pairlink', false, 'instance did not come up — no pairing link generated')
    return { ok: false, id, record: merged, plan, steps, dryRun, ready, credentialNote }
  }

  // ── sync-auth (explicit sync after up is healthy; written only on a
  //    successful bind, non-fatal) ────────────────────────────────────────────
  /** Fingerprint of the payload committed on first connect (passed in memory to
   *  verify-auth; never persisted). */
  let frozenFps: Record<string, string> | undefined
  if (opts.syncAuth === false) {
    skipped('sync-auth', false, 'skipped per --no-sync-auth')
  } else {
    try {
      const auth: SyncAuthOutcome = await manager.syncAuth(id)
      // The step mark branches on credentialState — refused/unknown/partial/failed are all not ok.
      record({
        name: 'sync-auth',
        status: auth.credentialState === 'verified' ? 'ok' : 'warn',
        fatal: false,
        detail: auth.detail,
      })
      frozenFps = auth.pushedFp
    } catch (err) {
      record({ name: 'sync-auth', status: 'warn', fatal: false, detail: (err as Error).message })
    }
  }

  // ── verify-auth (read-only re-check): non-fatal, the sole producer of ready ─
  if (opts.syncAuth === false) {
    skipped('verify-auth', false, 'skipped per --no-sync-auth')
    ready = 'n/a'
    credentialNote = 'skipped per --no-sync-auth'
  } else {
    try {
      const v = await manager.verifyAuth(id, { pushed: frozenFps })
      // Readiness rule: verified ⇔ credentials verified ∧ definition surface
      // verified — providerState n/a **must map to unverified** (a control side
      // with nothing configured also counts as "not compared", reported
      // honestly); refused is contagious; everything else is unverified.
      // The step mark and ready come from the same source.
      const providerState = v.provider?.state ?? 'unknown'
      if (v.credentialState === 'refused' || providerState === 'refused') {
        ready = 'refused'
        credentialNote = providerState === 'refused' && v.provider ? v.provider.detail : v.detail
      } else if (v.credentialState === 'verified' && providerState === 'verified') {
        ready = 'verified'
        credentialNote = `credentials verified ${v.effective.length}/${totalPushed(v, frozenFps)}; provider/default-model definitions verified`
      } else {
        ready = 'unverified'
        if (providerState === 'n/a') {
          credentialNote = `credentials verified; provider/default-model not compared — the control side has nothing configured`
        } else if (v.credentialState === 'verified' && providerState === 'partial') {
          const failedNamed = (v.provider?.checks ?? []).filter((c2) => !c2.ok).map((c2) => `${c2.id} (${c2.reason ?? ''})`).slice(0, 3).join(', ')
          credentialNote = `credentials verified; provider/default-model: partial — ${failedNamed || 'definition surface did not pass'}`
        } else {
          credentialNote = v.credentialState === 'verified'
            ? `credentials verified; provider/default-model: ${providerState} — definition surface evidence unavailable`
            : v.detail
        }
      }
      record({
        name: 'verify-auth',
        status: ready === 'verified' ? 'ok' : 'warn',
        fatal: false,
        detail: v.detail,
      })
    } catch (err) {
      record({ name: 'verify-auth', status: 'warn', fatal: false, detail: (err as Error).message })
      ready = 'unverified'
      credentialNote = (err as Error).message
    }
  }

  // ── pairlink ───────────────────────────────────────────────────────────────
  let link: string | undefined
  let expiresAt: string | undefined
  let url: string | undefined
  if (opts.pairlink === false) {
    skipped('pairlink', false, 'skipped by --no-pairlink')
  } else {
    try {
      const pair = await manager.pairLink(id)
      if (pair.ok && pair.link) {
        link = pair.link
        expiresAt = pair.expiresAt
        record({ name: 'pairlink', status: 'ok', fatal: false, detail: pair.detail })
      } else {
        record({ name: 'pairlink', status: 'warn', fatal: false, detail: pair.detail })
      }
      url = pair.url
    } catch (err) {
      record({ name: 'pairlink', status: 'warn', fatal: false, detail: (err as Error).message })
    }
  }

  return { ok: true, id, record: store.get(id) ?? merged, plan, steps, link, expiresAt, url, dryRun, ready, credentialNote }
}

/** The N/N denominator of the verified completion line: the number of entries
 *  pushed on first connect (the frozen baseline first, else the check result). */
function totalPushed(v: SyncAuthOutcome, frozen: Record<string, string> | undefined): number {
  return frozen ? Object.keys(frozen).length : v.effective.length
}
