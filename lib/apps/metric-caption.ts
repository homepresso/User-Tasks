import { z } from 'zod'
import { formatCount, formatCurrency, formatPercent } from '@/lib/format/number'

/**
 * A metric / KPI tile's caption line and alert accent (pure, client-safe;
 * __tests__/apps-metric-caption.test.ts).
 *
 *  - caption: text with tokens — {{value}} (the tile's number as shown),
 *    {{value.<path>}} (a field of the reference record the number comes
 *    from: the object at results_path, else the first row), {{count}} (rows
 *    read), {{sum.<field>}} / {{avg.<field>}} over the rows; each optionally
 *    |number, |currency, |percent (0–100) or |integer.
 *  - caption_when: the first rule whose condition holds over the record
 *    ({{value.<path>}} paths; field "value" = the tile's number) replaces
 *    the caption, with an optional tone.
 *  - alert: when the tile's number meets { op, value } the tile takes
 *    this accent (number, icon swatch, border).
 *
 * The server sends only the values the tokens and conditions name
 * (captionInputs); the browser formats them (renderCaption).
 */

export const CAPTION_OPS = ['==', '!=', '>', '>=', '<', '<=', 'is_set', 'is_not_set'] as const
export const ALERT_ACCENTS = ['blue', 'violet', 'teal', 'amber', 'rose', 'green'] as const
const path = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9_$.[\]-]+$/, 'A field path')
const condition = z.object({ field: path, op: z.enum(CAPTION_OPS).default('=='), value: z.union([z.string().max(200), z.number(), z.boolean()]).nullable().optional() }).strict()

export const metricCaptionShape = {
  /** A line under the number: text with {{value}}, {{value.<path>|currency}}, {{count}}, {{sum.<field>}}, {{avg.<field>}}. */
  caption: z.string().trim().max(300).nullable().optional(),
  /** Replaces the caption when its condition holds (first match wins). */
  caption_when: z.array(z.object({ if: condition, text: z.string().trim().max(300), tone: z.enum(['neutral', 'success', 'warning', 'danger', 'info']).optional() }).strict()).max(6).optional(),
  /** The tile's accent when its number meets this condition (e.g. > 0 → rose). */
  alert: z.object({ op: z.enum(['==', '!=', '>', '>=', '<', '<=']).default('>'), value: z.number(), accent: z.enum(ALERT_ACCENTS).default('rose') }).strict().nullable().optional(),
}

export type CaptionConfig = { caption?: string | null; caption_when?: Array<{ if: { field: string; op?: string; value?: string | number | boolean | null }; text: string; tone?: string }>; alert?: { op?: string; value: number; accent?: string } | null }
export interface CaptionInputs { values: Record<string, unknown>; count: number | null; sums: Record<string, number | null>; avgs: Record<string, number | null> }

/** {{value.<path>|count}} (or {{value.<path>.length}}): how many items a list in the record has. */
const TOKEN = /\{\{\s*(value|count|sum|avg)(?:\.([A-Za-z0-9_$.[\]-]{1,120}))?\s*(?:\|\s*(number|currency|percent|integer|count)\s*)?\}\}/g

/** A list's length path ("hosts" → "hosts.length"). */
const lengthPath = (p: string) => (p.endsWith('.length') ? p : `${p}.length`)

/** The record paths and row fields the caption and its rules read. */
export function captionPaths(c: CaptionConfig): { values: string[]; sums: string[]; avgs: string[]; count: boolean } {
  const values = new Set<string>(), sums = new Set<string>(), avgs = new Set<string>()
  let count = false
  const scan = (text: string | null | undefined) => {
    for (const m of (text ?? '').matchAll(TOKEN)) {
      if (m[1] === 'value' && m[2]) values.add(m[3] === 'count' ? lengthPath(m[2]) : m[2])
      if (m[1] === 'sum' && m[2]) sums.add(m[2])
      if (m[1] === 'avg' && m[2]) avgs.add(m[2])
      if (m[1] === 'count') count = true
    }
  }
  scan(c.caption)
  for (const r of c.caption_when ?? []) { scan(r.text); if (r.if.field !== 'value') values.add(r.if.field.replace(/^value\./, '')) }
  return { values: [...values].slice(0, 20), sums: [...sums].slice(0, 10), avgs: [...avgs].slice(0, 10), count }
}

export const hasCaption = (c: CaptionConfig) => !!c.caption || !!c.caption_when?.length

