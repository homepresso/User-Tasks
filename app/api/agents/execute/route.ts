import { createClient, getCachedUser } from '@/lib/supabase/server'
import { sessionTenantId } from '@/lib/acting-tenant'
import { NextRequest, NextResponse } from 'next/server'
import { getUserPermissions } from '@/lib/permissions-server'
import { agentExecutionRateLimit } from '@/lib/rate-limit'
import { createServiceClient } from '@/lib/cron-auth'
import { AgentRunError } from '@/lib/agents/prepare'
import { loadAndRunAgent } from '@/lib/agents/run'
import { newTraceId } from '@/lib/trace'
import { coalescedAgentEvents } from '@/lib/agents/stream'
import { forViewer } from '@/lib/agents/errors'
import { isServiceError, type ServiceContext } from '@/lib/services/context'
import { requireObjectAccess } from '@/lib/services/object-access'
import { AgentParameterError } from '@/lib/agents/parameters'
import { prepareParametersForAgent, type PreparedAgentParameters } from '@/lib/agents/parameter-resolve'

// Vercel's default function timeout (10-15s) is far shorter than an agent run
// can take. 60 is the Hobby-plan ceiling; raise to 300 once on a Pro+ plan.
export const maxDuration = 60

/**
 * The agent test console (designer playground): runs the saved agent as the
 * signed-in user and streams the loop's events as SSE — including the model's
 * reply token by token (`delta` events, `delta_reset` when a call is retried
 * after an error mid-stream). Retries themselves are not streamed: the
 * console keeps saying it is working, and `done` reports how many there were. Closing the request cancels the run. `history`
 * carries the console conversation's earlier turns (multi-turn testing).
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const tenantId = await sessionTenantId(supabase)
  if (!tenantId) return NextResponse.json({ error: 'No tenant' }, { status: 400 })

  // Running an agent is a privileged action (spends tokens, invokes tools).
  const perms = await getUserPermissions()
  if (!perms.has('agents.test')) {
    return NextResponse.json({ error: "Forbidden: the 'agents.test' permission is required to run agents" }, { status: 403 })
  }

  // Rate limit to bound LLM cost from a single actor / tenant.
  const throttled = await agentExecutionRateLimit(tenantId, user.id)
  if (throttled) {
    return NextResponse.json({ error: throttled.message }, { status: 429, headers: { 'Retry-After': String(Math.ceil(throttled.retryAfterMs / 1000)) } })
  }

  const body = await request.json().catch(() => ({}))
  const agentId = String(body?.agent_id ?? '').trim()
  const message = String(body?.message ?? '')
  if (!agentId || !message.trim()) {
    return NextResponse.json({ error: 'Missing agent_id or message' }, { status: 400 })
  }
  const history = Array.isArray(body?.history)
    ? body.history
        .filter((t: any) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string')
        .slice(-20)
        .map((t: any) => ({ role: t.role as 'user' | 'assistant', content: String(t.content).slice(0, 20_000) }))
    : []

  const db = createServiceClient()
  // Object grants (lib/services/object-access): a restricted agent runs only for those with an Execute grant.
  const grantCtx: ServiceContext = { db, supabase: db, tenantId, actorId: user.id, permissions: perms, authKind: 'session', source: 'ui' }
  try {
    await requireObjectAccess(grantCtx, 'agent', agentId, 'execute')
  } catch (error) {
    if (isServiceError(error)) return NextResponse.json({ error: error.message }, { status: error.status })
    throw error
  }
  // Typed parameters (the console's test form): checked and resolved as the signed-in person before the run starts.
  let parameters: PreparedAgentParameters | null = null
  try {
    parameters = await prepareParametersForAgent(db, tenantId, agentId, body?.parameters, { ctx: grantCtx, source: 'external' })
  } catch (error) {
    if (error instanceof AgentParameterError) return NextResponse.json({ error: error.message, parameter_errors: error.errors }, { status: error.status })
    throw error
  }
  const encoder = new TextEncoder()
  const abort = new AbortController()
  request.signal?.addEventListener('abort', () => abort.abort())
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: unknown) => {
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)) } catch { /* client gone */ }
      }
      // Streamed reply: text deltas coalesced; held back while the browser reads slowly (backpressure).
      const relay = coalescedAgentEvents<any>(send, () => (controller.desiredSize ?? 1) > 0)
      try {
        const outcome = await loadAndRunAgent({
          db, tenantId, agentId, message, history, actingUserId: user.id, parameters,
          callerType: 'manual', traceId: newTraceId(), signal: abort.signal,
          stream: body?.stream !== false,
          // The run's error is sent once, below (with its friendly view and run id). Automatic retries are
          // quiet (the console keeps saying it is working); the finished run reports how many there were.
          onEvent: (event) => { if (event.type !== 'error' && event.type !== 'retry') relay.onEvent(event) },
        })
        relay.close()
        const { result, runId } = outcome
        const cost = runId ? (await db.from('agent_runs').select('cost_amount, cost_currency, cost_status').eq('id', runId).maybeSingle()).data : null
        if (result.status === 'failed') {
          // A provider failure: the friendly message + sanitised details (the provider's own message for people who can edit agents).
          send({
            type: 'error', error: result.failure?.message ?? result.error ?? 'Agent execution failed', run_id: runId,
            ...(result.failure ? { failure: forViewer(result.failure, perms.has('agents.edit') || perms.has('integrations.manage'), null) } : {}),
          })
        } else if (result.status === 'awaiting_approval') {
          send({ type: 'awaiting_approval', run_id: runId, task_id: outcome.approval?.taskId ?? null, pending: result.pending })
        } else {
          send({
            type: 'done', run_id: runId,
            result: { response: result.response, outputs: result.outputs ?? null, usage: result.usage, iterations: result.iterations, duration_ms: result.duration_ms, parse_warning: result.parse_warning ?? null, files: result.files ?? [], cost: cost ?? null, streamed: result.steps.some((st) => st.type === 'llm' && st.streamed), retries: result.steps.reduce((n, st) => n + (st.type === 'llm' ? Math.max(0, (st.attempts ?? 1) - 1) : 0), 0) },
          })
        }
      } catch (err: any) {
        relay.close()
        send({ type: 'error', error: err instanceof AgentRunError ? err.message : (err?.message ?? 'Agent execution failed') })
      } finally {
        try { controller.close() } catch { /* closed */ }
      }
    },
    cancel() { abort.abort() },
  })

  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  })
}
