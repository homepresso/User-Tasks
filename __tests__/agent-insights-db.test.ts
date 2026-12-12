/**
 * public.agent_insights_cube (migration 20270221090000) against a LOCAL
 * Postgres: groups agent runs + in-product Agent requests of one workspace per
 * day / agent / entry point / model / person / outcome; the person filter
 * falls back to actor_id; the agent filter and include flag; service role only.
 *
 * Everything runs in one transaction that is rolled back.
 *   EVENT_STREAM_DB_URL=postgresql://… npx vitest run __tests__/agent-insights-db.test.ts
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const uid = (key: string) => {
  const h = createHash('md5').update(`agent-insights-db:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const A = uid('tenant:A')
const B = uid('tenant:B')
const ANA = uid('user:ana')
const BEN = uid('user:ben')
const OUT = uid('user:outsider')
const AGENT_1 = uid('agent:1')
const AGENT_2 = uid('agent:2')
const AGENT_B = uid('agent:B')
const FROM = '2026-12-01T00:00:00Z'
const TO = '2026-12-08T00:00:00Z'

describe.skipIf(!DB_URL)('agent_insights_cube (local Postgres)', () => {
  const db = new Client({ connectionString: DB_URL })
  const cube = async (args: { users?: string[] | null; agent?: string | null; assistant?: boolean; tenant?: string } = {}) =>
    (await db.query(
      `SELECT * FROM public.agent_insights_cube($1, $2, $3, $4, $5, $6) ORDER BY day, kind, entry, user_id, outcome`,
      [args.tenant ?? A, FROM, TO, args.users ?? null, args.agent ?? null, args.assistant ?? true],
    )).rows
  const sum = (rows: Array<Record<string, unknown>>, k: string) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0)

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    // The function as this branch defines it (CREATE OR REPLACE; rolled back with the rest).
    await db.query((await import('node:fs')).readFileSync('supabase/migrations/20270221090000_agent_insights.sql', 'utf8'))
    for (const [id, slug] of [[A, 'aidb-a'], [B, 'aidb-b']]) await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)`, [id, slug])
    const users: Array<[string, string]> = [[ANA, A], [BEN, A], [OUT, B]]
    for (const [u] of users) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [u, `${u}@aidb.test`])
    }
    for (const [u, t] of users) await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [u, t])
    await db.query(`INSERT INTO public.agents (id, tenant_id, name, output_config) VALUES ($1, $3, 'Triage', '{"variables":[]}'), ($2, $3, 'Helper', '{"variables":[]}'), ($4, $5, 'B agent', '{"variables":[]}')`, [AGENT_1, AGENT_2, A, AGENT_B, B])
    const run = `INSERT INTO public.agent_runs (id, tenant_id, agent_id, actor_id, initiated_by, caller_type, status, paused_at, model, price, duration_ms, input_tokens, output_tokens, total_tokens, usage, cost_amount, cost_currency, cost_status, started_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`
    const R = (o: Record<string, unknown>) => [o.tenant ?? A, o.agent ?? AGENT_1, o.actor ?? null, o.by ?? null, o.caller ?? 'api', o.status ?? 'completed', o.paused ?? null, o.model ?? 'gpt-4.1',
      o.price ?? '{"provider":"openai"}', ('duration' in o ? o.duration : 1000), o.input ?? 100, o.output ?? 50, o.total ?? 150, o.usage ?? null, ('cost' in o ? o.cost : 0.5), ('currency' in o ? o.currency : 'USD'), o.costStatus ?? 'priced', o.at ?? '2026-12-02T10:00:00Z']
    await db.query(run, R({ by: ANA }))
    await db.query(run, R({ by: ANA, duration: 3000, usage: '{"cached_tokens": 40}', at: '2026-12-02T23:59:00Z' }))
    await db.query(run, R({ by: ANA, status: 'failed', duration: null, cost: null, costStatus: 'unknown', currency: null }))
    await db.query(run, R({ actor: BEN, caller: 'workflow_node', agent: AGENT_2, model: 'claude', price: '{"provider":"anthropic"}', at: '2026-12-03T08:00:00Z' }))
    await db.query(run, R({ by: BEN, caller: 'something-new', status: 'running', paused: '2026-12-03T09:00:00Z', at: '2026-12-03T09:00:00Z' }))
    await db.query(run, R({ by: BEN, caller: 'mcp', currency: 'EUR', cost: 2, at: '2026-12-04T09:00:00Z' }))
    await db.query(run, R({ caller: 'queued', at: '2026-12-05T09:00:00Z' })) // no person
    await db.query(run, R({ by: ANA, at: '2026-11-30T23:59:59Z' })) // before the period
    await db.query(run, R({ by: ANA, at: '2026-12-08T00:00:00Z' })) // the end is exclusive
    await db.query(run, R({ tenant: B, agent: AGENT_B, by: OUT })) // another workspace
    await db.query(`INSERT INTO public.assistant_usage (tenant_id, user_id, capability, source, provider, model, status, prompt_tokens, completion_tokens, total_tokens, cached_tokens, cost_amount, cost_currency, cost_status, created_at)
                    VALUES ($1, $2, 'designer', NULL, 'openai', 'gpt-4.1', 'completed', 10, 5, 15, 2, 0.1, 'USD', 'priced', '2026-12-02T12:00:00Z'),
                           ($1, $3, 'form', 'pdf_import', 'openai', 'gpt-4.1', 'awaiting_confirmation', 20, 0, 20, 0, NULL, NULL, 'unknown', '2026-12-06T12:00:00Z')`, [A, ANA, BEN])
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.end()
  })

  it('groups the workspace\'s runs and requests in [from, to), nothing from another workspace', async () => {
    const rows = await cube()
    expect(sum(rows, 'runs')).toBe(9) // 7 agent runs + 2 requests
    expect(sum(rows.filter((r) => r.kind === 'agent'), 'runs')).toBe(7)
    const ana = rows.filter((r) => r.kind === 'agent' && r.user_id === ANA && r.outcome === 'completed')
    expect(ana).toHaveLength(1)
    expect(ana[0]).toMatchObject({ day: expect.any(Date), entry: 'api', provider: 'openai', model: 'gpt-4.1', cost_status: 'priced', cost_currency: 'USD' })
    expect(Number(ana[0].runs)).toBe(2)
    expect(Number(ana[0].duration_ms)).toBe(4000)
    expect(Number(ana[0].timed_runs)).toBe(2)
    expect(Number(ana[0].cached_tokens)).toBe(40)
    expect(Number(ana[0].cost_amount)).toBeCloseTo(1)
    expect(rows.some((r) => r.agent_id === AGENT_B)).toBe(false)
  })

  it('maps entry points, outcomes and cost status', async () => {
    const rows = await cube()
    const agent = rows.filter((r) => r.kind === 'agent')
    expect(new Set(agent.map((r) => r.entry))).toEqual(new Set(['api', 'workflow', 'other', 'mcp', 'queued']))
    expect(agent.find((r) => r.entry === 'workflow')).toMatchObject({ user_id: BEN, provider: 'anthropic', model: 'claude' })
    expect(agent.find((r) => r.entry === 'other')).toMatchObject({ outcome: 'waiting' })
    expect(agent.find((r) => r.outcome === 'failed')).toMatchObject({ cost_status: 'unknown', cost_currency: null, cost_amount: null, timed_runs: '0' })
    expect(agent.find((r) => r.entry === 'mcp')).toMatchObject({ cost_currency: 'EUR' })
    expect(agent.find((r) => r.entry === 'queued')).toMatchObject({ user_id: null })
    const requests = rows.filter((r) => r.kind === 'assistant')
    expect(requests.map((r) => [r.entry, r.capability, r.outcome])).toEqual([['assistant', 'designer', 'completed'], ['pdf_import', 'form', 'waiting']])
  })

  it('filters people (initiated_by, else actor_id) and leaves out runs with no person', async () => {
    const ben = await cube({ users: [BEN] })
    expect(sum(ben, 'runs')).toBe(4) // workflow run acted for Ben + 2 started by Ben + 1 request
    expect(ben.every((r) => r.user_id === BEN)).toBe(true)
    const ana = await cube({ users: [ANA], assistant: false })
    expect(sum(ana, 'runs')).toBe(3)
    expect(ana.every((r) => r.kind === 'agent')).toBe(true)
    expect(sum(await cube({ users: [] }), 'runs')).toBe(0)
  })

  it('an agent filter returns that agent\'s runs only (no in-product requests)', async () => {
    const rows = await cube({ agent: AGENT_2 })
    expect(sum(rows, 'runs')).toBe(1)
    expect(rows[0]).toMatchObject({ kind: 'agent', agent_id: AGENT_2 })
  })

  it('is service-role only', async () => {
    await db.query('SAVEPOINT caller')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await expect(db.query(`SELECT * FROM public.agent_insights_cube($1, $2, $3)`, [A, FROM, TO])).rejects.toMatchObject({ code: '42501' })
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT caller')
    }
    await db.query('SAVEPOINT caller')
    try {
      await db.query('SET LOCAL ROLE anon')
      await expect(db.query(`SELECT * FROM public.agent_insights_cube($1, $2, $3)`, [A, FROM, TO])).rejects.toMatchObject({ code: '42501' })
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT caller')
    }
  })
})
