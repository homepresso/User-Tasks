/**
 * Regression: the Agent-built "Expense claim" app (Nov 29 2026) — its exact
 * Category autocomplete (Expense categories table, filter active = true,
 * an input for the line_items List with an "Add expense" button).
 *
 *  - The lookup returns the row when Active is true (the owner's "nothing
 *    comes through" was the row's Active being false); the designer preview
 *    says when the filter hid every match.
 *  - "Allow free text": the typed value is kept (value and label) on the
 *    input, in the List row the rule adds, and on the server at submit.
 *  - "Category is required" with Required unticked: the message came from the
 *    add_list_row rule's `require` list — now "Fill in Category to add this
 *    expense"; the designer / form show that requirement; the auto-wire takes
 *    `require` from the List columns' Required boxes only.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form JSON */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTableQueryPlan, clearLookupCache, describeLookupFilters, lookupFormField, previewLookup, verifyListLookups } from '@/lib/services/form-lookup'
import { hiddenByFiltersText, toLookupItem, normalizeLookupConfig } from '@/lib/forms/lookup'
import { normalizeTaskFields } from '@/lib/task-field-schema'
import { addRowRequirements, freeTextListColumns, normalizeFormRules } from '@/lib/forms/form-rules'
import { normalizeFieldButtonAction, runFieldButton, type FieldButtonHost } from '@/lib/forms/field-buttons'
import { addRowMissingMessage, addRowNoun } from '@/lib/forms/list-field'
import { wireListButtons } from '@/lib/forms/button-wiring'
import { formRulesProblems } from '@/lib/assistants/tools/build-plan'
import { layoutFormRules } from '@/lib/forms/form-rules'
import type { ServiceContext } from '@/lib/services/context'

const TENANT = 'f6f92f87-0000-4000-8000-000000000001'
const TABLE = '4bf3e00d-0000-4000-8000-000000000002'
const FORM = 'a4320cea-0000-4000-8000-000000000003'
const OWNER = 'a4320cea-0000-4000-8000-0000000000a1'

/** The live config, as the Agent wrote it. */
const CATEGORY_LOOKUP = { source: 'table', table_id: TABLE, search_columns: ['name'], display_columns: ['name'], value_column: 'name', filters: [{ column: 'active', operator: 'eq', value: 'true' }] }
const FIELDS = [
  { key: 'line_items_category', label: 'Category', type: 'lookup', lookup: CATEGORY_LOOKUP },
  { key: 'line_items_description', label: 'Description', type: 'text' },
  { key: 'line_items_amount', label: 'Amount', type: 'currency', currency: 'USD' },
  { key: 'add_item', label: 'Add expense', type: 'button', button: { actions: [], style: 'primary', icon: 'plus' } },
  { key: 'line_items', label: 'Expenses', type: 'list', required: true, list: { columns: [
    { key: 'category', label: 'Category', type: 'lookup', required: true, lookup: CATEGORY_LOOKUP },
    { key: 'description', label: 'Description', type: 'text', required: true },
    { key: 'amount', label: 'Amount', type: 'currency', currency: 'USD', required: true },
  ] } },
]
const ADD_RULE = { id: 'r_add_item', name: 'Add expense', event: 'button_click', target: 'add_item', then: [{
  type: 'add_list_row', list_field: 'line_items',
  values: { category: '{{line_items_category}}', description: '{{line_items_description}}', amount: '{{line_items_amount}}' },
  require: ['line_items_category', 'line_items_description', 'line_items_amount'],
}] }
const LAYOUT = { rules: [ADD_RULE] }

