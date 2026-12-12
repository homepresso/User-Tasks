import { z } from 'zod'
import { DELEGATION_NOTE_MAX, MAX_DELEGATIONS_PER_PERSON, OOO_MESSAGE_MAX } from '@/lib/tasks/delegation'
import { MAX_RULE_CONDITIONS, QUEUE_FIELDS, QUEUE_OPS } from '@/lib/tasks/queue-rules'
import { idParams } from './common'
import { defineEndpoint } from './registry'

/**
 * Out of office, task delegations and routing rules (lib/services/delegations.ts).
 *
 * A delegation sends the tasks that would come to the delegator to the
 * delegate, while the delegator is out of office (applies out_of_office) or
 * between dates / permanently (applies window). With conditions (the queue
 * rule grammar: workflow, form, priority, source, team…) it is a routing
 * rule; rules with conditions are tried first, then "every task" rules; the
 * first match wins. Never to the run's starter / requester or people task
 * rules exclude, never when the step disallows delegation; chains are followed
 * up to 5 hops and a loop leaves the task with the original person.
 *
 * Yourself by default (user_id / delegator_id omitted). Managers can manage
 * the people below them in the reporting lines; tasks.manage_delegations
 * anyone. Changes for someone else are audited and they are notified.
 */

const tags = ['Out of office']
const WHO = 'Yourself by default; a manager may name someone below them in the reporting lines, and tasks.manage_delegations anyone in the workspace'

const isoDate = z.string().max(40).describe('ISO 8601 date-time (UTC)')

const person = z.looseObject({ id: z.string(), display_name: z.string().nullable(), email: z.string().nullable() })

const condition = z.object({
  field: z.enum(QUEUE_FIELDS).describe('What the condition looks at (the queue rule grammar)'),
  op: z.enum(QUEUE_OPS).describe('Operator (each field allows some)'),
  value: z.unknown().optional().describe('Value: ids (workflow, form, assigned_by, team…), a priority, origins (workflow, manual, form, api…), keywords…'),
})

const delegation = z.looseObject({
  id: z.string(),
  delegator_id: z.string().describe('Whose tasks'),
  delegate_id: z.string().describe('Who gets them'),
  delegator: person,
  delegate: person,
  applies: z.enum(['out_of_office', 'window']),
  starts_at: z.string().nullable(),
  ends_at: z.string().nullable().describe('null = permanent (window) / until out of office is turned off'),
  match: z.enum(['all', 'any']),
  conditions: z.array(z.looseObject({ field: z.string(), op: z.string(), value: z.unknown().optional() })),
  position: z.number().int(),
  include_existing: z.boolean(),
  return_on_end: z.boolean(),
  source: z.string().describe('Who created it: self, manager or admin'),
  note: z.string().nullable(),
  enabled: z.boolean(),
  disabled_reason: z.string().nullable().optional().describe('Why it was switched off automatically (the delegate was deactivated / removed)'),
  disabled_at: z.string().nullable().optional(),
  status: z.enum(['active', 'scheduled', 'waiting_for_out_of_office', 'ended', 'disabled']),
  active: z.boolean().describe('Applies right now'),
  moved_open: z.number().int().describe('Open tasks it moved that are still with the delegate'),
})

const outOfOffice = z.looseObject({
  user: person,
  enabled: z.boolean(),
  active: z.boolean().describe('Out of office right now (enabled and inside its dates)'),
  starts_at: z.string().nullable(),
  ends_at: z.string().nullable(),
  message: z.string().nullable(),
  set_by: person.nullable(),
  delegate: person.nullable().describe('The main delegate: every task while out of office'),
  delegate_delegation_id: z.string().nullable(),
  delegations: z.array(delegation).describe('Every delegation and routing rule of this person, in the order they are tried'),
  delegated_to_me: z.array(delegation).describe('Delegations that send someone else\'s tasks to this person'),
  basis: z.enum(['self', 'manager', 'admin']).describe('How the caller may manage this person'),
  migration_pending: z.boolean().optional(),
})

