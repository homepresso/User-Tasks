import { describe, expect, it, vi } from 'vitest'

/**
 * Click → feedback / click → confirmed for a "Ban user" button, through the
 * real pieces: the derived rule (lib/apps/button-rules.ts), the rule engine,
 * the rule-action service (lib/services/app-rule-actions.ts), the background
 * start (lib/services/workflow-start.ts startInBackground), the run registry,
 * the run status long poll (lib/services/app-run-status.ts), the action tray
 * and the optimistic cache — with simulated provider latency (network, the
 * session check, each database round trip, the workflow's Firebase callable
 * and push, the widget re-read).
 *
 *   BENCH=1 npx vitest run __tests__/apps-action-latency-bench.test.ts   realistic latencies, prints the table
 *   (default)                                                            scaled down, asserts the shape
 *
 * BEFORE = the live behaviour: the button waits for the run (result_variables
 * + on_result), shows its toast after it, then refreshes the page; plus the
 * two database round trips this branch removed (facts → rate limit → replay
 * read were sequential; the workflow's published version was a second read).
 * AFTER = optimistic + run "background".
 */

process.env.WORKFLOW_SIGNING_SECRET = 'bench-signing-secret-0123456789abcdef'
const BENCH = process.env.BENCH === '1'
const L = BENCH
  ? { oneWay: 30, session: 35, db: 12, firebase: 1800, push: 700, widgetRead: 350 }
  : { oneWay: 3, session: 3, db: 2, firebase: 150, push: 60, widgetRead: 30 }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const db = (n = 1) => sleep(L.db * n)

const RUN = '11111111-1111-4111-8111-111111111111'
const WF = '22222222-2222-4222-8222-222222222222'
const runs: Record<string, Record<string, unknown>> = {}

