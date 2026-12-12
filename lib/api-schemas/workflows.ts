import { z } from 'zod'
import { defineEndpoint } from './registry'
import { booleanFlag, csvFilter, deletedResponse, idParams, itemResponse, listResponse, looseObject, paginationQuery } from './common'
import { isPlainObject } from '@/lib/utils/guards'

/** The run's User Tasks (lib/run-tasks.ts), shared by the run get and Home's run progress. */
export const RUN_TASKS_DESCRIPTION = "The run's User Tasks, oldest first, for the caller: id, node_id, step_name, status (waiting / completed / cancelled), open, has_form, team, assignees [{ id, name, avatar_url, role (assignee / collaborator / candidate), status (queued / in_progress / on_hold / done / declined / closed) }], waiting_since, due_date, completed_at, completed_by, completed_on_behalf_of, history [{ kind (response / completed / declined / redirected / reassigned / escalated), at, actor, on_behalf_of, outcome, comment, from, to }], and the caller's access: can_open, can_act (assignee / on_behalf / none), access (assignee / manager / workflow_manager / assigner / admin), on_behalf_of, href. title, outcome, comments and the redirect / reassignment / escalation lines are only filled in where can_open is true (the caller is an assignee, collaborator, claim candidate or team member, a manager of an assignee, holds an explicit Edit grant on the workflow, assigned it, or has tasks.view_all); everyone who can see the run sees who each task is with and who completed it, when."

// ─── Authoring schemas (POST /workflows, PATCH /workflows/{id}) ───

// Nodes, edges and variables are loose: properties this schema doesn't name
// (editor layout hints, node-specific extras) are kept, not stripped, so a
// fetched definition survives a round trip unchanged.
export const workflowNodeSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  label: z.string(),
  position: z.object({ x: z.number(), y: z.number() }),
  config: z.record(z.string(), z.any()).default({}),
  onError: z.enum(['stop', 'continue']).optional(),
  executionMode: z.enum(['sync', 'async']).optional(),
  collapsed: z.boolean().optional(),
  sectionId: z.string().optional(),
})

export const workflowEdgeSchema = z.looseObject({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  label: z.string().optional(),
  sourcePort: z.enum(['bottom', 'left', 'right']).optional(),
})

export const workflowUserVariableSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  type: z.string().default('string').describe('string, number, boolean or object'),
  defaultValue: z.string().default(''),
  description: z.string().default(''),
  label: z.string().optional().describe('Input label in the Run dialog (default: from the name)'),
  required: z.boolean().optional().describe('Starts must supply a value unless there is a default'),
  sensitive: z.boolean().optional().describe('A one-time secret: the run keeps the value in memory only (run history, logs, timeline, event stream and exports show { $sensitive: true }); the person who started the run can reveal it once within about 10 minutes (an app button\'s on_result reveal)'),
  format: z.string().optional().describe('Refines a string input: text, date, datetime, email, url or select'),
  options: z.union([z.string(), z.array(z.any())]).optional().describe('Choices of a select input (comma-separated string or array)'),
})

const triggerConfigSchema = z.record(z.string(), z.any())
  .describe('Trigger settings, e.g. schedule { cron, timezone }, webhook_received { path, method }, data_table_event { table_id, event_types }')

/** Author payload fields shared by create and update (GET /workflows/{id}/definition returns exactly these). */
const definitionFields = {
  description: z.string().nullable().optional(),
  trigger_config: triggerConfigSchema.nullable().optional(),
  swimlanes: z.array(z.any()).nullable().optional(),
  sections: z.array(z.any()).nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
}

const layoutChoice = z.enum(['auto', 'keep']).nullable().optional()
  .describe('Canvas layout of the nodes sent. Omitted: a workflow without positions (or with overlapping ones) is laid out with the designer\'s Tidy, new steps without a position are placed below the step before them, deliberate positions are kept. auto: always Tidy. keep: positions saved as sent.')

/** Readability tips (lib/workflow-readability): never block the save. */
export const workflowReadability = z.array(z.looseObject({
  code: z.string(), severity: z.enum(['warning', 'info']), message: z.string(), hint: z.string().describe('The call that fixes it (workflows_patch / workflows_layout / PATCH)'),
  node_id: z.string().optional(), edge_id: z.string().optional(), variable: z.string().optional(),
  fix: z.string().optional().describe('A one-click fix the designer offers (tidy, add_sections)'),
  sections: z.array(z.object({ label: z.string(), node_ids: z.array(z.string()), color: z.string() })).optional().describe('no_sections: the proposed sections'),
})).describe('What would make the workflow hard to follow in the designer (labels, description, sections, branch labels, overlaps, dead ends, variables)')
const layoutSummary = z.object({ outcome: z.enum(['tidied', 'placed', 'kept']), reason: z.string() }).optional().describe('What the server did with the canvas layout')