const delegationFields = {
  delegate_id: z.string().uuid().describe('Who gets the tasks (an active member who can complete tasks, not the delegator)'),
  applies: z.enum(['out_of_office', 'window']).optional().describe('out_of_office (default): while the delegator is out of office; window: between starts_at and ends_at (no ends_at = permanent)'),
  starts_at: isoDate.nullable().optional(),
  ends_at: isoDate.nullable().optional(),
  match: z.enum(['all', 'any']).optional().describe('All conditions (default) or any one'),
  conditions: z.array(condition).max(MAX_RULE_CONDITIONS).optional().describe('[] or absent: every task (the fallback); else a routing rule, e.g. [{"field":"workflow","op":"is","value":["<workflow id>"]}]'),
  position: z.number().int().min(0).max(10_000).optional().describe('Order among this person\'s rules (lower first); rules with conditions always come before "every task" rules'),
  include_existing: z.boolean().optional().describe('Move the delegator\'s matching open tasks too when it starts (default true)'),
  return_on_end: z.boolean().optional().describe('Give back the moved tasks the delegate has not touched when it ends (default true)'),
  note: z.string().max(DELEGATION_NOTE_MAX).nullable().optional(),
  enabled: z.boolean().optional(),
}

export const getOutOfOfficeEndpoint = defineEndpoint({
  method: 'GET', path: '/out-of-office', operationId: 'getOutOfOffice', tags,
  summary: 'Get a person\'s out of office, delegate and routing rules',
  description: `${WHO}. Also lists delegations that send someone else's tasks to them.`,
  permission: null,
  query: z.object({ user_id: z.string().uuid().optional().describe('The person (default: you)') }),
  response: z.looseObject({ out_of_office: outOfOffice }),
  cli: { resource: 'out-of-office', verb: 'get' },
})

export const setOutOfOfficeEndpoint = defineEndpoint({
  method: 'PUT', path: '/out-of-office', operationId: 'setOutOfOffice', tags,
  summary: 'Turn out of office on or off and configure it',
  description: `${WHO}. Dates are optional (no starts_at: from now; no ends_at: until turned off). delegate_id sets the main delegate (every task while out of office; null removes it; absent leaves it). Turning it on moves open tasks to the delegate right away (up to 200; the rest within 5 minutes); turning it off gives back the untouched ones. Audited; someone else's change notifies them.`,
  permission: null,
  body: z.object({
    user_id: z.string().uuid().optional().describe('The person (default: you)'),
    enabled: z.boolean(),
    starts_at: isoDate.nullable().optional(),
    ends_at: isoDate.nullable().optional(),
    message: z.string().max(OOO_MESSAGE_MAX).nullable().optional().describe('Shown to others (assignee pickers, their task list)'),
    delegate_id: z.string().uuid().nullable().optional().describe('Main delegate; null removes it'),
    include_existing: z.boolean().optional().describe('With delegate_id: move open tasks too (default true)'),
    return_on_end: z.boolean().optional().describe('With delegate_id: give back untouched tasks when it ends (default true)'),
  }),
  response: z.looseObject({ out_of_office: outOfOffice, sync: z.looseObject({ moved: z.number().int(), returned: z.number().int(), kept: z.number().int(), more: z.boolean() }).nullable() }),
  cli: { resource: 'out-of-office', verb: 'set' },
})

export const clearOutOfOfficeEndpoint = defineEndpoint({
  method: 'DELETE', path: '/out-of-office', operationId: 'clearOutOfOffice', tags,
  summary: 'Turn out of office off',
  description: `${WHO}. Keeps the message and delegates for next time; untouched moved tasks go back.`,
  permission: null,
  query: z.object({ user_id: z.string().uuid().optional().describe('The person (default: you)') }),
  response: z.looseObject({ out_of_office: outOfOffice }),
  cli: { resource: 'out-of-office', verb: 'off' },
})

export const awayStatusEndpoint = defineEndpoint({
  method: 'GET', path: '/out-of-office/away', operationId: 'getAwayStatus', tags,
  summary: 'Which of some people are out of office now (and who gets their tasks)',
  description: 'Any member. For assignee pickers: "away until 12 Dec; tasks go to …". People not away are absent from the result.',
  permission: null,
  query: z.object({ user_ids: z.string().max(8000).describe('Comma-separated user ids (at most 200)') }),
  response: z.looseObject({ away: z.record(z.string(), z.looseObject({ until: z.string().nullable(), message: z.string().nullable(), delegate: person.nullable() })) }),
  cli: { resource: 'out-of-office', verb: 'away' },
})

