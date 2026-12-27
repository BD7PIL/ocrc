#!/usr/bin/env node
// ---------------------------------------------------------------------------
// check-oss-hygiene.mjs - OSS hygiene scanner (pre-publication gate).
//
// Purpose
//   Detects residual private material and internal process traces in
//   git-tracked files before a tree is published. This is a FORM checker:
//   it counts structural shapes and never records, echoes, or stores any
//   matched value. Reports contain paths, categories, and counts only.
//
// Scan source
//   Only git-tracked files (git ls-files). Untracked working files,
//   build scratch areas, and ignored paths are intentionally out of
//   scope, so temporary local buffers can never pollute a run. A file
//   containing a NUL byte is treated as binary: skipped, counted under
//   the skipped-binary tally, never matched.
//
// Decode before matching
//   Every text rule runs on lines where \uXXXX and \xXX escapes have
//   been decoded into real characters first. Bundled JavaScript often
//   stores non-ASCII content in escaped form; without decoding, a naive
//   scan silently misses it. The decoder is a heuristic: an escaped
//   backslash directly followed by an escape sequence is decoded as the
//   escape (over-approximation is acceptable for a hygiene scan).
//
// Rule families
//   privacy-forms
//     Structural privacy shapes: personal home directory paths (Windows
//     drive-letter form and POSIX form), "username at host" identity
//     annotations, exact RFC1918 addresses, public-key material,
//     credential-shaped assignments and credential-looking prefixes,
//     and internal-domain suffixes. Count-only in every output mode:
//     matched values are never echoed to stdout and never reach any
//     report.
//     Documented exemptions (all deliberate, keep-address-semantics):
//     - RFC 5737 documentation ranges (192.0.2/198.51.100/203.0.113),
//       loopback, and 0.0.0.0 are not private.
//     - 10.255.0.0/16 is the synthetic LAN range reserved by the
//       rewrite plan for private-address classification fixtures; it is
//       the sanctioned replacement segment, so it stays silent.
//     - CIDR network literals (address immediately followed by a
//       "/<prefix-length>") are technical range notation, not hosts.
//       The address pattern consumes all four segments so the CIDR
//       suffix is recognized on every rule branch.
//     - Placeholder home-path segments (user, demo, runner, ...) are
//       template vocabulary; a specific personal segment still hits.
//       The call is made on the home segment itself, not on a deeper
//       path segment.
//     - "username at host" skips npm-spec-shaped and commit-pin-shaped
//       right-hand sides (package name at version, action name at sha), RFC 2606
//       reserved domains (example.com, .example, .invalid, .test,
//       .localhost), and a small set of generic placeholder hosts. A
//       specific personal identity form still hits.
//   private-terms
//     Private name list injected at run time via the environment
//     variable OCRC_HYGIENE_PRIVATE_TERMS (comma/newline separated).
//     Each term is checked as a raw occurrence AND as its
//     runtime-computed SHA-256 hex digest (lower- and upper-case), so
//     neither an alias nor a low-entropy digest of one can enter the
//     tree. The list itself lives only in the environment: never in
//     this script, never in any committed file. Skipped with an
//     informational note when the variable is not provided.
//   process-terms
//     Internal process vocabulary: review-round numbering, plan/spec
//     section references, process tone, batch narrative, and internal
//     short codenames (kept case-sensitive and word-bounded to stay
//     conservative). Patterns are intentionally strict; a measured
//     false-positive rate above threshold is handled by narrowing
//     later, not by weakening the gate now.
//   stale-references
//     legacy-workflow-name: superseded workflow filenames that must not
//     reappear in an active tree. dead-path: planned-removal paths,
//     injected via OCRC_HYGIENE_DEAD_PATHS (comma/newline separated);
//     the removal list is private, so it is env-injected as well and
//     checked count-only. Each list is skipped with an informational
//     note when its variable is not provided.
//   doc-consistency
//     Test-count declarations extracted from README.md, CONTRIBUTING.md,
//     and AGENTS.md must agree per suite; a CHANGELOG.md section for the
//     package.json version must exist and be non-empty.
//   cjk
//     Zero-CJK rule on escaped-decoded content. Exactly one file is
//     exempt: the zh-CN UI word list. The two UI bundles (panel and
//     status) are checked as an exact subset of the word list when it
//     exists, and every run is a finding while it does not. The service
//     bundle is always strict. Counts are maximal CJK runs (a contiguous
//     CJK sequence is one finding).
//
// Output discipline
//   stdout prints per-family and per-subcategory totals plus a top-file
//   table, counts only. --report-json and --report-md write the same
//   shape to disk. --samples additionally prints truncated samples for
//   non-privacy families to stdout; privacy families (privacy-forms,
//   private-terms) and the env-injected dead-path list are never
//   sampled in any mode.
//
// Baseline gate
//   --baseline <file> switches the exit decision to exact equality with
//   the checked-in exception set (scripts/oss-hygiene-baseline.json in
//   this repository): path x category x count entries, each with a
//   reason. New findings are red; vanished findings are red too, so the
//   baseline can never silently accumulate dead exemptions.
//
// Exit codes
//   0 clean (or baseline exact match), 1 findings or baseline mismatch,
//   2 usage or configuration error, 3 self-test failure.
//
// Self-test
//   --self-test runs an in-memory positive/negative fixture matrix per
//   family (synthetic values only). Fixtures are assembled from string
//   fragments so that this file's own source never matches the rules it
//   implements; the script must stay clean under its own scan. For the
//   same reason the script source contains no CJK characters and no
//   unbraced \uXXXX sequences (only \u{...} forms, which the decoder
//   ignores and which are not valid escape targets in scanned text).
// ---------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

// ---------------------------------------------------------------------------
// Fixed paths (public repository paths, safe to publish).
// ---------------------------------------------------------------------------

const WORDLIST_PATH = 'extensions/ocrc/src/shared/locales/zh-CN.ts';
const PANEL_BUNDLE = 'extensions/ocrc/panel/main.js';
const STATUS_BUNDLE = 'extensions/ocrc/status/main.js';
const SERVICE_BUNDLE = 'extensions/ocrc/service/main.js';
const DOC_PATHS = ['README.md', 'CONTRIBUTING.md', 'AGENTS.md'];
const CHANGELOG_PATH = 'CHANGELOG.md';
const PACKAGE_PATH = 'package.json';

// ---------------------------------------------------------------------------
// Environment variable names for injected private lists.
// ---------------------------------------------------------------------------

const ENV_PRIVATE_TERMS = 'OCRC_HYGIENE_PRIVATE_TERMS';
const ENV_DEAD_PATHS = 'OCRC_HYGIENE_DEAD_PATHS';

// ---------------------------------------------------------------------------
// Family registry. "privacy" families are count-only in every mode.
// ---------------------------------------------------------------------------

const FAMILIES = [
  { family: 'privacy-forms', privacy: true, subcats: ['windows-home-path', 'posix-home-path', 'user-at-host', 'rfc1918-address', 'public-key-material', 'credential-assignment', 'credential-prefix', 'internal-domain'] },
  { family: 'private-terms', privacy: true, subcats: ['term-raw', 'term-sha256'] },
  { family: 'process-terms', privacy: false, subcats: ['review-round-number', 'plan-spec-reference', 'process-tone', 'batch-narrative', 'internal-codename'] },
  { family: 'stale-references', privacy: false, subcats: ['legacy-workflow-name', 'dead-path'] },
  { family: 'doc-consistency', privacy: false, subcats: ['test-count-mismatch', 'changelog-version-section'] },
  { family: 'cjk', privacy: false, subcats: ['cjk-run'] },
];
const PRIVACY_FAMILY = new Set(FAMILIES.filter((f) => f.privacy).map((f) => f.family));

// ---------------------------------------------------------------------------
// Shared helpers.
// ---------------------------------------------------------------------------

const chr = (...codes) => String.fromCodePoint(...codes);

