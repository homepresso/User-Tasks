/**
 * Form field → data table column: the deliberate mapping (every field type,
 * List column type and grid column type has one) and a value round trip for
 * every field type through the pure parts of the path a submission takes:
 *
 *   what the browser sends → coerceTaskFieldValues (the server's typing of a
 *   submission / task completion) → the column "Map to data event" proposes
 *   (proposeTable) → coerceRowCells (what update_data_table and the data
 *   table service store) → the stored cell equals the submitted value.
 *
 * __tests__/field-mapping-matrix-db.test.ts runs the same matrix through the
 * real services, engine and database.
 */
import { describe, expect, it } from 'vitest'
import { TASK_FIELD_TYPES, coerceTaskFieldValues, normalizeTaskFields, validateTaskFieldValues, INCOMPLETE_DATE_VALUE, type TaskFieldDef } from '@/lib/task-field-schema'
import { LIST_COLUMN_TYPES } from '@/lib/forms/list-field'
import { DATA_TABLE_COLUMN_TYPES as GRID_COLUMN_TYPES } from '@/lib/forms/data-table'
import { CONTROL_VALUE_TYPES } from '@/lib/forms/custom-controls/contract'
import { CUSTOM_VALUE_COLUMN, FIELD_COLUMN_MAPPING, GRID_COLUMN_FIELD, LIST_COLUMN_MAPPING, columnForField, fieldColumnFit } from '@/lib/forms/field-column-types'
import { DATA_TABLE_COLUMN_TYPES, coerceCellValue, coerceRowCells } from '@/lib/data-table-coerce'
import { dataEventSources, proposeTable } from '@/lib/forms/data-event'
import { dateInputValue, localDateTimeText } from '@/lib/forms/date-input'
import { MATRIX_CASES, matrixFields } from './helpers/field-matrix'

describe('every field type has a deliberate column mapping', () => {
  it('form field types', () => {
    for (const type of TASK_FIELD_TYPES) expect(FIELD_COLUMN_MAPPING[type], type).toBeDefined()
    // …and nothing stale.
    for (const type of Object.keys(FIELD_COLUMN_MAPPING)) expect(TASK_FIELD_TYPES as string[], type).toContain(type)
  })
  it('List column types, grid column types, custom value types', () => {
    for (const type of LIST_COLUMN_TYPES) expect((FIELD_COLUMN_MAPPING as Record<string, unknown>)[type] ?? (LIST_COLUMN_MAPPING as Record<string, unknown>)[type], type).toBeDefined()
    for (const type of GRID_COLUMN_TYPES) expect(GRID_COLUMN_FIELD[type], type).toBeDefined()
    for (const type of CONTROL_VALUE_TYPES) expect(CUSTOM_VALUE_COLUMN[type], type).toBeDefined()
  })
  it('every mapped column is a real data table column type', () => {
    const real = new Set<string>(DATA_TABLE_COLUMN_TYPES)
    for (const m of [...Object.values(FIELD_COLUMN_MAPPING), ...Object.values(LIST_COLUMN_MAPPING)]) {
      if (!['child_rows', 'none', 'by_value_type'].includes(m.column)) expect(real.has(m.column), m.column).toBe(true)
      if (m.multiple) expect(real.has(m.multiple), m.multiple).toBe(true)
    }
    for (const c of Object.values(CUSTOM_VALUE_COLUMN)) expect(real.has(c)).toBe(true)
  })
  it('the cases the incident hit', () => {
    expect(columnForField({ type: 'datetime' })?.type).toBe('datetime')
    expect(columnForField({ type: 'text_list' })?.type).toBe('multiselect')
    expect(columnForField({ type: 'multi_choice' })).toEqual({ type: 'multiselect', options: true })
    expect(columnForField({ type: 'lookup', multiple: true })?.type).toBe('multiselect')
    expect(columnForField({ type: 'custom', value_type: 'number' })?.type).toBe('number')
    expect(columnForField({ type: 'repeating_section' })).toBeNull()
    expect(fieldColumnFit('datetime', 'date').level).toBe('warn')
    expect(fieldColumnFit('datetime', 'datetime').level).toBe('ok')
    expect(fieldColumnFit('text_list', 'multiselect').level).toBe('ok')
    expect(fieldColumnFit('text_list', 'text').level).toBe('warn')
  })
})

describe('round trip: submitted value → stored submission → proposed column → stored cell', () => {
  const fields = matrixFields()
  const sources = dataEventSources(fields, 'Matrix')
  const table = proposeTable(sources[0], 'Matrix')
  const columnOf = (key: string) => table.columns.find((c) => c.key === key)

  for (const c of MATRIX_CASES) {
    it(`${c.name}`, () => {
      const field = fields.find((f) => f.key === c.key)!
      expect(field, c.key).toBeDefined()
      const errors = validateTaskFieldValues([field], { [c.key]: c.sent }, { partial: true })
      expect(errors, JSON.stringify(errors)).toEqual({})
      const stored = coerceTaskFieldValues([field], { [c.key]: c.sent })[c.key]
      expect(stored).toEqual(c.stored)
      const column = columnOf(c.key)
      expect(column?.type, `${c.key} column`).toBe(c.column)
      const typed = coerceRowCells({ [c.key]: stored }, [column!])
      expect(typed.warnings).toEqual([])
      expect(typed.data[c.key]).toEqual(c.stored)
    })
  }

  it('a lookup\'s label goes to its own column', () => {
    expect(columnOf('lookup_label')?.type).toBe('text')
    expect(columnOf('lookups_label')?.type).toBe('multiselect')
  })

  it('child parts are child tables, display elements get no column', () => {
    for (const key of ['lines', 'items_rs', 'heading_x']) expect(columnOf(key), key).toBeUndefined()
    const lines = sources.find((s) => s.key === 'lines')!
    const child = proposeTable(lines, 'Matrix')
    expect(Object.fromEntries(child.columns.map((c) => [c.key, c.type]))).toEqual({ parent_row_id: 'text', sku: 'text', note: 'longtext', qty: 'number', price: 'number', due: 'date', ok: 'boolean', kind: 'select', email: 'text', total: 'number' })
    const items = sources.find((s) => s.key === 'items_rs')!
    expect(Object.fromEntries(proposeTable(items, 'Matrix').columns.map((c) => [c.key, c.type]))).toEqual({ parent_row_id: 'text', when: 'datetime', tags: 'multiselect' })
  })
})

