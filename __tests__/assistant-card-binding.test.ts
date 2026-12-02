/**
 * Every write card is bound to the exact call it showed (security review
 * 2026-11-29 finding 10): a confirmed write whose arguments were altered in
 * the browser-held history after the card is refused, and nothing runs.
 */
import { describe, expect, it, vi } from 'vitest'
import { runAssistantTurn, type AssistantToolDef } from '@/lib/assistants/engine'
import { bindCardTicket, checkCardTicket } from '@/lib/assistants/card-binding'
import type { AssistantEvent, ChatMessage } from '@/lib/assistants/types'
import type { AssistantConnection } from '@/lib/assistants/settings'

process.env.WORKFLOW_SIGNING_SECRET ??= 'card-binding-test-signing-secret-0123456789'

const conn: AssistantConnection = { provider: 'openai', model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: { 'Content-Type': 'application/json' }, baseUrl: 'https://llm.test' }
function provider(...replies: Array<{ content?: string | null; tool_calls?: any[] }>) {
  let n = 0
  return vi.fn(async () => {
    const msg = replies[Math.min(n++, replies.length - 1)]
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls }, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}
async function turn(tools: AssistantToolDef[], history: ChatMessage[], fetchImpl: typeof fetch, decision?: { tool_call_id: string; approved: boolean; ticket?: string | null }) {
  const events: AssistantEvent[] = []
  const result = await runAssistantTurn({ connection: conn, instructions: 'x', context: null, history, tools, decision, onEvent: (e) => events.push(e), fetchImpl, sleep: async () => {} })
  return { result, events, history: [...history, ...result.newMessages] }
}

function deleteTool(run = vi.fn(async (args: Record<string, any>) => ({ result: { deleted: args.row_id } }))): AssistantToolDef {
  return {
    name: 'rows_delete', description: 'Delete a row', parameters: { type: 'object', properties: { row_id: { type: 'string' } } }, mode: 'write',
    label: () => 'Deleting', confirm: async (args) => ({ title: `Delete row ${args.row_id}`, lines: [], warnings: [] }), run,
  }
}

describe('card binding', () => {
  it('runs the confirmed call when the arguments are the ones the card showed', async () => {
    const run = vi.fn(async (args: Record<string, any>) => ({ result: { deleted: args.row_id } }))
    const model = provider({ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'rows_delete', arguments: JSON.stringify({ row_id: 'row-1' }) } }] }, { content: 'Done.' })
    const asked = await turn([deleteTool(run)], [{ role: 'user', content: 'delete row-1' }], model)
    const card = (asked.events.find((e) => e.type === 'confirm') as any).card
    expect(card.ticket).toMatch(/^b1\./)
    await turn([deleteTool(run)], asked.history, model, { tool_call_id: 'c1', approved: true, ticket: card.ticket })
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0]).toEqual({ row_id: 'row-1' })
  })

  it('refuses a confirmation whose arguments were altered after the card (or carries no ticket)', async () => {
    const run = vi.fn(async (args: Record<string, any>) => ({ result: { deleted: args.row_id } }))
    const model = provider({ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'rows_delete', arguments: JSON.stringify({ row_id: 'row-1' }) } }] }, { content: 'OK.' })
    const asked = await turn([deleteTool(run)], [{ role: 'user', content: 'delete row-1' }], model)
    const card = (asked.events.find((e) => e.type === 'confirm') as any).card
    // A tampered client rewrites the pending call in its history.
    const tampered = asked.history.map((m) => (m.tool_calls ? { ...m, tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: JSON.stringify({ row_id: 'row-ALL' }) } })) } : m))
    const done = await turn([deleteTool(run)], tampered, model, { tool_call_id: 'c1', approved: true, ticket: card.ticket })
    expect(run).not.toHaveBeenCalled()
    expect(JSON.stringify(done.history)).toContain('does not match the change that was shown')
    const noTicket = await turn([deleteTool(run)], asked.history, model, { tool_call_id: 'c1', approved: true })
    expect(run).not.toHaveBeenCalled()
    expect(JSON.stringify(noTicket.history)).toContain('does not match the change that was shown')
  })

  it('keeps a tool\'s own ticket for the tool, and expires', () => {
    const t = bindCardTicket('v1.123.abc', 'c1', 'x', { a: 1 }, 1_764_000_000_000)!
    expect(checkCardTicket(t, 'c1', 'x', { a: 1 }, 1_764_000_000_000)).toEqual({ ok: true, toolTicket: 'v1.123.abc' })
    expect(checkCardTicket(t, 'c1', 'x', { a: 2 }, 1_764_000_000_000).ok).toBe(false)
    expect(checkCardTicket(t, 'c2', 'x', { a: 1 }, 1_764_000_000_000).ok).toBe(false)
    expect(checkCardTicket(t, 'c1', 'x', { a: 1 }, 1_764_000_000_000 + 25 * 3600_000).ok).toBe(false)
  })
})