export const workflowAuthorCreateBody = z.object({
  name: z.string().min(1),
  trigger_type: z.string().default('webhook_received'),
  nodes: z.array(workflowNodeSchema).min(1),
  edges: z.array(workflowEdgeSchema).default([]),
  user_variables: z.array(workflowUserVariableSchema).default([]),
  ...definitionFields,
  is_active: z.boolean().default(false),
  publish: z.boolean().default(false).describe('Also publish version 1 (needs workflows.activate)'),
  publish_notes: z.string().optional(),
  layout: layoutChoice,
})

/** Draft update. Omitted fields are kept; fields equal to the stored value are not changes. */
export const workflowDefinitionUpdateBody = z.object({
  name: z.string().min(1).optional(),
  trigger_type: z.string().optional(),
  nodes: z.array(workflowNodeSchema).optional().describe('Replaces all nodes'),
  edges: z.array(workflowEdgeSchema).optional().describe('Replaces all edges'),
  user_variables: z.array(workflowUserVariableSchema).nullable().optional(),
  ...definitionFields,
  is_active: z.boolean().optional().describe('Changing it needs workflows.activate'),
  publish: z.boolean().default(false).describe('Publish the saved draft as a new version (needs workflows.activate)'),
  publish_notes: z.string().optional(),
  layout: layoutChoice,
})

export const workflowDefinitionSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  trigger_type: z.string(),
  trigger_config: z.record(z.string(), z.any()),
  nodes: z.array(looseObject),
  edges: z.array(looseObject),
  user_variables: z.array(looseObject),
  swimlanes: z.array(z.any()),
  sections: z.array(z.any()),
  tags: z.array(z.string()),
})

/** Fields of the author payload, in the order the definition is returned. */
export const WORKFLOW_DEFINITION_FIELDS = [
  'name', 'description', 'trigger_type', 'trigger_config', 'nodes', 'edges', 'user_variables', 'swimlanes', 'sections', 'tags',
] as const

/**
 * Accept what the read endpoints return as a write body, so a fetched
 * workflow can be edited and sent back as-is:
 *   - the definition itself (GET /workflows/{id}/definition, MCP workflows_get_definition)
 *   - GET /workflows/{id}?include_definition=true → `{ workflow, definition, … }`
 *   - MCP workflows_get → the flat row (read-only columns are ignored)
 */
export function unwrapWorkflowBody(raw: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(raw.definition)) return raw
  const definition = raw.definition
  const meta = isPlainObject(raw.workflow) ? raw.workflow : {}
  const merged: Record<string, unknown> = {}
  for (const field of WORKFLOW_DEFINITION_FIELDS) {
    if (definition[field] !== undefined) merged[field] = definition[field]
    else if (meta[field] !== undefined) merged[field] = meta[field]
  }
  for (const key of ['is_active', 'publish', 'publish_notes']) if (raw[key] !== undefined) merged[key] = raw[key]
  return merged
}

// ─── Layout and partial edits (POST /workflows/{id}/layout, /patch; MCP workflows_layout / workflows_patch) ───

const nodeIdList = z.array(z.string().min(1)).max(500)
const canvasNumber = z.number().finite().min(-100000).max(100000)
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/).describe('#rrggbb')
const expectedUpdatedAt = z.string().max(40).optional().describe('The draft updated_at you last read (returned by these calls as updated_at): 409 and nothing saved when the draft was saved since. Omitted: applied to the current draft.')

const workflowSectionOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), id: z.string().min(1).max(80).optional().describe('New section id (default generated)'), label: z.string().min(1).max(120).describe('Section title'), color: hexColor.optional(), node_ids: nodeIdList.min(1).describe('Steps it groups (a step is in one section at most; not triggers)'), collapsed: z.boolean().optional().describe('Start collapsed') }).strict(),
  z.object({ op: z.literal('update'), id: z.string().describe('Section id (a section_group node)'), label: z.string().min(1).max(120).optional().describe('New title'), color: hexColor.optional(), collapsed: z.boolean().optional().describe('Collapse / expand'), add_node_ids: nodeIdList.optional().describe('Steps to add'), remove_node_ids: nodeIdList.optional().describe('Steps to take out') }).strict(),
  z.object({ op: z.literal('remove'), id: z.string().describe('Section id; its steps stay on the canvas') }).strict(),
])

const workflowSwimlaneOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), id: z.string().min(1).max(80).optional().describe('New lane id (default generated)'), label: z.string().min(1).max(120).describe('Lane title'), color: hexColor.optional(), y: canvasNumber.optional().describe('Top of the band (default: below the last lane)'), height: canvasNumber.optional().describe('Band height (default 300)') }).strict(),
  z.object({ op: z.literal('update'), id: z.string().describe('Lane id'), label: z.string().min(1).max(120).optional().describe('New title'), color: hexColor.optional(), y: canvasNumber.optional().describe('Top of the band'), height: canvasNumber.optional().describe('Band height') }).strict(),
  z.object({ op: z.literal('remove'), id: z.string().describe('Lane id (its steps stay where they are)') }).strict(),
])

/** Layout only: positions, sections and swimlanes; nothing else in the draft changes. */
export const workflowLayoutBodyShape = {
  mode: z.enum(['auto', 'keep']).optional().describe('auto: the designer\'s Tidy — every step laid out as a top-down flowchart (branches side by side, joins below, loops to the right), sections and swimlanes re-fitted. keep (default): only what positions / sections / swimlanes name'),
  positions: z.array(z.object({ node_id: z.string().describe('Node id'), x: canvasNumber.describe('Left edge on the canvas (px; the grid is 20)'), y: canvasNumber.describe('Top edge on the canvas (px)') }).strict()).max(500).optional().describe('Move these nodes (top-left corner, applied after mode auto). Moving a section moves its steps; a step moved into a section joins it'),
  sections: z.array(workflowSectionOp).max(100).optional().describe('Add / update / remove sections (titled, coloured boxes grouping steps; a section_group node, its steps carry sectionId). The box fits its steps'),
  swimlanes: z.array(workflowSwimlaneOp).max(50).optional().describe('Add / update / remove swimlanes (horizontal titled bands; a step belongs to the band its card sits in)'),
  expected_updated_at: expectedUpdatedAt,
}
export const workflowLayoutBody = z.object(workflowLayoutBodyShape)

const workflowNodeInput = z.object({
  id: z.string().min(1).max(120).optional().describe('New node id (default generated; give one to connect it in a later op of the same call)'),
  type: z.string().min(1).describe('Node type (workflows_catalog)'),
  label: z.string().max(200).optional().describe('Step name'),
  config: z.record(z.string(), z.any()).optional().describe('Settings (workflow_node_reference / workflows_catalog for the keys)'),
  position: z.object({ x: canvasNumber, y: canvasNumber }).optional().describe('Canvas position (default: below the step it follows)'),
  section_id: z.string().optional().describe('Put it in this section'),
  on_error: z.enum(['stop', 'continue']).optional().describe('On error: stop (default) or continue'),
  execution_mode: z.enum(['sync', 'async']).optional().describe('sync (default) or async'),
}).strict()

const edgeRef = {
  edge_id: z.string().optional().describe('Edge id (or name it by source + target)'),
  source: z.string().optional().describe('Source node id'),
  target: z.string().optional().describe('Target node id'),
  label: z.string().optional().describe('Edge label, when several edges join the same two steps'),
}

export const workflowPatchOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('update_node'), node_id: z.string().describe('Node id'), label: z.string().max(200).optional().describe('New step name'), config: z.record(z.string(), z.any()).optional().describe('Settings to set: each key given replaces that key\'s value; other keys are kept'), unset: z.array(z.string()).max(100).optional().describe('Setting keys to remove'), replace_config: z.boolean().optional().describe('Replace the whole config with `config`'), on_error: z.enum(['stop', 'continue']).optional().describe('On error'), execution_mode: z.enum(['sync', 'async']).optional().describe('Execution mode'), collapsed: z.boolean().optional().describe('Compact card') }).strict(),
  z.object({ op: z.literal('add_node'), node: workflowNodeInput, after: z.string().optional().describe('Connect this existing step → the new one'), before: z.string().optional().describe('Connect the new step → this existing one'), edge_label: z.string().optional().describe('Label of the edge from `after` (a branch / outcome name)') }).strict(),
  z.object({ op: z.literal('insert_node'), node: workflowNodeInput, ...edgeRef }).strict().describe('Put a new step on an existing edge: source → new → target (the source side keeps the edge label)'),
  z.object({ op: z.literal('remove_node'), node_id: z.string().describe('Node id (its edges go too; a section\'s steps stay)'), reconnect: z.boolean().optional().describe('Join its incoming edges to its single outgoing target') }).strict(),
  z.object({ op: z.literal('add_edge'), id: z.string().optional().describe('Edge id (default generated)'), source: z.string().describe('Source node id'), target: z.string().describe('Target node id'), label: z.string().optional().describe('Branch / outcome label'), source_port: z.enum(['bottom', 'left', 'right']).optional().describe('Port it leaves from') }).strict(),
  z.object({ op: z.literal('update_edge'), ...edgeRef, new_label: z.string().nullable().optional().describe('New label (null clears it)'), new_target: z.string().optional().describe('Point it at another node'), source_port: z.enum(['bottom', 'left', 'right']).optional().describe('Port it leaves from') }).strict(),
  z.object({ op: z.literal('remove_edge'), ...edgeRef }).strict(),
  z.object({ op: z.literal('rename'), name: z.string().min(1).max(200).describe('New workflow name') }).strict(),
  z.object({ op: z.literal('set_description'), description: z.string().max(5000).nullable().describe('New description (null clears it)') }).strict(),
])

