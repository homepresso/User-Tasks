/**
 * How an Agent turn ends when the model gives no usable answer (review
 * engine 6): a refusal is a failed turn with a clear message; an empty
 * answer gets one automatic nudge (never stored), then fails visibly; an
 * answer cut at the output limit says so; a step-limit stop is recorded as
 * such on the usage row. The provider is a mocked fetch.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON */
import { describe, expect, it, vi } from 'vitest'
import { CUT_OFF_NOTE, EMPTY_ANSWER_MESSAGE, EMPTY_ANSWER_NUDGE, REFUSAL_MESSAGE, runAssistantTurn } from '@/lib/assistants/engine'
import { stopReasonNote } from '@/lib/assistants/chat'
import { fromMessagesResponse } from '@/lib/agents/anthropic-messages'
import type { AssistantConnection } from '@/lib/assistants/settings'
import type { AssistantEvent } from '@/lib/assistants/types'

const conn: AssistantConnection = { provider: 'openai', model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: { 'Content-Type': 'application/json' }, baseUrl: 'https://llm.test' } as any

function provider(...replies: Array<{ content?: string | null; finish?: string }>) {
  const bodies: any[] = []
  const fetchImpl = vi.fn(async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body))
    const r = replies[Math.min(bodies.length - 1, replies.length - 1)]
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: r.content ?? null }, finish_reason: r.finish ?? 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return { fetchImpl: fetchImpl as unknown as typeof fetch, bodies }
}
const turn = (p: ReturnType<typeof provider>, events: AssistantEvent[] = []) => runAssistantTurn({ connection: conn, instructions: 'I', context: null, history: [{ role: 'user', content: 'build it' }], tools: [], onEvent: (e) => events.push(e), fetchImpl: p.fetchImpl })

describe('turn endings', () => {
  it('a refusal is a failed turn with a clear message', async () => {
    const r = await turn(provider({ content: '', finish: 'refusal' }))
    expect(r.status).toBe('failed')
    expect(r.error).toBe(REFUSAL_MESSAGE)
  })

  it('the native Messages response maps stop_reason refusal through', () => {
    expect(fromMessagesResponse({ content: [], stop_reason: 'refusal' }).choices[0].finish_reason).toBe('refusal')
  })

  it('an empty answer gets one nudge (sent, not stored), then the real answer completes the turn', async () => {
    const p = provider({ content: '' }, { content: 'Built the form.' })
    const r = await turn(p)
    expect(r.status).toBe('completed')
    expect(p.bodies).toHaveLength(2)
    expect(JSON.stringify(p.bodies[1].messages)).toContain(EMPTY_ANSWER_NUDGE)
    expect(JSON.stringify(r.newMessages)).not.toContain(EMPTY_ANSWER_NUDGE)
    expect(r.newMessages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(['Built the form.'])
  })

  it('empty twice: a visible failure, not a blank "completed"', async () => {
    const r = await turn(provider({ content: '' }, { content: '' }))
    expect(r.status).toBe('failed')
    expect(r.error).toBe(EMPTY_ANSWER_MESSAGE)
  })

  it('an answer cut at the output limit says so', async () => {
    const events: AssistantEvent[] = []
    const r = await turn(provider({ content: 'Here is the start', finish: 'length' }), events)
    expect(r.status).toBe('completed')
    expect(r.newMessages.at(-1)!.content).toBe(`Here is the start${CUT_OFF_NOTE}`)
  })

  it('a step-limit / budget stop is recorded with its reason', () => {
    expect(stopReasonNote('steps', { maxIterations: 24 })).toBe('stopped: step limit (24 steps)')
    expect(stopReasonNote('budget', { maxTokens: 200000 })).toBe('stopped: token budget (200000 tokens)')
  })
})