function truncate(text, limit = 64) {
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

function sha256Hex(value, upper = false) {
  const hex = createHash('sha256').update(value, 'utf8').digest('hex');
  return upper ? hex.toUpperCase() : hex;
}

// ---------------------------------------------------------------------------
// Unicode escape decoding (decode before matching).
// Only braced \u{...} forms and plain text are left untouched; unbraced
// 4-hex and 2-hex escapes are decoded. Lone surrogates are left as-is.
// ---------------------------------------------------------------------------

const ESC_UNICODE = /\\u([0-9a-fA-F]{4})/g;
const ESC_HEX = /\\x([0-9a-fA-F]{2})/g;

function decodeEscapesLine(line) {
  const uni = line.replace(ESC_UNICODE, (whole, hex) => {
    const cp = Number.parseInt(hex, 16);
    if (cp >= 0xd800 && cp <= 0xdfff) return whole;
    return String.fromCodePoint(cp);
  });
  return uni.replace(ESC_HEX, (_whole, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

// ---------------------------------------------------------------------------
// Privacy forms: patterns and exemption logic.
// Patterns live at module top level so they are built once and stateless
// matchAll can be used safely.
// ---------------------------------------------------------------------------

// The capture group keeps the path remainder so allowWindowsHome can judge
// the home segment (the first one after "Users") rather than the last path
// segment.
const WIN_HOME_RE = /[A-Za-z]:\\+Users\\+([^"'`\s<>|:*?]{1,80})/gi;
const POSIX_HOME_RE = /\/home\/[A-Za-z0-9][A-Za-z0-9._-]{0,64}/g;
const USER_AT_HOST_RE = /[A-Za-z0-9._-]{1,32}@[A-Za-z0-9][A-Za-z0-9.-]{0,62}[A-Za-z0-9]/g;
// Every alternation branch consumes exactly two segments (its lead octet
// pair) and the two trailing groups complete the address, so all four
// segments are consumed on every branch and the CIDR exemption in
// allowRfc1918 sees the "/<prefix-length>" suffix everywhere. The earlier
// shapes either matched only a three-segment prefix on the "10" branch
// (defeating the CIDR check for 10.x.y.z/<n> and letting three-segment
// semver strings in registry metadata read as hosts) or could not
// complete a four-segment address on the "172"/"192.168" branches.
const RFC1918_RE = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g;
const KEY_STRING_RE = /\b(?:ssh-rsa|ssh-ed25519|ssh-dss|ecdsa-sha2-[a-z0-9-]+)\s+AAAA[A-Za-z0-9+/=]{20,}/g;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PGP_BLOCK_RE = /-----BEGIN PGP [A-Z ]*BLOCK-----/g;
const CRED_ASSIGN_RE = /[A-Za-z_.-]{0,20}(?:token|secret|password|passwd|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret)[A-Za-z_]{0,12}["'\s]{0,3}[:=]["'\s]{0,3}[A-Za-z0-9_+/=-]{16,}/gi;
const CRED_PREFIX_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{12,}|sk-[A-Za-z0-9_-]{16,})/g;
const INTERNAL_DOMAIN_RE = /[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.(?:local|internal|home\.arpa)\b/g;

// Placeholder segments that read as template vocabulary rather than a
// personal home directory. A specific personal segment is never exempt.
const WIN_NAME_ALLOW = new Set(['public', 'default', 'user', 'username', 'you']);
const POSIX_SEG_ALLOW = new Set([
  'u', 'user', 'username', 'dev', 'demo', 'test', 'testuser', 'ubuntu', 'root',
  'runner', 'git', 'admin', 'node', 'www-data', 'name', 'me', 'alice', 'bob',
  'nobody', 'daemon',
]);
// Generic placeholder hosts plus public-forge hosts and generated
// metadata domains that appear in everyday URLs, git remotes, and
// lockfiles; specific personal hosts still hit. "el7" is a generic
// OS-generation environment name, not a machine alias.
const HOST_ALLOW = new Set([
  'localhost', 'host', 'hostname', 'peer', 'server', 'nowhere', 'local',
  'ver', 'next', 'latest', 'http', 'example', 'invalid', 'test', 'x.y.z',
  'el7',
  'github.com', 'gitlab.com', 'bitbucket.org', 'users.noreply.github.com',
  'izs.me', // npm registry author-contact domain in generated lock metadata
]);
const RFC2606_SUFFIX = /\.(?:example|invalid|test|localhost)$/;
const RFC2606_DOMAIN = /^(?:example\.(?:com|net|org|edu)|invalid|test)$/;

function isExemptIpHost(host) {
  return (
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host.startsWith('192.0.2.') ||
    host.startsWith('198.51.100.') ||
    host.startsWith('203.0.113.') ||
    // Synthetic LAN segment reserved by the rewrite plan (fixture range).
    host.startsWith('10.255.')
  );
}

function allowWindowsHome(match) {
  // Judge the home segment: the first path segment after "Users". Deeper
  // segments (documents, file names) must not influence the call — judging
  // the last segment flagged placeholder homes whenever the path had a
  // tail and cleared personal homes whose tail happened to read generic.
  // Trailing punctuation is trimmed because a prose sentence may attach it
  // to the segment name.
  const segment = match[1].split('\\')[0].replace(/[.,;:)\]}'"]+$/, '').toLowerCase();
  if (WIN_NAME_ALLOW.has(segment) || segment.startsWith('your-')) return false;
  return true;
}

function allowPosixHome(match) {
  const segment = match[0].slice('/home/'.length).split('/')[0].toLowerCase();
  if (POSIX_SEG_ALLOW.has(segment) || segment.startsWith('your-')) return false;
  return true;
}

function allowUserAtHost(match) {
  const at = match[0].indexOf('@');
  const host = match[0].slice(at + 1).toLowerCase();
  // Dependency pins: package name at version, action name at commit sha.
  if (/^\d[\w.\-+]*$/.test(host)) return false;
  if (/^[0-9a-f]{7,64}$/.test(host)) return false;
  if (RFC2606_SUFFIX.test(host) || RFC2606_DOMAIN.test(host)) return false;
  if (HOST_ALLOW.has(host)) return false;
  if (host.startsWith('your-')) return false;
  if (isExemptIpHost(host)) return false;
  return true;
}

function allowRfc1918(match, line) {
  const value = match[0];
  // Synthetic LAN range reserved by the rewrite plan (fixture range).
  if (value.startsWith('10.255.')) return false;
  // A "/<prefix-length>" right after the address is range notation.
  const after = line.slice(match.index + value.length);
  if (/^\/\d{1,2}\b/.test(after)) return false;
  return true;
}

function allowInternalDomain(match, line) {
  const before = match.index > 0 ? line[match.index - 1] : '';
  // Property access chains: obj.local, d.auth.local, arr[x].local, $o.local.
  if (/[A-Za-z0-9_$.)\]]/.test(before)) return false;
  // All-caps labels are config filename conventions, not domain names
  // (CLAUDE.local, SETTINGS.local). This must come before the following-
  // character checks: a word after the match ("CLAUDE.local file") is the
  // normal prose shape for a filename mention, not a domain in use.
  const label = match[0].slice(0, match[0].indexOf('.'));
  if (/^[A-Z0-9_-]+$/.test(label)) return false;
  // What may follow a genuine domain mention (spaces allowed before it):
  // a word boundary, a URL path, a quote, a query ("&"), or a port (":"),
  // including end of line. Code-context punctuation and operators
  // (chain dots, commas, semicolons, brackets, assignments, arithmetic)
  // keep the match silent; that is the accepted blind-spot direction:
  // a prose domain directly followed by such punctuation stays unseen.
  let k = match.index + match[0].length;
  const end = match.index + match[0].length + 8;
  while (k < end && k < line.length && (line[k] === ' ' || line[k] === '\t')) k++;
  const after = line[k] ?? '';
  if (after === '') return true;
  if (/[A-Za-z0-9_]/.test(after)) return true;
  if ('/"\'&:'.includes(after)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Process terms (P1). All CJK pattern characters are written as braced
// \u{...} escapes so this source file stays ASCII-only.
// ---------------------------------------------------------------------------

const REVIEW_ROUND_RES = [/\u{7EC8}\u{5BA1}R\d+/gu, /\u{8BC4}\u{5BA1}[\u{2460}-\u{2473}]/gu];
const PLAN_SPEC_RE = /(?:\u{8BA1}\u{5212}|\u{89C4}\u{683C})\s*\u{00A7}/gu;
const PROCESS_TONE_RE = /\u{7528}\u{6237}\u{6307}\u{4EE4}|\u{7528}\u{6237}\u{88C1}\u{5B9A}|\blead\s*\u{6388}\u{6743}|\u{6B64}\s*PR/gu;
const BATCH_NARRATIVE_RE = /\u{6279}[A-F]|\bbatch\s+\d+\s*\/\s*\d+/gu;
// The three-character codename in this pattern is assembled from
// fragments so this source never contains the token it detects.
const CODENAME_RE = new RegExp(['\\b(?:H[47]|U[1-4]|K7', 'a)\\b|\\bD-\\d+\\b'].join(''), 'g');

// ---------------------------------------------------------------------------
// Stale references.
// ---------------------------------------------------------------------------

// Superseded workflow filenames. The lookbehind keeps "npm-publish"
// style names from matching the bare legacy workflow filename.
const LEGACY_WORKFLOW_RE = /(?<![A-Za-z0-9-])publish\.yml\b|ocrc-extension\.yml|ocrc-pack\.yml|ocrc-follow\.yml/g;

// ---------------------------------------------------------------------------
// CJK (decode-then-match). One maximal run is one finding.
// ---------------------------------------------------------------------------

const CJK_RUN_RE = /[\u{2E80}-\u{2EFF}\u{3000}-\u{303F}\u{3040}-\u{30FF}\u{3130}-\u{318F}\u{3400}-\u{4DBF}\u{4E00}-\u{9FFF}\u{AC00}-\u{D7AF}\u{F900}-\u{FAFF}\u{FE30}-\u{FE4F}\u{FF00}-\u{FFEF}\u{2460}-\u{2473}\u{20000}-\u{2FA1F}]+/gu;

function cjkDisposition(path, wordlistExists) {
  if (path === WORDLIST_PATH) return 'exempt';
  if (path === SERVICE_BUNDLE) return 'find';
  if (path === PANEL_BUNDLE || path === STATUS_BUNDLE) {
    return wordlistExists ? 'subset' : 'find';
  }
  return 'find';
}

// Word-list reference: concatenated contents of the string literals in
// the zh-CN word-list file, escapes decoded. Bundle CJK runs must appear
// inside this reference verbatim ("exact subset" check).
const STRING_LIT_RE = /'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"/g;

function extractWordlistStrings(content) {
  let ref = '';
  for (const m of content.matchAll(STRING_LIT_RE)) {
    const raw = m[1] !== undefined ? m[1] : m[2];
    ref += `${decodeEscapesLine(raw)}\n`;
  }
  return ref;
}

// ---------------------------------------------------------------------------
// Line rules registry (everything matched per decoded line).
// ---------------------------------------------------------------------------

const LINE_RULES = [
  { family: 'privacy-forms', subcat: 'windows-home-path', re: WIN_HOME_RE, allow: allowWindowsHome },
  { family: 'privacy-forms', subcat: 'posix-home-path', re: POSIX_HOME_RE, allow: allowPosixHome },
  { family: 'privacy-forms', subcat: 'user-at-host', re: USER_AT_HOST_RE, allow: allowUserAtHost },
  { family: 'privacy-forms', subcat: 'rfc1918-address', re: RFC1918_RE, allow: allowRfc1918 },
  { family: 'privacy-forms', subcat: 'public-key-material', re: KEY_STRING_RE },
  { family: 'privacy-forms', subcat: 'public-key-material', re: PRIVATE_KEY_BLOCK_RE },
  { family: 'privacy-forms', subcat: 'public-key-material', re: PGP_BLOCK_RE },
  { family: 'privacy-forms', subcat: 'credential-assignment', re: CRED_ASSIGN_RE },
  { family: 'privacy-forms', subcat: 'credential-prefix', re: CRED_PREFIX_RE },
  { family: 'privacy-forms', subcat: 'internal-domain', re: INTERNAL_DOMAIN_RE, allow: allowInternalDomain },
  { family: 'process-terms', subcat: 'review-round-number', re: REVIEW_ROUND_RES[0] },
  { family: 'process-terms', subcat: 'review-round-number', re: REVIEW_ROUND_RES[1] },
  { family: 'process-terms', subcat: 'plan-spec-reference', re: PLAN_SPEC_RE },
  { family: 'process-terms', subcat: 'process-tone', re: PROCESS_TONE_RE },
  { family: 'process-terms', subcat: 'batch-narrative', re: BATCH_NARRATIVE_RE },
  { family: 'process-terms', subcat: 'internal-codename', re: CODENAME_RE },
  { family: 'stale-references', subcat: 'legacy-workflow-name', re: LEGACY_WORKFLOW_RE },
];

// ---------------------------------------------------------------------------
// Aggregation.
// ---------------------------------------------------------------------------

const SAMPLES_PER_KEY = 3;

function newAggregation(samplesEnabled) {
  return {
    samplesEnabled,
    binaryPaths: [],
    files: new Map(), // path -> Map("family/subcat" -> count)
    subcats: new Map(), // "family/subcat" -> { count, files: Set<string> }
    samples: new Map(), // "family/subcat" -> [{ path, text }] capped per key
  };
}

function record(state, path, family, subcat, count = 1, sampleText) {
  const key = `${family}/${subcat}`;
  let fileMap = state.files.get(path);
  if (!fileMap) {
    fileMap = new Map();
    state.files.set(path, fileMap);
  }
  fileMap.set(key, (fileMap.get(key) ?? 0) + count);
  let bucket = state.subcats.get(key);
  if (!bucket) {
    bucket = { count: 0, files: new Set() };
    state.subcats.set(key, bucket);
  }
  bucket.count += count;
  bucket.files.add(path);
  const sampleable = !PRIVACY_FAMILY.has(family) && subcat !== 'dead-path';
  if (state.samplesEnabled && sampleable && sampleText !== undefined) {
    let list = state.samples.get(key);
    if (!list) {
      list = [];
      state.samples.set(key, list);
    }
    if (list.length < SAMPLES_PER_KEY) list.push({ path, text: truncate(sampleText) });
  }
}

// ---------------------------------------------------------------------------
// Core scan over in-memory entries (used by both the real run and the
// self-test, so the self-test exercises the exact production logic).
// ---------------------------------------------------------------------------

function scanEntries(entries, options) {
  const state = newAggregation(Boolean(options.samples));
  const privateTerms = options.privateTerms ?? [];
  const deadPaths = options.deadPaths ?? [];
  const termHashes = privateTerms.map((t) => [sha256Hex(t), sha256Hex(t, true)]);
  const trackedPaths = new Set(entries.map((e) => e.path));
  const wordlistEntry = entries.find((e) => e.path === WORDLIST_PATH);
  const wordlistExists = Boolean(wordlistEntry);
  const wordlistRef = wordlistExists ? extractWordlistStrings(String(wordlistEntry.content)) : '';

  for (const entry of entries) {
    const buf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content), 'utf8');
    if (buf.includes(0)) {
      state.binaryPaths.push(entry.path);
      continue;
    }
    const decodedLines = buf.toString('utf8').split(/\r?\n/).map(decodeEscapesLine);

    for (const rule of LINE_RULES) {
      for (const line of decodedLines) {
        for (const m of line.matchAll(rule.re)) {
          if (rule.allow && !rule.allow(m, line)) continue;
          record(state, entry.path, rule.family, rule.subcat, 1, m[0]);
        }
      }
    }

    for (const line of decodedLines) {
      if (privateTerms.length > 0) {
        for (const term of privateTerms) {
          const n = line.split(term).length - 1;
          if (n > 0) record(state, entry.path, 'private-terms', 'term-raw', n);
        }
        for (const [lower, upper] of termHashes) {
          const n = line.split(lower).length - 1 + line.split(upper).length - 1;
          if (n > 0) record(state, entry.path, 'private-terms', 'term-sha256', n);
        }
      }
      if (deadPaths.length > 0) {
        for (const p of deadPaths) {
          const n = line.split(p).length - 1;
          if (n > 0) record(state, entry.path, 'stale-references', 'dead-path', n);
        }
      }
    }

    const disposition = cjkDisposition(entry.path, wordlistExists);
    if (disposition !== 'exempt') {
      for (const line of decodedLines) {
        for (const run of line.matchAll(CJK_RUN_RE)) {
          if (disposition === 'subset' && wordlistRef.includes(run[0])) continue;
          record(state, entry.path, 'cjk', 'cjk-run', 1, run[0]);
        }
      }
    }
  }

  applyDocConsistency(state, entries);
  state.trackedPaths = trackedPaths;
  return state;
}

// ---------------------------------------------------------------------------
// Doc consistency: test counts across the three root docs, and the
// CHANGELOG section for the package.json version.
// ---------------------------------------------------------------------------

const TEST_COUNT_RE = /\b(\d{2,6})\s*(?:tests?\b|\u{9879})/gu;
const DOC_SUITES = [
  { id: 'npm-root-test', re: /\bnpm\s+(?:run\s+)?test(?![\w.-])/ },
  { id: 'extension-test', re: /--prefix\s+extensions\/ocrc\s+(?:run\s+)?test/ },
  { id: 'release-gate-test', re: /node\s+--test\s+tests\/release\// },
];

function declaredTestCounts(text) {
  const found = [];
  for (const suite of DOC_SUITES) {
    for (const line of text.split(/\r?\n/)) {
      if (!suite.re.test(line)) continue;
      TEST_COUNT_RE.lastIndex = 0;
      const m = TEST_COUNT_RE.exec(line);
      if (m) {
        found.push({ suite: suite.id, count: Number(m[1]) });
        break; // first count on the first matching line wins for this suite
      }
    }
  }
  return found;
}

// Replicates the release-gate assertion semantics: the CHANGELOG must
// carry a non-empty section for the current package version, in plain
// ("## 0.27.0 - ...") or bracketed ("## [0.27.0] - ...") heading form.
function findChangelogSection(text, version) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('## ')) continue;
    let token = lines[i].slice(3).trim();
    if (token.startsWith('[')) token = token.slice(1);
    if (token.startsWith('v')) token = token.slice(1);
    const head = token.split(/\s/)[0] ?? '';
    if (head.replace(/\]$/, '') !== version) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && !lines[j].startsWith('## '); j++) {
      body.push(lines[j]);
    }
    return body.join('\n').trim();
  }
  return null;
}