export const workflowPatchBodyShape = {
  ops: z.array(workflowPatchOp).min(1).max(200).describe('Changes, applied in order (later ops see earlier ones): update_node, add_node, insert_node, remove_node, add_edge, update_edge, remove_edge, rename, set_description'),
  tidy: z.boolean().optional().describe('Re-lay the canvas afterwards (the designer\'s Tidy)'),
  expected_updated_at: expectedUpdatedAt,
}
export const workflowPatchBody = z.object(workflowPatchBodyShape)

export const workflowPublishBody = z.object({
  notes: z.string().max(2000).optional().describe('Publish notes describing what changed'),
  on_conflict: z.enum(['keep_both', 'take_over']).optional().describe('When the trigger overlaps with other workflows (409 trigger_conflict, details.conflicts) and the draft has no answer yet: keep_both (both run) or take_over (the other workflows give up the overlapping part, as new versions of those)'),
})

// ─── Execution schemas ───

export const workflowStartBody = z.object({
  workflow_id: z.string().uuid(),
  variables: z.record(z.string(), z.any()).optional()
    .describe('Input values keyed by input name (GET /workflows/{id}/inputs lists them). Declared inputs are validated and coerced to their type; other keys pass through unchanged.'),
  async: z.boolean().default(false),
  task_id: z.string().uuid().optional(),
  priority: z.number().int().min(0).max(100).default(50),
})

const workflowInputField = z.looseObject({
  key: z.string(),
  label: z.string(),
  type: z.enum(['text', 'number', 'boolean', 'date', 'datetime', 'json', 'select', 'email', 'url', 'attachments']),
  required: z.boolean(),
  default: z.any().describe('Typed default, or null'),
  description: z.string().nullable(),
  options: z.array(z.looseObject({ value: z.string(), label: z.string() })).nullable(),
})

export const workflowEventCompleteBody = z.object({
  return_variables: z.record(z.string(), z.any()).optional(),
})

export const workflowQueueActionBody = z.object({
  action: z.enum(['cancel', 'retry']),
  /**
   * Cancel a job a worker is still processing (its lease has not expired).
   * Not needed for a stuck job (lease expired), which can be retried or
   * cancelled as is.
   */
  force: z.boolean().optional(),
})

export const workflowRunActionBody = z.object({
  action: z.enum(['pause', 'resume', 'cancel']),
  return_variables: z.record(z.string(), z.any()).optional(),
  goto_node_id: z.string().optional(),
})

// ─── Live instances and migration ───

export const workflowInstancesQuery = paginationQuery.extend({
  status: z.enum(['active', 'waiting_for_event', 'paused']).optional().describe('active (default) = waiting_for_event and paused'),
  version_id: z.string().optional().describe('Only instances on this version'),
})

export const workflowInstancesMigrateBody = z.object({
  to_version_id: z.string().min(1).describe('Version the instances continue on (any version of this workflow)'),
  run_ids: z.array(z.string().min(1)).max(500).optional().describe('Instances to migrate (at most 500)'),
  from_version_id: z.string().optional().describe('Migrate every live instance on this version'),
  all_active: z.boolean().optional().describe('Migrate every live instance not already on to_version_id (500 per request; `truncated` says more remain)'),
  node_map: z.record(z.string(), z.string()).optional().describe('Current node id → node id in the target version where the instance continues'),
  default_target_node_id: z.string().optional().describe('Target node for instances whose node is not in node_map (default: the node with the same id)'),
  dry_run: z.boolean().default(false).describe('Only plan: list each instance → target node, what is closed and created, warnings'),
})

const liveInstance = z.looseObject({
  run_id: z.string(), status: z.string(), version_id: z.string().nullable(), version_number: z.number().nullable(),
  current_node_id: z.string().nullable(), current_node_label: z.string().nullable(), current_node_type: z.string().nullable(),
  waiting_since: z.string().nullable(), open_task: looseObject.nullable(),
})

