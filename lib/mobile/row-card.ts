/**
 * Data table rows as cards on a phone (components/data/mobile-data.tsx).
 * Pure, so the choices are testable.
 *
 * The card follows the table's list-view configuration (the grid view the
 * person has open: its visible columns, in its order):
 *  - title: the first visible text column whose name reads like a name
 *    (name, title, subject, summary…), else the first visible text column,
 *    else the first visible column;
 *  - up to three key fields after it: short, scannable values (choices,
 *    dates, numbers, money, yes / no, short text), in view order; long text,
 *    files, signatures, rich text, people and lookups are left to the row
 *    detail;
 *  - filters: up to two choice / yes-no columns of the view, with the
 *    choices the schema defines.
 */
import type { GridColumnDef, GridControl } from '@/lib/grid/column-model'

export interface RowCardLayout {
  titleKey: string | null
  fieldKeys: string[]
}

export interface RowCardFilter {
  key: string
  label: string
  options: Array<{ value: string; label: string }>
}

const TITLE_NAME = /\b(name|title|subject|summary|headline|label)\b/i
const TITLE_CONTROLS: ReadonlySet<GridControl> = new Set(['text', 'autocomplete', 'link'])
/** Scannable on a card. */
const FIELD_CONTROLS: ReadonlySet<GridControl> = new Set(['dropdown', 'date', 'datetime', 'number', 'currency', 'boolean', 'text', 'autocomplete', 'multiselect', 'link'])
/** Choice-like controls first, then dates and amounts, then short text. */
const FIELD_RANK: Partial<Record<GridControl, number>> = { dropdown: 0, boolean: 1, multiselect: 1, date: 2, datetime: 2, currency: 3, number: 3, text: 4, autocomplete: 4, link: 5 }

export function rowCardLayout(columns: readonly GridColumnDef[], maxFields = 3): RowCardLayout {
  const visible = columns.filter((c) => !c.hidden)
  const texts = visible.filter((c) => TITLE_CONTROLS.has(c.control))
  const title = texts.find((c) => TITLE_NAME.test(c.label) || TITLE_NAME.test(c.key.replace(/_/g, ' '))) ?? texts[0] ?? visible[0] ?? null
  const rest = visible.filter((c) => c !== title && FIELD_CONTROLS.has(c.control))
  // Rank keeps the view's order within a rank (a stable sort), and the chosen fields are shown in view order.
  const chosen = new Set(
    rest.map((c, i) => ({ c, i, r: FIELD_RANK[c.control] ?? 9 })).sort((a, b) => a.r - b.r || a.i - b.i).slice(0, maxFields).map((x) => x.c.key),
  )
  return { titleKey: title?.key ?? null, fieldKeys: rest.filter((c) => chosen.has(c.key)).map((c) => c.key) }
}

/** Filter chips: up to two choice / yes-no columns of the view, with the schema's choices. */
export function rowCardFilters(
  columns: readonly GridColumnDef[],
  schema: ReadonlyArray<{ key: string; type: string; options?: string[] }>,
  max = 2,
): RowCardFilter[] {
  const byKey = new Map(schema.map((s) => [s.key, s]))
  const out: RowCardFilter[] = []
  for (const c of columns) {
    if (c.hidden || out.length >= max) continue
    const s = byKey.get(c.key)
    if (c.control === 'boolean' || s?.type === 'boolean') {
      out.push({ key: c.key, label: c.label, options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] })
    } else if ((c.control === 'dropdown' || s?.type === 'select') && s?.options?.length) {
      out.push({ key: c.key, label: c.label, options: s.options.slice(0, 50).map((o) => ({ value: o, label: o })) })
    }
  }
  return out
}

/** A cell as one short line for a card ("" when there is nothing worth showing). */
export function rowCardText(value: unknown, control: GridControl, options: { currency?: string; locale?: string } = {}): string {
  if (value === null || value === undefined || value === '') return ''
  if (Array.isArray(value)) return value.map((v) => rowCardText(v, control === 'multiselect' ? 'text' : control, options)).filter(Boolean).join(', ')
  if (typeof value === 'object') {
    const label = (value as Record<string, unknown>).label ?? (value as Record<string, unknown>).name
    return typeof label === 'string' ? label : ''
  }
  switch (control) {
    case 'boolean':
      return value === true || value === 'true' ? 'Yes' : value === false || value === 'false' ? 'No' : String(value)
    case 'number': {
      const n = Number(value)
      return Number.isFinite(n) ? n.toLocaleString(options.locale ?? 'en-US') : String(value)
    }
    case 'currency': {
      const n = Number(value)
      if (!Number.isFinite(n)) return String(value)
      try {
        return n.toLocaleString(options.locale ?? 'en-US', { style: 'currency', currency: options.currency || 'USD' })
      } catch {
        return n.toLocaleString(options.locale ?? 'en-US')
      }
    }
    case 'date':
    case 'datetime': {
      const d = new Date(String(value))
      if (Number.isNaN(d.getTime())) return String(value)
      return control === 'date'
        ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
        : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    }
    default: {
      const text = String(value).replace(/\s+/g, ' ').trim()
      return text.length > 80 ? `${text.slice(0, 79)}…` : text
    }
  }
}
