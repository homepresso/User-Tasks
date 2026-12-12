/**
 * Object grants on paths found by the re-scan (2026-11-29):
 *  - composite objects (lib/services/objects): an object over a restricted
 *    table / integration is not found for people outside the grants on get,
 *    update, delete, generate references and test (lists already left it
 *    out); creating, re-sourcing or test-running over a restricted source
 *    is refused;
 *  - packages (lib/services/packages): a preview names a restricted item
 *    "Restricted item" (no row count) for people outside its grants, and a
 *    build that includes one is refused (it would export it, rows included);
 *  - a data-table file cell upload (lib/services/uploads) needs Edit on a
 *    restricted table; the designer's agent-step test (lib/services/
 *    workflow-agent-test) won't sample a restricted table's first row for
 *    someone without View.
 * Granted people and owners / admins work as before.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
const storage = vi.hoisted(() => ({ ensureBucket: vi.fn(async () => {}), put: vi.fn(async () => ({})), publicUrl: vi.fn((bucket: string, path: string) => `http://storage.test/${bucket}/${path}`) }))
vi.mock('@/lib/providers/storage', () => ({ getStorageProvider: async () => storage }))

import { createMemorySupabase } from './fixtures/supabase-memory'
import { createObject, deleteObject, getObject, testObject } from '@/lib/services/objects'
import { buildPackageVersion, previewPackageContents } from '@/lib/services/packages'
import { uploadDataTableFile } from '@/lib/services/uploads'
import { withSampleLookups } from '@/lib/services/workflow-agent-test'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const PAYROLL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OPEN_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const OBJ = 'ffffffff-ffff-4fff-8fff-fffffffffff1'
const OPEN_OBJ = 'ffffffff-ffff-4fff-8fff-fffffffffff2'
const PKG = '99999999-9999-4999-8999-999999999991'

const grant = (type: string, id: string) => ({ id: `${type}-${id}`, tenant_id: T, object_type: type, object_id: id, user_id: GRANTED, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true })
const PERMS = ['integrations.view', 'integrations.edit', 'integrations.test', 'integrations.delete', 'data.view', 'packages.view', 'packages.manage', 'workflows.view', 'agents.view', 'reports.view', 'forms.view', 'settings.view', 'extensibility.view', 'apps.view', 'team.view']
const ctxFor = (db: any, actorId: string, extra: string[] = []): ServiceContext =>
  ({ supabase: db, db, tenantId: T, actorId, permissions: new Set([...PERMS, ...extra]), authKind: 'mcp', source: 'mcp' }) as unknown as ServiceContext

function objectsDb() {
  return createMemorySupabase({
    custom_tables: [{ id: PAYROLL, tenant_id: T, name: 'Payroll', columns: [] }, { id: OPEN_TABLE, tenant_id: T, name: 'FAQ', columns: [] }],
    integration_objects: [{ id: OBJ, tenant_id: T, name: 'Pay join' }, { id: OPEN_OBJ, tenant_id: T, name: 'FAQ join' }],
    integration_object_sources: [
      { object_id: OBJ, source_type: 'table', table_id: PAYROLL, reference_id: null, sort_order: 0 },
      { object_id: OPEN_OBJ, source_type: 'table', table_id: OPEN_TABLE, reference_id: null, sort_order: 0 },
    ],
    integration_references: [], user_roles: [], user_teams: [], teams: [],
    object_permissions: [grant('data_table', PAYROLL)],
  }, { uuids: true })
}

describe('composite objects over restricted sources', () => {
  it('get / test / delete answer not found for a person outside the grants; an open object is unaffected', async () => {
    const fake = objectsDb()
    const ctx = ctxFor(fake, OUTSIDER)
    await expect(getObject(ctx, OBJ)).rejects.toMatchObject({ code: 'not_found' })
    await expect(testObject(ctx, OBJ)).rejects.toMatchObject({ code: 'not_found' })
    await expect(deleteObject(ctx, OBJ)).rejects.toMatchObject({ code: 'not_found' })
    expect(fake.tables.integration_objects).toHaveLength(2)
    expect((await getObject(ctx, OPEN_OBJ)).name).toBe('FAQ join')
  })

  it('creating an object over a restricted table, or test-running unsaved sources over one, is refused', async () => {
    const fake = objectsDb()
    const ctx = ctxFor(fake, OUTSIDER)
    const sources = [{ source_type: 'table', table_id: PAYROLL, alias: 'pay', is_primary: true }]
    await expect(createObject(ctx, { name: 'Sneaky', sources })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(testObject(ctx, null, { sources })).rejects.toMatchObject({ code: 'forbidden' })
    expect(fake.tables.integration_objects).toHaveLength(2)
  })

  it('a granted person and an owner / admin open it', async () => {
    expect((await getObject(ctxFor(objectsDb(), GRANTED), OBJ)).name).toBe('Pay join')
    expect((await getObject(ctxFor(objectsDb(), OUTSIDER, ['team.change_roles']), OBJ)).name).toBe('Pay join')
  })
})

function packagesDb() {
  return createMemorySupabase({
    custom_tables: [
      { id: PAYROLL, tenant_id: T, name: 'Payroll', slug: 'payroll', columns: [{ key: 'name', name: 'Name', type: 'text' }] },
      { id: OPEN_TABLE, tenant_id: T, name: 'FAQ', slug: 'faq', columns: [{ key: 'name', name: 'Name', type: 'text' }] },
    ],
    custom_table_rows: [{ id: 'r1', tenant_id: T, table_id: PAYROLL, data: { name: 'Ana' } }],
    packages: [{ id: PKG, tenant_id: T, name: 'HR', slug: 'hr', roots: [{ type: 'data_table', id: PAYROLL }, { type: 'data_table', id: OPEN_TABLE }], items: [], excluded: [], data_modes: { [PAYROLL]: 'rows' }, latest_version: null }],
    user_roles: [], user_teams: [], teams: [],
    object_permissions: [grant('data_table', PAYROLL)],
  }, { uuids: true })
}

describe('packages with restricted items', () => {
  const roots = [{ type: 'data_table', id: PAYROLL }, { type: 'data_table', id: OPEN_TABLE }]

  it('a preview names a restricted item "Restricted item" (no row count) for a person outside the grants', async () => {
    const preview = await previewPackageContents(ctxFor(packagesDb(), OUTSIDER), { roots, data_modes: { [PAYROLL]: 'rows' } } as any)
    const names = preview.items.map((item: any) => item.name).sort()
    expect(names).toEqual(['FAQ', 'Restricted item'])
    expect(preview.items.find((item: any) => item.id === PAYROLL)?.row_count).toBeUndefined()
    expect(preview.warnings.join(' ')).toMatch(/1 restricted item/)
    const granted = await previewPackageContents(ctxFor(packagesDb(), GRANTED), { roots } as any)
    expect(granted.items.map((item: any) => item.name).sort()).toEqual(['FAQ', 'Payroll'])
  })

  it('building a package that includes a restricted item is refused for a person outside the grants', async () => {
    await expect(buildPackageVersion(ctxFor(packagesDb(), OUTSIDER), PKG)).rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/1 restricted item/) })
  })
})

describe('data-table file uploads and agent-test sample rows', () => {
  const file = { name: 'a.pdf', type: 'application/pdf', bytes: new Uint8Array(3) }
  const lookup = [{ key: 'emp', label: 'Employee', type: 'lookup', required: true, lookup: { source: 'table', table_id: PAYROLL, search_columns: ['name'], display_columns: ['name'], value_column: 'name' } }]

  it('a file cell upload into a restricted table needs a grant (none: not found; View only: forbidden)', async () => {
    const db = packagesDb()
    await expect(uploadDataTableFile(ctxFor(db, OUTSIDER, ['data.manage_rows']), PAYROLL, file)).rejects.toMatchObject({ code: 'not_found' })
    await expect(uploadDataTableFile(ctxFor(db, GRANTED, ['data.manage_rows']), PAYROLL, file)).rejects.toMatchObject({ code: 'forbidden' })
    expect((await uploadDataTableFile(ctxFor(db, OUTSIDER, ['data.manage_rows']), OPEN_TABLE, file)).name).toBe('a.pdf')
  })

  it("the agent-step test doesn't read a restricted table's first row for someone without View", async () => {
    await expect(withSampleLookups(ctxFor(packagesDb(), OUTSIDER), lookup, {})).rejects.toMatchObject({ code: 'not_found' })
    expect(await withSampleLookups(ctxFor(packagesDb(), GRANTED), lookup, {})).toMatchObject({ emp: 'Ana' })
  })
})