const migrationPlanItem = z.looseObject({
  run_id: z.string(), ok: z.boolean(), blocked_reason: z.string().nullable(), warnings: z.array(z.string()),
  source_node_id: z.string().nullable(), target_node_id: z.string().nullable(), target_via: z.string().nullable(),
  close: looseObject, create: looseObject,
})

// ─── Endpoints ───

const tags = ['Workflows']

const toggleResponse = z.looseObject({ id: z.string(), is_active: z.boolean() })

export const deleteWorkflowEndpoint = defineEndpoint({
  method: 'DELETE', path: '/workflows/{id}', operationId: 'deleteWorkflow', tags,
  summary: 'Delete a workflow (queued: its versions, runs and spawned tasks go with it)', permission: 'workflows.delete',
  params: idParams, response: deletedResponse,
  cli: { resource: 'workflows', verb: 'delete', positional: ['id'] },
})

export const activateWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/{id}/activate', operationId: 'activateWorkflow', tags,
  summary: 'Activate a workflow (it responds to its trigger)', permission: 'workflows.activate',
  params: idParams, response: toggleResponse,
  cli: { resource: 'workflows', verb: 'activate', positional: ['id'] },
})

export const deactivateWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/{id}/deactivate', operationId: 'deactivateWorkflow', tags,
  summary: 'Deactivate a workflow (its trigger is paused)', permission: 'workflows.activate',
  params: idParams, response: toggleResponse,
  cli: { resource: 'workflows', verb: 'deactivate', positional: ['id'] },
})

export const listWorkflowVersionsEndpoint = defineEndpoint({
  method: 'GET', path: '/workflows/{id}/versions', operationId: 'listWorkflowVersions', tags,
  summary: 'List published versions of a workflow (newest first)', permission: 'workflows.view',
  description: 'Each version carries `active_instances`: its live (waiting or paused) runs.',
  params: idParams, query: paginationQuery,
  response: listResponse('versions'), listKey: 'versions',
  cli: { resource: 'workflows', verb: 'versions', positional: ['id'] },
})

export const getWorkflowVersionEndpoint = defineEndpoint({
  method: 'GET', path: '/workflows/{id}/versions/{versionId}', operationId: 'getWorkflowVersion', tags,
  summary: 'Get one published version with its full definition', permission: 'workflows.view',
  params: z.object({ id: z.string().describe('Workflow id'), versionId: z.string().describe('Version id') }),
  response: itemResponse('version'),
  cli: { resource: 'workflows', verb: 'version', positional: ['id', 'versionId'] },
})

export const getWorkflowDefinitionEndpoint = defineEndpoint({
  method: 'GET', path: '/workflows/{id}/definition', operationId: 'getWorkflowDefinition', tags,
  summary: 'Get the draft definition in author-payload shape (edit it and send it back to PATCH /workflows/{id})',
  permission: 'workflows.view', params: idParams, response: workflowDefinitionSchema,
  cli: { resource: 'workflows', verb: 'definition', positional: ['id'] },
})

/** Wiring warnings (lib/workflow-wiring.ts): saved anyway, fix them so the run does not read blanks. */
const workflowWarnings = z.array(z.looseObject({
  node_id: z.string(),
  node_label: z.string(),
  kind: z.enum(['reference', 'config_key', 'syntax', 'prefill', 'unassigned', 'assigned_for_testing', 'import_review', 'template_variable', 'flow', 'trigger', 'placeholder', 'column', 'type', 'assignee']),
  severity: z.enum(['error', 'warning', 'info']).optional().describe('error: it cannot work (a missing table / form / template, a placeholder id, no edges) and publish refuses it; info: a note that needs no fix (assigned_for_testing); warnings otherwise'),
  message: z.string(),
  suggestion: z.string().optional().describe('What to write instead: an expression such as {{form.full_name}}, or a config key'),
  reference: z.string().optional(),
  key: z.string().optional().describe('Where in the node config'),
})).describe('Advisory wiring warnings: references that will be blank at run time (e.g. {{full_name}} after a Form submitted trigger — use {{form.full_name}}), config keys the engine ignores, User Tasks with no assignee (kind unassigned: the task would sit in the queue with nobody assigned), flow problems (an outcome or branch with no edge, an edge label matching no outcome, steps never reached), ids that do not exist, column keys the table lacks, field / column type mismatches and assignees that resolve to nobody. They never block the save; publish refuses severity error.')

