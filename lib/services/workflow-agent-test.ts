/**
 * Sandboxed test runs for the Agent (and the build report): run a workflow's
 * DRAFT with sample inputs and read back what happened — the steps reached,
 * the path taken at each User Task, errors, warnings and the variables at
 * the end — without touching anything outside the run.
 *
 * Designer test runs (test: true) already create no tasks (a User Task
 * pauses with a test prompt) and skip server events, but they DO send
 * emails, write rows, call APIs and start sub-workflows. An Agent test run
 * is started `via: 'agent_test'`, which the engine runs in a sandbox
 * (lib/workflow-engine.ts SANDBOX_RUN_TYPES): only logic, data shaping,
 * reads and decision tables run for real; every other step is simulated
 * (recorded as `simulated`, nothing sent or written). Each paused User Task
 * is answered with the outcome asked for (default: the first), so one test
 * walks one path; several tests walk several.
 *
 * Needs what the designer's Test needs: workflows.edit (or an Edit grant).
 * Also: a dry run of a form submission against the saved form (values
 * checked as a real submit would; nothing stored, nothing triggered).
 */

import { requireDesignAccess } from './design-access'
import { ServiceError, type ServiceContext } from './context'
import { requireObjectAccess } from './object-access'
import { dbError, serviceRoleClient } from './_shared'
import { cancelWaitingTestRuns } from '@/lib/workflow-test-runs'
import { prepareTestStart } from './workflow-start-form'
import { planTestSubmission } from './form-submissions'
import { resumeRun, startRun, type RunOutcome } from '@/lib/processing/dispatch'
import { normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { readNodeForm } from '@/lib/forms/definition'

/* eslint-disable @typescript-eslint/no-explicit-any -- run results are JSON */

/** User Tasks answered per test (a loop of approvals stops here). */
export const MAX_TEST_PAUSES = 8

export interface AgentTestInput {
  /** Values for the start form / form trigger (default: sample values from the form). */
  values?: Record<string, unknown> | null
  /** Run inputs for a manual / start-form workflow. */
  variables?: Record<string, unknown> | null
  /** The outcome to choose at each User Task, by step id or label (default: its first outcome). */
  outcomes?: Record<string, string> | null
}

export interface AgentTestReport {
  run_id: string | null
  status: string
  /** Steps in the order they ran, with their result. */
  steps: Array<{ id: string; label: string; type: string; status: string; simulated?: boolean; error?: string; output?: unknown }>
  /** The outcome chosen at each User Task. */
  path: Array<{ step: string; outcome: string }>
  errors: string[]
  warnings: string[]
  /** Steps that would have reached outside the run (email, rows, APIs…) and were simulated. */
  simulated: string[]
  /** Steps never reached on this path. */
  not_reached: string[]
  /** The run's variables where it stopped waiting (values shortened; empty when it finished). */
  variables: Record<string, unknown>
  /** The sample values the test started with (when generated). */
  sample_values?: Record<string, unknown>
}

/** A plausible value for a field (USD amounts, ISO dates, the first option). */
export function sampleValue(field: TaskFieldDef): unknown {
  const opts = Array.isArray((field as any).options) ? (field as any).options.map((o: any) => (typeof o === 'object' ? (o?.value ?? o?.label) : o)) : []
  switch (field.type) {
    case 'number': return 3
    case 'currency': return 125.5
    case 'email': return 'test.person@example.com'
    case 'phone': return '+1 555 0100'
    case 'url': return 'https://example.com'
    case 'date': return new Date().toISOString().slice(0, 10)
    case 'datetime': return new Date().toISOString()
    case 'boolean': return true
    case 'choice': return opts[0] ?? 'Option 1'
    case 'multi_choice': return opts.slice(0, 1)
    case 'textarea': case 'rich_text': return `Sample ${field.label ?? field.key}`
    case 'list': {
      const cols = (field as any).list?.columns ?? []
      const row: Record<string, unknown> = {}
      for (const c of cols) if (c.type !== 'lookup') row[c.key] = c.type === 'number' || c.type === 'currency' ? 42 : c.type === 'date' ? new Date().toISOString().slice(0, 10) : c.type === 'choice' || c.type === 'select' ? (c.options?.[0] ?? 'Other') : `Sample ${c.label ?? c.key}`
      return cols.length ? [row] : []
    }
    case 'text': return `Sample ${field.label ?? field.key}`
    default: return undefined
  }
}

/** Sample values for a form's fields (required ones always; display / file / person fields left out). */
export function sampleValues(rawFields: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of normalizeTaskFields(Array.isArray(rawFields) ? rawFields : []) as TaskFieldDef[]) {
    if (f.read_only) continue
    const v = sampleValue(f)
    if (v !== undefined) out[f.key] = v
  }
  return out
}

/** Thrown when a sample can't be made: a required lookup reads a table with no rows yet. */
export class SampleDataMissing extends Error {
  constructor(public tables: string[]) {
    super(`No sample possible yet: ${tables.map((t) => `“${t}”`).join(', ')} ${tables.length === 1 ? 'has' : 'have'} no rows, so a required lookup can offer nothing — add rows, then test`)
  }
}

