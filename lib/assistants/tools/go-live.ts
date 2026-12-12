/**
 * "Not live yet" tools: what is left after a build before people can use it,
 * each behind its own confirmation card and the person's own permissions.
 *
 *  - workflows_publish: publish the draft and turn the workflow on, through
 *    the publish gate (validateWorkflow + the integrity check refuse it in
 *    the service too); refused before the card while a step has errors or
 *    a blocking integrity problem. Needs workflows.activate.
 *  - forms_access_grant: let teams / roles / people open and submit a form
 *    (View + Submit grants through object_permissions_set, audited on the
 *    form). Needs team.change_roles, like the Access tab.
 *  - agents_activate: turn on an agent (Run agent steps fail while it is
 *    off). Needs what agents_update needs.
 *  - workflows_test_run / forms_test_submission: read-only checks — a
 *    sandboxed test run of a workflow's draft (nothing sent or written) and a
 *    dry run of a submission against the saved form (nothing stored).
 *
 * Cards that make something live carry a signed ticket bound to exactly
 * what they showed (lib/assistants/tools/workflow-run.ts): a draft changed
 * after the card is refused, not published.
 */
import { createHash } from 'node:crypto'
import type { AssistantToolDef } from '../engine'
import type { ServiceContext } from '@/lib/services/context'
import { holdsPermission } from '@/lib/permissions'
import { requiredToolPermission } from '@/lib/mcp/authz'
import { canonicalJson } from '@/lib/workflow-initiator'
import { issueTicket, ticketMatches, TICKET_REFUSED } from './workflow-run'
import { agentTestRun, dryRunFormSubmission, type AgentTestInput } from '@/lib/services/workflow-agent-test'
import { formatWiringWarning, type WiringWarning } from '@/lib/workflow-wiring'

/* eslint-disable @typescript-eslint/no-explicit-any -- tool payloads are JSON */

export interface GoLiveDeps {
  /** MCP tools as the person. */
  call: (name: string, args: Record<string, any>) => Promise<any>
  permissions: ReadonlySet<string>
  /** The person's service context (test runs, tickets); absent: those tools are not offered. */
  svc?: ServiceContext
  /** Test seams. */
  testRun?: typeof agentTestRun
  trySubmit?: typeof dryRunFormSubmission
}

const sha = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex')
const holds = (deps: GoLiveDeps, tool: string) => { const p = requiredToolPermission(tool); return Boolean(p) && holdsPermission(deps.permissions, p!) }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const TRIGGER_TEXT: Record<string, string> = {
  form_submitted: 'every time its form is submitted', schedule: 'on its schedule', data_table_event: 'when rows of its table change', manual: 'when someone runs it',
  webhook_received: 'when its webhook is called', middleware_received: 'when its endpoint is called',
}

/** The publish card's facts: the saved draft, its gate problems and its warnings. */
async function publishFacts(deps: GoLiveDeps, workflowId: string) {
  const [wf, check] = await Promise.all([deps.call('workflows_get_definition', { workflow_id: workflowId }), deps.call('workflows_validate', { workflow_id: workflowId })])
  if (wf?.error) throw new Error(`Can't find that workflow: ${wf.error}`)
  const def = wf?.definition ?? wf
  const warnings: WiringWarning[] = Array.isArray(check?.warnings) ? check.warnings : []
  const blocking = [
    ...(Array.isArray(check?.node_errors) ? check.node_errors.flatMap((e: any) => (e?.errors ?? []).map((m: string) => `${e.nodeLabel ?? e.nodeId}: ${m}`)) : []),
    ...warnings.filter((w) => w.severity === 'error').map(formatWiringWarning),
  ]
  return { def, warnings, blocking, action: sha({ tool: 'workflows_publish', id: workflowId, nodes: def?.nodes, edges: def?.edges, trigger: def?.trigger_type, config: def?.trigger_config }) }
}

