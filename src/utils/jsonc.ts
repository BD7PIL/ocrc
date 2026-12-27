/**
 * JSONC reading: parse annotated / trailing-comma config text into an object.
 * Used by the instance-level config sync (`instance-config.ts` /
 * `config-merge.ts`).
 */

/** Strip line/block comments and trailing commas, keep everything else
 *  verbatim (`//` inside a string is not a comment). Trailing-comma stripping
 *  happens in the same string-aware single pass: only outside strings — a
 *  global regex `,(\s*[}\]])/g` would also corrupt `", }"` inside a string
 *  literal. Whitespace/comments between the comma and its `}`/`]` pass through
 *  unchanged (only the comma itself is stripped). */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  let inStr = false
  let strCh = ''
  const isWs = (c: string | undefined): boolean => c !== undefined && /\s/.test(c)
  /** Skip whitespace and comments; return the index of the next significant
   *  character (text.length at end of input). */
  const nextSignificant = (from: number): number => {
    let j = from
    for (;;) {
      while (isWs(text[j])) j++
      if (text[j] === '/' && text[j + 1] === '/') {
        while (j < text.length && text[j] !== '\n') j++
        continue
      }
      if (text[j] === '/' && text[j + 1] === '*') {
        j += 2
        while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j++
        j += 2
        continue
      }
      return j
    }
  }
  while (i < text.length) {
    const ch = text[i]!
    const next = text[i + 1]
    if (inStr) {
      out += ch
      if (ch === '\\') { out += next ?? ''; i += 2; continue }
      if (ch === strCh) inStr = false
      i++
      continue
    }
    if (ch === '"' || ch === "'") { inStr = true; strCh = ch; out += ch; i++; continue }
    if (ch === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; continue }
    if (ch === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue }
    // Trailing comma (outside strings only): the first significant character
    // after the `,` (skipping whitespace/comments) is `}` or `]`.
    if (ch === ',') {
      const j = nextSignificant(i + 1)
      if (text[j] === '}' || text[j] === ']') { i++; continue }
    }
    out += ch
    i++
  }
  return out
}

/** Parse JSONC; on failure return the underlying error, never throw. */
export function parseConfig(raw: string): { ok: boolean; parsed?: Record<string, unknown>; error?: string } {
  try {
    const parsed = JSON.parse(stripJsonc(raw)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'top-level value is not an object' }
    }
    return { ok: true, parsed: parsed as Record<string, unknown> }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
