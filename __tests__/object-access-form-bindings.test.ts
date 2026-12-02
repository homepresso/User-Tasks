/**
 * Object grants on FORM saves (lib/services/object-bindings
 * assertFormObjectsBindable): a form reads its lookups, option sources,
 * Data table fields and dynamic values on its author's authority (open
 * access, anonymous read, a task's lookups), so binding a RESTRICTED data
 * table, API reference (its integration) or report into a form needs a grant
 * on it — at create, update, design-draft save and version restore, for
 * every caller (the designer's actions, REST, MCP and the Agent all use
 * these services). Bindings the form (or its draft) already has are not
 * re-checked; a granted person and an owner / admin save as before;
 * unrestricted objects never block.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import type { ServiceContext } from '@/lib/services/context'
import * as forms from '@/lib/services/forms'
import * as drafts from '@/lib/services/form-design-drafts'
import { formObjectBindings } from '@/lib/services/object-bindings'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const PAYROLL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OPEN_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const BANK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const BANK_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const SALARY_REPORT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const FORM = '44444444-4444-4444-8444-444444444444'

const grant = (type: string, id: string) => ({
  id: `${type}-${id}`, tenant_id: T, object_type: type, object_id: id, user_id: GRANTED, role_id: null, team_id: null,
  can_view: true, can_edit: false, can_delete: false, can_execute: true,
})

const PLAIN = [{ key: 'reason', label: 'Reason', type: 'text' }]
const lookupOn = (table: string) => ({ key: 'employee', label: 'Employee', type: 'lookup', lookup: { source: 'table', table_id: table, search_columns: ['name'], display_columns: ['name'], value_column: 'name' } })
const optionsFrom = (table: string) => ({ key: 'grade', label: 'Grade', type: 'choice', options: [], options_source: { table_id: table, column: 'name' } })
const referenceLookup = { key: 'account', label: 'Account', type: 'lookup', lookup: { source: 'reference', reference_id: BANK_REF, display_fields: ['name'], value_field: 'id' } }

function seed(fields: unknown[] = PLAIN) {
  return createMemorySupabase({
    tenants: [{ id: T, name: 'A', settings: {} }],
    users: [{ id: OUTSIDER, display_name: 'Olive' }, { id: GRANTED, display_name: 'Gita' }],
    user_memberships: [OUTSIDER, GRANTED].map((user_id) => ({ tenant_id: T, user_id, is_active: true })),
    user_roles: [], user_teams: [], teams: [],
    custom_tables: [
      { id: PAYROLL, tenant_id: T, name: 'Payroll', columns: [{ key: 'name', name: 'Name', type: 'text' }] },
      { id: OPEN_TABLE, tenant_id: T, name: 'FAQ', columns: [{ key: 'name', name: 'Name', type: 'text' }] },
    ],
    integrations: [{ id: BANK, tenant_id: T, name: 'Bank' }],
    integration_references: [{ id: BANK_REF, tenant_id: T, name: 'Accounts', integration_id: BANK }],
    reports: [{ id: SALARY_REPORT, tenant_id: T, name: 'Salaries', is_shared: true }],
    object_permissions: [grant('data_table', PAYROLL), grant('integration', BANK), grant('report', SALARY_REPORT)],
    forms: [{ id: FORM, tenant_id: T, name: 'Pay change', description: null, tags: [], fields, layout: null, theme: { source: 'workspace' }, buttons: null, header: null, version: 1, created_at: '2026-01-01', updated_at: '2026-01-01' }],
    form_versions: [
      { id: 'v1', tenant_id: T, form_id: FORM, version: 1, name: 'Pay change', fields, layout: null, theme: { source: 'workspace' }, buttons: null, header: null, created_at: '2026-01-01' },
      { id: 'v0', tenant_id: T, form_id: FORM, version: 0, name: 'Pay change', fields: [lookupOn(PAYROLL)], layout: null, theme: { source: 'workspace' }, buttons: null, header: null, created_at: '2025-12-01' },
    ],
    form_design_drafts: [], form_design_draft_reviewers: [], form_themes: [], workspace_themes: [], workflows: [], workflow_versions: [], notifications: [],
  }, { uuids: true })
}

const PERMS = ['forms.view', 'forms.edit', 'data.view', 'integrations.view', 'integrations.test', 'reports.view']
const ctx = (db: unknown, actorId: string, extra: string[] = []): ServiceContext => ({ supabase: db as any, db: db as any, tenantId: T, actorId, permissions: new Set([...PERMS, ...extra]), authKind: 'api_key', source: 'api' }) as unknown as ServiceContext

const RESTRICTED = /This form uses restricted objects you have no grant on .*ask an owner or admin/

describe('what a form binds', () => {
  it('finds tables, references and reports in fields, List columns, dynamic values, rules and buttons', () => {
    const found = formObjectBindings({
      fields: [
        lookupOn(PAYROLL),
        { key: 'items', label: 'Items', type: 'list', list: { columns: [{ key: 'acct', type: 'lookup', lookup: { source: 'reference', reference_id: BANK_REF } }] } },
        { key: 'chart', label: 'Chart', type: 'report', report: { report_id: SALARY_REPORT } },
        { key: 'level', label: 'Level', type: 'choice', dynamic: { options: { kind: 'table', table_id: OPEN_TABLE, value: 'name' } } },
      ],
      layout: { rules: [{ id: 'r1', name: 'Save row', then: [{ type: 'table_create', table_id: PAYROLL }] }] },
    }).map((b) => `${b.kind}:${b.id}`).sort()
    expect(found).toEqual([`data_table:${OPEN_TABLE}`, `data_table:${PAYROLL}`, `reference:${BANK_REF}`, `report:${SALARY_REPORT}`].sort())
  })
})

describe('form create / update (REST, MCP, the Agent, the designer without drafts)', () => {
  it('a person outside the grants cannot create a form with a lookup on a restricted table', async () => {
    const db = seed()
    await expect(forms.createForm(ctx(db, OUTSIDER), { name: 'Raise', fields: [lookupOn(PAYROLL)] } as any))
      .rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(RESTRICTED) })
    expect(db.tables.forms).toHaveLength(1)
  })

  it('…nor add an option source on one to an existing form', async () => {
    const db = seed()
    await expect(forms.updateForm(ctx(db, OUTSIDER), FORM, { fields: [...PLAIN, optionsFrom(PAYROLL)] }))
      .rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/a data table in the field “Grade”/) })
    expect(db.tables.forms[0].fields).toEqual(PLAIN)
  })

  it('a granted person and an owner / admin bind it; an unrestricted table never blocks', async () => {
    expect((await forms.createForm(ctx(seed(), GRANTED), { name: 'Raise', fields: [lookupOn(PAYROLL)] } as any)).id).toBeTruthy()
    expect((await forms.createForm(ctx(seed(), OUTSIDER, ['team.change_roles']), { name: 'Raise', fields: [lookupOn(PAYROLL)] } as any)).id).toBeTruthy()
    expect((await forms.createForm(ctx(seed(), OUTSIDER), { name: 'FAQ', fields: [lookupOn(OPEN_TABLE)] } as any)).id).toBeTruthy()
  })

  it('a binding the form already has is not re-checked (editing around it saves)', async () => {
    const db = seed([lookupOn(PAYROLL)])
    const saved = await forms.updateForm(ctx(db, OUTSIDER), FORM, { fields: [lookupOn(PAYROLL), ...PLAIN] })
    expect(saved.version_changed).toBe(true)
  })
})

describe('the designer: design-draft save and restore', () => {
  it('saving a draft that adds a reference lookup on a restricted integration is refused; nothing is stored', async () => {
    const db = seed()
    await expect(drafts.saveDesignDraft(ctx(db, OUTSIDER), FORM, { fields: [...PLAIN, referenceLookup] }))
      .rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/an API reference in the field “Account”/) })
    expect(db.tables.form_design_drafts).toHaveLength(0)
    const ok = await drafts.saveDesignDraft(ctx(db, GRANTED), FORM, { fields: [...PLAIN, referenceLookup] })
    expect(ok.mode).toBe('draft')
  })

  it('a draft that already holds the binding (saved by a granted person) can be edited further by others', async () => {
    const db = seed()
    await drafts.saveDesignDraft(ctx(db, GRANTED), FORM, { fields: [...PLAIN, lookupOn(PAYROLL)] })
    const again = await drafts.saveDesignDraft(ctx(db, OUTSIDER), FORM, { fields: [lookupOn(PAYROLL)] })
    expect(again.mode).toBe('draft')
  })

  it('restoring an old version that binds a restricted table needs the grant', async () => {
    const db = seed()
    await expect(drafts.restoreFormVersionAsDraft(ctx(db, OUTSIDER), FORM, 0)).rejects.toMatchObject({ code: 'forbidden' })
    expect(db.tables.form_design_drafts).toHaveLength(0)
    expect((await drafts.restoreFormVersionAsDraft(ctx(db, GRANTED), FORM, 0)).restored_version).toBe(0)
  })
})
