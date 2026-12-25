#!/usr/bin/env node
/**
 * 提交前自检：把 CI 会拦的东西在本机跑一遍。
 *
 *   npm run preflight
 *
 * 为什么要有它：**扩展的安装产物是提交进仓库的**（`panel/` `status/` `service/`，
 * 给"不构建直接装"用），所以改了 `src/` 却忘了重建，CI 的
 * "Extension dist consistency" 就会红——而且这已经是同一类错误第二次发生
 * （共享层 `guest.css` 同步进另一个扩展时最容易漏）。这里把顺序固定下来：
 *
 *   0. 磁盘余量与试写（H7 第 0 步「df + 试写」——构建/测试/audit 落盘点，
 *      2026-12-21 曾 100% 满 ENOSPC；余量 < 2 GiB 或试写失败即拦）
 *   1. lint（biome 只拦 error）、文档链接、重建 ocrc 扩展
 *   2. 三处 typecheck（cli / 测试树 / ocrc 扩展）
 *   3. cli 测试 + 覆盖率门槛、ocrc 扩展测试
 *   4. guest bundle 不变量（无 process.env / 主题桥 / 无 window.prompt）
 *   5. 样式令牌门禁
 *   6. 产物重建并暂存（一致性由 CI 在干净检出上比对）
 */
import { execSync } from 'node:child_process'
import { statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const steps = [
  // H7 第 0 步（H7:35/:102「df + 试写」）：构建/测试/audit PNG 全落在仓库所在盘，
  // 2026-12-21 曾因该盘 100% 满导致 ENOSPC——把余量与可写探在所有步之前。
  ['磁盘余量与可写（构建/测试/audit 落盘点）', () => {
    const { bavail, bsize } = statfsSync(root)
    const freeGiB = (bavail * bsize) / 2 ** 30
    if (freeGiB < 2) throw new Error(`磁盘余量 ${freeGiB.toFixed(1)} GiB < 2 GiB 下限`)
    const probe = join(root, '.preflight-disk-probe.tmp')
    writeFileSync(probe, 'ocrc preflight 试写')
    unlinkSync(probe)
    process.stdout.write(`  余量 ${freeGiB.toFixed(1)} GiB，试写 OK\n`)
  }],
  // Lint first: CI runs it as its own step right after install, and it was the
  // one gate this script did not mirror — 0.11.5 shipped a panel change with
  // three lint errors that preflight happily passed.
  ['Lint（biome，只拦 error）', 'npm run lint'],
  ['文档链接', 'npm run check:links'],
  ['重建 ocrc 扩展', 'npm --prefix extensions/ocrc run build'],
  ['typecheck（cli）', 'npm run typecheck'],
  ['typecheck（测试树）', 'npm run typecheck:tests'],
  ['typecheck（ocrc 扩展）', 'npm --prefix extensions/ocrc run typecheck'],
  ['测试（cli）', 'npm test'],
  ['发布门禁逻辑（node --test）', 'node --test tests/release/ocrc-release.test.mjs'],
  ['覆盖率门槛（cli）', 'npm run test:coverage && npm run check:coverage'],
  ['测试（ocrc 扩展）', 'npm --prefix extensions/ocrc test'],
  ['guest bundle 不变量', 'node scripts/check-guest-bundles.mjs'],
  ['样式令牌门禁', 'node scripts/check-style-tokens.mjs'],
  [
    '产物重建并暂存',
    // CI 在干净检出上跑 `git diff --exit-code`：那等价于"提交进仓库的产物 == 重新构建的结果"。
    // 本机无法在提交前证明这一点（"忘了重建"和"还没提交"看起来一样），所以这里只保证
    // 构建结果已经进暂存区并列出它们；一致性由 CI 和提交后再跑一次 preflight 兜底。
    // 用 JS 而不是 shell 管道拼"待提交："前缀：execSync 在 Windows 走 cmd.exe，
    // 那里没有 sed 也没有 true，原管道整步必炸（preflight 第 1 轮实际翻车点）。
    () => {
      const dirs = 'extensions/ocrc/panel extensions/ocrc/status extensions/ocrc/service'
      try {
        execSync(`git add -- ${dirs}`, { cwd: root, stdio: 'inherit' })
      } catch {
        return // 原 `|| true` 的语义：本步不拦（CI 的 dist-consistency 才是闸门）
      }
      try {
        const out = execSync(`git diff --cached --name-only -- ${dirs}`, { cwd: root, encoding: 'utf8' })
        for (const line of out.split('\n')) {
          if (line) process.stdout.write(`  待提交：${line}\n`)
        }
      } catch { /* 列不出清单同样不拦 */ }
    },
  ],
]

let failed = 0
for (const [label, cmd] of steps) {
  process.stdout.write(`\n▶ ${label}\n`)
  try {
    if (typeof cmd === 'function') cmd()
    else execSync(cmd, { cwd: root, stdio: 'inherit' })
  } catch {
    failed++
    process.stdout.write(`✗ ${label}\n`)
  }
}

process.stdout.write(failed ? `\n${failed} 步失败\n` : '\n全部通过（可以提交了）\n')
process.exit(failed ? 1 : 0)
