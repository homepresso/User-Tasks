/**
 * Report import (lib/services/reports importReport: REST POST
 * /reports/import, MCP reports_import, the Agent, the form wizard) checks
 * every source the imported config reads — the base source, each join, and
 * API reference sources (as their integration) — against the importer's
 * object grants: a restricted one answers "Unknown data source" (as running
 * the report would) and nothing is created. A granted person, an owner /
 * admin and unrestricted sources import as before; an API key's table
 * allowlist applies to every table the config names.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import { createFakeSupabase } from './helpers/fake-supabase'
import { importReport } from '@/lib/services/reports'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const PAYROLL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OPEN_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const BANK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const BANK_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'

const grant = (type: string, id: string) => ({ id: `${type}-${id}`, tenant_id: T, object_type: type, object_id: id, user_id: GRANTED, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true })

function seed() {
  return createFakeSupabase({
    reports: [],
    custom_tables: [{ id: PAYROLL, tenant_id: T, name: 'Payroll' }, { id: OPEN_TABLE, tenant_id: T, name: 'FAQ' }],
    integrations: [{ id: BANK, tenant_id: T, name: 'Bank' }],
    integration_references: [{ id: BANK_REF, tenant_id: T, name: 'Accounts', integration_id: BANK }],
    user_roles: [], user_teams: [], teams: [],
    object_permissions: [grant('data_table', PAYROLL), grant('integration', BANK)],
  })
}

const ctxFor = (db: any, actorId: string | null, extra: string[] = [], scopes?: Record<string, unknown>): ServiceContext =>
  ({ supabase: db, db, tenantId: T, actorId, permissions: new Set(['reports.view', 'reports.create', ...extra]), authKind: 'mcp', source: 'mcp', ...(scopes ? { resourceScopes: scopes } : {}) }) as unknown as ServiceContext

const doc = (config: Record<string, unknown>) => ({ version: 1, asset_type: 'report', report: { name: 'Imported', config: { columns: ['id'], ...config } } })

describe('report import checks every source against object grants', () => {
  it('a restricted base table, joined table or reference source is refused as an unknown source; nothing is created', async () => {
    for (const config of [
      { data_source: `custom_table_${PAYROLL}` },
      { data_source: `custom_table_${OPEN_TABLE}`, joins: [{ source: `custom_table_${PAYROLL}`, on: [] }] },
      { data_source: `reference_${BANK_REF}` },
    ]) {
      const fake = seed()
      await expect(importReport(ctxFor(fake.client, OUTSIDER), { payload: doc(config) }))
        .rejects.toMatchObject({ message: expect.stringMatching(/^Unknown data source: /) })
      expect(fake.tables.reports, JSON.stringify(config)).toHaveLength(0)
    }
  })

  it('a granted person and an owner / admin import it; unrestricted sources import as before', async () => {
    const config = { data_source: `custom_table_${OPEN_TABLE}`, joins: [{ source: `custom_table_${PAYROLL}`, on: [] }] }
    for (const [who, extra] of [[GRANTED, []], [OUTSIDER, ['team.change_roles']]] as Array<[string, string[]]>) {
      const fake = seed()
      expect((await importReport(ctxFor(fake.client, who, extra), { payload: doc(config) })).name).toBe('Imported')
    }
    const fake = seed()
    await importReport(ctxFor(fake.client, OUTSIDER), { payload: doc({ data_source: `custom_table_${OPEN_TABLE}` }) })
    expect(fake.tables.reports).toHaveLength(1)
  })

  it("an API key's table allowlist covers every table the config reads", async () => {
    const fake = seed()
    await expect(importReport(ctxFor(fake.client, null, [], { table_ids: [OPEN_TABLE] }), { payload: doc({ data_source: `custom_table_${OPEN_TABLE}`, joins: [{ source: `custom_table_${PAYROLL}`, on: [] }] }) }))
      .rejects.toThrow()
    expect(fake.tables.reports).toHaveLength(0)
  })
})
