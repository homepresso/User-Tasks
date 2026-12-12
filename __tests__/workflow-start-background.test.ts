import { beforeEach, describe, expect, it, vi } from 'vitest'

const RUN = '11111111-1111-4111-8111-111111111111'
let handsOff = false
let finishRun: (v: unknown) => void = () => undefined
const startRun = vi.fn(async (input: { onRunCreated?: (id: string) => void; wait?: boolean }) => {
  if (input.wait === false) return { status: 'queued', node_results: {}, queued: { job_id: 'job-9' } }
  await Promise.resolve()
  input.onRunCreated?.(RUN) // the run row exists
  return new Promise((resolve) => { finishRun = resolve }) // …and the steps (a Firebase callable, a push) take a while
})
vi.mock('@/lib/processing/dispatch', () => ({ startRun: (i: never) => startRun(i), handsOff: async () => handsOff, QueuedRunTimeoutError: class extends Error {} }))

import { startInBackground } from '@/lib/services/workflow-start'
import { _resetRunRegistry, isTrackedRun } from '@/lib/apps/run-registry'

const input = { workflowId: 'wf', tenantId: 't', taskId: null, variables: {}, versionId: null, initiator: { userId: 'u', via: 'ui' } as never, priority: 90 }

beforeEach(() => { handsOff = false; startRun.mockClear(); _resetRunRegistry() })

describe('background starts (no queue, no wait)', () => {
  it('web mode: answers with the run id as soon as the run row exists, the run carries on, tracked for the status endpoint', async () => {
    const t0 = Date.now()
    const r = await startInBackground(input)
    expect(r).toEqual({ run_id: RUN, job_id: null })
    expect(Date.now() - t0).toBeLessThan(200)
    expect(isTrackedRun(RUN)).toBe(true)
    finishRun({ status: 'completed', run_id: RUN, node_results: {} })
  })

  it('a run that fails before its row exists fails the start (the person sees why)', async () => {
    startRun.mockImplementationOnce(async () => { throw new Error('Workflow is not licensed') })
    await expect(startInBackground(input)).rejects.toThrow(/licensed/)
  })

  it('queue mode: handed to the workers, the job id at once', async () => {
    handsOff = true
    expect(await startInBackground(input)).toEqual({ run_id: null, job_id: 'job-9' })
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ wait: false }))
  })
})
