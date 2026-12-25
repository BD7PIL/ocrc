#!/usr/bin/env node
/**
 * ocrc 发布工件：构建校验 / 写入计划 / 公开读回 —— 发布工作流与 tests 共用的可信脚本。
 *
 * 只做被点名的事：
 *   - tarball/zip 形状校验（入口文件、唯一顶层目录）
 *   - 用 OpenChamber SDK 校验扩展根清单（panel.id、版号、三入口）
 *   - CHANGELOG 取被发布版本段（发布 notes）
 *   - 写入计划：已有固定资产同 S 同字节才准跳过、冲突即停、缺的按计划补齐
 *   - 镜像根树读回 + 旧版更新发现
 *   - 公开读回：npm tarball / 固定 zip / latest zip / 镜像，各项出状态
 *
 * 版本一律从 argv/env 传入（通用脚本不写死版本）；GitHub 凭据只走 env。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareVersions } from './candidate.mjs'

// ---------------------------------------------------------------------------
// 形状校验
// ---------------------------------------------------------------------------

export const TARBALL_REQUIRED_ENTRIES = [
  'package/dist/index.js',
  'package/dist/index.d.ts',
  'package/dist/cli/index.js',
  'package/NOTICE',
]

/**
 * tar -tzf 的行列表 → 校验 npm tarball 带齐声明入口。
 * @param {string[]} names
 */
export function verifyTarballList(names) {
  const clean = (names ?? []).map((n) => n.replace(/\/+$/, '')).filter((n) => n.length > 0)
  const missing = TARBALL_REQUIRED_ENTRIES.filter((e) => !clean.includes(e))
  return {
    ok: missing.length === 0,
    missing,
    reasons: missing.map((m) => `tarball: missing ${m}`),
  }
}

/**
 * unzip -Z1 的行列表 → 校验 zip 唯一顶层目录且清单在归档根。
 * @param {string[]} names
 * @param {string} ext 扩展目录名（机器标识）
 */
export function verifyZipTopLevel(names, ext) {
  const entries = (names ?? []).map((n) => n.replace(/\/+$/, '')).filter((n) => n.length > 0)
  const tops = [...new Set(entries.map((n) => n.split('/')[0]))]
  const reasons = []
  if (tops.length !== 1) reasons.push(`zip: must hold exactly one top-level directory, got ${JSON.stringify(tops)}`)
  else if (tops[0] !== ext) reasons.push(`zip: top-level directory ${JSON.stringify(tops[0])} != ${JSON.stringify(ext)}`)
  if (!entries.includes(`${ext}/package.json`)) reasons.push(`zip: ${ext}/package.json must be at the archive root`)
  return { ok: reasons.length === 0, reasons, tops }
}

/**
 * 扩展 manifest → zip 载荷目录（清单里点名的入口目录，去重保序）。
 * @param {{openchamber?: {contributes?: object}}} pkg
 */
export function zipPayloadDirs(pkg) {
  const c = pkg?.openchamber?.contributes ?? {}
  const entries = [c.panel?.entry, c.statusSection?.entry, c.service?.entry].filter((e) => typeof e === 'string')
  return [...new Set(entries.map((p) => p.split('/')[0]))]
}

/**
 * 用 OpenChamber SDK 校验扩展根清单（sdkModule 由调用方注入：工作流传真 SDK，
 * 测试传桩）。校验：解析通过、panel.id、版号、三个入口文件在镜像根树上都存在。
 * @param {{
 *   sdkModule: {parseManifestJson: (json: string) => object},
 *   manifestJson: string,
 *   expectVersion: string,
 *   expectId: string,
 *   treeFiles?: string[],   // 子树根树上的文件清单（缺省不做文件存在性断言）
 * }} p
 */
