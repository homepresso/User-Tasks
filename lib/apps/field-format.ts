import type { BadgeTone, CardField, ColumnFormat } from './schema'
import { DEFAULT_CURRENCY, formatCount, formatCurrency, formatPercent } from '@/lib/format/number'
import { formatAbsolute, formatDate, formatDateTime, formatRelative } from '@/lib/format/date'
import { validZone, zoneAbbreviation } from '@/lib/expression-functions'
import { htmlToText } from '@/lib/html-sanitize'

/**
 * How a record value shows in an app widget (pure, client-safe;
 * __tests__/apps-column-formats.test.ts): card view / Kanban fields, data
 * grid columns and record card fields share one set of formats — as written,
 * number, currency (the field's code, else the column's, else USD), percent
 * (0–100), date (a calendar day, never moved by a time zone) and a progress
 * bar (value of `max`, default 100). A value that isn't a number / date stays
 * as written; an empty one is "—".
 */

export function displayText(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (Array.isArray(v)) return v.map(displayText).filter(Boolean).join(', ') || null
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    const s = o.label ?? o.name ?? o.display_name ?? o.title ?? o.email ?? o.value
    return s === undefined ? null : String(s).slice(0, 500)
  }
  return String(v).slice(0, 500)
}

/** What a card needs to know about a data table column (its currency, when the column names one). */
export interface CardColumn { key: string; type?: string; currency?: unknown; control_options?: unknown }

/** A column's own currency: `currency` on the column, or its currency control's option. */
export function columnCurrency(col: CardColumn | undefined): string | null {
  const raw = col?.currency ?? (col?.control_options && typeof col.control_options === 'object' ? (col.control_options as Record<string, unknown>).currency : undefined)
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : ''
  return /^[A-Z]{3}$/.test(code) ? code : null
}

export const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string' || !/^\s*-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?\s*$/.test(v)) return null
  const n = Number(v.replace(/[,\s]/g, ''))
  return Number.isFinite(n) ? n : null
}

/** A card field's value formatted by its `format` (text, or a value that isn't a number / date, stays as written). */
export function formatCardField(f: CardField, raw: unknown, o: { column?: CardColumn; currency?: string | null; row?: Record<string, unknown> | null } = {}): FormattedField {
  const base = formatCardFieldValue(f, raw, o)
  if (!hasFieldExtras(f)) return base
  return { ...base, ...fieldExtras(f, raw, o, base) }
}

/** Does a format use a second line, an avatar, tone rules or an empty text? */
export function hasFieldExtras(f: Partial<Pick<CardField, 'secondary' | 'avatar' | 'tone_rules' | 'empty_text'>> | null | undefined): boolean {
  return !!f && (!!f.secondary || !!f.avatar || !!f.tone_rules?.length || !!f.empty_text)
}

