import { z } from 'zod'
import { defineEndpoint } from './registry'
import { booleanFlag, idParams, itemResponse, listResponse, looseObject, paginationQuery } from './common'
import { COST_SOURCES, GROUP_BYS, MAX_PERIOD_DAYS, PERIOD_PRESETS } from '@/lib/agents/cost-breakdown'
import { INSIGHT_BREAKDOWNS, INSIGHT_INCLUDE, INSIGHT_LEADERBOARDS, INSIGHT_MEASURES, INSIGHT_SCOPES, INSIGHT_STACKS } from '@/lib/agents/insights'

// Agent saves go through lib/services/agents (validation, versions, audit);
// these schemas describe the accepted fields (unknown fields are ignored).
const agentFields = {
  description: z.string().nullable().optional(),
  model: z.string().optional(),
  system_prompt: z.string().optional(),
  role: z.string().optional(),
  task: z.string().optional(),
  boundaries: z.string().optional(),
  tools: z.array(z.any()).optional().describe('Tool objects: {type:"builtin",name} | {type:"reference",referenceId} | {type:"mcp",mcpServerId,mcpToolName}; add requiresApproval:true to need a person\'s approval per call'),
  output_config: looseObject.optional().describe('parameters (typed inputs callers pass: name, label, description, type string | text | number | boolean | date | datetime | choice | object | collection | file | files | record, required, default, options, fields, max_items, table_id), variables (typed outputs: name, type, required, enum, description), strict_outputs, document_access, data_access {grants: [{table_id, read, insert, update, delete}]} (default: no tables), task_access/task_scope, workflow_access/workflow_scope, knowledge {table_ids, files}, limits {max_run_tokens, max_tool_calls, daily_token_budget, monthly_token_budget, daily_cost_budget, monthly_cost_budget, budget_currency}, approval {tools, assignee_user_id, assignee_team_id}, egress {allowed_hosts}'),
  integration_id: z.string().nullable().optional(),
  temperature: z.number().nullable().optional(),
  max_tokens: z.number().int().optional(),
  max_iterations: z.number().int().optional(),
}

export const agentCreateBody = z.looseObject({ name: z.string(), ...agentFields })
export const agentUpdateBody = z.looseObject({ name: z.string().optional(), ...agentFields, is_active: z.boolean().optional() })

export const agentExecuteBody = z.looseObject({
  message: z.string(),
  shared_context: z.any().optional().describe('{ messages, facts } from earlier agents (only user / assistant text is used)'),
  history: z.array(z.looseObject({ role: z.enum(['user', 'assistant']), content: z.string() })).optional().describe('Earlier turns of this conversation'),
  async: z.boolean().optional().describe('Queue the run and return a job id (202)'),
  stream: z.boolean().optional().describe('Stream Server-Sent Events: the reply token by token, then done / error / awaiting_approval'),
  max_iterations: z.number().int().optional(),
  parameters: z.record(z.string(), z.any()).optional().describe('The agent\'s typed parameters ({ name: value }), checked against its declarations (output_config.parameters): unknown names and wrong types are refused (400). collection: a list, or data-table rows by reference { table_id, view_id?, filters?: [{ field, operator, value }], search?, limit? }; record: a row id or { table_id, row_id } — references are read with the caller\'s access. file / files: an uploaded file id (POST /files/uploads), a https URL or { name, mime_type, content_base64 } (10 MB together).'),
})

const agentCaseParams = z.object({ id: z.string().describe('Agent id'), caseId: z.string().describe('Test case id') })
const agentEvalRunParams = z.object({ id: z.string().describe('Agent id'), runId: z.string().describe('Evaluation run id') })
export const evalCaseBody = z.looseObject({
  name: z.string(),
  input_message: z.string(),
  expected: z.looseObject({
    contains: z.array(z.string()).optional(),
    not_contains: z.array(z.string()).optional(),
    outputs: looseObject.optional(),
    tools_called: z.array(z.string()).optional(),
    tools_not_called: z.array(z.string()).optional(),
    status: z.enum(['completed', 'failed']).optional(),
    max_tokens: z.number().int().optional(),
    rubric: z.string().optional().describe('Criterion graded by the agent\'s model'),
  }).optional(),
  parameters: z.record(z.string(), z.any()).nullable().optional().describe('The agent\'s parameter values this case passes (checked against its declarations)'),
  is_active: z.boolean().optional(),
})

const tags = ['Agents']

