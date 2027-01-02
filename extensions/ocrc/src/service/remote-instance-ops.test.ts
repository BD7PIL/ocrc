import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApplyStepKey, ApplyStepPhase, RemoteInstance, RemoteInstanceManager, RemoteInstancesStore } from '../../../../src/remote-instance/index.js'
import { createRemoteInstancesStore } from '../../../../src/remote-instance/index.js'
import { createRemoteInstanceOps, type RemoteInstanceOp } from './remote-instance-ops.js'

function makeStore(initial: RemoteInstance[] = []): RemoteInstancesStore {
  let items = initial.map((i) => ({ ...i }))
  return {
    list: () => items.map((i) => ({ ...i })),
    get: (id) => {
      const i = items.find((x) => x.id === id)
      return i ? { ...i } : undefined
    },
    upsert: (input) => {
      const id = input.id?.trim() || `${input.user ? `${input.user}@` : ''}${input.host}`
      const rec = {
        port: 22, instancePort: 2610, localPort: 4610, appVersion: '2.3.3',
        enabled: true, uiPassword: 'pw-test', ...input, id,
      } as RemoteInstance
      const existing = items.find((x) => x.id === id)
      if (existing) Object.assign(existing, rec)
      else items.push(rec)
      return { ...rec }
    },
    update: (id, patch) => {
      const i = items.find((x) => x.id === id)
      if (!i) return undefined
      Object.assign(i, patch)
      return { ...i }
    },
    remove: (id) => {
      const before = items.length
      items = items.filter((x) => x.id !== id)
      return items.length < before
    },
    reload: () => {},
    flush: () => {},
  }
}

function makeManager(): RemoteInstanceManager {
  return {
    plan: vi.fn(async (id: string) => ({ id, target: 'h:22', reachable: true, engineCandidates: [], actions: ['install'], url: 'http://127.0.0.1:4610' })),
    // The shared mock fires the three package steps common to both install
    // modes (push and reuse); `probe` is push-only and the real bridge decides
    // that from the record, so it stays out of this mock. The leading await
    // lets the 202 reply land before any event fires — an apply is a job, not
    // an inline answer.
    apply: vi.fn(async (_id: string, opts?: { force?: boolean; onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void }) => {
      await Promise.resolve()
      opts?.onStep?.('runtime', 'start')
      opts?.onStep?.('runtime', 'done')
      opts?.onStep?.('engine', 'start')
      opts?.onStep?.('engine', 'done')
      opts?.onStep?.('app', 'start')
      opts?.onStep?.('app', 'done')
      return { ok: true, detail: 'provisioning complete' }
    }),
    upgrade: vi.fn(async (_id: string, opts?: { onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void }) => {
      await Promise.resolve()
      opts?.onStep?.('runtime', 'start')
      opts?.onStep?.('runtime', 'done')
      opts?.onStep?.('engine', 'start')
      opts?.onStep?.('engine', 'done')
      opts?.onStep?.('app', 'start')
      opts?.onStep?.('app', 'done')
      return { ok: true, changed: true, from: '2.2.0', to: '2.3.3', detail: 'upgrade complete' }
    }),
    up: vi.fn(async () => ({ ok: true, detail: 'online' })),
    down: vi.fn(async () => ({ ok: true, detail: 'stopped' })),
    prune: vi.fn(async () => ({ ok: true, removed: [] as string[], wouldRemove: [] as string[], kept: ['2.3.3'], detail: 'no old version directories to clear (openchamber/ holds only: 2.3.3)' })),
    announceState: vi.fn(),
    probe: vi.fn(async () => ({ online: true, version: '2.3.3' })),
    pairLink: vi.fn(async () => ({
      ok: true, detail: 'pairing link created', link: 'openchamber://connect?v=2&p=abc', expiresAt: '2026-10-17T12:00:00Z',
    })),
    lanInfo: vi.fn(async () => ({
      ok: true, port: 2610, bind: 'lan', addresses: ['192.0.2.101', '198.51.100.202'],
      reachable: { '192.0.2.101': true, '198.51.100.202': false },
      firewall: { backend: 'firewalld', portOpen: 'closed', sudo: 'needed' },
    })),
    closeLanPort: vi.fn(async () => ({ ok: true, detail: 'revoked 2610/tcp — LAN direct connect closes immediately', changed: true })),
    configDiff: vi.fn(async () => ({
      localDir: '/home/u/.config/opencode', add: ['skill/a.md'], change: [], same: [], peerOnly: ['agent/old.md'],
      unknown: [], auth: { local: true, peer: false }, ignore: { patterns: ['**/__pycache__/'], filtered: 0 },
      plan: { basename: 'opencode.json', configChanged: true, files: ['opencode.json', 'skill/a.md'], deletes: [], droppedManagedKeys: [], secretsReplaced: [], baseUrlRewrites: [], notes: [] },
    })),
    syncConfig: vi.fn(async () => ({ ok: true, detail: 'synced 2 files' })),
    pullFiles: vi.fn(async () => ({ ok: true, detail: 'pulled 1 file', pulled: ['agent/old.md'] })),
    syncAuth: vi.fn(async () => ({ ok: true, detail: 'credentials synced (512 bytes → peer 0600)' })),
    extensionsList: vi.fn(async () => ({ ok: true, entries: [], notes: [], detail: '0 local extension(s), 0 on the remote' })),
    syncExtensions: vi.fn(async () => ({ ok: true, detail: 'sync-extensions: 1 installed', notes: [], results: [] })),
    prefsInfo: vi.fn(async () => ({ ok: true, detail: '4 preference file(s) checked', files: [], notes: [] })),
    syncPrefs: vi.fn(async () => ({ ok: true, detail: 'synced 1 file(s)', wrote: ['settings.json'], notes: [] })),
    // The post-start read-only re-check hook on up. All green by default —
    // cases override it into refused/throwing as needed; the "never called"
    // assertions live in the up-verification group.
    verifyAuth: vi.fn(async () => ({
      ok: true, credentialState: 'verified', effective: ['synth-a'], failed: [], pending: [], skippedOauth: [],
      detail: 'credentials verified 1/1 (per-instance read-only re-check)',
      provider: { state: 'verified' as const, checks: [{ id: 'synth-a', ok: true }], detail: 'definition face verified' },
    })),
    status: (id: string) => ({ id, state: 'online' as const, url: 'http://127.0.0.1:4610', tunnelOwner: 'external' as const, logTail: [] }),
    statusAll: () => [],
    logs: () => ['line 1', 'line 2'],
    peerLogs: vi.fn(async () => ({ ok: true, instance: ['serve ready'], app: ['http 200'], paths: { instance: '/home/user/.ocrc/remote/instance.log', app: '/home/user/.config/openchamber/logs/openchamber-2610.log' } })),
    ensureAll: vi.fn(),
    dispose: vi.fn(),
  } as unknown as RemoteInstanceManager
}

const instance = (over: Partial<RemoteInstance> = {}): RemoteInstance => ({
  id: 'user@h', host: 'h', port: 22, instancePort: 2610, localPort: 4610,
  appVersion: '2.3.3', enabled: true, uiPassword: 'pw-secret', ...over,
} as RemoteInstance)

async function waitJob(ops: ReturnType<typeof createRemoteInstanceOps>, jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const reply = await ops.handle({ op: 'job', jobId })
    const job = (reply.body as { job: { state: string; result?: unknown; error?: string } }).job
    if (job.state !== 'running') return job as unknown as Record<string, unknown>
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('job did not settle')
}