export function verifyExtensionManifestWithSdk(p) {
  const reasons = []
  let manifest = null
  try {
    const result = p.sdkModule.parseManifestJson(p.manifestJson)
    if (!result || !('manifest' in result) || !result.manifest) {
      reasons.push(`sdk: manifest parse failed: ${JSON.stringify(result?.errors ?? result ?? null).slice(0, 400)}`)
    } else {
      // SDK 契约：成功结果 .manifest 是 openchamber 清单文档（{ apiVersion, contributes }）。
      manifest = result.manifest
    }
  } catch (e) {
    reasons.push(`sdk: manifest parse threw: ${e?.message ?? e}`)
  }
  let pkg = null
  try {
    pkg = JSON.parse(p.manifestJson)
  } catch (e) {
    reasons.push(`sdk: manifest is not JSON: ${e?.message ?? e}`)
  }
  if (pkg) {
    if (pkg.name !== p.expectId) reasons.push(`sdk: package name ${JSON.stringify(pkg.name)} != ${JSON.stringify(p.expectId)}`)
    if (pkg.version !== p.expectVersion) reasons.push(`sdk: version ${JSON.stringify(pkg.version)} != ${JSON.stringify(p.expectVersion)}`)
  }
  const contributes = manifest?.contributes ?? null
  const panelId = contributes?.panel?.id ?? null
  if (panelId !== p.expectId) reasons.push(`sdk: panel.id ${JSON.stringify(panelId)} != ${JSON.stringify(p.expectId)}`)
  const entryFiles = [contributes?.panel?.entry, contributes?.statusSection?.entry, contributes?.service?.entry].filter(
    (e) => typeof e === 'string',
  )
  if (entryFiles.length === 0) reasons.push('sdk: no contribution entries declared')
  if (Array.isArray(p.treeFiles)) {
    for (const f of entryFiles) {
      if (!p.treeFiles.includes(`${p.expectId}/${f}`)) reasons.push(`sdk: entry file missing from the subtree: ${f}`)
    }
  }
  return { ok: reasons.length === 0, reasons, manifest, panelId, entryFiles }
}

/** 动态装载真 SDK 的清单解析器（发布作业用；缺依赖时给出可读错误）。 */
export async function loadSdk(sdkBase) {
  const sdkPath = pathToFileURL(`${sdkBase.replace(/[\\/]+$/, '')}/node_modules/@openchamber/sdk/dist/schemas.js`)
  try {
    return await import(sdkPath.href)
  } catch (e) {
    throw new Error(`cannot load @openchamber/sdk from ${sdkBase} (${e?.message ?? e}) — run npm ci at S first`)
  }
}

// ---------------------------------------------------------------------------
// CHANGELOG：取被发布版本段（保留历史，只读）
// ---------------------------------------------------------------------------

/**
 * 从 CHANGELOG 全文取 `## <version>` 小节正文（到下一个 `## ` 为止）。
 * @param {string} markdown @param {string} version 不带 v
 * @returns {string|null} 非空正文；没有小节或正文为空 → null
 */
