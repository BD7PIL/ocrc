import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { authMergeProgram, buildAuthPushScript } from '../../src/core/instance-config.js'

/**
 * A1 —— auth.json 下行的白名单合并写 + 对端脚本内 sha256 CAS。
 *
 * 这组测试**真实执行**对端合并程序（authMergeProgram 的源码原样落盘为 .cjs，
 * 用测试宿主的 node 跑），脚本行为不经任何 mock：
 *   · CAS：读后 mv 前对端文件被改 → CONFLICT、auth.json 零改动、无备份产生；
 *   · 合并：远端独有条目保留、同名仅显式授权 id 更新、未授权 id 不进载荷；
 *   · 0600 权限语义（win32 上 chmod 只动只读位，权限断言仅 POSIX 跑）。
 */

const KEY_A_OLD = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-old1'
const KEY_A_NEW = 'sk-synth-aaaaaaaaaaaaaaaaaaaaaaaa-new2'
const KEY_B = 'sk-synth-bbbbbbbbbbbbbbbbbbbbbbbb-0001'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

function runMerge(dir: string, peerDoc: unknown | 'missing', casExpect: string, entries: Record<string, string>) {
  const authPath = join(dir, '.local', 'share', 'opencode', 'auth.json')
  if (peerDoc !== 'missing') {
    mkdirSync(join(dir, '.local', 'share', 'opencode'), { recursive: true })
    writeFileSync(authPath, typeof peerDoc === 'string' ? peerDoc : JSON.stringify(peerDoc))
  }
  const prog = join(dir, 'auth-merge.cjs')
  writeFileSync(prog, authMergeProgram())
  const r = spawnSync(process.execPath, [prog], {
    input: JSON.stringify({ entries }),
    encoding: 'utf8',
    env: { ...process.env, AUTH_PATH: authPath, CAS_EXPECT: casExpect },
  })
  return { r, authPath, stdout: r.stdout.trim() }
}

describe('A1 auth.json 白名单合并写 + CAS（对端程序真实执行）', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ocrc-authmerge-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('CAS：读后 mv 前对端被改 → CONFLICT、auth.json 零改动、无 .ocrc-bak', () => {
    const peerDoc = JSON.stringify({ 'remote-only': { type: 'api', key: KEY_B } })
    // 期望指纹 = 旧内容；但磁盘上已是被改动后的内容（另一写入方抢先）
    const { stdout, authPath } = runMerge(dir, peerDoc, sha('stale-bytes'), { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('CONFLICT')
    // 零改动：字节原样
    expect(readFileSync(authPath, 'utf8')).toBe(peerDoc)
    // 无备份（写入没发生）
    expect(existsSync(authPath + '.ocrc-bak')).toBe(false)
  })

  it('对端文件消失（expect 有值但文件没了）→ CONFLICT 零写入', () => {
    const { stdout, authPath } = runMerge(dir, 'missing', sha('was-here'), { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('CONFLICT')
    expect(existsSync(authPath)).toBe(false)
  })

  it('成功合并：远端独有条目保留、同名授权 id 更新、未授权 id 不进载荷', () => {
    const peerDoc = {
      'remote-only': { type: 'api', key: KEY_B },
      'synth-a': { type: 'api', key: KEY_A_OLD, note: 'keep-extra' },
    }
    const { stdout, authPath } = runMerge(dir, peerDoc, sha(JSON.stringify(peerDoc)), { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('MERGED')
    const merged = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, { type: string; key: string; note?: string }>
    // 同名授权 id 更新为新 key，并保留原有未知字段
    expect(merged['synth-a']!.key).toBe(KEY_A_NEW)
    expect(merged['synth-a']!.note).toBe('keep-extra')
    // 远端独有条目原样保留
    expect(merged['remote-only']!.key).toBe(KEY_B)
    // 未授权 id（载荷里没有的）不会凭空出现
    expect(merged['not-authorized']).toBeUndefined()
    // 备份 = 改前内容
    expect(readFileSync(authPath + '.ocrc-bak', 'utf8')).toBe(JSON.stringify(peerDoc))
    if (process.platform !== 'win32') {
      expect((statSync(authPath).mode & 0o777).toString(8)).toBe('600')
    } else {
      // win32：chmod 语义不同，只要求文件可读且程序不炸（chmodSync 已在程序内调用）
      chmodSync(authPath, 0o600)
      expect(existsSync(authPath)).toBe(true)
    }
  })

  it('对端文件缺失（expect=missing）→ 直接建立，只含授权条目', () => {
    const { stdout, authPath } = runMerge(dir, 'missing', 'missing', { 'synth-a': KEY_A_NEW })
    expect(stdout).toContain('MERGED')
    const merged = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, { key: string }>
    expect(merged).toEqual({ 'synth-a': { type: 'api', key: KEY_A_NEW } })
    expect(existsSync(authPath + '.ocrc-bak')).toBe(false)
  })

  it('载荷不是 JSON / 空载荷 → 零写入退出（不产生文件）', () => {
    const prog = join(dir, 'auth-merge.cjs')
    writeFileSync(prog, authMergeProgram())
    const authPath = join(dir, 'auth.json')
    const r1 = spawnSync(process.execPath, [prog], { input: 'not-json', encoding: 'utf8', env: { ...process.env, AUTH_PATH: authPath, CAS_EXPECT: 'missing' } })
    expect(r1.stdout).toContain('PAYLOAD-PARSE-FAIL')
    const r2 = spawnSync(process.execPath, [prog], { input: JSON.stringify({ entries: {} }), encoding: 'utf8', env: { ...process.env, AUTH_PATH: authPath, CAS_EXPECT: 'missing' } })
    expect(r2.stdout).toContain('EMPTY-PAYLOAD')
    expect(existsSync(authPath)).toBe(false)
  })

  it('对端 node 缺失场景由 sh 层回报（脚本含 NODE-MISSING 早退，程序不被调用）', () => {
    // 这里只锁脚本文本契约：NODE-MISSING 早退在 node 探测之后、任何写动作之前
    const script = buildAuthPushScript('24.22.0', 'missing')
    const nodeCheckIdx = script.indexOf('NODE-MISSING')
    expect(nodeCheckIdx).toBeGreaterThan(-1)
    // 早退在合并程序调用之前
    expect(script.indexOf('-e "$(echo')).toBeGreaterThan(nodeCheckIdx)
  })
})
