/**
 * Object grants (lib/services/object-access.ts) on the data tables and
 * integrations a FORM reads or writes: lookups, Data table fields, dynamic
 * values / option sources, form data events, form and app rule actions.
 *
 *  - The person's own reads (data.view path, designer previews, binding a
 *    source at design time, rule-action writes): the person must hold the
 *    grant themselves (canAccessObject) — Manage roles bypasses.
 *  - Reads the FORM authorises itself (open access, "Allow anonymous read",
 *    a task's lookup authorised by the task): the person filling it in may
 *    use it when THEY hold the grant; otherwise someone who vouches for the
 *    binding must — the workflow's publisher for a task's form (the run acts
 *    as the workflow, as in the engine), else the form's author (the person
 *    who last saved it, else who created it). Anonymous visitors always need
 *    a voucher.
 *  - Objects without grants are unrestricted (one cached query).
 *
 * A source the person may not use is refused with a plain message; the
 * object's existence is not otherwise revealed.
 */

import { canAccessObject, delegatedMayUse, loadGrants, userMayAccess, type EnforcedObjectType, type ObjectCapability } from './object-access'
import { ServiceError, type AnySupabaseClient, type ServiceContext } from './context'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped tables */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A bound source: a data table, or an API reference (grants live on its integration). */
export interface BoundSource {
  source?: string | null
  table_id?: string | null
  reference_id?: string | null
}

/** The enforced object a source reads: the table, or the reference's integration (read from the database, never from the config). */
export async function sourceObject(db: AnySupabaseClient, tenantId: string, src: BoundSource | null | undefined): Promise<{ type: EnforcedObjectType; id: string } | null> {
  if (!src) return null
  if (src.source === 'reference' || (!src.table_id && src.reference_id)) {
    const refId = String(src.reference_id ?? '')
    if (!UUID.test(refId)) return null
    const { data } = await (db as any).from('integration_references').select('integration_id').eq('id', refId).eq('tenant_id', tenantId).maybeSingle()
    return data?.integration_id ? { type: 'integration', id: String(data.integration_id) } : null
  }
  if (src.source && src.source !== 'table' && src.source !== 'data_table') return null
  const tableId = String(src.table_id ?? '')
  return UUID.test(tableId) ? { type: 'data_table', id: tableId } : null
}

function capabilityFor(type: EnforcedObjectType, write: boolean): ObjectCapability {
  if (type === 'integration') return 'execute'
  return write ? 'edit' : 'view'
}

function refusal(type: EnforcedObjectType): ServiceError {
  return ServiceError.forbidden(type === 'integration'
    ? 'Forbidden: the integration behind this source is restricted, and you don\'t have a grant to use it. Ask an owner or admin.'
    : 'Forbidden: this data table is restricted, and you don\'t have a grant to use it. Ask an owner or admin.')
}

/** The person's OWN access to a source (data.view reads, previews, design-time binding, writes). */
export async function requireOwnSourceAccess(ctx: ServiceContext, db: AnySupabaseClient, src: BoundSource | null | undefined, write = false): Promise<void> {
  const obj = await sourceObject(db, ctx.tenantId, src)
  if (!obj) return
  if (!(await canAccessObject(ctx, obj.type, obj.id, capabilityFor(obj.type, write)))) throw refusal(obj.type)
}

/** The authors who vouch for a reusable form's bindings: who last saved it, then who created it. */
export async function formAuthors(db: AnySupabaseClient, tenantId: string, formId: string | null | undefined): Promise<string[]> {
  if (!formId || !UUID.test(formId)) return []
  const { data } = await (db as any).from('forms').select('updated_by, created_by').eq('id', formId).eq('tenant_id', tenantId).maybeSingle()
  return [data?.updated_by, data?.created_by].filter((v): v is string => typeof v === 'string' && Boolean(v))
}

/**
 * Who vouches for a task's form: the publisher of the run's version (a run
 * acts as the workflow); a draft / test run: whoever started it; a task
 * outside a workflow: who created it.
 */
