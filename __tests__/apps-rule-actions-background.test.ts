import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/services/_shared', () => ({ audit: async () => undefined, serviceRoleClient: async () => ({}), dbError: (e: unknown) => e }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))

import { appActionDeps, runAppRuleAction } from '@/lib/services/app-rule-actions'
import { verifyRunTicket } from '@/lib/services/app-run-status'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import type { AppRule } from '@/lib/apps/rules'
import type { ObjectFacts } from '@/lib/apps/governance'
import type { ServiceContext } from '@/lib/services/context'

const WF = '22222222-2222-4222-8222-222222222222'
const RUN = '11111111-1111-4111-8111-111111111111'
const ctx = (perms: string[]): ServiceContext => ({ supabase: {} as never, tenantId: 'tenant-a', actorId: '77777777-7777-4777-8777-777777777777', permissions: new Set(perms), authKind: 'session', source: 'ui' } as ServiceContext)
const CAN = ['workflows.view', 'workflows.activate']

// The saved page: a Ban button with an optimistic change (derived rule → start_workflow run "background").
const layout = { widgets: [{ id: 'user_actions', type: 'actions', config: { buttons: [{ label: 'Ban user', action: { kind: 'start_workflow', workflow_id: WF, inputs: { uid: '{{filter.user}}', banned: 'true' }, result_variables: ['result_ok', 'result_message'], optimistic: { update: { widget: 'user_profile', key: '{{filter.user}}', set: { isActive: 'false' } } } } }] } }] }
const rule = derivedButtonRules(layout)[0] as AppRule

let role: 'editor' | 'contributor' | 'viewer' = 'contributor'
const facts = (perms: Set<string>): ObjectFacts => ({ can: (p) => perms.has(p), formGrants: new Set(), visibleReports: new Set(), exists: { form: new Set(), workflow: new Set([WF]), data_table: new Set(), report: new Set(), reference: new Set() } })
const startWorkflow = vi.fn(async (_c: unknown, input: { background?: boolean }) => (input.background ? { mode: 'async', job_id: '', run_id: RUN } : { mode: 'sync', run_id: RUN, status: 'completed' }))
const cache = new Map<string, string>()

beforeEach(() => {
  process.env.WORKFLOW_SIGNING_SECRET = 'test-signing-secret-for-run-tickets-0123456789'
  role = 'contributor'; cache.clear(); startWorkflow.mockClear()
  Object.assign(appActionDeps, {
    loadRule: async () => ({ db: {}, app: { id: 'app-1', name: 'People' }, page: { id: 'page-1', title: 'User' }, role, viewer: { userId: 'u', teamIds: [], roleIds: [] }, rule }),
    facts: async (c: ServiceContext) => facts(new Set(c.permissions ?? [])),
    startWorkflow,
    rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
    cache: async () => ({ get: async (k: string) => cache.get(k) ?? null, set: async (k: string, v: string) => { cache.set(k, v) } }),
  })
})

const run = (c: ServiceContext, key = 'key-123456') => runAppRuleAction(c, 'app-1', { page: 'user', rule_id: rule.id, path: 'then.0', values: { 'inputs.uid': 'u-42' }, idempotency_key: key })

describe('background starts (start_workflow run "background")', () => {
  it('starts without waiting and answers with a ticket for this person and the saved rule\'s variables', async () => {
    expect(rule.then[0]).toMatchObject({ type: 'start_workflow', run: 'background' })
    const r = await run(ctx(CAN))
    expect(startWorkflow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workflow_id: WF, background: true, variables: expect.objectContaining({ uid: 'u-42', banned: 'true', app_id: 'app-1' }) }))
    const result = r.result as { background: boolean; run_id: string; ticket: string; status: string }
    expect(result).toMatchObject({ started: true, background: true, run_id: RUN, status: 'running' })
    expect(verifyRunTicket(ctx(CAN), result.ticket)).toMatchObject({ r: RUN, v: expect.arrayContaining(['result_ok', 'result_message']) })
  })

  it('governance is unchanged: viewers and people who can\'t start the workflow are refused before anything starts', async () => {
    role = 'viewer'
    await expect(run(ctx(CAN))).rejects.toMatchObject({ code: 'forbidden' })
    role = 'contributor'
    await expect(run(ctx(['workflows.view']), 'key-other1')).rejects.toMatchObject({ code: 'forbidden' })
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('a repeated idempotency key replays the same ticket (one start)', async () => {
    const a = await run(ctx(CAN))
    const b = await run(ctx(CAN))
    expect(startWorkflow).toHaveBeenCalledTimes(1)
    expect(b).toMatchObject({ replayed: true, result: { ticket: (a.result as { ticket: string }).ticket } })
  })

  it('without a signing key it waits for the run, as before', async () => {
    delete process.env.WORKFLOW_SIGNING_SECRET
    const saved = { e: process.env.ENCRYPTION_KEY, s: process.env.SUPABASE_SERVICE_ROLE_KEY }
    delete process.env.ENCRYPTION_KEY; delete process.env.SUPABASE_SERVICE_ROLE_KEY
    const { currentSigningKey } = await import('@/lib/config/signing')
    if (currentSigningKey()) return // a key from the bootstrap config: nothing to test here
    const q: Record<string, unknown> = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { variables: { result_ok: true, result_message: 'Banned' } } }) }
    const r = await run({ ...ctx(CAN), supabase: { from: () => q } } as never, 'key-nokey1')
    expect(startWorkflow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ async: false }))
    expect(r.result).toMatchObject({ started: true, status: 'completed', result_ok: true, result_message: 'Banned' })
    Object.assign(process.env, saved.e ? { ENCRYPTION_KEY: saved.e } : {}, saved.s ? { SUPABASE_SERVICE_ROLE_KEY: saved.s } : {})
  })
})