export function goLiveTools(deps: GoLiveDeps): AssistantToolDef[] {
  const tools: AssistantToolDef[] = []
  const ticketDeps = deps.svc ? { ctx: deps.svc, db: deps.svc.supabase as any } : null

  if (ticketDeps && holds(deps, 'workflows_publish')) {
    tools.push({
      name: 'workflows_publish',
      requires: { anyOf: [requiredToolPermission('workflows_publish') ?? 'workflows.activate'] },
      description: 'Make a workflow live: publish its draft and turn it on (the person confirms on a card). Refused while a step has errors or a BLOCKING problem — fix those first. Use after a build when the person wants it live (the build report\'s "Not live yet").',
      parameters: { type: 'object', properties: { workflow_id: { type: 'string' }, notes: { type: 'string', description: 'Publish notes' } }, required: ['workflow_id'] },
      mode: 'write',
      label: () => 'Publishing the workflow',
      confirm: async (args, cenv) => {
        const f = await publishFacts(deps, String(args.workflow_id ?? ''))
        if (f.blocking.length) throw new Error(`This workflow can't be published until these are fixed (the editor and the service refuse it too):\n- ${f.blocking.slice(0, 10).join('\n- ')}`)
        const testing = f.warnings.filter((w) => w.kind === 'assigned_for_testing').map((w) => w.node_label)
        return {
          title: `Publish and turn on “${String(f.def?.name ?? 'workflow')}”`,
          lines: [
            'Publishes the draft as a new version and turns the workflow on',
            `From now on it runs ${TRIGGER_TEXT[String(f.def?.trigger_type)] ?? `on its trigger (${f.def?.trigger_type})`}: real tasks, emails and data changes`,
          ],
          warnings: [
            ...(testing.length ? [`Still assigned to you for testing: ${testing.join(', ')} — change the assignee first unless you want those tasks`] : []),
            ...f.warnings.filter((w) => w.severity !== 'info').slice(0, 6).map(formatWiringWarning),
          ],
          confirm_label: 'Publish',
          ticket: issueTicket(ticketDeps, cenv?.toolCallId, f.action),
        }
      },
      run: async (args, env) => {
        const f = await publishFacts(deps, String(args.workflow_id ?? ''))
        if (!ticketMatches(ticketDeps, env, f.action)) return { result: { error: TICKET_REFUSED }, ok: false }
        const res = await deps.call('workflows_publish', { workflow_id: args.workflow_id, notes: args.notes ?? 'Published by the Agent' })
        if (res?.error) return { result: res, ok: false }
        env.emit({ type: 'changed', kind: 'workflow_published', id: String(args.workflow_id), title: String(f.def?.name ?? 'Workflow'), href: `/automations/${String(args.workflow_id)}`, action: 'updated' })
        return { result: { ...res, note: 'The workflow is live.' } }
      },
    })
  }

  if (ticketDeps && holds(deps, 'object_permissions_set')) {
    const grantees = (args: Record<string, any>) => (Array.isArray(args.grantees) ? args.grantees : []).map((g: any) => ({ type: String(g?.type ?? ''), id: String(g?.id ?? '') })).filter((g: any) => ['team', 'role', 'user'].includes(g.type) && g.id)
    tools.push({
      name: 'forms_access_grant',
      requires: { anyOf: [requiredToolPermission('object_permissions_set') ?? 'team.change_roles'] },
      description: 'Let teams, roles or people open and submit a form (View + Submit; it shows in their Forms menu when the form is listed there). The person confirms on a card; needs Manage roles. Look ids up first (teams_list / roles_list / users_list).',
      parameters: {
        type: 'object',
        properties: {
          form_id: { type: 'string' },
          grantees: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['team', 'role', 'user'] }, id: { type: 'string' } }, required: ['type', 'id'] } },
        },
        required: ['form_id', 'grantees'],
      },
      mode: 'write',
      label: () => 'Granting form access',
      confirm: async (args, cenv) => {
        const list = grantees(args)
        if (!list.length) throw new Error('Name who gets access: grantees [{ type: "team" | "role" | "user", id }]')
        const bad = list.filter((g: any) => !UUID.test(g.id))
        if (bad.length) throw new Error(`Not ids: ${bad.map((g: any) => g.id).join(', ')} — look them up with teams_list / roles_list / users_list`)
        const res = await deps.call('forms_get', { form_id: args.form_id })
        const form = res?.form ?? res
        if (!form || res?.error) throw new Error(`Can't find that form: ${res?.error ?? 'not found'}`)
        const names = await Promise.all(list.map(async (g: any) => {
          const r = g.type === 'team' ? await deps.call('teams_get', { team_id: g.id }) : g.type === 'role' ? await deps.call('roles_get', { role_id: g.id }) : null
          const n = r?.team?.name ?? r?.role?.name ?? r?.name
          return `${g.type === 'team' ? 'Team' : g.type === 'role' ? 'Role' : 'Person'} ${n ?? g.id}`
        }))
        return {
          title: `Give access to “${String(form.name)}”`,
          lines: [`Can open and submit it: ${names.join(', ')}`, form.available_in_menu ? 'It shows in their Forms menu' : 'It is not listed in the Forms menu: they open it from its link or an app'],
          warnings: [],
          confirm_label: 'Give access',
          ticket: issueTicket(ticketDeps, cenv?.toolCallId, sha({ tool: 'forms_access_grant', form: args.form_id, list })),
        }
      },
      run: async (args, env) => {
        const list = grantees(args)
        if (!ticketMatches(ticketDeps, env, sha({ tool: 'forms_access_grant', form: args.form_id, list }))) return { result: { error: TICKET_REFUSED }, ok: false }
        const results = []
        for (const g of list) {
          const res = await deps.call('object_permissions_set', { object_type: 'form', object_id: args.form_id, [`${g.type}_id`]: g.id, can_view: true, can_execute: true })
          results.push({ ...g, ok: !res?.error, ...(res?.error ? { error: res.error } : {}) })
        }
        return { result: { granted: results.filter((r) => r.ok).length, results }, ok: results.every((r) => r.ok) }
      },
    })
  }

  if (ticketDeps && holds(deps, 'agents_update')) {
    tools.push({
      name: 'agents_activate',
      requires: { anyOf: [requiredToolPermission('agents_update') ?? 'agents.edit'] },
      description: 'Turn on an agent so workflows\' Run agent steps can use it (the person confirms; test it in the playground first).',
      parameters: { type: 'object', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] },
      mode: 'write',
      label: () => 'Turning the agent on',
      confirm: async (args, cenv) => {
        const res = await deps.call('agents_get', { agent_id: args.agent_id })
        const agent = res?.agent ?? res
        if (!agent || res?.error) throw new Error(`Can't find that agent: ${res?.error ?? 'not found'}`)
        if (agent.is_active) throw new Error('That agent is already on')
        const tools = (Array.isArray(agent.tools) ? agent.tools : []).map((t: any) => String(t?.name ?? t))
        return {
          title: `Turn on agent “${String(agent.name)}”`,
          lines: ['Workflows\' Run agent steps can use it from now on', ...(tools.length ? [`Its tools: ${tools.slice(0, 10).join(', ')}`] : [])],
          warnings: [],
          confirm_label: 'Turn on',
          ticket: issueTicket(ticketDeps, cenv?.toolCallId, sha({ tool: 'agents_activate', id: args.agent_id, version: agent.version ?? null })),
        }
      },
      run: async (args, env) => {
        const res0 = await deps.call('agents_get', { agent_id: args.agent_id })
        const agent = res0?.agent ?? res0
        if (!ticketMatches(ticketDeps, env, sha({ tool: 'agents_activate', id: args.agent_id, version: agent?.version ?? null }))) return { result: { error: TICKET_REFUSED }, ok: false }
        const res = await deps.call('agents_update', { agent_id: args.agent_id, is_active: true })
        if (res?.error) return { result: res, ok: false }
        env.emit({ type: 'changed', kind: 'agent', id: String(args.agent_id), title: String(agent?.name ?? 'Agent'), href: `/agents/${String(args.agent_id)}`, action: 'updated' })
        return { result: { activated: true, agent_id: args.agent_id } }
      },
    })
  }

  if (deps.svc && holdsPermission(deps.permissions, 'workflows.edit')) {
    const svc = deps.svc
    tools.push({
      name: 'workflows_test_run',
      requires: { anyOf: ['workflows.edit'], grant: 'workflow' },
      description: 'Test a workflow\'s draft in a SANDBOX: steps that would send email, write rows, call APIs, run agents or sub-workflows are simulated (nothing leaves the run); User Tasks are answered with the outcome you pick (default: the first). Returns the steps reached, the path, errors, warnings and the variables. values: sample form values (default: generated from the form). Run one test per path you want to check.',
      parameters: {
        type: 'object',
        properties: {
          workflow_id: { type: 'string' },
          values: { type: 'object', description: 'Start form / trigger form values (default: sample values)' },
          variables: { type: 'object', description: 'Run inputs (manual / start-form workflows)' },
          outcomes: { type: 'object', description: 'Outcome per User Task, by step id or label, e.g. { "Manager approval": "Decline" }' },
        },
        required: ['workflow_id'],
      },
      mode: 'read',
      label: () => 'Test-running the workflow (sandbox)',
      maxResultChars: 12_000,
      run: async (args) => {
        try {
          return { result: await (deps.testRun ?? agentTestRun)(svc, String(args.workflow_id ?? ''), { values: args.values ?? null, variables: args.variables ?? null, outcomes: args.outcomes ?? null } as AgentTestInput) }
        } catch (error) {
          return { result: { error: (error as Error).message, ...((error as any)?.details?.fields ? { fields: (error as any).details.fields } : {}) }, ok: false }
        }
      },
    })
  }

  if (deps.svc) {
    const svc = deps.svc
    tools.push({
      name: 'forms_test_submission',
      requires: { anyOf: ['forms.edit'], grant: 'form' },
      description: 'Dry-run a submission against a SAVED form: the values are checked as a real submit would check them (required fields, validation, rules); nothing is stored and nothing is triggered. values default to generated sample values.',
      parameters: { type: 'object', properties: { form_id: { type: 'string' }, values: { type: 'object' } }, required: ['form_id'] },
      mode: 'read',
      label: () => 'Trying a test submission',
      run: async (args) => {
        try {
          return { result: await (deps.trySubmit ?? dryRunFormSubmission)(svc, String(args.form_id ?? ''), args.values ?? null) }
        } catch (error) {
          return { result: { error: (error as Error).message }, ok: false }
        }
      },
    })
  }
  return tools
}