function applyDocConsistency(state, entries) {
  const byPath = new Map(entries.map((e) => [e.path, String(e.content)]));
  const declaredBySuite = new Map();
  for (const doc of DOC_PATHS) {
    const text = byPath.get(doc);
    if (text === undefined) continue;
    for (const d of declaredTestCounts(text)) {
      if (!declaredBySuite.has(d.suite)) declaredBySuite.set(d.suite, new Map());
      declaredBySuite.get(d.suite).set(doc, d.count);
    }
  }
  for (const [suite, byFile] of declaredBySuite) {
    const distinct = new Set(byFile.values());
    if (byFile.size < 2 || distinct.size < 2) continue;
    for (const doc of byFile.keys()) {
      record(state, doc, 'doc-consistency', 'test-count-mismatch', 1, suite);
    }
  }

  const pkgText = byPath.get(PACKAGE_PATH);
  const changelogText = byPath.get(CHANGELOG_PATH);
  if (pkgText !== undefined && changelogText !== undefined) {
    let version;
    try {
      version = JSON.parse(pkgText).version;
    } catch {
      version = undefined;
    }
    if (typeof version === 'string' && version.length > 0) {
      const body = findChangelogSection(changelogText, version);
      if (body === null || body.length === 0) {
        record(state, CHANGELOG_PATH, 'doc-consistency', 'changelog-version-section', 1, version);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Reports. Values never enter these documents: paths, categories, counts.
// ---------------------------------------------------------------------------

function summarize(state, params) {
  const files = [];
  for (const [path, fileMap] of state.files) {
    let total = 0;
    for (const n of fileMap.values()) total += n;
    const categories = {};
    for (const key of [...fileMap.keys()].sort()) categories[key] = fileMap.get(key);
    files.push({ path, findings: total, categories });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const familyRows = FAMILIES.map((f) => {
    const subcats = {};
    let count = 0;
    const fileSet = new Set();
    for (const subcat of f.subcats) {
      const bucket = state.subcats.get(`${f.family}/${subcat}`);
      subcats[subcat] = {
        findings: bucket ? bucket.count : 0,
        affectedFiles: bucket ? bucket.files.size : 0,
      };
      if (bucket) {
        count += bucket.count;
        for (const p of bucket.files) fileSet.add(p);
      }
    }
    const row = {
      family: f.family,
      mode: f.privacy ? 'structural-count-only' : 'structural',
      findings: count,
      affectedFiles: fileSet.size,
      subcategories: subcats,
    };
    if (f.family === 'private-terms' && params.privateTermsCount === 0) {
      row.skipped = true;
      row.skipReason = `no private terms injected via ${ENV_PRIVATE_TERMS} (informational)`;
    }
    return row;
  });
  // dead-path subcat is env-gated inside stale-references; annotate skip.
  if (params.deadPathsCount === 0) {
    const row = familyRows.find((r) => r.family === 'stale-references');
    row.subcategories['dead-path'].skipped = true;
    row.subcategories['dead-path'].skipReason =
      `no dead paths injected via ${ENV_DEAD_PATHS} (informational)`;
  }

  const totalFindings = files.reduce((sum, f) => sum + f.findings, 0);
  return {
    schema: 'ocrc-oss-hygiene-report/1',
    generatedAt: new Date().toISOString(),
    scriptCommit: params.scriptCommit,
    node: process.version,
    platform: process.platform,
    countsOnly: true,
    noMatchValuesRecorded: true,
    scan: {
      root: params.root,
      trackedFiles: params.trackedFiles,
      textFiles: params.textFiles,
      binarySkipped: state.binaryPaths.length,
      binaryPaths: [...state.binaryPaths].sort(),
      unicodeEscapeDecoding: true,
      injectedPrivateTerms: params.privateTermsCount,
      injectedDeadPaths: params.deadPathsCount,
    },
    totals: { findings: totalFindings, affectedFiles: files.length },
    families: familyRows,
    files,
  };
}

function renderMarkdown(report) {
  const out = [];
  out.push('# OSS hygiene baseline report');
  out.push('');
  out.push(`- Generated (UTC): ${report.generatedAt}`);
  out.push(`- Script commit: \`${report.scriptCommit}\``);
  out.push(`- Node: ${report.node} / platform: ${report.platform}`);
  out.push(`- Scan root: \`${report.scan.root}\``);
  out.push(
    `- Files: ${report.scan.trackedFiles} tracked, ` +
      `${report.scan.textFiles} text scanned, ${report.scan.binarySkipped} binary skipped (NUL probe)`,
  );
  out.push('- Unicode escape decoding: enabled (decode before matching)');
  out.push(
    `- Private terms: ${
      report.scan.injectedPrivateTerms > 0
        ? `${report.scan.injectedPrivateTerms} injected (count-only)`
        : 'not injected - family skipped (informational)'
    }`,
  );
  out.push(
    `- Dead paths: ${
      report.scan.injectedDeadPaths > 0
        ? `${report.scan.injectedDeadPaths} injected (count-only)`
        : 'not injected - sub-family skipped (informational)'
    }`,
  );
  out.push('- Discipline: counts only; no matched values are recorded in this document.');
  out.push('');
  out.push(`**Total findings: ${report.totals.findings} across ${report.totals.affectedFiles} files.**`);
  out.push('');
  out.push('## Family summary');
  out.push('');
  out.push('| Family | Findings | Affected files | Note |');
  out.push('| --- | ---: | ---: | --- |');
  for (const f of report.families) {
    const note = f.skipped ? `skipped: ${f.skipReason}` : '';
    out.push(`| ${f.family} | ${f.findings} | ${f.affectedFiles} | ${note} |`);
  }
  out.push('');
  out.push('## Subcategory summary');
  out.push('');
  out.push('| Family / subcategory | Findings | Affected files | Note |');
  out.push('| --- | ---: | ---: | --- |');
  for (const f of report.families) {
    for (const [subcat, s] of Object.entries(f.subcategories)) {
      const note = s.skipped ? `skipped: ${s.skipReason}` : '';
      out.push(`| ${f.family} / ${subcat} | ${s.findings} | ${s.affectedFiles} | ${note} |`);
    }
  }
  out.push('');
  out.push('## Top affected files');
  out.push('');
  const top = [...report.files].sort((a, b) => b.findings - a.findings).slice(0, 20);
  out.push('| Findings | Path |');
  out.push('| ---: | --- |');
  for (const f of top) out.push(`| ${f.findings} | \`${f.path}\` |`);
  out.push('');
  out.push('## Per-file category counts');
  out.push('');
  out.push('| Path | Category | Count |');
  out.push('| --- | --- | ---: |');
  for (const f of report.files) {
    for (const [key, n] of Object.entries(f.categories)) {
      out.push(`| \`${f.path}\` | ${key} | ${n} |`);
    }
  }
  out.push('');
  return out.join('\n');
}

function printStdoutSummary(report) {
  const s = report.scan;
  console.log(
    `oss-hygiene: ${s.trackedFiles} tracked files, ${s.textFiles} scanned, ` +
      `${s.binarySkipped} binary skipped (NUL probe)`,
  );
  if (s.injectedPrivateTerms === 0) {
    console.log(`oss-hygiene: private terms not injected - ${ENV_PRIVATE_TERMS} family skipped (informational)`);
  }
  if (s.injectedDeadPaths === 0) {
    console.log(`oss-hygiene: dead paths not injected - ${ENV_DEAD_PATHS} sub-family skipped (informational)`);
  }
  console.log(`oss-hygiene: findings ${report.totals.findings} across ${report.totals.affectedFiles} files`);
  for (const f of report.families) {
    const skip = f.skipped ? ' [skipped: informational]' : '';
    console.log(
      `  ${f.family.padEnd(18)} findings ${String(f.findings).padStart(6)}` +
        `  files ${String(f.affectedFiles).padStart(5)}${skip}`,
    );
  }
}

function printSamples(samples) {
  if (samples.size === 0) return;
  console.log('oss-hygiene: samples (truncated, non-privacy families only)');
  for (const key of [...samples.keys()].sort()) {
    for (const s of samples.get(key)) {
      console.log(`  [${key}] ${s.path}: ${JSON.stringify(s.text)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Environment list parsing (comma/newline separated, trimmed, deduped).
// ---------------------------------------------------------------------------

function parseTermList(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const seen = new Set();
  for (const piece of raw.split(/[,\r\n]+/)) {
    const term = piece.trim();
    if (term.length === 0 || term.length > 256) continue;
    seen.add(term);
    if (seen.size >= 512) break;
  }
  return [...seen];
}

// ---------------------------------------------------------------------------
// Baseline gate: the scan's findings must equal the checked-in exception
// set exactly. A finding outside the baseline is a violation; a baseline
// entry whose finding disappeared is stale and must be updated. Entries
// are restricted to registry metadata, verified library-level false
// positives, and example/synthetic values, each with a reason.
// ---------------------------------------------------------------------------

const BASELINE_SCHEMA = 'ocrc-oss-hygiene-baseline/1';

function loadBaseline(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read baseline file ${path}: ${String(err.message ?? err)}`);
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw new Error(`cannot parse baseline file ${path}: ${String(err.message ?? err)}`);
  }
  if (doc?.schema !== BASELINE_SCHEMA || !Array.isArray(doc.exceptions)) {
    throw new Error(`baseline file ${path} is not a ${BASELINE_SCHEMA} document with an exceptions array`);
  }
  const entries = new Map();
  for (const e of doc.exceptions) {
    if (
      typeof e.path !== 'string' || e.path.length === 0 ||
      typeof e.category !== 'string' || e.category.length === 0 ||
      !Number.isInteger(e.count) || e.count <= 0 ||
      typeof e.reason !== 'string' || e.reason.trim().length === 0
    ) {
      throw new Error(`baseline file ${path}: every exception needs path, category, positive integer count and a non-empty reason`);
    }
    const key = `${e.path}|${e.category}`;
    if (entries.has(key)) throw new Error(`baseline file ${path}: duplicate entry for ${key.replace('|', ' ')}`);
    entries.set(key, e);
  }
  return { path, entries };
}

// Both directions must be exact: unknown findings and drifted counts fail,
// and so do baseline entries whose finding is gone (the scan improved or
// content changed — the stale entry must be removed).
function checkBaseline(state, baseline) {
  const actual = new Map();
  for (const [path, fileMap] of state.files) {
    for (const [key, count] of fileMap) actual.set(`${path}|${key}`, count);
  }
  const problems = [];
  for (const [key, count] of actual) {
    const entry = baseline.entries.get(key);
    if (!entry) problems.push(`unbaselineed finding: ${key.replace('|', ' ')} x${count}`);
    else if (entry.count !== count) {
      problems.push(`count drift: ${key.replace('|', ' ')} baseline ${entry.count}, scan ${count}`);
    }
  }
  for (const [key, entry] of baseline.entries) {
    if (!actual.has(key)) {
      problems.push(`stale baseline entry (finding gone, update the baseline): ${key.replace('|', ' ')} x${entry.count}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Real repository scan.
// ---------------------------------------------------------------------------

function loadTrackedEntries(root) {
  const listing = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 26 });
  const paths = listing.toString().split('\0').filter(Boolean);
  const entries = [];
  for (const p of paths) {
    entries.push({ path: p, content: readFileSync(join(root, p)) });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Self-test: in-memory positive/negative controls per family.
// All fixtures are synthetic and assembled from fragments so this source
// file never matches its own rules. The fragments intentionally stay
// plain concatenations (not template literals) for the same reason; the
// remaining lint infos on these lines are accepted.
// ---------------------------------------------------------------------------

// Exact-count assertion: a control that expects silence must fail when any
// finding is recorded. An "at least" comparison makes every zero-control
// vacuously pass and hides real rule defects.
function assertCount(state, family, subcat, expected, label) {
  const bucket = state.subcats.get(`${family}/${subcat}`);
  const n = bucket ? bucket.count : 0;
  if (n !== expected) {
    throw new Error(`${label}: expected exactly ${expected} for ${family}/${subcat}, got ${n}`);
  }
}
function assertZero(state, family, subcat, label) {
  assertCount(state, family, subcat, 0, label);
}
function scanOne(text, extraEntries = []) {
  return scanEntries([{ path: 'synthetic/fixture.txt', content: text }, ...extraEntries], {});
}

function runSelfTest() {
  const cases = [];
  const test = (name, fn) => {
    try {
      fn();
      cases.push({ name, ok: true, detail: '' });
    } catch (err) {
      cases.push({ name, ok: false, detail: String(err.message ?? err) });
    }
  };

  // --- privacy-forms: home paths ---
  test('privacy/windows-home-path positive', () => {
    const fixture = ['C:', 'Users', 'alice-project', 'notes.txt'].join('\\');
    assertCount(scanOne(fixture), 'privacy-forms', 'windows-home-path', 1, 'positive');
  });
  test('privacy/windows-home-path negative', () => {
    assertZero(scanOne('deploy to /opt/tools/bin now'), 'privacy-forms', 'windows-home-path', 'negative');
  });
  test('privacy/windows-home-path placeholder silent', () => {
    const fixture = ['C:', 'Users', 'public', 'desktop.ini'].join('\\');
    assertZero(scanOne(fixture), 'privacy-forms', 'windows-home-path', 'placeholder');
  });
  test('privacy/windows-home-path deep placeholder silent', () => {
    const fixture = ['C:', 'Users', 'user', 'Documents', 'notes.txt'].join('\\');
    assertZero(scanOne(fixture), 'privacy-forms', 'windows-home-path', 'deep placeholder');
  });
  test('privacy/windows-home-path deep personal hit', () => {
    const fixture = ['C:', 'Users', 'alice-project', 'Documents', 'notes.txt'].join('\\');
    assertCount(scanOne(fixture), 'privacy-forms', 'windows-home-path', 1, 'deep personal');
  });
  test('privacy/posix-home-path positive', () => {
    const fixture = ['/home', 'janedoe', 'notes.txt'].join('/');
    assertCount(scanOne(fixture), 'privacy-forms', 'posix-home-path', 1, 'positive');
  });
  test('privacy/posix-home-path placeholder silent', () => {
    const fixture = ['/home', 'user', 'app'].join('/');
    assertZero(scanOne(fixture), 'privacy-forms', 'posix-home-path', 'placeholder');
  });

  // --- privacy-forms: user at host ---
  test('privacy/user-at-host positive', () => {
    assertCount(scanOne(['deploy', 'web01'].join('@')), 'privacy-forms', 'user-at-host', 1, 'positive');
  });
  test('privacy/user-at-host placeholder hosts silent', () => {
    const text = [
      ['user', 'host'].join('@'),
      ['demo', 'peer'].join('@'),
      ['ghost', 'nowhere'].join('@'),
      ['git', 'github.com'].join('@'),
      ['user', 'el7'].join('@'),
      ['pkg', 'x.y.z'].join('@'),
    ].join(' and ');
    assertZero(scanOne(text), 'privacy-forms', 'user-at-host', 'placeholders');
  });
  test('privacy/user-at-host dependency pins silent', () => {
    const text = [['left-pad', '1.3.0'].join('@'), ['actions/checkout', 'a'.repeat(40)].join('@')].join(' plus ');
    assertZero(scanOne(text), 'privacy-forms', 'user-at-host', 'pins');
  });
  test('privacy/user-at-host synthetic ip host silent', () => {
    assertZero(scanOne(['user', ['192', '0', '2', '10'].join('.')].join('@')), 'privacy-forms', 'user-at-host', 'rfc5737');
  });

  // --- privacy-forms: rfc1918 ---
  test('privacy/rfc1918 positive', () => {
    assertCount(scanOne(['10', '0', '0', '5'].join('.')), 'privacy-forms', 'rfc1918-address', 1, 'positive');
  });
  test('privacy/rfc1918 exempt ranges silent', () => {
    const text = [
      ['192', '0', '2', '10'].join('.'),
      ['198', '51', '100', '7'].join('.'),
      ['203', '0', '113', '9'].join('.'),
      ['10', '255', '0', '1'].join('.'),
    ].join(' ');
    assertZero(scanOne(text), 'privacy-forms', 'rfc1918-address', 'exempt ranges');
  });
  test('privacy/rfc1918 cidr and loopback silent', () => {
    const text = [['10', '0', '0', '0'].join('.') + '/8', '127.0.0.1', '0.0.0.0'].join(' ');
    assertZero(scanOne(text), 'privacy-forms', 'rfc1918-address', 'cidr/loopback');
  });
  test('privacy/rfc1918 non-reserved net silent', () => {
    assertZero(scanOne(['172', '169', '254', '1'].join('.')), 'privacy-forms', 'rfc1918-address', 'link-local outside range');
  });
  test('privacy/rfc1918 cidr notation silent on every branch', () => {
    const text = [
      ['10', '0', '0', '5'].join('.') + '/24',
      ['172', '16', '5', '5'].join('.') + '/12',
      ['192', '168', '0', '5'].join('.') + '/24',
      ['10', '255', '0', '1'].join('.') + '/24',
    ].join(' ');
    assertZero(scanOne(text), 'privacy-forms', 'rfc1918-address', 'cidr all branches');
  });
  test('privacy/rfc1918 bare hosts hit on every branch', () => {
    const text = [
      ['10', '1', '2', '3'].join('.'),
      ['172', '20', '1', '3'].join('.'),
      ['192', '168', '1', '3'].join('.'),
    ].join(' ');
    assertCount(scanOne(text), 'privacy-forms', 'rfc1918-address', 3, 'bare hosts');
  });

  // --- privacy-forms: key material ---
  test('privacy/public-key-string positive', () => {
    const fixture = ['ssh-ed25519', 'AAAA' + 'M'.repeat(24)].join(' ');
    assertCount(scanOne(fixture), 'privacy-forms', 'public-key-material', 1, 'positive');
  });
  test('privacy/private-key-block positive', () => {
    const fixture = ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ');
    assertCount(scanOne(fixture), 'privacy-forms', 'public-key-material', 1, 'positive');
  });
  test('privacy/pgp-block positive', () => {
    const fixture = ['-----BEGIN', 'PGP PUBLIC KEY BLOCK-----'].join(' ');
    assertCount(scanOne(fixture), 'privacy-forms', 'public-key-material', 1, 'positive');
  });
  test('privacy/key-material negative', () => {
    assertZero(scanOne('plain words only, nothing to see'), 'privacy-forms', 'public-key-material', 'negative');
  });

  // --- privacy-forms: credentials ---
  test('privacy/credential-assignment positive', () => {
    const fixture = ['password', 'V4lidValue123456'].join(': ');
    assertCount(scanOne(fixture), 'privacy-forms', 'credential-assignment', 1, 'positive');
  });
  test('privacy/credential-assignment env deref silent', () => {
    const fixture = ['password', 'process.env.APP_PASSWORD'].join(': ');
    assertZero(scanOne(fixture), 'privacy-forms', 'credential-assignment', 'env deref');
  });
  test('privacy/credential-prefix positive', () => {
    const fixture = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
    assertCount(scanOne(fixture), 'privacy-forms', 'credential-prefix', 1, 'positive');
  });
  test('privacy/credential-prefix short forms silent', () => {
    assertZero(scanOne('ghp_short and sk-short1 are not key shapes'), 'privacy-forms', 'credential-prefix', 'short');
  });

  // --- privacy-forms: internal domains ---
  test('privacy/internal-domain positive', () => {
    const fixture = 'https://auth' + '.local' + '/login';
    assertCount(scanOne(fixture), 'privacy-forms', 'internal-domain', 1, 'positive');
  });
  test('privacy/internal-domain prose and line-end positive', () => {
    const text = ['db' + '.internal' + ' is unreachable', 'see db' + '.internal'].join('\n');
    assertCount(scanOne(text), 'privacy-forms', 'internal-domain', 2, 'positive');
  });
  test('privacy/internal-domain property chains silent', () => {
    const text = [
      'o' + '.local' + '.length',
      'd.auth' + '.local' + ' ok',
      'want of o' + '.local' + ') {',
      'return o' + '.local' + ';',
      'idx = t[' + 'x' + '.local' + ']',
      'x = o' + '.local' + ' + 1',
    ].join(' ; ');
    assertZero(scanOne(text), 'privacy-forms', 'internal-domain', 'property chains');
  });
  test('privacy/internal-domain caps filename silent', () => {
    const fixture = 'CLAUDE' + '.local' + ' file convention';
    assertZero(scanOne(fixture), 'privacy-forms', 'internal-domain', 'caps filename');
  });
  test('privacy/internal-domain example domains silent', () => {
    assertZero(scanOne('see example.com and docs.example.org'), 'privacy-forms', 'internal-domain', 'example domains');
  });

  // --- private-terms (env-injected, raw + sha256) ---
  test('private-terms raw and digest positive', () => {
    const term = 'synthetic-term-abc';
    const digest = sha256Hex(term);
    const text = 'mentions ' + term + ' and digest ' + digest;
    const state = scanEntries([{ path: 'synthetic/fixture.txt', content: text }], { privateTerms: [term] });
    assertCount(state, 'private-terms', 'term-raw', 1, 'raw');
    assertCount(state, 'private-terms', 'term-sha256', 1, 'digest');
  });
  test('private-terms absent term silent', () => {
    const state = scanEntries([{ path: 'synthetic/fixture.txt', content: 'nothing relevant here' }], {
      privateTerms: ['totally-absent-term'],
    });
    assertZero(state, 'private-terms', 'term-raw', 'absent');
    assertZero(state, 'private-terms', 'term-sha256', 'absent');
  });
  test('private-terms uppercase digest caught', () => {
    const term = 'synthetic-term-xyz';
    const digest = sha256Hex(term, true);
    const state = scanEntries([{ path: 'synthetic/fixture.txt', content: 'digest ' + digest }], {
      privateTerms: [term],
    });
    assertCount(state, 'private-terms', 'term-sha256', 1, 'uppercase digest');
  });

  // --- process-terms ---
  test('process/review-round-number positive', () => {
    assertCount(scanOne(chr(0x7ec8, 0x5ba1) + 'R12'), 'process-terms', 'review-round-number', 1, 'positive');
  });
  test('process/review-circled-number positive', () => {
    assertCount(scanOne(chr(0x8bc4, 0x5ba1, 0x2461)), 'process-terms', 'review-round-number', 1, 'positive');
  });
  test('process/review-round-number negative', () => {
    assertZero(scanOne('review round 3 finished'), 'process-terms', 'review-round-number', 'negative');
  });
  test('process/plan-spec-reference positive', () => {
    const text = chr(0x8ba1, 0x5212) + ' ' + chr(0xa7) + '3 and ' + chr(0x89c4, 0x683c) + chr(0xa7) + '2';
    assertCount(scanOne(text), 'process-terms', 'plan-spec-reference', 2, 'positive');
  });
  test('process/process-tone positives', () => {
    const text = [
      chr(0x7528, 0x6237, 0x6307, 0x4ee4),
      chr(0x7528, 0x6237, 0x88c1, 0x5b9a),
      'lead ' + chr(0x6388, 0x6743),
      chr(0x6b64) + ' PR',
    ].join(' | ');
    assertCount(scanOne(text), 'process-terms', 'process-tone', 4, 'positive');
  });
  test('process/batch-narrative positives', () => {
    const text = chr(0x6279) + 'C fixed, see batch ' + '2/6 log';
    assertCount(scanOne(text), 'process-terms', 'batch-narrative', 2, 'positive');
  });
  test('process/internal-codename positives', () => {
    const text = ['H' + '4', 'H' + '7', 'U' + '2', 'K7' + 'a', 'D' + '-3'].join(' ');
    assertCount(scanOne(text), 'process-terms', 'internal-codename', 5, 'positive');
  });
  test('process/internal-codename negatives', () => {
    const text = 'H8 U5 K8b D3 _U2_ h4 planned';
    assertZero(scanOne(text), 'process-terms', 'internal-codename', 'negatives');
  });

  // --- stale-references ---
  test('stale/legacy-workflow-names positive', () => {
    const text = [
      'publish' + '.yml',
      'ocrc-extension' + '.yml',
      'ocrc-pack' + '.yml',
      'ocrc-follow' + '.yml',
    ].join(' ');
    assertCount(scanOne(text), 'stale-references', 'legacy-workflow-name', 4, 'positive');
  });
  test('stale/legacy-workflow-names negative', () => {
    const text = ['app-pack' + '.yml', 'release' + '.yml', 'npm-publish' + '.yml'].join(' ');
    assertZero(scanOne(text), 'stale-references', 'legacy-workflow-name', 'negatives');
  });
  test('stale/dead-path env-injected positive', () => {
    const state = scanEntries(
      [{ path: 'synthetic/fixture.txt', content: 'see docs/removed/legacy.md for details' }],
      { deadPaths: ['docs/removed/legacy.md'] },
    );
    assertCount(state, 'stale-references', 'dead-path', 1, 'positive');
  });
  test('stale/dead-path absent silent', () => {
    const state = scanEntries([{ path: 'synthetic/fixture.txt', content: 'unrelated text' }], {
      deadPaths: ['docs/removed/legacy.md'],
    });
    assertZero(state, 'stale-references', 'dead-path', 'absent');
  });

  // --- doc-consistency ---
  test('doc/test-count consistent silent', () => {
    const mk = (n) => 'run it: npm test # ' + n + ' tests\n';
    const entries = [
      { path: 'README.md', content: mk(100) },
      { path: 'CONTRIBUTING.md', content: mk(100) },
      { path: 'AGENTS.md', content: mk(100) },
    ];
    const state = scanEntries(entries, {});
    assertZero(state, 'doc-consistency', 'test-count-mismatch', 'consistent');
  });
  test('doc/test-count mismatch caught', () => {
    const mk = (n) => 'run it: npm test # ' + n + ' tests\n';
    const entries = [
      { path: 'README.md', content: mk(100) },
      { path: 'CONTRIBUTING.md', content: mk(200) },
      { path: 'AGENTS.md', content: mk(100) },
    ];
    const state = scanEntries(entries, {});
    assertCount(state, 'doc-consistency', 'test-count-mismatch', 3, 'mismatch');
  });
  test('doc/changelog section present silent', () => {
    const entries = [
      { path: 'package.json', content: '{"version": "1.2.3"}' },
      { path: 'CHANGELOG.md', content: '# Changelog\n\n## [1.2.3] - 2026-01-01\n\n- a change\n' },
    ];
    const state = scanEntries(entries, {});
    assertZero(state, 'doc-consistency', 'changelog-version-section', 'present');
  });
  test('doc/changelog section missing caught', () => {
    const entries = [
      { path: 'package.json', content: '{"version": "9.9.9"}' },
      { path: 'CHANGELOG.md', content: '# Changelog\n\n## [1.2.3] - 2026-01-01\n\n- a change\n' },
    ];
    const state = scanEntries(entries, {});
    assertCount(state, 'doc-consistency', 'changelog-version-section', 1, 'missing');
  });
  test('doc/changelog empty section caught', () => {
    const entries = [
      { path: 'package.json', content: '{"version": "1.2.3"}' },
      { path: 'CHANGELOG.md', content: '# Changelog\n\n## [1.2.3] - 2026-01-01\n\n## [1.2.2] - older\n' },
    ];
    const state = scanEntries(entries, {});
    assertCount(state, 'doc-consistency', 'changelog-version-section', 1, 'empty');
  });

  // --- cjk ---
  test('cjk/plain ascii silent', () => {
    assertZero(scanOne('plain ascii text only'), 'cjk', 'cjk-run', 'ascii');
  });
  test('cjk/escaped unicode decoded and caught', () => {
    const bs = chr(0x5c);
    const fixture = 'var s = "' + bs + 'u4e2d' + bs + 'u6587"';
    assertCount(scanOne(fixture), 'cjk', 'cjk-run', 1, 'escaped cjk');
  });
  test('cjk/plain cjk caught', () => {
    assertCount(scanOne(chr(0x4e2d, 0x6587)), 'cjk', 'cjk-run', 1, 'plain cjk');
  });
  test('cjk/wordlist path exempt', () => {
    const word = chr(0x4e2d, 0x6587);
    const state = scanEntries(
      [{ path: WORDLIST_PATH, content: "export const w = { key: '" + word + "' };" }],
      {},
    );
    assertZero(state, 'cjk', 'cjk-run', 'wordlist exempt');
  });
  test('cjk/bundle subset allowed when wordlist exists', () => {
    const word = chr(0x4e2d, 0x6587);
    const entries = [
      { path: WORDLIST_PATH, content: "export const w = { key: '" + word + "' };" },
      { path: PANEL_BUNDLE, content: 'var a = "' + word + '";' },
    ];
    const state = scanEntries(entries, {});
    assertZero(state, 'cjk', 'cjk-run', 'subset');
  });
  test('cjk/bundle run outside wordlist caught', () => {
    const word = chr(0x4e2d, 0x6587);
    const extra = chr(0x8bcd);
    const entries = [
      { path: WORDLIST_PATH, content: "export const w = { key: '" + word + "' };" },
      { path: PANEL_BUNDLE, content: 'var a = "' + word + extra + '";' },
    ];
    const state = scanEntries(entries, {});
    assertCount(state, 'cjk', 'cjk-run', 1, 'outside wordlist');
  });
  test('cjk/service bundle strict even with wordlist', () => {
    const word = chr(0x4e2d, 0x6587);
    const entries = [
      { path: WORDLIST_PATH, content: "export const w = { key: '" + word + "' };" },
      { path: SERVICE_BUNDLE, content: 'var a = "' + word + '";' },
    ];
    const state = scanEntries(entries, {});
    assertCount(state, 'cjk', 'cjk-run', 1, 'service strict');
  });
  test('cjk/bundles strict while wordlist absent', () => {
    const word = chr(0x4e2d, 0x6587);
    const state = scanEntries([{ path: STATUS_BUNDLE, content: 'var a = "' + word + '";' }], {});
    assertCount(state, 'cjk', 'cjk-run', 1, 'no wordlist');
  });

  // --- baseline gate (exact-match semantics) ---
  test('baseline/exact exception set passes', () => {
    const state = scanOne(['10', '0', '0', '5'].join('.'));
    const baseline = {
      entries: new Map([['synthetic/fixture.txt|privacy-forms/rfc1918-address', { count: 1 }]]),
    };
    const problems = checkBaseline(state, baseline);
    if (problems.length !== 0) throw new Error('exact set reported problems: ' + problems.join('; '));
  });
  test('baseline/unbaselineed finding caught', () => {
    const state = scanOne(['10', '0', '0', '5'].join('.'));
    const problems = checkBaseline(state, { entries: new Map() });
    if (problems.length !== 1 || !problems[0].includes('unbaselineed')) {
      throw new Error('unbaselineed finding not caught: ' + JSON.stringify(problems));
    }
  });
  test('baseline/count drift and stale entry caught', () => {
    const state = scanOne(['10', '0', '0', '5'].join('.'));
    const baseline = {
      entries: new Map([
        ['synthetic/fixture.txt|privacy-forms/rfc1918-address', { count: 4 }],
        ['synthetic/fixture.txt|process-terms/internal-codename', { count: 1 }],
      ]),
    };
    const problems = checkBaseline(state, baseline);
    if (problems.length !== 2) throw new Error('expected 2 problems, got: ' + JSON.stringify(problems));
    if (!problems.some((p) => p.includes('count drift'))) throw new Error('count drift not named');
    if (!problems.some((p) => p.includes('stale baseline entry'))) throw new Error('stale entry not named');
  });

  // --- binary skip ---
  test('binary/nul-containing file skipped', () => {
    const buf = Buffer.from([0x41, 0x00, 0x42]);
    const state = scanEntries([{ path: 'synthetic/fixture.bin', content: buf }], {});
    if (!state.binaryPaths.includes('synthetic/fixture.bin')) {
      throw new Error('binary file not skipped');
    }
  });

  // --- matrix ---
  const passed = cases.filter((c) => c.ok).length;
  console.log('self-test matrix: ' + passed + '/' + cases.length + ' passed');
  for (const c of cases) {
    console.log('  [' + (c.ok ? 'PASS' : 'FAIL') + '] ' + c.name + (c.ok ? '' : ' - ' + c.detail));
  }
  return passed === cases.length;
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/check-oss-hygiene.mjs [options]

Scans git-tracked files for residual private material and internal
process traces. Count-only: matched values are never echoed or stored.

Options:
  --report-json <path>  write the machine-readable ledger (paths x categories x counts)
  --report-md <path>    write the markdown summary ledger
  --baseline <path>     gate mode: findings must equal the checked-in
                        exception set exactly. A finding outside the
                        baseline is red, and a baseline entry whose finding
                        disappeared is red too (update the baseline).
  --samples             print truncated samples for non-privacy families (stdout only)
  --root <dir>          repository root (default: current working directory)
  --self-test           run the in-memory fixture matrix and exit
  -h, --help            show this help

Environment:
  OCRC_HYGIENE_PRIVATE_TERMS  comma/newline separated private terms;
                              each is checked raw and as its SHA-256 hex
                              digest. Family is skipped when unset.
  OCRC_HYGIENE_DEAD_PATHS     comma/newline separated planned-removal
                              paths. Sub-family is skipped when unset.

Exit codes: 0 clean, 1 findings, 2 usage/config error, 3 self-test failure.
`;

function parseArgs(argv) {
  const options = { samples: false, selfTest: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) throw new Error('missing value for ' + arg);
      return argv[i];
    };
    if (arg === '--samples') options.samples = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--root') options.root = value();
    else if (arg === '--report-json') options.reportJson = value();
    else if (arg === '--report-md') options.reportMd = value();
    else if (arg === '--baseline') options.baseline = value();
    else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

function run(options) {
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.selfTest) {
    return runSelfTest() ? 0 : 3;
  }

  const root = resolve(options.root ?? process.cwd());
  try {
    execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, stdio: 'ignore' });
  } catch {
    process.stderr.write(`oss-hygiene: not a git repository: ${root}\n`);
    return 2;
  }

  let scriptCommit = 'unknown';
  try {
    scriptCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, maxBuffer: 1 << 12 })
      .toString()
      .trim();
  } catch {
    scriptCommit = 'unknown';
  }

  let entries;
  try {
    entries = loadTrackedEntries(root);
  } catch (err) {
    process.stderr.write(`oss-hygiene: failed to list/read tracked files: ${String(err.message ?? err)}\n`);
    return 2;
  }

  const privateTerms = parseTermList(process.env[ENV_PRIVATE_TERMS]);
  const deadPaths = parseTermList(process.env[ENV_DEAD_PATHS]);
  const state = scanEntries(entries, { samples: options.samples, privateTerms, deadPaths });

  const trackedFiles = entries.length;
  const textFiles = trackedFiles - state.binaryPaths.length;
  const report = summarize(state, {
    root,
    scriptCommit,
    trackedFiles,
    textFiles,
    privateTermsCount: privateTerms.length,
    deadPathsCount: deadPaths.length,
  });

  printStdoutSummary(report);
  if (options.samples) printSamples(state.samples);

  try {
    if (options.reportJson) writeFileSync(options.reportJson, JSON.stringify(report, null, 2) + '\n');
    if (options.reportMd) writeFileSync(options.reportMd, renderMarkdown(report));
  } catch (err) {
    process.stderr.write(`oss-hygiene: failed to write report: ${String(err.message ?? err)}\n`);
    return 2;
  }

  if (options.baseline) {
    let baseline;
    try {
      baseline = loadBaseline(resolve(options.baseline));
    } catch (err) {
      process.stderr.write(`oss-hygiene: ${String(err.message ?? err)}\n`);
      return 2;
    }
    const problems = checkBaseline(state, baseline);
    if (problems.length > 0) {
      for (const p of problems) process.stdout.write(`oss-hygiene: ${p}\n`);
      process.stdout.write(`oss-hygiene: baseline mismatch (${problems.length} problem(s))\n`);
      return 1;
    }
    process.stdout.write(`oss-hygiene: baseline exact match (${baseline.entries.size} exception(s) honored)\n`);
    return 0;
  }

  return report.totals.findings > 0 ? 1 : 0;
}

try {
  process.exit(run(parseArgs(process.argv.slice(2))));
} catch (err) {
  process.stderr.write('oss-hygiene: ' + String(err.message ?? err) + '\n');
  process.exit(2);
}