export const listDelegationsEndpoint = defineEndpoint({
  method: 'GET', path: '/delegations', operationId: 'listDelegations', tags,
  summary: 'List delegations and routing rules',
  description: 'Yours (as delegator or delegate); a manager also sees their reports\' and tasks.manage_delegations everyone\'s. In the order they are tried per person.',
  permission: null,
  query: z.object({
    delegator_id: z.string().uuid().optional().describe('Only this person\'s (you, a report, or anyone with tasks.manage_delegations)'),
    delegate_id: z.string().uuid().optional().describe('Only those sending tasks to this person'),
    active: z.enum(['true', 'false']).optional().describe('Only those applying now (true) / not (false)'),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  response: z.looseObject({ delegations: z.array(delegation), total: z.number().int() }),
  listKey: 'delegations',
  cli: { resource: 'delegations', verb: 'list' },
})

export const createDelegationEndpoint = defineEndpoint({
  method: 'POST', path: '/delegations', operationId: 'createDelegation', tags,
  summary: 'Create a delegation or routing rule',
  description: `${WHO} (delegator_id). At most ${MAX_DELEGATIONS_PER_PERSON} per person. When it applies now, matching open tasks move right away (include_existing). Audited; the delegate (and the delegator, when someone else creates it) is notified.`,
  permission: null,
  body: z.object({ delegator_id: z.string().uuid().optional().describe('Whose tasks (default: you)'), ...delegationFields }),
  response: z.looseObject({ delegation }),
  successStatus: 201,
  cli: { resource: 'delegations', verb: 'create' },
})

export const getDelegationEndpoint = defineEndpoint({
  method: 'GET', path: '/delegations/{id}', operationId: 'getDelegation', tags,
  summary: 'Get a delegation',
  description: 'Its delegator, delegate, a manager of the delegator, or tasks.manage_delegations.',
  permission: null,
  params: idParams,
  response: z.looseObject({ delegation }),
  cli: { resource: 'delegations', verb: 'get', positional: ['id'] },
})

export const updateDelegationEndpoint = defineEndpoint({
  method: 'PATCH', path: '/delegations/{id}', operationId: 'updateDelegation', tags,
  summary: 'Change a delegation (send only what changes)',
  description: 'The delegator, a manager of theirs, or tasks.manage_delegations. A change to who, when or which tasks while it applies gives back the untouched moved tasks and starts again with the new settings. Audited.',
  permission: null,
  params: idParams,
  body: z.object({ ...delegationFields, delegate_id: delegationFields.delegate_id.optional() }),
  roundTrip: { unwrap: 'delegation' },
  response: z.looseObject({ delegation }),
  cli: { resource: 'delegations', verb: 'update', positional: ['id'] },
})

export const deleteDelegationEndpoint = defineEndpoint({
  method: 'DELETE', path: '/delegations/{id}', operationId: 'deleteDelegation', tags,
  summary: 'Delete a delegation',
  description: 'The delegator, a manager of theirs, or tasks.manage_delegations. Untouched moved tasks go back when return_on_end. Audited.',
  permission: null,
  params: idParams,
  response: z.looseObject({ deleted: z.literal(true), id: z.string(), returned: z.number().int(), kept: z.number().int() }),
  cli: { resource: 'delegations', verb: 'delete', positional: ['id'] },
})

export const reorderDelegationsEndpoint = defineEndpoint({
  method: 'POST', path: '/delegations/reorder', operationId: 'reorderDelegations', tags,
  summary: 'Reorder a person\'s routing rules',
  description: `${WHO}. ids in the order they are tried (rules with conditions still go before "every task" rules).`,
  permission: null,
  body: z.object({ user_id: z.string().uuid().optional(), ids: z.array(z.string().uuid()).min(1).max(MAX_DELEGATIONS_PER_PERSON) }),
  response: z.looseObject({ delegations: z.array(delegation) }),
  cli: { resource: 'delegations', verb: 'reorder' },
})

export const delegationEndpoints = [
  getOutOfOfficeEndpoint, setOutOfOfficeEndpoint, clearOutOfOfficeEndpoint, awayStatusEndpoint,
  listDelegationsEndpoint, createDelegationEndpoint, reorderDelegationsEndpoint, getDelegationEndpoint, updateDelegationEndpoint, deleteDelegationEndpoint,
]