export const updateWorkflowDefinitionEndpoint = defineEndpoint({
  method: 'PATCH', path: '/workflows/{id}', operationId: 'updateWorkflowDefinition', tags,
  summary: 'Save draft changes to a workflow (publish separately, or with publish: true)',
  description: 'Omitted fields are kept and fields equal to the stored value are not changes (changed: false). Runs keep using the published version until the draft is published. `warnings` lists wiring problems in the saved draft (references that will be blank, ignored config keys) with suggestions; they never block the save.',
  permission: 'workflows.edit', params: idParams, body: workflowDefinitionUpdateBody,
  response: z.looseObject({ workflow_id: z.string(), changed: z.boolean(), updated_fields: z.array(z.string()), published: z.boolean(), warnings: workflowWarnings, layout: layoutSummary, readability: workflowReadability.optional() }),
  roundTrip: { normalize: unwrapWorkflowBody },
  cli: { resource: 'workflows', verb: 'update', positional: ['id'] },
})

export const publishWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/{id}/publish', operationId: 'publishWorkflow', tags,
  summary: 'Publish the draft as a new version (runs use it) and activate the workflow', permission: 'workflows.activate',
  params: idParams, body: workflowPublishBody,
  response: z.looseObject({ workflow_id: z.string(), published: z.literal(true), version_number: z.number().int(), version_id: z.string() }),
  cli: { resource: 'workflows', verb: 'publish', positional: ['id'] },
})

export const layoutWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/{id}/layout', operationId: 'layoutWorkflow', tags,
  summary: 'Change where the steps sit on the canvas (Tidy, move steps, sections, swimlanes) without sending the definition',
  description: 'Saves to the draft. Only positions, section boxes / membership and swimlanes change; every other part of the draft stays exactly as it was. mode auto is the designer\'s Tidy (same engine). Returns a summary (moved, sections, swimlanes, bounds, updated_at), not the definition. 409 when expected_updated_at no longer matches (nothing saved).',
  permission: 'workflows.edit', params: idParams, body: workflowLayoutBody,
  response: z.looseObject({ workflow_id: z.string(), changed: z.boolean(), updated_at: z.string().nullable(), moved: z.number().int(), bounds: looseObject }),
  cli: { resource: 'workflows', verb: 'layout', positional: ['id'] },
})

export const patchWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/{id}/patch', operationId: 'patchWorkflow', tags,
  summary: 'Edit steps and connections by id (labels, settings, add / insert / remove steps and edges, rename) without sending the definition',
  description: 'Saves to the draft. The ops apply in order; the resulting graph is validated as a full save is (unique ids, edges on known steps, middleware rules, restricted objects) — any failure saves nothing (400). Returns what changed, new node ids, step_problems and wiring warnings of the touched steps, and updated_at. 409 when expected_updated_at no longer matches.',
  permission: 'workflows.edit', params: idParams, body: workflowPatchBody,
  response: z.looseObject({ workflow_id: z.string(), changed: z.boolean(), updated_at: z.string().nullable(), applied: z.array(z.string()) }),
  cli: { resource: 'workflows', verb: 'patch', positional: ['id'] },
})

export const createWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows', operationId: 'createWorkflow', tags,
  summary: 'Create a workflow from nodes and edges', permission: 'workflows.edit',
  description: 'workflows.create is also accepted. A definition fetched from GET /workflows/{id}/definition creates a copy. `warnings` lists wiring problems (references that will be blank, ignored config keys) with suggestions; they never block the save. Nodes without positions are laid out (see layout); `readability` lists what would make the workflow hard to follow in the designer.',
  body: workflowAuthorCreateBody, successStatus: 201,
  response: z.looseObject({ workflow_id: z.string(), name: z.string(), published: z.boolean(), warnings: workflowWarnings, layout: layoutSummary, readability: workflowReadability }),
  roundTrip: { normalize: unwrapWorkflowBody },
  cli: { resource: 'workflows', verb: 'create' },
})

export const listWorkflowInstancesEndpoint = defineEndpoint({
  method: 'GET', path: '/workflows/{id}/instances', operationId: 'listWorkflowInstances', tags,
  summary: 'List live instances (waiting or paused runs) with their current node and version',
  description: 'Each instance has its current node, version, waiting-since time and open task (with assignee). `versions` counts live instances per version; `on_older_versions` counts those not on the published version. Scoped to the caller (governance): every run with `workflows.view_runs`; with `workflows.view_queue` only runs the caller is involved in (started it, their form submission started it, or they have a task in it) plus every run of workflows they hold an explicit View grant on.',
  permission: 'workflows.view_queue',
  params: idParams, query: workflowInstancesQuery,
  response: z.looseObject({
    instances: z.array(liveInstance), total: z.number().int(),
    published_version_id: z.string().nullable(),
    versions: z.array(z.looseObject({ version_id: z.string().nullable(), version_number: z.number().nullable(), is_published: z.boolean(), instances: z.number().int() })),
    on_older_versions: z.number().int(),
  }),
  listKey: 'instances',
  cli: { resource: 'workflows', verb: 'instances', positional: ['id'] },
})

export const migrateWorkflowInstancesEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/{id}/instances/migrate', operationId: 'migrateWorkflowInstances', tags,
  summary: 'Migrate live instances to another version (or dry-run the plan)',
  description: 'Each instance is closed out (status `migrated`, open tasks cancelled, queued resumes dropped) and a new run starts on the target version at the chosen node with the same variables, trace and task (a User Task there creates a fresh task). Target node per instance: node_map[current node] → default_target_node_id → the node with the same id. Results are per instance; an instance that changed since planning is reported as a conflict and left alone.',
  permission: 'workflows.manage_runs',
  params: idParams, body: workflowInstancesMigrateBody,
  response: z.looseObject({
    dry_run: z.boolean(),
    plan: z.looseObject({ to_version: looseObject, items: z.array(migrationPlanItem), summary: looseObject, truncated: z.boolean() }),
    results: z.array(z.looseObject({ run_id: z.string(), ok: z.boolean(), conflict: z.boolean().optional(), error: z.string().optional(), new_run_id: z.string().optional(), new_status: z.string().optional() })),
    summary: z.looseObject({ migrated: z.number().int(), skipped: z.number().int(), failed: z.number().int() }),
  }),
  cli: { resource: 'workflows', verb: 'migrate-instances', positional: ['id'] },
  async: true,
})

export const startWorkflowEndpoint = defineEndpoint({
  method: 'POST', path: '/workflows/start', operationId: 'startWorkflow', tags,
  summary: 'Start a workflow run (sync, or async via the queue)', permission: 'workflows.activate',
  description: 'Runs the published version (the draft if never published). `variables` are checked against the workflow inputs (GET /workflows/{id}/inputs): a missing required input or a value of the wrong type is a 400 with one `details` entry per field; values are coerced (e.g. "42" → 42 for a number input). Keys that are not declared inputs pass through and are listed in `warnings`. Async starts answer 202 with `job_id`.',
  body: workflowStartBody,
  response: z.looseObject({
    mode: z.enum(['sync', 'async']), run_id: z.string().nullable().optional(), job_id: z.string().optional(),
    status: z.string().optional(), warnings: z.array(z.string()).optional(),
  }),
  cli: { resource: 'workflows', verb: 'start' },
})

export const getWorkflowInputsEndpoint = defineEndpoint({
  method: 'GET', path: '/workflows/{id}/inputs', operationId: 'getWorkflowInputs', tags,
  summary: 'Get the input parameters a workflow run accepts',
  description: 'Fields come from the published version\'s workflow variables (the draft\'s when never published; `source` says which). Each field has key, label, type (text, number, boolean, date, datetime, json, select, email, url), required, default, description and options (select).',
  permission: 'workflows.view',
  params: idParams,
  response: z.looseObject({
    workflow_id: z.string(), workflow_name: z.string(), is_active: z.boolean(), published: z.boolean(),
    source: z.enum(['published', 'draft']), version_id: z.string().nullable(), version_number: z.number().nullable(),
    fields: z.array(workflowInputField),
    start_form: z.looseObject({
      layout: z.looseObject({ rows: z.array(z.looseObject({ columns: z.number().int(), cells: z.array(z.looseObject({ field_key: z.string(), span: z.number().int() })) })) }).nullable(),
      theme: z.record(z.string(), z.unknown()).nullable(),
    }).nullable().optional().describe('The start form designed in the form designer: grid rows (1-4 columns, cells reference field keys) and the resolved mini theme. Null for the plain one-column form.'),
  }),
  listKey: 'fields',
  cli: { resource: 'workflows', verb: 'inputs', positional: ['id'] },
})

