/**
 * Rich text fields (`type: 'rich_text'`): formatted text the person writes in
 * a small toolbar editor (components/forms/rich-text-field.tsx) — InfoPath's
 * rich text box.
 *
 * Stored value: a sanitised HTML string (or null). The browser's HTML is
 * never trusted: every submission is rebuilt by the allowlist sanitiser
 * (lib/html-sanitize.ts) with the narrow policy below —
 *   p, br, strong / b, em / i, u, s, ul, ol, li, h3, h4, blockquote, code,
 *   a[href] (https / mailto only; rel="noopener noreferrer", new tab).
 * `div` becomes `p`, h1 / h2 → h3, h5 / h6 → h4, strike / del → s; every
 * other element is unwrapped (its text kept) and script-like elements are
 * removed with their content. Plain text sent by an API / workflow becomes
 * paragraphs (one per line).
 *
 * Beside the value the server stores `<key>_text`: the same content as plain
 * text (CSV, summaries, workflow conditions, e-mails).
 *
 * Config `rich_text`: { max_length?: characters of TEXT (default 20000,
 * at most 100000), toolbar?: 'basic' (bold, italic, underline, lists, link,
 * clear — default) | 'full' (adds strikethrough, headings, quote, code) }.
 *
 * Pure and isomorphic.
 */

import { escapeHtml, htmlToPlainText, looksLikeHtml, sanitizeHtml, type SanitizeOptions } from '@/lib/html-sanitize'
import { isPlainObject } from '@/lib/utils/guards'

export type RichTextToolbar = 'basic' | 'full'
export const RICH_TEXT_TOOLBARS: RichTextToolbar[] = ['basic', 'full']

export interface RichTextConfig {
  /** Longest text in characters (the words, not the markup). Default 20000, at most 100000. */
  max_length?: number
  /** basic (default) or full. */
  toolbar?: RichTextToolbar
  /** A colour button with these named colours (stored as <span data-color="teal">: the name, never a style). */
  colors?: ReadonlyArray<{ name: string; hex: string }>
  /** A table button (simple tables: rows of cells, the first row a header). */
  tables?: boolean
}

/** Markdown output options (richTextToMarkdown): for renderers with their own dialect. */
export interface RichTextMarkdownOptions {
  /** Backslash-escape Markdown characters in the text (default true; false keeps first_name as typed). */
  escape?: boolean
  /** Underline marker (e.g. "++" → ++text++); default none (underline is plain text). */
  underline?: string | null
  /** Colour markers: a template where the word name is the colour's name and … the text ("{name}…{/}" → {teal}text{/}, "<c name>…</c>"); default none. */
  color?: string | null
}

/** A sample palette for email markup — ready to use (any names / hex can be given). */
export const RICH_TEXT_SAMPLE_COLORS = [
  { name: 'teal', hex: '#2D5D60' }, { name: 'coral', hex: '#EA592A' }, { name: 'mustard', hex: '#E3A62A' }, { name: 'mint', hex: '#4DB6AC' }, { name: 'grey', hex: '#666666' },
] as const

export const RICH_TEXT_DEFAULT_MAX = 20_000
export const RICH_TEXT_MAX = 100_000
/** Markup allowed per character of text, on top of a fixed allowance (a hard cap on what is stored). */
const HTML_OVERHEAD = 8

/** The rich text allowlist: element → attributes. */
export const RICH_TEXT_TAGS: Readonly<Record<string, readonly string[]>> = {
  p: [], br: [], strong: [], b: [], em: [], i: [], u: [], s: [],
  ul: [], ol: [], li: [], h3: [], h4: [], blockquote: [], code: [],
  a: ['href'],
}
/** Fields with colours / tables (RichTextConfig colors, tables): a named colour (data-color, checked by the sanitiser) and simple tables. */
const COLOR_TAGS: Readonly<Record<string, readonly string[]>> = { span: ['data-color'] }
const TABLE_TAGS: Readonly<Record<string, readonly string[]>> = { table: [], thead: [], tbody: [], tr: [], th: [], td: [] }
export interface RichTextAllow { colors?: boolean; tables?: boolean }
/** What a config allows beyond the basic allowlist. */
export const richTextAllow = (c: { colors?: ReadonlyArray<unknown> | null; tables?: boolean | null } | null | undefined): RichTextAllow => ({ colors: !!c?.colors?.length, tables: !!c?.tables })

const policyFor = (allow: RichTextAllow = {}): SanitizeOptions => (!allow.colors && !allow.tables ? POLICY : { ...POLICY, tags: { ...RICH_TEXT_TAGS, ...(allow.colors ? COLOR_TAGS : {}), ...(allow.tables ? TABLE_TAGS : {}) } })

