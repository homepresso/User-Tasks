import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'

/**
 * The cloud admin asset inventory: names and operational metadata of a
 * workspace's assets for instance admins only. Pins the exact columns read
 * per table (so content — definitions, configs, credentials, submissions,
 * rows, file names — can't creep in), the refusal of everyone else, and the
 * instance admin trail row for each view (never the workspace's audit log).
 */

vi.mock('@/lib/admin/infrastructure', () => ({ viewerCanSeeInfrastructure: vi.fn(async () => false) }))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn(async () => ({ ok: true, remaining: 1, retryAfterMs: 0 })), resetRateLimit: vi.fn(async () => undefined) }))
vi.mock('@/lib/services/instance-admin/auth-state', () => ({
  unlockAccount: vi.fn(), revokeSessions: vi.fn(), sendPasswordReset: vi.fn(), accountStates: vi.fn(async () => new Map()), lockedAccounts: vi.fn(async () => []), authKind: vi.fn(async () => 'builtin'),
}))
vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => { throw new Error('tests inject the service db') } }))

import { setInstanceAdminCheckForTests, setInstanceServiceDbForTests } from '@/lib/services/instance-admin/access'
import { readInstanceDataset, readInstanceWorkspaceInventory } from '@/lib/services/instance-admin'
import { COUNT_ONLY_SELECT, INVENTORY_SELECT } from '@/lib/services/instance-admin/inventory'
import { resetInstanceStatsForTests } from '@/lib/services/instance-admin/stats'
import { INSTANCE_DATASET_COLUMNS, INSTANCE_INVENTORY_DATASETS, INSTANCE_INVENTORY_KINDS, INVENTORY_VIEW_ACTION } from '@/lib/instance-admin/schema'
import type { ServiceContext } from '@/lib/services/context'

const ADMIN = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const HOME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACME = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SECRET = 'SECRET-CONTENT-MUST-NOT-LEAK'
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