export const workflowEndpoints = [
  defineEndpoint({
    method: 'GET', path: '/workflows', operationId: 'listWorkflows', tags,
    summary: 'List workflows', permission: 'workflows.view',
    query: paginationQuery.extend({ active: booleanFlag('Only active workflows (default true; pass false for all)') }),
    response: listResponse('workflows'), listKey: 'workflows',
    cli: { resource: 'workflows', verb: 'list' },
  }),
  defineEndpoint({
    method: 'GET', path: '/workflows/{id}', operationId: 'getWorkflow', tags,
    summary: 'Get a workflow with its recent runs', permission: 'workflows.view',
    description: 'With include_definition=true, `definition` is the author payload (as GET /workflows/{id}/definition); the whole response is accepted by PATCH /workflows/{id}.',
    params: idParams,
    query: z.object({
      run_id: z.string().optional().describe('Include detail for this run'),
      include_logs: booleanFlag('Include node logs for the selected run'),
      include_definition: booleanFlag('Include the draft definition (author payload)'),
    }),
    response: z.looseObject({ workflow: looseObject, current_run: z.any(), recent_runs: z.array(looseObject), definition: looseObject.optional() }),
    cli: { resource: 'workflows', verb: 'get', positional: ['id'] },
  }),
  createWorkflowEndpoint,
  getWorkflowDefinitionEndpoint,
  updateWorkflowDefinitionEndpoint,
  layoutWorkflowEndpoint,
  patchWorkflowEndpoint,
  publishWorkflowEndpoint,
  startWorkflowEndpoint,
  getWorkflowInputsEndpoint,
  defineEndpoint({
    method: 'POST', path: '/workflows/events/{id}/complete', operationId: 'completeWorkflowEvent', tags,
    summary: 'Resume a run waiting on an external event', permission: 'workflows.activate',
    params: idParams, body: workflowEventCompleteBody,
    response: z.looseObject({ run_id: z.string(), status: z.string() }),
    cli: { resource: 'events', verb: 'complete', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'GET', path: '/workflows/runs', operationId: 'listWorkflowRuns', tags,
    summary: 'List workflow runs', permission: 'workflows.view_queue',
    description: 'Scoped to the caller (governance): every run with `workflows.view_runs`; with `workflows.view_queue` only runs the caller is involved in (started it, their form submission started it, or they have a task in it) plus every run of workflows they hold an explicit View grant on.',
    query: paginationQuery.extend({
      workflow_id: z.string().optional(),
      version_id: z.string().optional().describe('Only runs of this workflow version'),
      status: csvFilter('Run statuses (running, waiting_for_event, paused, completed, failed, migrated)'),
    }),
    response: listResponse('runs'), listKey: 'runs',
    cli: { resource: 'runs', verb: 'list' },
  }),
  defineEndpoint({
    method: 'GET', path: '/workflows/runs/{id}', operationId: 'getWorkflowRun', tags,
    summary: 'Get a workflow run with its logs and User Tasks', permission: 'workflows.view_queue',
    description: 'A run outside the caller\'s run scope is not found. Scoped to the caller (governance): every run with `workflows.view_runs`; with `workflows.view_queue` only runs the caller is involved in (started it, their form submission started it, or they have a task in it) plus every run of workflows they hold an explicit View grant on.',
    params: idParams,
    response: z.looseObject({
      run: looseObject,
      logs: z.array(looseObject),
      tasks: z.array(looseObject).describe(RUN_TASKS_DESCRIPTION),
    }),
    cli: { resource: 'runs', verb: 'get', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'POST', path: '/workflows/runs/{id}/action', operationId: 'actOnWorkflowRun', tags,
    summary: 'Pause, resume or cancel a run', permission: 'workflows.activate',
    params: idParams, body: workflowRunActionBody,
    response: z.looseObject({ action: z.string() }),
    cli: { resource: 'runs', verb: 'action', positional: ['id'] },
  }),
  defineEndpoint({
    method: 'GET', path: '/workflows/queue', operationId: 'listWorkflowQueue', tags,
    summary: 'List queued workflow jobs', permission: 'workflows.view_queue',
    description: 'Scoped to the caller (governance): every run with `workflows.view_runs`; with `workflows.view_queue` only runs the caller is involved in (started it, their form submission started it, or they have a task in it) plus every run of workflows they hold an explicit View grant on. Queue jobs are in scope through their workflow, their run or the person who queued them.',
    query: paginationQuery.extend({
      workflow_id: z.string().optional(),
      status: csvFilter('Job statuses'),
    }),
    response: listResponse('jobs'), listKey: 'jobs',
    cli: { resource: 'queue', verb: 'list' },
  }),
  defineEndpoint({
    method: 'POST', path: '/workflows/queue/{id}/action', operationId: 'actOnWorkflowJob', tags,
    summary: 'Cancel or retry a queued job', permission: 'workflows.activate',
    params: idParams, body: workflowQueueActionBody,
    response: z.looseObject({ action: z.string() }),
    cli: { resource: 'queue', verb: 'action', positional: ['id'] },
  }),
  deleteWorkflowEndpoint,
  activateWorkflowEndpoint,
  deactivateWorkflowEndpoint,
  listWorkflowVersionsEndpoint,
  getWorkflowVersionEndpoint,
  listWorkflowInstancesEndpoint,
  migrateWorkflowInstancesEndpoint,
]