export const getAgentQueueJobEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/queue/{id}', operationId: 'getAgentQueueJob', tags,
  summary: 'Get a queued agent job (status, result, run id)', permission: 'agents.view',
  params: idParams, response: itemResponse('job'),
  cli: { resource: 'agents', verb: 'job', positional: ['id'] },
})

export const listAgentRunsEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/runs', operationId: 'listAgentRuns', tags,
  summary: 'List agent runs (newest first)', permission: 'agents.view',
  query: paginationQuery.extend({
    agent_id: z.string().optional(),
    status: z.string().optional().describe('completed | failed | awaiting_approval | running'),
    caller_type: z.string().optional().describe('manual | api | mcp | app_widget | queued | workflow_node | eval'),
  }),
  response: listResponse('runs'), listKey: 'runs',
  cli: { resource: 'agents', verb: 'runs' },
})

export const getAgentRunEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/runs/{id}', operationId: 'getAgentRun', tags,
  summary: 'Get an agent run with its step trace (LLM calls, tool calls, tokens, latency)', permission: 'agents.view',
  params: idParams, response: itemResponse('run'),
  cli: { resource: 'agents', verb: 'run', positional: ['id'] },
})

const costByCurrency = z.record(z.string(), z.number()).describe('Cost per ISO currency code (priced runs only)')
const usageSummary = {
  days: z.array(looseObject).describe('Per day: runs, failed, tokens, cost {currency: amount}, unpriced_runs'),
  tokens_last_24h: z.number(),
  cost_last_24h: costByCurrency,
  tokens_this_month: z.number(),
  cost_this_month: costByCurrency,
  unpriced_runs: z.number().describe('Runs whose cost is unknown (no price for the model, or recorded before cost tracking)'),
}

export const getAgentUsageEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/{id}/usage', operationId: 'getAgentUsage', tags,
  summary: 'Tokens and cost per day, last 24 hours, this month, and the agent\'s limits and budgets', permission: 'agents.view',
  params: idParams, query: z.object({ days: z.coerce.number().int().min(1).max(90).optional() }),
  response: z.looseObject(usageSummary),
  cli: { resource: 'agents', verb: 'usage', positional: ['id'] },
})

export const getWorkspaceAgentUsageEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/usage', operationId: 'getWorkspaceAgentUsage', tags,
  summary: 'Workspace agent usage: tokens and cost per day and per agent, workspace budgets, the price table in effect, and AI cost breakdowns by model, profile, agent, source or person', permission: 'agents.view',
  description: 'With group_by, period, from / to or a filter the answer also has `breakdown`: every AI call of the workspace in the period (agent runs, the in-product Agent, PDF import AI assist, redaction AI detection) rolled up per group — calls, input / output / cached tokens, stored cost per currency, `estimated_cost` (calls recorded without a cost, at today\'s price), `unknown_calls` (no price), share, cost per 1k tokens and a per-day trend — plus totals and per-day series by model and by profile. Grouping or filtering by user needs assistants.manage.',
  query: z.object({
    days: z.coerce.number().int().min(1).max(90).optional(),
    group_by: z.string().max(100).optional().describe(`Comma-separated: ${GROUP_BYS.join(' | ')} (default day,model,profile,agent,source; user needs assistants.manage)`),
    period: z.enum(PERIOD_PRESETS).optional().describe('Breakdown period preset (default 30d); from / to win'),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('First day (UTC, YYYY-MM-DD, inclusive)'),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(`Last day (UTC, YYYY-MM-DD, inclusive; at most ${MAX_PERIOD_DAYS} days after from)`),
    provider: z.string().max(60).optional().describe('Only calls to this provider (openai, anthropic, … or unknown)'),
    model: z.string().max(200).optional().describe('Only calls to this model'),
    agent_profile: z.string().max(64).optional().describe('Only the in-product Agent\'s calls under this Agent profile id (default = no profile matched)'),
    agent: z.string().max(64).optional().describe('Only this agent\'s runs (agent id)'),
    source: z.enum(COST_SOURCES).optional().describe('Only calls from this source'),
    user: z.string().max(64).optional().describe('Only this person\'s in-product Agent calls (user id; needs assistants.manage)'),
  }),
  response: z.looseObject({
    ...usageSummary, agents: z.array(looseObject), budgets: looseObject, prices: looseObject, breakdown: looseObject.optional().describe('Present when a breakdown parameter is given'),
    trial: looseObject.optional().describe('Present when this server offers the UserTasks trial (it powers the built-in Agent): the workspace\'s trial credit in USD (budget_usd, spent_usd, remaining_usd, warning at 80%, exhausted), whether the Agent runs on it now (in_use: no provider of the workspace\'s own in Settings → Agent) and spend per day'),
  }),
  cli: { resource: 'agents', verb: 'workspace-usage' },
})