const POLICY: SanitizeOptions = {
  tags: RICH_TEXT_TAGS,
  hrefSchemes: ['https', 'mailto'],
  relativeLinks: false,
  rename: { div: 'p', h1: 'h3', h2: 'h3', h5: 'h4', h6: 'h4', strike: 's', del: 's', ins: 'u', pre: 'p' },
  closeParagraphBefore: new Set(['p', 'ul', 'ol', 'h3', 'h4', 'blockquote', 'table']),
}

const BLOCK_TAGS = new Set(['p', 'ul', 'ol', 'li', 'h3', 'h4', 'blockquote', 'table'])

/**
 * Sanitised HTML → every top-level run of text / inline markup in its own
 * paragraph ("intro<ul>…</ul>" → "<p>intro</p><ul>…</ul>"); blank runs
 * dropped. The input is the sanitiser's output: well-formed, allowlisted.
 */
function wrapTopLevelRuns(html: string): string {
  let out = ''
  let run = ''
  let depth = 0
  let inRun = false
  const flush = () => {
    if (run.replace(/<br>/g, '').replace(/&nbsp;/g, ' ').trim()) out += `<p>${run.trim()}</p>`
    run = ''
  }
  const re = /<(\/?)([a-z0-9]+)[^>]*>|[^<]+/g
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const token = m[0]
    const name = m[2]
    const closing = m[1] === '/'
    if (depth === 0) {
      if (name && BLOCK_TAGS.has(name) && !closing) { flush(); inRun = false; out += token; depth = 1; continue }
      run += token
      inRun = true
      if (name && !closing && name !== 'br') depth = 1
      continue
    }
    if (inRun) run += token
    else out += token
    if (name && name !== 'br') depth += closing ? -1 : 1
  }
  flush()
  return out
}

const BLOCK = /<(?:p|ul|ol|li|h3|h4|blockquote|table)[\s>]/

/** The key the plain-text copy is stored under. */
export function richTextTextKey(key: string): string {
  return `${key}_text`
}

export function normalizeRichTextConfig(raw: unknown): RichTextConfig {
  const out: RichTextConfig = {}
  if (!isPlainObject(raw)) return out
  const max = Number(raw.max_length)
  if (raw.max_length !== undefined && raw.max_length !== null && raw.max_length !== '' && Number.isFinite(max) && max > 0) {
    out.max_length = Math.min(Math.floor(max), RICH_TEXT_MAX)
  }
  if (raw.toolbar === 'full' || raw.toolbar === 'basic') out.toolbar = raw.toolbar
  return out
}

export function richTextMaxLength(config: RichTextConfig | undefined): number {
  return config?.max_length ?? RICH_TEXT_DEFAULT_MAX
}

/**
 * Untrusted input → the stored HTML ('' when there is no text). Plain text
 * (no markup) becomes one paragraph per line. Idempotent.
 */
export function sanitizeRichText(value: unknown, allow: RichTextAllow = {}): string {
  if (value === null || value === undefined) return ''
  const raw = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
  if (!raw.trim()) return ''
  const policy = policyFor(allow)
  let clean = looksLikeHtml(raw) ? sanitizeHtml(raw, policy).trim() : raw.split(/\r?\n/).map((line) => `<p>${escapeHtml(line) || '<br>'}</p>`).join('')
  // A colour span without a colour name: just its text.
  if (allow.colors) clean = clean.replace(/<span>([\s\S]*?)<\/span>/g, '$1')
  // Text with inline markup only ("Hi <b>there</b>", "a <b> c"): one paragraph per line, balanced again.
  if (!BLOCK.test(clean)) clean = sanitizeHtml(clean.split(/\r?\n/).map((line) => `<p>${line || '<br>'}</p>`).join(''), policy)
  // Loose text beside blocks (what contentEditable makes of a first line): its own paragraph.
  else clean = wrapTopLevelRuns(clean)
  clean = clean.replace(/<p><\/p>/g, '')
  return richTextPlainText(clean) ? clean : ''
}

/** The plain text of a rich text value (any input: sanitised first). */
export function richTextPlainText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return ''
  return htmlToPlainText(looksLikeHtml(value) ? sanitizeHtml(value, POLICY) : value)
}

/** Nothing written: no value, or markup without text ("<p><br></p>"). */
export function isBlankRichText(value: unknown): boolean {
  return !richTextPlainText(value)
}

/** A problem with a submitted value (the shape and the length of its text); null when fine. */
export function richTextValueError(field: { label: string; rich_text?: RichTextConfig }, value: unknown): string | null {
  if (typeof value !== 'string') return `${field.label} must be text`
  const max = richTextMaxLength(field.rich_text)
  if (value.length > max * HTML_OVERHEAD + 10_000) return `${field.label} is too long`
  const length = richTextPlainText(value).length
  if (length > max) return `${field.label} must be at most ${max} characters (now ${length})`
  return null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' }
const decodeEntities = (t: string) => t.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => ENTITIES[e.toLowerCase()] ?? (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : m))

