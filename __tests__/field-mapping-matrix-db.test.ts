/**
 * Every form field type, end to end (regression 2026-11-29: a form mapped
 * with "Map to data event" lost its Date & time value and stored a text list
 * in a Text column). For each value field (__tests__/helpers/field-matrix.ts)
 * a realistic value goes:
 *
 *   submitForm (the server path the page, REST and MCP submissions share)
 *   → the stored submission (form_submissions.values)
 *   → the table Map to data event creates (createDataEventWorkflow + new_tables)
 *   → the Form submitted workflow's update_data_table insert (runJob)
 *   → the row read back — the value intact;
 *
 * and the same through Write directly (the After submit server_steps rule →
 * the data table service) and the task-form path (runButtonActions with the
 * values as a completed task stores them).
 *
 * Files (attachments, image, signature) need upload records the server
 * re-reads, so they are covered by the pure round trip
 * (__tests__/field-column-mapping.test.ts) only.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (any database with main's
 * migrations; DB_PROVIDER=postgres works). Creates and removes its own tenant.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows and rule actions are free-form JSON */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { createDataTable, upsertRows } from '@/lib/services/data-tables'
import { createForm, updateForm, getForm } from '@/lib/services/forms'
import { runButtonActions, submitForm } from '@/lib/services/form-submissions'
import { createDataEventWorkflow, planDataEventRule } from '@/lib/services/form-data-event'
import { publishWorkflow, setWorkflowActive } from '@/lib/services/workflows'
import { runJob } from '@/lib/workflow-queue-processor'
import { dataEventSources, proposeTable, proposedStep } from '@/lib/forms/data-event'
import { coerceTaskFieldValues, normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'
import type { ServiceContext } from '@/lib/services/context'
import { MATRIX_CASES, matrixFieldDefs } from './helpers/field-matrix'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.LOCKDOWN_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.LOCKDOWN_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0de7a000-0000-4000-8000-0000000000b7'
const OWNER = '0de7a001-0000-4000-8000-000000000001'
const PERMS = [
  'forms.view', 'forms.edit', 'forms.submit', 'data.view', 'data.create', 'data.manage_rows',
  'workflows.view', 'workflows.create', 'workflows.edit', 'workflows.activate', 'integrations.view',
]
/** Need upload records (see the header). */
const FILE_KEYS = new Set(['files', 'photo', 'sign'])
const CASES = MATRIX_CASES.filter((c) => !FILE_KEYS.has(c.key))

describe.skipIf(!DB_URL)('every field type round-trips through Map to data event (database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let admin: SupabaseClient
  const prev = { url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY }
  const ctx = (): ServiceContext => ({ supabase: admin as any, tenantId: TENANT, actorId: OWNER, permissions: new Set(PERMS), authKind: 'api_key', source: 'api' })
  let productsTable = ''
  let fields: TaskFieldDef[] = []
  let layout: Record<string, unknown> = {}
  let sent: Record<string, unknown> = {}
  let subsTable = ''

  async function cleanup() {
    for (const table of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'form_submissions', 'workflow_versions', 'workflows', 'form_versions', 'forms', 'custom_table_rows', 'custom_tables', 'object_audit_log', 'lifecycle_events', 'event_stream', 'github_sync_queue', 'github_sync_asset_map']) {
      await db.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.user_memberships WHERE user_id = $1 AND tenant_id = $2', [OWNER, TENANT]).catch(() => undefined)
    await db.query('DELETE FROM public.users WHERE id = $1 AND tenant_id = $2', [OWNER, TENANT]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT]).catch(() => undefined)
  }

  const rowsOf = async (tableId: string) => (await db.query('SELECT id, data FROM public.custom_table_rows WHERE tenant_id = $1 AND table_id = $2 ORDER BY created_at, id', [TENANT, tableId])).rows as Array<{ id: string; data: Record<string, any> }>

  /** JSON with sorted keys (jsonb does not keep key order). */
  const canonical = (v: unknown): string => JSON.stringify(v ?? null, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x))
  /** The server names people from the workspace, never from what the browser sent. */
  let personName = ''
  const expected = (c: (typeof CASES)[number]) => (c.key === 'people' ? (c.stored as any[]).map((p) => ({ ...p, name: personName })) : c.stored)

  /** Every case's value intact in a stored row (or submission). */
  function expectIntact(where: string, data: Record<string, any>) {
    const wrong = CASES.filter((c) => canonical(data[c.key]) !== canonical(expected(c)))
      .map((c) => `${c.name} (${c.key}): expected ${JSON.stringify(c.stored)}, got ${JSON.stringify(data[c.key])}`)
    expect(wrong, `${where}:\n${wrong.join('\n')}`).toEqual([])
    expect(data.lookup_label, `${where}: lookup label`).toBe('Widget')
    expect(data.lookups_label, `${where}: lookups labels`).toEqual(['Widget', 'Gadget'])
  }

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = API_URL
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY
    await db.connect()
    await cleanup()
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'QA field matrix', 'qa-field-matrix')`, [TENANT])
    await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, 'qa-mde-e2e@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated') ON CONFLICT DO NOTHING`, [OWNER])
    await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`, [OWNER, TENANT])
    admin = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    productsTable = String((await createDataTable(ctx(), { name: 'Products', columns: [{ key: 'sku', name: 'SKU', type: 'text' }, { key: 'name', name: 'Name', type: 'text' }] }) as any).id)
    await upsertRows(ctx(), productsTable, [{ data: { sku: 'SKU-1', name: 'Widget' } }, { data: { sku: 'SKU-2', name: 'Gadget' } }])
    const defs = matrixFieldDefs().filter((f) => !FILE_KEYS.has(f.key)).map((f) => (f.type === 'lookup' ? { ...f, lookup: { ...f.lookup, table_id: productsTable } } : f))
    fields = normalizeTaskFields(defs) as TaskFieldDef[]
    layout = { rows: fields.map((f) => ({ columns: 1, cells: [{ field_key: f.key, span: 1 }] })) }
    sent = Object.fromEntries(CASES.map((c) => [c.key, c.sent]))
    const user = (await db.query('SELECT display_name, email FROM public.users WHERE id = $1', [OWNER])).rows[0]
    personName = user?.display_name || user?.email || 'A person'
  }, 60_000)

  afterAll(async () => {
    await cleanup().catch(() => undefined)
    await db.end()
    process.env.NEXT_PUBLIC_SUPABASE_URL = prev.url
    process.env.SUPABASE_SERVICE_ROLE_KEY = prev.key
  })

  it('Send to a workflow: the new table\'s columns are typed, and the Form submitted run stores every value intact', async () => {
    const form = await createForm(ctx(), { name: 'QA field matrix', fields, layout } as any) as any
    const sources = dataEventSources(fields, form.name)
    const table = proposeTable(sources[0], form.name)
    const step = proposedStep(table, sources[0], 'step_1')
    const created = await createDataEventWorkflow(ctx(), { form_id: form.id, plan: { destination: 'workflow', steps: [step] }, new_tables: [table] })
    subsTable = created.tables[0].id
    const columns = (await db.query('SELECT columns FROM public.custom_tables WHERE id = $1', [subsTable])).rows[0].columns as Array<{ key: string; type: string }>
    const typeOf = Object.fromEntries(columns.map((c) => [c.key, c.type]))
    for (const c of CASES) expect(typeOf[c.key], `${c.name} column`).toBe(c.column)
    expect([typeOf.lookup_label, typeOf.lookups_label]).toEqual(['text', 'multiselect'])

    await publishWorkflow(ctx(), created.workflow.id)
    await setWorkflowActive(ctx(), created.workflow.id, true)
    const result = await submitForm(ctx(), form.id, { values: sent })
    const submission = (await db.query('SELECT values FROM public.form_submissions WHERE id = $1', [result.submission.id])).rows[0].values
    expectIntact('stored submission', submission)

    const jobs = (await db.query('SELECT * FROM public.workflow_queue WHERE tenant_id = $1 AND workflow_id = $2', [TENANT, created.workflow.id])).rows
    expect(jobs).toHaveLength(1)
    await db.query(`UPDATE public.workflow_queue SET status = 'processing', locked_at = now(), locked_by = 'matrix', attempts = attempts + 1 WHERE id = $1`, [jobs[0].id])
    const summary = await runJob(admin, { ...jobs[0], status: 'processing' })
    expect(summary.status).toBe('completed')
    const [row] = await rowsOf(subsTable)
    expectIntact('row written by the workflow', row.data)
    // System columns under their keys, never their labels.
    expect(row.data.date_created).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(row.data).not.toHaveProperty('Date Created')
    expect(typeof row.data.id).toBe('number')
    // Nothing was reported as not fitting.
    const run = (await db.query('SELECT node_results FROM public.workflow_runs WHERE tenant_id = $1 AND workflow_id = $2', [TENANT, created.workflow.id])).rows[0]
    expect(JSON.stringify(run.node_results)).not.toMatch(/cell_warnings/)
  }, 120_000)

  it('Write directly: the After submit rule stores every value intact', async () => {
    expect(subsTable).toBeTruthy()
    await db.query('DELETE FROM public.custom_table_rows WHERE tenant_id = $1 AND table_id = $2', [TENANT, subsTable])
    const form = await createForm(ctx(), { name: 'QA field matrix (direct)', fields, layout } as any) as any
    const sources = dataEventSources(fields, form.name)
    const step = proposedStep(proposeTable(sources[0], form.name), sources[0], 'step_1')
    const compiled = await planDataEventRule(ctx(), { form_id: form.id, plan: { destination: 'direct', steps: [{ ...step, target: { kind: 'table', id: subsTable, name: 'QA field matrix submissions' } }] } })
    expect(compiled.problems.filter((p) => p.severity === 'error')).toEqual([])
    await updateForm(ctx(), form.id, { layout: { ...layout, rules: [compiled.rule], variables: compiled.variables } } as any)
    await submitForm(ctx(), form.id, { values: sent })
    const [row] = await rowsOf(subsTable)
    expectIntact('row written directly', row.data)
    expect(row.data).not.toHaveProperty('Date Created')

    // The task-form path: the values as a completed task stores them, the same rule.
    await db.query('DELETE FROM public.custom_table_rows WHERE tenant_id = $1 AND table_id = $2', [TENANT, subsTable])
    const saved = await getForm(ctx(), form.id) as any
    const stored = { ...coerceTaskFieldValues(fields, sent), people: expected(CASES.find((c) => c.key === 'people')!), lookup_label: 'Widget', lookups_label: ['Widget', 'Gadget'] }
    await runButtonActions(ctx(), admin as any, {
      button: { id: 'submit', label: 'Submit', kind: 'submit' } as any, values: stored, form: { id: form.id, name: form.name },
      submissionId: null, taskId: '0de7a000-0000-4000-8000-0000000000f2', fields, layout: saved.layout,
    })
    const [taskRow] = await rowsOf(subsTable)
    expectIntact('row written by the task form', taskRow.data)
  }, 120_000)
})