export const getAgentInsightsEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/insights', operationId: 'getAgentInsights', tags,
  summary: 'Agent insights: runs, people, success rate, duration, tokens and estimated cost (USD) with breakdowns, a leaderboard and recent runs, for the caller\'s scope', permission: null,
  description: 'How agents are used, as the app\'s Agent insights widgets show it. Scope (default auto = the widest the caller may see): me (the caller\'s own runs and in-product Agent requests), reports (the caller and everyone below them in the reporting lines), my_teams / team (members of teams the caller leads — team role lead, manager or owner; callers who may read the workspace may pick any team), workspace (agents.view, observability.view or assistants.manage). A scope the caller may not use is 403. Figures per person at workspace scope (leaderboard_by=person) need observability.view or assistants.manage. Agents the caller may not see (object grants) count as "Restricted agent". Cost is USD: stored cost where priced in USD, else estimated at today\'s price; other currencies are counted, not converted. Use case = the agent\'s first tag (else the agent itself), or the in-product Agent\'s capability.',
  query: z.object({
    scope: z.enum(INSIGHT_SCOPES).optional().describe('auto (default) | me | reports | my_teams | team | workspace'),
    team_id: z.string().max(64).optional().describe('scope=team: the team id'),
    period: z.enum(PERIOD_PRESETS).optional().describe('Period preset (default 30d); from / to win'),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('First day (UTC, YYYY-MM-DD, inclusive)'),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(`Last day (UTC, inclusive; at most ${MAX_PERIOD_DAYS} days)`),
    agent_id: z.string().max(64).optional().describe('Only this agent\'s runs'),
    include: z.enum(INSIGHT_INCLUDE).optional().describe('all (default) | agents (agent runs only) | assistant (in-product Agent requests only)'),
    sections: z.string().max(200).optional().describe('Comma-separated: totals, previous, trend, breakdowns, leaderboard, recent (default all)'),
    interval: z.enum(['day', 'week', 'month']).optional().describe('Trend buckets (default day; week past 120 days)'),
    measure: z.enum(INSIGHT_MEASURES).optional().describe('runs (default) | tokens | cost — what trend, breakdowns and leaderboard rank by'),
    stack_by: z.enum(INSIGHT_STACKS).optional().describe('Trend series (default outcome)'),
    breakdowns: z.string().max(200).optional().describe(`Comma-separated: ${INSIGHT_BREAKDOWNS.join(', ')} (default all)`),
    leaderboard_by: z.enum(INSIGHT_LEADERBOARDS).optional().describe('person (default when the scope shows people) | team'),
    limit: z.coerce.number().int().min(1).max(50).optional().describe('Rows per breakdown / leaderboard (default 10; the rest as Other)'),
    recent_limit: z.coerce.number().int().min(1).max(50).optional().describe('Recent runs (default 10)'),
  }),
  response: z.looseObject({
    scope: z.enum(['me', 'reports', 'my_teams', 'team', 'workspace']), scope_label: z.string(), people: z.boolean(),
    period: looseObject, currency: z.literal('USD'),
    totals: looseObject.optional().describe('runs, users, succeeded, failed, success_rate (0..1), avg_duration_ms, tokens, cost_usd, estimated_usd, other_currency_runs, unknown_cost_runs, agents'),
    previous: looseObject.nullable().optional(), change: looseObject.optional().describe('Change from the previous period of the same length (0.25 = +25%)'),
    trend: looseObject.optional(), breakdowns: looseObject.optional(), leaderboard: looseObject.nullable().optional(),
    recent: z.array(looseObject).optional().describe('Latest runs: agent, outcome, entry point, model, person (where shown), tokens, cost_usd, href (when the caller may open the run)'),
    truncated: z.boolean(), aggregated_in: z.enum(['database', 'app']), notes: z.array(z.string()),
  }),
  cli: { resource: 'agents', verb: 'insights' },
})