/** The second line, avatar, rule tone and empty text of a formatted value. */
function fieldExtras(f: CardField, raw: unknown, o: { column?: CardColumn; currency?: string | null; row?: Record<string, unknown> | null }, base: FormattedField): Partial<FormattedField> {
  const row = o.row ?? null
  const out: Partial<FormattedField> = {}
  if (displayText(raw) === null && f.empty_text) { out.value = f.empty_text; out.empty = true }
  if (f.secondary && row) {
    const second = pickField(row, f.secondary)
    if (displayText(second) !== null) {
      const fmt = f.secondary_format ?? 'text'
      out.secondary = formatCardFieldValue({ key: f.secondary, format: fmt, currency: f.currency, decimals: f.decimals, minor_units: f.minor_units, time_zone: f.time_zone, time_zone_field: f.time_zone_field }, second, { ...o, column: undefined }).value
    }
  }
  if (f.avatar) {
    const url = f.avatar !== true && row ? displayText(pickField(row, f.avatar)) : null
    out.avatar = { url: url && /^https:\/\/[^\s"'<>]+$/i.test(url) ? url : null, initials: initialsOf(displayText(raw) ?? '') }
  }
  const tone = f.tone_rules?.length && row ? toneByRules(f.tone_rules, row) : null
  if (tone) {
    if (base.tone) out.tone = tone
    else out.tone_text = tone
  }
  return out
}

/** Up to two initials of a name or email ("Sam Lee" → "SL", "ana@x.io" → "A"). */
export function initialsOf(text: string): string {
  const name = text.includes('@') && !text.includes(' ') ? text.split('@')[0] : text
  const words = name.split(/[\s._-]+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
  return words.slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') || '?'
}

/** A condition group over a record (columns as paths: "filter.audience", "row.x" or "x"). */
export function conditionsHold(when: { match?: 'all' | 'any'; conditions: ReadonlyArray<{ column: string; operator: string; value?: string; value_column?: string }> }, record: Record<string, unknown>): boolean {
  const met = when.conditions.map((c) => conditionHolds(c, record))
  return when.match === 'any' ? met.some(Boolean) : met.every(Boolean)
}

/** A format's tone_rules over a row: the first rule whose conditions hold (columns "row.x" or "x"), else null. */
export function toneByRules(rules: NonNullable<CardField['tone_rules']>, row: Record<string, unknown>): BadgeTone | null {
  for (const r of rules) {
    const met = r.when.conditions.map((c) => conditionHolds(c, row))
    if (r.when.match === 'any' ? met.some(Boolean) : met.every(Boolean)) return r.tone
  }
  return null
}

/** A condition's right-hand side: another field of the row (value_column), or the value with {{row.x}} / {{x}} filled from the row. */
export function conditionRight(c: { value?: string; value_column?: string }, row: Record<string, unknown>): string {
  if (c.value_column) return displayText(pickField(row, c.value_column.replace(/^row\./, ''))) ?? ''
  const v = c.value ?? ''
  return v.includes('{{') ? v.replace(/\{\{\s*(?:row\.)?([\w.\-[\]]+)\s*\}\}/g, (_m, k: string) => displayText(pickField(row, k)) ?? '') : v
}

function conditionHolds(c: { column: string; operator: string; value?: string; value_column?: string }, row: Record<string, unknown>): boolean {
  const left = pickField(row, c.column.replace(/^row\./, ''))
  const blank = left === null || left === undefined || left === '' || (Array.isArray(left) && !left.length)
  if (c.operator === 'is_set') return !blank
  if (c.operator === 'is_not_set') return blank
  const right = conditionRight(c, row)
  const lt = displayText(left) ?? ''
  const ln = asNumber(left), rn = asNumber(right)
  const cmp = ln !== null && rn !== null ? ln - rn : lt.localeCompare(right, undefined, { sensitivity: 'base' })
  switch (c.operator) {
    case 'eq': return ln !== null && rn !== null ? ln === rn : lt.toLowerCase() === right.toLowerCase()
    case 'neq': return ln !== null && rn !== null ? ln !== rn : lt.toLowerCase() !== right.toLowerCase()
    // Ordering needs both sides (an empty other column never matches).
    case 'gt': return !blank && right !== '' && cmp > 0
    case 'gte': return !blank && right !== '' && cmp >= 0
    case 'lt': return !blank && right !== '' && cmp < 0
    case 'lte': return !blank && right !== '' && cmp <= 0
    case 'contains': return lt.toLowerCase().includes(right.toLowerCase())
    case 'starts_with': return lt.toLowerCase().startsWith(right.toLowerCase())
    case 'ends_with': return lt.toLowerCase().endsWith(right.toLowerCase())
    case 'in': return right.split(',').map((x) => x.trim().toLowerCase()).includes(lt.toLowerCase())
    default: return false
  }
}

function formatCardFieldValue(f: CardField, raw: unknown, o: { column?: CardColumn; currency?: string | null; row?: Record<string, unknown> | null } = {}): FormattedField {
  const text = displayText(raw)
  if (text === null) return { value: '—' }
  const fmt = f.format ?? 'text'
  if (fmt === 'text') return { value: labelFor(f.labels, raw, text) ?? text }
  // HTML in a grid / card: its text (record details render it in a sandboxed frame).
  if (fmt === 'html') return { value: htmlToText(typeof raw === 'string' ? raw : text).slice(0, 500) || '—' }
  if (fmt === 'date') {
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(raw) || Number.isNaN(Date.parse(raw))) return { value: text }
    // A date-only value is a calendar day: read it in UTC so no zone moves it.
    return { value: formatDate(raw.length === 10 ? `${raw}T00:00:00Z` : raw, { timeZone: 'UTC' }) }
  }
  if (fmt === 'datetime' || fmt === 'relative') {
    const d = timeOf(raw)
    if (!d) return { value: text }
    // The row's own zone (time_zone_field, e.g. a class's timeZone), else the format's, else the viewer's.
    const rowZone = f.time_zone_field && o.row ? validZone(pickField(o.row, f.time_zone_field)) : null
    const tz = rowZone ?? f.time_zone ?? null
    const zone = tz ? { timeZone: tz } : {}
    const label = tz && (f.show_zone ?? !!f.time_zone_field) ? ` ${zoneAbbreviation(tz, d)}` : ''
    try {
      return fmt === 'datetime' ? { value: `${formatDateTime(d, zone)}${label}`, title: `${formatAbsolute(d, zone)}${tz ? ` (${tz})` : ''}` } : { value: formatRelative(d, zone), title: `${formatAbsolute(d, zone)}${tz ? ` (${tz})` : ''}` }
    } catch { return { value: formatDateTime(d) } }
  }
  if (fmt === 'badge') return { value: labelFor(f.labels, raw, text) ?? text, tone: badgeTone(text, f.tones), ...(f.icons ? { icon: valueIn(f.icons, text) ?? undefined } : {}) }
  if (fmt === 'boolean') {
    // Yes / No with icons (true, "true", "yes", 1 → yes); labels, tones and icons override per value.
    const yes = raw === true || raw === 1 || /^(true|yes|y|1|on)$/i.test(String(raw).trim())
    const key = yes ? 'true' : 'false'
    return { value: (f.labels ? valueIn(f.labels, key) ?? valueIn(f.labels, text) : null) ?? (yes ? 'Yes' : 'No'), tone: (f.tones ? valueIn(f.tones, key) : null) ?? (yes ? 'success' : 'neutral'), icon: (f.icons ? valueIn(f.icons, key) : null) ?? (yes ? 'Check' : 'X') }
  }
  const n0 = asNumber(raw)
  if (n0 === null) return { value: text }
  // Minor units (cents): 1999 → 19.99, for number and currency.
  const n = f.minor_units && (fmt === 'currency' || fmt === 'number') ? n0 / 100 : n0
  const digits = f.decimals
  switch (fmt) {
    case 'number': return { value: formatCount(n, { maxFractionDigits: digits ?? 2 }) }
    case 'currency': {
      const code = f.currency ?? columnCurrency(o.column) ?? o.currency ?? DEFAULT_CURRENCY
      return { value: formatCurrency(n, code, digits !== undefined ? { maxFractionDigits: digits } : {}) }
    }
    case 'percent': return { value: digits !== undefined ? `${formatCount(n, { maxFractionDigits: digits })}%` : formatPercent(n, { fromPercent: true }) }
    case 'progress': {
      const ratio = n / (f.max ?? 100)
      return { value: formatPercent(ratio), progress: Math.max(0, Math.min(1, ratio)) }
    }
    default: return { value: text }
  }
}

/** A field of a row by key or dotted path. */
function pickField(row: Record<string, unknown>, key: string): unknown {
  if (key in row) return row[key]
  let v: unknown = row
  for (const part of key.split('.')) { if (v === null || typeof v !== 'object') return undefined; v = (v as Record<string, unknown>)[part] }
  return v
}

/**
 * A formatted value: the text, a progress ratio (progress), the full time
 * (datetime / relative: a tooltip), a tone and icon (badge); empty (the
 * format's empty_text is shown), a second line, an avatar and a text colour
 * from tone_rules.
 */
export interface FormattedField { value: string; progress?: number; title?: string; tone?: BadgeTone; icon?: string; empty?: boolean; secondary?: string; avatar?: { url: string | null; initials: string }; tone_text?: BadgeTone }

/** A time value: ISO text, epoch ms / s, a Firestore timestamp ({ seconds } / { _seconds }) — else null. */
export function timeOf(raw: unknown): Date | null {
  let d: Date | null = null
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)) d = new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw)
  else if (typeof raw === 'number' && raw > 0) d = new Date(raw < 1e11 ? raw * 1000 : raw)
  else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    const s = typeof o.seconds === 'number' ? o.seconds : typeof o._seconds === 'number' ? o._seconds : typeof o.$timestamp === 'string' ? Date.parse(o.$timestamp) / 1000 : null
    if (s !== null) d = new Date(s * 1000)
  }
  return d && !Number.isNaN(d.getTime()) ? d : null
}