vi.mock('@/lib/services/_shared', () => ({ audit: async () => undefined, serviceRoleClient: async () => ({}), dbError: (e: unknown) => e }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
// The engine: reads the workflow + version, inserts the run row (onRunCreated), runs the steps, updates the row.
vi.mock('@/lib/processing/dispatch', () => ({
  handsOff: async () => false,
  QueuedRunTimeoutError: class extends Error {},
  startRun: async (input: { onRunCreated?: (id: string) => void }) => {
    await db(2)
    await db(1)
    runs[RUN] = { id: RUN, tenant_id: 'tenant-a', status: 'running', variables: {} }
    input.onRunCreated?.(RUN)
    await sleep(L.firebase) // the Firebase callable
    await sleep(L.push) // the FCM push
    runs[RUN] = { ...runs[RUN], status: 'completed', variables: { result_ok: true, result_message: 'User banned' } }
    await db(1)
    return { status: 'completed', run_id: RUN, node_results: {} }
  },
}))

import { QueryClient } from '@tanstack/react-query'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { runRules, type AppRule, type EngineEnv, type RuleOutcome } from '@/lib/apps/rules'
import { resolveOptimistic } from '@/lib/apps/optimistic'
import { resolveTemplate } from '@/lib/apps/variables'
import { appActionDeps, runAppRuleAction } from '@/lib/services/app-rule-actions'
import { getAppRunStatus, runStatusDeps } from '@/lib/services/app-run-status'
import { startInBackground } from '@/lib/services/workflow-start'
import { applyOptimistic } from '@/components/apps/optimistic-cache'
import { trackBackgroundRun, trayDeps } from '@/components/apps/action-tray'
import type { ServiceContext } from '@/lib/services/context'

const ctx = { tenantId: 'tenant-a', actorId: '77777777-7777-4777-8777-777777777777', authKind: 'session', source: 'ui', permissions: new Set(['workflows.view', 'workflows.activate']),
  supabase: { from: () => { const q: Record<string, unknown> = { select: () => q, eq: () => q, maybeSingle: async () => { await db(); return { data: runs[RUN] ?? null } } }; return q } } } as unknown as ServiceContext

const std = { result_variables: ['result_ok', 'result_message'], on_result: [{ when: { match: 'all', conditions: [{ column: 'result.result_ok', operator: 'eq', value: 'false' }] }, message: '{{result.result_message}}', tone: 'danger' }] }
const button = (instant: boolean) => ({ label: 'Ban user', action: { kind: 'start_workflow', workflow_id: WF, inputs: { uid: '{{filter.user}}', banned: 'true' }, ...std, success_message: 'User banned', ...(instant ? { optimistic: { update: { widget: 'users', key: '{{filter.user}}', set: { account_state: 'Banned' } } } } : {}) } })

async function measure(instant: boolean) {
  for (const k of Object.keys(runs)) delete runs[k]
  const rule = derivedButtonRules({ widgets: [{ id: 'acts', type: 'actions', config: { buttons: [button(instant)] } }] })[0] as AppRule
  const removedTrips = instant ? 0 : 3 // before: facts → rate → replay sequential (+2), the version read (+1)
  Object.assign(appActionDeps, {
    loadRule: async () => { await db(3 + removedTrips); return { db: {}, app: { id: 'app-1', name: 'People' }, page: { id: 'p', title: 'User' }, role: 'contributor', viewer: { userId: 'u', teamIds: [], roleIds: [] }, rule } },
    facts: async () => { await db(); return { can: () => true, formGrants: new Set(), visibleReports: new Set(), exists: { form: new Set(), workflow: new Set([WF]), data_table: new Set(), report: new Set(), reference: new Set() } } },
    rateLimit: async () => { await db(); return { ok: true, retryAfterMs: 0 } },
    cache: async () => ({ get: async () => { await db(); return null }, set: async () => { await db() } }),
    startWorkflow: async (_c: ServiceContext, input: { background?: boolean }) => {
      await db(1) // the workflow (with its published version embedded)
      if (input.background) { const r = await startInBackground({ workflowId: WF, tenantId: 'tenant-a', taskId: null, variables: {}, versionId: null, initiator: { userId: 'u', via: 'ui' } as never, priority: 90 }); return { mode: 'async', job_id: r.job_id ?? '', run_id: r.run_id } }
      const { startRun } = await import('@/lib/processing/dispatch')
      const o = await startRun({ workflowId: WF, tenantId: 'tenant-a' } as never)
      return { mode: 'sync', run_id: o.run_id, status: o.status }
    },
  })
  runStatusDeps.db = async () => ({ from: (t: string) => { const eqs: Record<string, unknown> = {}; const q: Record<string, unknown> = { select: () => q, eq: (k: string, v: unknown) => { eqs[k] = v; return q }, maybeSingle: async () => { await db(); return { data: t === 'workflow_runs' ? runs[String(eqs.id)] ?? null : null } } }; return q } })
  trayDeps.fetch = async (body) => { await sleep(L.oneWay + L.session); const r = await getAppRunStatus(ctx, body); await sleep(L.oneWay); return r as never }
  trayDeps.toast = () => undefined

  const client = new QueryClient()
  client.setQueryData(['apps', 'widget', 'app-1', 'p', 'users', {}, null, null, null], { type: 'data_grid', rows: Array.from({ length: 50 }, (_, i) => ({ id: `u${i}`, data: { _id: `u${i}`, account_state: 'Active' } })), total: 50 })
  const t0 = performance.now()
  const marks: Record<string, number> = {}
  const mark = (k: string) => { if (marks[k] === undefined) marks[k] = performance.now() - t0 }
  const scope = () => ({ param: {}, var: {}, sys: { now: '' }, filter: { user: 'u7' } }) as never
  const env: EngineEnv = {
    scope, setVariable: () => ({ changed: false }),
    runClient: async (a) => {
      if (a.type === 'message') mark(`message:${a.tone}`)
      if (a.type === 'refresh') { await sleep(L.widgetRead); mark('confirmed') }
      return null
    },
    runServer: async (r, path, slots, key) => {
      // The runtime shows "Saving…" before the request leaves (after: pending toast + busy button).
      if (instant) mark('feedback')
      await sleep(L.oneWay + L.session)
      const out = await runAppRuleAction(ctx, 'app-1', { page: 'p', rule_id: r.id, path, values: slots, idempotency_key: key ?? `k${Math.random()}` })
      await sleep(L.oneWay)
      mark('server_answered')
      return out.result
    },
    optimistic: (config, s) => {
      const h = applyOptimistic(client, { app: 'app-1', page: 'p', ops: resolveOptimistic(config, (t) => resolveTemplate(t, s), 'b').ops })
      mark('optimistic_shown')
      return { done: h.done, fail: h.fail }
    },
    awaitRun: (started) => trackBackgroundRun(client, { ticket: started.ticket, label: 'Ban user', app: 'app-1', page: 'p', rule: rule.id, widget: 'acts', button: 0, sources: new Set() }),
  }
  const outcomes: RuleOutcome[] = []
  await runRules([rule], { type: 'button_click', widget: 'acts', button: 0, payload: { label: 'Ban user' } }, env, 0, outcomes)
  mark('button_free')
  await outcomes[0].settled
  if (!instant) mark('feedback') // before: nothing showed until the run's toast
  const grid = client.getQueryData(['apps', 'widget', 'app-1', 'p', 'users', {}, null, null, null]) as { rows: Array<{ data: { account_state: string } }> }
  return { marks: { ...marks, feedback: instant ? marks.feedback : marks['message:success'] } as Record<string, number>, optimisticRow: grid.rows[7].data.account_state }
}

describe('app action latency (simulated providers)', () => {
  it('background + optimistic: feedback at once, the button free after the start, confirmed after the run', async () => {
    const before = await measure(false)
    const after = await measure(true)
    const runMs = L.firebase + L.push
    if (BENCH) {
      const row = (k: string, b?: number, a?: number) => `${k.padEnd(34)} ${b === undefined ? '—'.padStart(8) : `${Math.round(b)} ms`.padStart(8)} ${a === undefined ? '—'.padStart(8) : `${Math.round(a)} ms`.padStart(8)}`
      const table = ['', `Simulated: one-way network ${L.oneWay} ms, session ${L.session} ms, DB round trip ${L.db} ms, Firebase ${L.firebase} ms + push ${L.push} ms, widget re-read ${L.widgetRead} ms`, `${''.padEnd(34)} ${'before'.padStart(8)} ${'after'.padStart(8)}`,
        row('click → feedback', before.marks.feedback, after.marks.feedback),
        row('click → row shows the change', before.marks.confirmed, after.marks.optimistic_shown),
        row('click → server answered', before.marks.server_answered, after.marks.server_answered),
        row('click → button free again', before.marks.button_free, after.marks.button_free),
        row('click → success toast', before.marks['message:success'], after.marks['message:success']),
        row('click → confirmed (fresh re-read)', before.marks.confirmed, after.marks.confirmed),
      ].join('\n')
      if (process.env.BENCH_OUT) (await import('node:fs')).writeFileSync(process.env.BENCH_OUT, table)
      else console.log(table)
    }
    expect(after.optimisticRow).toBe('Banned') // shown before the run ended (and kept: the real re-read is simulated)
    expect(after.marks.optimistic_shown).toBeLessThan(L.oneWay + L.session) // before the request even reached the server
    expect(after.marks.button_free).toBeLessThan(runMs / 2) // the background start answers without waiting for the run
    expect(before.marks.button_free).toBeGreaterThan(runMs) // the waited start held it for the whole run
    expect(after.marks.confirmed).toBeLessThan(before.marks.confirmed + L.widgetRead + 4 * (L.oneWay + L.session)) // confirmation is about as fast (one status answer more)
  }, 60_000)
})