export const updateAgentCostSettingsEndpoint = defineEndpoint({
  method: 'PUT', path: '/agents/cost-settings', operationId: 'updateAgentCostSettings', tags,
  summary: 'Set the workspace\'s model price overrides and agent budgets', permission: 'settings.edit',
  body: z.object({
    model_prices: z.array(looseObject).optional().describe('[{provider, model, input_per_1m, output_per_1m, cached_input_per_1m, currency, effective_date}] — win over the instance\'s and the shipped list prices'),
    budgets: looseObject.optional().describe('{daily_token_budget, monthly_token_budget, daily_cost_budget, monthly_cost_budget, budget_currency} — 0 = none'),
  }),
  response: z.looseObject({ model_prices: z.array(looseObject), budgets: looseObject }),
  cli: { resource: 'agents', verb: 'cost-settings' },
})

export const listAgentVersionsEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/{id}/versions', operationId: 'listAgentVersions', tags,
  summary: 'List an agent\'s saved versions (newest first)', permission: 'agents.view',
  params: idParams, response: z.looseObject({ current_version: z.number(), versions: z.array(looseObject) }), listKey: 'versions',
  cli: { resource: 'agents', verb: 'versions', positional: ['id'] },
})

export const restoreAgentVersionEndpoint = defineEndpoint({
  method: 'POST', path: '/agents/{id}/versions/{version}/restore', operationId: 'restoreAgentVersion', tags,
  summary: 'Restore an earlier version (saved as a new version)', permission: 'agents.edit',
  params: z.object({ id: z.string().describe('Agent id'), version: z.coerce.number().int().min(1).describe('Version number') }),
  response: itemResponse('agent'),
  cli: { resource: 'agents', verb: 'restore', positional: ['id', 'version'] },
})

export const listAgentEvalCasesEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/{id}/evals/cases', operationId: 'listAgentEvalCases', tags,
  summary: 'List an agent\'s evaluation test cases', permission: 'agents.view',
  params: idParams, response: listResponse('cases'), listKey: 'cases',
  cli: { resource: 'agents', verb: 'cases', positional: ['id'] },
})

export const createAgentEvalCaseEndpoint = defineEndpoint({
  method: 'POST', path: '/agents/{id}/evals/cases', operationId: 'createAgentEvalCase', tags,
  summary: 'Add an evaluation test case', permission: 'agents.edit',
  params: idParams, body: evalCaseBody, successStatus: 201, response: itemResponse('case'),
  cli: { resource: 'agents', verb: 'case-create', positional: ['id'] },
})

export const updateAgentEvalCaseEndpoint = defineEndpoint({
  method: 'PUT', path: '/agents/{id}/evals/cases/{caseId}', operationId: 'updateAgentEvalCase', tags,
  summary: 'Update an evaluation test case', permission: 'agents.edit',
  params: agentCaseParams, body: evalCaseBody, response: itemResponse('case'),
  cli: { resource: 'agents', verb: 'case-update', positional: ['id', 'caseId'] },
})

export const deleteAgentEvalCaseEndpoint = defineEndpoint({
  method: 'DELETE', path: '/agents/{id}/evals/cases/{caseId}', operationId: 'deleteAgentEvalCase', tags,
  summary: 'Delete an evaluation test case', permission: 'agents.edit',
  params: agentCaseParams, response: z.looseObject({ deleted: z.literal(true) }),
  cli: { resource: 'agents', verb: 'case-delete', positional: ['id', 'caseId'] },
})

export const runAgentEvalsEndpoint = defineEndpoint({
  method: 'POST', path: '/agents/{id}/evals/runs', operationId: 'runAgentEvals', tags,
  summary: 'Run the evaluation suite (side-effecting tools simulated); poll the run', permission: 'agents.test',
  params: idParams, body: z.looseObject({ case_ids: z.array(z.string()).optional() }), successStatus: 202,
  response: itemResponse('run'),
  cli: { resource: 'agents', verb: 'eval', positional: ['id'] },
})

export const listAgentEvalRunsEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/{id}/evals/runs', operationId: 'listAgentEvalRuns', tags,
  summary: 'List evaluation runs (newest first)', permission: 'agents.view',
  params: idParams, response: listResponse('runs'), listKey: 'runs',
  cli: { resource: 'agents', verb: 'eval-runs', positional: ['id'] },
})

export const getAgentEvalRunEndpoint = defineEndpoint({
  method: 'GET', path: '/agents/{id}/evals/runs/{runId}', operationId: 'getAgentEvalRun', tags,
  summary: 'Get an evaluation run with per-case checks', permission: 'agents.view',
  params: agentEvalRunParams, response: itemResponse('run'),
  cli: { resource: 'agents', verb: 'eval-run', positional: ['id', 'runId'] },
})

