/**
 * Text diffs for the Agent's confirmation cards (security review 2026-11-29
 * finding 4): writes that take effect at once — decision-table rules, email
 * template bodies, custom-action code, an active agent's instructions — show
 * the real change, not a count, so a prompt-injected edit (a phishing link
 * in an email body, code that posts secrets) is visible before the person
 * confirms. Unchanged runs are folded to a few lines of context; the whole
 * diff is capped (and says so) so a card stays readable.
 */
import { diffLines } from 'diff'
import type { CardTextDiff } from './types'

export const DIFF_CONTEXT_LINES = 2
export const DIFF_MAX_LINES = 400
/** A line longer than this is cut on the card (the length is shown). */
const MAX_LINE_CHARS = 400

const clip = (line: string) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… (${line.length} characters)` : line)

/** A line diff of `before` → `after` (null when nothing changed). `before` null: everything is new. */
export function textDiff(label: string, before: string | null | undefined, after: string | null | undefined): CardTextDiff | null {
  const a = String(before ?? '')
  const b = String(after ?? '')
  if (a === b) return null
  const parts = diffLines(a.endsWith('\n') || !a ? a : `${a}\n`, b.endsWith('\n') || !b ? b : `${b}\n`)
  const raw: CardTextDiff['lines'] = []
  for (const part of parts) {
    const op = part.added ? 'add' : part.removed ? 'del' : 'same'
    const lines = part.value.replace(/\n$/, '').split('\n')
    for (const text of lines) raw.push({ op, text: clip(text) })
  }
  // Fold unchanged runs to DIFF_CONTEXT_LINES around each change.
  const keep = new Array(raw.length).fill(false)
  raw.forEach((line, i) => {
    if (line.op === 'same') return
    for (let j = Math.max(0, i - DIFF_CONTEXT_LINES); j <= Math.min(raw.length - 1, i + DIFF_CONTEXT_LINES); j++) keep[j] = true
  })
  const out: CardTextDiff['lines'] = []
  let skipped = 0
  for (let i = 0; i < raw.length; i++) {
    if (keep[i]) {
      if (skipped) out.push({ op: 'same', text: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'} …` })
      skipped = 0
      out.push(raw[i])
    } else skipped++
  }
  if (skipped) out.push({ op: 'same', text: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'} …` })
  const added = raw.filter((l) => l.op === 'add').length
  const removed = raw.filter((l) => l.op === 'del').length
  const truncated = out.length > DIFF_MAX_LINES
  return {
    label,
    lines: truncated ? out.slice(0, DIFF_MAX_LINES) : out,
    added,
    removed,
    ...(truncated ? { omitted: out.length - DIFF_MAX_LINES } : {}),
  }
}

const URL_RE = /\b(?:https?:\/\/|mailto:|tel:)[^\s"'<>)]+/gi
const HREF_RE = /\b(?:href|src|action)\s*=\s*["']?([^"'\s>]+)/gi

/** Links / URLs in a text or HTML body (hrefs included, de-duplicated, in order). */
export function linksIn(text: string | null | undefined): string[] {
  const s = String(text ?? '')
  const out = new Set<string>()
  for (const m of s.matchAll(HREF_RE)) out.add(m[1])
  for (const m of s.matchAll(URL_RE)) out.add(m[0])
  return [...out]
}

/** Hosts of http(s) URLs among `links`. */
export function hostsOf(links: string[]): string[] {
  const out = new Set<string>()
  for (const link of links) {
    try { const u = new URL(link); if (/^https?:$/.test(u.protocol)) out.add(u.host) } catch { /* not absolute */ }
  }
  return [...out]
}

/** Links that are in `after` but not in `before`. */
export function newLinks(before: string | null | undefined, after: string | null | undefined): string[] {
  const had = new Set(linksIn(before))
  return linksIn(after).filter((l) => !had.has(l))
}
