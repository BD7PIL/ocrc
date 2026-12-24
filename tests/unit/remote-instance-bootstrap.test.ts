import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrapRemoteInstance, mergeBootstrapRecord, type BootstrapStepName } from '../../src/core/remote-instance-bootstrap.js'
import type { InstancePlan, RemoteInstanceManager } from '../../src/core/remote-instance-bridge.js'
import { createRemoteInstancesStore } from '../../src/core/remote-instances.js'

/**
 * `ocrc remote bootstrap` — the sequence rules, pinned without ssh:
 *   · a dry run never gets past `plan`;
 *   · a later run keeps the record's secrets and hand-set ports;
 *   · fatal steps stop the sequence, warning steps do not;
 *   · the step order is the contract the CLI documents.
 */

function tempStore(): { store: ReturnType<typeof createRemoteInstancesStore>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ocrc-boot-'))
  const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
  return { store, dir }
}

function planFor(id: string, reachable = true): InstancePlan {
  return {
    id,
    target: `dev@peer:22 (${id})`,
    reachable,
    sshError: reachable ? undefined : 'ssh: connect to host peer port 22: Connection refused',
    engineCandidates: [],
    actions: ['推运行时', '装引擎'],
    url: 'http://127.0.0.1:4610',
  }
}

interface FakeOptions {
  reachable?: boolean
  apply?: { ok: boolean; detail: string }
  auth?: { ok: boolean; credentialState?: 'refused' | 'staged' | 'verified' | 'partial' | 'unknown' | 'failed'; effective?: string[]; detail?: string }
  verify?: { ok: boolean; credentialState?: 'refused' | 'staged' | 'verified' | 'partial' | 'unknown' | 'failed'; effective?: string[]; detail?: string; provider?: { state: 'verified' | 'partial' | 'unknown' | 'refused' | 'n/a'; checks?: Array<{ id: string; ok: boolean; reason?: string }>; detail?: string } }
  verifyThrow?: boolean
  config?: { ok: boolean; detail: string }
  up?: { ok: boolean; detail: string }
  pair?: { ok: boolean; detail: string; link?: string }
  throwOn?: 'apply' | 'syncAuth' | 'syncConfig' | 'up' | 'pairLink' | 'plan' | 'verifyAuth'
}

