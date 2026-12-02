/**
 * Object grants on a SUBMISSION's server-side confirmations
 * (lib/forms/task-values mergeTaskFieldValuesChecked → lib/services/
 * object-access-forms submissionSourceGate): lookup values, List lookup
 * cells and dynamic options are re-read from their source when a task is
 * completed or a form submitted. That re-read follows the same delegated
 * rule as the search / read that offered the values:
 *  - an unrestricted source: confirmed as before;
 *  - a restricted one: the person submitting if they hold the grant, else
 *    whoever vouches — a task's workflow publisher, a reusable form's
 *    author; anonymous visitors always need a voucher;
 *  - nobody holds it: the value is NOT confirmed (an error on completion,
 *    no item on a draft save) and the source isn't queried.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fakes */
import { describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => service.client }))

import { createFakeSupabase } from './helpers/fake-supabase'
import { mergeTaskFieldValuesChecked } from '@/lib/forms/task-values'
import { submissionSourceGate } from '@/lib/services/object-access-forms'
import type { ServiceContext } from '@/lib/services/context'

const T = '0a000000-0000-4000-8000-000000000001'
const PUBLISHER = '0b000000-0000-4000-8000-000000000001'
const OUTSIDER = '0b000000-0000-4000-8000-000000000002'
const GRANTED = '0b000000-0000-4000-8000-000000000003'
const TBL = '0c000000-0000-4000-8000-000000000001'
const OPEN_TBL = '0c000000-0000-4000-8000-000000000002'
const FORM = '10000000-0000-4000-8000-000000000001'
const TASK = '10000000-0000-4000-8000-000000000002'
const VERSION = '10000000-0000-4000-8000-000000000003'
const RUN = '10000000-0000-4000-8000-000000000004'

const grantTo = (user: string) => ({ tenant_id: T, object_type: 'data_table', object_id: TBL, user_id: user, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false })

function seed(opts: { grantee?: string | null; publisher?: string; formAuthor?: string } = {}) {
  const fake = createFakeSupabase({
    user_memberships: [PUBLISHER, OUTSIDER, GRANTED].map((u) => ({ tenant_id: T, user_id: u, is_active: true })),
    user_roles: [], user_teams: [], teams: [],
    custom_tables: [
      { id: TBL, tenant_id: T, name: 'Payroll', columns: [{ key: 'name', name: 'Name' }] },
      { id: OPEN_TBL, tenant_id: T, name: 'Open', columns: [{ key: 'name', name: 'Name' }] },
    ],
    custom_table_rows: [
      { id: '0d000000-0000-4000-8000-000000000001', tenant_id: T, table_id: TBL, data: { name: 'Ana' }, created_at: '2026-01-01' },
      { id: '0d000000-0000-4000-8000-000000000002', tenant_id: T, table_id: OPEN_TBL, data: { name: 'Ana' }, created_at: '2026-01-01' },
    ],
    forms: [{ id: FORM, tenant_id: T, created_by: opts.formAuthor ?? OUTSIDER, updated_by: opts.formAuthor ?? OUTSIDER }],
    tasks: [{ id: TASK, tenant_id: T, workflow_run_id: RUN, created_by: OUTSIDER }],
    workflow_runs: [{ id: RUN, tenant_id: T, version_id: VERSION, started_by: OUTSIDER }],
    workflow_versions: [{ id: VERSION, tenant_id: T, published_by: opts.publisher ?? OUTSIDER }],
    object_permissions: opts.grantee === null ? [] : [grantTo(opts.grantee ?? GRANTED)],
  })
  service.client = fake.client
  return fake
}

const lookupField = (table: string) => ({ key: 'employee', label: 'Employee', type: 'lookup', lookup: { source: 'table', table_id: table, search_columns: ['name'], display_columns: ['name'], value_column: 'name' } })
const choiceFromTable = { key: 'who', label: 'Who', type: 'choice', options: [], dynamic: { options: { kind: 'table', table_id: TBL, value: 'name', open_access: true } } }

