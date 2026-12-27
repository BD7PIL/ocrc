#!/usr/bin/env node
/**
 * Coverage hard floor: read `coverage/coverage-summary.json` (the output of
 * `npm run test:coverage`) and compare it metric-by-metric against
 * `scripts/coverage-baseline.json`; exit 1 when anything is below baseline.
 *
 * Baseline semantics: floors only move up. Do not raise the baseline just because
 * coverage improved — an increase lands together with the change (new tests) that
 * produced it. These numbers are floors, not targets.
 *
 * Comparison uses integer percentage points (floored): v8's per-mille jitter must
 * not turn CI red.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const summaryPath = join(root, 'coverage', 'coverage-summary.json')
const baselinePath = join(root, 'scripts', 'coverage-baseline.json')

/** Read JSON with a readable failure message (missing file / invalid JSON both point at the producing step, no bare stack). */
function readJson(path, what) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    console.error(`failed to read ${what} (file missing? run the step that produces it first): ${path}`)
    process.exit(1)
  }
  try {
    return JSON.parse(raw)
  } catch (e) {
    console.error(`${what} is not valid JSON: ${path}`)
    console.error(`  ${(e instanceof Error ? e.message : String(e))}`)
    process.exit(1)
  }
}

function pct(entry) {
  // json-summary gives {covered, total} per file; pct is computed here (no dependence on field naming differences).
  if (!entry || typeof entry.total !== 'number' || entry.total === 0) return 100
  return Math.floor((entry.covered / entry.total) * 100)
}

const summary = readJson(summaryPath, 'coverage summary (produced by npm run test:coverage)')
const baseline = readJson(baselinePath, 'coverage baseline (scripts/coverage-baseline.json)')

const failures = []

// 1) Global three: statements / branches / functions (against the total key).
const total = summary.total ?? {}
const globalChecks = baseline.global ?? {}
for (const metric of ['statements', 'branches', 'functions']) {
  const floor = globalChecks[metric]
  if (floor === undefined) continue
  const entry = total[metric]
  if (!entry) { failures.push(`global ${metric}: metric missing from summary`); continue }
  const got = pct(entry)
  if (got < floor) failures.push(`global ${metric}: ${got}% < baseline ${floor}%`)
}

// 2) Key paths: baseline `paths` keys are file paths relative to the repo root
//    (`src/…`) or directory prefixes ending in `/` (directory → aggregate per
//    file). Summary keys are absolute paths; Windows backslashes are normalized
//    to / before suffix matching.
const byNorm = new Map(Object.keys(summary).filter((k) => k !== 'total').map((k) => [k.replaceAll('\\', '/'), k]))
for (const [want, floors] of Object.entries(baseline.paths ?? {})) {
  const isDir = want.endsWith('/')
  const matches = [...byNorm.keys()].filter((k) => (isDir ? k.includes(`/${want}`) : k === want || k.endsWith(`/${want}`)))
  if (matches.length === 0) { failures.push(`key path ${want}: not found in summary`); continue }

  let entry
  if (isDir) {
    entry = {}
    for (const metric of ['statements', 'branches', 'functions']) {
      entry[metric] = { covered: 0, total: 0 }
      for (const k of matches) { entry[metric].covered += summary[byNorm.get(k)][metric].covered; entry[metric].total += summary[byNorm.get(k)][metric].total }
    }
  } else {
    entry = summary[byNorm.get(matches[0])]
  }

  for (const metric of ['statements', 'branches', 'functions']) {
    const floor = floors[metric]
    if (floor === undefined) continue
    const e = entry[metric]
    if (!e) { failures.push(`${want} ${metric}: metric missing from summary`); continue }
    const got = pct(e)
    if (got < floor) failures.push(`${want} ${metric}: ${got}% < baseline ${floor}%`)
  }
}

if (failures.length > 0) {
  console.error('coverage below baseline (floors only move up; raise a baseline together with the new tests):')
  for (const f of failures) console.error(`  - ${f}`)
  console.error(`baseline file: scripts/coverage-baseline.json`)
  process.exit(1)
}
console.log(`coverage meets the floor (global ${globalChecks.statements}/${globalChecks.branches}/${globalChecks.functions} + ${Object.keys(baseline.paths ?? {}).length} key paths)`)
