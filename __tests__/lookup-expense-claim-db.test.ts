/**
 * The Agent-built "Expense claim" Category autocomplete against a real
 * database (DB_PROVIDER=postgres; per-item grant checks run for real): the
 * exact live config (Expense categories, filter active = true, value / shown
 * column name) suggests the row — as the form owner in the designer preview,
 * as a member on the form's page, inside a task — and returns nothing while
 * the row's Active is false (the preview then says the filter hid it). An
 * anonymous visitor gets nothing (no "Allow anonymous read"). A typed
 * category passes submit when the input allows free text.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (a migrated throwaway database).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import { getServiceDb } from '@/lib/providers/db'
import type { ServiceContext } from '@/lib/services/context'

/* eslint-disable @typescript-eslint/no-explicit-any */

let serviceClient: unknown
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => serviceClient }))

const DB_URL = process.env.EVENT_STREAM_DB_URL
const id = (n: number) => `e9e00000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const TENANT = id(0xa)
// Distinct first 8 characters: each user's personal workspace slug is personal-<first 8>.
const OWNER = 'e9e000b1-0000-4000-8000-0000000000b1'
const MEMBER = 'e9e000b2-0000-4000-8000-0000000000b2'
const TABLE = id(0x10)
const FORM = id(0x20)
const TASK = id(0x30)

const LOOKUP = { source: 'table', table_id: TABLE, search_columns: ['name'], display_columns: ['name'], value_column: 'name', filters: [{ column: 'active', operator: 'eq', value: 'true' }] }
const FIELDS = [
  { key: 'line_items_category', label: 'Category', type: 'lookup', lookup: LOOKUP },
  { key: 'line_items_description', label: 'Description', type: 'text' },
  { key: 'line_items_amount', label: 'Amount', type: 'currency', currency: 'USD' },
  { key: 'add_item', label: 'Add expense', type: 'button', button: { actions: [], style: 'primary' } },
  { key: 'line_items', label: 'Expenses', type: 'list', list: { columns: [
    { key: 'category', label: 'Category', type: 'lookup', required: true, lookup: LOOKUP },
    { key: 'description', label: 'Description', type: 'text', required: true },
    { key: 'amount', label: 'Amount', type: 'currency', currency: 'USD', required: true },
  ] } },
]
const LAYOUT = { rules: [{ id: 'r_add_item', name: 'Add expense', event: 'button_click', target: 'add_item', then: [{ type: 'add_list_row', list_field: 'line_items', values: { category: '{{line_items_category}}', description: '{{line_items_description}}', amount: '{{line_items_amount}}' }, require: ['line_items_category', 'line_items_description', 'line_items_amount'] }] }] }

describe.skipIf(!DB_URL)('Expense claim Category autocomplete (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows
  const ctx = (actorId: string, permissions: string[]): ServiceContext => ({ supabase: serviceClient as any, db: serviceClient as any, tenantId: TENANT, actorId, permissions: new Set(permissions), authKind: 'session', source: 'ui' })

  async function cleanup() {
    for (const t of ['tasks', 'form_versions', 'forms', 'custom_table_rows', 'custom_tables', 'object_permissions', 'audit_log']) await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
    const personal = (await q('SELECT tenant_id FROM public.users WHERE id = ANY($1::uuid[])', [[OWNER, MEMBER]]).catch(() => [])).map((r: any) => r.tenant_id)
    await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[OWNER, MEMBER]]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1::uuid[])', [[TENANT, ...personal.filter((t: string | null) => t && t !== TENANT)]]).catch(() => undefined)
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    await q(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Expense lookup', 'expense-lookup-test')`, [TENANT])
    for (const [user, email, role] of [[OWNER, 'owner@lookup-owner.test', 'admin'], [MEMBER, 'member@lookup-member.test', 'member']]) {
      await q(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [user, email])
      await q(`INSERT INTO public.user_memberships (user_id, tenant_id, role) VALUES ($1, $2, $3) ON CONFLICT (user_id, tenant_id) DO NOTHING`, [user, TENANT, role])
      await q('UPDATE public.users SET current_tenant_id = $2 WHERE id = $1', [user, TENANT])
    }
    const columns = [{ key: 'id', name: 'id', type: 'number' }, { key: 'date_created', name: 'date_created', type: 'date' }, { key: 'name', name: 'name', type: 'text' }, { key: 'active', name: 'active', type: 'boolean' }]
    await q(`INSERT INTO public.custom_tables (id, tenant_id, name, slug, columns) VALUES ($1, $2, 'Expense categories', 'expense-categories-lookup-test', $3)`, [TABLE, TENANT, JSON.stringify(columns)])
    await q(`INSERT INTO public.custom_table_rows (tenant_id, table_id, data) VALUES ($1, $2, $3)`, [TENANT, TABLE, JSON.stringify({ active: false, date_created: '2026-11-29', id: 1, name: 'Lunch' })])
    await q(`INSERT INTO public.forms (id, tenant_id, name, fields, layout, created_by) VALUES ($1, $2, 'Expense claim', $3, $4, $5)`, [FORM, TENANT, JSON.stringify(FIELDS), JSON.stringify(LAYOUT), OWNER])
    await q(`INSERT INTO public.tasks (id, tenant_id, title, status, assignee_id, metadata) VALUES ($1, $2, 'Expense claim', 'todo', $3, $4)`, [TASK, TENANT, MEMBER, JSON.stringify({ fields: FIELDS, form_layout: LAYOUT, template_values: {} })])
    serviceClient = getServiceDb()
  }, 60_000)
  afterAll(async () => { await cleanup(); await db.end() })

  it('Active false: nothing anywhere; the designer preview says the filter hid the row', async () => {
    const { previewLookup, lookupFormField, lookupTaskField } = await import('@/lib/services/form-lookup')
    const preview = await previewLookup(ctx(OWNER, ['forms.edit']), { field: FIELDS[0], query: 'Lu' })
    expect(preview.items).toEqual([])
    expect(preview.hidden_by_filters).toEqual({ count: 1, filters: 'Active = true' })
    expect((await lookupFormField(ctx(MEMBER, ['forms.submit']), FORM, { field_key: 'line_items_category', query: 'Lu' })).items).toEqual([])
    expect((await lookupTaskField(ctx(MEMBER, ['tasks.complete']), TASK, { field_key: 'line_items_category', query: 'Lu' })).items).toEqual([])
  })

  it('Active true (a JSON boolean): Lunch for the owner\'s preview, a member on the form page, the List column and the task', async () => {
    await q(`UPDATE public.custom_table_rows SET data = jsonb_set(data, '{active}', 'true'::jsonb) WHERE table_id = $1`, [TABLE])
    const { previewLookup, lookupFormField, lookupTaskField } = await import('@/lib/services/form-lookup')
    const labels = (r: { items: Array<{ label: string }> }) => r.items.map((i) => i.label)
    expect(labels(await previewLookup(ctx(OWNER, ['forms.edit']), { field: FIELDS[0], query: 'Lu' }))).toEqual(['Lunch'])
    // Nothing typed: below the default minimum (1 character) — the field asks for a character first.
    expect(await previewLookup(ctx(OWNER, ['forms.edit']), { field: FIELDS[0], query: '' })).toEqual({ items: [], too_short: true })
    expect(labels(await lookupFormField(ctx(MEMBER, ['forms.submit']), FORM, { field_key: 'line_items_category', query: 'lunch' }))).toEqual(['Lunch'])
    expect(labels(await lookupFormField(ctx(MEMBER, ['forms.submit']), FORM, { field_key: 'line_items.category', query: 'Lu' }))).toEqual(['Lunch'])
    expect(labels(await lookupTaskField(ctx(MEMBER, ['tasks.complete']), TASK, { field_key: 'line_items_category', query: 'Lu' }))).toEqual(['Lunch'])
    // A public link: refused — the lookup has no "Allow anonymous read".
    const anon: ServiceContext = { supabase: serviceClient as any, db: serviceClient as any, tenantId: TENANT, actorId: null, permissions: new Set(['forms.submit']), authKind: 'anonymous', source: 'ui', anonymous: { formId: FORM, ipHash: 'h' } as any }
    await expect(lookupFormField(anon, FORM, { field_key: 'line_items_category', query: 'Lu' })).rejects.toThrow(/not available on a public form/)
  })

  it('submit: a typed category is refused, unless the Category input allows free text', async () => {
    const { mergeTaskFieldValuesChecked } = await import('@/lib/forms/task-values')
    const rows = { line_items: [{ category: 'Team dinner', description: 'Dinner', amount: 80 }, { category: 'Lunch', description: 'Lunch', amount: 20 }] }
    const strict = await mergeTaskFieldValuesChecked(serviceClient as any, TENANT, { fields: FIELDS, form_layout: LAYOUT }, rows, { taskId: TASK })
    expect(strict.errors.line_items).toMatch(/Category must be one of the suggestions/)
    const free = FIELDS.map((f) => (f.key === 'line_items_category' ? { ...f, lookup: { ...LOOKUP, allow_free_text: true } } : f))
    const ok = await mergeTaskFieldValuesChecked(serviceClient as any, TENANT, { fields: free, form_layout: LAYOUT }, rows, { taskId: TASK })
    expect(ok.errors).toEqual({})
    expect((ok.templateValues.line_items as any[]).map((r) => [r.category, r.category_label])).toEqual([['Team dinner', 'Team dinner'], ['Lunch', 'Lunch']])
  })
})
