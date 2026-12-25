import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { enumerateSshIdentities } from '../../src/core/ssh-identities.js'
import { buildForwardArgs, buildSshExecArgs, sshAuthArgs } from '../../src/core/remote-instance.js'

/** 密钥快选（2026-12-25）单测。承重语义（用户拍板的三点守卫）：
 *  ①枚举的承重来源 = 纯私钥文件，**无 config / 空 config 的机器必须完整可用**，
 *    密钥文件名可以是任意裸名（不假设 id_* 惯例，更不假设别名信息存在）；
 *  ②config 别名是可选加分项：存在才出、标注清楚，绝不作为必需依赖；
 *  ③路径手输是 exec 注入层的一等公民（任意绝对路径，含 ~/.ssh 之外）。 */

function fakeHome(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'ocrc-ssh-id-'))
  const ssh = join(home, '.ssh')
  mkdirSync(ssh, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    const full = join(ssh, name)
    if (name.includes('/')) mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return home
}

describe('enumerateSshIdentities（密钥快选枚举）', () => {
  it('①承重：无 config、只有裸随机私钥的机器——候选完整、零别名、零报错', () => {
    const home = fakeHome({
      // 裸随机名密钥（真实案例：OCWF ops 下的密钥就叫这种名字，且不在 ~/.ssh——
      // 这里验证的是「文件名不携带任何别名/惯例信息」也能被枚举出来）
      'ocwf_v93000vm_demo_ed25519': 'PRIVATE KEY MATERIAL',
      'random_key_no_suffix': 'PRIVATE KEY MATERIAL',
      'pair_key': 'PRIVATE KEY MATERIAL',
      'pair_key.pub': 'ssh-ed25519 AAAA public',
      // 已知非密钥文件：一律不出
      'known_hosts': '# hashes', 'known_hosts.old': '# hashes',
      'authorized_keys': 'ssh-ed25519 AAAA', 'config': 'Host *',
      'id_rsa.bak': 'OLD KEY', 'id_old.old': 'OLD KEY', 'id_x.pub': 'ssh-ed25519 AAAA',
    })
    const list = enumerateSshIdentities(home)
    expect(list.error).toBeUndefined()
    const values = list.candidates.map((c) => c.value)
    expect(values).toContain(join(home, '.ssh', 'ocwf_v93000vm_demo_ed25519'))
    expect(values).toContain(join(home, '.ssh', 'random_key_no_suffix'))
    expect(values).toContain(join(home, '.ssh', 'pair_key'))
    // 恰好三个候选：非密钥文件全部被排除
    expect(list.candidates).toHaveLength(3)
    // 同名 .pub 标注只给有公钥的那把
    const withPub = list.candidates.find((c) => c.value.endsWith('pair_key'))
    expect(withPub?.hasPub).toBe(true)
    expect(withPub?.label).toContain('有 .pub')
    expect(list.candidates.find((c) => c.value.endsWith('ocwf_v93000vm_demo_ed25519'))?.hasPub).toBe(false)
    // 零别名（无 config）
    expect(list.candidates.every((c) => c.kind === 'key')).toBe(true)
    rmSync(home, { recursive: true, force: true })
  })

  it('①b：.ssh 目录不存在——如实报错、不炸、零候选', () => {
    const home = mkdtempSync(join(tmpdir(), 'ocrc-ssh-id-empty-'))
    const list = enumerateSshIdentities(home)
    expect(list.candidates).toHaveLength(0)
    expect(list.error).toBeTruthy()
    rmSync(home, { recursive: true, force: true })
  })

  it('②加分项：config 别名块出候选并带全字段；通配/Match/include 不污染', () => {
    const home = fakeHome({
      'id_ed25519': 'KEY', 'id_ed25519.pub': 'PUB',
      'config': [
        'Host V93000VM',
        '  HostName 192.168.26.101',
        '  User demo',
        '  IdentityFile D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519',
        '  IdentitiesOnly yes',
        '',
        'Host *',
        '  User wildcard-should-not-leak',
        '',
        'Host a b *!pattern',
        '  User multi-should-not-leak',
        '',
        'Match final exec true',
        '  User match-should-not-leak',
        '',
        'Include other.conf',
        '',
        '# 注释行 Host fake-alias 不算',
      ].join('\n'),
    })
    const list = enumerateSshIdentities(home)
    const alias = list.candidates.find((c) => c.kind === 'alias' && c.value === 'V93000VM')
    expect(alias).toBeTruthy()
    expect(alias?.hostName).toBe('192.168.26.101')
    expect(alias?.user).toBe('demo')
    expect(alias?.identityFile).toBe('D:/develop/OCWF/ops/ocwf_v93000vm_demo_ed25519')
    expect(alias?.identitiesOnly).toBe(true)
    expect(alias?.label).toContain('别名·自带 IdentityFile')
    // 通配/排除/多模式/Match 全部不出候选；私钥候选仍在（①承重不打折）
    expect(list.candidates.some((c) => c.value === '*' || c.value.includes('pattern') || c.value === 'a')).toBe(false)
    expect(list.candidates.some((c) => c.kind === 'key' && c.value.endsWith('id_ed25519'))).toBe(true)
    expect(JSON.stringify(list)).not.toContain('wildcard-should-not-leak')
    expect(JSON.stringify(list)).not.toContain('match-should-not-leak')
    rmSync(home, { recursive: true, force: true })
  })

  it('恶意 config（超长行/怪字符/半开块）不炸——能解析的解析，其余忽略', () => {
    const home = fakeHome({
      'config': [
        `Host ok-alias`,
        `  HostName h`,
        `  ${'x'.repeat(5000)}`,
        `  User 😀 'quoted' "double" $VAR \\ backtick |<>~`,
        `Host`,
        `   `,
        `HostName no-owner-field`,
        `garbage-line-without-whitespace-or-eq`,
        `Host weird-alias`,
        `  IdentityFile "D:\\path with spaces\\key"`,
      ].join('\n'),
    })
    const list = enumerateSshIdentities(home)
    // 主文件能解析出的字面别名在（顺序无关），且没有把垃圾行当别名
    expect(list.candidates.some((c) => c.value === 'ok-alias')).toBe(true)
    expect(list.candidates.some((c) => c.value === 'weird-alias')).toBe(true)
    rmSync(home, { recursive: true, force: true })
  })

  it('①③：私钥在 ~/.ssh 之外不归枚举管——手输路径直达 exec 注入（argv 层空格安全）', () => {
    // 枚举只看 ~/.ssh：外部路径（真实案例 D:/develop/OCWF/ops/）不出在候选里是
    // 正确行为——它由面板「密钥路径」输入直达 exec 注入。
    const home = fakeHome({ 'config': 'Host V93000VM\n  HostName 192.168.26.101' })
    const list = enumerateSshIdentities(home)
    expect(list.candidates.every((c) => !c.value.startsWith('D:/develop/OCWF'))).toBe(true)
    rmSync(home, { recursive: true, force: true })
  })
})

