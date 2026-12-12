import { describe, expect, it, vi } from 'vitest'

/**
 * Regression (live 2026-12-04, Northwind Support → Ticket reply): a reply box
 * with failed_when "result.result_ok eq false" and a workflow that never sets
 * result_ok showed "Not sent: The workflow run failed" although the reply went
 * out — the shared evaluator reads a missing value as false. A run variable
 * the workflow didn't set is not false (lib/apps/optimistic.ts
 * explicitResultCondition). Exercises the whole path: derived reply rule →
 * engine → rule-action service → background start → run status → tray.
 */
process.env.WORKFLOW_SIGNING_SECRET = 'repro-signing-secret-0123456789abcdef'
const RUN = '816ab598-88b4-4c3c-a2e2-a812a5d3f64b'
const WF = '964f3a61-3009-4beb-a69b-d80fcb06c98c'
const runs: Record<string, Record<string, unknown>> = {}
let mode: 'web' | 'queue' = 'web'
vi.mock('@/lib/services/_shared', () => ({ audit: async () => undefined, serviceRoleClient: async () => ({}), dbError: (e: unknown) => e }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
vi.mock('@/lib/processing/dispatch', () => ({
  handsOff: async () => mode === 'queue', QueuedRunTimeoutError: class extends Error {},
  startRun: async (input: { onRunCreated?: (id: string) => void; wait?: boolean }) => {
    if (input.wait === false) return { status: 'queued', node_results: {}, queued: { job_id: 'job-1' } }
    await Promise.resolve() // the engine reads the workflow first
    runs[RUN] = { id: RUN, tenant_id: 'tenant-a', status: 'running', variables: {} }
    input.onRunCreated?.(RUN)
    await new Promise((r) => setTimeout(r, 30))
    runs[RUN] = { ...runs[RUN], status: 'completed', variables: { action: 'reply', reply_text: 'hi' } }
    return { status: 'completed', run_id: RUN, node_results: {} }
  },
}))
import { QueryClient } from '@tanstack/react-query'
import { derivedReplyRules, replySent, replyVariants, replyAnswers } from '@/lib/apps/conversation-reply'
import { conversationReplySchema } from '@/lib/apps/schema'
import { runRules, type AppRule, type EngineEnv, type RuleOutcome } from '@/lib/apps/rules'
import { appActionDeps, runAppRuleAction } from '@/lib/services/app-rule-actions'
import { getAppRunStatus, runStatusDeps } from '@/lib/services/app-run-status'
import { startInBackground } from '@/lib/services/workflow-start'
import { trackBackgroundRun, trayDeps } from '@/components/apps/action-tray'
import type { ServiceContext } from '@/lib/services/context'

const ctx = { tenantId: 'tenant-a', actorId: '77777777-7777-4777-8777-777777777777', authKind: 'session', source: 'ui', permissions: new Set(['workflows.view', 'workflows.activate']), supabase: {} } as unknown as ServiceContext
const reply = conversationReplySchema.parse({ input: 'text', run: 'background', optimistic: true,
  action: { kind: 'start_workflow', workflow_id: WF, inputs: { action: 'reply', ticket_id: '{{filter.ticket}}', reply_text: '{{reply.text}}', actor_email: '{{sys.user.email}}', customer_id: '{{var.user_id}}' } },
  on_result: { refresh: 'page', failed_when: { match: 'any', conditions: [{ column: 'result.result_ok', operator: 'eq', value: 'false' }] }, failure_message: 'Not sent: {{result.result_message}}' } })

describe('a run variable the workflow never set is not false', () => {
  it('explicit result conditions', async () => {
    const { explicitResultCondition } = await import('@/lib/apps/optimistic')
    const { conditionsMet } = await import('@/lib/apps/rules')
    const scope = (r: Record<string, unknown>) => ({ param: {}, var: {}, sys: { now: '' }, filter: {}, results: [{}, r] }) as never
    const eqFalse = explicitResultCondition({ column: 'results.1.result_ok', operator: 'eq', value: 'false' })
    const neqFalse = explicitResultCondition({ column: 'results.1.result_ok', operator: 'neq', value: 'false' })
    const g = (c: unknown) => ({ match: 'all', conditions: [c] }) as never
    expect(conditionsMet(g(eqFalse), scope({ status: 'completed' }))).toBe(false)
    expect(conditionsMet(g(neqFalse), scope({ status: 'completed' }))).toBe(true)
    expect(conditionsMet(g(eqFalse), scope({ result_ok: false }))).toBe(true)
    expect(conditionsMet(g(eqFalse), scope({ result_ok: 'false' }))).toBe(true)
    expect(conditionsMet(g(neqFalse), scope({ result_ok: true }))).toBe(true)
    // The start action's own fields keep their meaning.
    expect(explicitResultCondition({ column: 'results.1.status', operator: 'eq', value: 'failed' })).toEqual({ column: 'results.1.status', operator: 'eq', value: 'failed' })
  })

  it('a button whose workflow sets no result_ok: the success message, no refusal toast (waited and background)', async () => {
    const { workflowActions } = await import('@/lib/apps/button-rules')
    const { conditionsMet } = await import('@/lib/apps/rules')
    for (const extra of [{}, { run: 'background' }]) {
      const then = workflowActions({ kind: 'start_workflow', workflow_id: WF, inputs: { a: '1' }, success_message: 'Ticket closed', result_variables: ['result_ok', 'result_message'], on_result: [{ when: { match: 'all', conditions: [{ column: 'result_ok', operator: 'eq', value: 'false' }] }, message: '{{result.result_message}}', tone: 'danger' }], ...extra }, 'Close', 0)
      const scope = { param: {}, var: {}, sys: { now: '' }, filter: {}, results: [{ started: true, status: 'completed', run_id: 'r' }] } as never
      const shown = then.filter((a) => a.type === 'message' && (!a.when || conditionsMet(a.when, scope))).map((a) => a.tone)
      expect(shown).toEqual(['success'])
    }
  })
})

describe('live reply config', () => {
  for (const m of ['web', 'queue'] as const) it(`sends in ${m} mode`, async () => {
    mode = m
    const rule = derivedReplyRules({ id: 'conversation-1', type: 'conversation', config: { reply } })[0] as AppRule
    Object.assign(appActionDeps, {
      loadRule: async () => ({ db: {}, app: { id: 'app', name: 'Support' }, page: { id: 'p', title: 'Ticket' }, role: 'editor', viewer: { userId: 'u', teamIds: [], roleIds: [] }, rule }),
      facts: async () => ({ can: () => true, formGrants: new Set(), visibleReports: new Set(), exists: { form: new Set(), workflow: new Set([WF]), data_table: new Set(), report: new Set(), reference: new Set() } }),
      rateLimit: async () => ({ ok: true, retryAfterMs: 0 }), cache: async () => null,
      startWorkflow: async (_c: unknown, input: { background?: boolean }) => { const r = await startInBackground({ workflowId: WF, tenantId: 'tenant-a', taskId: null, variables: {}, versionId: null, initiator: { userId: 'u', via: 'ui' } as never, priority: 90 }); return { mode: 'async', job_id: r.job_id ?? '', run_id: r.run_id, bg: input.background } },
    })
    const jobs: Record<string, Record<string, unknown>> = { 'job-1': { id: 'job-1', tenant_id: 'tenant-a', status: 'completed', run_id: RUN } }
    if (m === 'queue') runs[RUN] = { id: RUN, tenant_id: 'tenant-a', status: 'completed', variables: {} }
    runStatusDeps.db = async () => ({ from: (t: string) => { const e: Record<string, unknown> = {}; const q: Record<string, unknown> = { select: () => q, eq: (k: string, v: unknown) => { e[k] = v; return q }, maybeSingle: async () => ({ data: (t === 'workflow_runs' ? runs : jobs)[String(e.id)] ?? null }) }; return q } })
    trayDeps.fetch = async (b) => getAppRunStatus(ctx, b) as never
    const client = new QueryClient()
    const log: string[] = []
    const env: EngineEnv = {
      scope: () => ({ param: {}, var: { user_id: 'c1' }, sys: { now: '', user: { email: 'a@b' } }, filter: { ticket: 't1' } }) as never,
      setVariable: () => ({ changed: false }),
      runClient: async (a) => { log.push(`${a.type}:${(a as { text?: string }).text ?? ''}`); return null },
      runServer: async (r, path, slots, key) => (await runAppRuleAction(ctx, 'app', { page: 'p', rule_id: r.id, path, values: slots, idempotency_key: key ?? 'kkkkkkkkk' })).result,
      awaitRun: (s) => trackBackgroundRun(client, { ticket: s.ticket, label: 'Send', app: 'app', page: 'p', rule: rule.id, widget: 'conversation-1', button: 0, sources: new Set() }),
    }
    const v = replyVariants(reply)[0]
    const outcomes: RuleOutcome[] = []
    await runRules([rule], { type: 'reply_sent', widget: 'conversation-1', button: 0, key: 'rpkey12345', answers: replyAnswers(reply, { text: 'hi', html: '<p>hi</p>' }), payload: {} }, env, 0, outcomes)
    expect(replySent(reply, v, outcomes, 'conversation-1')).toEqual({ sent: true, error: null })
    const final = await outcomes[0].settled!
    expect(replySent(reply, v, [final], 'conversation-1')).toEqual({ sent: true, error: null })
  })
})
