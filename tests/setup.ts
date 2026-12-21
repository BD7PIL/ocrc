import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Route every test-process write (logger, token persistence, election lock)
// into a per-worker temp home so tests never touch the real ~/.ocrc.
process.env.OCRC_HOME ??= mkdtempSync(join(tmpdir(), 'ocrc-test-home-'))

// 方案 A 源映射（§2.5）：skills 的 localSource（`~/.agents/skills`）按
// HOME ?? USERPROFILE 展开 —— Windows 上 HOME 常为空、回退到真实 USERPROFILE，
// 不钉住的话每条 readLocalConfig 用例都会去哈希本机真实的技能树（数千文件，
// 且随机器状态漂移）。HOME 钉到同一个临时 home（里面没有 .agents，源映射
// 按显式报警路径走）；要真实源内容的用例在用例内自行覆盖并恢复。
process.env.HOME = process.env.OCRC_HOME
