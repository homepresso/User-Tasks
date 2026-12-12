/**
 * Prompt file fields with a destination (lib/apps/schema-base.ts
 * promptFieldSchema.destination): files the person uploaded with the prompt
 * (to the started workflow's start, through the governed upload path:
 * type / size / content checks, their own pending uploads) are sent to a
 * connector's upload reference — Firebase Storage Upload File, S3 Put
 * Object… — and the prompt's value becomes the list of resulting URLs.
 *
 * Everything that matters comes from the SAVED app (the rule, its prompt,
 * the field's destination: reference, inputs, url path); the browser only
 * names the rule, the field and its own uploaded file ids. The caller must
 * be able to run the rule (contributor or above: it writes), use the
 * reference's integration (object grants) and own each file (uploaded by
 * them for that workflow's start, still pending). Each call is audited.
 */

import { randomUUID } from 'crypto'
import { actionAt, type AppRule } from '@/lib/apps/rules'
import { ServiceError, type ServiceContext } from './context'
import { requireOwnSourceAccess } from './object-access-forms'
import { audit } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- reference / file rows */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const PROMPT_UPLOAD_TIMEOUT_MS = 60_000
export const PROMPT_UPLOAD_MAX_FILES = 20

export interface PromptUploadInput {
  page?: string | null
  rule_id: string
  /** The prompt action's position in the rule (then.0). */
  path: string
  field: string
  file_ids: string[]
  /** The prompt's other values ({{prompt.x}} in the destination's inputs). */
  values?: Record<string, string>
  preview?: { draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null } | null
}

export const promptUploadDeps = {
  loadRule: async (ctx: ServiceContext, app: string, page: string | null, ruleId: string, preview?: PromptUploadInput['preview']) => (await import('./apps')).loadRuleForAction(ctx, app, page, ruleId, (preview ?? undefined) as never),
  db: async (ctx: ServiceContext) => (await import('./_shared')).serviceRoleClient(ctx),
  executeReference: async (opts: any) => (await import('@/lib/reference-executor')).executeReference(opts),
  sourceAccess: requireOwnSourceAccess,
}

/** A destination input's template: {{file.name|ext|mime|size|id}}, {{uuid}}, {{index}}, {{prompt.x}} (path-safe pieces for file names). */
export function destinationInput(template: string, file: { id: string; name: string; mime_type: string; size: number }, ctx: { uuid: string; index: number; values: Record<string, string> }): string {
  const ext = (/\.([A-Za-z0-9]{1,10})$/.exec(file.name)?.[1] ?? '').toLowerCase()
  const safeName = file.name.replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '-').slice(0, 120)
  return template.replace(/\{\{\s*(file\.(?:name|ext|mime|size|id)|uuid|index|prompt\.([A-Za-z_][A-Za-z0-9_]{0,39}))\s*\}\}/g, (_m, token: string, promptName?: string) => {
    switch (token) {
      case 'file.name': return safeName
      case 'file.ext': return ext
      case 'file.mime': return file.mime_type
      case 'file.size': return String(file.size)
      case 'file.id': return file.id
      case 'uuid': return ctx.uuid
      case 'index': return String(ctx.index)
      default: return (ctx.values[promptName ?? ''] ?? '').slice(0, 200)
    }
  }).slice(0, 2000)
}

function readPath(data: unknown, path: string | undefined): unknown {
  if (!path) return data
  let cur: any = data
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || part === '__proto__') return undefined
    cur = cur[part]
  }
  return cur
}

/** The workflow the prompt's rule starts (its files were uploaded to that workflow's start). */
function startedWorkflow(rule: AppRule): string | null {
  for (const a of rule.then as any[]) if (a?.type === 'start_workflow' && typeof a.workflow_id === 'string') return a.workflow_id
  return null
}

/**
 * Send the person's uploaded files to the field's destination; the URLs, in
 * upload order. Refused before anything is sent when a check fails.
 */