/**
 * Lookup values a real submission would pick: the first row of each lookup's
 * table (its value column, or the row id). A required lookup on an empty
 * table: SampleDataMissing (a made-up value would be refused, rightly).
 */
export async function withSampleLookups(ctx: ServiceContext, rawFields: unknown, values: Record<string, unknown>): Promise<Record<string, unknown>> {
  const db = await serviceRoleClient(ctx)
  const fields = normalizeTaskFields(Array.isArray(rawFields) ? rawFields : []) as TaskFieldDef[]
  const first = new Map<string, { name: string; row: any | null }>()
  const pick = async (lookup: any): Promise<{ value: unknown; empty: string | null }> => {
    const tableId = String(lookup?.table_id ?? '')
    if ((lookup?.source ?? 'table') !== 'table' || !tableId) return { value: undefined, empty: null }
    if (!first.has(tableId)) {
      // Object grants: the sample is a real row — the designer testing needs View on a restricted table.
      await requireObjectAccess(ctx, 'data_table', tableId, 'view')
      const [{ data: table }, { data: rows }] = await Promise.all([
        (db as any).from('custom_tables').select('name').eq('id', tableId).eq('tenant_id', ctx.tenantId).maybeSingle(),
        (db as any).from('custom_table_rows').select('id, data').eq('table_id', tableId).eq('tenant_id', ctx.tenantId).order('created_at', { ascending: true }).limit(1),
      ])
      first.set(tableId, { name: String(table?.name ?? tableId), row: rows?.[0] ?? null })
    }
    const hit = first.get(tableId)!
    if (!hit.row) return { value: undefined, empty: hit.name }
    const column = lookup.value_column && lookup.value_column !== 'row_id' ? lookup.value_column : null
    return { value: column ? hit.row.data?.[column] : hit.row.id, empty: null }
  }
  const out = { ...values }
  const missing = new Set<string>()
  for (const f of fields) {
    if (f.read_only) continue
    if (f.type === 'lookup' && out[f.key] === undefined) {
      const r = await pick(f.lookup)
      if (r.value !== undefined) out[f.key] = r.value
      else if (r.empty && f.required) missing.add(r.empty)
    }
    if (f.type === 'list' && Array.isArray(out[f.key])) {
      for (const c of ((f as any).list?.columns ?? []).filter((c: any) => c.type === 'lookup')) {
        const r = await pick(c.lookup)
        for (const row of out[f.key] as Array<Record<string, unknown>>) if (r.value !== undefined) row[c.key] = r.value
        if (r.value === undefined && r.empty && c.required) missing.add(r.empty)
      }
    }
  }
  if (missing.size) throw new SampleDataMissing([...missing])
  return out
}

const short = (v: unknown): unknown => {
  if (typeof v === 'string') return v.length > 200 ? `${v.slice(0, 200)}…` : v
  if (Array.isArray(v)) return v.length > 5 ? [...v.slice(0, 5).map(short), `…${v.length - 5} more`] : v.map(short)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 20).map(([k, x]) => [k, short(x)]))
  return v
}

async function loadDraft(ctx: ServiceContext, workflowId: string) {
  const { data, error } = await (ctx.supabase as any).from('workflows').select('id, name, trigger_type, nodes, edges, tenant_id').eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workflow not found')
  return data
}