describe('密钥身份 exec 注入（sshAuthArgs / argv 构建器）', () => {
  it('key 档 + sshKeyPath：注入 -i <path> -o IdentitiesOnly=yes（argv 数组，空格路径天然安全）', () => {
    const target = { host: '192.168.26.101', port: 22, user: 'demo', sshAuth: 'key' as const, sshKeyPath: 'D:/OCWF ops/demo key ed25519' }
    expect(sshAuthArgs(target)).toEqual(['-o', 'BatchMode=yes', '-i', 'D:/OCWF ops/demo key ed25519', '-o', 'IdentitiesOnly=yes'])
    const argv = buildSshExecArgs(target, 'uname -a')
    expect(argv).toContain('-i')
    expect(argv[argv.indexOf('-i') + 1]).toBe('D:/OCWF ops/demo key ed25519')
    expect(argv).toContain('IdentitiesOnly=yes')
    // 既有形态不回归：无 path 时 key 档仍是纯 BatchMode
    expect(sshAuthArgs({ host: 'h', sshAuth: 'key' })).toEqual(['-o', 'BatchMode=yes'])
  })

  it('别名档：目标串 = 别名，-p 与 user@ 一并省略（Port/User 由 config 自带）；exec 与隧道构建器不漂移', () => {
    const target = { host: '192.168.26.101', port: 22, user: 'demo', sshAuth: 'key' as const, sshAlias: 'V93000VM' }
    const exec = buildSshExecArgs(target, 'uname -a')
    expect(exec[exec.length - 2]).toBe('V93000VM')
    expect(exec).not.toContain('-p')
    expect(exec.join(' ')).not.toContain('demo@')
    const fwd = buildForwardArgs({ host: '192.168.26.101', port: 22, user: 'demo', localPort: 4610, remotePort: 2610, sshAuth: 'key', sshAlias: 'V93000VM' })
    expect(fwd[fwd.length - 1]).toBe('V93000VM')
    expect(fwd).not.toContain('-p')
    expect(fwd.join(' ')).not.toContain('demo@')
    // 无别名：既有形态逐字不回归
    const plain = buildSshExecArgs({ host: 'h', port: 22, user: 'u', sshAuth: 'key' }, 'cmd')
    expect(plain).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=no', '-p', '22', 'u@h', 'cmd'])
  })

  it('password 档忽略密钥身份字段（不变）；两字段同时存在时别名优先（argv 只见别名）', () => {
    const pw = { host: 'h', port: 22, sshAuth: 'password' as const, sshPassword: 'x', sshKeyPath: '/k', sshAlias: 'a' }
    expect(sshAuthArgs(pw)).toEqual([
      '-o', 'BatchMode=no', '-o', 'PubkeyAuthentication=no',
      '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'NumberOfPasswordPrompts=1',
    ])
    const both = { host: 'h', port: 22, sshAuth: 'key' as const, sshKeyPath: '/k', sshAlias: 'V93000VM' }
    const argv = buildSshExecArgs(both, 'cmd')
    expect(argv).not.toContain('/k')
    expect(argv).toContain('V93000VM')
  })
})
