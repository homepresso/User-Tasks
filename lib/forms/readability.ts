/**
 * Form readability (pure, client-safe): can a designer user — and the people
 * filling the form — follow it? Used by
 *
 *  - forms_create / forms_update (MCP, the Agent): a form sent without a
 *    layout, or with a flat one (every field on its own full-width row, no
 *    sections or pages) and many fields, gets `suggestFormLayout` — short
 *    fields two to a row, long ones full width, fields that share a key
 *    prefix (applicant_name, applicant_email…) grouped into titled sections;
 *    the result carries `readability` tips;
 *  - the form designer's Checks tab ("Readability", with an "Arrange fields"
 *    fix that applies the same layout).
 *
 * The suggestion never reorders fields and never touches a layout someone
 * arranged (more than one cell in a row, sections or pages).
 */

import { sectionKeyFromTitle } from './sections'
import type { FormCell, FormLayout, FormRow, FormSection } from './layout'
import type { ReadabilityCheck } from '@/lib/workflow-readability'

type Field = { key?: unknown; label?: unknown; type?: unknown; help_text?: unknown; placeholder?: unknown; description?: unknown; button?: { label?: unknown } | null }

/** A form with more fields than this and a flat layout gets the suggested layout. */
export const FLAT_FORM_FIELDS = 10

/** Fields that show content (no input label needed). */
const DISPLAY = new Set(['label', 'heading', 'divider', 'image', 'display_image', 'html', 'spacer'])
/** Fields that need the whole row. */
const WIDE = new Set(['textarea', 'rich_text', 'text_list', 'address', 'attachments', 'data_table', 'list', 'repeating_section', 'label', 'heading', 'divider', 'image', 'display_image', 'signature', 'matrix', 'likert', 'ranking', 'image_choice', 'html', 'nps', 'multi_choice'])
/** Fields a person may need help with. */
const COMPLEX = new Set(['lookup', 'data_table', 'list', 'repeating_section', 'attachments', 'signature', 'user', 'matrix', 'ranking'])
/** Key prefixes that are not a group ("is_", "date_"…). */
const NOT_A_GROUP = new Set(['is', 'has', 'can', 'date', 'total', 'num', 'no', 'first', 'last', 'full', 'other', 'start', 'end', 'due', 'new', 'old', 'my', 'the', 'a', 'min', 'max', 'how', 'what', 'when', 'why', 'any', 'additional', 'extra', 'more'])

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const typeOf = (f: Field) => str(f.type) || 'text'
const keyOf = (f: Field) => str(f.key)

/** Every field on its own full-width row (or no grid at all), one page, no sections. */
export function isFlatFormLayout(layout: unknown): boolean {
  if (layout == null) return true
  if (typeof layout !== 'object') return true
  const l = layout as Partial<FormLayout>
  if (l.mode === 'steps' || l.mode === 'tabs' || (Array.isArray(l.pages) && l.pages.length)) return false
  if (Array.isArray(l.sections) && l.sections.length) return false
  if (!Array.isArray(l.rows)) return true
  return l.rows.every((r) => !r || !Array.isArray(r.cells) || r.cells.length <= 1) && !l.rows.some((r) => r?.section)
}

const title = (prefix: string) => prefix.charAt(0).toUpperCase() + prefix.slice(1).replace(/_/g, ' ')