function seed(): FakeSupabase {
  return createFakeSupabase({
    tenants: [{ id: HOME, name: 'Cloud HQ', slug: 'hq', deleted_at: null }, { id: ACME, name: 'Acme Robotics', slug: 'acme', deleted_at: null }],
    users: [
      { id: ADMIN, email: 'ops@cloud.example', display_name: 'Ops Admin', tenant_id: HOME, deleted_at: null },
      { id: OWNER, email: 'owner@acme.example', display_name: 'Ada Owner', tenant_id: ACME, deleted_at: null },
    ],
    workflows: [
      { id: 'w1', tenant_id: ACME, name: 'Invoice approval', is_active: true, published_version_id: 'v1', has_unpublished_changes: true, trigger_type: 'form', last_run_at: daysAgo(1), run_count: 9, created_by: OWNER, created_at: daysAgo(9), updated_at: daysAgo(1), nodes: [{ config: SECRET }], edges: [SECRET], trigger_config: { secret: SECRET }, user_variables: [SECRET] },
      { id: 'w2', tenant_id: ACME, name: 'Onboarding', is_active: false, published_version_id: null, has_unpublished_changes: false, trigger_type: 'manual', last_run_at: null, created_by: null, created_at: daysAgo(5), updated_at: daysAgo(5), nodes: [SECRET] },
      { id: 'w9', tenant_id: HOME, name: 'Other workspace flow', is_active: true, created_at: daysAgo(1) },
    ],
    workflow_versions: [{ id: 'v1', tenant_id: ACME, workflow_id: 'w1', version_number: 3, nodes: [SECRET] }],
    workflow_runs: [
      { id: 'r1', tenant_id: ACME, workflow_id: 'w1', status: 'failed', started_at: daysAgo(1), error: SECRET, variables: { x: SECRET } },
      { id: 'r2', tenant_id: ACME, workflow_id: 'w1', status: 'completed', started_at: daysAgo(2) },
      { id: 'r3', tenant_id: ACME, workflow_id: 'w1', status: 'completed', started_at: daysAgo(60) },
    ],
    forms: [{ id: 'f1', tenant_id: ACME, name: 'Expense claim', version: 4, created_by: OWNER, created_at: daysAgo(8), updated_at: daysAgo(2), fields: [{ key: 'a', default: SECRET }], layout: { x: SECRET } }],
    form_design_drafts: [{ form_id: 'f1', tenant_id: ACME, fields: [SECRET] }],
    form_anonymous_access: [{ form_id: 'f1', tenant_id: ACME, enabled: true, token: SECRET }],
    form_submissions: [
      { id: 's1', tenant_id: ACME, form_id: 'f1', created_at: daysAgo(3), values: { a: SECRET } },
      { id: 's2', tenant_id: ACME, form_id: 'f1', created_at: daysAgo(1), values: { a: SECRET } },
    ],
    custom_tables: [{ id: 't1', tenant_id: ACME, name: 'Customers', slug: 'customers', columns: [{ key: 'a', default: SECRET }, { key: 'b' }], created_by: OWNER, created_at: daysAgo(7), updated_at: daysAgo(7), views: [SECRET] }],
    custom_table_rows: [{ id: 'row1', tenant_id: ACME, table_id: 't1', data: { a: SECRET } }],
    apps: [{ id: 'a1', tenant_id: ACME, name: 'Field service', slug: 'field', published_version: 2, published_at: daysAgo(2), has_draft_changes: false, created_by: OWNER, created_at: daysAgo(6), updated_at: daysAgo(2), menu: [SECRET], settings: { s: SECRET } }],
    app_audience: [{ id: 'au1', tenant_id: ACME, app_id: 'a1' }, { id: 'au2', tenant_id: ACME, app_id: 'a1' }],
    reports: [{ id: 'rp1', tenant_id: ACME, name: 'Spend by month', category: 'Finance', is_shared: true, last_run_at: daysAgo(1), created_by: OWNER, created_at: daysAgo(4), updated_at: daysAgo(4), config: { sql: SECRET } }],
    agents: [{ id: 'ag1', tenant_id: ACME, name: 'Triage bot', model: 'claude-sonnet', is_active: true, version: 2, created_by: OWNER, created_at: daysAgo(3), updated_at: daysAgo(3), system_prompt: SECRET, tools: [SECRET], task: SECRET }],
    integrations: [{ id: 'i1', tenant_id: ACME, name: 'Salesforce', type: 'rest', is_active: true, last_test_status: 'success', last_tested_at: daysAgo(1), created_by: OWNER, created_at: daysAgo(3), updated_at: daysAgo(3), config: { password: SECRET }, last_test_message: SECRET }],
    tenant_connectors: [{ id: 'c1', tenant_id: ACME, integration_id: 'i1', connector_key: 'salesforce', is_enabled: true, credentials: { token: SECRET }, config: { x: SECRET } }],
    package_installs: [{ id: 'p1', tenant_id: ACME, name: 'HR starter', slug: 'hr', version: '1.2.0', source: 'gallery', status: 'installed', installed_by: OWNER, installed_at: daysAgo(2), updated_at: daysAgo(2), manifest: { m: SECRET }, requirement_values: { k: SECRET } }],
    tenant_extensions: [{ tenant_id: ACME, extension_id: 'sharepoint', enabled: true, enabled_by: OWNER, enabled_at: daysAgo(2), created_at: daysAgo(2), updated_at: daysAgo(2), config: { c: SECRET }, secrets: { s: SECRET } }],
    email_templates: [{ id: 'e1', tenant_id: ACME, name: 'Welcome', is_default: false, created_by: OWNER, created_at: daysAgo(2), updated_at: daysAgo(2), subject: SECRET, html_body: SECRET, text_body: SECRET }],
    form_files: [{ id: 'ff1', tenant_id: ACME, name: `${SECRET}.pdf`, size: 100 }],
    task_attachments: [{ id: 'ta1', tenant_id: ACME, name: SECRET, file_name: `${SECRET}.docx`, size: 50, deleted_at: null }],
    instance_admin_audit: [],
    object_audit_log: [],
  })
}

let fake: FakeSupabase
const ctxFor = (userId: string, extra: Partial<ServiceContext> = {}): ServiceContext => ({
  supabase: fake.client as never, tenantId: userId === OWNER ? ACME : HOME, actorId: userId, permissions: null, authKind: 'session', source: 'ui', ...extra,
})

