import { richTextPlainText } from '@/lib/forms/rich-text'
import { conditionsHold } from './field-format'
/**
 * A prompt dialog's values (pure, client-safe; __tests__/apps-prompt-kinds.test.ts):
 * every value is text — toggle "true" / "false", multi-select and multiple
 * pickers comma-joined, a list (row editor) as a JSON array of row objects.
 */

type FieldLike = { name: string; kind?: string; required?: boolean; columns?: Array<{ name: string }> }

/** A list field's rows from its JSON value (bad JSON: no rows). */
export function listRows(value: string): Array<Record<string, string>> {
  try {
    const v = JSON.parse(value || '[]')
    return Array.isArray(v) ? v.filter((r) => r && typeof r === 'object' && !Array.isArray(r)).map((r) => Object.fromEntries(Object.entries(r).map(([k, x]) => [k, x === null || x === undefined ? '' : String(x)]))) : []
  } catch { return [] }
}

export type ListColumn = { name: string; kind?: string }

/** One cell typed by its column: number → a number (empty: null), toggle → true / false, date → "YYYY-MM-DD", text / select → text. */
export function typedCell(kind: string | undefined, v: unknown): string | number | boolean | null {
  if (kind === 'number') {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    const t = String(v ?? '').trim()
    if (!t) return null
    const n = Number(t.replace(/,/g, ''))
    return Number.isFinite(n) ? n : null
  }
  if (kind === 'toggle') return v === true || /^(true|yes|1|on)$/i.test(String(v ?? '').trim())
  if (kind === 'date') { const t = String(v ?? '').trim(); return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : t || null }
  return v === null || v === undefined ? '' : String(v)
}

/** Rows typed by the field's columns (keys not in columns kept as text). */
export function typedListRows(rows: ReadonlyArray<Record<string, unknown>>, columns?: readonly ListColumn[] | null): Array<Record<string, string | number | boolean | null>> {
  const kinds = new Map((columns ?? []).map((c) => [c.name, c.kind ?? 'text']))
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typedCell(kinds.get(k) ?? 'text', v)])))
}

/** Rows as the field's value: blank rows dropped, cells typed by column (numbers, true / false, dates), JSON. */
export function serialiseList(rows: ReadonlyArray<Record<string, string>>, columns?: readonly ListColumn[] | null): string {
  const kept = rows.filter((r) => Object.values(r).some((v) => v !== '' && v !== 'false'))
  return JSON.stringify(columns?.length ? typedListRows(kept, columns) : kept)
}

/** A list value (JSON text) re-typed by its columns — the server's copy of the client's typing; bad JSON stays as it is. */
export function retypeListValue(json: string, columns?: readonly ListColumn[] | null): string {
  if (!columns?.length) return json
  try {
    const v = JSON.parse(json)
    if (!Array.isArray(v)) return json
    return JSON.stringify(typedListRows(v.filter((r) => r && typeof r === 'object' && !Array.isArray(r)), columns))
  } catch { return json }
}

/**
 * An address field (kind "address") whose designer turned manual entry off:
 * a value that isn't the formatted text of the picked address
 * (`<name>_address`, JSON) counts as missing.
 */
export function unpickedAddressFields(fields: readonly (FieldLike & { address?: { allow_manual?: boolean } | null })[], values: Record<string, string>): FieldLike[] {
  return fields.filter((f) => {
    if (f.kind !== 'address' || f.address?.allow_manual !== false) return false
    const text = String(values[f.name] ?? '').trim()
    if (!text) return false
    try { return JSON.parse(values[`${f.name}_address`] || 'null')?.formatted?.trim() !== text } catch { return true }
  })
}

/** Required fields without a value (a toggle always has one; a list needs a row). */
export function missingPromptFields(fields: readonly FieldLike[], values: Record<string, string>): FieldLike[] {
  return fields.filter((f) => {
    if (!f.required || f.kind === 'toggle') return false
    const v = String(values[f.name] ?? '').trim()
    if (f.kind === 'list') return listRows(v).length === 0
    return !v
  })
}