/** Consecutive fields sharing a key prefix (≥ 2), as groups; null when grouping would not help. */
function groupsOf(fields: Field[]): Array<{ title: string | null; fields: Field[] }> | null {
  const prefix = (f: Field) => {
    const k = keyOf(f)
    const p = k.includes('_') ? k.split('_')[0].toLowerCase() : ''
    return p && !NOT_A_GROUP.has(p) && p.length > 2 ? p : ''
  }
  const runs: Array<{ p: string; fields: Field[] }> = []
  for (const f of fields) {
    const p = prefix(f)
    const last = runs[runs.length - 1]
    if (last && p && last.p === p) last.fields.push(f)
    else runs.push({ p, fields: [f] })
  }
  const groups = runs.filter((r) => r.p && r.fields.length >= 2)
  const grouped = groups.reduce((s, g) => s + g.fields.length, 0)
  const distinct = new Set(groups.map((g) => g.p))
  if (groups.length < 2 || distinct.size !== groups.length || grouped < fields.length / 2) return null
  // Ungrouped runs between groups stay outside sections.
  const out: Array<{ title: string | null; fields: Field[] }> = []
  for (const r of runs) {
    const titled = r.p && r.fields.length >= 2
    const last = out[out.length - 1]
    if (!titled && last && last.title === null) last.fields.push(...r.fields)
    else out.push({ title: titled ? title(r.p) : null, fields: [...r.fields] })
  }
  return out
}

/** Short fields two to a row (a lone short field full width), wide fields on their own row. */
function packRows(fields: Field[], section?: string): FormRow[] {
  const rows: FormRow[] = []
  let pending: FormCell[] = []
  const tag = section ? { section } : {}
  const flush = () => {
    if (pending.length === 2) rows.push({ columns: 2, cells: pending, ...tag })
    else if (pending.length === 1) rows.push({ columns: 1, cells: pending, ...tag })
    pending = []
  }
  for (const f of fields) {
    const key = keyOf(f)
    if (!key) continue
    if (WIDE.has(typeOf(f))) { flush(); rows.push({ columns: 1, cells: [{ field_key: key, span: 1 }], ...tag }); continue }
    pending.push({ field_key: key, span: 1 })
    if (pending.length === 2) flush()
  }
  flush()
  return rows
}

/**
 * A readable default layout for a flat form (see the header), keeping the
 * layout's other settings (rules, state, params…). Null when the form is
 * small, already arranged, or the suggestion would change nothing.
 */
export function suggestFormLayout(rawFields: unknown, layout?: unknown, opts: { minFields?: number } = {}): FormLayout | null {
  const fields = (Array.isArray(rawFields) ? rawFields : []).filter((f): f is Field => !!f && typeof f === 'object' && !!keyOf(f as Field))
  if (fields.length <= (opts.minFields ?? FLAT_FORM_FIELDS) || !isFlatFormLayout(layout)) return null
  const extras = layout && typeof layout === 'object' ? { ...(layout as Record<string, unknown>) } : {}
  delete extras.rows
  delete extras.sections
  const hasHeadings = fields.some((f) => typeOf(f) === 'heading')
  const groups = hasHeadings ? null : groupsOf(fields)
  const rows: FormRow[] = []
  const sections: FormSection[] = []
  if (groups) {
    const taken = fields.map(keyOf)
    for (const g of groups) {
      if (!g.title) { rows.push(...packRows(g.fields)); continue }
      const key = sectionKeyFromTitle(g.title, [...taken, ...sections.map((s) => s.key)])
      sections.push({ key, title: g.title })
      rows.push(...packRows(g.fields, key))
    }
  } else rows.push(...packRows(fields))
  if (rows.every((r) => r.cells.length === 1) && !sections.length) return null
  return { ...(extras as Partial<FormLayout>), rows, ...(sections.length ? { sections } : {}) } as FormLayout
}

/* ── Checks ───────────────────────────────────────────────────────── */

export type FormReadabilityCode = 'missing_label' | 'generic_label' | 'flat_layout' | 'no_sections' | 'missing_help' | 'placeholder_button' | 'no_description'

export interface FormReadabilityCheck extends ReadabilityCheck {
  code: FormReadabilityCode
  field_key?: string
  button_id?: string
  fix?: 'arrange'
}

const GENERIC_LABEL = /^(field|question|input|text|untitled|new field|new question|label|value|item|enter text|textbox|text box)\s*\d*$/i
const PLACEHOLDER_BUTTON = /^(button|new button|click|click here|click me|ok|untitled|action)\s*\d*$/i

