/**
 * The "Form submitted" trigger lookup on every submission, against a real
 * database (2026-11-28 uncovered-areas review). It read every active
 * form-triggered workflow of the workspace with its draft AND published nodes
 * in full and filtered in memory; now the database filters on the trigger
 * node and only matching definitions are read.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import { appendFileSync } from 'node:fs'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { enqueueFormSubmittedWorkflows } from '@/lib/services/form-submissions'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000af'
const FORM = '0a4f0000-0000-4000-8000-0000000000b0'
const OTHERS = 300
const MEASURE_LOG = process.env.PERF_MEASURE_LOG

async function cleanup(db: Client) {
  await db.query(`UPDATE public.workflows SET published_version_id = NULL WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  for (const t of ['workflow_queue', 'workflow_versions', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

const filler = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, type: 'set_variable', label: `Step ${i}`, config: { name: `v${i}`, expression: 'x'.repeat(400) } }))
const nodesFor = (formId: string, draftFormId = formId) => ({
  version: [{ id: 't', type: 'form_submitted', label: 'Form', config: { form_id: formId } }, ...filler],
  draft: [{ id: 't', type: 'form_submitted', label: 'Form', config: { form_id: draftFormId } }, ...filler],
})

describe.skipIf(!DB_URL)('form submitted trigger lookup (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient
  const ids: Record<string, string> = {}

  async function workflow(name: string, versionForm: string | null, draftForm: string) {
    const n = nodesFor(versionForm ?? draftForm, draftForm)
    const { rows: [wf] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, true, 'form_submitted', $3::jsonb, '[]'::jsonb) RETURNING id`,
      [TENANT, name, JSON.stringify(n.draft)])
    if (versionForm !== null) {
      const { rows: [v] } = await db.query(
        `INSERT INTO public.workflow_versions (tenant_id, workflow_id, version_number, nodes, edges, trigger_type) VALUES ($1, $2, 1, $3::jsonb, '[]'::jsonb, 'form_submitted') RETURNING id`,
        [TENANT, wf.id, JSON.stringify(n.version)])
      await db.query(`UPDATE public.workflows SET published_version_id = $2 WHERE id = $1`, [wf.id, v.id])
    }
    return wf.id as string
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf form trigger', 'perf-form-trigger')`, [TENANT])
    for (let i = 0; i < OTHERS; i++) await workflow(`other ${i}`, `0a4f0000-0000-4000-8100-${String(i).padStart(12, '0')}`, `0a4f0000-0000-4000-8100-${String(i).padStart(12, '0')}`)
    ids.published = await workflow('published for the form', FORM, '0a4f0000-0000-4000-8200-000000000001')
    ids.draftOnly = await workflow('draft for the form', null, FORM)
    ids.republished = await workflow('draft moved to the form, published elsewhere', '0a4f0000-0000-4000-8200-000000000002', FORM)
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 120_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 120_000)

  it('queues the workflows whose deciding definition names the form, and only those', async () => {
    const payload = { form_id: FORM, form_button: null, form_outcome: null, submitted_by: null }
    await enqueueFormSubmittedWorkflows(supabase as any, TENANT, payload) // warm-up
    await db.query(`DELETE FROM public.workflow_queue WHERE tenant_id = $1`, [TENANT])
    const t0 = performance.now()
    const runs = 10
    for (let i = 0; i < runs; i++) await enqueueFormSubmittedWorkflows(supabase as any, TENANT, payload)
    const ms = (performance.now() - t0) / runs
    if (MEASURE_LOG) appendFileSync(MEASURE_LOG, `enqueueFormSubmittedWorkflows, ${OTHERS + 3} form-triggered workflows (40-node definitions): ${ms.toFixed(1)} ms per submission\n`)
    const { rows } = await db.query(`SELECT workflow_id, count(*)::int AS n FROM public.workflow_queue WHERE tenant_id = $1 GROUP BY 1`, [TENANT])
    const queued = Object.fromEntries(rows.map((r) => [r.workflow_id, r.n]))
    expect(queued).toEqual({ [ids.published]: runs, [ids.draftOnly]: runs })
  }, 120_000)
})
