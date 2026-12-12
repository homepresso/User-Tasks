/**
 * Form field type → data table column type: the ONE mapping "Map to data
 * event" (lib/forms/data-event.ts proposeTable), the wizard's fit badges
 * (fieldColumnFit) and the workflow integrity check (lib/workflow-integrity.ts)
 * read. Every form field type, List column type and form Data table (grid)
 * column type has a deliberate entry (__tests__/field-column-mapping.test.ts
 * fails on a new type without one).
 *
 * What the column stores is lib/data-table-coerce.ts's contract; the value
 * each field submits is lib/task-field-schema.ts coerceTaskFieldValues.
 *
 * Pure and isomorphic.
 */

import type { TaskFieldType } from '@/lib/task-field-schema'
import type { ListColumnType } from './list-field'
import type { DataTableColumnType } from './data-table'
import type { ControlValueType } from './custom-controls/contract'
import type { DataTableColumnKind } from '@/lib/data-table-coerce'

export interface FieldColumnMapping {
  /**
   * The column a new table gets: a column type, `child_rows` (the items are
   * rows of a child table — the wizard proposes one per repeating part),
   * `none` (no value), or `by_value_type` (custom controls: their manifest's
   * declared value type, CUSTOM_VALUE_COLUMN).
   */
  column: DataTableColumnKind | 'child_rows' | 'none' | 'by_value_type'
  /** The column when the field holds several values (a multiple lookup, a people list, a multi-pick picture choice). */
  multiple?: DataTableColumnKind
  /** The field's options are copied to the column. */
  options?: true
  /** What is stored, for people reading the table. */
  note: string
}

export const FIELD_COLUMN_MAPPING: Record<TaskFieldType, FieldColumnMapping> = {
  text: { column: 'text', note: 'the text' },
  textarea: { column: 'longtext', note: 'the text' },
  email: { column: 'text', note: 'the address' },
  phone: { column: 'text', note: 'the number as typed' },
  url: { column: 'text', note: 'the link' },
  address: { column: 'text', note: 'the formatted address' },
  number: { column: 'number', note: 'the number' },
  currency: { column: 'number', note: 'the amount (the currency is the field\'s)' },
  date: { column: 'date', note: 'YYYY-MM-DD' },
  datetime: { column: 'datetime', note: 'an ISO 8601 instant in UTC' },
  boolean: { column: 'boolean', note: 'true / false' },
  choice: { column: 'select', options: true, note: 'the chosen option' },
  multi_choice: { column: 'multiselect', options: true, note: 'the chosen options' },
  user: { column: 'text', multiple: 'longtext', note: 'one person: their user id; a people list: [{ kind, id, name }]' },
  lookup: { column: 'text', multiple: 'multiselect', note: 'the looked-up value(s); the label(s) go to a "(label)" column beside it' },
  attachments: { column: 'file', note: 'the uploaded files' },
  image: { column: 'file', note: 'the picture' },
  signature: { column: 'file', note: 'the signature (image, signer, time)' },
  rich_text: { column: 'longtext', note: 'the formatted text (HTML)' },
  text_list: { column: 'multiselect', note: 'the items' },
  label: { column: 'text', note: 'the label\'s value (when "Include in submission" is on)' },
  rating: { column: 'number', note: 'the score' },
  nps: { column: 'number', note: '0–10' },
  slider: { column: 'number', note: 'the value' },
  csat: { column: 'number', note: '1–5' },
  likert: { column: 'select', options: true, note: 'the answer' },
  yes_no_maybe: { column: 'select', options: true, note: 'yes / no / maybe' },
  image_choice: { column: 'select', multiple: 'multiselect', options: true, note: 'the picked option(s)' },
  ranking: { column: 'multiselect', options: true, note: 'the options in ranked order' },
  matrix: { column: 'longtext', note: '{ row: answer } (structured)' },
  custom: { column: 'by_value_type', note: 'the control\'s declared value type' },
  list: { column: 'child_rows', note: 'each row → a row of a child table' },
  repeating_section: { column: 'child_rows', note: 'each item → a row of a child table' },
  data_table: { column: 'child_rows', note: 'each added / selected row → a row of a child table' },
  heading: { column: 'none', note: 'display only' },
  divider: { column: 'none', note: 'display only' },
  button: { column: 'none', note: 'display only' },
  display_image: { column: 'none', note: 'display only' },
}

/** List column types that are not form field types. */
export const LIST_COLUMN_MAPPING: Record<Exclude<ListColumnType, TaskFieldType>, FieldColumnMapping> = {
  calculated: { column: 'number', note: 'the worked-out number' },
  field: { column: 'text', note: 'the value' },
}

/** A form Data table (grid) column's type → the field type it carries (data-event sources). */
export const GRID_COLUMN_FIELD: Record<DataTableColumnType, TaskFieldType> = { text: 'text', number: 'number', date: 'date', datetime: 'datetime', choice: 'choice', boolean: 'boolean' }

/** A custom control's declared value type → its column. */
export const CUSTOM_VALUE_COLUMN: Record<ControlValueType, DataTableColumnKind> = {
  string: 'text', number: 'number', boolean: 'boolean', date: 'date', json: 'longtext', array: 'multiselect', files: 'file',
}

export interface FieldShape {
  type: string
  /** Holds several values (lookup multiple, people list, multi-pick picture choice). */
  multiple?: boolean
  /** custom: the manifest's value type. */
  value_type?: string
}

function mappingOf(type: string): FieldColumnMapping | undefined {
  return (FIELD_COLUMN_MAPPING as Record<string, FieldColumnMapping>)[type] ?? (LIST_COLUMN_MAPPING as Record<string, FieldColumnMapping>)[type]
}

