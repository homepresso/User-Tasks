/**
 * Object grants on reports, report sources and app widgets
 * (lib/report-object-access.ts, lib/services/object-access.ts):
 *
 *  - a restricted report is trimmed from lists and refused on open / run /
 *    export / edit / delete (UI read, REST-equivalent service, MCP / Agent,
 *    form report control, app card) for someone outside the grant;
 *  - a report SOURCE over a restricted table (base or join) or a reference of
 *    a restricted integration reads as unknown, and source lists leave it out;
 *  - granted user / role / team and owners (Manage roles) are allowed;
 *  - objects without grants behave as before; grants of another workspace
 *    neither restrict nor allow.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- query builder fake */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  assertReportSourcesAllowed, deniedConfigSources, filterReportsForContext, reportSourceAccess, reportSourceAccessForUser, requireReportAccess,
} from '@/lib/report-object-access'
import { listTenantReportSources } from '@/lib/report-source-registry'
import { executeReportPreview, registerReportTools } from '@/lib/mcp/tools/reports'
import { exportReport } from '@/lib/services/reports'
import { objectAllowed, type ObjectFacts } from '@/lib/apps/governance'
import { requireWidgetObjects } from '@/lib/services/app-widgets'
import { cardViewData } from '@/lib/services/app-card-sources'
import type { ServiceContext } from '@/lib/services/context'
import { REFERENCE_REPORT_SOURCE_PREFIX } from '@/lib/report-sources'

const T = '11111111-1111-4111-8111-111111111111'
const OTHER_T = '22222222-2222-4222-8222-222222222222'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const IN_ROLE = '33333333-3333-4333-8333-333333333333'
const IN_TEAM = '33333333-3333-4333-8333-333333333334'
const OWNER = '33333333-3333-4333-8333-333333333335'
const ROLE = '66666666-6666-4666-8666-666666666666'
const TEAM = '77777777-7777-4777-8777-777777777777'
const PAYROLL = '44444444-4444-4444-8444-444444444441' // restricted table
const OPEN_TABLE = '44444444-4444-4444-8444-444444444442'
const R_RESTRICTED = '55555555-5555-4555-8555-555555555551' // report with grants
const R_OPEN = '55555555-5555-4555-8555-555555555552' // no grants, open source
const R_OVER_PAYROLL = '55555555-5555-4555-8555-555555555553' // no grants, reads the restricted table
const R_OTHER_T = '55555555-5555-4555-8555-555555555554' // grant row in another workspace only
const INTEGRATION = '88888888-8888-4888-8888-888888888881'
const REF = '99999999-9999-4999-8999-999999999991'

type Row = Record<string, any>

/** A small in-memory query builder: select / eq / in / or (a,b) / order / limit / single / maybeSingle / update / delete. */
function fakeDb(tables: Record<string, Row[]>) {
  return {
    tables,
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      let mutation: { kind: 'update' | 'delete'; values?: Row } | null = null
      const matching = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      const run = () => {
        const rows = matching()
        if (mutation?.kind === 'delete') tables[table] = (tables[table] ?? []).filter((r) => !rows.includes(r))
        if (mutation?.kind === 'update') for (const r of rows) Object.assign(r, mutation.values)
        return rows
      }
      const q: any = {
        select: () => q, order: () => q, limit: () => q, range: () => q, overlaps: () => q, not: () => q, is: () => q,
        eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return q },
        in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return q },
        or: (expr: string) => {
          const parts = expr.split(',').map((p) => p.split('.'))
          filters.push((r) => parts.some(([col, , v]) => String(r[col]) === v))
          return q
        },
        update: (values: Row) => { mutation = { kind: 'update', values }; return q },
        delete: () => { mutation = { kind: 'delete' }; return q },
        single: () => { const rows = run(); return Promise.resolve(rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } }) },
        maybeSingle: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => Promise.resolve({ data: run(), error: null, count: matching().length }).then(resolve, reject),
      }
      return q
    },
    rpc: () => Promise.resolve({ data: null, error: null }),
  }
}