beforeEach(() => {
  fake = seed()
  setInstanceServiceDbForTests(() => fake.client as never)
  setInstanceAdminCheckForTests(async (v) => v.email === 'ops@cloud.example')
  resetInstanceStatsForTests()
})

/** Exactly the columns each table may be read with. */
const EXPECTED: Record<string, readonly string[]> = {
  // Definitions read only to COUNT steps / fields / pages / widgets (never returned: rows are checked below).
  workflows: [INVENTORY_SELECT.workflows, COUNT_ONLY_SELECT.workflow_nodes],
  workflow_versions: [INVENTORY_SELECT.workflow_versions],
  workflow_runs: ['id'],
  forms: [INVENTORY_SELECT.forms, COUNT_ONLY_SELECT.form_definition],
  app_pages: [COUNT_ONLY_SELECT.app_page_layouts],
  form_design_drafts: ['form_id'],
  form_anonymous_access: ['form_id, enabled'],
  form_submissions: ['id', 'created_at'],
  custom_tables: [INVENTORY_SELECT.custom_tables],
  custom_table_rows: ['id'],
  apps: [INVENTORY_SELECT.apps],
  app_audience: ['app_id'],
  reports: [INVENTORY_SELECT.reports],
  agents: [INVENTORY_SELECT.agents],
  integrations: [INVENTORY_SELECT.integrations],
  tenant_connectors: [INVENTORY_SELECT.tenant_connectors],
  package_installs: [INVENTORY_SELECT.package_installs],
  tenant_extensions: [INVENTORY_SELECT.tenant_extensions],
  email_templates: [INVENTORY_SELECT.email_templates],
}

/** Words that name content columns: none may ever be selected by the inventory. */
const CONTENT = /\b(nodes|edges|trigger_config|user_variables|swimlanes|sections|fields|layout|theme|buttons|header|config|credentials|secrets|token|system_prompt|tools|task|boundaries|output_config|subject|html_body|text_body|manifest|requirements|requirement_values|values|result|data|error|variables|storage_key|file_name|last_test_message|description|views|menu|settings|snapshot)\b/

