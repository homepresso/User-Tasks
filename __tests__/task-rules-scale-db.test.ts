/**
 * Task rules at scale: a rules task for everyone in a 10,000-member
 * workspace (20 directors by job title, 9,000 responses already in). Measures
 * the engine step (rule groups + snapshot), one response evaluated (tally in
 * one statement), the tally function alone with its plan, and the old paged
 * read for comparison. Opt-in (seeds 10,000 people):
 *   . pg.env && TASK_RULES_SCALE=1 npx vitest run --no-file-parallelism __tests__/task-rules-scale-db.test.ts
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const ENABLED = Boolean(DB_URL && process.env.TASK_RULES_SCALE === '1')
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const S = 'ac000000-0000-4000-8000-000000000001'
const N = 10_000
const su = (n: number) => `ac${n.toString(16).padStart(6, '0')}-0000-4000-8000-0000000000ac`
const UID = `('ac' || lpad(to_hex(n), 6, '0') || '-0000-4000-8000-0000000000ac')::uuid`

let supabase: SupabaseClient
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => supabase }))

describe.skipIf(!ENABLED)('scale: task rules with 10,000 responders', () => {
  const db = new Client({ connectionString: DB_URL })
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[]

  async function cleanup() {
    for (const table of ['task_rule_voters', 'task_rule_state', 'task_responses', 'task_assignees', 'notifications', 'lifecycle_events', 'workflow_logs', 'workflow_queue', 'workflow_runs', 'tasks', 'workflows', 'user_roles', 'user_memberships', 'object_audit_log']) {
      await db.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [S]).catch(() => undefined)
    }
    await db.query('SET session_replication_role = replica')
    await db.query(`DELETE FROM public.users WHERE tenant_id = $1`, [S])
    await db.query(`DELETE FROM auth.users WHERE id::text LIKE 'ac%-0000-4000-8000-0000000000ac'`)
    await db.query('SET session_replication_role = DEFAULT')
    await db.query('DELETE FROM public.email_templates WHERE tenant_id = $1', [S]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = $1', [S])
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    await q(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Rules scale', 'scale-task-rules')`, [S])
    await db.query('SET session_replication_role = replica')
    await q(`INSERT INTO auth.users (id, email, instance_id, aud, role) SELECT ${UID}, 'rs' || n || '@scale.test', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated' FROM generate_series(1, $1::int) n`, [N])
    await q(`INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) SELECT ${UID}, $2::uuid, $2::uuid, 'rs' || n || '@scale.test', 'Person ' || n FROM generate_series(1, $1::int) n`, [N, S])
    await q(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active, job_title) SELECT ${UID}, $2::uuid, 'member', true, CASE WHEN n <= 20 THEN 'Director' ELSE 'Analyst' END FROM generate_series(1, $1::int) n`, [N, S])
    await db.query('SET session_replication_role = DEFAULT')
    await q('ANALYZE public.users; ANALYZE public.user_memberships')
  }, 300_000)

  afterAll(async () => {
    await cleanup().catch(() => undefined)
    await db.end()
  })

  it('engine step, one response, the tally and its plan', async () => {
    const id = 'ac000000-0000-4000-8000-000000000c01'
    await q(`INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, 'Scale rules', true, 'manual', $3::jsonb, $4::jsonb)`, [id, S, JSON.stringify([
      { id: 'start', type: 'manual', label: 'Start', config: {} },
      { id: 'approve', type: 'user_task', label: 'Approve', config: {
        task_title: 'Approve the budget (USD 1,200,000)', outcomes: ['Approved', 'Rejected'], assignees: [{ type: 'everyone' }], assignees_mode: 'everyone',
        task_rules: {
          groups: [{ id: 'directors', label: 'Directors', any_of: [{ type: 'job_title', value: 'Director' }] }],
          decisions: [
            { outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'directors' } },
            { outcome: 'Approved', when: { type: 'and', all: [{ type: 'threshold', outcome: 'Approved', fraction: 'two_thirds' }, { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' }] } },
          ],
        },
      } },
    ]), JSON.stringify([{ id: 'e1', source: 'start', target: 'approve' }])])
    const { executeWorkflow } = await import('@/lib/workflow-engine')
    let t0 = Date.now()
    const result = await executeWorkflow(id, undefined, false, {}, undefined, undefined, undefined, { supabase })
    const stepMs = Date.now() - t0
    expect(result.error).toBeUndefined()
    const [task] = await q('SELECT * FROM public.tasks WHERE tenant_id = $1 AND workflow_run_id = $2', [S, result.run_id])
    const [{ voters, directors }] = await q(`SELECT count(*)::int AS voters, count(*) FILTER (WHERE 'directors' = ANY(groups))::int AS directors FROM public.task_rule_voters WHERE task_id = $1`, [task.id])
    expect(voters).toBe(N)
    expect(directors).toBe(20)

    // 9,000 people already responded (6,700 Approved, 2,300 Rejected — none of them directors).
    await q(`INSERT INTO public.task_responses (tenant_id, task_id, user_id, outcome) SELECT $1, $2, ${UID}, CASE WHEN n <= 6720 THEN 'Approved' ELSE 'Rejected' END FROM generate_series(21, 9020) n`, [S, task.id])
    await q('ANALYZE public.task_responses; ANALYZE public.task_rule_voters')

    const { recordTaskResponse } = await import('@/lib/task-completion')
    const { loadRuleTally, legacyTally } = await import('@/lib/tasks/task-rules-runtime')
    const samples: number[] = []
    for (let i = 0; i < 5; i++) {
      const current = (await q('SELECT * FROM public.tasks WHERE id = $1', [task.id]))[0]
      t0 = Date.now()
      const r = await recordTaskResponse({ supabase, task: current, userId: su(9100 + i), outcome: 'Approved', source: 'api' })
      samples.push(Date.now() - t0)
      expect(r.status).toBe('waiting')
    }
    t0 = Date.now()
    const tally = await loadRuleTally(supabase, task.id)
    const tallyMs = Date.now() - t0
    expect(tally!.buckets.reduce((a, b) => a + b.count, 0)).toBe(N)
    t0 = Date.now()
    await legacyTally(supabase, task)
    const pagedMs = Date.now() - t0
    const plan = (await q('EXPLAIN (ANALYZE, BUFFERS) SELECT public.task_rule_tally($1)', [task.id])).map((r: any) => r['QUERY PLAN']).join('\n')
    const inner = (await q(`EXPLAIN ANALYZE SELECT v.groups, v.stage, r.outcome, count(*) FROM public.task_rule_voters v LEFT JOIN public.task_responses r ON r.task_id = v.task_id AND r.user_id = v.user_id LEFT JOIN public.user_memberships m ON m.user_id = v.user_id AND m.tenant_id = v.tenant_id WHERE v.task_id = $1 GROUP BY 1, 2, 3`, [task.id])).map((r: any) => r['QUERY PLAN']).join('\n')

    // The second director decides — the decision is still one tally statement.
    await recordTaskResponse({ supabase, task: (await q('SELECT * FROM public.tasks WHERE id = $1', [task.id]))[0], userId: su(1), outcome: 'Approved', source: 'api' })
    t0 = Date.now()
    const decided = await recordTaskResponse({ supabase, task: (await q('SELECT * FROM public.tasks WHERE id = $1', [task.id]))[0], userId: su(2), outcome: 'Approved', source: 'api' })
    const decideMs = Date.now() - t0
    expect(decided.status).toBe('completed')
    console.log(`[rules-scale] engine step (10,000 people, job-title group, snapshot): ${stepMs} ms`)
    console.log(`[rules-scale] one response against 9,000+ responses: ${samples.join(', ')} ms`)
    console.log(`[rules-scale] deciding response (2nd director): ${decideMs} ms`)
    console.log(`[rules-scale] task_rule_tally alone: ${tallyMs} ms; old paged read of every response: ${pagedMs} ms`)
    console.log(`[rules-scale] plan:\n${plan}\n[rules-scale] inner aggregate:\n${inner}`)
    expect(Math.min(...samples)).toBeLessThan(2000)
  }, 600_000)
})
