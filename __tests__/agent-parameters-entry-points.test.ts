import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { agentExecuteBody, evalCaseBody } from '@/lib/api-schemas/agents'
import { buildMcpInfoPayload } from '@/lib/mcp/metadata'
import { createMcpServer } from '@/lib/mcp/server'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'

/**
 * Every entry point passes typed parameters, and checks them as the caller
 * (the values themselves are covered by agent-parameters / -resolve tests).
 */
const src = (path: string) => readFileSync(path, 'utf8')

describe('agent parameter entry points', () => {
  it('REST execute: a `parameters` body field, resolved as the credential before the run (sync, stream) or queued', () => {
    expect(agentExecuteBody.safeParse({ message: 'Go', parameters: { customer: 'Acme', amount: 12 } }).success).toBe(true)
    expect(evalCaseBody.safeParse({ name: 'c', input_message: 'Go', parameters: { customer: 'Acme' } }).success).toBe(true)
    const route = src('app/api/v1/agents/[id]/execute/route.ts')
    expect(route).toMatch(/prepareParametersForAgent\(supabase, String\(tenantId\), id, body\.parameters, \{ ctx: fromApiAuth\(auth\), source: 'external' \}\)/)
    expect(route).toMatch(/enqueueAgentRun\(fromApiAuth\(auth\), id, \{[^}]*parameters: body\.parameters/)
    expect(route).toMatch(/AgentParameterError/)
  })

  it('console (test panel): the session as the caller; problems listed per parameter', () => {
    const route = src('app/api/agents/execute/route.ts')
    expect(route).toMatch(/parameter_errors: error\.errors/)
    expect(route).toMatch(/source: 'external'/)
  })

  it('MCP agents_execute and agents_eval_case_save take parameters', () => {
    const server = createMcpServer({ tenantId: 't', supabase: {}, actingUserId: 'u', keyType: 'tenant', scopes: { workflow_ids: [], table_ids: [] } } as any)
    const tools = new Map(buildMcpInfoPayload(server).tools.map((t: any) => [t.name, t]))
    expect(tools.get('agents_execute')!.description).toMatch(/parameters/)
    expect(JSON.stringify((tools.get('agents_execute') as any).inputSchema ?? tools.get('agents_execute'))).toMatch(/parameters/)
    expect(src('lib/mcp/tools/agents.ts')).toMatch(/agents_eval_case_save[\s\S]*parameters: z\.string\(\)/)
  })

  it('queued runs carry the resolved values; the queue runs them as stored', () => {
    expect(src('lib/services/agents.ts')).toMatch(/preparedForJob\(await prepareCallerParameters\(ctx, db, agent, input\.parameters, \{ queued: true \}\)\)/)
    expect(src('lib/jobs/agent-queue.ts')).toMatch(/parameters: preparedFromJson\(opts\.parameters, loaded\.agent\)/)
  })

  it('workflows: Run Agent maps parameters, resolves references as the run actor, queues them by reference', () => {
    const engine = src('lib/workflow-engine.ts')
    expect(engine).toMatch(/runAgentParameterMappings\(config\.parameter_mappings/)
    expect(engine).toMatch(/workflowRunActor\(/)
    expect(engine).toMatch(/storeInlineFiles: queuedMode/)
    expect(engine).toMatch(/parameters: jobParameters/)
  })

  it('evals: each case\'s parameters, read as the person who started the suite', () => {
    expect(src('lib/agents/eval-runner.ts')).toMatch(/prepareAgentParameters\(db, loaded\.agent, c\.parameters \?\? undefined, \{\s*ctx: await personContext\(db, tenantId, params\.actingUserId\)/)
  })

  it('apps: the agent chat widget maps parameters from value sources; the server keeps only mapped names', () => {
    const parsed = WIDGET_CONFIG_SCHEMAS.agent_chat.safeParse({ agent_id: '11111111-1111-4111-8111-111111111111', params: { customer: { from: 'filter', filter: 'customer' } } })
    expect(parsed.success).toBe(true)
    const actions = src('lib/services/app-widget-actions.ts')
    expect(actions).toMatch(/Object\.prototype\.hasOwnProperty\.call\(mapped, k\)/)
  })

  it('CLI: agents start is registered', () => {
    expect(src('packages/cli/src/main.ts')).toMatch(/registerAgentRunCommand\(program, runtime\)/)
  })
})
