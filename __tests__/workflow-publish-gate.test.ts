/**
 * Publishing uses the editor's gate on every path (review F10): the service's
 * publishWorkflow refuses steps validateWorkflow reports errors on (REST, MCP,
 * the Agent's run-now, packages, extensions), and the Agent's run-now card
 * refuses before the card.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows */
import { describe, expect, it } from 'vitest'
import { assertPublishable } from '@/lib/services/workflows'
import { publishGateProblems } from '@/lib/assistants/tools/workflow-run'

const ctx: any = { supabase: {}, db: {}, tenantId: 't', actorId: 'u', permissions: null }
const trigger = { id: 'trigger', type: 'manual', label: 'Manual Trigger', config: {} }
const badEmail = { id: 'mail', type: 'send_email', label: 'Email the requester', config: { subject: 'Hi' } }
const goodEmail = { id: 'mail', type: 'send_email', label: 'Email the requester', config: { to: 'a@example.com', subject: 'Hi', body: 'x' } }

describe('publish gate', () => {
  it('the service refuses a workflow the editor would not publish, naming the step and problem', async () => {
    await expect(assertPublishable(ctx, { nodes: [trigger, badEmail], trigger_type: 'manual' })).rejects.toMatchObject({ code: 'validation_error', message: expect.stringContaining('Email the requester: Recipient required') })
    await expect(assertPublishable(ctx, { nodes: [trigger, goodEmail], trigger_type: 'manual' })).resolves.toBeUndefined()
  })

  it('the Agent run-now gate lists the same problems (nodes as JSON text or an array)', () => {
    expect(publishGateProblems([trigger, badEmail], 'manual')).toEqual(['Email the requester: Recipient required'])
    expect(publishGateProblems(JSON.stringify([trigger, goodEmail]), 'manual')).toEqual([])
  })
})