export function extractChangelogSection(markdown, version) {
  if (typeof markdown !== 'string' || markdown.length === 0) return null
  const lines = markdown.split(/\r?\n/)
  const head = new RegExp(`^## ${version}(?:[ —-]|$)`)
  const out = []
  let on = false
  for (const line of lines) {
    if (!on && head.test(line)) {
      on = true
      continue
    }
    if (on && /^## /.test(line)) break
    if (on) out.push(line)
  }
  if (!on) return null
  const body = out.join('\n').trim()
  return body.length > 0 ? body : null
}

// ---------------------------------------------------------------------------
// 镜像根树读回 + 旧版更新发现
// ---------------------------------------------------------------------------

export const MIRROR_REQUIRED_ENTRIES = ['panel/index.html', 'status/index.html', 'service/main.js']

/**
 * 读回镜像分支根树（git show 取回的文件表）→ 判定 guest 根清单成立。
 * @param {Record<string, string>} files 相对根的路径 → 内容（至少 package.json）
 * @param {{expectId?: string, expectVersion?: string}} p
 */
export function readMirrorRootManifest(files, p = {}) {
  const expectId = p.expectId ?? 'ocrc'
  const reasons = []
  const names = Object.keys(files ?? {})
  const pkgRaw = files?.['package.json']
  if (typeof pkgRaw !== 'string' || pkgRaw.length === 0) {
    return { ok: false, reasons: ['mirror root: package.json missing from the subtree root'], name: null, version: null, panelId: null }
  }
  let pkg
  try {
    pkg = JSON.parse(pkgRaw)
  } catch (e) {
    return { ok: false, reasons: [`mirror root: package.json is not JSON (${e?.message ?? e})`], name: null, version: null, panelId: null }
  }
  if (pkg.name !== expectId) reasons.push(`mirror root: package name ${JSON.stringify(pkg.name)} != ${JSON.stringify(expectId)}`)
  const c = pkg.openchamber?.contributes
  if (!c?.panel?.entry) reasons.push('mirror root: no openchamber.contributes.panel.entry')
  if (c?.panel?.id !== expectId) reasons.push(`mirror root: panel.id ${JSON.stringify(c?.panel?.id)} != ${JSON.stringify(expectId)}`)
  for (const rel of MIRROR_REQUIRED_ENTRIES) {
    if (!names.includes(rel)) reasons.push(`mirror root: missing ${rel} at the subtree root`)
  }
  const version = typeof pkg.version === 'string' ? pkg.version : null
  if (!version) reasons.push('mirror root: version unreadable')
  else if (p.expectVersion && version !== p.expectVersion) {
    reasons.push(`mirror root: version ${version} != expected ${p.expectVersion}`)
  }
  return { ok: reasons.length === 0, reasons, name: pkg.name ?? null, version, panelId: c?.panel?.id ?? null }
}

/**
 * 旧版安装能否发现新版（checkGuestUpdate 的语义：装 git 源的副本按版本号比较）。
 * @param {{installedVersion: string|null, mirrorName: string, mirrorVersion: string|null, expectId?: string}} p
 */
export function oldVersionUpdateDiscovery(p) {
  const expectId = p.expectId ?? 'ocrc'
  if (p.mirrorName !== expectId) return { available: false, reason: `mirror is ${JSON.stringify(p.mirrorName)}, not ${JSON.stringify(expectId)}` }
  if (typeof p.mirrorVersion !== 'string') return { available: false, reason: 'mirror version unreadable' }
  if (!p.installedVersion) return { available: true, reason: `fresh install would get ${p.mirrorVersion}` }
  const cmp = compareVersions(p.mirrorVersion, p.installedVersion)
  if (cmp > 0) return { available: true, reason: `${p.installedVersion} -> ${p.mirrorVersion}` }
  if (cmp === 0) return { available: false, reason: `already at ${p.mirrorVersion}` }
  return { available: false, reason: `mirror ${p.mirrorVersion} is older than installed ${p.installedVersion}` }
}

// ---------------------------------------------------------------------------
// 写入计划：同版本同字节才准跳过；冲突即停；缺的补齐
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   npm:    {present: boolean|null, digest: string|null},  // registry 实测（present/digest 未知 = null）
 *   fixedZip: {present: boolean|null, digest: string|null}, // vX.Y.Z Release 上 ocrc.zip 实测
 *   latestZip: {present: boolean|null, digest: string|null},// ocrc-latest 通道实测（指针，允许 clobber）
 * }} existing
 * @param {{npmDigest: string|null, zipDigest: string|null}} ours
 * @returns {{ok: boolean, steps: Array<{target: string, action: string, reason?: string}>, aborts: string[]}}
 *  action ∈ publish | skip | upload | refresh | push-mirror | abort
 */
