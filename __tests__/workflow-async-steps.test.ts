/**
 * Steps in "async" execution mode (fire the action, go on at once): the run
 * waits for their actions before it ends. It used to end under them — on a
 * serverless platform the invocation is frozen once the queue batch answers,
 * so a request or email still on its way was silently never sent, and its
 * failure was logged after the run's logs had been written (never stored).
 * (2026-11-27 final reliability review.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const createClientMock = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: createClientMock }))
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { createFakeSupabase } from './helpers/fake-supabase'

const TENANT = '0e8d0000-0000-4000-8000-00000000000a'
const WF = '0e8d0000-0000-4000-8000-0000000000a1'

const nodes = [
  { id: 'start', type: 'manual', label: 'Start', config: {} },
  { id: 'call', type: 'http_request', label: 'Notify', executionMode: 'async', config: { url: 'https://api.example.com/notify', method: 'POST', body: '{}' } },
  { id: 'after', type: 'set_variable', label: 'After', config: { name: 'done', expression: 'yes' } },
]
const edges = [
  { id: 'e1', source: 'start', target: 'call' },
  { id: 'e2', source: 'call', target: 'after' },
]

function seeded() {
  return createFakeSupabase({
    workflows: [{ id: WF, tenant_id: TENANT, name: 'Async', trigger_type: 'manual', nodes, edges, run_count: 0, published_version_id: null }],
  })
}

describe('async-mode steps', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test'
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('the run does not end before an async step\'s request was delivered; later steps did not wait for it', async () => {
    let delivered = false
    const fake = seeded()
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 150))
      delivered = true
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const order: string[] = []
    const result = await executeWorkflow(WF, undefined, false, {}, (e) => { if (e.type === 'node_complete') order.push(String(e.node_id)) }, undefined, undefined, { supabase: fake.client })
    expect(result.status).toBe('completed')
    // Still asynchronous: the step after it completed while the request was in flight.
    expect(order).toEqual(['start', 'call', 'after'])
    expect(delivered).toBe(true)
  })

  it('a failing async step is in the run\'s stored logs', async () => {
    const fake = seeded()
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50))
      throw new Error('connect ECONNREFUSED')
    }))
    const result = await executeWorkflow(WF, undefined, false, {}, undefined, undefined, undefined, { supabase: fake.client })
    expect(result.status).toBe('completed')
    const stored = (fake.tables.workflow_logs ?? []).map((l) => String(l.message))
    expect(stored.some((m) => m.startsWith('Async failed: Notify'))).toBe(true)
  })
})
