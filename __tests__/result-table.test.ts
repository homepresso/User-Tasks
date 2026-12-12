import { describe, expect, it } from 'vitest'
import {
  columnNameFor, defaultColumns, levelFields, levelOptions, pagingSummary, resultCell, resultCellText, resultTable, suggestLevel,
} from '@/lib/data-sources/result-table'

const wrapper = {
  data: {
    items: [
      { id: 1, name: 'Acme', owner: { name: 'Ann', email: 'a@x.io' }, tags: ['a', 'b'] },
      { id: 2, name: 'Bolt', owner: { name: 'Bob' }, tags: [] },
    ],
    total: 2,
    next: 'https://api.example.com/items?page=2',
  },
  links: [{ rel: 'self', href: '/x' }],
}

describe('resultTable', () => {
  it('an array of records → rows, nested objects flattened one level', () => {
    const t = resultTable([{ id: 1, owner: { name: 'Ann' } }, { id: 2, owner: { name: 'Bob' } }])
    expect(t.mode).toBe('rows')
    expect(t.rowsPath).toBe('')
    expect(t.columns.map((c) => c.key)).toEqual(['id', 'owner.name'])
    expect(t.total).toBe(2)
    expect(resultCell(t.rows[1], 'owner.name')).toBe('Bob')
  })

  it('a wrapper → the best list of records, every list offered, paging kept', () => {
    const t = resultTable(wrapper)
    expect(t.mode).toBe('rows')
    expect(t.rowsPath).toBe('data.items')
    expect(t.levels.map((l) => l.path)).toEqual(expect.arrayContaining(['data.items', 'links']))
    expect(t.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['id', 'name', 'owner.name', 'tags']))
    expect(t.paging.map((p) => p.kind)).toEqual(expect.arrayContaining(['total', 'next_link']))
  })

  it('an explicit level wins; "" shows the object as one record', () => {
    expect(resultTable(wrapper, { rowsPath: 'links' }).rows).toHaveLength(1)
    const rec = resultTable({ id: 7, name: 'Acme', address: { city: 'Austin' } })
    expect(rec.mode).toBe('record')
    expect(rec.rows).toEqual(expect.arrayContaining([{ field: 'id', value: 7 }, { field: 'address.city', value: 'Austin' }]))
    expect(resultTable(wrapper, { rowsPath: '' }).mode).toBe('record')
  })

  it('a record with a list of values stays a record', () => {
    expect(resultTable({ id: 1, tags: ['a', 'b'] }).mode).toBe('record')
  })

  it('an object level → one record', () => {
    const t = resultTable({ data: { user: { id: 1, name: 'Ann' } } }, { rowsPath: 'data.user' })
    expect(t.mode).toBe('record')
    expect(t.rowsPath).toBe('data.user')
  })

  it('primitives and empties', () => {
    expect(resultTable(42).mode).toBe('value')
    expect(resultTable('hello').value).toBe('hello')
    expect(resultTable(null).mode).toBe('empty')
    expect(resultTable([1, 2, 3]).columns.map((c) => c.key)).toEqual(['value'])
  })

  it('nested-by-source rows (legacy objects) get grouped columns', () => {
    const t = resultTable([{ customers: { id: 1, name: 'Acme' }, orders: { total: 5 } }, { customers: { id: 2, name: 'Bolt' }, orders: null }])
    expect(t.columns.map((c) => [c.key, c.group])).toEqual([['customers.id', 'customers'], ['customers.name', 'customers'], ['orders.total', 'orders']])
  })

  it('caps rows and columns', () => {
    const rows = Array.from({ length: 250 }, (_, i) => Object.fromEntries(Array.from({ length: 70 }, (_, j) => [`c${j}`, i])))
    const t = resultTable(rows)
    expect(t.rows).toHaveLength(100)
    expect(t.total).toBe(250)
    expect(t.columns).toHaveLength(60)
    expect(t.columnsTruncated).toBe(true)
  })

  it('cell text', () => {
    expect(resultCellText(null)).toBe('—')
    expect(resultCellText([1, 2])).toBe('[…] 2 items')
    expect(resultCellText({ a: 1 })).toBe('{…} 1 field')
    expect(resultCellText('x'.repeat(300)).length).toBe(200)
  })
})

describe('levels and columns', () => {
  it('levelOptions: the whole value, lists and objects', () => {
    const levels = levelOptions(wrapper)
    expect(levels[0]).toMatchObject({ path: '', kind: 'object' })
    expect(levels.find((l) => l.path === 'data.items')).toMatchObject({ kind: 'records', count: 2 })
    expect(levels.find((l) => l.path === 'data')).toMatchObject({ kind: 'object' })
    expect(suggestLevel(wrapper)).toBe('data.items')
    expect(suggestLevel([{ a: 1 }])).toBe('')
  })

  it('levelFields: fields of the rows at a level, across items', () => {
    const fields = levelFields(wrapper, 'data.items').map((f) => f.path)
    expect(fields).toEqual(expect.arrayContaining(['id', 'name', 'owner.name', 'owner.email', 'tags']))
    expect(levelFields({ user: { id: 1 } }, 'user').map((f) => f.path)).toEqual(['id'])
    expect(levelFields(wrapper, 'nope')).toEqual([])
  })

  it('column names are unique', () => {
    expect(columnNameFor('customer.name', ['name'])).toBe('customer_name')
    expect(defaultColumns([{ path: 'a.name', type: 'string' }, { path: 'b.name', type: 'string' }]).map((c) => c.name)).toEqual(['name', 'b_name'])
  })

  it('pagingSummary', () => {
    const s = pagingSummary(wrapper)
    expect(s.pages).toBe(true)
    expect(s.nextLink?.path).toBe('data.next')
    expect(s.total?.path).toBe('data.total')
    expect(pagingSummary([1]).pages).toBe(false)
  })
})