export function planWriteSteps(existing, ours) {
  const steps = []
  const aborts = []
  // npm：固定件——已有则必须实测同字节才准跳过
  const npm = existing?.npm ?? { present: null, digest: null }
  if (npm.present === null) {
    aborts.push('npm: registry state unknown (cannot prove same-bytes skip)')
  } else if (npm.present === false) {
    steps.push({ target: 'npm', action: 'publish', reason: 'version absent from the registry' })
  } else if (npm.digest == null) {
    aborts.push('npm: version exists but its bytes could not be verified')
  } else if (ours.npmDigest != null && npm.digest === ours.npmDigest) {
    steps.push({ target: 'npm', action: 'skip', reason: 'registry tarball verified byte-identical' })
  } else {
    aborts.push('npm: same version, different artifact — refusing to overwrite')
  }
  // 固定 zip：同 npm
  const fixed = existing?.fixedZip ?? { present: null, digest: null }
  if (fixed.present === null) {
    aborts.push('fixedZip: release state unknown')
  } else if (fixed.present === false) {
    steps.push({ target: 'fixedZip', action: 'upload', reason: 'release has no ocrc.zip yet' })
  } else if (fixed.digest == null) {
    aborts.push('fixedZip: asset exists but its bytes could not be verified')
  } else if (ours.zipDigest != null && fixed.digest === ours.zipDigest) {
    steps.push({ target: 'fixedZip', action: 'skip', reason: 'release asset verified byte-identical' })
  } else {
    aborts.push('fixedZip: same version, different artifact — refusing to overwrite')
  }
  // latest 通道：指针，始终刷新为我们核验过的字节（读回仍要求逐字节一致）
  steps.push({ target: 'latestZip', action: 'refresh', reason: 'channel pointer follows the release' })
  // 镜像：force-push 后必须读回核验（调用方负责）
  steps.push({ target: 'mirror', action: 'push-mirror', reason: 'subtree split follows S' })
  return { ok: aborts.length === 0, steps, aborts }
}

// ---------------------------------------------------------------------------
// 网络（公开读回 / 冲突检测）：GitHub API 走 env 凭据；npm registry 无凭据
// ---------------------------------------------------------------------------

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function ghHeaders(token, accept) {
  const h = {
    'user-agent': 'ocrc-release-artifacts',
    'x-github-api-version': '2022-11-28',
    accept,
  }
  if (token) h.authorization = `Bearer ${token}`
  return h
}

async function fetchRetry(url, init, attempts = 3) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init)
      if (res.status >= 500 || res.status === 429) {
        last = new Error(`HTTP ${res.status}`)
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
        continue
      }
      return res
    } catch (e) {
      last = e
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
    }
  }
  throw last ?? new Error('request failed')
}