function grant(type: string, objectId: string, who: Row, extra: Row = {}): Row {
  return { tenant_id: T, object_type: type, object_id: objectId, user_id: null, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, ...who, ...extra }
}

function world() {
  return fakeDb({
    object_permissions: [
      grant('report', R_RESTRICTED, { user_id: GRANTED }, { can_edit: true, can_delete: true }),
      grant('report', R_RESTRICTED, { role_id: ROLE }),
      grant('report', R_RESTRICTED, { team_id: TEAM }),
      grant('data_table', PAYROLL, { user_id: GRANTED }),
      grant('data_table', PAYROLL, { role_id: ROLE }),
      grant('data_table', PAYROLL, { team_id: TEAM }),
      grant('integration', INTEGRATION, { user_id: GRANTED }, { can_execute: true }),
      // Another workspace's grant on R_OTHER_T: neither restricts nor allows here.
      grant('report', R_OTHER_T, { user_id: GRANTED }, { tenant_id: OTHER_T }),
    ],
    user_roles: [{ tenant_id: T, user_id: IN_ROLE, role_id: ROLE }, { tenant_id: OTHER_T, user_id: OUTSIDER, role_id: ROLE }],
    user_teams: [{ user_id: IN_TEAM, team_id: TEAM }],
    teams: [{ id: TEAM, tenant_id: T }],
    user_memberships: [OUTSIDER, GRANTED, IN_ROLE, IN_TEAM, OWNER].map((user_id) => ({ tenant_id: T, user_id, is_active: true })),
    reports: [
      { id: R_RESTRICTED, tenant_id: T, name: 'Payroll summary', is_shared: true, created_by: OWNER, config: { data_source: 'tasks' } },
      { id: R_OPEN, tenant_id: T, name: 'Open tasks', is_shared: true, created_by: OWNER, config: { data_source: 'tasks' } },
      { id: R_OVER_PAYROLL, tenant_id: T, name: 'Payroll rows', is_shared: true, created_by: OWNER, config: { data_source: `custom_table_${PAYROLL}` } },
      { id: R_OTHER_T, tenant_id: T, name: 'Other', is_shared: true, created_by: OWNER, config: { data_source: 'tasks' } },
    ],
    custom_tables: [
      { id: PAYROLL, tenant_id: T, name: 'Payroll', columns: [] },
      { id: OPEN_TABLE, tenant_id: T, name: 'Equipment', columns: [] },
    ],
    integration_references: [
      { id: REF, tenant_id: T, integration_id: INTEGRATION, name: 'Salaries', inputs: [], outputs: [], request_config: { method: 'GET' }, integration: { id: INTEGRATION, name: 'HR', type: 'rest' } },
    ],
  })
}

const VIEWER_PERMS = ['reports.view', 'reports.edit_own', 'reports.delete', 'data.view', 'integrations.view', 'agents.view', 'agents.test']

function ctxFor(db: any, userId: string | null, over: Partial<ServiceContext> = {}): ServiceContext {
  const perms = userId === OWNER ? [...VIEWER_PERMS, 'team.change_roles'] : VIEWER_PERMS
  return { db, supabase: db, tenantId: T, actorId: userId, permissions: new Set(perms), authKind: 'session', source: 'ui', ...over } as ServiceContext
}

const ALLOWED = [GRANTED, IN_ROLE, IN_TEAM, OWNER]