type Row = Record<string, any>
/** PostgREST stand-in: `data->>col` reads text (a JSON true reads "true", as in Postgres). */
function fakeDb(tables: Record<string, Row[]>) {
  const get = (row: Row, field: string) => {
    const [col, key] = field.split('->>')
    if (key === undefined) return row[col]
    const v = row[col]?.[key]
    return v === undefined || v === null ? null : String(v)
  }
  return {
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      let limit = Infinity
      let single = false
      const api: any = {
        select() { return api },
        eq(f: string, v: unknown) { filters.push((r) => String(get(r, f)) === String(v)); return api },
        in(f: string, vs: unknown[]) { filters.push((r) => vs.map(String).includes(String(get(r, f)))); return api },
        or(expr: string) {
          const parts = [...expr.matchAll(/([^,]+?)\.ilike\."((?:[^"\\]|\\.)*)"/g)].map((m) => ({ f: m[1], text: m[2].replace(/\\(.)/g, '$1').replace(/%/g, '').toLowerCase() }))
          filters.push((r) => parts.some((p) => String(get(r, p.f) ?? '').toLowerCase().includes(p.text)))
          return api
        },
        order() { return api },
        limit(n: number) { limit = n; return api },
        abortSignal() { return api },
        maybeSingle() { single = true; return api },
        then(resolve: (v: unknown) => unknown) {
          const rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r))).slice(0, limit)
          return Promise.resolve(single ? { data: rows[0] ?? null, error: null } : { data: rows, error: null }).then(resolve)
        },
      }
      return api
    },
  }
}

function seed(active: boolean) {
  return {
    custom_tables: [{ id: TABLE, tenant_id: TENANT, columns: [{ key: 'id', type: 'number' }, { key: 'date_created', type: 'date' }, { key: 'name', type: 'text' }, { key: 'active', type: 'boolean' }] }],
    custom_table_rows: [{ id: 'r1', tenant_id: TENANT, table_id: TABLE, data: { active, date_created: '2026-11-29', id: 1, name: 'Lunch' } }],
    forms: [{ id: FORM, tenant_id: TENANT, fields: FIELDS, layout: LAYOUT, updated_by: OWNER, created_by: OWNER }],
    object_permissions: [],
  }
}

let db: ReturnType<typeof fakeDb>
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig() as object), serviceRoleClient: async () => db }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => db }))
// Per-item grants: the table has none (unrestricted), as on the live tenant.
vi.mock('@/lib/services/object-access', async (orig) => ({ ...(await orig() as object), canAccessObject: async () => true, delegatedMayUse: async () => true }))

const ctx = (permissions: string[]): ServiceContext => ({ supabase: db as any, tenantId: TENANT, actorId: OWNER, permissions: new Set(permissions), authKind: 'session', source: 'ui' })

describe('the Category autocomplete returns the row', () => {
  beforeEach(() => { clearLookupCache() })

  it('the query: search on name, active compared as text "true" (a JSON true reads "true")', () => {
    const plan = buildTableQueryPlan(normalizeLookupConfig(CATEGORY_LOOKUP), ['id', 'date_created', 'name', 'active'], { search: 'lu', values: {} })
    expect(plan.filters).toEqual([{ column: 'data->>active', op: 'eq', value: 'true' }])
    expect(plan.search).toBe('data->>name.ilike."%lu%"')
    expect(toLookupItem(normalizeLookupConfig(CATEGORY_LOOKUP), { active: true, id: 1, name: 'Lunch', row_id: 'r1' })).toMatchObject({ value: 'Lunch', label: 'Lunch' })
  })

  it('Active = true: the designer preview and the form page both suggest Lunch', async () => {
    db = fakeDb(seed(true))
    const preview = await previewLookup(ctx(['forms.edit']), { field: FIELDS[0], query: 'Lu' })
    expect(preview.items.map((i) => i.label)).toEqual(['Lunch'])
    expect(preview.hidden_by_filters).toBeUndefined()
    const page = await lookupFormField(ctx(['forms.submit']), FORM, { field_key: 'line_items_category', query: 'Lu' })
    expect(page.items.map((i) => i.label)).toEqual(['Lunch'])
    // The List's own lookup column (`line_items.category`).
    const column = await lookupFormField(ctx(['forms.submit']), FORM, { field_key: 'line_items.category', query: 'Lu' })
    expect(column.items.map((i) => i.label)).toEqual(['Lunch'])
  })

  it('Active = false: nothing — and the designer preview says the filter hid it', async () => {
    db = fakeDb(seed(false))
    const page = await lookupFormField(ctx(['forms.submit']), FORM, { field_key: 'line_items_category', query: 'Lu' })
    expect(page.items).toEqual([])
    expect(page.hidden_by_filters).toBeUndefined()
    const preview = await previewLookup(ctx(['forms.edit']), { field: FIELDS[0], query: 'Lu' })
    expect(preview.items).toEqual([])
    expect(preview.hidden_by_filters).toEqual({ count: 1, filters: 'Active = true' })
    expect(hiddenByFiltersText(preview.hidden_by_filters!)).toBe("No matches: 1 row is hidden by this lookup's filter (Active = true)")
    expect(hiddenByFiltersText({ count: 20, more: true, filters: 'Active = true' })).toBe("No matches: 20+ rows are hidden by this lookup's filter (Active = true)")
    expect(describeLookupFilters([{ column: 'cost_centre', operator: 'neq', value: 'X' }, { column: 'code', operator: 'is_set' }])).toBe('Cost centre ≠ X, Code is set')
  })
})