/** A value's display label: by its raw form (true, 42) first, then as shown. */
function labelFor(labels: Readonly<Record<string, string>> | undefined, raw: unknown, text: string): string | null {
  if (!labels) return null
  return (raw !== null && raw !== undefined && typeof raw !== 'object' ? valueIn(labels, String(raw)) : null) ?? valueIn(labels, text)
}

const valueIn = <T>(map: Readonly<Record<string, T>>, value: string): T | null => {
  const want = value.toLowerCase()
  for (const [k, v] of Object.entries(map)) if (k.toLowerCase() === want) return v
  return null
}

/** A badge's tone: the designer's map (case-insensitive), else by status word (done = success, active = info, waiting = warning, bad = danger), else neutral. */
export function badgeTone(value: string, tones?: Readonly<Record<string, BadgeTone>> | null): BadgeTone {
  const own = tones ? valueIn(tones, value) : null
  if (own) return own
  const word = value.toLowerCase().replace(/[\s-]+/g, '_')
  if (/^(resolved|closed|done|completed|complete|success|active|paid|approved|on_track)$/.test(word)) return 'success'
  if (/^(open|new|in_progress|running|pending|sent)$/.test(word)) return 'info'
  if (/^(waiting|blocked|on_hold|paused|at_risk|warning|high|medium)$/.test(word)) return 'warning'
  if (/^(failed|cancelled|canceled|rejected|breached|urgent|critical|overdue|error|disabled)$/.test(word)) return 'danger'
  return 'neutral'
}

/** A data grid / record card value through its column format (none, or "text": null — the widget shows it as written). */
export function formatColumnValue(key: string, raw: unknown, format: ColumnFormat | null | undefined, column?: CardColumn, row?: Record<string, unknown> | null): FormattedField | null {
  if (!format || ((!format.format || format.format === 'text') && !format.labels && !hasFieldExtras(format))) return null
  const { label: _l, width: _w, ...rest } = format
  void _l; void _w
  return formatCardField({ key, ...rest }, raw, { column, row })
}