/**
 * Rich text as Markdown (for APIs that take Markdown): the sanitised HTML's
 * paragraphs, line breaks, **bold**, _italic_, ~~strike~~, `code`, ### / ####
 * headings, > quotes, - / 1. lists (nested by two spaces) and [links](https://…).
 * Underline has no Markdown form and is kept as plain text. Pure.
 */
export function richTextToMarkdown(value: unknown, opts: RichTextMarkdownOptions = {}): string {
  const html = sanitizeRichText(value, { colors: true, tables: true })
  if (!html) return ''
  const escapeText = opts.escape !== false
  const [colorOpen, colorClose] = (() => { const t = opts.color ?? ''; const i = t.indexOf('…'); return i >= 0 ? [t.slice(0, i), t.slice(i + 1)] : t ? [t, ''] : ['', ''] })()
  const colors: Array<string | null> = []
  // Tables: cells collected per row, written as a pipe table (the first row the header).
  let table: string[][] | null = null
  let cell: string | null = null
  let out = ''
  const lists: Array<{ ordered: boolean; n: number }> = []
  const links: Array<string | null> = []
  const quotes: number[] = []
  const block = () => { if (out && !out.endsWith('\n\n')) out = out.replace(/\n?$/, '\n\n') }
  const re = /<(\/?)([a-z0-9]+)([^>]*)>|[^<]+/g
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (!m[2]) {
      const text = escapeText ? decodeEntities(m[0]).replace(/([\\`*_[\]#~|])/g, '\\$1') : decodeEntities(m[0])
      if (cell !== null) cell += text.replace(/\s+/g, ' ').replace(/\|/g, escapeText ? '|' : '/')
      else out += text
      continue
    }
    const closing = m[1] === '/'
    const tag = m[2]
    if (table && !['tr', 'td', 'th', 'thead', 'tbody', 'table'].includes(tag)) {
      // Inline markup inside a cell: kept as plain text.
      continue
    }
    switch (tag) {
      case 'u': if (opts.underline) out += opts.underline; break
      case 'span': {
        if (!closing) { const name = /data-color="([a-z][a-z0-9-]*)"/.exec(m[3])?.[1] ?? null; colors.push(name); if (name && colorOpen) out += colorOpen.replace(/\bname\b/, name) }
        else { const name = colors.pop(); if (name && colorOpen) out += colorClose }
        break
      }
      case 'table': if (!closing) { block(); table = [] } else if (table) {
        const rows = table.filter((r) => r.length)
        if (rows.length) {
          const width = Math.max(...rows.map((r) => r.length))
          const line = (r: string[]) => Array.from({ length: width }, (_, i) => (r[i] ?? '').trim()).join(' | ')
          out += [line(rows[0]), Array.from({ length: width }, () => '--').join(' | '), ...rows.slice(1).map(line)].join('\n') + '\n\n'
        }
        table = null
      } break
      case 'tr': if (table && !closing) table.push([]); break
      case 'td': case 'th': if (table) { if (!closing) cell = ''; else { table[table.length - 1]?.push(cell ?? ''); cell = null } } break
      case 'thead': case 'tbody': break
      case 'p': if (!lists.length) block(); break
      case 'br': out += '  \n'; break
      case 'strong': case 'b': out += '**'; break
      case 'em': case 'i': out += '_'; break
      case 's': out += '~~'; break
      case 'code': out += '`'; break
      case 'h3': case 'h4': if (closing) out += '\n\n'; else { block(); out += tag === 'h3' ? '### ' : '#### ' } break
      case 'blockquote':
        if (!closing) { block(); quotes.push(out.length) } else {
          const at = quotes.pop() ?? out.length
          const inner = out.slice(at).trim()
          out = out.slice(0, at) + inner.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') + '\n\n'
        }
        break
      case 'ul': case 'ol':
        if (!closing) { if (!lists.length) block(); lists.push({ ordered: tag === 'ol', n: 0 }) } else { lists.pop(); if (!lists.length) out += '\n\n' }
        break
      case 'li':
        if (!closing) { const l = lists[lists.length - 1]; if (out && !out.endsWith('\n')) out += '\n'; out += `${'  '.repeat(Math.max(0, lists.length - 1))}${l?.ordered ? `${++l.n}. ` : '- '}` }
        break
      case 'a':
        if (!closing) { const href = /href="([^"]*)"/.exec(m[3])?.[1] ?? null; links.push(href ? decodeEntities(href) : null); out += '[' } else { const href = links.pop(); out += href ? `](${href})` : ']' }
        break
      default: break
    }
  }
  return out.replace(/[ \t]+\n/g, (s) => (s.startsWith('  ') ? '  \n' : '\n')).replace(/\n{3,}/g, '\n\n').trim()
}
