import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { makeTranscript, ENGINE_PIN, APP_VERSION, INSTANCE_PORT } from './helpers/binding.js'

/**
 * sync-auth 写入护栏（核验修正规格 §2）：
 *   · 绑定失败（停机实例/多候选/链路断）→ refused「启动目标实例后再同步」，
 *     远端程序不消费载荷——零 POST、共享 auth.json 零字节变化（合并写退役后
 *     不存在任何 auth.json 下行：CAS/合并分支永不触发）；
 *   · 停机直接 sync-auth → refused（不预置账号共享的 auth.json，staged 不复活）；
 *   · 连接中断 → 结果不能确认（绝不声称零写/已回滚）；
 *   · 坏 JSON / 纯 OAuth → 零 SSH 早拒绝。
 */

const KEY_A = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-0001'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0002'

const sha12 = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const peer = vi.hoisted(() => ({
  sshDown: false,
  runOut: '',
  /** 「引擎/共享文件写」日志：只有真正触达提交分支才会追加。 */
  postedPayloads: [] as string[],
  mergeWriteAttempts: 0,
  runCalls: 0,
}))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const isRun = (command: string) => command.includes('OCRC-AUTHSYNC-RUN')
  const isLegacyMerge = (command: string) => command.includes('CAS_EXPECT') || command.includes('MERGED')
  return {
    ...actual,
    sshRun: async (_t: unknown, command: string) => {
      if (isRun(command)) {
        peer.runCalls += 1
        return { code: 0, stdout: peer.runOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    sshRunWithStdin: async (_t: unknown, command: string, input: string | Buffer) => {
      if (peer.sshDown) return { code: 255, stdout: '', stderr: 'ssh: connect to host 10.0.0.2 port 22: timed out' }
      if (isLegacyMerge(command)) {
        // 退役分支：sync-auth 不再有任何 auth.json 下行——触发即失败
        peer.mergeWriteAttempts += 1
        return { code: 0, stdout: 'MERGED updated=0 kept=0', stderr: '' }
      }
      if (isRun(command)) {
        // 远端程序在绑定失败时不消费载荷——记录「真提交」仅当输出含 REPLY
        peer.postedPayloads.push(String(input))
        return { code: 0, stdout: peer.runOut, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

function runOut(o: {
  bindOk?: boolean
  bindReason?: string
  genPre?: 0 | 1
  genPost?: 0 | 1
  replies?: Array<{ id: string; ok: boolean; reason?: string }>
  credsPost?: Array<{ id: string; key: string; active?: boolean }>
  runDone?: boolean
  engine?: string
} = {}): string {
  const lines: string[] = [`AUTHFILE ${'1'.repeat(64)}`, '1770000000', 'DB=present']
  lines.push(...makeTranscript().split('\n'))
  if (o.bindOk === false) {
    lines.push(`BIND=unknown reason=${o.bindReason ?? 'no-app-listener'}`)
    lines.push(`ENGINE=${o.engine ?? 'not-running'}`)
    if (o.runDone !== false) lines.push('RUN_DONE')
    return lines.join('\n') + '\n'
  }
  lines.push('BIND ok=1 app=2000:1000 serve=1500:900 engine=3000:1100:40960')
  lines.push('GEN phase=bind ok=1')
  lines.push(`ENGINE=${o.engine ?? 'running'}`)
  lines.push('CREDS phase=pre')
  if (o.engine === undefined || o.engine === 'running') {
    lines.push(`GEN phase=pre ok=${o.genPre ?? 1}`)
    if ((o.genPre ?? 1) === 1) {
      for (const r of o.replies ?? []) lines.push(r.ok ? `REPLY ok ${r.id}` : `REPLY err ${r.id} ${r.reason ?? 'HTTP-500'}`)
      lines.push('CREDS phase=post')
      for (const c of o.credsPost ?? []) lines.push(`CRED ${c.id} ${c.active === false ? 0 : 1} ${sha12(c.key)} ${c.key.length} ${c.key.slice(-4)}`)
      lines.push(`GEN phase=post ok=${o.genPost ?? 1}`)
    }
  }
  if (o.runDone !== false) lines.push('RUN_DONE')
  return lines.join('\n') + '\n'
}

describe('sync-auth 写入护栏（绑定失败拒绝 / 停机不预置 / 中断不能确认）', () => {
  let dir: string
  let authPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ocrc-syncauth-'))
    authPath = join(dir, 'auth.json')
    writeFileSync(authPath, JSON.stringify({
      'synth-a': { type: 'api', key: KEY_A },
      'synth-b': { type: 'api', key: KEY_B },
    }))
    peer.sshDown = false
    peer.runOut = runOut({
      replies: [{ id: 'synth-a', ok: true }, { id: 'synth-b', ok: true }],
      credsPost: [{ id: 'synth-a', key: KEY_A, active: true }, { id: 'synth-b', key: KEY_B, active: true }],
    })
    peer.postedPayloads = []
    peer.mergeWriteAttempts = 0
    peer.runCalls = 0
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function manager() {
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const m = createRemoteInstanceManager({ store, localConfigDir: join(dir, 'cfg'), localAuthPath: authPath })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: APP_VERSION, instancePort: INSTANCE_PORT, enginePath: ENGINE_PIN })
    return m
  }

  it('合法绑定同代际 → 提交并 verified；无任何 auth.json 下行（合并写退役）', async () => {
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('verified')
    expect(r.ok).toBe(true)
    expect(r.effective.sort()).toEqual(['synth-a', 'synth-b'])
    // 载荷只经运行程序 stdin（一次）；合并写分支零触发
    expect(peer.mergeWriteAttempts).toBe(0)
    expect(r.detail).toContain('指纹复核一致')
    expect(JSON.stringify(r)).not.toContain(KEY_A)
  })

  it('停机实例（应用端口无监听者）→ refused「启动目标实例后再同步」，零提交零预置', async () => {
    peer.runOut = runOut({ bindOk: false, bindReason: 'no-app-listener' })
    const r = await manager().syncAuth('demo@peer')
    expect(r.ok).toBe(false)
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('启动目标实例后再同步')
    // 合并写（auth.json 下行）已退役：任何路径零触发
    expect(peer.mergeWriteAttempts).toBe(0)
    expect(r.detail).toContain('未提交任何凭据')
    expect(r.pushedFp).toBeUndefined()
  })

  it('多候选/链路断 → refused（不做首进程回退、不选别的进程）', async () => {
    peer.runOut = runOut({ bindOk: false, bindReason: 'multi-engine' })
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('引擎候选不唯一')
    peer.runOut = runOut({ bindOk: false, bindReason: 'chain-broken' })
    const r2 = await manager().syncAuth('demo@peer')
    expect(r2.credentialState).toBe('refused')
    expect(r2.detail).toContain('链路')
  })

  it('连接中断（回执丢失）→ unknown「结果不能确认」，不含「零写/已回滚」字样', async () => {
    peer.sshDown = true
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.ok).toBe(false)
    expect(r.detail).toContain('结果不能确认')
    expect(r.detail).not.toContain('零写')
    expect(r.detail).not.toContain('已回滚')
    expect(r.detail).not.toContain('零写入')
  })

  it('提交前代际复验失败 → 提交未发生，结果不能确认', async () => {
    peer.runOut = runOut({ genPre: 0 })
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('unknown')
    expect(r.detail).toContain('代际')
    expect(peer.mergeWriteAttempts).toBe(0)
  })

  it('坏 JSON → refused 零 SSH（连 run 程序都不发）', async () => {
    writeFileSync(authPath, '{not json at all')
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.detail).toContain('auth.json')
    expect(peer.runCalls).toBe(0)
    expect(peer.mergeWriteAttempts).toBe(0)
  })

  it('纯 OAuth / 空集合 → refused 零 SSH、skippedOauth 点名', async () => {
    writeFileSync(authPath, JSON.stringify({ 'oauth-x': { type: 'oauth', key: 'not-an-api-key' } }))
    const m = manager()
    const r = await m.syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(r.skippedOauth).toContain('oauth-x')
    expect(peer.runCalls).toBe(0)
    expect(peer.mergeWriteAttempts).toBe(0)
    expect(r.detail).not.toContain('0/0')
    // 空对象同罪
    writeFileSync(authPath, '{}')
    const r2 = await m.syncAuth('demo@peer')
    expect(r2.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    m.dispose()
  })

  it('本机没有 auth.json → refused（零 SSH）', async () => {
    rmSync(authPath)
    const r = await manager().syncAuth('demo@peer')
    expect(r.credentialState).toBe('refused')
    expect(peer.runCalls).toBe(0)
    expect(peer.mergeWriteAttempts).toBe(0)
  })
})