async function fetchJson(url, init, what) {
  const res = await fetchRetry(url, init)
  const text = await res.text()
  if (!res.ok) {
    const err = new Error(`${what}: HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return text.length > 0 ? JSON.parse(text) : null
}

/**
 * npm registry 冲突检测：该版本已存在时实际下载 tarball 并算摘要。
 * @returns {{present: boolean|null, digest: string|null, reason: string}}
 */
export async function npmRegistryState(version, packageName) {
  const enc = encodeURIComponent(packageName).replace('%2F', '%2f')
  let doc
  try {
    doc = await fetchJson(`https://registry.npmjs.org/${enc}`, { headers: { accept: 'application/json' } }, 'npm registry')
  } catch (e) {
    return { present: null, digest: null, reason: `registry unreadable: ${e?.message ?? e}` }
  }
  const meta = doc?.versions?.[version]
  if (!meta) return { present: false, digest: null, reason: 'version absent' }
  const url = meta?.dist?.tarball
  if (typeof url !== 'string' || !url.startsWith('https://registry.npmjs.org/')) {
    return { present: true, digest: null, reason: 'tarball url missing or not on the official registry' }
  }
  try {
    const res = await fetchRetry(url, { headers: { accept: 'application/octet-stream' } })
    if (!res.ok) return { present: true, digest: null, reason: `tarball download HTTP ${res.status}` }
    const buf = Buffer.from(await res.arrayBuffer())
    return { present: true, digest: sha256Hex(buf), reason: 'tarball downloaded and hashed' }
  } catch (e) {
    return { present: true, digest: null, reason: `tarball download failed: ${e?.message ?? e}` }
  }
}

/**
 * Release 资产状态：存在则实际下载并算摘要（固定 zip / latest zip 共用）。
 * @returns {{present: boolean|null, digest: string|null, reason: string}}
 */
export async function releaseAssetState(repo, tag, assetName, token) {
  let doc
  try {
    doc = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers: ghHeaders(token, 'application/vnd.github+json') }, `release ${tag}`)
  } catch (e) {
    if (e?.status === 404) return { present: false, digest: null, reason: `release ${tag} does not exist` }
    return { present: null, digest: null, reason: `release lookup failed: ${e?.message ?? e}` }
  }
  const asset = (doc?.assets ?? []).find((a) => a.name === assetName)
  if (!asset) return { present: false, digest: null, reason: `release ${tag} has no ${assetName}` }
  try {
    const res = await fetchRetry(asset.url, { headers: ghHeaders(token, 'application/octet-stream'), redirect: 'follow' })
    if (!res.ok) return { present: true, digest: null, reason: `asset download HTTP ${res.status}` }
    const buf = Buffer.from(await res.arrayBuffer())
    return { present: true, digest: sha256Hex(buf), reason: 'asset downloaded and hashed' }
  } catch (e) {
    return { present: true, digest: null, reason: `asset download failed: ${e?.message ?? e}` }
  }
}