/** Fields whose value is longer than their max_length (characters, as people count them). */
export function overLimitPromptFields(fields: ReadonlyArray<{ name: string; max_length?: number; kind?: string; output?: string }>, values: Record<string, string>): string[] {
  return fields.filter((f) => typeof f.max_length === 'number' && promptTextLength(f, values[f.name]) > f.max_length).map((f) => f.name)
}

/** A value's length as people count it: characters; rich text (HTML) its text, not the markup. */
export function promptTextLength(f: { kind?: string; output?: string }, value: unknown): number {
  const v = String(value ?? '')
  return [...(f.kind === 'rich_text' && f.output !== 'markdown' ? richTextPlainText(v) : v)].length
}

/**
 * A prompt's fields grouped by its sections: each section's named fields in
 * the section's order, then the fields no section names (an untitled last
 * group). No sections: one untitled group of every field.
 */
export function promptGroups<F extends { name: string }>(fields: readonly F[], sections?: ReadonlyArray<{ title: string; description?: string | null; fields: readonly string[] }> | null): Array<{ title: string | null; description: string | null; fields: F[] }> {
  if (!sections?.length) return [{ title: null, description: null, fields: [...fields] }]
  const byName = new Map(fields.map((f) => [f.name, f]))
  const used = new Set<string>()
  const groups = sections.map((s) => ({ title: s.title, description: s.description ?? null, fields: s.fields.flatMap((n) => { const f = byName.get(n); if (!f || used.has(n)) return []; used.add(n); return [f] }) })).filter((g) => g.fields.length)
  const rest = fields.filter((f) => !used.has(f.name))
  return rest.length ? [...groups, { title: null, description: null, fields: rest }] : groups
}

/** A select option's label: option_labels (case-insensitive), else the value. */
export function optionLabel(labels: Readonly<Record<string, string>> | null | undefined, value: string): string {
  if (!labels) return value
  if (labels[value]) return labels[value]
  const want = value.toLowerCase()
  for (const [k, v] of Object.entries(labels)) if (k.toLowerCase() === want) return v
  return value
}

/** Inserts a token into a text at the selection (start..end); returns the new text and caret. */
export function insertToken(text: string, token: string, start: number, end: number): { text: string; caret: number } {
  const a = Math.max(0, Math.min(start, text.length)), b = Math.max(a, Math.min(end, text.length))
  return { text: text.slice(0, a) + token + text.slice(b), caret: a + token.length }
}

type FieldCondition = { match?: 'all' | 'any'; conditions: ReadonlyArray<{ column: string; operator: string; value?: string }> } | null | undefined

/** The prompt's values as a condition record: "prompt.type" and "type" both read the field. */
const promptRecord = (values: Record<string, string>) => ({ ...values, prompt: values })

/** Is this prompt field shown (its show_if over the other fields; none = always)? */
export function promptFieldShown(f: { show_if?: FieldCondition }, values: Record<string, string>): boolean {
  return !f.show_if?.conditions?.length || conditionsHold(f.show_if as never, promptRecord(values))
}

/** Is this prompt field read-only now (its disable_if)? */
export function promptFieldDisabled(f: { disable_if?: FieldCondition }, values: Record<string, string>): boolean {
  return !!f.disable_if?.conditions?.length && conditionsHold(f.disable_if as never, promptRecord(values))
}

/** The fields shown now. */
export function visiblePromptFields<T extends { name: string; show_if?: FieldCondition }>(fields: readonly T[], values: Record<string, string>): T[] {
  return fields.filter((f) => promptFieldShown(f, values))
}

/** The values sent: hidden fields (and their _kept / _files companions) left out. */
export function sentPromptValues(fields: ReadonlyArray<{ name: string; show_if?: FieldCondition }>, values: Record<string, string>): Record<string, string> {
  const hidden = new Set(fields.filter((f) => !promptFieldShown(f, values)).map((f) => f.name))
  if (!hidden.size) return values
  return Object.fromEntries(Object.entries(values).filter(([k]) => !hidden.has(k) && !hidden.has(k.replace(/_(kept|files)$/, ''))))
}