const PROVIDER_VERIFIED = { state: 'verified' as const, checks: [], detail: 'Provider/默认模型定义已核验' }
const VERIFIED_AUTH = { ok: true, credentialState: 'verified' as const, effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2', provider: PROVIDER_VERIFIED }

function fakeManager(opts: FakeOptions = {}) {
  const calls: string[] = []
  const seen: { apply?: Record<string, unknown>; config?: Record<string, unknown>; verify?: Record<string, unknown> } = {}
  const manager = {
    async plan(id: string) {
      calls.push('plan')
      if (opts.throwOn === 'plan') throw new Error('plan exploded')
      return planFor(id, opts.reachable ?? true)
    },
    async apply(_id: string, applyOpts?: Record<string, unknown>) {
      calls.push('apply')
      seen.apply = applyOpts
      if (opts.throwOn === 'apply') throw new Error('apply exploded')
      return opts.apply ?? { ok: true, detail: '装机完成' }
    },
    async syncAuth() {
      calls.push('sync-auth')
      if (opts.throwOn === 'syncAuth') throw new Error('auth exploded')
      return opts.auth ?? { ...VERIFIED_AUTH, pushedFp: { 'synth-a': 'aa12', 'synth-b': 'bb12' } }
    },
    async syncConfig(_id: string, configOpts?: Record<string, unknown>) {
      calls.push('sync-config')
      seen.config = configOpts
      if (opts.throwOn === 'syncConfig') throw new Error('config exploded')
      return opts.config ?? { ok: true, detail: '配置已同步' }
    },
    async up() {
      calls.push('up')
      if (opts.throwOn === 'up') throw new Error('up exploded')
      return opts.up ?? { ok: true, detail: '实例已上线' }
    },
    async verifyAuth(_id: string, vopts?: Record<string, unknown>) {
      calls.push('verify-auth')
      seen.verify = vopts
      if (opts.verifyThrow || opts.throwOn === 'verifyAuth') throw new Error('verify exploded')
      return { ok: true, credentialState: 'verified' as const, effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2', provider: PROVIDER_VERIFIED, ...opts.verify }
    },
    async pairLink() {
      calls.push('pairlink')
      if (opts.throwOn === 'pairLink') throw new Error('pair exploded')
      return opts.pair ?? { ok: true, detail: '配对链接已生成', link: 'openchamber://pair?t=abc', url: 'http://127.0.0.1:4610' }
    },
  } as unknown as RemoteInstanceManager
  return { manager, calls, seen }
}

const input = { host: 'peer.example', user: 'dev', port: 22 }

describe('bootstrap sequence', () => {
  it('dry run stops after plan and never writes the peer', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager()
      const result = await bootstrapRemoteInstance({ store, manager, input, opts: { dryRun: true } })
      expect(result.ok).toBe(true)
      expect(result.dryRun).toBe(true)
      expect(calls).toEqual(['plan'])
      expect(result.steps.map((s) => s.name)).toEqual(['record', 'plan', 'apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink'])
      expect(result.steps.filter((s) => s.status === 'skipped').map((s) => s.name)).toEqual(['apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an unreachable peer fails at plan and never applies', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager({ reachable: false })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ok).toBe(false)
      expect(calls).toEqual(['plan'])
      expect(result.steps.find((s) => s.name === 'plan')?.status).toBe('failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the stored uiPassword, engine pin and hand-set ports across runs', async () => {
    const { store, dir } = tempStore()
    try {
      const first = mergeBootstrapRecord(store, { ...input, instancePort: 3000, enginePath: '/opt/opencode' })
      const second = mergeBootstrapRecord(store, { id: first.id, name: 'renamed' })
      expect(second.id).toBe(first.id)
      expect(second.name).toBe('renamed')
      expect(second.uiPassword).toBe(first.uiPassword)
      expect(second.instancePort).toBe(3000)
      expect(second.enginePath).toBe('/opt/opencode')
      expect(second.host).toBe('peer.example')
      expect(second.user).toBe('dev')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the stored ssh password when only the mode is re-stated, and erases it for key mode', () => {
    const { store, dir } = tempStore()
    try {
      const saved = mergeBootstrapRecord(store, { ...input, sshAuth: 'password', sshPassword: 'hunter2' })
      expect(saved.sshAuth).toBe('password')
      expect(saved.sshPassword).toBe('hunter2')
      const kept = mergeBootstrapRecord(store, { id: saved.id, sshAuth: 'password' })
      expect(kept.sshPassword).toBe('hunter2')
      const keyed = mergeBootstrapRecord(store, { id: saved.id, sshAuth: 'key' })
      expect(keyed.sshAuth).toBeUndefined()
      expect(keyed.sshPassword).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops after a failed apply — no up, no pairlink', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager({ apply: { ok: false, detail: '装机失败' } })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ok).toBe(false)
      expect(calls).toEqual(['plan', 'apply'])
      expect(result.steps.find((s) => s.name === 'apply')?.status).toBe('failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats a missing auth file as a warning and continues', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager({ auth: { ok: false, detail: '本地没有 auth.json' } })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ok).toBe(true)
      expect(calls).toEqual(['plan', 'apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink'])
      expect(result.steps.find((s) => s.name === 'sync-auth')?.status).toBe('warn')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats a failed config sync (and a thrown step) as a warning', async () => {
    const { store, dir } = tempStore()
    try {
      const first = fakeManager({ config: { ok: false, detail: '配置合并冲突' } })
      const a = await bootstrapRemoteInstance({ store, manager: first.manager, input })
      expect(a.ok).toBe(true)
      expect(first.calls).toContain('up')

      const second = fakeManager({ throwOn: 'syncConfig' })
      const b = await bootstrapRemoteInstance({ store, manager: second.manager, input })
      expect(b.ok).toBe(true)
      expect(b.steps.find((s) => s.name === 'sync-config')?.status).toBe('warn')
      expect(second.calls).toContain('up')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops at a failed up and skips pairlink', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager({ up: { ok: false, detail: '实例没起来' } })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ok).toBe(false)
      expect(calls).toEqual(['plan', 'apply', 'sync-config', 'up'])
      expect(result.steps.find((s) => s.name === 'sync-auth')?.status).toBe('skipped')
      expect(result.steps.find((s) => s.name === 'sync-auth')?.detail).toContain('不预置')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('skipped')
      expect(result.steps.find((s) => s.name === 'pairlink')?.status).toBe('skipped')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns ok with a warning when only pairlink fails', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({ pair: { ok: false, detail: '链接没生成' } })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ok).toBe(true)
      expect(result.link).toBeUndefined()
      expect(result.steps.find((s) => s.name === 'pairlink')?.status).toBe('warn')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('honours --no-sync-auth / --no-sync-config / --no-pairlink', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager()
      const result = await bootstrapRemoteInstance({
        store,
        manager,
        input,
        opts: { syncAuth: false, syncConfig: false, pairlink: false },
      })
      expect(calls).toEqual(['plan', 'apply', 'up'])
      // A11：--no-sync-auth → verify-auth 一并跳过，ready = n/a
      expect(result.ready).toBe('n/a')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('skipped')
      // 新顺序：sync-auth 步骤在 up 之后（跳过也按序记录）
      const stepNames = result.steps.map((s) => s.name)
      expect(stepNames.indexOf('up')).toBeLessThan(stepNames.indexOf('sync-auth'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A11 ready=verified：sync-auth verified → up 后 verify-auth → pairlink；两步 mark ok', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls, seen } = fakeManager()
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('verified')
      expect(calls).toEqual(['plan', 'apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink'])
      expect(result.steps.find((s) => s.name === 'sync-auth')?.status).toBe('ok')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('ok')
      // 冻结的推送载荷指纹（进程内存传递）进了 verify-auth
      expect(seen.verify).toMatchObject({ pushed: { 'synth-a': 'aa12', 'synth-b': 'bb12' } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A11 staged 步骤 WARN（不再误记 ok）→ verify-auth 收口后 ready 跟随终态', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({
        auth: { ok: true, credentialState: 'staged', effective: [], detail: '凭据已预置；启动后复核' },
        verify: { ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2' },
      })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      // sync-auth 本身是 staged → mark warn（既往 auth.ok 会把它记成 ok——已修）
      expect(result.steps.find((s) => s.name === 'sync-auth')?.status).toBe('warn')
      // up 后 verify-auth 补读回 → 终态 verified
      expect(result.ready).toBe('verified')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('ok')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A11 verify-auth 仍 staged → ready=unverified；步骤 warn', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({
        auth: { ok: true, credentialState: 'staged', effective: [], detail: '凭据已预置' },
        verify: { ok: true, credentialState: 'staged', effective: [], detail: '引擎仍未初始化' },
      })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('unverified')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('warn')
      expect(result.ok).toBe(true) // 非致命：bootstrap 本体仍完成
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A11 ready=refused：sync-auth refused → verify-auth 同 refusal；完成仍不 fatal', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({
        auth: { ok: false, credentialState: 'refused', effective: [], detail: '引擎库已初始化' },
        verify: { ok: false, credentialState: 'refused', effective: [], detail: '引擎库已初始化' },
      })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('refused')
      expect(result.steps.find((s) => s.name === 'sync-auth')?.status).toBe('warn')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('warn')
      expect(result.ok).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A11 verify-auth 抛错 → ready=unverified（步骤 warn，不炸 bootstrap）', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({ verifyThrow: true })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('unverified')
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('warn')
      expect(result.ok).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P9/P16 凭据 verified + 定义面 partial → ready=unverified；verify-auth 步骤 WARN 且与 ready 同源', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({
        verify: {
          ok: true, credentialState: 'verified', effective: ['synth-a', 'synth-b'], detail: '凭据已验证 2/2',
          provider: {
            state: 'partial', checks: [
              { id: 'cfgdoc', ok: false, reason: '配置文档 model 冲突：doc a1b2c3d4 声明 x/1 ≠ 期望 synth-a/mx' },
              { id: 'provider:synth-a', ok: true },
            ], detail: '定义核验未全过',
          },
        },
      })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('unverified')
      // I4：步骤 mark 与 ready 同源（不再是凭据单面决定）
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('warn')
      // credentialNote 点名定义面未过项
      expect(result.credentialNote).toContain('凭据已验证；Provider/默认模型：partial')
      expect(result.credentialNote).toContain('cfgdoc')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P20 定义面 n/a → ready=unverified + 「未比对——控制端未配置」固定文案（不粉饰就绪）', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({
        verify: { ok: true, credentialState: 'verified', effective: ['synth-a'], detail: '凭据已验证 1/2', provider: { state: 'n/a', checks: [], detail: '' } },
      })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('unverified')
      expect(result.credentialNote).toBe('凭据已验证；Provider/默认模型未比对——控制端未配置')
      // n/a 必映射 unverified：verify-auth 步骤 WARN（与 ready 同源）
      expect(result.steps.find((s) => s.name === 'verify-auth')?.status).toBe('warn')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P17 定义面 refused → ready=refused（credentialNote 用定义面 detail；bootstrap 非致命完成）', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager({
        verify: { ok: true, credentialState: 'verified', effective: ['synth-a'], detail: '凭据已验证', provider: { state: 'refused', checks: [], detail: '控制端 model 形状不支持——零请求拒绝' } },
      })
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(result.ready).toBe('refused')
      expect(result.credentialNote).toContain('model 形状不支持')
      expect(result.ok).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not apply when the confirmation says no', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager()
      const result = await bootstrapRemoteInstance({
        store,
        manager,
        input,
        opts: { confirm: () => false },
      })
      expect(result.ok).toBe(false)
      expect(result.cancelled).toBe(true)
      expect(calls).toEqual(['plan'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes the component sources to apply and to the config sync', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, seen } = fakeManager()
      // §2.1：显式 --component 源在 bootstrap 里就取件（解析 = 取件），所以要给一个
      // 真的 provision tgz；组件缓存指进夹具，绝不碰真实 ~/.ocrc。
      const staging = join(dir, 'stage', 'package')
      mkdirSync(staging, { recursive: true })
      writeFileSync(join(staging, 'provision.json'), JSON.stringify({
        schema: 1, name: 'reeve', version: '0.1.2',
        enginePlugin: { spec: '@bd7pil/reeve@0.1.2', kind: 'package' },
      }))
      const tar = process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar'
      const tgz = join(dir, 'reeve-0.1.2.tgz')
      execFileSync(tar, ['-czf', tgz, '-C', join(dir, 'stage'), 'package'])
      const prevHome = process.env.OCRC_HOME
      process.env.OCRC_HOME = join(dir, 'ocrc-home')
      try {
        await bootstrapRemoteInstance({ store, manager, input, opts: { components: [tgz] } })
      } finally {
        if (prevHome === undefined) delete process.env.OCRC_HOME
        else process.env.OCRC_HOME = prevHome
      }
      expect(seen.apply?.components).toEqual([tgz])
      const resolution = seen.config?.componentResolution as { components: Array<{ explicit: boolean; prepared: { manifest: { name: string } } }> } | undefined
      expect(resolution?.components).toHaveLength(1)
      expect(resolution?.components[0]?.explicit).toBe(true)
      expect(resolution?.components[0]?.prepared.manifest.name).toBe('reeve')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('dry run surfaces the component-source notes and failures (§2.1 提示落点)', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager()
      // 组件源读控制端配置（§2.1）：HOME 指进夹具，配置落在 <夹具>/.config/opencode。
      const home = join(dir, 'home')
      const configDir = join(home, '.config', 'opencode')
      mkdirSync(configDir, { recursive: true })
      writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({
        plugins: ['https://example.com/x.git', './broken.tgz'],
      }))
      writeFileSync(join(configDir, 'broken.tgz'), 'not a tarball')
      const logs: string[] = []
      const prevHome = process.env.HOME
      process.env.HOME = home
      try {
        const result = await bootstrapRemoteInstance({
          store,
          manager,
          input,
          opts: { dryRun: true, componentsFromConfig: true, onLog: (l) => logs.push(l) },
        })
        expect(result.ok).toBe(true)
        expect(result.steps.find((s) => s.name === 'apply')?.status).toBe('skipped')
        expect(logs.join('\n')).toContain('git/URL 插件未携带包')
        expect(logs.join('\n')).toContain('取件失败')
        expect(logs.join('\n')).toContain('真跑 apply 时会硬失败')
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('dry run reports a failed explicit component source without dying (§2.1 预演语义)', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager } = fakeManager()
      const bad = join(dir, 'bad.tgz')
      writeFileSync(bad, 'garbage, not a tarball')
      const logs: string[] = []
      const result = await bootstrapRemoteInstance({
        store,
        manager,
        input,
        opts: { dryRun: true, components: [bad], onLog: (l) => logs.push(l) },
      })
      expect(result.ok).toBe(true)
      expect(logs.join('\n')).toContain('组件源解析失败')
      expect(result.steps.find((s) => s.name === 'apply')?.status).toBe('skipped')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs the steps in the documented order', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager()
      const result = await bootstrapRemoteInstance({ store, manager, input })
      expect(calls).toEqual(['plan', 'apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink'])
      expect(result.steps.map((s) => s.name as BootstrapStepName)).toEqual([
        'record', 'plan', 'apply', 'sync-config', 'up', 'sync-auth', 'verify-auth', 'pairlink',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a confirm that throws is a failure, not a cancellation', async () => {
    const { store, dir } = tempStore()
    try {
      const { manager, calls } = fakeManager()
      const result = await bootstrapRemoteInstance({
        store,
        manager,
        input,
        opts: { confirm: () => { throw new Error('tty went away') } },
      })
      expect(result.ok).toBe(false)
      expect(result.cancelled).toBeUndefined()
      expect(calls).toEqual(['plan'])
      expect(result.steps.find((s) => s.name === 'apply')?.status).toBe('failed')
      expect(result.steps.find((s) => s.name === 'apply')?.detail).toContain('tty went away')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes onLog through to apply (the same function, callable on that channel)', async () => {
    const { store, dir } = tempStore()
    try {
      const logs: string[] = []
      const onLog = (line: string) => logs.push(line)
      const { manager, seen } = fakeManager()
      await bootstrapRemoteInstance({
        store,
        manager,
        input,
        opts: { onLog },
      })
      // 身份断言 + 真调用一次：透传的不是"某个函数"，就是调用方给的这个。
      const passed = seen.apply?.onLog as ((line: string) => void) | undefined
      expect(typeof passed).toBe('function')
      passed?.('装机日志一行')
      expect(logs).toEqual(['装机日志一行'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('mergeBootstrapRecord closed-set fields', () => {
  it('keeps egress, provision, proxy and switches across a second merge, and lets an explicit value win', () => {
    const { store, dir } = tempStore()
    try {
      const first = mergeBootstrapRecord(store, {
        ...input,
        egress: 'relay',
        provision: 'reuse',
        providerBaseUrl: { deepseek: 'http://10.0.0.9:8080' },
        proxy: { enabled: true, localPort: 18080, remotePort: 18081, allow: ['Example.COM', 'lan'] },
        reconnect: false,
        restoreOnStart: true,
        replayQueued: true,
        enabled: false,
      })
      expect(first.egress).toBe('relay')
      expect(first.provision).toBe('reuse')
      expect(first.providerBaseUrl).toEqual({ deepseek: 'http://10.0.0.9:8080' })
      expect(first.proxy).toMatchObject({ enabled: true, localPort: 18080, remotePort: 18081, allow: ['example.com', 'lan'] })
      expect(first.reconnect).toBe(false)
      expect(first.enabled).toBe(false)

      // A second run that names none of these must not reset them.
      const second = mergeBootstrapRecord(store, { id: first.id, name: 'again' })
      expect(second.egress).toBe('relay')
      expect(second.provision).toBe('reuse')
      expect(second.providerBaseUrl).toEqual({ deepseek: 'http://10.0.0.9:8080' })
      expect(second.proxy).toMatchObject({ enabled: true, localPort: 18080 })
      expect(second.reconnect).toBe(false)
      expect(second.enabled).toBe(false)

      // An explicit value does overwrite.
      const third = mergeBootstrapRecord(store, { id: first.id, egress: 'direct' })
      expect(third.egress).toBe('direct')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes illegal egress/provision values away and trims providerBaseUrl to non-empty pairs', () => {
    const { store, dir } = tempStore()
    try {
      const saved = mergeBootstrapRecord(store, {
        ...input,
        egress: 'sideways' as never,
        provision: 'teleport' as never,
        providerBaseUrl: { deepseek: '  ', x: 'http://ok' } as never,
      })
      // 认不出来的值等于没设 —— 与 store.normalize 的 closed-set 语义一致。
      expect(saved.egress).toBeUndefined()
      expect(saved.provision).toBeUndefined()
      expect(saved.providerBaseUrl).toEqual({ x: 'http://ok' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails without a host and without a known id', () => {
    const { store, dir } = tempStore()
    try {
      expect(() => mergeBootstrapRecord(store, {})).toThrow(/host/)
      expect(() => mergeBootstrapRecord(store, { id: 'nope' })).toThrow(/host/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