/** 镜像分支根 manifest（公开读回用）。 */
export async function mirrorManifestState(repo, ref, token) {
  try {
    const res = await fetchRetry(
      `https://api.github.com/repos/${repo}/contents/extensions/ocrc/package.json?ref=${encodeURIComponent(ref)}`,
      { headers: ghHeaders(token, 'application/vnd.github.raw') },
    )
    if (res.status === 404) return { known: true, version: null, name: null, raw: null }
    if (!res.ok) return { known: false, version: null, name: null, raw: null }
    const raw = await res.text()
    const pkg = JSON.parse(raw)
    return { known: true, version: typeof pkg.version === 'string' ? pkg.version : null, name: pkg.name ?? null, raw }
  } catch {
    return { known: false, version: null, name: null, raw: null }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : null
}

function argList(name) {
  const v = argValue(name)
  return v ? v.split(',').filter((s) => s.length > 0) : []
}

function printAndExit(result, { failExit = 1 } = {}) {
  const line = JSON.stringify(result, null, 2)
  process.stdout.write(`${line}\n`)
  if (outPath()) writeFileSync(outPath(), `${line}\n`)
  if (!result.ok) process.exit(failExit)
}

function outPath() {
  return argValue('--out')
}

async function main() {
  const cmd = process.argv[2]
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''

  switch (cmd) {
    case 'verify-tarball': {
      const names = argValue('--names')
        ? argList('--names')
        : readFileSync(0, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0)
      printAndExit(verifyTarballList(names))
      break
    }
    case 'verify-zip': {
      const names = argValue('--names') ? argList('--names') : readFileSync(0, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0)
      printAndExit(verifyZipTopLevel(names, argValue('--ext') ?? 'ocrc'))
      break
    }
    case 'zip-payload-dirs': {
      const pkg = JSON.parse(readFileSync(argValue('--manifest'), 'utf8'))
      process.stdout.write(`${zipPayloadDirs(pkg).join('\n')}\n`)
      break
    }
    case 'verify-manifest-sdk': {
      const sdkBase = argValue('--sdk-base')
      const manifestJson = readFileSync(argValue('--manifest'), 'utf8')
      const treeFiles = argList('--tree-files')
      const sdk = await loadSdk(sdkBase)
      const r = verifyExtensionManifestWithSdk({
        sdkModule: sdk,
        manifestJson,
        expectVersion: argValue('--expect-version'),
        expectId: argValue('--expect-id') ?? 'ocrc',
        treeFiles: treeFiles.length > 0 ? treeFiles : undefined,
      })
      printAndExit(r)
      break
    }
    case 'notes': {
      const md = readFileSync(argValue('--changelog'), 'utf8')
      const body = extractChangelogSection(md, argValue('--version'))
      if (!body) {
        console.error(`notes: CHANGELOG.md has no non-empty '## ${argValue('--version')}' section`)
        process.exit(1)
      }
      writeFileSync(argValue('--out'), `${body}\n`)
      process.stdout.write(`notes: extracted ${body.length} chars for ${argValue('--version')}\n`)
      break
    }
    case 'plan': {
      const version = argValue('--version')
      const packageName = argValue('--package')
      const repo = argValue('--repo')
      const tag = argValue('--tag')
      const ours = { npmDigest: argValue('--npm-digest'), zipDigest: argValue('--zip-digest') }
      const npm = await npmRegistryState(version, packageName)
      const fixed = await releaseAssetState(repo, tag, 'ocrc.zip', token)
      const plan = planWriteSteps({ npm: { present: npm.present, digest: npm.digest }, fixedZip: { present: fixed.present, digest: fixed.digest } }, ours)
      printAndExit({ ...plan, npm, fixedZip: fixed })
      break
    }
    case 'verify-mirror-root': {
      const files = {}
      files['package.json'] = readFileSync(argValue('--package-json'), 'utf8')
      for (const rel of MIRROR_REQUIRED_ENTRIES) {
        const p = argValue(`--${rel.replace('/', '-')}`)
        if (p && existsSync(p)) files[rel] = readFileSync(p, 'utf8')
      }
      const r = readMirrorRootManifest(files, { expectVersion: argValue('--expect-version'), expectId: argValue('--expect-id') })
      const discovery = oldVersionUpdateDiscovery({
        installedVersion: argValue('--installed-version'),
        mirrorName: r.name ?? '',
        mirrorVersion: r.version,
        expectId: argValue('--expect-id'),
      })
      printAndExit({ ...r, discovery })
      break
    }
    case 'six-point': {
      const root = argValue('--root')
      const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
      const rp = read(`${root}/package.json`)
      const rl = read(`${root}/package-lock.json`)
      const ep = read(`${root}/extensions/ocrc/package.json`)
      const el = read(`${root}/extensions/ocrc/package-lock.json`)
      const r = checkVersionSync({
        rootPkg: rp.version ?? null,
        rootLock: rl.version ?? null,
        rootLockPkg: rl.packages?.['']?.version ?? null,
        extPkg: ep.version ?? null,
        extLock: el.version ?? null,
        extLockPkg: el.packages?.['']?.version ?? null,
      })
      const want = argValue('--expect-version')
      if (r.ok && want && r.version !== want) {
        r.ok = false
        r.reasons.push(`six-point sync: version ${r.version} != expected ${want}`)
      }
      printAndExit(r)
      break
    }
    case 'summarize': {
      const dir = argValue('--dir')
      const tgz = argValue('--tgz')
      const zip = argValue('--zip')
      const digest = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
      const summary = {
        tag: argValue('--tag'),
        version: argValue('--version'),
        s: argValue('--s'),
        d: argValue('--d'),
        npmSha256: digest(`${dir}/${tgz}`),
        zipSha256: digest(`${dir}/${zip}`),
        npmFile: tgz,
        zipFile: zip,
      }
      const out = outPath()
      if (!out) {
        console.error('summarize: --out required')
        process.exit(2)
      }
      writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`)
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
      break
    }
    case 'reverify': {
      const summary = JSON.parse(readFileSync(argValue('--summary'), 'utf8'))
      const digest = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
      const reasons = []
      const npmSha = digest(argValue('--tgz'))
      const zipSha = digest(argValue('--zip'))
      if (npmSha !== summary.npmSha256) reasons.push(`reverify: tarball sha256 ${npmSha} != summary ${summary.npmSha256}`)
      if (zipSha !== summary.zipSha256) reasons.push(`reverify: zip sha256 ${zipSha} != summary ${summary.zipSha256}`)
      for (const [argKey, sumKey, label] of [
        ['--expect-tag', 'tag', 'tag'],
        ['--expect-version', 'version', 'version'],
        ['--expect-s', 's', 'S'],
        ['--expect-d', 'd', 'D'],
      ]) {
        const want = argValue(argKey)
        if (want && summary[sumKey] !== want) reasons.push(`reverify: summary ${label} ${JSON.stringify(summary[sumKey])} != expected ${JSON.stringify(want)}`)
      }
      printAndExit({ ok: reasons.length === 0, reasons, npmSha, zipSha })
      break
    }
    case 'readback': {
      const repo = argValue('--repo')
      const tag = argValue('--tag')
      const version = argValue('--version')
      const wantNpm = argValue('--npm-sha')
      const wantZip = argValue('--zip-sha')
      const packageName = argValue('--package')
      const statuses = []
      let allOk = true
      const item = (name, ok, detail) => {
        statuses.push({ name, ok, detail })
        if (!ok) allOk = false
      }
      const npm = await npmRegistryState(version, packageName)
      item(
        'npm tarball',
        npm.present === true && npm.digest != null && npm.digest === wantNpm,
        `registry digest ${npm.digest ?? 'unknown'} want ${wantNpm} (${npm.reason})`,
      )
      const fixed = await releaseAssetState(repo, tag, 'ocrc.zip', token)
      item(
        'fixed zip',
        fixed.present === true && fixed.digest != null && fixed.digest === wantZip,
        `release ${tag} digest ${fixed.digest ?? 'unknown'} want ${wantZip} (${fixed.reason})`,
      )
      const latest = await releaseAssetState(repo, 'ocrc-latest', 'ocrc.zip', token)
      item(
        'latest zip',
        latest.present === true && latest.digest != null && latest.digest === wantZip,
        `ocrc-latest digest ${latest.digest ?? 'unknown'} want ${wantZip} (${latest.reason})`,
      )
      const mirror = await mirrorManifestState(repo, 'refs/heads/ocrc', token)
      item(
        'mirror root manifest',
        mirror.known === true && mirror.version === version && mirror.name === (argValue('--expect-id') ?? 'ocrc'),
        `refs/heads/ocrc root version ${mirror.version ?? 'unknown'} want ${version} (${mirror.known ? 'read' : 'unreadable'})`,
      )
      const discovery = oldVersionUpdateDiscovery({
        installedVersion: argValue('--installed-version'),
        mirrorName: mirror.name ?? '',
        mirrorVersion: mirror.version,
      })
      item('old-version discovery', discovery.available, discovery.reason)
      const summary = { ok: allOk, statuses }
      const out = outPath()
      if (out) writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`)
      for (const s of statuses) process.stdout.write(`${s.ok ? 'PASS' : 'FAIL'} ${s.name}: ${s.detail}\n`)
      process.stdout.write(`${allOk ? 'PUBLIC READBACK: all green' : 'PUBLIC READBACK: failed'}\n`)
      if (!allOk) process.exit(1)
      break
    }
    default:
      console.error(`unknown subcommand ${JSON.stringify(cmd)}`)
      console.error('subcommands: verify-tarball verify-zip zip-payload-dirs verify-manifest-sdk notes six-point summarize reverify plan verify-mirror-root readback')
      process.exit(2)
  }
}

const invokedAsMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedAsMain) {
  main().catch((e) => {
    console.error(`artifacts: ${e?.stack ?? e}`)
    process.exit(2)
  })
}