describe('cell coercion by column type', () => {
  it('converts without loss and keeps what does not fit (with a warning), never null', () => {
    expect(coerceCellValue({ type: 'number' }, '1,250.50')).toEqual({ value: 1250.5 })
    expect(coerceCellValue({ type: 'number' }, 'abc')).toEqual({ value: 'abc', warning: '"abc" is not a number' })
    expect(coerceCellValue({ type: 'boolean' }, 'yes')).toEqual({ value: true })
    expect(coerceCellValue({ type: 'datetime' }, '2026-11-29T10:30')).toEqual({ value: '2026-11-29T10:30:00.000Z' })
    expect(coerceCellValue({ type: 'datetime' }, '2026-11-29T10:30:00+13:00')).toEqual({ value: '2026-11-28T21:30:00.000Z' })
    expect(coerceCellValue({ type: 'datetime' }, '2026-11-29')).toEqual({ value: '2026-11-29' })
    // A date-time in a Date column keeps its time.
    expect(coerceCellValue({ type: 'date' }, '2026-11-29T21:30:00.000Z')).toEqual({ value: '2026-11-29T21:30:00.000Z' })
    expect(coerceCellValue({ type: 'date' }, 'next week').warning).toMatch(/not a date/)
    expect(coerceCellValue({ type: 'date' }, '2027-02-30').warning).toMatch(/not a date/)
    expect(coerceCellValue({ type: 'multiselect' }, 'one')).toEqual({ value: ['one'] })
    expect(coerceCellValue({ type: 'multiselect' }, '["a","b"]')).toEqual({ value: ['a', 'b'] })
    expect(coerceCellValue({ type: 'select', options: ['A'] }, 'B')).toEqual({ value: 'B', warning: '"B" is not one of the column\'s options' })
    // A list in a text column (tables made before Multi-select columns): kept, reported.
    expect(coerceCellValue({ type: 'text' }, ['1', '2'])).toEqual({ value: ['1', '2'], warning: 'a list was stored in a text column as it is' })
    expect(coerceCellValue({ type: 'text' }, '')).toEqual({ value: '' })
    expect(coerceCellValue({ type: 'number' }, '')).toEqual({ value: null })
    expect(coerceCellValue({ type: 'boolean' }, null)).toEqual({ value: null })
  })
  it('rows: by key, legacy names too; unknown cells untouched', () => {
    const cols = [{ key: 'date_created', name: 'Date Created', type: 'date' }, { key: 'amount', name: 'Amount', type: 'number' }]
    expect(coerceRowCells({ 'Date Created': '2026-11-29', amount: '5', stray: 'x' }, cols)).toEqual({ data: { 'Date Created': '2026-11-29', amount: 5, stray: 'x' }, warnings: [] })
  })
})

describe('the Date & time control (form runtime)', () => {
  it('a complete entry is an ISO instant; cleared is ""; partly filled in is the incomplete marker', () => {
    expect(dateInputValue('datetime', { value: '2026-11-29T10:30' })).toBe(new Date('2026-11-29T10:30').toISOString())
    expect(dateInputValue('datetime', { value: '', validity: { badInput: false } })).toBe('')
    expect(dateInputValue('datetime', { value: '', validity: { badInput: true } })).toBe(INCOMPLETE_DATE_VALUE)
    expect(dateInputValue('date', { value: '', validity: { badInput: true } })).toBe(INCOMPLETE_DATE_VALUE)
    expect(dateInputValue('date', { value: '2026-11-29' })).toBe('2026-11-29')
  })
  it('the input text keeps a 4-digit year (a half-typed year no longer wipes the control)', () => {
    const d = new Date(2026, 10, 29, 10, 30)
    d.setFullYear(2)
    expect(localDateTimeText(d)).toBe('0002-11-29T10:30')
    expect(localDateTimeText(new Date(2026, 10, 29, 9, 5))).toBe('2026-11-29T09:05')
  })
  it('the incomplete marker is refused with a clear message and never stored', () => {
    const [field] = normalizeTaskFields([{ key: 'when', label: 'Date & time', type: 'datetime' }]) as TaskFieldDef[]
    expect(validateTaskFieldValues([field], { when: INCOMPLETE_DATE_VALUE })).toEqual({ when: 'Date & time: enter both a date and a time' })
    expect(coerceTaskFieldValues([field], { when: INCOMPLETE_DATE_VALUE })).toEqual({ when: null })
    // A draft save is not refused for it (stored empty).
    expect(validateTaskFieldValues([field], { when: INCOMPLETE_DATE_VALUE }, { partial: true })).toEqual({})
  })
})