/** Run one sandboxed test of the workflow's draft and report what happened. */
export async function agentTestRun(ctx: ServiceContext, workflowId: string, input: AgentTestInput = {}, deps: { start?: typeof startRun; resume?: typeof resumeRun } = {}): Promise<AgentTestReport> {
  await requireDesignAccess(ctx, 'workflow', workflowId)
  const wf = await loadDraft(ctx, workflowId)
  const nodes: any[] = Array.isArray(wf.nodes) ? wf.nodes : []
  const byId = new Map(nodes.map((n) => [String(n.id), n]))
  const trigger = nodes.find((n) => n?.type === 'form_submitted')
  let sample: Record<string, unknown> | undefined
  let values = input.values ?? null
  if (trigger && !values) {
    const formId = String(trigger.config?.form_id ?? '')
    const { data: form } = formId ? await (ctx.supabase as any).from('forms').select('fields').eq('id', formId).eq('tenant_id', ctx.tenantId).maybeSingle() : { data: null }
    const formFields = form?.fields ?? trigger.config?.fields ?? []
    values = sample = await withSampleLookups(ctx, formFields, sampleValues(formFields))
  }
  const prepared = await prepareTestStart(ctx, workflowId, { variables: input.variables ?? undefined, form_submission: trigger ? { values } : undefined })
  const onEvent = () => undefined
  let result: RunOutcome = await (deps.start ?? startRun)({
    workflowId, tenantId: ctx.tenantId, test: true, variables: prepared.variables, onEvent,
    initiator: { userId: ctx.actorId ?? null, via: 'agent_test' },
  })
  const path: AgentTestReport['path'] = []
  const logs: any[] = [...(prepared.logs ?? []), ...(result.logs ?? [])]
  for (let i = 0; i < MAX_TEST_PAUSES && result.run_id && result.paused_node_id && /waiting|paused/.test(result.status); i++) {
    const node = byId.get(String(result.paused_node_id))
    if (node?.type !== 'user_task') break
    const outcomes: string[] = Array.isArray(node.config?.outcomes) ? node.config.outcomes.map(String) : []
    const wanted = input.outcomes?.[node.id] ?? input.outcomes?.[node.label ?? ''] ?? outcomes[0] ?? 'completed'
    path.push({ step: String(node.label ?? node.id), outcome: wanted })
    const taskFields = readNodeForm(node.config ?? {}).fields
    result = await (deps.resume ?? resumeRun)({
      runId: result.run_id, tenantId: ctx.tenantId, workflowId, test: true, onEvent,
      ...(result.event_id ? { eventId: result.event_id } : {}),
      variables: { outcome: wanted, outcome_notes: 'Agent test run', task_data: await withSampleLookups(ctx, taskFields, sampleValues(taskFields)).catch(() => sampleValues(taskFields)) },
    })
    logs.push(...(result.logs ?? []))
  }
  // A run still waiting (more User Tasks than MAX_TEST_PAUSES): its variables read, then the test run is closed.
  let variables: Record<string, unknown> = {}
  if (result.run_id && /waiting|paused/.test(result.status)) {
    const db = await serviceRoleClient(ctx)
    const { data: run } = await (db as any).from('workflow_runs').select('pause_variables').eq('id', result.run_id).eq('tenant_id', ctx.tenantId).maybeSingle()
    variables = run?.pause_variables && typeof run.pause_variables === 'object' ? run.pause_variables : {}
    await cancelWaitingTestRuns(db, { tenantId: ctx.tenantId, runIds: [result.run_id] }).catch(() => undefined)
  }
  const results = result.node_results ?? {}
  const steps = Object.entries<any>(results).map(([id, r]) => {
    const n = byId.get(id)
    const out = r?.output
    return {
      id, label: String(n?.label ?? id), type: String(n?.type ?? ''), status: String(r?.status ?? ''),
      ...(out?.simulated ? { simulated: true } : {}),
      ...(r?.error ? { error: String(r.error) } : {}),
      ...(out && !out.simulated ? { output: short(out) } : {}),
    }
  })
  const reached = new Set(Object.keys(results))
  const isTriggerish = (n: any) => n?.type === 'section_group' || n?.type === wf.trigger_type
  return {
    run_id: result.run_id ?? null,
    status: result.status,
    steps,
    path,
    errors: [...(result.error ? [String(result.error)] : []), ...steps.filter((s) => s.error).map((s) => `${s.label}: ${s.error}`)],
    warnings: [...new Set(logs.filter((l) => l?.level === 'warn' || l?.level === 'warning').map((l) => String(l.message)))].slice(0, 20),
    simulated: steps.filter((s) => s.simulated).map((s) => s.label),
    not_reached: nodes.filter((n) => !reached.has(String(n.id)) && !isTriggerish(n)).map((n) => String(n.label ?? n.id)),
    variables: short(Object.fromEntries(Object.entries<any>(variables).filter(([k]) => !k.startsWith('_') && !/token|secret|password/i.test(k)))) as Record<string, unknown>,
    ...(sample ? { sample_values: sample } : {}),
  }
}

/**
 * A dry run of a form submission against the SAVED form: the values checked as a real submit would; nothing stored.
 * Only for someone who may design THAT form (forms.edit, or an Edit grant on it — lib/services/design-access.ts,
 * as the form designer's own test submission): it reads the form's fields and rules.
 */
export async function dryRunFormSubmission(ctx: ServiceContext, formId: string, values: Record<string, unknown> | null): Promise<{ valid: boolean; field_errors?: Record<string, string>; message?: string; values_used: Record<string, unknown>; logs: string[] }> {
  await requireDesignAccess(ctx, 'form', formId)
  let used = values
  if (!used) {
    const { data: form } = await (ctx.supabase as any).from('forms').select('fields').eq('id', formId).eq('tenant_id', ctx.tenantId).maybeSingle()
    if (!form) throw ServiceError.notFound('Form not found')
    used = await withSampleLookups(ctx, form.fields, sampleValues(form.fields))
  }
  try {
    const plan = await planTestSubmission(ctx, formId, { values: used })
    return { valid: true, values_used: used, logs: plan.logs.map((l) => l.message) }
  } catch (error: any) {
    if (error instanceof ServiceError && error.code === 'validation_error') {
      const fields = (error.details as any)?.fields
      return { valid: false, message: error.message, ...(fields ? { field_errors: fields } : {}), values_used: used, logs: [] }
    }
    throw error
  }
}