const complete = (fields: unknown[], values: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  mergeTaskFieldValuesChecked(service.client as any, T, { fields }, values, { taskId: TASK, actorId: OUTSIDER, ruleTarget: { task_id: TASK }, ...extra } as any)

const tableReads = (fake: ReturnType<typeof createFakeSupabase>) => fake.count('custom_table_rows', 'select')

describe('task completion: lookup confirmations', () => {
  it('a restricted table nobody involved holds a grant on: the value is not confirmed, and the rows are not read', async () => {
    const fake = seed()
    const { errors, templateValues } = await complete([lookupField(TBL)], { employee: 'Ana' })
    expect(errors.employee).toMatch(/restricted/)
    expect(templateValues.employee_item ?? null).toBeNull()
    expect(tableReads(fake)).toBe(0)
  })

  it('confirmed when the workflow publisher vouches, or the completer holds the grant', async () => {
    seed({ publisher: GRANTED })
    expect((await complete([lookupField(TBL)], { employee: 'Ana' })).errors).toEqual({})
    seed({ grantee: OUTSIDER })
    const done = await complete([lookupField(TBL)], { employee: 'Ana' })
    expect(done.errors).toEqual({})
    expect(done.templateValues.employee_item).toMatchObject({ name: 'Ana' })
  })

  it('an unrestricted table is confirmed as before', async () => {
    seed()
    expect((await complete([lookupField(OPEN_TBL)], { employee: 'Ana' })).errors).toEqual({})
  })

  it('a draft save resolves nothing from a refused source (no error, no item)', async () => {
    seed()
    const draft = await complete([lookupField(TBL)], { employee: 'Ana' }, { partial: true })
    expect(draft.errors).toEqual({})
    expect(draft.templateValues.employee_item ?? null).toBeNull()
  })
})

describe('dynamic options re-resolved on submit', () => {
  it('a restricted options source offers nothing to judge against unless someone vouches', async () => {
    seed()
    expect((await complete([choiceFromTable], { who: 'Ana' })).errors.who).toMatch(/restricted/)
    seed({ publisher: GRANTED })
    expect((await complete([choiceFromTable], { who: 'Ana' })).errors.who).toBeUndefined()
  })
})

describe('the gate itself (reusable forms, anonymous visitors)', () => {
  const ctxFor = (actorId: string | null, authKind = 'session'): ServiceContext => ({ supabase: service.client, db: service.client, tenantId: T, actorId, permissions: new Set(['forms.submit']), authKind, source: 'ui' }) as unknown as ServiceContext
  const src = { source: 'table', table_id: TBL }

  it("a reusable form's author vouches for its signed-in submitters", async () => {
    const fake = seed({ formAuthor: GRANTED })
    const { formAuthors } = await import('@/lib/services/object-access-forms')
    expect(await submissionSourceGate(fake.client as any, T, { ctx: ctxFor(OUTSIDER) }, () => formAuthors(fake.client as any, T, FORM))(src)).toBe(true)
    const none = seed()
    expect(await submissionSourceGate(none.client as any, T, { ctx: ctxFor(OUTSIDER) }, () => formAuthors(none.client as any, T, FORM))(src)).toBe(false)
  })

  it('an anonymous visitor never counts as a grantee: only a voucher lets it through', async () => {
    const fake = seed({ grantee: OUTSIDER })
    expect(await submissionSourceGate(fake.client as any, T, { ctx: ctxFor(OUTSIDER, 'anonymous'), actorId: OUTSIDER }, async () => [])(src)).toBe(false)
    expect(await submissionSourceGate(fake.client as any, T, { ctx: ctxFor(null, 'anonymous') }, async () => [OUTSIDER])(src)).toBe(true)
  })

  it('grants of another workspace never count', async () => {
    const fake = seed({ grantee: null })
    fake.tables.object_permissions.push({ ...grantTo(GRANTED), tenant_id: '0a000000-0000-4000-8000-000000000009' })
    // Not restricted here (no grant in this workspace): unrestricted.
    expect(await submissionSourceGate(fake.client as any, T, { actorId: OUTSIDER }, async () => [])(src)).toBe(true)
  })
})