describe('asset inventory: operational data only', () => {
  it('pins the column list of every table (no content columns, ever)', () => {
    expect(INVENTORY_SELECT).toEqual({
      workflows: 'id, name, is_active, published_version_id, has_unpublished_changes, trigger_type, node_count, last_run_at, created_by, created_at, updated_at',
      workflow_versions: 'id, version_number',
      forms: 'id, name, version, created_by, created_at, updated_at',
      form_design_drafts: 'form_id',
      form_anonymous_access: 'form_id, enabled',
      form_submissions_latest: 'created_at',
      // `columns` is read only to COUNT a table's columns (dropped in the service): pinned so nothing else joins it.
      custom_tables: 'id, name, slug, columns, created_by, created_at, updated_at',
      apps: 'id, name, slug, published_version, published_at, has_draft_changes, created_by, created_at, updated_at',
      app_audience: 'app_id',
      reports: 'id, name, category, is_shared, last_run_at, created_by, created_at, updated_at',
      agents: 'id, name, model, is_active, version, created_by, created_at, updated_at',
      integrations: 'id, name, type, is_active, last_test_status, last_tested_at, created_by, created_at, updated_at',
      tenant_connectors: 'integration_id, connector_key, is_enabled',
      package_installs: 'id, name, slug, version, source, status, installed_by, installed_at, updated_at',
      tenant_extensions: 'extension_id, enabled, enabled_by, enabled_at, created_at, updated_at',
      email_templates: 'id, name, is_default, created_by, created_at, updated_at',
      count: 'id',
    })
    for (const [k, v] of Object.entries(INVENTORY_SELECT)) {
      if (k === 'custom_tables') expect(v.replace(/\bcolumns\b/, '')).not.toMatch(CONTENT)
      else expect(v, k).not.toMatch(CONTENT)
    }
    // Count-only reads: exactly these, and their values never leave the module (the row checks below).
    expect(COUNT_ONLY_SELECT).toEqual({ workflow_nodes: 'nodes', form_definition: 'fields, layout', app_page_layouts: 'layout' })
  })

  it.each(INSTANCE_INVENTORY_DATASETS)('%s reads only the pinned columns and returns only its declared columns, no content', async (dataset) => {
    const page = await readInstanceDataset(ctxFor(ADMIN), dataset, { workspace_id: ACME })
    expect(page.rows.length).toBeGreaterThan(0)
    const allowed = new Set(INSTANCE_DATASET_COLUMNS[dataset].map((c) => c.key))
    for (const row of page.rows) {
      expect(Object.keys(row).sort()).toEqual([...allowed].sort())
      expect(row.workspace_id).toBe(ACME)
    }
    expect(JSON.stringify(page)).not.toContain(SECRET)
    const reads = fake.calls.filter((c) => c.op === 'select' && c.table && EXPECTED[c.table] !== undefined)
    expect(reads.length).toBeGreaterThan(0)
    for (const c of reads) expect(EXPECTED[c.table!], `${dataset} → ${c.table}: ${c.columns}`).toContain(c.columns)
    for (const c of fake.calls.filter((c) => c.op === 'select')) expect(c.columns, String(c.table)).not.toBe('*')
  })

  it('lists names and metadata of this workspace only', async () => {
    const wf = await readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: ACME })
    expect(wf.total).toBe(2)
    expect(wf.rows[0]).toMatchObject({ name: 'Invoice approval', status: 'Active', version: 3, draft_changes: true, trigger_type: 'form', runs_30d: 2, errors_30d: 1, created_by: 'Ada Owner', created_by_email: 'owner@acme.example' })
    expect(wf.rows[1]).toMatchObject({ name: 'Onboarding', status: 'Paused', version: null, created_by: null })
    const forms = await readInstanceDataset(ctxFor(ADMIN), 'inventory_forms', { workspace_id: ACME })
    expect(forms.rows[0]).toMatchObject({ name: 'Expense claim', status: 'Draft changes', public_link: true, submissions: 2, last_submission_at: expect.any(String) })
    const tables = await readInstanceDataset(ctxFor(ADMIN), 'inventory_data_tables', { workspace_id: ACME })
    expect(tables.rows[0]).toMatchObject({ name: 'Customers', rows: 1, columns: 2 })
    const apps = await readInstanceDataset(ctxFor(ADMIN), 'inventory_apps', { workspace_id: ACME })
    expect(apps.rows[0]).toMatchObject({ name: 'Field service', slug: 'field', published_version: 2, audience: 2, status: 'Published' })
    const ints = await readInstanceDataset(ctxFor(ADMIN), 'inventory_integrations', { workspace_id: ACME })
    expect(ints.rows[0]).toMatchObject({ name: 'Salesforce', type: 'rest', connector: 'salesforce', status: 'Active', last_test_status: 'success' })
    const pk = await readInstanceDataset(ctxFor(ADMIN), 'inventory_packages', { workspace_id: ACME })
    expect(pk.rows.map((r) => [r.name, r.type, r.status])).toEqual([['HR starter', 'Package', 'installed'], ['sharepoint', 'Extension', 'Enabled']])
  })

  it('pages, sorts and searches on the server', async () => {
    const sorted = await readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: ACME, sort: 'runs_30d', dir: 'asc', limit: 1 })
    expect(sorted).toMatchObject({ total: 2, limit: 1, offset: 0 })
    expect(sorted.rows[0].name).toBe('Onboarding')
    const next = await readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: ACME, sort: 'runs_30d', dir: 'asc', limit: 1, offset: 1 })
    expect(next.rows[0].name).toBe('Invoice approval')
    const found = await readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: ACME, q: 'invoice' })
    expect(found.rows.map((r) => r.name)).toEqual(['Invoice approval'])
  })

  it('files are a count and a size on the Assets summary, never names', async () => {
    const page = await readInstanceDataset(ctxFor(ADMIN), 'assets', { workspace_id: ACME })
    const files = page.rows.find((r) => r.kind === 'files')
    expect(files).toMatchObject({ count: 2 })
    expect(JSON.stringify(page)).not.toContain(SECRET)
    for (const c of fake.calls.filter((c) => c.table === 'form_files' || c.table === 'task_attachments')) expect(['id', 'size', undefined]).toContain(c.columns)
  })
})