describe('Allow free text', () => {
  const freeFields = normalizeTaskFields(FIELDS.map((f) => (f.key === 'line_items_category' ? { ...f, lookup: { ...CATEGORY_LOOKUP, allow_free_text: true } } : f)))

  it('an input with free text makes the List column it fills take free text too', () => {
    expect([...freeTextListColumns(LAYOUT, freeFields)]).toEqual(['line_items.category'])
    expect([...freeTextListColumns(LAYOUT, normalizeTaskFields(FIELDS))]).toEqual([])
  })

  it('submit: a typed category is accepted (its own label) instead of "must be one of the suggestions"', async () => {
    db = fakeDb(seed(true))
    const rows = { line_items: [{ category: 'Team dinner', category_label: 'forged', description: 'Dinner', amount: 80 }, { category: 'Lunch', description: 'Lunch', amount: 20 }] }
    const strict = await verifyListLookups(db as any, TENANT, normalizeTaskFields(FIELDS), rows, { strict: true, mayUse: async () => true, layout: LAYOUT })
    expect(strict.errors.line_items).toMatch(/row 1: Category must be one of the suggestions/)
    const free = await verifyListLookups(db as any, TENANT, freeFields, rows, { strict: true, mayUse: async () => true, layout: LAYOUT })
    expect(free.errors).toEqual({})
    expect((free.values.line_items as any[]).map((r) => r.category_label)).toEqual(['Team dinner', 'Lunch'])
    // The column's own Allow free text works without a rule.
    const ownFields = normalizeTaskFields(FIELDS.map((f) => (f.key === 'line_items' ? { ...f, list: { columns: f.list!.columns.map((c) => (c.key === 'category' ? { ...c, lookup: { ...CATEGORY_LOOKUP, allow_free_text: true } } : c)) } } : f)))
    expect((await verifyListLookups(db as any, TENANT, ownFields, rows, { strict: true, mayUse: async () => true })).errors).toEqual({})
  })

  it('the Add expense rule carries the typed text into the row as value and label', async () => {
    const t = host({ line_items_category: 'Team dinner', line_items_category_label: 'Team dinner', line_items_description: 'Dinner', line_items_amount: '80', line_items: [] }, freeFields)
    const run = await runFieldButton({ actions: [action()] }, t.h, { extras: { event: { button: 'add_item' } } })
    expect(run.stopped).toBeUndefined()
    expect(t.values.line_items).toEqual([expect.objectContaining({ category: 'Team dinner', category_label: 'Team dinner', description: 'Dinner', amount: 80 })])
  })
})