const EXTRA_AGENT_ENDPOINTS = [getAgentQueueJobEndpoint, listAgentRunsEndpoint, getAgentRunEndpoint, getAgentUsageEndpoint, getWorkspaceAgentUsageEndpoint, getAgentInsightsEndpoint, updateAgentCostSettingsEndpoint, listAgentVersionsEndpoint, restoreAgentVersionEndpoint, listAgentEvalCasesEndpoint, createAgentEvalCaseEndpoint, updateAgentEvalCaseEndpoint, deleteAgentEvalCaseEndpoint, runAgentEvalsEndpoint, listAgentEvalRunsEndpoint, getAgentEvalRunEndpoint]

export const agentEndpoints = [
  defineEndpoint({
    method: 'GET', path: '/agents', operationId: 'listAgents', tags,
    summary: 'List agents', permission: 'agents.view',
    query: paginationQuery.extend({ active: booleanFlag('Filter by active flag') }),
    response: listResponse('agents'), listKey: 'agents',
    cli: { resource: 'agents', verb: 'list' },
  }),
  defineEndpoint({
    method: 'POST', path: '/agents', operationId: 'createAgent', tags,
    summary: 'Create an agent', permission: 'agents.create',
    body: agentCreateBody, successStatus: 201, response: itemResponse('agent'),
    cli: { resource: 'agents', verb: 'create' },
  }),
  defineEndpoint({
    method: 'GET', path: '/agents/{id}', operationId: 'getAgent', tags,
    summary: 'Get an agent', permission: 'agents.view',
    params: idParams,
    query: z.object({ include_runs: booleanFlag('Include the 20 most recent runs') }),
    response: z.looseObject({ agent: looseObject, runs: z.array(looseObject).optional() }),
    cli: { resource: 'agents', verb: 'get', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'PUT', path: '/agents/{id}', operationId: 'updateAgent', tags,
    summary: 'Update an agent', permission: 'agents.edit',
    params: idParams, body: agentUpdateBody, response: itemResponse('agent'),
    roundTrip: { unwrap: 'agent' },
    cli: { resource: 'agents', verb: 'update', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'PATCH', path: '/agents/{id}', operationId: 'patchAgent', tags,
    summary: 'Update an agent (same as PUT)', permission: 'agents.edit',
    params: idParams, body: agentUpdateBody, response: itemResponse('agent'),
    roundTrip: { unwrap: 'agent' },
  }),
  defineEndpoint({
    method: 'DELETE', path: '/agents/{id}', operationId: 'deleteAgent', tags,
    summary: 'Delete an agent (queued; deactivates workflows that reference it)', permission: 'agents.delete',
    params: idParams,
    response: z.looseObject({ deleted: z.literal(true), queued: z.boolean().optional(), deactivated_workflows: z.any() }),
    cli: { resource: 'agents', verb: 'delete', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'POST', path: '/agents/{id}/execute', operationId: 'executeAgent', tags,
    summary: 'Run an agent (sync, or async via the agent queue)', permission: 'agents.test',
    description: 'Sync: 200 with response, outputs, usage, run_id (502 when the run fails; 202 with status awaiting_approval and the approval task when a tool call needs a person). Async: 202 with job_id — poll GET /agents/queue/{id}. Stream: `stream: true` (or Accept: text/event-stream) answers with Server-Sent Events — loop events, the reply token by token (`delta`, `delta_reset` when a call is retried), then one `done` / `error` / `awaiting_approval`; disconnecting cancels the run.',
    params: idParams, body: agentExecuteBody,
    response: z.looseObject({ response: z.any().optional(), outputs: z.any().optional(), job_id: z.string().optional(), run_id: z.string().nullable().optional(), status: z.string().optional() }),
    cli: { resource: 'agents', verb: 'execute', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'GET', path: '/agents/queue', operationId: 'listAgentQueue', tags,
    summary: 'List queued agent jobs', permission: 'agents.view',
    query: paginationQuery.extend({ status: z.string().optional(), agent_id: z.string().optional() }),
    response: listResponse('jobs'), listKey: 'jobs',
    cli: { resource: 'agents', verb: 'queue' },
  }),
  ...EXTRA_AGENT_ENDPOINTS,
]