describe('report lists and opens', () => {
  let db: ReturnType<typeof world>
  beforeEach(() => { db = world() })

  it('trims restricted reports and reports over restricted tables for an outsider; keeps open ones', async () => {
    const ids = (await filterReportsForContext(ctxFor(db, OUTSIDER), db.tables.reports)).map((r) => r.id)
    expect(ids).toEqual([R_OPEN, R_OTHER_T])
  })

  it('granted user / role / team and the owner see every report', async () => {
    for (const user of ALLOWED) {
      const ids = (await filterReportsForContext(ctxFor(db, user), db.tables.reports)).map((r) => r.id)
      expect(ids, user).toEqual([R_RESTRICTED, R_OPEN, R_OVER_PAYROLL, R_OTHER_T])
    }
  })

  it('open: 404 for the outsider, allowed for the granted and the owner', async () => {
    await expect(requireReportAccess(ctxFor(db, OUTSIDER), R_RESTRICTED)).rejects.toMatchObject({ code: 'not_found' })
    for (const user of ALLOWED) await expect(requireReportAccess(ctxFor(db, user), R_RESTRICTED)).resolves.toBeUndefined()
    // No grants: unchanged. Another workspace's grant: no effect.
    await expect(requireReportAccess(ctxFor(db, OUTSIDER), R_OPEN)).resolves.toBeUndefined()
    await expect(requireReportAccess(ctxFor(db, OUTSIDER), R_OTHER_T)).resolves.toBeUndefined()
  })

  it('edit / delete need the capability: View-only grantees are refused, Edit + Delete grantee and owner allowed', async () => {
    await expect(requireReportAccess(ctxFor(db, IN_ROLE), R_RESTRICTED, 'edit')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(requireReportAccess(ctxFor(db, IN_TEAM), R_RESTRICTED, 'delete')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(requireReportAccess(ctxFor(db, GRANTED), R_RESTRICTED, 'edit')).resolves.toBeUndefined()
    await expect(requireReportAccess(ctxFor(db, GRANTED), R_RESTRICTED, 'delete')).resolves.toBeUndefined()
    await expect(requireReportAccess(ctxFor(db, OWNER), R_RESTRICTED, 'delete')).resolves.toBeUndefined()
  })

  it('export (REST / MCP service): outsider gets not found; granted exports', async () => {
    await expect(exportReport(ctxFor(db, OUTSIDER), R_RESTRICTED)).rejects.toMatchObject({ code: 'not_found' })
    const ok = await exportReport(ctxFor(db, GRANTED), R_RESTRICTED)
    expect(ok.report.name).toBe('Payroll summary')
  })

  it('cross-workspace: a context of another workspace never sees the report rows (tenant filter) and its grants do not apply', async () => {
    // In the other workspace the grant restricts that object to GRANTED: the outsider is refused there.
    await expect(requireReportAccess(ctxFor(db, OUTSIDER, { tenantId: OTHER_T }), R_OTHER_T)).rejects.toMatchObject({ code: 'not_found' })
    // Grants of workspace T don't follow a person into another workspace's context, and T's reports aren't readable there.
    await expect(exportReport(ctxFor(db, GRANTED, { tenantId: OTHER_T }), R_OPEN)).rejects.toMatchObject({ code: 'not_found' })
    await expect(filterReportsForContext(ctxFor(db, OUTSIDER, { tenantId: OTHER_T }), db.tables.reports.filter((r) => r.id === R_RESTRICTED))).resolves.toHaveLength(1)
  })
})

describe('report sources respect the grants underneath', () => {
  let db: ReturnType<typeof world>
  beforeEach(() => { db = world() })

  it('a restricted table source (base or join) reads as unknown for the outsider', async () => {
    const access = await reportSourceAccess(ctxFor(db, OUTSIDER))
    await expect(assertReportSourcesAllowed(db as any, T, { data_source: `custom_table_${PAYROLL}` }, access)).rejects.toThrow(/Unknown data source/)
    await expect(assertReportSourcesAllowed(db as any, T, { data_source: 'tasks', joins: [{ source: `custom_table_${PAYROLL}` }] }, access)).rejects.toThrow(/Unknown data source/)
    await expect(assertReportSourcesAllowed(db as any, T, { data_source: `custom_table_${OPEN_TABLE}` }, access)).resolves.toBeUndefined()
    // executeReportPreview refuses before reading anything.
    await expect(executeReportPreview(db, T, { data_source: `custom_table_${PAYROLL}` }, null, VIEWER_PERMS, { access })).rejects.toThrow(/Unknown data source/)
  })

  it('a reference source of a restricted integration needs Execute on it', async () => {
    const keyOf = REFERENCE_REPORT_SOURCE_PREFIX + REF
    const outsider = await reportSourceAccess(ctxFor(db, OUTSIDER))
    expect(await deniedConfigSources(db as any, T, { data_source: keyOf }, outsider)).toEqual([keyOf])
    const granted = await reportSourceAccess(ctxFor(db, GRANTED))
    expect(await deniedConfigSources(db as any, T, { data_source: keyOf }, granted)).toEqual([])
    // A View-only grant (role) does not run the integration.
    const roleOnly = fakeDb({ ...world().tables, object_permissions: [grant('integration', INTEGRATION, { role_id: ROLE })] })
    expect(await deniedConfigSources(roleOnly as any, T, { data_source: keyOf }, await reportSourceAccess(ctxFor(roleOnly, IN_ROLE)))).toEqual([keyOf])
  })

  it('granted people, the owner and no-grant tables read normally', async () => {
    for (const user of ALLOWED) {
      const access = await reportSourceAccess(ctxFor(db, user))
      await expect(assertReportSourcesAllowed(db as any, T, { data_source: `custom_table_${PAYROLL}` }, access), user).resolves.toBeUndefined()
    }
  })

  it('source lists (builder, MCP, OData ReportSources) leave out restricted tables and references', async () => {
    const keys = async (user: string) => (await listTenantReportSources(db as any, T, { access: await reportSourceAccess(ctxFor(db, user)) })).map((s) => s.key)
    const outsider = await keys(OUTSIDER)
    expect(outsider).not.toContain(`custom_table_${PAYROLL}`)
    expect(outsider).toContain(`custom_table_${OPEN_TABLE}`)
    expect(outsider.some((k) => k.endsWith(REF))).toBe(false)
    const granted = await keys(GRANTED)
    expect(granted).toContain(`custom_table_${PAYROLL}`)
    expect(granted.some((k) => k.endsWith(REF))).toBe(true)
  })

  it('a person without a request context (a run for the report owner) gets the same answer', async () => {
    expect([...(await reportSourceAccessForUser(db as any, T, OUTSIDER)).deniedTableIds]).toEqual([PAYROLL])
    expect([...(await reportSourceAccessForUser(db as any, T, GRANTED)).deniedTableIds]).toEqual([])
    expect([...(await reportSourceAccessForUser(db as any, T, null)).deniedTableIds]).toEqual([PAYROLL])
  })

  it('an API key table allowlist also covers joined tables', async () => {
    await expect(assertReportSourcesAllowed(db as any, T, { data_source: `custom_table_${OPEN_TABLE}`, joins: [{ source: `custom_table_${PAYROLL}` }] }, null, [OPEN_TABLE]))
      .rejects.toThrow(/not allowed to access that table/)
  })
})

describe('MCP report tools (and so the Agent)', () => {
  function tools(db: any, userId: string, extra: Partial<{ permissions: string[] }> = {}) {
    const handlers = new Map<string, (args: any) => Promise<any>>()
    const server = { tool: (name: string, _d: string, _s: unknown, handler: (args: any) => Promise<any>) => { handlers.set(name, handler) } }
    const perms = extra.permissions ?? (userId === OWNER ? [...VIEWER_PERMS, 'team.change_roles'] : VIEWER_PERMS)
    registerReportTools(server as any, { tenantId: T, supabase: db, actingUserId: userId, keyType: 'user', permissions: perms, scopes: { workflow_ids: [], table_ids: [] } })
    const call = async (name: string, args: any) => {
      const res = await handlers.get(name)!(args)
      const text = res.content[0].text as string
      return { error: res.isError ? text : null, data: res.isError ? null : JSON.parse(text) }
    }
    return call
  }

  it('reports_list trims; reports_get / reports_delete refuse the outsider; granted get, owner deletes', async () => {
    const db = world()
    const outsider = tools(db, OUTSIDER)
    expect((await outsider('reports_list', {})).data.reports.map((r: any) => r.id)).toEqual([R_OPEN, R_OTHER_T])
    expect((await outsider('reports_get', { report_id: R_RESTRICTED })).error).toMatch(/not found/i)
    expect((await outsider('reports_query', { source: `custom_table_${PAYROLL}` })).error).toMatch(/Unknown data source/)
    expect((await outsider('reports_source_get', { source: `custom_table_${PAYROLL}` })).error).toMatch(/Unknown data source/)
    expect((await outsider('reports_sources_list', {})).data.sources.map((s: any) => s.key)).not.toContain(`custom_table_${PAYROLL}`)
    expect((await tools(db, IN_ROLE)('reports_get', { report_id: R_RESTRICTED })).error).toBeNull()
    // View-only grantee may not delete; the Delete grantee may (scopeReportWrite still needs the creator, so the owner-created report stays).
    expect((await tools(db, IN_ROLE)('reports_delete', { report_id: R_RESTRICTED })).error).toMatch(/restricted/)
    expect((await outsider('reports_delete', { report_id: R_RESTRICTED })).error).toMatch(/not found/i)
    expect((await tools(db, OWNER)('reports_delete', { report_id: R_RESTRICTED })).error).toBeNull()
  })

  it('reports_export refuses the outsider', async () => {
    const db = world()
    expect((await tools(db, OUTSIDER)('reports_export', { report_id: R_RESTRICTED })).error).toMatch(/not found/i)
    expect((await tools(db, GRANTED)('reports_export', { report_id: R_RESTRICTED })).error).toBeNull()
  })
})

describe('apps: widgets bound to restricted objects', () => {
  const facts = (grantDenied?: ObjectFacts['grantDenied']): ObjectFacts => ({
    can: () => true,
    formGrants: new Set(),
    exists: { form: new Set(), workflow: new Set(), data_table: new Set([PAYROLL]), report: new Set([R_RESTRICTED]), agent: new Set(['a']), reference: new Set([REF]) },
    visibleReports: new Set([R_RESTRICTED]),
    ...(grantDenied ? { grantDenied } : {}),
  })

  it('governance: missing grant hides the object; edit / use need the capability; no grants unchanged', () => {
    const denied = facts({
      data_table: { view: new Set([PAYROLL]), use: new Set([PAYROLL]) },
      report: { view: new Set([R_RESTRICTED]), use: new Set([R_RESTRICTED]) },
      reference: { view: new Set(), use: new Set([REF]) },
    })
    expect(objectAllowed(denied, 'data_table', PAYROLL, 'view')).toEqual({ allowed: false, missing: 'grant' })
    expect(objectAllowed(denied, 'report', R_RESTRICTED, 'view')).toEqual({ allowed: false, missing: 'grant' })
    expect(objectAllowed(denied, 'reference', REF, 'view', { viewersAllowed: true })).toEqual({ allowed: false, missing: 'grant' })
    const viewOnly = facts({ data_table: { view: new Set(), use: new Set([PAYROLL]) } })
    expect(objectAllowed(viewOnly, 'data_table', PAYROLL, 'view')).toEqual({ allowed: true })
    expect(objectAllowed(viewOnly, 'data_table', PAYROLL, 'edit')).toEqual({ allowed: false, missing: 'grant' })
    expect(objectAllowed(facts(), 'data_table', PAYROLL, 'edit')).toEqual({ allowed: true })
  })

  it('widget data: a widget bound to a restricted report is not found for the outsider (tables: the data-tables service)', async () => {
    const db = world()
    await expect(requireWidgetObjects(ctxFor(db, OUTSIDER), { report_id: R_RESTRICTED })).rejects.toMatchObject({ code: 'not_found' })
    await expect(requireWidgetObjects(ctxFor(db, OUTSIDER), { table_id: OPEN_TABLE, report_id: R_OPEN })).resolves.toBeUndefined()
    for (const user of ALLOWED) await expect(requireWidgetObjects(ctxFor(db, user), { report_id: R_RESTRICTED })).resolves.toBeUndefined()
  })

  it('card view over a restricted report: not available to the outsider', async () => {
    const db = world()
    const card = { source: 'report', report_id: R_RESTRICTED, page_size: 10, template: {}, reference_inputs: {}, cache_ttl_s: 0 } as any
    await expect(cardViewData(ctxFor(db, OUTSIDER), card, { params: {}, filters: {}, widgetKey: 'k', preview: false })).rejects.toMatchObject({ code: 'not_found' })
  })
})