const pick = (r: unknown, p: string): unknown => p.replace(/\[(\d+)\]/g, '.$1').split('.').reduce((v: any, k) => (v == null || k === '__proto__' || k === 'constructor' ? undefined : v[k]), r)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null)
const scalar = (v: unknown) => (v === null || v === undefined || typeof v === 'object' ? (v && typeof v === 'object' ? JSON.stringify(v).slice(0, 200) : null) : typeof v === 'string' ? v.slice(0, 200) : v)

/** Server side: the named values of the record and aggregates over the rows (nothing else is sent). */
export function captionInputs(c: CaptionConfig, record: Record<string, unknown> | null, rows: ReadonlyArray<Record<string, unknown>> | null): CaptionInputs | null {
  if (!hasCaption(c)) return null
  const p = captionPaths(c)
  const agg = (field: string, how: 'sum' | 'avg') => {
    const list = (rows ?? []).map((r) => num(pick(r, field))).filter((n): n is number => n !== null)
    if (!list.length) return how === 'sum' ? (rows ? 0 : null) : null
    const s = list.reduce((a, b) => a + b, 0)
    return how === 'sum' ? s : s / list.length
  }
  return {
    values: Object.fromEntries(p.values.map((k) => [k, record ? scalar(pick(record, k)) : null])),
    count: p.count && rows ? rows.length : null,
    sums: Object.fromEntries(p.sums.map((f) => [f, agg(f, 'sum')])),
    avgs: Object.fromEntries(p.avgs.map((f) => [f, agg(f, 'avg')])),
  }
}

function holds(left: unknown, op: string, right: unknown): boolean {
  const blank = left === null || left === undefined || left === ''
  if (op === 'is_set') return !blank
  if (op === 'is_not_set') return blank
  const ln = num(left), rn = num(right)
  if (ln !== null && rn !== null) return op === '==' ? ln === rn : op === '!=' ? ln !== rn : op === '>' ? ln > rn : op === '>=' ? ln >= rn : op === '<' ? ln < rn : ln <= rn
  const ls = String(left ?? '').toLowerCase(), rs = String(right ?? '').toLowerCase()
  return op === '==' ? ls === rs : op === '!=' ? ls !== rs : false
}

/** Browser side: the caption text and tone, formatted with the tile's currency; null when there is none. */
export function renderCaption(c: CaptionConfig, inputs: CaptionInputs | null | undefined, value: number | null, o: { currency?: string; format?: string } = {}): { text: string; tone: string | null } | null {
  if (!hasCaption(c)) return null
  const vals = inputs?.values ?? {}
  const rule = (c.caption_when ?? []).find((r) => holds(r.if.field === 'value' ? value : vals[r.if.field.replace(/^value\./, '')], r.if.op ?? '==', r.if.value))
  const text = rule ? rule.text : c.caption ?? ''
  const show = (v: unknown, f: string | undefined) => {
    if (v === null || v === undefined || v === '') return '—'
    const n = num(v)
    if (n === null || !f) return typeof v === 'number' ? formatCount(v, { maxFractionDigits: 2 }) : String(v)
    if (f === 'currency') return formatCurrency(n, o.currency ?? 'USD')
    if (f === 'percent') return formatPercent(n, { fromPercent: true })
    if (f === 'integer') return formatCount(Math.round(n))
    return formatCount(n, { maxFractionDigits: 2 })
  }
  const out = text.replace(TOKEN, (_m, kind: string, p: string | undefined, f: string | undefined) => {
    if (kind === 'value' && p && f === 'count') return show(vals[lengthPath(p)] ?? 0, 'integer')
    if (kind === 'value') return p ? show(vals[p], p.endsWith('.length') ? f ?? 'integer' : f) : show(value, f ?? (o.format && o.format !== 'number' ? o.format : undefined))
    if (kind === 'count') return show(inputs?.count ?? null, f ?? 'integer')
    if (kind === 'sum') return show(p ? inputs?.sums[p] : null, f)
    return show(p ? inputs?.avgs[p] : null, f)
  }).trim()
  return out ? { text: out, tone: rule?.tone ?? null } : null
}

/** The alert accent when the tile's number meets the condition, else null. */
export function alertAccent(alert: CaptionConfig['alert'], value: number | null): string | null {
  if (!alert || value === null) return null
  return holds(value, alert.op ?? '>', alert.value) ? alert.accent ?? 'rose' : null
}