export function formReadabilityChecks(form: { fields: unknown; layout?: unknown; buttons?: unknown; description?: string | null; checkDescription?: boolean }): FormReadabilityCheck[] {
  const out: FormReadabilityCheck[] = []
  const fields = (Array.isArray(form.fields) ? form.fields : []).filter((f): f is Field => !!f && typeof f === 'object')
  const inputs = fields.filter((f) => !DISPLAY.has(typeOf(f)) && typeOf(f) !== 'button')
  const quote = (s: string) => `“${s}”`
  const upd = (key: string, what: string) => `forms_patch ops: [{ op: "update_field", key: "${key}", set: { ${what} } }]`

  if (form.checkDescription && !str(form.description) && fields.length) out.push({ code: 'no_description', severity: 'info', message: 'The form has no description — say what it is for (it shows in the forms list and to the Agent).', hint: 'forms_update { description }' })

  for (const f of inputs) {
    const key = keyOf(f)
    const label = str(f.label)
    if (!label) out.push({ code: 'missing_label', severity: 'warning', field_key: key, message: `Field ${quote(key || '(no key)')} has no label — people see an unnamed input.`, hint: upd(key, 'label') })
    else if (GENERIC_LABEL.test(label) || (label === key && /_/.test(key))) out.push({ code: 'generic_label', severity: 'warning', field_key: key, message: `${quote(label)} does not say what to enter — use a question or a name (“Purchase amount”).`, hint: upd(key, 'label') })
    if (COMPLEX.has(typeOf(f)) && !str(f.help_text) && !str(f.placeholder) && !str(f.description)) out.push({ code: 'missing_help', severity: 'info', field_key: key, message: `${quote(label || key)} (${typeOf(f).replace(/_/g, ' ')}) has no help text — a line on what to pick or upload helps people.`, hint: upd(key, 'help_text') })
  }
  for (const f of fields.filter((x) => typeOf(x) === 'button')) {
    const label = str(f.button?.label) || str(f.label)
    if (!label || PLACEHOLDER_BUTTON.test(label)) out.push({ code: 'placeholder_button', severity: 'warning', field_key: keyOf(f), message: `Button ${quote(label || '(empty)')} — name it after what it does (“Add item”).`, hint: upd(keyOf(f), 'label') })
  }
  for (const b of Array.isArray(form.buttons) ? form.buttons : []) {
    if (!b || typeof b !== 'object') continue
    const label = str((b as { label?: unknown }).label)
    const id = str((b as { id?: unknown }).id)
    if (!label || PLACEHOLDER_BUTTON.test(label)) out.push({ code: 'placeholder_button', severity: 'warning', button_id: id, message: `Button bar: ${quote(label || '(empty)')} — say what it does (“Submit request”, “Approve”).`, hint: `forms_patch ops: [{ op: "update_button", id: "${id}", set: { label } }]` })
  }

  const suggestion = suggestFormLayout(fields, form.layout)
  if (inputs.length > FLAT_FORM_FIELDS && isFlatFormLayout(form.layout)) {
    out.push({ code: 'flat_layout', severity: 'warning', ...(suggestion ? { fix: 'arrange' as const } : {}), message: `${inputs.length} fields, each on its own row — put short fields side by side${suggestion?.sections?.length ? ' and group them into sections' : ''} so the form is quicker to read.`, hint: 'forms_patch ops: [{ op: "set_columns", columns: 2, section }] / [{ op: "add_section", title, field_keys }] (or forms_update with layout omitted: the server arranges a flat form)' })
  }
  const l = (form.layout ?? {}) as Partial<FormLayout>
  const paged = l.mode === 'steps' || l.mode === 'tabs'
  if (inputs.length > 12 && !paged && !(l.sections?.length) && !fields.some((f) => typeOf(f) === 'heading')) {
    out.push({ code: 'no_sections', severity: 'info', ...(suggestion?.sections?.length ? { fix: 'arrange' as const } : {}), message: `${inputs.length} fields and no sections or headings — group related fields under a title (“Applicant”, “Payment”).`, hint: 'forms_patch ops: [{ op: "add_section", title, field_keys }]' })
  }
  return out.slice(0, 40)
}
