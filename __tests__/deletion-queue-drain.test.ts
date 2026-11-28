/**
 * The deletion queue has to drain what one action can queue: a bulk delete or
 * a replace-import queues up to thousands of row jobs. Ten jobs per pass, one
 * at a time, every 10 minutes (+5 per kick) left every workspace's deletions
 * waiting days behind such a backlog.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createMemorySupabase } from './fixtures/supabase-memory'

const state = vi.hoisted(() => ({ db: null as any, latencyMs: 0, removed: [] as string[], maxRows: 1000 }))

vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => state.db }))
vi.mock('@/lib/providers/storage', () => ({
  getStorageProviderFor: async () => ({ delete: async (_bucket: string, keys: string[]) => { state.removed.push(...keys) } }),
}))
vi.mock('@/lib/data-table-workflow-triggers', () => ({ enqueueDataTableEventWorkflows: vi.fn(async () => {}), invalidateDataTableTriggerCache: vi.fn() }))
vi.mock('@/lib/agent-references', () => ({ deactivateWorkflowsReferencingAgent: vi.fn(async () => {}) }))
vi.mock('@/lib/cron-auth', () => ({ requireServiceAuth: () => null }))
vi.mock('@/lib/config/bootstrap', () => ({ internalAppUrl: () => 'http://app.test', processorSecret: () => 'secret' }))

import { DELETION_KICK, processDeletionQueueBatch } from '@/lib/deletion-queue'
import { POST } from '@/app/api/deletions/process/route'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Memory tables + the queue RPCs, with a per-request latency and the data API's row cap on reads. */
function makeDb(seed: Record<string, any[]>) {
  const db: any = createMemorySupabase(seed)
  const from = db.from.bind(db)
  db.from = (table: string) => {
    const q: any = from(table)
    let op = 'select'
    for (const name of ['insert', 'update', 'delete']) {
      const original = q[name].bind(q)
      q[name] = (...args: any[]) => { op = name; return original(...args) }
    }
    const then = q.then.bind(q)
    q.then = (resolve: any, reject: any) => sleep(state.latencyMs).then(() => then((res: any) => resolve(op === 'select' && Array.isArray(res?.data) ? { ...res, data: res.data.slice(0, state.maxRows) } : res), reject))
    return q
  }
  db.rpc = async (fn: string, args: any) => {
    await sleep(state.latencyMs)
    const queue = db.tables.deletion_queue as any[]
    if (fn === 'claim_next_deletion_job') {
      const job = queue.find((j) => j.status === 'pending')
      if (!job) return { data: null, error: null }
      job.status = 'processing'
      return { data: { ...job }, error: null }
    }
    const job = queue.find((j) => j.id === args.p_job_id)
    if (job) job.status = fn === 'complete_deletion_job' ? 'completed' : 'failed'
    return { data: null, error: null }
  }
  return db
}

const rowJobs = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: `job-${i}`, tenant_id: 't1', target_type: 'data_row', target_id: `row-${i}`, status: 'pending',
  payload: { table_id: 'table-1', row_data: { name: `Row ${i}` } },
}))
const pending = () => (state.db.tables.deletion_queue as any[]).filter((j) => j.status === 'pending').length

beforeEach(() => {
  state.latencyMs = 0
  state.removed = []
  state.maxRows = 1000
})

describe('processDeletionQueueBatch', () => {
  it('drains a backlog in one budgeted pass (300 jobs), and says when it stopped with jobs left', async () => {
    state.db = makeDb({ deletion_queue: rowJobs(300), custom_table_rows: rowJobs(300).map((j) => ({ id: j.target_id, table_id: 'table-1', tenant_id: 't1', data: {} })) })
    const small = await processDeletionQueueBatch()
    expect(small.processed).toBe(10) // default pass, as before
    expect(small.more).toBe(true)
    const rest = await processDeletionQueueBatch({ batchSize: 5000, budgetMs: 20_000, concurrency: 4 })
    expect(rest.processed).toBe(290)
    expect(rest.more).toBe(false)
    expect(pending()).toBe(0)
    expect(state.db.tables.custom_table_rows).toHaveLength(0)
    expect(new Set(rest.results.map((r) => r.job_id)).size).toBe(290) // no job run twice across lanes
  })

  it('stops at the time budget with more: true', async () => {
    state.latencyMs = 5
    state.db = makeDb({ deletion_queue: rowJobs(400), custom_table_rows: [] })
    const result = await processDeletionQueueBatch({ batchSize: 5000, budgetMs: 120, concurrency: 4 })
    expect(result.more).toBe(true)
    expect(result.processed).toBeGreaterThan(0)
    expect(result.processed).toBeLessThan(400)
    expect((state.db.tables.deletion_queue as any[]).some((j) => j.status === 'processing')).toBe(false) // nothing left claimed
  })

  it('four lanes drain about four times as fast as one (5 ms per round trip)', async () => {
    state.latencyMs = 5
    const timed = async (concurrency: number) => {
      state.db = makeDb({ deletion_queue: rowJobs(120), custom_table_rows: [] })
      const started = Date.now()
      await processDeletionQueueBatch({ batchSize: 5000, budgetMs: 60_000, concurrency })
      return Date.now() - started
    }
    const one = await timed(1)
    const four = await timed(4)
    console.log(`[deletion-queue] 120 row jobs at 5 ms per round trip: 1 lane ${one} ms, 4 lanes ${four} ms`)
    expect(four).toBeLessThan(one / 2)
  })

  it('deleting a data table removes the stored files of every row (1,500), not of the first 1,000', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => ({
      id: `r${String(i).padStart(5, '0')}`, table_id: 'table-9', tenant_id: 't1',
      data: { doc: { path: `data-tables/table-9/file-${i}.pdf`, url: `https://files.test/${i}` } },
    }))
    state.db = makeDb({
      deletion_queue: [{ id: 'job-t', tenant_id: 't1', target_type: 'data_table', target_id: 'table-9', status: 'pending', payload: {} }],
      custom_table_rows: rows, custom_tables: [{ id: 'table-9', tenant_id: 't1' }],
    })
    const result = await processDeletionQueueBatch()
    expect(result.results[0]?.status).toBe('completed')
    expect(new Set(state.removed).size).toBe(1500)
    expect(state.db.tables.custom_table_rows).toHaveLength(0)
    expect(state.db.tables.custom_tables).toHaveLength(0)
  })
})

describe('POST /api/deletions/process', () => {
  const post = (body: unknown) => POST(new NextRequest('http://app.test/api/deletions/process', { method: 'POST', body: JSON.stringify(body) }))

  it('a kicked pass that stops with jobs left kicks the next one; a drained one does not', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    try {
      state.db = makeDb({ deletion_queue: rowJobs(30), custom_table_rows: [] })
      const first = await (await post({ batch_size: 20, continue: true })).json()
      expect(first.processed).toBe(20)
      expect(first.more).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('http://app.test/api/deletions/process')
      expect(JSON.parse(String(init.body))).toMatchObject({ batch_size: DELETION_KICK.batchSize, budget_ms: DELETION_KICK.budgetMs, continue: true })

      const second = await (await post({ batch_size: 20, continue: true })).json()
      expect(second.processed).toBe(10)
      expect(second.more).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(1) // drained: no further kick

      // A plain call (scheduler, manual) never chains.
      state.db = makeDb({ deletion_queue: rowJobs(30), custom_table_rows: [] })
      await post({ batch_size: 5 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
