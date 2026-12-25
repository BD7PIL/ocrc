/**
 * 本机 ssh 身份材料枚举（密钥快选，2026-12-25）。
 *
 * 面板「密钥登录」此前只走默认身份 + agent——自定义路径密钥 / ~/.ssh/config
 * 别名（HostName/User/IdentityFile 全自带）完全不可达，`Permission denied
 * (publickey)` 的病灶（2026-12-25 面板部署 26.101 实证，CLI 用别名一路全通）。
 * 这个模块是**只读元数据**枚举：私钥候选（绝不读内容）+ config 别名块，
 * 供面板快选控件落地成 `sshKeyPath` / `sshAlias`。
 *
 * 已知边界（如实）：
 *   · config 的 `Include` 指令不展开——只解析主文件本身；
 *   · `Match` 块不解析（只认 `Host`）；通配/排除模式（含 `*` `?` `!`）的 Host
 *     行整体跳过——快选只提供**字面别名**；
 *   · Windows 上 HOME 可能有 Git-Bash 风格形态，这里只做 join + 只读 stat，
 *     不改写、不展开；IdentityFile 原样透传（`~`/env 展开是 ssh 自己的语义）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export interface SshIdentityCandidate {
  /** `key` = 本机私钥候选（value = 绝对路径）；`alias` = config Host 别名
   *  （value = 别名字符串，拨号即用它）。 */
  kind: 'key' | 'alias'
  value: string
  /** 快选控件上的展示文案。 */
  label: string
  /** kind=key：旁边是否有同名 `.pub`（公钥在场 = 这是一对常规密钥材料的强信号）。 */
  hasPub?: boolean
  /** kind=alias：别名块字段（原样透传，`~`/env 由 ssh 展开）。 */
  hostName?: string
  user?: string
  identityFile?: string
  identitiesOnly?: boolean
}

export interface SshIdentityList {
  candidates: SshIdentityCandidate[]
  /** 读取失败的原因（.ssh 目录不存在 / config 读不了）——面板如实显示，
   *  不装成「没有候选」。 */
  error?: string
}

/** 非「身份材料」的 ~/.ssh 常驻文件：公钥、known_hosts、authorized_keys、
 *  config 本体、常见备份后缀。其余文件视为私钥候选。 */
const NON_KEY = /(^|\.)(pub|bak|old)$|^(known_hosts|authorized_keys|config)/

export function enumerateSshIdentities(home: string): SshIdentityList {
  const sshDir = join(home, '.ssh')
  const candidates: SshIdentityCandidate[] = []
  let dirEntries: { name: string; isFile: boolean }[] = []
  try {
    dirEntries = readdirSync(sshDir, { withFileTypes: true }).map((e) => ({ name: e.name, isFile: e.isFile() }))
  } catch {
    return { candidates, error: `读不了 ${sshDir}（不存在或不可读）` }
  }
  for (const entry of dirEntries) {
    if (!entry.isFile || NON_KEY.test(entry.name)) continue
    // 超长文件名/怪字符只是候选值原样带出，不解释不展开。
    const full = join(sshDir, entry.name)
    try {
      if (!statSync(full).isFile()) continue
    } catch {
      continue
    }
    const hasPub = dirEntries.some((e) => e.isFile && e.name === `${entry.name}.pub`)
    candidates.push({
      kind: 'key',
      value: full,
      label: hasPub ? `${entry.name}（有 .pub）` : entry.name,
      hasPub,
    })
  }

  let configText = ''
  try {
    // 防御性截读：恶意/超大 config 也不炸——解析器按行扫，超长行整行忽略。
    configText = readFileSync(join(sshDir, 'config'), 'utf-8')
  } catch {
    // config 不存在 ≠ 错误：没有别名就只有私钥候选。
    return { candidates }
  }
  const lines = configText.split(/\r?\n/)
  // 正在累积的别名候选：Host 行先落一个候选对象，后续字段直接写它（引用同一个对象）。
  let active: SshIdentityCandidate | null = null
  for (const raw of lines) {
    if (raw.length > 2000) continue
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (!line) continue
    const eq = line.indexOf('=')
    const sp = line.search(/\s/)
    const cut = eq !== -1 && (sp === -1 || eq < sp) ? eq : sp
    if (cut <= 0) continue
    const keyword = line.slice(0, cut).toLowerCase()
    const value = line.slice(cut + 1).trim()
    if (keyword === 'host') {
      // 多模式 Host 行（通配/排除）整体跳过——快选只给字面别名。多别名（Host a b）
      // 取第一个词：拨号语义相同。
      const names = value.split(/\s+/).filter(Boolean)
      const literal = names.length > 0 && names.every((n) => !/[*?!]/.test(n)) ? names[0] : undefined
      active = literal
        ? { kind: 'alias', value: literal, label: `${literal}（别名·自带 IdentityFile）` }
        : null
      if (active) candidates.push(active)
      continue
    }
    // Match 块不解析（条件身份超出快选语义）——块内字段不落到上一个别名上。
    if (keyword === 'match') { active = null; continue }
    if (!active) continue
    if (keyword === 'hostname' && value) active.hostName = value
    else if (keyword === 'user' && value) active.user = value
    else if (keyword === 'identityfile' && value) active.identityFile ??= value
    else if (keyword === 'identitiesonly' && value) active.identitiesOnly = /^yes$/i.test(value)
  }
  return { candidates }
}
