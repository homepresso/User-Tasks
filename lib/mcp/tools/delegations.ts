import { z } from 'zod'
import type { McpContext, McpToolServer } from '../server'
import { mcpErr, mcpOk } from '../server'
import { fromMcpContext } from '@/lib/services/context'
import * as delegations from '@/lib/services/delegations'
import { DELEGATION_NOTE_MAX, OOO_MESSAGE_MAX } from '@/lib/tasks/delegation'
import { MAX_RULE_CONDITIONS, QUEUE_FIELDS, QUEUE_OPS } from '@/lib/tasks/queue-rules'
import { messageOf } from './_util'

/*
 * Out of office, task delegations and routing rules: thin wrappers over
 * lib/services/delegations (who may change what, audit and notifications
 * are there). The agent acts with the person's own rights: themselves, the
 * people below them in the reporting lines, or anyone with
 * tasks.manage_delegations.
 */

async function run(fn: () => Promise<unknown>) {
  try {
    return mcpOk(await fn())
  } catch (error) {
    return mcpErr(messageOf(error, 'Request failed'))
  }
}

const WHO = 'Yourself by default; a manager may name someone below them in the reporting lines, and tasks.manage_delegations anyone.'
const isoDate = z.string().max(40).describe('ISO 8601 date-time')
const condition = z.object({
  field: z.enum(QUEUE_FIELDS),
  op: z.enum(QUEUE_OPS),
  value: z.unknown().optional(),
})
const fields = {
  applies: z.enum(['out_of_office', 'window']).optional().describe('out_of_office (default): while the delegator is out of office; window: between starts_at and ends_at (no ends_at = permanent)'),
  starts_at: isoDate.nullable().optional(),
  ends_at: isoDate.nullable().optional(),
  match: z.enum(['all', 'any']).optional(),
  conditions: z.array(condition).max(MAX_RULE_CONDITIONS).optional().describe('Routing rule conditions (queue rule grammar), e.g. [{"field":"workflow","op":"is","value":["<workflow id>"]}]; [] = every task'),
  position: z.number().int().min(0).max(10_000).optional(),
  include_existing: z.boolean().optional().describe('Move matching open tasks when it starts (default true)'),
  return_on_end: z.boolean().optional().describe('Give back untouched moved tasks when it ends (default true)'),
  note: z.string().max(DELEGATION_NOTE_MAX).nullable().optional(),
  enabled: z.boolean().optional(),
}

export function registerDelegationTools(server: McpToolServer, ctx: McpContext) {
  const svc = () => fromMcpContext(ctx)

  server.tool('out_of_office_get', `Get a person's out of office (on/off, dates, message), main delegate and routing rules, plus delegations that send others' tasks to them. ${WHO}`, {
    user_id: z.string().uuid().optional().describe('The person (default: you)'),
  }, async (args) => run(async () => ({ out_of_office: await delegations.getOutOfOffice(svc(), { user_id: args.user_id ?? null }) })))

  server.tool('out_of_office_set', `Turn out of office on or off and configure it: dates (none = from now / until turned off), a message shown to others, and the main delegate who gets every task meanwhile (delegate_id; null removes). Turning it on moves open tasks to the delegate; turning it off returns the untouched ones. ${WHO} Audited; the person is notified when someone else changes it.`, {
    user_id: z.string().uuid().optional(),
    enabled: z.boolean(),
    starts_at: isoDate.nullable().optional(),
    ends_at: isoDate.nullable().optional(),
    message: z.string().max(OOO_MESSAGE_MAX).nullable().optional(),
    delegate_id: z.string().uuid().nullable().optional(),
    include_existing: z.boolean().optional(),
    return_on_end: z.boolean().optional(),
  }, async (args) => run(async () => {
    const { sync, ...view } = await delegations.setOutOfOffice(svc(), args)
    return { out_of_office: view, sync }
  }))

  server.tool('out_of_office_clear', `Turn out of office off (keeps the message and delegates for next time; untouched moved tasks go back). ${WHO}`, {
    user_id: z.string().uuid().optional(),
  }, async (args) => run(async () => {
    const { sync: _sync, ...view } = await delegations.clearOutOfOffice(svc(), { user_id: args.user_id ?? null })
    void _sync
    return { out_of_office: view }
  }))

  server.tool('out_of_office_away', 'Which of some people are out of office now, until when, their message and who gets their tasks (people not away are absent). Any member.', {
    user_ids: z.array(z.string().uuid()).min(1).max(200),
  }, async (args) => run(async () => ({ away: await delegations.awayStatus(svc(), args.user_ids) })))

  server.tool('delegations_list', 'List delegations and routing rules: yours (as delegator or delegate); a manager also sees their reports\', tasks.manage_delegations everyone\'s. Each with status (active, scheduled, waiting_for_out_of_office, ended, disabled).', {
    delegator_id: z.string().uuid().optional(),
    delegate_id: z.string().uuid().optional(),
    active: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }, async (args) => run(async () => delegations.listDelegations(svc(), { delegator_id: args.delegator_id ?? null, delegate_id: args.delegate_id ?? null, active: args.active ?? null, limit: args.limit ?? null })))

  server.tool('delegations_get', 'Get one delegation (its delegator, delegate, a manager of the delegator, or tasks.manage_delegations).', {
    id: z.string().uuid(),
  }, async (args) => run(async () => ({ delegation: await delegations.getDelegation(svc(), args.id) })))

  server.tool('delegations_create', `Create a delegation ("send my tasks to Y") or a routing rule ("tasks from workflow X go to Y": conditions). Rules with conditions are tried first, then every-task rules; the first match wins. Never to the run's starter / requester or people task rules exclude, never when the step disallows delegation; chains up to 5 hops, a loop stays with the original. ${WHO} Audited; the delegate is notified.`, {
    delegator_id: z.string().uuid().optional().describe('Whose tasks (default: you)'),
    delegate_id: z.string().uuid().describe('Who gets them'),
    ...fields,
  }, async (args) => run(async () => ({ delegation: await delegations.createDelegation(svc(), args) })))

  server.tool('delegations_update', 'Change a delegation; send only what changes. A change to who, when or which tasks while it applies returns the untouched moved tasks and starts again. Audited.', {
    id: z.string().uuid(),
    delegate_id: z.string().uuid().optional(),
    ...fields,
  }, async (args) => run(async () => {
    const { id, ...patch } = args
    return { delegation: await delegations.updateDelegation(svc(), id, patch) }
  }))

  server.tool('delegations_delete', 'Delete a delegation; its untouched moved tasks go back (return_on_end). Audited.', {
    id: z.string().uuid(),
  }, async (args) => run(async () => delegations.deleteDelegation(svc(), args.id)))

  server.tool('delegations_reorder', `Set the order a person's routing rules are tried in (ids, first first). ${WHO}`, {
    user_id: z.string().uuid().optional(),
    ids: z.array(z.string().uuid()).min(1).max(50),
  }, async (args) => run(async () => delegations.reorderDelegations(svc(), args)))
}
