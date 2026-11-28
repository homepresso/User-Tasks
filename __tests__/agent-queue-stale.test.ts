/**
 * Agent queue: a job is only presumed abandoned after the longest run
 * allowed could have finished. The cutoff was a fixed 10 minutes while a run
 * may take up to 15 (AGENT_CAPS.maxDurationMs), so a long run was reset and
 * claimed by a second worker while the first was still running it
 * (2026-11-27 final reliability review).
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/agents/run', () => ({ runAgent: vi.fn(), resumeLinkedWorkflow: vi.fn(), reportAgentNotConfigured: vi.fn() }))

import { processAgentQueueBatch, STALE_PROCESSING_MS } from '@/lib/jobs/agent-queue'
import { AGENT_CAPS } from '@/lib/agents/prepare'
import { createFakeSupabase } from './helpers/fake-supabase'

describe('agent queue stale-job recovery', () => {
  it('the cutoff is longer than the longest run allowed', () => {
    expect(STALE_PROCESSING_MS).toBeGreaterThan(AGENT_CAPS.maxDurationMs)
  })

  it('a job still inside the longest allowed run time is left with its worker; an older one is recovered', async () => {
    const lockedAgo = (ms: number) => new Date(Date.now() - ms).toISOString()
    const fake = createFakeSupabase({
      agent_queue: [
        { id: 'running-long', status: 'processing', attempts: 1, locked_by: 'w1', locked_at: lockedAgo(AGENT_CAPS.maxDurationMs - 60_000) },
        { id: 'abandoned', status: 'processing', attempts: 1, locked_by: 'w2', locked_at: lockedAgo(STALE_PROCESSING_MS + 60_000) },
      ],
    })
    fake.rpcs.claim_next_agent_job = () => ({ data: null })
    await processAgentQueueBatch({ supabase: fake.client })
    const byId = Object.fromEntries(fake.tables.agent_queue.map((j) => [j.id, j]))
    expect(byId['running-long']).toMatchObject({ status: 'processing', locked_by: 'w1' })
    expect(byId.abandoned).toMatchObject({ status: 'pending', locked_by: null })
  })
})
