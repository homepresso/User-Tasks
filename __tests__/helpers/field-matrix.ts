/**
 * One form holding every field type, and for each value field a realistic
 * value as the browser / an API caller sends it, the value the server stores
 * in the submission (coerceTaskFieldValues), and the column type "Map to data
 * event" proposes for it. Shared by __tests__/field-column-mapping.test.ts
 * (pure) and __tests__/field-mapping-matrix-db.test.ts (services, engine,
 * database).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- field configs are free-form JSON */
import { normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'

const FILE_ID = 'f1e00000-0000-4000-8000-000000000001'
const FILE_ID_2 = 'f1e00000-0000-4000-8000-000000000002'
const PERSON = '0de7a001-0000-4000-8000-000000000001'
const LOOKUP_TABLE = '7ab1e000-0000-4000-8000-000000000001'

const file = (id: string, name: string) => ({
  id, name, size: 2048, mime_type: name.endsWith('.png') ? 'image/png' : 'application/pdf', url: `/attachments/${id}`,
  storage_ref: '', uploaded_by: null, uploaded_at: '2026-11-29T09:00:00.000Z', checksum_sha256: '',
})

/** The form's fields (top level, a List, a repeating section, display elements). */
export function matrixFieldDefs(): any[] {
  return [
    { key: 'text', label: 'Text', type: 'text' },
    { key: 'notes', label: 'Notes', type: 'textarea' },
    { key: 'number', label: 'Number', type: 'number' },
    { key: 'amount', label: 'Amount', type: 'currency', currency: 'USD' },
    { key: 'email', label: 'Email', type: 'email' },
    { key: 'phone', label: 'Phone', type: 'phone' },
    { key: 'url', label: 'Link', type: 'url' },
    { key: 'date', label: 'Date', type: 'date' },
    { key: 'date_time', label: 'Date & time', type: 'datetime' },
    { key: 'dt_local', label: 'Local date & time', type: 'datetime' },
    { key: 'dt_empty', label: 'Empty date & time', type: 'datetime' },
    { key: 'checkbox', label: 'Checkbox', type: 'boolean' },
    { key: 'unchecked', label: 'Unchecked', type: 'boolean' },
    { key: 'choice', label: 'Priority', type: 'choice', options: ['Low', 'High'] },
    { key: 'colors', label: 'Colours', type: 'multi_choice', options: ['Red', 'Green', 'Blue'] },
    { key: 'person', label: 'Person', type: 'user' },
    { key: 'people', label: 'People', type: 'user', user_config: { multiple: true } },
    { key: 'lookup', label: 'Product', type: 'lookup', lookup: { source: 'table', table_id: LOOKUP_TABLE, value_column: 'sku', display_columns: ['name'], search_columns: ['name'] } },
    { key: 'lookups', label: 'Products', type: 'lookup', lookup: { source: 'table', table_id: LOOKUP_TABLE, value_column: 'sku', display_columns: ['name'], search_columns: ['name'], multiple: true } },
    { key: 'files', label: 'Files', type: 'attachments' },
    { key: 'photo', label: 'Photo', type: 'image' },
    { key: 'sign', label: 'Signature', type: 'signature' },
    { key: 'body', label: 'Body', type: 'rich_text' },
    { key: 'items', label: 'Items', type: 'text_list' },
    { key: 'rating', label: 'Rating', type: 'rating', max: 5 },
    { key: 'nps', label: 'NPS', type: 'nps' },
    { key: 'slider', label: 'Slider', type: 'slider', min: 0, max: 100 },
    { key: 'csat', label: 'CSAT', type: 'csat' },
    { key: 'likert', label: 'Likert', type: 'likert', options: ['Disagree', 'Neutral', 'Agree'] },
    { key: 'ynm', label: 'Yes / no / maybe', type: 'yes_no_maybe', options: ['Yes', 'No', 'Maybe'] },
    { key: 'pick', label: 'Pick', type: 'image_choice', options: ['Coffee', 'Tea'] },
    { key: 'picks', label: 'Picks', type: 'image_choice', options: ['Coffee', 'Tea', 'Juice'], survey: { multiple: true } },
    { key: 'rank', label: 'Rank', type: 'ranking', options: ['Price', 'Speed'] },
    { key: 'grid', label: 'Matrix', type: 'matrix', options: ['Poor', 'Good'], survey: { rows: [{ key: 'quality', label: 'Quality' }, { key: 'service', label: 'Service' }] } },
    { key: 'c_string', label: 'Custom text', type: 'custom', custom: { tag: 'acme-text', version: '1.0.0', value_type: 'string' } },
    { key: 'c_number', label: 'Custom number', type: 'custom', custom: { tag: 'acme-number', version: '1.0.0', value_type: 'number' } },
    { key: 'c_bool', label: 'Custom yes / no', type: 'custom', custom: { tag: 'acme-bool', version: '1.0.0', value_type: 'boolean' } },
    { key: 'c_date', label: 'Custom date', type: 'custom', custom: { tag: 'acme-date', version: '1.0.0', value_type: 'date' } },
    { key: 'c_json', label: 'Custom JSON', type: 'custom', custom: { tag: 'acme-json', version: '1.0.0', value_type: 'json' } },
    { key: 'c_array', label: 'Custom list', type: 'custom', custom: { tag: 'acme-array', version: '1.0.0', value_type: 'array' } },
    { key: 'heading_x', label: 'Heading', type: 'heading' },
    {
      key: 'lines', label: 'Lines', type: 'list',
      list: {
        columns: [
          { key: 'sku', label: 'SKU', type: 'text' }, { key: 'note', label: 'Note', type: 'textarea' }, { key: 'qty', label: 'Qty', type: 'number' },
          { key: 'price', label: 'Price', type: 'currency' }, { key: 'due', label: 'Due', type: 'date' }, { key: 'ok', label: 'OK', type: 'boolean' },
          { key: 'kind', label: 'Kind', type: 'choice', options: ['A', 'B'] }, { key: 'email', label: 'Email', type: 'email' },
          { key: 'total', label: 'Total', type: 'calculated', formula: 'qty * price' },
        ],
      },
    },
    {
      key: 'items_rs', label: 'Visits', type: 'repeating_section',
      repeating_section: { fields: [{ key: 'when', label: 'When', type: 'datetime' }, { key: 'tags', label: 'Tags', type: 'text_list' }] },
    },
  ]
}

export function matrixFields(): TaskFieldDef[] {
  return normalizeTaskFields(matrixFieldDefs()) as TaskFieldDef[]
}

export interface MatrixCase {
  name: string
  key: string
  /** What the browser / API sends. */
  sent: unknown
  /** What the submission stores (and the cell must hold). */
  stored: unknown
  /** The column type Map to data event proposes. */
  column: string
}

export const MATRIX_CASES: MatrixCase[] = [
  { name: 'text', key: 'text', sent: 'Contoso Ltd', stored: 'Contoso Ltd', column: 'text' },
  { name: 'long text', key: 'notes', sent: 'Line 1\nLine 2', stored: 'Line 1\nLine 2', column: 'longtext' },
  { name: 'number (typed as text)', key: 'number', sent: '42.5', stored: 42.5, column: 'number' },
  { name: 'currency (USD)', key: 'amount', sent: '120.50', stored: 120.5, column: 'number' },
  { name: 'email', key: 'email', sent: 'buyer@example.com', stored: 'buyer@example.com', column: 'text' },
  { name: 'phone', key: 'phone', sent: '+1 555 0100', stored: '+1 555 0100', column: 'text' },
  { name: 'url', key: 'url', sent: 'https://example.com/po/1', stored: 'https://example.com/po/1', column: 'text' },
  { name: 'date', key: 'date', sent: '2026-11-29', stored: '2026-11-29', column: 'date' },
  { name: 'date & time with a timezone', key: 'date_time', sent: '2026-11-29T10:30:00+13:00', stored: '2026-11-28T21:30:00.000Z', column: 'datetime' },
  { name: 'date & time without a zone (UTC)', key: 'dt_local', sent: '2026-11-29T10:30', stored: '2026-11-29T10:30:00.000Z', column: 'datetime' },
  { name: 'date & time left empty', key: 'dt_empty', sent: '', stored: null, column: 'datetime' },
  { name: 'checkbox ticked', key: 'checkbox', sent: true, stored: true, column: 'boolean' },
  { name: 'checkbox not ticked', key: 'unchecked', sent: false, stored: false, column: 'boolean' },
  { name: 'single select', key: 'choice', sent: 'High', stored: 'High', column: 'select' },
  { name: 'multi-select', key: 'colors', sent: ['Red', 'Blue'], stored: ['Red', 'Blue'], column: 'multiselect' },
  { name: 'person', key: 'person', sent: PERSON, stored: PERSON, column: 'text' },
  { name: 'people list', key: 'people', sent: [{ kind: 'user', id: PERSON, name: 'Avery Buyer' }], stored: [{ kind: 'user', id: PERSON, name: 'Avery Buyer' }], column: 'longtext' },
  { name: 'lookup (value)', key: 'lookup', sent: 'SKU-1', stored: 'SKU-1', column: 'text' },
  { name: 'lookup, several (values)', key: 'lookups', sent: ['SKU-1', 'SKU-2'], stored: ['SKU-1', 'SKU-2'], column: 'multiselect' },
  { name: 'attachments', key: 'files', sent: [file(FILE_ID, 'quote.pdf')], stored: [file(FILE_ID, 'quote.pdf')], column: 'file' },
  { name: 'image', key: 'photo', sent: file(FILE_ID_2, 'photo.png'), stored: file(FILE_ID_2, 'photo.png'), column: 'file' },
  {
    name: 'signature', key: 'sign',
    sent: { file: file(FILE_ID_2, 'signature.png'), method: 'type', typed_name: 'Avery Buyer', signed_at: '2026-11-29T09:00:00.000Z' },
    stored: { file: file(FILE_ID_2, 'signature.png'), method: 'type', typed_name: 'Avery Buyer', signed_at: '2026-11-29T09:00:00.000Z' },
    column: 'file',
  },
  { name: 'rich text', key: 'body', sent: '<p>Hello <strong>world</strong></p>', stored: '<p>Hello <strong>world</strong></p>', column: 'longtext' },
  { name: 'text list', key: 'items', sent: ['1', '2', '3'], stored: ['1', '2', '3'], column: 'multiselect' },
  { name: 'rating', key: 'rating', sent: 4, stored: 4, column: 'number' },
  { name: 'NPS', key: 'nps', sent: '9', stored: 9, column: 'number' },
  { name: 'slider', key: 'slider', sent: 30, stored: 30, column: 'number' },
  { name: 'CSAT', key: 'csat', sent: 5, stored: 5, column: 'number' },
  { name: 'likert', key: 'likert', sent: 'Agree', stored: 'Agree', column: 'select' },
  { name: 'yes / no / maybe', key: 'ynm', sent: 'Maybe', stored: 'Maybe', column: 'select' },
  { name: 'picture choice', key: 'pick', sent: 'Tea', stored: 'Tea', column: 'select' },
  { name: 'picture choice, several', key: 'picks', sent: ['Coffee', 'Juice'], stored: ['Coffee', 'Juice'], column: 'multiselect' },
  { name: 'ranking', key: 'rank', sent: ['Speed', 'Price'], stored: ['Speed', 'Price'], column: 'multiselect' },
  { name: 'matrix', key: 'grid', sent: { quality: 'Good', service: 'Poor' }, stored: { quality: 'Good', service: 'Poor' }, column: 'longtext' },
  { name: 'custom control (string)', key: 'c_string', sent: 'ABC-123', stored: 'ABC-123', column: 'text' },
  { name: 'custom control (number)', key: 'c_number', sent: '7', stored: 7, column: 'number' },
  { name: 'custom control (boolean)', key: 'c_bool', sent: 'true', stored: true, column: 'boolean' },
  { name: 'custom control (date)', key: 'c_date', sent: '2026-12-01', stored: '2026-12-01', column: 'date' },
  { name: 'custom control (json)', key: 'c_json', sent: { lat: 40.7, lng: -74 }, stored: { lat: 40.7, lng: -74 }, column: 'longtext' },
  { name: 'custom control (array)', key: 'c_array', sent: ['a', 'b'], stored: ['a', 'b'], column: 'multiselect' },
]