const action = () => normalizeFieldButtonAction(ADD_RULE.then[0], { rule: true })!
function host(initial: Record<string, unknown>, fields = normalizeTaskFields(FIELDS)) {
  let values = initial
  const errors: Record<string, string> = {}
  const messages: string[] = []
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const h: FieldButtonHost = {
    values: () => values, state: () => ({ flags: {}, hidden: [] }), setValues: (p) => { values = { ...values, ...p } }, setState: () => {}, flush: async () => {},
    goTo: () => true, next: () => true, back: () => true, validate: () => true, submit: () => true, saveDraft: () => true, print: () => {}, openLink: () => true,
    message: (m) => { messages.push(m) }, fieldError: (f, m) => { errors[f] = m },
    editableKeys: new Set(fields.map((f) => f.key)), blank: (k) => (byKey.get(k)?.type === 'list' ? [] : null), field: (k) => byKey.get(k),
  }
  return { h, get values() { return values }, errors, messages }
}

describe('"Category is required" with Required unticked: the Add expense rule\'s requirement', () => {
  it('the message says what it is for, on the input', async () => {
    const t = host({ line_items_category: null, line_items_description: 'Taxi', line_items_amount: '12', line_items: [] })
    expect((await runFieldButton({ actions: [action()] }, t.h, { extras: { event: { button: 'add_item' } } })).stopped).toBe('row_invalid')
    expect(t.errors).toEqual({ line_items_category: 'Fill in Category to add this expense' })
    expect(t.values.line_items).toEqual([])
    // Without per-field errors: one message.
    const u = host({ line_items: [] })
    delete (u.h as any).fieldError
    await runFieldButton({ actions: [action()] }, u.h, { extras: { event: { button: 'add_item' } } })
    expect(u.messages).toEqual(['Fill in Category, Description and Amount to add this expense'])
  })

  it('what a row is called: the button after "Add", else the List singular, else "row"', () => {
    expect(addRowNoun('Add expense', 'Expenses')).toBe('expense')
    expect(addRowNoun('Add an item', 'Line items')).toBe('item')
    expect(addRowNoun('Add to list', 'Line items')).toBe('item')
    expect(addRowNoun('+', 'Expenses')).toBe('expense')
    expect(addRowNoun(undefined, '')).toBe('row')
    expect(addRowMissingMessage(['Date', 'Amount'], 'expense')).toBe('Fill in Date and Amount to add this expense')
  })

  it('the designer / form see the requirement (input → the rule that needs it)', () => {
    const needs = addRowRequirements({ rules: normalizeFormRules([ADD_RULE]) }, FIELDS)
    expect([...needs.keys()]).toEqual(['line_items_category', 'line_items_description', 'line_items_amount'])
    expect(needs.get('line_items_category')).toEqual([{ rule_id: 'r_add_item', rule_name: 'Add expense', list_field: 'line_items', button: 'add_item' }])
    expect(addRowRequirements({ rules: [{ ...ADD_RULE, disabled: true }] }, FIELDS).size).toBe(0)
  })

  it('auto-wire: require = the inputs of the List\'s required columns only (an input\'s own Required box does not add to it)', () => {
    const fields = FIELDS.map((f) => (f.key === 'line_items' ? { ...f, list: { columns: f.list!.columns.map((c) => (c.key === 'category' ? c : { ...c, required: undefined })) } } : f.key === 'line_items_description' ? { ...f, required: true } : f))
    const wired = wireListButtons(fields, null)
    expect((layoutFormRules(wired.layout)[0].then[0] as any).require).toEqual(['line_items_category'])
  })

  it('the Agent\'s self-check: a required staging input would block submitting', () => {
    const fields = normalizeTaskFields(FIELDS.map((f) => (f.key === 'line_items_category' ? { ...f, required: true } : f)))
    expect(formRulesProblems(fields, LAYOUT).join('\n')).toMatch(/field "line_items_category": it only stages rows for "line_items".*drop required on the input/)
    expect(formRulesProblems(normalizeTaskFields(FIELDS), LAYOUT).join('\n')).not.toMatch(/only stages rows/)
  })
})
