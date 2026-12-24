import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * sync-auth 的「静默半执行」护栏（2026-12-24 面板缺陷簇 · 症状 2）。
 *
 * v2 的真实凭据存储是引擎 DB（credential 表）：auth.json 只在**全新库**首次
 * 启动时被迁移一次，对已迁移的库是死信。所以：
 *   · 引擎没跑 + 库已初始化 → 这次同步**不可能生效**——必须拒绝并给出修法
 *     （启动实例后再同步），而不是 ok:true「成功」+ 一行没人读的备注；
 *   · 引擎没跑 + 库还没初始化 → auth.json 会在首次启动时迁入——照写，但把
 *     这件事说清楚；
 *   · 引擎在跑但取不到密码（no-password）→ 引擎半边同样不可能生效 → 拒绝。
 *
 * 探测位来自 buildAuthSyncProbeScript 的新 `DB=present|missing` 行（引擎行
 * 之前，早退路径也带）。
 */

const peer = vi.hoisted(() => ({
  sshDown: false,
  engine: 'not-running' as 'running' | 'not-running' | 'no-password',
  dbPresent: false,
  authSha: 'a'.repeat(64),
  creds: {} as Record<string, string>,
  pushedAuth: [] as string[],
  enginePushCalls: 0,
}))

const sha12 = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const reply = (command: string, input: string | Buffer | undefined) => {
    if (peer.sshDown) return { code: 255, stdout: '', stderr: 'ssh: connect to host 10.0.0.2 port 22: timed out' }
    if (command.includes('AUTHFILE')) {
      const lines = [`AUTHFILE ${peer.authSha}`, '1770000000', peer.dbPresent ? 'DB=present' : 'DB=missing']
      if (peer.engine !== 'running') { lines.push(`ENGINE=${peer.engine}`); return { code: 0, stdout: lines.join('\n'), stderr: '' } }
      lines.push('ENGINE=running')
      for (const [id, key] of Object.entries(peer.creds)) lines.push(`CRED ${id} ${sha12(key)} ${key.length} ${key.slice(-4)}`)
      return { code: 0, stdout: lines.join('\n'), stderr: '' }
    }
    if (command.includes('CAS_EXPECT')) {
      // 白名单合并写（2026-12-25 契约）：对端脚本按授权条目合并 + CAS
      peer.pushedAuth.push(String(input))
      return { code: 0, stdout: 'MERGED updated=1 kept=0', stderr: '' }
    }
    if (command.includes('OC_PW') || command.includes('OC_PORT')) {
      peer.enginePushCalls += 1
      if (peer.engine !== 'running') return { code: 0, stdout: `ENGINE=${peer.engine}`, stderr: '' }
      const providers = (JSON.parse(String(input)) as { providers: Array<{ id: string; key: string }> }).providers
      for (const p of providers) peer.creds[p.id] = p.key
      return { code: 0, stdout: providers.map((p) => `OK ${p.id}`).join('\n'), stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => reply(command, undefined),
    sshRunWithStdin: async (_target: unknown, command: string, input: string | Buffer) => reply(command, input),
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

describe('sync-auth 不静默半执行（引擎 DB 已初始化时，引擎没跑/没密码 = 拒绝）', () => {
  let dir: string
  let authPath: string
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-syncauth-'))
    authPath = join(dir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({
      deepseek: { type: 'api', key: 'sk-ds-new-key-0001' },
      zhipu: { type: 'api', key: 'sk-zp-new-key-0002' },
    }))
    peer.sshDown = false
    peer.engine = 'not-running'
    peer.dbPresent = false
    peer.creds = {}
    peer.pushedAuth = []
    peer.enginePushCalls = 0
  })
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!()
    rmSync(dir, { recursive: true, force: true })
  })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse' })
    cleanups.push(() => m.dispose())
    return m
  }

  it('引擎在跑：照常全量同步并复核一致（基线不变）', async () => {
    peer.engine = 'running'
    peer.dbPresent = true
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('引擎凭据：2/2 个 provider 已更新')
    expect(r.detail).toContain('指纹复核一致')
    expect(peer.enginePushCalls).toBe(1)
  })

  it('引擎没跑 + 库已初始化 → 拒绝（不写 auth.json），点名「启动实例后再同步」', async () => {
    peer.engine = 'not-running'
    peer.dbPresent = true
    const r = await manager().syncAuth('demo@peer')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('启动实例后再')
    expect(r.detail).toContain('不再读 auth.json')
    // 拒绝在写之前：对端不留半份「看似同步过」的 auth.json
    expect(peer.pushedAuth).toHaveLength(0)
    expect(peer.enginePushCalls).toBe(0)
  })

  it('引擎没跑 + 库还没初始化 → 照写 auth.json，并明说「首次启动会迁入」', async () => {
    peer.engine = 'not-running'
    peer.dbPresent = false
    const r = await manager().syncAuth('demo@peer')
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('首次启动')
    expect(r.detail).toContain('迁入')
    expect(peer.pushedAuth).toHaveLength(1)
  })

  it('引擎在跑但取不到密码（外部实例）→ 拒绝', async () => {
    peer.engine = 'no-password'
    peer.dbPresent = true
    const r = await manager().syncAuth('demo@peer')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('API 密码')
    expect(peer.pushedAuth).toHaveLength(0)
  })

  it('ssh 不通：合并写入失败原样上抛（failed，不吞成成功）', async () => {
    peer.sshDown = true
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('failed')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('合并写入失败')
  })
})
