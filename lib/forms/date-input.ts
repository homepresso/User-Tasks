/**
 * The form runtime's native Date / Date & time inputs (components/forms/form-renderer.tsx).
 *
 * Value contract (what a form stores and sends):
 *  - date:     `YYYY-MM-DD` (a calendar day, no zone);
 *  - datetime: an ISO 8601 instant in UTC (`2026-11-29T21:30:00.000Z`), converted from the
 *              person's local time in the browser. The server keeps any explicit offset and
 *              reads zone-less text as UTC (lib/task-field-schema.ts coerceOne) — never the
 *              server's own zone.
 *
 * A native input that is only partly filled in (a date but no time, a year half typed)
 * reports "" — that is not an empty answer, so it becomes INCOMPLETE_DATE_VALUE, which
 * validation refuses with a clear message instead of storing null.
 *
 * Pure and isomorphic.
 */

import { INCOMPLETE_DATE_VALUE } from '@/lib/task-field-schema'

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

/** A Date as a datetime-local input's text (local time, minutes). The year is always 4 digits: "02-11-29T10:30" is not a valid value and the browser would wipe the control while a year is typed. */
export function localDateTimeText(d: Date): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** What a Date / Date & time input's change stores: the ISO value, "" when cleared, the incomplete marker while partly filled in. */
export function dateInputValue(type: 'date' | 'datetime', input: { value: string; validity?: { badInput?: boolean } }): string {
  const raw = input.value
  if (!raw) return input.validity?.badInput ? INCOMPLETE_DATE_VALUE : ''
  if (type === 'date') return raw
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? raw : d.toISOString()
}

/** A stored value as a datetime-local input's text ("" when it is not a date-time). */
export function dateTimeInputText(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  const d = new Date(String(value))
  return Number.isNaN(d.getTime()) ? '' : localDateTimeText(d)
}

/** A datetime-local input's text as the stored UTC ISO value (null when cleared). */
export function dateTimeFromInput(text: string): string | null {
  if (!text) return null
  const d = new Date(text)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** A multi-value cell edited as text: "a, b" ↔ ["a", "b"]. */
export function listCellText(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(', ') : value === null || value === undefined ? '' : String(value)
}
export function listCellValue(text: string): string[] {
  return text.split(',').map((v) => v.trim()).filter(Boolean)
}