/** The column a new table gets for a field (null: no column — child rows or no value). */
export function columnForField(field: FieldShape): { type: DataTableColumnKind; options: boolean } | null {
  const m = mappingOf(field.type)
  if (!m) return { type: 'text', options: false }
  if (m.column === 'child_rows' || m.column === 'none') return null
  if (m.column === 'by_value_type') return { type: (CUSTOM_VALUE_COLUMN as Record<string, DataTableColumnKind>)[field.value_type ?? ''] ?? 'longtext', options: false }
  return { type: field.multiple && m.multiple ? m.multiple : m.column, options: m.options === true }
}

/** The column type for a field type alone (no shape: single-valued). */
export function columnTypeFor(fieldType: string): string {
  return columnForField({ type: fieldType })?.type ?? 'text'
}

/* ── Fit: how well a field's value suits a column ───────────────────── */

/** A custom control's value type judged like the field type holding that kind of value. */
const CUSTOM_VALUE_FIELD: Record<ControlValueType, string> = { string: 'text', number: 'number', boolean: 'boolean', date: 'date', json: 'matrix', array: 'text_list', files: 'attachments' }

/** The field type a fit is judged by (a custom control by its declared value type). */
export function fitFieldType(field: FieldShape): string {
  if (field.type === 'custom') return (CUSTOM_VALUE_FIELD as Record<string, string>)[field.value_type ?? ''] ?? 'matrix'
  return field.type
}

export type FitLevel = 'ok' | 'warn' | 'bad'
export interface Fit { level: FitLevel; note?: string }

const NUMERIC_FIELDS = new Set(['number', 'currency', 'calculated', 'rating', 'nps', 'slider', 'csat'])
const TEXT_FIELDS = new Set(['text', 'textarea', 'email', 'phone', 'url', 'rich_text', 'label', 'lookup', 'user', 'choice', 'likert', 'yes_no_maybe', 'image_choice', 'field'])
const FILE_FIELDS = new Set(['attachments', 'image', 'signature'])
/** Fields whose value is a list of values. */
export const LIST_VALUE_FIELDS: ReadonlySet<string> = new Set(['multi_choice', 'text_list', 'ranking'])
const STRUCTURED_FIELDS = new Set(['matrix'])

/** How well a form field's value fits a column (or a reference input). */
export function fieldColumnFit(fieldType: string, columnType: string): Fit {
  const col = columnType.toLowerCase()
  switch (col) {
    case 'number': case 'integer': case 'float': case 'decimal':
      if (NUMERIC_FIELDS.has(fieldType)) return { level: 'ok' }
      if (fieldType === 'text' || fieldType === 'choice' || fieldType === 'label') return { level: 'warn', note: 'Must hold a number' }
      return { level: 'bad', note: 'A number column cannot hold this value' }
    case 'datetime':
      if (fieldType === 'date' || fieldType === 'datetime') return { level: 'ok' }
      if (fieldType === 'text' || fieldType === 'label') return { level: 'warn', note: 'Must hold a date and time' }
      return { level: 'bad', note: 'A date & time column cannot hold this value' }
    case 'date':
      if (fieldType === 'date') return { level: 'ok' }
      if (fieldType === 'datetime') return { level: 'warn', note: 'A Date column shows the day only: use a Date & time column to keep the time visible' }
      if (fieldType === 'text' || fieldType === 'label') return { level: 'warn', note: 'Must hold a date' }
      return { level: 'bad', note: 'A date column cannot hold this value' }
    case 'boolean':
      if (fieldType === 'boolean') return { level: 'ok' }
      if (fieldType === 'choice' || fieldType === 'yes_no_maybe' || fieldType === 'text') return { level: 'warn', note: 'Must hold yes / no' }
      return { level: 'bad', note: 'A yes / no column cannot hold this value' }
    case 'select':
      if (fieldType === 'choice' || fieldType === 'likert' || fieldType === 'yes_no_maybe' || fieldType === 'image_choice') return { level: 'ok' }
      if (fieldType === 'text' || fieldType === 'label') return { level: 'warn', note: 'Must be one of the column\'s options' }
      if (LIST_VALUE_FIELDS.has(fieldType)) return { level: 'warn', note: 'Several values in a one-choice column: use a Multi-select column' }
      return { level: 'bad', note: 'A choice column cannot hold this value' }
    case 'multiselect':
      if (LIST_VALUE_FIELDS.has(fieldType) || fieldType === 'image_choice' || fieldType === 'lookup') return { level: 'ok' }
      if (fieldType === 'choice' || fieldType === 'text' || fieldType === 'likert' || fieldType === 'yes_no_maybe') return { level: 'warn', note: 'Stored as a one-item list' }
      return { level: 'bad', note: 'A multi-select column holds a list of values' }
    case 'file':
      if (FILE_FIELDS.has(fieldType)) return { level: 'ok' }
      return { level: 'bad', note: 'A file column holds files only' }
    case 'lookup':
      if (fieldType === 'lookup') return { level: 'ok' }
      return { level: 'warn', note: 'Must hold the value of the looked-up row' }
    case 'longtext':
      if (STRUCTURED_FIELDS.has(fieldType)) return { level: 'ok' }
    // falls through
    case 'text': case 'string':
    default:
      if (TEXT_FIELDS.has(fieldType) || NUMERIC_FIELDS.has(fieldType) || fieldType === 'date' || fieldType === 'datetime' || fieldType === 'boolean') return { level: 'ok' }
      if (LIST_VALUE_FIELDS.has(fieldType)) return { level: 'warn', note: 'A list of values in a text column: use a Multi-select column' }
      if (FILE_FIELDS.has(fieldType)) return { level: 'warn', note: 'The file details are stored as data in a text column: use a File column' }
      return { level: 'warn', note: 'Stored as text' }
  }
}