export async function taskVouchers(db: AnySupabaseClient, tenantId: string, task: { id?: string | null; workflow_run_id?: string | null; created_by?: string | null } | null | undefined): Promise<string[]> {
  if (!task) return []
  let runId = task.workflow_run_id ?? null
  let createdBy = task.created_by ?? null
  if ((runId === null || createdBy === null) && task.id && UUID.test(String(task.id))) {
    const { data } = await (db as any).from('tasks').select('workflow_run_id, created_by').eq('id', task.id).eq('tenant_id', tenantId).maybeSingle()
    runId = runId ?? data?.workflow_run_id ?? null
    createdBy = createdBy ?? data?.created_by ?? null
  }
  const out: string[] = []
  if (runId && UUID.test(String(runId))) {
    const { data: run } = await (db as any).from('workflow_runs').select('version_id, started_by').eq('id', runId).eq('tenant_id', tenantId).maybeSingle()
    if (run?.version_id) {
      const { data: version } = await (db as any).from('workflow_versions').select('published_by').eq('id', run.version_id).eq('tenant_id', tenantId).maybeSingle()
      if (version?.published_by) out.push(String(version.published_by))
    } else if (run?.started_by) out.push(String(run.started_by))
  } else if (createdBy) out.push(String(createdBy))
  return out
}

/**
 * A read (or write) the form authorises itself: the person, else a voucher
 * (`vouchers` — lazily resolved, so objects without grants cost nothing more).
 */
export async function requireDelegatedSourceAccess(ctx: ServiceContext, db: AnySupabaseClient, src: BoundSource | null | undefined, vouchers: () => Promise<string[]>, write = false): Promise<void> {
  const obj = await sourceObject(db, ctx.tenantId, src)
  if (!obj) return
  const capability = capabilityFor(obj.type, write)
  // Unrestricted objects pass here for everyone (an anonymous visitor names no grantee, so a restricted one falls through).
  if (await canAccessObject(ctx, obj.type, obj.id, capability)) return
  if (await delegatedMayUse(ctx, db, obj.type, obj.id, capability, await vouchers())) return
  throw refusal(obj.type)
}

/* ── Submission-time confirmations ───────────────────────────────────── */

/** May a submission confirm its values against this source? (cached per source for one submission) */
export type SourceGate = (src: BoundSource | null | undefined) => Promise<boolean>

/**
 * The gate a SUBMISSION's server-side confirmations use (lookup values,
 * List lookup cells, dynamic options / bounds, Data table selections and
 * change sets): the same delegated rule as the read path that offered the
 * values (requireDelegatedSourceAccess) — an unrestricted source always
 * passes; a restricted one passes when the person submitting holds the
 * grant (a signed-in context, or a known user id such as a task's
 * completer), else when someone who vouches for the form does (`vouchers`:
 * the task's workflow publisher / creator, or the reusable form's author).
 * Anonymous visitors always need a voucher. `db`: a service-role client.
 */
export function submissionSourceGate(
  db: AnySupabaseClient,
  tenantId: string,
  who: { ctx?: ServiceContext | null; actorId?: string | null },
  vouchers: () => Promise<string[]>,
): SourceGate {
  const memo = new Map<string, Promise<boolean>>()
  let vouchersOnce: Promise<string[]> | null = null
  const decide = async (type: EnforcedObjectType, id: string): Promise<boolean> => {
    const capability = capabilityFor(type, false)
    const grants = await loadGrants(db, tenantId, type, [id])
    if (!grants.length) return true
    const ctx = who.ctx ?? null
    if (ctx && ctx.authKind !== 'anonymous' && ctx.tenantId === tenantId) {
      if (await canAccessObject(ctx, type, id, capability)) return true
    } else if (who.actorId && !(ctx && ctx.authKind === 'anonymous')) {
      if ((await userMayAccess(db, tenantId, who.actorId, type, id, capability)).ok) return true
    }
    vouchersOnce ??= vouchers().catch(() => [])
    for (const voucher of await vouchersOnce) {
      if ((await userMayAccess(db, tenantId, voucher, type, id, capability)).ok) return true
    }
    return false
  }
  return async (src) => {
    const obj = await sourceObject(db, tenantId, src)
    if (!obj) return true
    const key = `${obj.type}:${obj.id}`
    if (!memo.has(key)) memo.set(key, decide(obj.type, obj.id))
    return memo.get(key)!
  }
}

/** The message a refused confirmation reports (the source is not otherwise described). */
export const RESTRICTED_SOURCE_MESSAGE = 'its source is restricted, and neither you nor whoever vouches for this form holds a grant on it. Ask an owner or admin.'