export async function storePromptFiles(ctx: ServiceContext, appKey: string, input: PromptUploadInput): Promise<{ urls: string[] }> {
  if (ctx.authKind !== 'session' || !ctx.actorId) throw ServiceError.forbidden('Files are uploaded in the app by the signed-in person')
  const loaded = await promptUploadDeps.loadRule(ctx, appKey, input.page ?? null, String(input.rule_id ?? ''), input.preview)
  if (loaded.role === 'viewer') throw ServiceError.forbidden('Your app role is read-only: ask for contributor access')
  const action = actionAt(loaded.rule, String(input.path ?? '')) as any
  if (!action || action.type !== 'prompt') throw ServiceError.notFound('That rule has no prompt at that position')
  const field = (action.fields ?? []).find((f: any) => f?.name === input.field && f?.kind === 'file' && f?.destination?.kind === 'reference')
  if (!field) throw ServiceError.notFound('That prompt has no file field with a destination of that name')
  const dest = field.destination as { reference_id: string; file_input: string; inputs?: Record<string, string>; url_path?: string }
  const ids = [...new Set((Array.isArray(input.file_ids) ? input.file_ids : []).map((x) => String(x).toLowerCase()))]
  if (!ids.length) return { urls: [] }
  const max = Math.min(PROMPT_UPLOAD_MAX_FILES, field.files?.max_files ?? PROMPT_UPLOAD_MAX_FILES)
  if (ids.length > max || ids.some((id) => !UUID_RE.test(id))) throw ServiceError.validation(`At most ${max} files, by their upload ids`)

  const db = await promptUploadDeps.db(ctx) as any
  // The files: this person's own pending uploads to that workflow's start, in this workspace.
  const workflowId = startedWorkflow(loaded.rule)
  const { data: rows, error } = await db.from('form_files').select('id, name, size, mime_type, uploaded_by, context_kind, workflow_id, status, tenant_id')
    .eq('tenant_id', ctx.tenantId).in('id', ids)
  if (error) throw new ServiceError('internal', 'Could not read the uploaded files')
  const byId = new Map(((rows ?? []) as any[]).map((r) => [String(r.id).toLowerCase(), r]))
  for (const id of ids) {
    const r = byId.get(id)
    if (!r || r.uploaded_by !== ctx.actorId || r.context_kind !== 'start' || r.status !== 'pending' || (workflowId && r.workflow_id !== workflowId)) {
      throw ServiceError.forbidden('One of the files isn’t an upload of yours for this action (upload it again)')
    }
  }
  // The upload reference: in this workspace, taking the file input, under the caller's own access to its integration.
  const { data: ref, error: refError } = await db.from('integration_references').select('id, name, inputs').eq('tenant_id', ctx.tenantId).eq('id', dest.reference_id).maybeSingle()
  if (refError) throw new ServiceError('internal', 'Could not load the upload reference')
  if (!ref) throw ServiceError.notFound('The upload reference no longer exists')
  const declared = new Set(((Array.isArray(ref.inputs) ? ref.inputs : []) as any[]).map((i) => String(i?.name ?? i?.key ?? '')).filter(Boolean))
  if (!declared.has(dest.file_input)) throw ServiceError.validation(`The upload reference has no input “${dest.file_input}” for the file`)
  await promptUploadDeps.sourceAccess(ctx, db, { source: 'reference', reference_id: dest.reference_id } as never)

  const values = Object.fromEntries(Object.entries(input.values ?? {}).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k) && typeof v === 'string').slice(0, 40)) as Record<string, string>
  const urls: string[] = []
  const { newTraceId } = await import('@/lib/trace')
  for (const [index, id] of ids.entries()) {
    const file = byId.get(id)!
    const uuid = randomUUID()
    const inputValues: Record<string, unknown> = Object.fromEntries(Object.entries(dest.inputs ?? {}).filter(([k]) => declared.has(k) && k !== dest.file_input).map(([k, t]) => [k, destinationInput(t, file, { uuid, index: index + 1, values })]))
    // The file goes by reference: the executor reads this tenant's stored bytes (lib/reference-executor resolveUploadBody).
    inputValues[dest.file_input] = JSON.stringify({ id: file.id, name: file.name, mime_type: file.mime_type, size: file.size })
    let response: any
    try {
      response = await promptUploadDeps.executeReference({
        supabase: db, referenceId: dest.reference_id, inputValues, timeout: PROMPT_UPLOAD_TIMEOUT_MS, expectedTenantId: ctx.tenantId,
        caller: { traceId: newTraceId(), callerType: 'app_widget', callerId: ctx.actorId }, actor: { userId: ctx.actorId },
        inputTrust: { fixed: Object.keys(dest.inputs ?? {}) },
      })
    } catch (e: any) {
      throw new ServiceError('internal', `Uploading “${file.name}” failed: ${String(e?.message ?? 'the service is not available').slice(0, 200)}`, { status: 502 })
    }
    if ((response?.status ?? 200) >= 400) throw new ServiceError('internal', `Uploading “${file.name}” failed (the service answered ${response.status})`, { status: 502 })
    const { unwrapExecutorResult } = await import('@/lib/response-collections')
    const url = readPath(unwrapExecutorResult(response?.data), dest.url_path)
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new ServiceError('internal', `Uploading “${file.name}” returned no https URL${dest.url_path ? ` at “${dest.url_path}”` : ''}`, { status: 502 })
    urls.push(url.slice(0, 2000))
  }
  void audit(ctx, {
    objectType: 'app', objectId: loaded.app.id, action: 'execute',
    summary: `App prompt "${field.label}" uploaded ${urls.length} file${urls.length === 1 ? '' : 's'} to "${ref.name ?? 'an API reference'}"`,
    metadata: { rule_id: loaded.rule.id, path: input.path, field: field.name, reference_id: dest.reference_id, files: ids.length, page_id: loaded.page?.id ?? null },
  })
  return { urls }
}