describe('asset inventory: instance admins only, and audited', () => {
  it.each(INSTANCE_INVENTORY_DATASETS)('refuses a workspace owner, a tenant key and the Agent for %s, reading nothing', async (dataset) => {
    for (const who of [ctxFor(OWNER), ctxFor(ADMIN, { keyType: 'tenant' }), ctxFor(ADMIN, { via: 'agent' })]) {
      fake.calls.length = 0
      await expect(readInstanceDataset(who, dataset, { workspace_id: ACME })).rejects.toMatchObject({ status: 404 })
      expect(fake.calls.filter((c) => c.table !== 'users')).toEqual([])
    }
    await expect(readInstanceDataset(ctxFor(OWNER), dataset, { workspace_id: ACME }, { refusal: 'forbidden' })).rejects.toMatchObject({ status: 403 })
  })

  it('the API entry refuses non-admins with 404 before looking at the kind', async () => {
    await expect(readInstanceWorkspaceInventory(ctxFor(OWNER), ACME, 'workflows', {})).rejects.toMatchObject({ status: 404 })
    await expect(readInstanceWorkspaceInventory(ctxFor(OWNER), ACME, 'nope', {})).rejects.toMatchObject({ status: 404 })
    await expect(readInstanceWorkspaceInventory(ctxFor(ADMIN), ACME, 'nope', {})).rejects.toMatchObject({ status: 404 })
    await expect(readInstanceWorkspaceInventory(ctxFor(ADMIN), ACME, '__proto__', {})).rejects.toMatchObject({ status: 404 })
    for (const kind of Object.keys(INSTANCE_INVENTORY_KINDS)) {
      const page = await readInstanceWorkspaceInventory(ctxFor(ADMIN), ACME, kind, {})
      expect(page.dataset).toBe(INSTANCE_INVENTORY_KINDS[kind])
    }
  })

  it('records each view in the instance trail (once per kind per 10 minutes), never in the workspace audit log', async () => {
    await readInstanceDataset(ctxFor(ADMIN), 'inventory_forms', { workspace_id: ACME })
    await readInstanceDataset(ctxFor(ADMIN), 'inventory_forms', { workspace_id: ACME, offset: 25 })
    await readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: ACME }, { via: 'app' })
    const trail = fake.tables.instance_admin_audit
    expect(trail).toHaveLength(2)
    expect(trail[0]).toMatchObject({ admin_user_id: ADMIN, admin_email: 'ops@cloud.example', action: INVENTORY_VIEW_ACTION, target_tenant_id: ACME, target_type: 'inventory', target_id: 'forms', target_label: 'Acme Robotics · forms', outcome: 'ok' })
    expect(String(trail[0].reason).length).toBeGreaterThanOrEqual(3)
    expect(trail[1]).toMatchObject({ target_id: 'workflows', via: 'app' })
    expect(fake.tables.object_audit_log).toEqual([])
    expect(fake.count('object_audit_log', 'insert')).toBe(0)
    // Shown in the trail with a label.
    const audit = await readInstanceDataset(ctxFor(ADMIN), 'audit', { workspace_id: ACME })
    expect(audit.rows.map((r) => r.action_label)).toContain('Viewed asset inventory')
  })

  it('shows nothing when the view cannot be recorded', async () => {
    fake.errors.instance_admin_audit = { message: 'relation "public.instance_admin_audit" does not exist', code: '42P01' }
    await expect(readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: ACME })).rejects.toMatchObject({ status: 503 })
    expect(fake.count('workflows')).toBe(0)
  })

  it('needs a workspace that exists', async () => {
    await expect(readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', {})).rejects.toMatchObject({ status: 400 })
    await expect(readInstanceDataset(ctxFor(ADMIN), 'inventory_workflows', { workspace_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })).rejects.toMatchObject({ status: 404 })
  })
})