describe('remote-instance ops', () => {
  it('list redacts the instance password and merges status', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager: makeManager() })
    const reply = await ops.handle({ op: 'list' })
    expect(reply.status).toBe(200)
    const body = reply.body as { instances: Array<Record<string, unknown>> }
    expect(body.instances).toHaveLength(1)
    expect(body.instances[0].hasUiPassword).toBe(true)
    expect(JSON.stringify(body)).not.toMatch(/pw-secret|"uiPassword"/)
    expect(body.instances[0].status).toMatchObject({ state: 'online' })
  })

  it('add validates host and ports', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore(), manager: makeManager() })
    expect((await ops.handle({ op: 'add', payload: { host: '' } })).status).toBe(400)
    expect((await ops.handle({ op: 'add', payload: { host: 'h', port: 0 } })).status).toBe(400)
    const ok = await ops.handle({ op: 'add', payload: { host: 'h' } })
    expect(ok.status).toBe(200)
    expect((ok.body as { instance: { hasUiPassword: boolean } }).instance.hasUiPassword).toBe(true)
  })

  it('rejects an auth mode outside the closed set (a typo must not read as key mode)', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager: makeManager() })
    expect((await ops.handle({ op: 'add', payload: { host: 'h', sshAuth: 'Password' as never } })).status).toBe(400)
    expect((await ops.handle({ op: 'patch', id: 'user@h', payload: { sshAuth: 'passwd' as never } })).status).toBe(400)
    // The two real modes go through, and the password never comes back.
    const ok = await ops.handle({ op: 'add', payload: { host: 'h', sshAuth: 'password', sshPassword: 'peer-secret' } })
    expect(ok.status).toBe(200)
    const body = ok.body as { instance: Record<string, unknown> }
    expect(body.instance.hasSshPassword).toBe(true)
    expect(JSON.stringify(body)).not.toContain('peer-secret')
  })

  it('syncScope patch is a closed set on both axes: whitelist names × known directions ({} = reset)', async () => {
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager: makeManager() })
    // A name the whitelist does not own is refused (never silently dropped).
    expect((await ops.handle({ op: 'patch', id: 'user@h', payload: { syncScope: { 'routing.json': 'pull' as never } } })).status).toBe(400)
    // A value outside the direction vocabulary is refused.
    expect((await ops.handle({ op: 'patch', id: 'user@h', payload: { syncScope: { skills: 'both' as never } } })).status).toBe(400)
    // A non-object shape is refused.
    expect((await ops.handle({ op: 'patch', id: 'user@h', payload: { syncScope: 'skills' as never } })).status).toBe(400)
    // Valid directions on real whitelist entries go through and land in the record.
    const ok = await ops.handle({ op: 'patch', id: 'user@h', payload: { syncScope: { skills: 'skip', 'AGENTS.md': 'pull' } } })
    expect(ok.status).toBe(200)
    expect(store.get('user@h')?.syncScope).toEqual({ skills: 'skip', 'AGENTS.md': 'pull' })
    // `{}` is the explicit back-to-default shape; this raw test store keeps it
    // verbatim — the production store's normalize turns {} into undefined
    // (covered by the core round-trip test).
    const reset = await ops.handle({ op: 'patch', id: 'user@h', payload: { syncScope: {} } })
    expect(reset.status).toBe(200)
    expect(store.get('user@h')?.syncScope).toEqual({})
  })

  it('long ops return a job and expose the result through polling', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'plan', id: 'user@h' })
    expect(started.status).toBe(202)
    const jobId = (started.body as { jobId: string }).jobId
    const job = await waitJob(ops, jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ reachable: true })
    expect(manager.plan).toHaveBeenCalledWith('user@h')
  })

  it('apply without confirm is a dry run; with confirm it runs as a job', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const gate = await ops.handle({ op: 'apply', id: 'user@h', payload: {} })
    expect(gate.status).toBe(409)
    expect(gate.body).toMatchObject({ dryRun: true })
    expect(manager.apply).not.toHaveBeenCalled()

    const started = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true, force: true } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(manager.apply).toHaveBeenCalledWith('user@h', { force: true, onStep: expect.any(Function), onProgress: expect.any(Function) })
  })

  it('apply jobs carry live step progress: the expected list is seeded from record facts, flipped by manager events, reconciled at exit', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true } })
    expect(started.status).toBe(202)
    const jobId = (started.body as { jobId: string }).jobId
    type Steps = { mode: string; items: Array<{ key: string; state: string }> }
    const stepsOf = (reply: { body: unknown }) =>
      (reply.body as { job: { steps?: Steps } }).job.steps

    // The first poll already sees the full expected list: push mode seeds
    // probe → runtime → engine → app (seeded synchronously from record facts,
    // before any event). The pending-first-poll semantics are pinned exactly
    // by the gated mid-run test below.
    const first = stepsOf(await ops.handle({ op: 'job', jobId }))
    expect(first?.mode).toBe('push')
    expect(first?.items.map((s) => s.key)).toEqual(['probe', 'runtime', 'engine', 'app'])

    // The manager mock fires every step's real start/done — after the ok exit
    // the record reads 4/4 done.
    const job = await waitJob(ops, jobId)
    expect(job.state).toBe('done')
    expect((job as unknown as { steps: Steps }).steps.items.every((s) => s.state === 'done')).toBe(true)
    expect((job as unknown as { steps: Steps }).steps.items).toHaveLength(4)
  })

  it('step states flip only on real events: a mid-run read shows done/active/pending, and a failed exit marks the active step without completing the never-started ones', async () => {
    const manager = makeManager()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    manager.apply = vi.fn(async (_id: string, opts?: { onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void }) => {
      opts?.onStep?.('probe', 'start')
      opts?.onStep?.('probe', 'done')
      opts?.onStep?.('runtime', 'start')
      await gate
      opts?.onStep?.('runtime', 'failed')
      return { ok: false, detail: 'the runtime push failed' }
    })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true } })
    const jobId = (started.body as { jobId: string }).jobId
    type Steps = { mode: string; items: Array<{ key: string; state: string }> }
    const jobOf = (reply: { body: unknown }) => (reply.body as { job: { state: string; steps?: Steps } }).job

    // Mid-run: exactly what happened so far — nothing more.
    const mid = jobOf(await ops.handle({ op: 'job', jobId }))
    expect(mid.state).toBe('running')
    expect(mid.steps?.items.map((s) => s.state)).toEqual(['done', 'active', 'pending', 'pending'])

    release()
    const job = (await waitJob(ops, jobId)) as unknown as { state: string; result?: { ok?: boolean }; steps: Steps }
    expect(job.state).toBe('done')
    expect(job.result?.ok).toBe(false)
    // Reconciliation from the job's own verdict: the failed step stays failed,
    // the never-started rows stay pending (no invented completion).
    expect(job.steps.items.map((s) => s.state)).toEqual(['done', 'failed', 'pending', 'pending'])
  })

  it('job by instance id (the re-attach lookup): running first, then the most recent terminal; the reply carries the jobId to resume polling', async () => {
    const manager = makeManager()
    let release!: (value: Awaited<ReturnType<RemoteInstanceManager['plan']>>) => void
    const gate = new Promise<Awaited<ReturnType<RemoteInstanceManager['plan']>>>((resolve) => { release = resolve })
    manager.plan = vi.fn(async () => gate)
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'plan', id: 'user@h' })
    const jobId = (started.body as { jobId: string }).jobId
    // While running: the by-id lookup answers the running job with the jobId
    // (the panel resumes the normal poll loop with it) and the log tail (the
    // operation console survives the remount).
    const attach = await ops.handle({ op: 'job', id: 'user@h' })
    expect(attach.status).toBe(200)
    const attachBody = attach.body as { jobId: string; job: { state: string }; logTail?: string[] }
    expect(attachBody.jobId).toBe(jobId)
    expect(attachBody.job.state).toBe('running')
    expect(attachBody.logTail).toEqual(['line 1', 'line 2'])
    // An id without a job is an honest miss — the panel attaches nothing.
    expect((await ops.handle({ op: 'job', id: 'other@h' })).status).toBe(404)
    // Settled: the same lookup answers the terminal job with its result.
    release({ id: 'user@h', target: 'h:22', reachable: true, engineCandidates: [], actions: [], url: 'http://127.0.0.1:4610' })
    await waitJob(ops, jobId)
    const done = await ops.handle({ op: 'job', id: 'user@h' })
    expect(done.status).toBe(200)
    const doneBody = done.body as { jobId: string; job: { state: string; result?: { reachable?: boolean } } }
    expect(doneBody.jobId).toBe(jobId)
    expect(doneBody.job.state).toBe('done')
    expect(doneBody.job.result).toMatchObject({ reachable: true })
  })

  it('the by-instance lookup follows the long-lived runner only: a peerlog job started during an apply never wins the re-attach', async () => {
    const manager = makeManager()
    let releaseApply!: (value: { ok: boolean; detail: string }) => void
    const applyGate = new Promise<{ ok: boolean; detail: string }>((resolve) => { releaseApply = resolve })
    manager.apply = vi.fn(async (_id: string, opts?: { onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void }) => {
      opts?.onStep?.('probe', 'done')
      await applyGate
      return { ok: true, detail: 'provisioning complete' }
    })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const applyStart = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true } })
    const applyJobId = (applyStart.body as { jobId: string }).jobId
    // The Logs card's 5s peerlog poll starts a SHORT job for the same instance
    // AFTER the apply — on recency alone it would win the by-instance lookup
    // and the re-attached console would follow the wrong job.
    const peerStart = await ops.handle({ op: 'peerlog', id: 'user@h', lines: 10 })
    expect(peerStart.status).toBe(202)
    const attach = await ops.handle({ op: 'job', id: 'user@h' })
    expect(attach.status).toBe(200)
    expect((attach.body as { jobId: string }).jobId).toBe(applyJobId)
    const attachState = (attach.body as { job: { state: string } }).job.state
    expect(attachState).toBe('running')
    // Both settle: the terminal lookup still answers the apply job (the
    // peerlog job is not a re-attach candidate at all).
    releaseApply({ ok: true, detail: 'provisioning complete' })
    await waitJob(ops, applyJobId)
    const done = await ops.handle({ op: 'job', id: 'user@h' })
    expect((done.body as { jobId: string }).jobId).toBe(applyJobId)
    expect((done.body as { job: { state: string } }).job.state).toBe('done')
  })

  it('the by-instance lookup ranks write runners over plan: a concurrent Check updates (newer, not write-lock blocked) never steals the console from an install', async () => {
    const manager = makeManager()
    let releaseApply!: (value: { ok: boolean; detail: string }) => void
    const applyGate = new Promise<{ ok: boolean; detail: string }>((resolve) => { releaseApply = resolve })
    manager.apply = vi.fn(async (_id: string, opts?: { onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void }) => {
      opts?.onStep?.('probe', 'done')
      await applyGate
      return { ok: true, detail: 'provisioning complete' }
    })
    let releasePlan!: (value: Awaited<ReturnType<RemoteInstanceManager['plan']>>) => void
    const planGate = new Promise<Awaited<ReturnType<RemoteInstanceManager['plan']>>>((resolve) => { releasePlan = resolve })
    manager.plan = vi.fn(async () => planGate)
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const applyStart = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true } })
    const applyJobId = (applyStart.body as { jobId: string }).jobId
    // "Check updates" mid-install: never write-lock blocked, so it starts a
    // NEWER running plan — recency is exactly against the lookup here.
    const plan1 = await ops.handle({ op: 'plan', id: 'user@h' })
    const plan1JobId = (plan1.body as { jobId: string }).jobId
    expect(plan1JobId).not.toBe(applyJobId)
    // Running phase: the apply job wins despite the newer plan.
    let attach = await ops.handle({ op: 'job', id: 'user@h' })
    expect((attach.body as { jobId: string }).jobId).toBe(applyJobId)
    // The plan settles while the install still runs: still the apply job (a
    // running write runner outranks even a terminal plan).
    releasePlan({ id: 'user@h', target: 'h:22', reachable: true, engineCandidates: [], actions: [], url: 'http://127.0.0.1:4610' })
    await waitJob(ops, plan1JobId)
    attach = await ops.handle({ op: 'job', id: 'user@h' })
    expect((attach.body as { jobId: string }).jobId).toBe(applyJobId)
    // Terminal fallback, same preference: the install's terminal job answers
    // even when a NEWER terminal plan exists — the verdict the card needs is
    // the install's.
    releaseApply({ ok: true, detail: 'provisioning complete' })
    await waitJob(ops, applyJobId)
    const plan2 = await ops.handle({ op: 'plan', id: 'user@h' })
    const plan2JobId = (plan2.body as { jobId: string }).jobId
    await waitJob(ops, plan2JobId)
    attach = await ops.handle({ op: 'job', id: 'user@h' })
    expect((attach.body as { jobId: string }).jobId).toBe(applyJobId)
    expect((attach.body as { job: { state: string } }).job.state).toBe('done')
    expect((attach.body as { job: { result?: { ok?: boolean } } }).job.result).toMatchObject({ ok: true })
  })

  it('a reuse record seeds the three check steps in reuse mode (no probe row — reuse never probes a pack tier)', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance({ provision: 'reuse' })]), manager })
    const started = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true } })
    expect(started.status).toBe(202)
    const jobId = (started.body as { jobId: string }).jobId
    const first = (await ops.handle({ op: 'job', jobId })).body as { job: { steps?: { mode: string; items: Array<{ key: string; state: string }> } } }
    expect(first.job.steps?.mode).toBe('reuse')
    expect(first.job.steps?.items.map((s) => s.key)).toEqual(['runtime', 'engine', 'app'])
    await waitJob(ops, jobId)
  })

  it('up/down/probe are jobs; delete stops and removes', async () => {
    const manager = makeManager()
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager })
    for (const op of ['up', 'down', 'probe'] as const) {
      const started = await ops.handle({ op, id: 'user@h' })
      expect(started.status).toBe(202)
      await waitJob(ops, (started.body as { jobId: string }).jobId)
    }
    expect(manager.up).toHaveBeenCalled()
    expect(manager.down).toHaveBeenCalled()

    // delete is a job now (stop alone can outlive the host proxy's budget):
    // 202 + poll, the record is gone when the job settles, and the verdict
    // carries the structured stopped outcome.
    const del = await ops.handle({ op: 'delete', id: 'user@h' })
    expect(del.status).toBe(202)
    const delJob = await waitJob(ops, (del.body as { jobId: string }).jobId)
    expect(delJob.state).toBe('done')
    expect(delJob.result).toMatchObject({ ok: true, record: 'removed', stopped: { ok: true, detail: 'stopped' } })
    expect(store.get('user@h')).toBeUndefined()
    expect(manager.down).toHaveBeenCalledWith('user@h')
  })

  it('status merges a live probe so a stale in-memory "online" never lies', async () => {
    const manager = makeManager()
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager })
    manager.status = () => ({ id: 'user@h', state: 'online' as const, url: 'http://127.0.0.1:4610', logTail: [] })
    manager.probe = vi.fn(async () => ({ online: false, detail: 'peer instance is running but the desktop tunnel is not connected' }))
    const reply = await ops.handle({ op: 'status', id: 'user@h' })
    expect(reply.status).toBe(200)
    const status = (reply.body as { status: { state: string; detail?: string } }).status
    expect(status.state).toBe('offline')
    expect(status.detail).toContain('desktop tunnel is not connected')
  })

  it('every request re-reads the store first: an enabled flag the CLI wrote to disk is visible to the running service on its next request', async () => {
    let diskEnabled = true
    const store = makeStore([instance()])
    store.reload = () => { store.update('user@h', { enabled: diskEnabled }) }
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store, manager })
    const first = await ops.handle({ op: 'list' })
    expect((first.body as { instances: Array<{ enabled?: boolean }> }).instances[0].enabled).toBe(true)
    diskEnabled = false
    const second = await ops.handle({ op: 'list' })
    expect((second.body as { instances: Array<{ enabled?: boolean }> }).instances[0].enabled).toBe(false)
  })

  it('status keeps the disabled configuration fact even when probe returns online (never flips back)', async () => {
    const manager = makeManager()
    const store = makeStore([instance({ enabled: false })])
    const ops = createRemoteInstanceOps({ store, manager })
    manager.status = () => ({ id: 'user@h', state: 'disabled' as const, detail: 'disabled', url: 'http://127.0.0.1:4610', logTail: [] })
    manager.probe = vi.fn(async () => ({ online: true, version: '2.3.3' }))
    const reply = await ops.handle({ op: 'status', id: 'user@h' })
    expect(reply.status).toBe(200)
    const status = (reply.body as { status: { state: string; detail?: string } }).status
    expect(status.state).toBe('disabled')
  })

  it('disabled instances answer 409 for up/apply/upgrade/plan without starting a job', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance({ enabled: false })]), manager })
    const calls: Array<Record<string, unknown>> = [
      { op: 'plan', id: 'user@h' },
      { op: 'apply', id: 'user@h', payload: { confirm: true } },
      { op: 'upgrade', id: 'user@h' },
      { op: 'up', id: 'user@h' },
    ]
    for (const c of calls) {
      const r = await ops.handle(c as RemoteInstanceOp)
      expect(r.status).toBe(409)
      expect((r.body as { error: string }).error).toContain('instance is disabled')
    }
    expect(manager.plan).not.toHaveBeenCalled()
    expect(manager.apply).not.toHaveBeenCalled()
    expect(manager.upgrade).not.toHaveBeenCalled()
    expect(manager.up).not.toHaveBeenCalled()
  })

  it('upgrade is a job and reports whether anything changed', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'upgrade', id: 'missing' })).status).toBe(404)
    const started = await ops.handle({ op: 'upgrade', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, changed: true, from: '2.2.0', to: '2.3.3' })
    // The step/byte hooks ride the delegation (an upgrade's transfers must be
    // as visible as an install's); the base payload stays minimal.
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', { onStep: expect.any(Function), onProgress: expect.any(Function) })
    // The expected step list is seeded (applyStepEvent drops events while
    // job.steps is unset): the step track flips on the mock's real events and
    // reconciles at exit.
    const first = (await ops.handle({ op: 'job', jobId: (started.body as { jobId: string }).jobId })).body as { job: { steps?: { mode: string; items: Array<{ key: string; state: string }> } } }
    expect(first.job.steps?.mode).toBe('push')
    expect(first.job.steps?.items.map((s) => s.key)).toEqual(['probe', 'runtime', 'engine', 'app'])
  })

  it('upgrade takes an explicit target and refuses a malformed one', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'upgrade', id: 'user@h', payload: { to: 'latest' } })).status).toBe(400)
    expect(manager.upgrade).not.toHaveBeenCalled()
    const started = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { to: '2.5.0' } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', { to: '2.5.0', onStep: expect.any(Function), onProgress: expect.any(Function) })
  })

  it('upgrade keepOld reaches the manager only when the panel switch is on', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { to: '2.5.0', keepOld: true } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    // With the switch off the payload carries no keepOld (the previous case
    // proves {}): the manager itself cleans up the old version slot after a
    // successful upgrade. With it on, keepOld passes through and the rollback
    // path belongs to the user.
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', { to: '2.5.0', keepOld: true, onStep: expect.any(Function), onProgress: expect.any(Function) })
  })

  it('upgrade engineOnly forwards engineOnly: true (without to or keepOld) and seeds step/byte hooks', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { engineOnly: true } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.upgrade).toHaveBeenCalledWith('user@h', { engineOnly: true, onStep: expect.any(Function), onProgress: expect.any(Function) })
  })

  it('upgrade rejects non-boolean engineOnly or engineOnly combined with to / keepOld with HTTP 400', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const badType = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { engineOnly: 'yes' as unknown as boolean } })
    expect(badType.status).toBe(400)
    expect((badType.body as { error: string }).error).toContain('invalid engineOnly')
    const withTo = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { engineOnly: true, to: '2.5.0' } })
    expect(withTo.status).toBe(400)
    expect((withTo.body as { error: string }).error).toContain('explicit target version')
    const withKeepOld = await ops.handle({ op: 'upgrade', id: 'user@h', payload: { engineOnly: true, keepOld: true } })
    expect(withKeepOld.status).toBe(400)
    expect((withKeepOld.body as { error: string }).error).toContain('keepOld')
    expect(manager.upgrade).not.toHaveBeenCalled()
  })

  it('up passes the panel write-consent as yes (the confirm handshake)', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    // up without confirm still sends {}: with spares missing the bridge
    // answers needsConsent and the panel shows the consent card.
    const bare = await ops.handle({ op: 'up', id: 'user@h' })
    expect(bare.status).toBe(202)
    await waitJob(ops, (bare.body as { jobId: string }).jobId)
    expect(manager.up).toHaveBeenCalledWith('user@h', {})
    // Re-send after the consent card is confirmed: confirm:true → yes:true,
    // and the bridge provisions without asking again.
    const ok = await ops.handle({ op: 'up', id: 'user@h', payload: { confirm: true } })
    expect(ok.status).toBe(202)
    await waitJob(ops, (ok.body as { jobId: string }).jobId)
    expect(manager.up).toHaveBeenCalledWith('user@h', { yes: true })
  })

  // ── The post-start read-only verifyAuth hook on up ────────────────────────
  // Injection matches the rest of the suite: ssh/engine live behind the
  // manager, so the manager is mocked (verifyAuth is the hooked seam) — no
  // network, zero real SSH.

  it('up runs exactly one post-start read-only verifyAuth and passes the six-state + provider result through into the job result', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'up', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    // Exactly once: the verification hook on up never retries and never
    // re-pushes.
    expect(manager.verifyAuth).toHaveBeenCalledTimes(1)
    expect(manager.verifyAuth).toHaveBeenCalledWith('user@h')
    const result = job.result as {
      ok?: boolean; detail?: string
      verify?: { ok?: boolean; credentialState?: string; detail?: string; provider?: { state?: string; detail?: string } }
    }
    // up's own result is preserved as-is; the verify payload hangs off the
    // result whole.
    expect(result.ok).toBe(true)
    expect(result.detail).toBe('online')
    expect(result.verify).toMatchObject({
      ok: true,
      credentialState: 'verified',
      provider: { state: 'verified' },
    })
  })

  it('when verifyAuth throws, up still settles successfully and verify degrades to informational unknown (never fatal)', async () => {
    const manager = makeManager()
    manager.verifyAuth = vi.fn(async () => { throw new Error('ssh 45s timeout (synthetic)') })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'up', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    // The job settles done, not error: a verification failure never changes
    // up's outcome.
    expect(job.state).toBe('done')
    expect((job.error as string | undefined) ?? null).toBeNull()
    const result = job.result as {
      ok?: boolean
      verify?: { ok?: boolean; credentialState?: string; detail?: string; provider?: { state?: string; detail?: string } }
    }
    expect(result.ok).toBe(true)
    expect(result.verify?.credentialState).toBe('unknown')
    expect(result.verify?.provider?.state).toBe('unknown')
    // Informational wording: no failure/error verdict, and it points at
    // re-running.
    expect(result.verify?.detail).toContain('ssh 45s timeout (synthetic)')
    expect(result.verify?.detail).toContain('re-run verify-auth later')
    expect(result.verify?.provider?.detail).toContain('verification evidence unavailable')
  })

  it('when up did not start (needsConsent / ok:false) verifyAuth is never called — no running target to verify', async () => {
    // needsConsent: missing spares wrote nothing and the instance never
    // started — verification must not be attempted.
    const consentManager = makeManager()
    consentManager.up = vi.fn(async () => ({ ok: false, needsConsent: true, actions: ['push OpenCode 2'], detail: 'missing start spares' }))
    const ops1 = createRemoteInstanceOps({ store: makeStore([instance()]), manager: consentManager })
    const s1 = await ops1.handle({ op: 'up', id: 'user@h' })
    await waitJob(ops1, (s1.body as { jobId: string }).jobId)
    expect(consentManager.verifyAuth).not.toHaveBeenCalled()
    // Start failure: likewise zero verification.
    const failManager = makeManager()
    failManager.up = vi.fn(async () => ({ ok: false, detail: 'tunnel port already in use' }))
    const ops2 = createRemoteInstanceOps({ store: makeStore([instance()]), manager: failManager })
    const s2 = await ops2.handle({ op: 'up', id: 'user@h' })
    const job2 = await waitJob(ops2, (s2.body as { jobId: string }).jobId)
    expect(failManager.verifyAuth).not.toHaveBeenCalled()
    // The failure path carries no verify field — the panel renders up's own
    // ok:false.
    expect((job2.result as { verify?: unknown }).verify).toBeUndefined()
  })

  it('op:job streams the instance log tail (the operation console feed)', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'up', id: 'user@h' })
    const jobId = (started.body as { jobId: string }).jobId
    // up now carries the post-start read-only verification hook (two or more
    // awaits), so the job no longer settles in the same tick — wait for
    // settle, then take the last poll's logTail (the final poll carries it
    // too).
    const job = await waitJob(ops, jobId)
    expect(job.state).toBe('done')
    const reply = await ops.handle({ op: 'job', jobId })
    const body = reply.body as { job: { state: string }; logTail?: string[] }
    expect(body.logTail).toEqual(['line 1', 'line 2'])
  })

  it('defaults exposes the channel-latest pack (or its honest error)', async () => {
    const ok = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: async () => ({ ok: true, pack: { version: '2.5.0', tag: 'ocrc-openchamber-pack-2.5.0' } }),
      latestEngine: async () => ({ ok: false, error: 'not under test here' }),
    })
    const body = (await ok.handle({ op: 'defaults' })).body as { latestPack: { version?: string; error?: string } }
    expect(body.latestPack).toEqual({ version: '2.5.0' })

    const down = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: async () => ({ ok: false, error: 'HTTP 403' }),
      latestEngine: async () => ({ ok: false, error: 'not under test here' }),
    })
    const body2 = (await down.handle({ op: 'defaults' })).body as { latestPack: { version?: string; error?: string } }
    expect(body2.latestPack).toEqual({ error: 'HTTP 403' })
  })

  it('defaults runs its two channel probes concurrently (a serial worst case of 2x15s would blow the host-proxy 20s request budget)', async () => {
    const events: string[] = []
    const slow = (name: string) => async () => {
      events.push(`start:${name}`)
      await new Promise((r) => setTimeout(r, 30))
      events.push(`end:${name}`)
      return { ok: false, error: name } as const
    }
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: slow('pack'),
      latestEngine: slow('engine'),
    })
    const body = (await ops.handle({ op: 'defaults' })).body as { latestPack: { error: string } }
    expect(body.latestPack.error).toBe('pack')
    // Both starts happen before any end = concurrent (a serial implementation
    // would run pack to completion before starting engine)
    expect(events.indexOf('end:pack')).toBeGreaterThan(events.indexOf('start:engine'))
    expect(events[0]).toBe('start:pack')
    expect(events[1]).toBe('start:engine')
  })

  it('defaults also exposes the engine channel-latest (the panel must be able to say "OpenCode is upgradable")', async () => {
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      // Both channel probes must be injected: the un-injected latestPack falls
      // back to the real registry fetch, which on a loaded CI runner can hold
      // this test past the default timeout (same discipline as the defaults
      // tests above).
      latestPack: async () => ({ ok: false, error: 'tests do not touch the network' }),
      latestEngine: async () => ({ ok: true, version: '2.1.4' }),
    })
    const body = (await ops.handle({ op: 'defaults' })).body as { engineLatest?: { version?: string; error?: string } }
    expect(body.engineLatest).toEqual({ version: '2.1.4' })

    const down = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      latestPack: async () => ({ ok: false, error: 'tests do not touch the network' }),
      latestEngine: async () => ({ ok: false, error: 'registry unreachable' }),
    })
    const body2 = (await down.handle({ op: 'defaults' })).body as { engineLatest?: { version?: string; error?: string } }
    expect(body2.engineLatest).toEqual({ error: 'registry unreachable' })
  })

  it('config sync ops are jobs and never imply deletions', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })

    const diff = await ops.handle({ op: 'configdiff', id: 'user@h' })
    expect(diff.status).toBe(202)
    const diffJob = await waitJob(ops, (diff.body as { jobId: string }).jobId)
    expect(diffJob.state).toBe('done')
    expect((diffJob.result as { plan: { files: string[] } }).plan.files).toContain('skill/a.md')

    // No `deletes` in the payload must reach the manager as "delete nothing",
    // not as "delete everything the diff found".
    const started = await ops.handle({ op: 'syncconfig', id: 'user@h' })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.syncConfig).toHaveBeenCalledWith('user@h', { deletes: undefined, keyDeletes: undefined, only: undefined, dryRun: false })

    const explicit = await ops.handle({ op: 'syncconfig', id: 'user@h', payload: { deletes: ['agent/old.md'], only: ['skills/a'], dryRun: true } })
    await waitJob(ops, (explicit.body as { jobId: string }).jobId)
    expect(manager.syncConfig).toHaveBeenLastCalledWith('user@h', { deletes: ['agent/old.md'], keyDeletes: undefined, only: ['skills/a'], dryRun: true })

    expect((await ops.handle({ op: 'syncconfig', id: 'user@h', payload: { deletes: [1] as never } })).status).toBe(400)
    expect((await ops.handle({ op: 'syncauth', id: 'missing' })).status).toBe(404)
  })

  it('pullfiles is a job that forwards paths and dryRun', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'pullfiles', id: 'missing', payload: { paths: ['AGENTS.md'] } })).status).toBe(404)
    expect((await ops.handle({ op: 'pullfiles', id: 'user@h', payload: { paths: [42] as never } })).status).toBe(400)
    const started = await ops.handle({ op: 'pullfiles', id: 'user@h', payload: { paths: ['command/tokenscope.md'], dryRun: true } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(manager.pullFiles).toHaveBeenCalledWith('user@h', { paths: ['command/tokenscope.md'], dryRun: true })
  })

  it('ignoreadd/ignoreremove edit the per-instance table through sanitize', async () => {
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager: makeManager() })
    expect((await ops.handle({ op: 'ignoreadd', id: 'missing', payload: { pattern: 'x' } })).status).toBe(404)
    expect((await ops.handle({ op: 'ignoreadd', id: 'user@h', payload: { pattern: '  ' } })).status).toBe(400)

    const added = await ops.handle({ op: 'ignoreadd', id: 'user@h', payload: { pattern: 'skills/big/**' } })
    expect(added.status).toBe(200)
    // `foo/**` folds to the directory rule — the panel never sees the raw form back.
    expect((added.body as { ignorePaths: string[] }).ignorePaths).toContain('skills/big/')

    const removed = await ops.handle({ op: 'ignoreremove', id: 'user@h', payload: { pattern: 'skills/big/' } })
    expect((removed.body as { ignorePaths: string[] }).ignorePaths).not.toContain('skills/big/')
    // removing the last pattern leaves an explicit empty table (not the seed back)
    for (const seed of [...(store.get('user@h')?.ignorePaths ?? [])]) {
      await ops.handle({ op: 'ignoreremove', id: 'user@h', payload: { pattern: seed } })
    }
    expect(store.get('user@h')?.ignorePaths).toEqual([])
  })

  it('extlist / prefsinfo are jobs; 404 for unknown ids; both forward and return the manager result', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'extlist', id: 'missing' })).status).toBe(404)
    expect((await ops.handle({ op: 'prefsinfo', id: 'missing' })).status).toBe(404)

    const extStarted = await ops.handle({ op: 'extlist', id: 'user@h' })
    expect(extStarted.status).toBe(202)
    const extJob = await waitJob(ops, (extStarted.body as { jobId: string }).jobId)
    expect(extJob.state).toBe('done')
    expect(extJob.result).toMatchObject({ ok: true, detail: '0 local extension(s), 0 on the remote' })
    expect(manager.extensionsList).toHaveBeenCalledWith('user@h')

    const prefsStarted = await ops.handle({ op: 'prefsinfo', id: 'user@h' })
    expect(prefsStarted.status).toBe(202)
    const prefsJob = await waitJob(ops, (prefsStarted.body as { jobId: string }).jobId)
    expect(prefsJob.state).toBe('done')
    expect(prefsJob.result).toMatchObject({ ok: true, detail: '4 preference file(s) checked' })
    expect(manager.prefsInfo).toHaveBeenCalledWith('user@h')
  })

  it('extsync validates ids/carryGrants/dryRun, forwards them, and runs for disabled records', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance({ enabled: false })]), manager })
    expect((await ops.handle({ op: 'extsync', id: 'missing' })).status).toBe(404)
    const badPayloads: unknown[] = [
      { ids: 'resource-monitor' },
      { ids: ['ok', 42] },
      { ids: [''] },
      { ids: ['a'.repeat(129)] },
      { ids: Array.from({ length: 65 }, (_, i) => `ext-${i}`) },
      { carryGrants: 'yes' },
      { dryRun: 1 },
    ]
    for (const payload of badPayloads) {
      const reply = await ops.handle({ op: 'extsync', id: 'user@h', payload } as never)
      expect(reply.status).toBe(400)
    }
    expect(manager.syncExtensions).not.toHaveBeenCalled()
    const started = await ops.handle({ op: 'extsync', id: 'user@h', payload: { ids: ['resource-monitor'], carryGrants: true, dryRun: true } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, detail: 'sync-extensions: 1 installed' })
    expect(manager.syncExtensions).toHaveBeenCalledWith('user@h', { ids: ['resource-monitor'], carryGrants: true, dryRun: true })
  })

  it('prefssync validates files/dryRun against the fixed file set, forwards them, and runs for disabled records', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance({ enabled: false })]), manager })
    expect((await ops.handle({ op: 'prefssync', id: 'missing' })).status).toBe(404)
    for (const payload of [
      { files: 'settings.json' },
      { files: ['settings.json', 42] },
      { files: ['nope.json'] },
      { dryRun: 'true' },
    ] as unknown[]) {
      const reply = await ops.handle({ op: 'prefssync', id: 'user@h', payload } as never)
      expect(reply.status).toBe(400)
    }
    expect(manager.syncPrefs).not.toHaveBeenCalled()
    const started = await ops.handle({ op: 'prefssync', id: 'user@h', payload: { files: ['settings.json', 'plugin-switches.json'], dryRun: false } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, detail: 'synced 1 file(s)' })
    expect(manager.syncPrefs).toHaveBeenCalledWith('user@h', { files: ['settings.json', 'plugin-switches.json'], dryRun: false, onProgress: expect.any(Function) })
  })

  it('unknown op and unknown ids are explicit', async () => {
    const ops = createRemoteInstanceOps({ store: makeStore(), manager: makeManager() })
    expect((await ops.handle({ op: 'nope' } as never)).status).toBe(400)
    expect((await ops.handle({ op: 'status', id: 'missing' })).status).toBe(404)
    expect((await ops.handle({ op: 'job', jobId: 'missing' })).status).toBe(404)
  })

  it('pairlink is a job that hands the link back', async () => {    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'pairlink', id: 'missing' })).status).toBe(404)
    const started = await ops.handle({ op: 'pairlink', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, link: expect.stringContaining('openchamber://connect') })
    expect(manager.pairLink).toHaveBeenCalledWith('user@h', {})
  })

  it('pairlink passes the named LAN address + sudo password through, type-checks both', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const bad = await ops.handle({ op: 'pairlink', id: 'user@h', payload: { address: 42 } } as never)
    expect(bad.status).toBe(400)
    const started = await ops.handle({ op: 'pairlink', id: 'user@h', payload: { address: ' 192.0.2.101 ', sudoPassword: 'pw' } })
    expect(started.status).toBe(202)
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(manager.pairLink).toHaveBeenCalledWith('user@h', { address: '192.0.2.101', sudoPassword: 'pw' })
  })

  it('laninfo is a job that returns the address menu', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'laninfo', id: 'missing' })).status).toBe(404)
    const started = await ops.handle({ op: 'laninfo', id: 'user@h' })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, addresses: ['192.0.2.101', '198.51.100.202'] })
    expect(manager.lanInfo).toHaveBeenCalledWith('user@h')
  })

  it('sshidentities returns the injected enumeration candidates + merges recently-used paths from the records (zero key content in transit)', async () => {
    const store = makeStore([
      instance({ id: 'demo-docs', host: '192.0.2.101', user: 'demo', sshKeyPath: 'C:/keys/demo_ed25519' }),
      instance({ id: 'demo-docs-old', host: '192.0.2.101', user: 'demo', sshKeyPath: 'C:/keys/demo_ed25519' }),
    ])
    const ops = createRemoteInstanceOps({
      store, manager: makeManager(),
      sshIdentities: () => ({
        candidates: [
          { kind: 'key', value: 'C:/keys/demo_key', label: 'demo_key (has .pub)', hasPub: true },
          { kind: 'alias', value: 'DEMOBOX', label: 'DEMOBOX (alias with its own IdentityFile)', hostName: '192.0.2.101', user: 'demo', identityFile: 'C:/keys/demo_ed25519', identitiesOnly: true },
        ],
      }),
    })
    const reply = await ops.handle({ op: 'sshidentities' })
    expect(reply.status).toBe(200)
    const body = reply.body as { candidates: Array<{ kind: string; value: string; label: string; recent?: boolean }> }
    expect(body.candidates.some((c) => c.kind === 'alias' && c.value === 'DEMOBOX')).toBe(true)
    // Recently used: two records with the same path dedupe to one entry, and
    // it is not duplicated against the enumerated candidates.
    const recent = body.candidates.filter((c) => c.recent === true)
    expect(recent).toHaveLength(1)
    expect(recent[0].value).toBe('C:/keys/demo_ed25519')
    expect(recent[0].label).toBe('demo_ed25519')
    expect(body.candidates.filter((c) => c.value === recent[0].value)).toHaveLength(1)
  })

  it('sshidentities passes an enumeration failure through honestly (the error field reaches the panel as-is for the hand-typed hint)', async () => {
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      sshIdentities: () => ({ candidates: [], error: 'cannot read <home>/.ssh (missing or unreadable)' }),
    })
    const reply = await ops.handle({ op: 'sshidentities' })
    expect(reply.status).toBe(200)
    expect((reply.body as { error?: string }).error).toContain('cannot read')
  })

  it('sshidentities with a resolve payload runs the lazy -G correction for the one picked alias (same op, no new surface; the probe is injected)', async () => {
    const calls: string[] = []
    const ops = createRemoteInstanceOps({
      store: makeStore(), manager: makeManager(),
      sshIdentities: () => ({ candidates: [] }),
      resolveAlias: async (alias) => {
        calls.push(alias)
        return { alias, source: 'ssh-g', host: '198.51.100.7', port: 2200, user: 'root' }
      },
    })
    const reply = await ops.handle({ op: 'sshidentities', resolve: ' demo-vm ' })
    expect(reply.status).toBe(200)
    const body = reply.body as { resolution?: { alias: string; source: string; host?: string; port?: number; user?: string } }
    expect(body.resolution).toEqual({ alias: 'demo-vm', source: 'ssh-g', host: '198.51.100.7', port: 2200, user: 'root' })
    expect(calls).toEqual(['demo-vm']) // trimmed, exactly one probe per pick
    // No resolve payload → the enumeration path answers (unchanged shape).
    const plain = await ops.handle({ op: 'sshidentities' })
    expect(plain.status).toBe(200)
    expect((plain.body as { candidates?: unknown[] }).candidates).toEqual([])
  })

  it('lanclose passes the sudo password through and rejects non-strings', async () => {
    const manager = makeManager()
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    expect((await ops.handle({ op: 'lanclose', id: 'missing' })).status).toBe(404)
    const bad = await ops.handle({ op: 'lanclose', id: 'user@h', payload: { sudoPassword: 42 } } as never)
    expect(bad.status).toBe(400)
    const started = await ops.handle({ op: 'lanclose', id: 'user@h', payload: { sudoPassword: 'pw' } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    expect(job.result).toMatchObject({ ok: true, changed: true })
    expect(manager.closeLanPort).toHaveBeenCalledWith('user@h', { sudoPassword: 'pw' })
  })

  /**
   * The switch used to fall through to a bare 400, so an op added to the union
   * but never to the switch answered "unknown op" — a feature that looks shipped
   * and does nothing. The `never` assignment in the handler catches that at
   * compile time; this catches a case that exists but is unreachable, and keeps
   * the op list honest for the next person adding one.
   */
  it('every op in the union has a live case', async () => {
    const everyOp: Record<RemoteInstanceOp['op'], true> = {
      list: true, add: true, patch: true, plan: true, apply: true, upgrade: true, up: true, down: true, probe: true,
      status: true, logs: true, peerlog: true, url: true, defaults: true, uipassword: true,
      configdiff: true, syncconfig: true, pullfiles: true, ignoreadd: true, ignoreremove: true, syncauth: true, pairlink: true,
      laninfo: true, lanclose: true, sshidentities: true,
      extlist: true, extsync: true, prefsinfo: true, prefssync: true,
      prune: true, delete: true, job: true,
    }
    const ops = createRemoteInstanceOps({
      store: makeStore([instance()]), manager: makeManager(),
      latestPack: async () => ({ ok: false, error: 'tests do not touch the network' }),
      latestEngine: async () => ({ ok: false, error: 'tests do not touch the network' }),
      // Ssh identity enumeration injection stub: this loop really calls every
      // op — the default implementation would read the real local ~/.ssh,
      // which tests never touch (same injection discipline as
      // latestPack/latestEngine).
      sshIdentities: () => ({ candidates: [] }),
    })
    for (const name of Object.keys(everyOp) as Array<RemoteInstanceOp['op']>) {
      const reply = await ops.handle({ op: name } as never)
      const body = JSON.stringify(reply.body ?? {})
      expect(`${name}: ${body}`).not.toContain('unknown op')
    }
  })

  it('the quick-pick identity rides the REAL store end to end: add keeps the alias, patch flips path/alias, the file on disk agrees (0.27.3)', async () => {    const ws = mkdtempSync(join(tmpdir(), 'ocrc-ops-alias-'))
    try {
      const storePath = join(ws, 'remote-instances.json')
      const store = createRemoteInstancesStore(storePath, { flushOnExit: false })
      const ops = createRemoteInstanceOps({
        store,
        manager: makeManager(),
        latestPack: async () => ({ ok: false, error: 'tests do not touch the network' }),
        latestEngine: async () => ({ ok: false, error: 'tests do not touch the network' }),
        sshIdentities: () => ({ candidates: [] }),
      })
      // The panel's add shape (alias picked, path the explicit empty): the
      // store's new-record whitelist used to drop both quick-pick fields, so
      // a fresh alias record silently dialed the default key.
      const add = await ops.handle({ op: 'add', payload: { host: '192.0.2.10', user: 'demo', sshAuth: 'key', sshAlias: 'demo-vm', sshKeyPath: '' } })
      expect(add.status).toBe(200)
      const id = (add.body as { instance: { id: string } }).instance.id
      expect(store.get(id)?.sshAlias).toBe('demo-vm')
      expect(store.get(id)?.sshKeyPath).toBeUndefined()
      // The edit shape: a hand-typed path clears the alias explicitly.
      const p1 = await ops.handle({ op: 'patch', id, payload: { sshKeyPath: 'C:/keys/other', sshAlias: '' } })
      expect(p1.status).toBe(200)
      expect(store.get(id)?.sshKeyPath).toBe('C:/keys/other')
      expect(store.get(id)?.sshAlias).toBeUndefined()
      // The edit shape: the alias picked again (path the explicit empty) —
      // read back through the ops layer AND the raw record file.
      const p2 = await ops.handle({ op: 'patch', id, payload: { sshKeyPath: '', sshAlias: 'demo-vm' } })
      expect(p2.status).toBe(200)
      expect(store.get(id)?.sshAlias).toBe('demo-vm')
      expect(store.get(id)?.sshKeyPath).toBeUndefined()
      store.flush()
      const onDisk = JSON.parse(readFileSync(storePath, 'utf-8')) as { instances: Array<{ id: string; sshAlias?: string; sshKeyPath?: string }> }
      const row = onDisk.instances.find((i) => i.id === id)
      expect(row?.sshAlias).toBe('demo-vm')
      expect(row?.sshKeyPath).toBeUndefined()
    } finally {
      // The temp record never leaves this test's sandbox.
      rmSync(ws, { recursive: true, force: true })
    }
  })

  // ── 0.27.7: prune op, delete {cleanup} job, verdict shape, kind selection ──

  it('prune: dry-run validation, kind selection (dry-run registers no kind, real run registers prune), announce + state restore', async () => {
    const manager = makeManager()
    // A stateful status table so the restore path is observable (the real
    // announceState writes the state the status reads).
    let state = 'online'
    let detail = 'measured online'
    manager.announceState = vi.fn((_id: string, s: 'online' | 'cleaning', d?: string) => { state = s; if (d !== undefined) detail = d })
    manager.status = () => ({ id: 'user@h', state: state as 'online' | 'cleaning', detail, url: 'http://127.0.0.1:4610', logTail: [] })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    // A non-boolean dryRun is refused inside the closed set.
    expect((await ops.handle({ op: 'prune', id: 'user@h', payload: { dryRun: 'yes' as never } })).status).toBe(400)
    // Dry-run: 202 job, registers NO kind (preparation reads stay out of the
    // re-attach ranking), announces no state.
    const dry = await ops.handle({ op: 'prune', id: 'user@h', payload: { dryRun: true } })
    expect(dry.status).toBe(202)
    const dryJobId = (dry.body as { jobId: string }).jobId
    const dryJob = await waitJob(ops, dryJobId)
    expect(dryJob.state).toBe('done')
    expect(manager.prune).toHaveBeenCalledWith('user@h', { dryRun: true })
    expect(manager.announceState).not.toHaveBeenCalled()
    const dryLookup = await ops.handle({ op: 'job', id: 'user@h' })
    expect(dryLookup.status).toBe(404) // no kind → invisible to re-attach
    await ops.handle({ op: 'job', jobId: dryJobId })

    // Real run: registers 'prune', announces cleaning at job start, and
    // restores the pre-job state on the way out (prune never leaves
    // `cleaning` behind on an instance nothing is cleaning anymore).
    const real = await ops.handle({ op: 'prune', id: 'user@h' })
    expect(real.status).toBe(202)
    const realJob = await waitJob(ops, (real.body as { jobId: string }).jobId)
    expect(realJob.state).toBe('done')
    expect(manager.announceState).toHaveBeenCalledWith('user@h', 'cleaning', expect.any(String))
    expect(manager.announceState).toHaveBeenCalledWith('user@h', 'online', expect.any(String))
    const lookup = await ops.handle({ op: 'job', id: 'user@h' })
    expect(lookup.status).toBe(200)
    const found = (lookup.body as { job: { op?: string } }).job
    expect(found.op).toBe('prune')
  })

  it('delete {cleanup:true} ordering: announce cleaning -> down -> re-announce after down settles -> prune -> store.remove, one verdict', async () => {
    const manager = makeManager()
    let downSettled = false
    manager.down = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10))
      downSettled = true
      return { ok: true, detail: 'stopped' }
    })
    manager.prune = vi.fn(async () => {
      // The re-announce must have happened BEFORE prune (down already settled).
      expect(downSettled).toBe(true)
      const calls = (manager.announceState as ReturnType<typeof vi.fn>).mock.calls
      const cleaningAfterDown = calls.filter((c) => c[1] === 'cleaning').length
      expect(cleaningAfterDown).toBeGreaterThanOrEqual(2)
      return { ok: true, removed: ['2.2.0'], wouldRemove: ['2.2.0'], kept: ['2.3.3'], detail: 'cleared 2.2.0' }
    })
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager })
    const started = await ops.handle({ op: 'delete', id: 'user@h', payload: { cleanup: true } })
    expect(started.status).toBe(202)
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    // Record removed, top-level ok true, structured sub-outcomes.
    expect(job.result).toMatchObject({
      ok: true,
      record: 'removed',
      stopped: { ok: true, detail: 'stopped' },
      cleanup: { ok: true, removed: ['2.2.0'], kept: ['2.3.3'], verified: true },
    })
    expect(store.get('user@h')).toBeUndefined()
    // Two announcement points (job start + after down settles), kind delete.
    const calls = (manager.announceState as ReturnType<typeof vi.fn>).mock.calls
    expect(calls.filter((c) => c[1] === 'cleaning').length).toBeGreaterThanOrEqual(2)
    const lookup = await ops.handle({ op: 'job', id: 'user@h' })
    expect(((lookup.body as { job: { op?: string } }).job).op).toBe('delete')
  })

  it('delete cleanup ordering is exact: the re-announce lands AFTER down settled, BEFORE prune (not just somewhere)', async () => {
    const manager = makeManager()
    const events: string[] = []
    manager.announceState = vi.fn((_id: string, state: string) => { events.push(`announce:${state}`) })
    manager.down = vi.fn(async () => { events.push('down'); return { ok: true, detail: 'stopped' } })
    manager.prune = vi.fn(async () => { events.push('prune'); return { ok: true, removed: [], wouldRemove: [], kept: ['2.3.3'], detail: 'nothing to clear' } })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'delete', id: 'user@h', payload: { cleanup: true } })
    await waitJob(ops, (started.body as { jobId: string }).jobId)
    // Exact order: announce, down, re-announce, prune. The re-announce exists
    // because down itself writes offline/error and would otherwise mask the
    // announcement mid-job.
    expect(events).toEqual(['announce:cleaning', 'down', 'announce:cleaning', 'prune'])
  })

  it('the honest unreachable verdict shape: cleanup.verified=false with the manager reason, top-level ok:true (the record was removed)', async () => {
    const manager = makeManager()
    manager.down = vi.fn(async () => { throw new Error('ssh: connection refused') })
    manager.prune = vi.fn(async () => { throw new Error('ssh: connection refused') })
    const store = makeStore([instance()])
    const ops = createRemoteInstanceOps({ store, manager })
    const started = await ops.handle({ op: 'delete', id: 'user@h', payload: { cleanup: true } })
    const job = await waitJob(ops, (started.body as { jobId: string }).jobId)
    expect(job.state).toBe('done')
    const result = job.result as { ok: boolean; record: string; stopped: { ok: boolean; detail: string }; cleanup?: { ok: boolean; verified: boolean; detail: string } }
    expect(result.ok).toBe(true)
    expect(result.record).toBe('removed')
    expect(result.stopped.ok).toBe(false)
    expect(result.stopped.detail).toContain('ssh: connection refused')
    expect(result.cleanup?.verified).toBe(false)
    expect(result.cleanup?.detail).toContain('ssh: connection refused')
    expect(store.get('user@h')).toBeUndefined()
  })

  it('re-attach ranking includes delete and prune (a remount mid-job re-attaches)', async () => {
    const manager = makeManager()
    // A running plan started BEFORE the delete: the delete (write runner)
    // must outrank it.
    manager.plan = vi.fn(async () => { await new Promise((r) => setTimeout(r, 500)); return { id: 'user@h', target: 'h:22', reachable: true, engineCandidates: [], actions: [], url: '' } })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    await ops.handle({ op: 'plan', id: 'user@h' })
    const del = await ops.handle({ op: 'delete', id: 'user@h', payload: { cleanup: true } })
    const lookup = await ops.handle({ op: 'job', id: 'user@h' })
    expect(lookup.status).toBe(200)
    const found = (lookup.body as { jobId: string; job: { op?: string; state: string } })
    expect(found.job.op).toBe('delete')
    expect(found.jobId).toBe((del.body as { jobId: string }).jobId)
    await waitJob(ops, (del.body as { jobId: string }).jobId)
  })

  it('apply jobs carry byte progress: segments open/close on real step events, closed segments freeze, the aggregate sums begun transfers', async () => {
    const manager = makeManager()
    manager.apply = vi.fn(async (_id: string, opts?: { onStep?: (key: ApplyStepKey, phase: ApplyStepPhase) => void; onProgress?: (sent: number, total: number) => void }) => {
      await Promise.resolve()
      opts?.onStep?.('runtime', 'start')
      opts?.onProgress?.(400, 1000)
      opts?.onProgress?.(1000, 1000)
      opts?.onStep?.('runtime', 'done')
      opts?.onStep?.('engine', 'start')
      opts?.onProgress?.(300, 1000)
      opts?.onStep?.('engine', 'done')
      opts?.onStep?.('app', 'start')
      opts?.onStep?.('app', 'done')
      return { ok: true, detail: 'provisioning complete' }
    })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    const started = await ops.handle({ op: 'apply', id: 'user@h', payload: { confirm: true } })
    const jobId = (started.body as { jobId: string }).jobId
    // Mid-flight poll (the events fire after one microtask; poll immediately).
    const mid = (await ops.handle({ op: 'job', jobId })).body as { job: { progress?: { sent: number; total: number | null; steps: Array<{ key: string; sent: number; total: number | null }> } } }
    const p = mid.job.progress
    expect(p).toBeDefined()
    expect(p!.sent).toBe(1300)
    expect(p!.total).toBe(2000)
    expect(p!.steps.find((s) => s.key === 'runtime')).toEqual({ key: 'runtime', sent: 1000, total: 1000 })
    expect(p!.steps.find((s) => s.key === 'engine')).toEqual({ key: 'engine', sent: 300, total: 1000 })
    await waitJob(ops, jobId)
  })

  it('extsync real run feeds a sent-only segment (total stays null); the dry-run opens no segment', async () => {
    const manager = makeManager()
    manager.syncExtensions = vi.fn(async (_id: string, opts?: { dryRun?: boolean; onProgress?: (sent: number) => void }) => {
      if (!opts?.dryRun) opts?.onProgress?.(640)
      return { ok: true, detail: 'dry run' as string, notes: [], results: [] }
    })
    const ops = createRemoteInstanceOps({ store: makeStore([instance()]), manager })
    // Dry-run: no segment (progress stays undefined — nothing is rendered).
    const dry = await ops.handle({ op: 'extsync', id: 'user@h', payload: { ids: ['a'], dryRun: true } })
    const dryJobId = (dry.body as { jobId: string }).jobId
    const dryP = ((await ops.handle({ op: 'job', jobId: dryJobId })).body as { job: { progress?: unknown } }).job.progress
    expect(dryP).toBeUndefined()
    await waitJob(ops, dryJobId)
    // Real run: one open segment, total null, sent live.
    const real = await ops.handle({ op: 'extsync', id: 'user@h', payload: { ids: ['a'] } })
    const realJobId = (real.body as { jobId: string }).jobId
    const p = ((await ops.handle({ op: 'job', jobId: realJobId })).body as { job: { progress?: { sent: number; total: number | null; steps: Array<{ key: string; total: number | null }> } } }).job.progress
    expect(p).toBeDefined()
    expect(p!.sent).toBe(640)
    expect(p!.total).toBeNull()
    expect(p!.steps[0]).toEqual({ key: 'transfer', sent: 640, total: null })
    await waitJob(ops, realJobId)
  })
})
