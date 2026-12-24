import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 终审R4#5 + R5#4/#28：`manager.plan` 的凭据探测必须是**现测**（`authSyncFor(...,
 * { bust: true })`，配合面板 plan 卡「本次检查现测」文案）——此前未传 bust，
 * 5 分钟 TTL 内两次 plan 只有第一次真的 ssh，第二次拿旧缓存，文案与行为相反。
 * 这里用 ssh 缝计数：连续两次 plan，带 api/credential 的凭据探测命令必须发生两次。
 */

const sshScript = vi.hoisted(() => ({ calls: [] as string[] }))

vi.mock('../../src/core/remote-instance-push.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/remote-instance-push.js')>()
  const reply = (command: string) => {
    sshScript.calls.push(command)
    if (command.includes('pty.node')) return { code: 0, stdout: 'terminal-ok\n', stderr: '' }
    if (command.includes('UNAME=')) {
      return { code: 0, stdout: 'UNAME=Linux x86_64\nLDD=ldd (GNU libc) 2.17\nHOME=/home/u\nIPS=10.0.0.2\n', stderr: '' }
    }
    if (command.includes('printf "%s\\t%s\\n"')) {
      return { code: 0, stdout: '/usr/local/bin/opencode\topencode v2.0.27\n', stderr: '' }
    }
    if (command.includes('.ocrc/remote/openchamber/')) return { code: 0, stdout: '2.3.3\n', stderr: '' }
    if (command.includes('.ocrc/remote/runtime/')) return { code: 0, stdout: 'v24.22.0\n', stderr: '' }
    if (command.includes('ss -ltn')) return { code: 0, stdout: 'closed\n', stderr: '' }
    if (command.includes('OCRC-AUTHSYNC-RUN')) return { code: 0, stdout: 'AUTHFILE=MISSING\nENGINE=not-running\nRUN_DONE\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    ...actual,
    sshRun: async (_target: unknown, command: string) => reply(command),
    sshRunWithStdin: async (_target: unknown, command: string, _input: string | Buffer) => reply(command),
  }
})

const { createRemoteInstanceManager } = await import('../../src/core/remote-instance-bridge.js')
const { createRemoteInstancesStore } = await import('../../src/core/remote-instances.js')

describe('manager.plan 的凭据探测是现测（bust 5 分钟缓存）', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    vi.unstubAllGlobals()
    sshScript.calls.length = 0
    while (cleanups.length) cleanups.pop()!()
  })

  it('连续两次 plan 各自发生一次凭据探测（删掉 bust: true 则第二次命中缓存 → 只有一次）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocrc-plan-auth-'))
    const localDir = join(dir, 'cfg')
    const authPath = join(dir, 'auth.json')
    mkdirSync(localDir, { recursive: true })
    writeFileSync(authPath, JSON.stringify({ prov: { type: 'api', key: 'sk-test-secret' } }))
    const store = createRemoteInstancesStore(join(dir, 'remote-instances.json'), { flushOnExit: false })
    const manager = createRemoteInstanceManager({ store, localConfigDir: localDir, localAuthPath: authPath })
    cleanups.push(() => {
      manager.dispose()
      rmSync(dir, { recursive: true, force: true })
    })
    store.upsert({ host: 'peer', user: 'demo', egress: 'direct', provision: 'reuse', appVersion: '2.3.3' })
    // 渠道最新查不到不拦 plan：非 /api/version 的 fetch 立即失败（也不去打真网）；
    // /api/version 返回实况版本，让 plan 里的 noteLiveApp 真正写 store.observed.app。
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).endsWith('/api/version')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'ok',
            openchamberVersion: '2.5.1',
            compatibility: { capabilities: ['api.runtime-url.v1'] },
          }),
        } as Response
      }
      throw new Error('offline in test')
    })

    const first = await manager.plan('demo@peer')
    expect(first.reachable).toBe(true)
    expect(first.auth).toBeTruthy()
    expect(first.liveApp).toBe('2.5.1')
    // 终审R7#5/#10：复用档不追加推送安装步骤；建转发用用户可读文案（不露 ssh 命令）
    expect(first.actions.some((a) => a.startsWith('复用已安装：'))).toBe(true)
    expect(first.actions.some((a) => a.startsWith('启动实例前先装 OpenCode'))).toBe(false)
    expect(first.actions.some((a) => a.startsWith('建转发：本机 127.0.0.1:'))).toBe(true)
    expect(first.actions.join('\n')).not.toContain('ssh -N -L')
    // 终审R7#3：authSyncFor 的 store.update 不能拿 plan 开始时的旧快照把
    // noteLiveApp 刚写的 observed.app 覆盖掉。
    expect(store.get('demo@peer')?.observed?.app).toBe('2.5.1')
    expect(store.get('demo@peer')?.observed?.auth).toBeTruthy()
    const afterFirst = sshScript.calls.filter((c) => c.includes('OCRC-AUTHSYNC-RUN')).length
    expect(afterFirst).toBe(1)

    const second = await manager.plan('demo@peer')
    expect(second.reachable).toBe(true)
    expect(store.get('demo@peer')?.observed?.app).toBe('2.5.1')
    expect(store.get('demo@peer')?.observed?.auth).toBeTruthy()
    const afterSecond = sshScript.calls.filter((c) => c.includes('OCRC-AUTHSYNC-RUN')).length
    // 现测 = 第二次 plan 也真的 ssh 了一次，而不是吃 5 分钟 TTL 缓存
    expect(afterSecond).toBe(2)

    // 终审R10#1：plan 之后 probe 会再走 noteLiveApp——必须合并 observed，不能把
    // 刚写入的 observed.auth 覆盖掉；service 重启（新 manager 读同一 store）后
    // authView 仍能从 observed.auth 读出结论。
    await manager.probe('demo@peer')
    expect(store.get('demo@peer')?.observed?.app).toBe('2.5.1')
    expect(store.get('demo@peer')?.observed?.auth).toBeTruthy()
    const persistedAuth = store.get('demo@peer')?.observed?.auth
    manager.dispose()
    const restarted = createRemoteInstanceManager({ store, localConfigDir: localDir, localAuthPath: authPath })
    cleanups.push(() => { restarted.dispose() })
    expect(restarted.status('demo@peer')?.auth).toEqual(persistedAuth)
    await restarted.probe('demo@peer')
    expect(store.get('demo@peer')?.observed?.auth).toEqual(persistedAuth)
  })
})
