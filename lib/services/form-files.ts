/**
 * Form attachments: files uploaded into an Attachments field of a task form,
 * a reusable form's page (/f/<id>, the Run dialog, the Test runner's form
 * start) or a designer test run's User Task.
 *
 * Storage: the private `form-files` bucket of the configured
 * StorageProvider, at `<tenant>/<context>-<id>/<uuid>/<ascii name>`.
 * Nothing in the bucket is reachable by URL: /files refuses it, and
 * downloads go through /attachments/<id>, which authorises every request
 * (authorizeFileDownload) and hands out a short-lived signed link.
 *
 * Lifecycle (public.form_files, migration 20261120000000):
 *  - upload: `pending`, bound to the uploader and the upload context
 *    (form / task / test run + field), expires after
 *    FORM_ATTACHMENT_PENDING_HOURS (24).
 *  - submit / save: the field's value is rebuilt from these rows
 *    (resolveAttachmentValues) — a file the caller didn't upload into this
 *    context, or that doesn't exist, is refused; nothing the client sends
 *    about a file (name, size, url, storage ref) is trusted.
 *  - bound to the form submission (submitForm) or the task (completion; a
 *    draft's files are bound by the cleanup job when it finds them in the
 *    task's saved values).
 *  - deleting the task / submission (FKs set NULL) orphans the files;
 *    purgeFormFiles (job `form-files-cleanup`) deletes orphans and expired
 *    pending uploads with their stored objects.
 *
 * Security: the content is verified by magic bytes (lib/forms/attachment-sniff),
 * sizes by the field's config and the instance cap FORM_ATTACHMENT_MAX_MB,
 * dangerous types are refused, SVGs are sanitised, an optional scanner runs
 * (lib/forms/attachment-scan). The workflow engine reads files through
 * readWorkflowFile with the run's tenant (never another tenant's).
 */

import { createHash } from 'node:crypto'
import { getStorageProvider, type StorageProvider } from '@/lib/providers/storage'
import { readAll } from '@/lib/providers/storage/types'
import { formatStorageRef, parseStorageRef } from '@/lib/storage/refs'
import { configuredAppUrl } from '@/lib/config/bootstrap'
import {
  attachmentIds, attachmentLimits, attachmentPath, attachmentsCountKey, attachmentsValueError, BLOCKED_EXTENSIONS, fileExtension,
  isAttachmentFile, isTypeAllowed, kindForExtension, normalizeAttachmentValue, sanitizeFileName, storageSafeName, type AttachmentFile,
} from '@/lib/forms/attachments'
import { verifyAttachmentContent } from '@/lib/forms/attachment-sniff'
import { scanFailOpen, scannerFor, type ScanResult } from '@/lib/forms/attachment-scan'
import { fieldKeyFromLabel, fileIdsOf, normalizeTaskFields, uploadConfigFor, usesFileUploads, valueFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { imageDefaultValue, imageValueError, isImageDefaultValue, isImageValueShape, normalizeImageValue, normalizeSignatureValue, signatureValueError } from '@/lib/forms/media-fields'
import { deriveInputFields } from '@/lib/workflow-inputs'
import { isPlainObject } from '@/lib/utils/guards'
import { hasPerm, isAnonymous, rateSubject, requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { loadReportingIndex, type ReportingIndex } from '@/lib/reporting-lines'
import { hasSignatureColumns, type ListFieldConfig } from '@/lib/forms/list-field'
import { limitValue } from '@/lib/limits/state'
import { holdsNestedSignatures, listSignatureUploadKeys, mapNestedSignatures, nestedSignatureCells, resolveFileControl, signatureFieldForColumn } from '@/lib/forms/signature-cells'

/* eslint-disable @typescript-eslint/no-explicit-any -- form_files is not in the generated Database types */

export const FORM_FILES_BUCKET = 'form-files'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const FILE_COLUMNS = 'id, tenant_id, storage_key, name, size, mime_type, checksum_sha256, uploaded_by, upload_session, context_kind, form_id, task_id, workflow_id, run_id, field_key, status, submission_id, created_at'

export type UploadContext =
  | { kind: 'form'; formId: string }
  | { kind: 'task'; taskId: string }
  /** A workflow's start form (Run dialog, API starts): its attachments inputs. */
  | { kind: 'start'; workflowId: string }
  | { kind: 'test'; workflowId: string }

export interface FormFileRow {
  id: string
  tenant_id: string
  storage_key: string
  name: string
  size: number
  mime_type: string
  checksum_sha256: string
  uploaded_by: string | null
  context_kind: 'form' | 'task' | 'start' | 'test'
  form_id: string | null
  task_id: string | null
  workflow_id: string | null
  field_key: string
  status: 'uploading' | 'pending' | 'bound' | 'orphaned'
  submission_id: string | null
  created_at: string
  /** Anonymous uploads: sha256 of the visitor's per-visit upload key (uploaded_by is null). */
  upload_session?: string | null
}

/** Largest single attachment (limit uploads.form_attachment_max_mb: FORM_ATTACHMENT_MAX_MB, default 25, at most 45; per workspace). */
export function instanceMaxMb(tenantId?: string | null): number {
  return limitValue('uploads.form_attachment_max_mb', { tenantId })
}

/** Hours an upload stays pending before housekeeping removes it (limit uploads.form_attachment_pending_hours: FORM_ATTACHMENT_PENDING_HOURS, default 24). */
export function pendingTtlHours(): number {
  return limitValue('uploads.form_attachment_pending_hours')
}

/**
 * Largest request body the streamed (through-the-app) upload path takes:
 * FORM_UPLOAD_MAX_BODY_MB (default 50; also next.config's
 * proxyClientMaxBodySize), capped at 4 MB on Vercel, whose functions refuse
 * bodies over ~4.5 MB. Direct-to-storage uploads have no such limit.
 */
export function streamedUploadMaxBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.FORM_UPLOAD_MAX_BODY_MB)
  let mb = Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 1024) : 50
  if (env.VERCEL) mb = Math.min(mb, 4)
  // Room for the multipart envelope.
  return Math.floor(mb * 1024 * 1024) - 64 * 1024
}

function streamedTooLarge(): ServiceError {
  const mb = Math.round((streamedUploadMaxBytes() + 64 * 1024) / 1024 / 1024 * 10) / 10
  return new ServiceError('validation_error', `This file is larger than the server's upload limit (${mb} MB). Use a storage provider with direct uploads (Supabase, S3 / MinIO, Azure Blob, Google Cloud Storage)${process.env.VERCEL ? '' : ' or raise FORM_UPLOAD_MAX_BODY_MB (and the reverse proxy\'s body limit)'}`, { status: 413 })
}

/** Pending uploads one person may hold in a workspace (limit uploads.form_attachment_pending_limit: FORM_ATTACHMENT_PENDING_LIMIT, default 200). */
function pendingLimit(tenantId?: string | null): number {
  return limitValue('uploads.form_attachment_pending_limit', { tenantId })
}

let ensured: Promise<void> | null = null

/** The storage provider with the private form-files bucket ensured (task attachments share it). */
export async function formFilesStorage(): Promise<StorageProvider> {
  return storage()
}

async function storage(): Promise<StorageProvider> {
  const provider = await getStorageProvider()
  // Supabase: the migration created the private bucket; local: a directory;
  // cloud stores: created where the credentials allow, else configured.
  ensured ??= provider.ensureBucket(FORM_FILES_BUCKET, { public: false }).catch(() => { ensured = null })
  await ensured
  return provider
}

/** The authorised URL of a file (absolute on APP_URL when configured). */
export function attachmentUrl(id: string): string {
  const base = (configuredAppUrl() ?? '').trim().replace(/\/+$/, '')
  return `${base}${attachmentPath(id)}`
}

/** A row as the value object stored in task_data / form values. */
export function presentFormFile(row: FormFileRow): AttachmentFile {
  return {
    id: row.id,
    name: row.name,
    size: Number(row.size),
    mime_type: row.mime_type,
    url: attachmentUrl(row.id),
    storage_ref: formatStorageRef(FORM_FILES_BUCKET, row.storage_key),
    uploaded_by: row.uploaded_by,
    uploaded_at: Number.isNaN(new Date(row.created_at).getTime()) ? String(row.created_at ?? '') : new Date(row.created_at).toISOString(),
    checksum_sha256: row.checksum_sha256,
  }
}

/* ── Upload ──────────────────────────────────────────────────────────── */

/**
 * The key an upload records (form_files.field_key, at most 64 characters): the field's key, or — a List signature
 * column's longer `<list>.<child>.<column>` — its first 47 characters, `~` and a hash of the whole key.
 */
export function storedFieldKey(key: string): string {
  return key.length <= 64 ? key : `${key.slice(0, 47)}~${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

/**
 * A form's own file field, one inside a repeating section (lib/forms/repeating-section.ts; inner keys are unique over
 * the form) or a List signature column (`<list>.<column>` — lib/forms/signature-cells.ts). `repeated`: per item / row.
 */
function fileControlIn(fields: TaskFieldDef[], fieldKey: string): { field: TaskFieldDef; repeated: boolean } | null {
  // A recorded long key (storedFieldKey): the List signature column whose key it shortens.
  const key = fieldKey.includes('~') ? listSignatureUploadKeys(fields).find((k) => storedFieldKey(k) === fieldKey) ?? '' : fieldKey
  const found = resolveFileControl(fields, key)
  if (!found || !usesFileUploads(found.field) || found.list?.read_only) return null
  return { field: found.field, repeated: found.repeated }
}

function attachmentField(fields: TaskFieldDef[], fieldKey: string, where: string): { field: TaskFieldDef; repeated: boolean } {
  const found = fileControlIn(fields, fieldKey)
  if (!found) throw ServiceError.notFound(`${where} has no attachments field "${String(fieldKey).slice(0, 64)}"`)
  if (found.field.read_only) throw ServiceError.forbidden(`"${found.field.label}" is read-only`)
  return found
}

/** The field the upload goes to, authorised for the caller in their workspace. `repeated`: a control per item / row. */
async function resolveUploadField(ctx: ServiceContext, db: AnySupabaseClient, context: UploadContext, fieldKey: string): Promise<{ field: TaskFieldDef; contextId: string; repeated?: boolean }> {
  if (isAnonymous(ctx) && (context.kind !== 'form' || context.formId !== ctx.anonymous.formId)) throw ServiceError.notFound('Form not found')
  if (context.kind === 'form') {
    requirePerm(ctx, 'forms.submit')
    if (!UUID_RE.test(context.formId)) throw ServiceError.notFound('Form not found')
    const { data: form, error } = await (db as any).from('forms').select('id, fields').eq('id', context.formId).eq('tenant_id', ctx.tenantId).maybeSingle()
    if (error) throw dbError(error)
    if (!form) throw ServiceError.notFound('Form not found')
    const { field, repeated } = attachmentField(normalizeTaskFields(form.fields), fieldKey, 'The form')
    // Anonymous visitors: Attachments, Image and Signature fields only (never a custom control's files capability).
    if (isAnonymous(ctx) && field.type !== 'attachments' && field.type !== 'image' && field.type !== 'signature') throw ServiceError.forbidden('Uploads are not available on a public form')
    return { field, contextId: form.id, repeated }
  }
  if (context.kind === 'task') {
    const task = await loadActionableTask(ctx, db, context.taskId)
    const { field, repeated } = attachmentField(normalizeTaskFields(task.metadata?.fields), fieldKey, "The task's form")
    return { field, contextId: task.id, repeated }
  }
  if (context.kind === 'start') {
    // A workflow's start form, as runs see it (published version, else the draft): workflows.activate starts runs.
    requirePerm(ctx, 'workflows.activate')
    const def = await loadStartDefinition(ctx, db, context.workflowId, false)
    const field = startFormAttachmentField(def, fieldKey)
    if (!field) throw ServiceError.notFound(`The workflow's start form has no attachments input "${String(fieldKey).slice(0, 64)}"`)
    return { field, contextId: def.id }
  }
  // A designer test run (Save & Test): the workflow's draft (workflows.edit) —
  // its start form, or a User Task's form.
  requirePerm(ctx, 'workflows.edit')
  if (!UUID_RE.test(context.workflowId)) throw ServiceError.notFound('Workflow not found')
  const { data: workflow, error } = await (db as any).from('workflows').select('id, nodes').eq('id', context.workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!workflow) throw ServiceError.notFound('Workflow not found')
  const startField = startFormAttachmentField(await loadStartDefinition(ctx, db, context.workflowId, true), fieldKey)
  if (startField) return { field: startField, contextId: workflow.id }
  const { resolveRuntimeForm } = await import('./forms')
  for (const node of (Array.isArray(workflow.nodes) ? workflow.nodes : []) as any[]) {
    if (node?.type !== 'user_task' || !isPlainObject(node.config)) continue
    const form = await resolveRuntimeForm(db, ctx.tenantId, node.config).catch(() => null)
    const found = form ? fileControlIn(form.fields, fieldKey) : null
    if (found && !found.field.read_only) return { field: found.field, contextId: workflow.id, repeated: found.repeated }
  }
  throw ServiceError.notFound(`No User Task of this workflow has an attachments field "${String(fieldKey).slice(0, 64)}"`)
}

interface StartDefinition { id: string; nodes: unknown; user_variables: unknown }

async function loadStartDefinition(ctx: ServiceContext, db: AnySupabaseClient, workflowId: string, draft: boolean): Promise<StartDefinition> {
  if (!UUID_RE.test(workflowId)) throw ServiceError.notFound('Workflow not found')
  const { data: workflow, error } = await (db as any).from('workflows')
    .select('id, nodes, user_variables, published_version_id').eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!workflow) throw ServiceError.notFound('Workflow not found')
  if (!draft && workflow.published_version_id) {
    const { data: version } = await (db as any).from('workflow_versions').select('nodes, user_variables').eq('id', workflow.published_version_id).maybeSingle()
    if (version) return { id: workflow.id, nodes: version.nodes, user_variables: version.user_variables }
  }
  return { id: workflow.id, nodes: workflow.nodes, user_variables: workflow.user_variables }
}

/**
 * The start form's attachments input named `key` (a designer key or the
 * variable name), as a field keyed by the VARIABLE name — what the run's
 * variables and the upload records use.
 */
function startFormAttachmentField(def: StartDefinition, key: string): TaskFieldDef | null {
  return startAttachmentFields(def.user_variables).find((f) => f.key === key || fieldKeyFromLabel(f.key) === key) ?? null
}

/** Attachments inputs of a workflow (its user_variables) as fields keyed by variable name. */
export function startAttachmentFields(userVariables: unknown): TaskFieldDef[] {
  return deriveInputFields(userVariables).filter((f) => f.type === 'attachments').map((f) => ({
    key: f.key, label: f.label, type: 'attachments' as const, ...(f.required ? { required: true } : {}), ...(f.attachments && Object.keys(f.attachments).length ? { attachments: f.attachments } : {}),
  }))
}

/**
 * An open task the caller may fill in: tasks.complete and the task-action
 * rule's people (assignee, collaborator, team member, a manager of the
 * assignee, tasks.complete_any / tasks.manage_queue).
 */
async function loadActionableTask(ctx: ServiceContext, db: AnySupabaseClient, taskId: string): Promise<Record<string, any>> {
  requirePerm(ctx, 'tasks.complete')
  if (!UUID_RE.test(taskId)) throw ServiceError.notFound('Task not found')
  const { data: task, error } = await (db as any).from('tasks')
    .select('id, tenant_id, status, is_workflow_task, event_id, assignee_id, assigned_team_id, assignment_mode, deleted_at, metadata')
    .eq('id', taskId).eq('tenant_id', ctx.tenantId).is('deleted_at', null).maybeSingle()
  if (error) throw dbError(error)
  if (!task) throw ServiceError.notFound('Task not found')
  if (task.status === 'completed' || task.status === 'cancelled') throw ServiceError.conflict('This task is closed')
  if (!ctx.actorId) {
    if (!hasPerm(ctx, 'tasks.complete_any')) throw ServiceError.forbidden('Forbidden: you cannot act on that task')
    return task
  }
  const { loadTaskActorFacts } = await import('@/lib/task-authz')
  const facts = await loadTaskActorFacts(db, task, ctx.actorId)
  const allowed = facts.isAssignee || facts.isTeamMember || Boolean(facts.managedAssigneeId) || facts.isWorkflowManager === true
    || hasPerm(ctx, 'tasks.complete_any') || (!task.is_workflow_task && hasPerm(ctx, 'tasks.manage_queue'))
  if (!allowed) throw ServiceError.forbidden('Forbidden: you cannot act on that task')
  return task
}

export interface UploadFormFileInput {
  context: UploadContext
  field_key: string
  /** Original file name (sanitised here). */
  name: string
  bytes: Uint8Array
  /** Size the browser said it sent: a mismatch means the body was cut short. */
  declared_size?: number | null
}

async function rateLimited(ctx: ServiceContext) {
  const { rateLimit } = await import('@/lib/rate-limit')
  const hit = await rateLimit(`form-files:${ctx.tenantId}:${rateSubject(ctx)}`, { max: isAnonymous(ctx) ? 20 : 120, windowMs: 60_000 })
  if (!hit.ok) throw new ServiceError('rate_limited', 'Too many uploads — wait a moment and try again', { details: { retry_after_ms: hit.retryAfterMs } })
}

function contextColumns(context: UploadContext, contextId: string) {
  return context.kind === 'form' ? { form_id: contextId } : context.kind === 'task' ? { task_id: contextId } : { workflow_id: contextId }
}

function tooLarge(maxBytes: number): ServiceError {
  return new ServiceError('validation_error', `Files must be ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB or smaller`, { status: 413 })
}

/**
 * Uploads not yet submitted: per person in the workspace, and per field of this context. A control that repeats
 * (`repeated`: inside a repeating section's items, a List signature column) holds one file per item / row, so it is
 * capped by the per-person limit (FORM_ATTACHMENT_PENDING_LIMIT) — or an anonymous visit's — only.
 */
async function checkUploadQuota(ctx: ServiceContext, db: AnySupabaseClient, context: UploadContext, contextId: string, field: TaskFieldDef, maxFiles: number, repeated = false) {
  const since = new Date(Date.now() - pendingTtlHours() * 3_600_000).toISOString()
  if (isAnonymous(ctx)) {
    // Per visit (upload key), across the form's fields: the form's "files per submission".
    const { count } = await (db as any).from('form_files').select('id', { count: 'exact', head: true })
      .eq('tenant_id', ctx.tenantId).is('uploaded_by', null).eq('upload_session', ctx.anonymous.uploadSession ?? '-').in('status', ['uploading', 'pending']).gte('created_at', since)
    if ((count ?? 0) >= ctx.anonymous.uploads.maxFiles) throw new ServiceError('rate_limited', `At most ${ctx.anonymous.uploads.maxFiles} files can be sent with this form`)
    return
  }
  const { count: pendingCount } = await (db as any).from('form_files').select('id', { count: 'exact', head: true })
    .eq('tenant_id', ctx.tenantId).eq('uploaded_by', ctx.actorId).in('status', ['uploading', 'pending']).gte('created_at', since)
  if ((pendingCount ?? 0) >= pendingLimit(ctx.tenantId)) throw new ServiceError('rate_limited', 'You have too many unsubmitted uploads — submit or remove some first')
  if (repeated) return
  const [contextColumn, contextValue] = Object.entries(contextColumns(context, contextId))[0]
  const { count: fieldCount } = await (db as any).from('form_files').select('id', { count: 'exact', head: true })
    .eq('tenant_id', ctx.tenantId).eq('uploaded_by', ctx.actorId).in('status', ['uploading', 'pending']).eq('field_key', storedFieldKey(field.key))
    .eq(contextColumn, contextValue).gte('created_at', since)
  if ((fieldCount ?? 0) >= maxFiles + 10) throw new ServiceError('rate_limited', `Too many uploads for "${field.label}" — remove some first`)
}

/**
 * The checks every upload's bytes pass, whichever way they arrived: size,
 * content by magic bytes against the name and the field's types, SVG
 * sanitising (the bytes to store change), the optional virus scan.
 */
export async function verifyUploadBytes(field: TaskFieldDef, name: string, bytes: Uint8Array, maxFileBytes: number): Promise<{ body: Uint8Array; mime: string; scan: ScanResult['status']; rewritten: boolean }> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw ServiceError.validation('The file is empty')
  if (bytes.byteLength > maxFileBytes) throw tooLarge(maxFileBytes)
  const verified = verifyAttachmentContent({ name, bytes, config: uploadConfigFor(field) })
  if (!verified.ok) throw new ServiceError('validation_error', verified.reason, { status: 415 })
  let body = bytes
  let rewritten = false
  if ((field.type === 'image' || field.type === 'signature') && verified.kind) {
    // Pictures people provide: EXIF (GPS / location, camera), XMP and text metadata removed (lib/forms/image-metadata.ts).
    const { stripImageMetadata } = await import('@/lib/forms/image-metadata')
    const stripped = stripImageMetadata(bytes, verified.kind.magic)
    if (stripped.removed.length) { body = stripped.bytes; rewritten = true }
  }
  if (verified.kind?.id === 'svg') {
    const { sanitizeSvg } = await import('@/lib/sanitize-svg')
    const text = new TextDecoder().decode(bytes).replace(/^﻿?\s*(<\?xml[\s\S]*?\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?/i, '')
    const clean = sanitizeSvg(text)
    if (!clean) throw new ServiceError('validation_error', 'That SVG could not be used (it is not a valid, safe SVG image)', { status: 415 })
    body = new TextEncoder().encode(clean)
    rewritten = true
  }
  const scan = await scannerFor().scan(body, name)
  if (scan.status === 'infected') throw new ServiceError('validation_error', `The file was rejected by the virus scanner${scan.detail ? ` (${scan.detail.slice(0, 80)})` : ''}`, { status: 422 })
  if (scan.status === 'error' && !scanFailOpen()) {
    console.warn('[form-files] scan failed:', scan.detail)
    throw new ServiceError('internal', 'The file could not be scanned for viruses — try again later', { status: 503 })
  }
  return { body, mime: verified.mime, scan: scan.status, rewritten }
}

/**
 * Anonymous visitors (lib/services/anonymous-forms.ts) may upload only when the form allows it
 * and they hold a per-visit upload key; signed-in people otherwise.
 */
function assertAnonymousUploads(ctx: ServiceContext): void {
  if (!isAnonymous(ctx)) throw ServiceError.forbidden('Forbidden: uploads need a signed-in person')
  if (!ctx.anonymous.uploads.enabled) throw ServiceError.forbidden('Uploads are not available on this form')
  if (!ctx.anonymous.uploadSession || !/^[0-9a-f]{64}$/.test(ctx.anonymous.uploadSession)) throw ServiceError.forbidden('Uploads need an upload key')
}

/** The field's limits, tightened to the form's anonymous limits for anonymous visitors. */
function anonymousLimits<T extends { maxFileBytes: number; maxFiles: number }>(ctx: ServiceContext, limits: T): T {
  if (!isAnonymous(ctx)) return limits
  return { ...limits, maxFileBytes: Math.min(limits.maxFileBytes, ctx.anonymous.uploads.maxBytes), maxFiles: Math.min(limits.maxFiles, ctx.anonymous.uploads.maxFiles) }
}

/** Anonymous uploads: the safe list of types only (and the field's own list, checked as for everyone). */
async function assertAnonymousType(name: string): Promise<void> {
  const { ANONYMOUS_UPLOAD_EXTENSIONS } = await import('@/lib/forms/anonymous')
  const ext = fileExtension(name)
  if (!ext || !(ANONYMOUS_UPLOAD_EXTENSIONS as readonly string[]).includes(ext)) {
    throw ServiceError.validation(`This form accepts ${ANONYMOUS_UPLOAD_EXTENSIONS.join(', ')} files`)
  }
}

function storageKeyFor(ctx: ServiceContext, context: UploadContext, contextId: string, id: string, name: string): string {
  return `${ctx.tenantId}/${context.kind}-${contextId}/${id}/${storageSafeName(name)}`
}

/**
 * Store one uploaded file (the bytes came through the app) as a pending
 * attachment of a field and return its value object. Signed-in people only
 * (the uploader is who may use it). Small files and providers without
 * direct uploads (local disk) take this path; large files go straight to
 * storage (initDirectUpload / completeDirectUpload).
 */
export async function uploadFormFile(ctx: ServiceContext, input: UploadFormFileInput): Promise<AttachmentFile> {
  if (!ctx.actorId) assertAnonymousUploads(ctx)
  const db = await serviceRoleClient(ctx)
  const { field, contextId, repeated } = await resolveUploadField(ctx, db, input.context, String(input.field_key ?? ''))
  await rateLimited(ctx)

  const bytes = input.bytes
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw ServiceError.validation('The file is empty')
  const limits = anonymousLimits(ctx, attachmentLimits(uploadConfigFor(field), { required: field.required, instanceMaxMb: instanceMaxMb(ctx.tenantId) }))
  if (isAnonymous(ctx)) await assertAnonymousType(sanitizeFileName(input.name))
  if (bytes.byteLength > limits.maxFileBytes) throw tooLarge(limits.maxFileBytes)
  if (input.declared_size !== undefined && input.declared_size !== null && Number(input.declared_size) !== bytes.byteLength) {
    // A proxy in front of the app (or its own body buffer) may have cut the body short.
    if (Number(input.declared_size) > streamedUploadMaxBytes()) throw streamedTooLarge()
    throw ServiceError.validation('The upload was incomplete — try again')
  }
  if (bytes.byteLength > streamedUploadMaxBytes()) throw streamedTooLarge()
  const name = sanitizeFileName(input.name)
  const checked = await verifyUploadBytes(field, name, bytes, limits.maxFileBytes)
  await checkUploadQuota(ctx, db, input.context, contextId, field, limits.maxFiles, repeated)

  const id = crypto.randomUUID()
  const key = storageKeyFor(ctx, input.context, contextId, id, name)
  const provider = await storage()
  try {
    await provider.put(FORM_FILES_BUCKET, key, checked.body, { contentType: checked.mime, cacheControl: 'private, no-store' })
  } catch (error) {
    console.error('[form-files] store failed:', error instanceof Error ? error.message : error)
    throw new ServiceError('internal', 'The file could not be stored — try again')
  }
  const row = {
    id,
    tenant_id: ctx.tenantId,
    storage_key: key,
    name,
    size: checked.body.byteLength,
    mime_type: checked.mime,
    checksum_sha256: createHash('sha256').update(checked.body).digest('hex'),
    uploaded_by: ctx.actorId,
    ...(isAnonymous(ctx) ? { uploaded_by: null, upload_session: ctx.anonymous.uploadSession } : {}),
    context_kind: input.context.kind,
    ...contextColumns(input.context, contextId),
    field_key: storedFieldKey(field.key),
    status: 'pending',
    scan_status: checked.scan,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + pendingTtlHours() * 3_600_000).toISOString(),
  }
  const { data: inserted, error } = await (db as any).from('form_files').insert(row).select(FILE_COLUMNS).single()
  if (error || !inserted) {
    await provider.delete(FORM_FILES_BUCKET, [key]).catch(() => {})
    throw dbError(error, 'The file could not be recorded')
  }
  return presentFormFile(inserted as FormFileRow)
}

/* ── Direct-to-storage uploads ───────────────────────────────────────── */

/** How long a direct upload may take between init and complete (limit uploads.direct_upload_window_minutes: FORM_ATTACHMENT_UPLOAD_WINDOW_MINUTES, default 15). */
export function uploadWindowMinutes(): number {
  return limitValue('uploads.direct_upload_window_minutes')
}

export interface InitDirectUploadInput {
  context: UploadContext
  field_key: string
  name: string
  /** Size of the file the browser will send. */
  size: number
}

export type InitDirectUploadResult =
  | { mode: 'direct'; file_id: string; upload: { url: string; method: 'PUT'; headers: Record<string, string> }; expires_at: string }
  /** Send the file through the app (POST …/files), at most `max_bytes`. */
  | { mode: 'server'; max_bytes: number }

/**
 * Start a direct upload: the same authorisation, limits and quota as the
 * server path, checked on the declared name and size; an `uploading`
 * form_files row (uploader, context, field, the window's expiry) and a
 * signed URL from the storage provider for exactly that object. Providers
 * without signed uploads answer `{ mode: 'server' }` (send it through the app).
 */
export async function initDirectUpload(ctx: ServiceContext, input: InitDirectUploadInput): Promise<InitDirectUploadResult> {
  // Anonymous visitors always send their (small) files through the app, where every byte is checked first.
  if (!ctx.actorId) {
    assertAnonymousUploads(ctx)
    return { mode: 'server', max_bytes: Math.min(ctx.anonymous!.uploads.maxBytes, streamedUploadMaxBytes()) }
  }
  const db = await serviceRoleClient(ctx)
  const { field, contextId, repeated } = await resolveUploadField(ctx, db, input.context, String(input.field_key ?? ''))
  await rateLimited(ctx)
  const size = Number(input.size)
  if (!Number.isInteger(size) || size <= 0) throw ServiceError.validation('The file is empty')
  const limits = attachmentLimits(uploadConfigFor(field), { required: field.required, instanceMaxMb: instanceMaxMb(ctx.tenantId) })
  if (size > limits.maxFileBytes) throw tooLarge(limits.maxFileBytes)
  const name = sanitizeFileName(input.name)
  const ext = fileExtension(name)
  if (BLOCKED_EXTENSIONS.has(ext) || !isTypeAllowed(uploadConfigFor(field), ext, kindForExtension(ext))) {
    throw new ServiceError('validation_error', ext ? `.${ext} files are not allowed here` : 'Files without an extension are not allowed here', { status: 415 })
  }
  await checkUploadQuota(ctx, db, input.context, contextId, field, limits.maxFiles, repeated)

  const provider = await storage()
  const server = (): InitDirectUploadResult => {
    if (size > streamedUploadMaxBytes()) throw streamedTooLarge()
    return { mode: 'server', max_bytes: streamedUploadMaxBytes() }
  }
  if (typeof provider.createUploadUrl !== 'function') return server()
  const id = crypto.randomUUID()
  const key = storageKeyFor(ctx, input.context, contextId, id, name)
  const contentType = kindForExtension(ext)?.mime ?? 'application/octet-stream'
  const expiresAt = new Date(Date.now() + uploadWindowMinutes() * 60_000).toISOString()
  const { error } = await (db as any).from('form_files').insert({
    id,
    tenant_id: ctx.tenantId,
    storage_key: key,
    name,
    size,
    mime_type: contentType,
    checksum_sha256: '0'.repeat(64),
    uploaded_by: ctx.actorId,
    context_kind: input.context.kind,
    ...contextColumns(input.context, contextId),
    field_key: storedFieldKey(field.key),
    status: 'uploading',
    created_at: new Date().toISOString(),
    expires_at: expiresAt,
  })
  if (error) throw dbError(error, 'The upload could not be started')
  try {
    const upload = await provider.createUploadUrl(FORM_FILES_BUCKET, key, { contentType, ttlSeconds: uploadWindowMinutes() * 60 })
    return { mode: 'direct', file_id: id, upload, expires_at: expiresAt }
  } catch (err) {
    await (db as any).from('form_files').delete().eq('id', id)
    console.warn('[form-files] signed upload URL failed, using the server path:', err instanceof Error ? err.message : err)
    return server()
  }
}

/**
 * Finish a direct upload: the uploader only, within the upload window. The
 * object is read back from storage and checked like a server upload (size
 * against the declared size and the limits, content by magic bytes, blocked
 * types, SVG sanitised — the object rewritten —, checksum, optional scan).
 * Pass: the row becomes `pending` with the verified facts. Fail: the object
 * and the row are deleted and the reason returned as an error.
 */
export async function completeDirectUpload(ctx: ServiceContext, fileId: string): Promise<AttachmentFile> {
  if (!ctx.actorId || !UUID_RE.test(String(fileId))) throw ServiceError.notFound('Upload not found')
  const db = await serviceRoleClient(ctx)
  const { data: row } = await (db as any).from('form_files').select(`${FILE_COLUMNS}, expires_at`).eq('id', fileId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (!row || row.uploaded_by !== ctx.actorId) throw ServiceError.notFound('Upload not found')
  if (row.status !== 'uploading') {
    if (row.status === 'pending') return presentFormFile(row as FormFileRow)
    throw ServiceError.conflict('This upload is already finished')
  }
  const provider = await storage()
  const discard = async () => {
    await provider.delete(FORM_FILES_BUCKET, [row.storage_key]).catch(() => {})
    await (db as any).from('form_files').delete().eq('id', row.id)
  }
  if (!row.expires_at || new Date(row.expires_at).getTime() < Date.now()) {
    await discard()
    throw new ServiceError('validation_error', 'The upload took too long — try again', { status: 410 })
  }
  try {
    // Re-authorise the context (the task may have closed, permissions changed).
    const context: UploadContext = row.context_kind === 'form' ? { kind: 'form', formId: row.form_id } : row.context_kind === 'task' ? { kind: 'task', taskId: row.task_id }
      : row.context_kind === 'start' ? { kind: 'start', workflowId: row.workflow_id } : { kind: 'test', workflowId: row.workflow_id }
    if (!context.kind || !(context as Record<string, unknown>)[context.kind === 'form' ? 'formId' : context.kind === 'task' ? 'taskId' : 'workflowId']) throw ServiceError.notFound('Upload not found')
    const { field } = await resolveUploadField(ctx, db, context, row.field_key)
    const limits = attachmentLimits(uploadConfigFor(field), { required: field.required, instanceMaxMb: instanceMaxMb(ctx.tenantId) })
    const head = await provider.head(FORM_FILES_BUCKET, row.storage_key)
    if (!head) throw ServiceError.validation('The file did not arrive — try again')
    if (head.size > limits.maxFileBytes) throw tooLarge(limits.maxFileBytes)
    const object = await provider.get(FORM_FILES_BUCKET, row.storage_key)
    if (!object) throw ServiceError.validation('The file did not arrive — try again')
    const bytes = await readAll(object.body)
    if (bytes.byteLength !== Number(row.size)) throw ServiceError.validation('The uploaded file is not the one that was announced — try again')
    const checked = await verifyUploadBytes(field, row.name, bytes, limits.maxFileBytes)
    // Store the verified type (and sanitised bytes) whatever the browser sent.
    if (checked.rewritten || head.contentType !== checked.mime) {
      await provider.put(FORM_FILES_BUCKET, row.storage_key, checked.body, { contentType: checked.mime, cacheControl: 'private, no-store', upsert: true })
    }
    const { data: updated, error } = await (db as any).from('form_files').update({
      size: checked.body.byteLength,
      mime_type: checked.mime,
      checksum_sha256: createHash('sha256').update(checked.body).digest('hex'),
      scan_status: checked.scan,
      status: 'pending',
      expires_at: new Date(Date.now() + pendingTtlHours() * 3_600_000).toISOString(),
    }).eq('id', row.id).eq('status', 'uploading').select(FILE_COLUMNS).single()
    if (error || !updated) throw dbError(error, 'The upload could not be recorded')
    return presentFormFile(updated as FormFileRow)
  } catch (err) {
    await discard()
    throw err
  }
}

/**
 * Remove a pending upload (the × on a file before submitting): the uploader
 * only. A task draft that already saved the file keeps it (the cleanup job
 * removes it once no saved value refers to it).
 */
export async function removePendingFormFile(ctx: ServiceContext, fileId: string): Promise<{ removed: boolean }> {
  const session = isAnonymous(ctx) ? ctx.anonymous.uploadSession ?? null : null
  if ((!ctx.actorId && !session) || !UUID_RE.test(fileId)) throw ServiceError.notFound('File not found')
  const db = await serviceRoleClient(ctx)
  const { data: row } = await (db as any).from('form_files').select(FILE_COLUMNS).eq('id', fileId).eq('tenant_id', ctx.tenantId).maybeSingle()
  const owns = row && (ctx.actorId ? row.uploaded_by === ctx.actorId : row.uploaded_by === null && row.upload_session === session && row.form_id === ctx.anonymous?.formId)
  if (!owns) throw ServiceError.notFound('File not found')
  if (row.status !== 'pending' && row.status !== 'uploading') return { removed: false }
  if (row.task_id && await taskReferences(db, ctx.tenantId, row.task_id, row.id)) return { removed: false }
  await deleteFormFileRows(db, [row as FormFileRow])
  return { removed: true }
}

/* ── Submit / save: the value rebuilt from the server's records ─────── */

export type FileValueContext =
  /** `uploadSession`: an anonymous visitor's upload key hash (actorId null). */
  | { kind: 'form'; formId: string; actorId: string | null; uploadSession?: string | null }
  | { kind: 'task'; taskId: string }
  | { kind: 'start'; workflowId: string; actorId: string | null }

/**
 * Rebuild every attachments field's value from form_files: each id must be
 * a file of this workspace and field, uploaded into this context (a
 * reusable form: by the submitter, still pending; a task: for this task).
 * Returns the rebuilt values plus `<key>_count`, or errors per field.
 * `keys` limits the fields (draft saves send some fields only).
 *
 * Repeating controls are rebuilt the same way, in place: file controls in a
 * repeating section's items (any level) and List signature columns (any
 * level, also in Lists inside sections) — a problem at its path
 * (`expenses[1].receipt`, `approvals[0].signature`) and on the field.
 *
 * `stored` (a task's saved values): a file the task already holds for the
 * same control — a signature a workflow carried over from an earlier task,
 * e.g. the rows earlier approvers signed — stays valid while it is a bound
 * upload of that control in this workspace.
 */
export async function resolveAttachmentValues(
  db: AnySupabaseClient,
  tenantId: string,
  fields: TaskFieldDef[],
  values: Record<string, unknown>,
  context: FileValueContext | null,
  keys?: string[],
  stored?: Record<string, unknown> | null,
): Promise<{ errors: Record<string, string>; values: Record<string, unknown> }> {
  const errors: Record<string, string> = {}
  const out: Record<string, unknown> = {}
  const targets = valueFields(fields).filter((f) => usesFileUploads(f) && (!keys || keys.includes(f.key)))
  // Repeating sections holding file controls and Lists with signature columns (any level): every item's / row's files re-read.
  const containers = valueFields(fields).filter((f) => holdsRepeatingFiles(f) && (!keys || keys.includes(f.key)))
  if (!targets.length && !containers.length) return { errors, values: out }
  const wanted = new Map<string, string[]>()
  for (const field of targets) wanted.set(field.key, fileIdsOf(field, values[field.key]))
  const allIds = [...new Set([...wanted.values()].flat().concat(containers.flatMap((f) => repeatingFileIds(f, values[f.key]))))]
  const rows = new Map<string, FormFileRow>()
  if (allIds.length) {
    if (!context) {
      for (const field of targets) if ((wanted.get(field.key) ?? []).length) errors[field.key] = `${field.label}: files can't be attached here`
      for (const field of containers) if (repeatingFileIds(field, values[field.key]).length) errors[field.key] = `${field.label}: files can't be attached here`
      return { errors, values: out }
    }
    const { data, error } = await (db as any).from('form_files').select(FILE_COLUMNS).eq('tenant_id', tenantId).in('id', allIds)
    if (error) throw dbError(error)
    for (const row of (data ?? []) as FormFileRow[]) rows.set(String(row.id).toLowerCase(), row)
  }
  const kept = context?.kind === 'task' && stored ? storedFileIds(fields, stored) : null
  const judge = (field: TaskFieldDef, raw: unknown) => judgeFileField(field, raw, rows, context, kept?.get(storedFieldKey(field.key)))
  for (const field of targets) {
    const judged = judge(field, values[field.key])
    if ('problem' in judged) { errors[field.key] = judged.problem; continue }
    Object.assign(out, judged.values)
  }
  const report = (top: TaskFieldDef, path: string, i: number, problem: string, noun: string) => {
    errors[path] = problem
    errors[top.key] ??= `${top.label}: ${noun} ${i + 1}: ${problem}`
  }
  // A List's rows: each signature cell rebuilt in place (nested Lists too; upload key `<list>.<column path>`).
  const rebuildRows = (listKey: string, config: ListFieldConfig | undefined, value: unknown, prefix: string[], path: string, top: TaskFieldDef): unknown => {
    if (!config || !Array.isArray(value)) return value
    return value.map((row, i) => {
      if (!isPlainObject(row)) return row
      const next: Record<string, unknown> = { ...row }
      for (const column of config.columns) {
        if (column.type === 'list' && hasSignatureColumns(column.list)) { next[column.key] = rebuildRows(listKey, column.list, row[column.key], [...prefix, column.key], `${path}[${i}].${column.key}`, top); continue }
        if (column.type !== 'signature') continue
        const cell = signatureFieldForColumn(listKey, [...prefix, column.key], column)
        const judged = judge(cell, row[column.key])
        if ('problem' in judged) { report(top, `${path}[${i}].${column.key}`, i, judged.problem, 'row'); continue }
        next[column.key] = judged.values[cell.key] ?? null
      }
      return next
    })
  }
  // Items: each inner file control's files rebuilt in place; nested sections and Lists the same way.
  const rebuildItems = (section: TaskFieldDef, value: unknown, path: string, top: TaskFieldDef): unknown => {
    if (!Array.isArray(value)) return value
    return value.map((item, i) => {
      if (!isPlainObject(item)) return item
      const next: Record<string, unknown> = { ...item }
      for (const inner of valueFields(section.repeating_section?.fields ?? [])) {
        if (inner.type === 'repeating_section') { next[inner.key] = rebuildItems(inner, item[inner.key], `${path}[${i}].${inner.key}`, top); continue }
        if (inner.type === 'list') { if (hasSignatureColumns(inner.list)) next[inner.key] = rebuildRows(inner.key, inner.list, item[inner.key], [], `${path}[${i}].${inner.key}`, top); continue }
        if (!usesFileUploads(inner)) continue
        const judged = judge(inner, item[inner.key])
        if ('problem' in judged) { report(top, `${path}[${i}].${inner.key}`, i, judged.problem, 'item'); continue }
        Object.assign(next, judged.values)
      }
      return next
    })
  }
  for (const field of containers) {
    // A Data table's change set: each signature cell of a new / changed row rebuilt in place.
    if (field.type === 'data_table') {
      const rebuilt = mapNestedSignatures(field, values[field.key], (cell, value, at) => {
        if (value === null || value === undefined || value === '') return value
        const judged = judge(cell, value)
        if ('problem' in judged) { report(field, at.path, at.index, judged.problem, 'row'); return value }
        return judged.values[cell.key] ?? null
      })
      if (!errors[field.key]) out[field.key] = rebuilt
      continue
    }
    const rebuilt = field.type === 'list'
      ? rebuildRows(field.key, field.list, values[field.key], [], field.key, field)
      : rebuildItems(field, values[field.key], field.key, field)
    if (!errors[field.key]) out[field.key] = rebuilt
  }
  return { errors, values: out }
}

/** A repeating section with a file control inside, or a List with a signature column (any level). */
function holdsRepeatingFiles(field: TaskFieldDef): boolean {
  if (field.type === 'list') return hasSignatureColumns(field.list)
  if (field.type === 'data_table') return holdsNestedSignatures(field)
  if (field.type !== 'repeating_section') return false
  return (field.repeating_section?.fields ?? []).some((f) => usesFileUploads(f) || holdsRepeatingFiles(f))
}

/** The upload ids a repeating section's items or a List's signature cells name (any level). */
function repeatingFileIds(field: TaskFieldDef, value: unknown): string[] {
  if (field.type === 'data_table') return nestedSignatureCells(field, value).flatMap((c) => fileIdsOf(c.field, c.value))
  if (!Array.isArray(value)) return []
  if (field.type === 'list') return nestedSignatureCells(field, value).flatMap((c) => fileIdsOf(c.field, c.value))
  const out: string[] = []
  for (const item of value) {
    if (!isPlainObject(item)) continue
    for (const inner of valueFields(field.repeating_section?.fields ?? [])) {
      if (usesFileUploads(inner)) out.push(...fileIdsOf(inner, item[inner.key]))
      else if (inner.type === 'repeating_section' || inner.type === 'list') out.push(...repeatingFileIds(inner, item[inner.key]))
    }
  }
  return out
}

/** The file ids a task's saved values hold, by the control's recorded key (storedFieldKey) — top level, items and rows. */
function storedFileIds(fields: TaskFieldDef[], stored: Record<string, unknown>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  const add = (field: TaskFieldDef, value: unknown) => {
    const ids = fileIdsOf(field, value)
    if (!ids.length) return
    const key = storedFieldKey(field.key)
    const set = out.get(key) ?? new Set<string>()
    for (const id of ids) set.add(id)
    out.set(key, set)
  }
  const walkItems = (section: TaskFieldDef, value: unknown) => {
    for (const item of Array.isArray(value) ? value : []) {
      if (!isPlainObject(item)) continue
      for (const inner of valueFields(section.repeating_section?.fields ?? [])) {
        if (usesFileUploads(inner)) add(inner, item[inner.key])
        else if (inner.type === 'repeating_section') walkItems(inner, item[inner.key])
        else if (inner.type === 'list') for (const c of nestedSignatureCells(inner, item[inner.key])) add(c.field, c.value)
      }
    }
  }
  for (const field of valueFields(fields)) {
    if (usesFileUploads(field)) add(field, stored[field.key])
    else if (field.type === 'repeating_section') walkItems(field, stored[field.key])
    else if (field.type === 'list' || field.type === 'data_table') for (const c of nestedSignatureCells(field, stored[field.key])) add(c.field, c.value)
  }
  return out
}

/**
 * One file field's value re-read from the upload records: the files must be
 * this field's (by key) and this context's — or, in a task, already held by
 * the task's saved values for this control (`kept`, bound uploads) — the
 * result — files, a picture, a signature (with its PNG) — and
 * `<key>_count`, or the problem.
 */
function judgeFileField(field: TaskFieldDef, raw: unknown, rows: Map<string, FormFileRow>, context: FileValueContext | null, kept?: ReadonlySet<string>): { values: Record<string, unknown> } | { problem: string } {
  const out: Record<string, unknown> = {}
  const files: AttachmentFile[] = []
  let problem: string | null = null
  for (const id of fileIdsOf(field, raw)) {
    const row = rows.get(id)
    const belongs = context && row && row.field_key === storedFieldKey(field.key) && (row.status === 'pending' || row.status === 'bound') && (
      context.kind === 'form'
        ? row.context_kind === 'form' && row.form_id === context.formId && row.status === 'pending' && (context.actorId
          ? row.uploaded_by !== null && row.uploaded_by === context.actorId
          : Boolean(context.uploadSession) && row.uploaded_by === null && row.upload_session === context.uploadSession)
        : context.kind === 'start'
          ? row.context_kind === 'start' && row.workflow_id === context.workflowId && row.status === 'pending' && row.uploaded_by !== null && row.uploaded_by === context.actorId
          : (row.context_kind === 'task' && row.task_id === context.taskId) || (row.status === 'bound' && Boolean(kept?.has(id)))
    )
    if (!belongs) { problem = `${field.label}: a file is no longer available — remove it and upload it again`; break }
    files.push(presentFormFile(row!))
  }
  if (field.type === 'image') {
    // One picture; blank (or the default picture sent back) → the field's default picture when it has one.
    if (!problem && !isImageValueShape(raw)) problem = `${field.label} must be one picture`
    problem ??= files.length ? imageValueError(field, files[0], { instanceMaxMb: instanceMaxMb() }) : null
    if (problem) return { problem }
    const blank = !normalizeImageValue(raw) || isImageDefaultValue(raw)
    out[field.key] = files[0] ?? (blank && field.image?.default_file ? imageDefaultValue(field.image.default_file) : null)
    return { values: out }
  }
  if (field.type === 'signature') {
    // The signature object with its PNG re-read from the upload record (the metadata is stamped by stampSignatureValues).
    const sig = raw === null || raw === undefined || raw === '' ? null : normalizeSignatureValue(raw)
    if (!problem && raw !== null && raw !== undefined && raw !== '' && !sig) problem = `${field.label} has an invalid signature`
    if (!problem && sig && files[0] && files[0].mime_type !== 'image/png') problem = `${field.label}: the signature must be a PNG image`
    if (!problem && sig) problem = signatureValueError(field, { ...sig, file: files[0] })
    if (problem) return { problem }
    out[field.key] = sig && files[0] ? { ...sig, file: files[0] } : null
    return { values: out }
  }
  // The raw value must be a list of file objects (a forged string or number is refused).
  const rawList = Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw]
  if (!problem && normalizeAttachmentValue(rawList).length !== rawList.length) {
    problem = `${field.label} has an invalid value`
  }
  problem ??= files.length ? attachmentsValueError(field, files) : null
  if (problem) return { problem }
  out[field.key] = files
  out[attachmentsCountKey(field.key)] = files.length
  return { values: out }
}

/** Ids of every file in the attachments fields of a value set. */
export function attachmentIdsIn(fields: TaskFieldDef[], values: Record<string, unknown> | null | undefined): string[] {
  const ids: string[] = []
  for (const field of valueFields(fields)) {
    if (usesFileUploads(field)) ids.push(...fileIdsOf(field, values?.[field.key]))
    // …and the file controls inside repeating sections' items, and List signature cells (any level).
    if (field.type === 'repeating_section' || field.type === 'list') ids.push(...repeatingFileIds(field, values?.[field.key]))
  }
  return [...new Set(ids)]
}

/** Bind files to a stored submission and / or task (never throws). */
export async function bindFormFiles(db: AnySupabaseClient, tenantId: string, ids: string[], binding: { submissionId?: string | null; taskId?: string | null }): Promise<void> {
  if (!ids.length) return
  try {
    const patch: Record<string, unknown> = { status: 'bound', bound_at: new Date().toISOString(), expires_at: null }
    if (binding.submissionId) patch.submission_id = binding.submissionId
    let query = (db as any).from('form_files').update(patch).eq('tenant_id', tenantId).in('id', ids).in('status', ['pending', 'bound'])
    // A task's files stay the task's: only rows of that task (or form rows being submitted) are touched.
    if (binding.taskId) query = query.eq('task_id', binding.taskId)
    const { error } = await query
    if (error) console.warn('[form-files] bind failed:', error.message)
  } catch (error) {
    console.warn('[form-files] bind failed:', error instanceof Error ? error.message : error)
  }
}

/* ── Download ────────────────────────────────────────────────────────── */

export async function loadFormFile(db: AnySupabaseClient, fileId: string): Promise<FormFileRow | null> {
  if (!UUID_RE.test(fileId)) return null
  const { data } = await (db as any).from('form_files').select(FILE_COLUMNS).eq('id', fileId).maybeSingle()
  return (data as FormFileRow | null) ?? null
}

/**
 * May the caller (signed in, acting in the file's workspace) download it?
 *  - the uploader, always (a pending upload: only them);
 *  - a task's file: people who can see the task (assignee, collaborators,
 *    team members, the manager chain) and tasks.view_all / tasks.manage_queue;
 *  - a submission's file: its submitter and forms.edit.
 */
/**
 * Shared work for checking many files at once (search results): the
 * workspace's reporting lines load once, and each task is checked once.
 */
export interface FileAuthzBatch {
  loadIndex: () => Promise<ReportingIndex>
  taskAnswers: Map<string, Promise<boolean>>
}

export function fileAuthzBatch(ctx: ServiceContext): FileAuthzBatch {
  let index: Promise<ReportingIndex> | null = null
  return {
    loadIndex: () => (index ??= serviceRoleClient(ctx).then((db) => loadReportingIndex(db, ctx.tenantId))),
    taskAnswers: new Map(),
  }
}

export async function authorizeFileDownload(ctx: ServiceContext, row: FormFileRow, batch?: FileAuthzBatch): Promise<boolean> {
  if (row.tenant_id !== ctx.tenantId || (row.status !== 'pending' && row.status !== 'bound') || !ctx.actorId) return false
  if (row.uploaded_by && row.uploaded_by === ctx.actorId) return true
  if (row.status === 'pending' && row.context_kind !== 'task') return false
  const db = await serviceRoleClient(ctx)
  if (row.task_id) {
    const taskId = row.task_id
    const actorId = ctx.actorId
    const check = async () => {
      const { data: task } = await (db as any).from('tasks').select('id').eq('id', taskId).eq('tenant_id', row.tenant_id).is('deleted_at', null).maybeSingle()
      if (!task) return false
      if (hasPerm(ctx, 'tasks.view_all') || hasPerm(ctx, 'tasks.manage_queue')) return true
      const { canUserSeeTask } = await import('@/lib/task-authz')
      if (await canUserSeeTask(db, row.tenant_id, actorId, taskId, batch ? { loadIndex: batch.loadIndex } : {})) return true
      // Invited viewers (read only) see the task's form files too.
      const { findTaskViewerGrant } = await import('@/lib/task-authz')
      return Boolean(await findTaskViewerGrant(db, row.tenant_id, actorId, taskId))
    }
    let answer = batch?.taskAnswers.get(taskId)
    if (!answer) {
      answer = check()
      batch?.taskAnswers.set(taskId, answer)
    }
    if (await answer) return true
  }
  if (row.submission_id) {
    if (hasPerm(ctx, 'forms.edit')) return true
    const { data: submission } = await (db as any).from('form_submissions').select('submitted_by').eq('id', row.submission_id).eq('tenant_id', row.tenant_id).maybeSingle()
    if (submission?.submitted_by && submission.submitted_by === ctx.actorId) return true
  }
  return false
}

/** The stored object (stream + metadata), or null when it is gone. */
export async function openFormFileObject(row: FormFileRow) {
  const provider = await storage()
  return provider.get(FORM_FILES_BUCKET, row.storage_key)
}

/* ── Workflow engine ─────────────────────────────────────────────────── */

export interface WorkflowFileBytes {
  name: string
  mime_type: string
  size: number
  bytes: Uint8Array
}

const ATTACHMENT_URL_RE = /(?:^|\/)attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i

/**
 * The form file a workflow value points at: a file object (`id`), its
 * authorised URL (/attachments/<id>) or its `storage://form-files/…`
 * reference. Null when the value isn't a form file.
 */
export function formFileTarget(value: unknown): { id?: string; key?: string } | null {
  if (isAttachmentFile(value)) return { id: String(value.id).toLowerCase() }
  if (typeof value !== 'string') return null
  const ref = parseStorageRef(value)
  if (ref?.bucket === FORM_FILES_BUCKET) return { key: ref.key }
  if (value.startsWith('storage://')) return null
  const match = ATTACHMENT_URL_RE.exec(value.split('#')[0])
  if (match && (value.startsWith('/') || /^https?:\/\//i.test(value))) {
    // Only this app's URLs (or relative ones) name our files.
    if (/^https?:\/\//i.test(value)) {
      const app = (configuredAppUrl() ?? '').trim()
      try { if (!app || new URL(value).origin !== new URL(app).origin) return null } catch { return null }
    }
    return { id: match[1].toLowerCase() }
  }
  return null
}

/** Largest file a workflow step reads into memory (limit uploads.workflow_file_read_max_bytes, default 50 MB). */
export function workflowFileMaxBytes(): number {
  return limitValue('uploads.workflow_file_read_max_bytes')
}

/**
 * Read a form file for a workflow run of `tenantId` (service): only that
 * workspace's files — a value naming another tenant's file is "not found".
 */
export async function readWorkflowFile(db: AnySupabaseClient, tenantId: string, value: unknown): Promise<WorkflowFileBytes | null> {
  const target = formFileTarget(value)
  if (!target || !UUID_RE.test(tenantId)) return null
  let query = (db as any).from('form_files').select(FILE_COLUMNS).eq('tenant_id', tenantId).in('status', ['pending', 'bound'])
  query = target.id ? query.eq('id', target.id) : query.eq('storage_key', target.key)
  const { data: row } = await query.maybeSingle()
  if (!row) {
    // A task attachment (same bucket, /attachments/<id> URLs): lib/services/task-attachments.ts.
    const { readTaskAttachmentForWorkflow } = await import('./task-attachments')
    return readTaskAttachmentForWorkflow(db, tenantId, target)
  }
  if (!String(row.storage_key).startsWith(`${tenantId}/`)) return null
  const provider = await storage()
  const object = await provider.get(FORM_FILES_BUCKET, row.storage_key)
  if (!object) return null
  const maxBytes = workflowFileMaxBytes()
  if (object.size > maxBytes) {
    await object.body.cancel().catch(() => {})
    throw new Error(`"${row.name}" is too large for a workflow step (${Math.round(maxBytes / 1024 / 1024)} MB at most)`)
  }
  const bytes = await readAll(object.body)
  return { name: row.name, mime_type: row.mime_type, size: bytes.byteLength, bytes }
}

/* ── Cleanup ─────────────────────────────────────────────────────────── */

async function taskReferences(db: AnySupabaseClient, tenantId: string, taskId: string, fileId: string): Promise<boolean> {
  const { data: task } = await (db as any).from('tasks').select('metadata').eq('id', taskId).eq('tenant_id', tenantId).maybeSingle()
  const meta = isPlainObject(task?.metadata) ? task!.metadata as Record<string, any> : {}
  const values = isPlainObject(meta.template_values) ? meta.template_values : {}
  return attachmentIdsIn(normalizeTaskFields(meta.fields), values).includes(fileId.toLowerCase())
}

/** Delete file rows and their stored objects (cleanup, retention purges, form deletion). */
export async function deleteFormFileRows(db: AnySupabaseClient, rows: Array<Pick<FormFileRow, 'id' | 'storage_key'>>): Promise<number> {
  if (!rows.length) return 0
  const provider = await storage()
  await provider.delete(FORM_FILES_BUCKET, rows.map((r) => r.storage_key))
  const { error } = await (db as any).from('form_files').delete().in('id', rows.map((r) => r.id))
  if (error) throw new Error(`Could not delete form files: ${error.message}`)
  return rows.length
}

/**
 * Housekeeping (job `form-files-cleanup`, every 15 minutes): pending uploads
 * past their expiry (a task draft's files that the saved values still use
 * are bound instead), orphans (status `orphaned`, or bound files whose task
 * and submission are both gone) — rows and stored objects.
 */
export async function purgeFormFiles(options: { supabase?: AnySupabaseClient; limit?: number; deadline?: number } = {}): Promise<{ deleted: number; bound: number }> {
  let db = options.supabase
  if (!db) {
    const { createServiceClient } = await import('@/lib/cron-auth')
    db = createServiceClient() as AnySupabaseClient
  }
  const limit = Math.max(1, Math.min(options.limit ?? 1000, 10_000))
  const totals = { deleted: 0, bound: 0 }
  const now = () => new Date().toISOString()
  const timeLeft = () => !options.deadline || Date.now() < options.deadline

  // Expired pending uploads.
  while (totals.deleted + totals.bound < limit && timeLeft()) {
    const { data, error } = await (db as any).from('form_files').select(FILE_COLUMNS)
      .in('status', ['uploading', 'pending']).lt('expires_at', now()).order('expires_at', { ascending: true }).limit(100)
    if (error) throw new Error(`Could not list expired uploads: ${error.message}`)
    const rows = (data ?? []) as FormFileRow[]
    if (!rows.length) break
    const keep: string[] = []
    const drop: FormFileRow[] = []
    for (const row of rows) {
      if (row.status === 'pending' && row.task_id && await taskReferences(db, row.tenant_id, row.task_id, row.id)) keep.push(row.id)
      else drop.push(row)
    }
    if (keep.length) {
      await (db as any).from('form_files').update({ status: 'bound', bound_at: now(), expires_at: null }).in('id', keep)
      totals.bound += keep.length
    }
    totals.deleted += await deleteFormFileRows(db, drop)
    if (rows.length < 100) break
  }

  // Orphans: explicitly orphaned, or bound to nothing any more.
  for (const filter of ['orphaned', 'unbound'] as const) {
    while (totals.deleted + totals.bound < limit && timeLeft()) {
      let query = (db as any).from('form_files').select(FILE_COLUMNS)
      query = filter === 'orphaned' ? query.eq('status', 'orphaned') : query.eq('status', 'bound').is('task_id', null).is('submission_id', null).is('run_id', null)
      const { data, error } = await query.limit(100)
      if (error) throw new Error(`Could not list orphaned files: ${error.message}`)
      const rows = (data ?? []) as FormFileRow[]
      if (!rows.length) break
      totals.deleted += await deleteFormFileRows(db, rows)
      if (rows.length < 100) break
    }
  }
  return totals
}

/**
 * A designer test run's User Task values (the Test runner resumes the run
 * with them): every file object in `task_data` is replaced by the server's
 * record of a file the tester uploaded in this workspace, or dropped —
 * never a client-forged reference. `<key>_count` follows each list.
 */
export async function sanitizeTestTaskFiles(db: AnySupabaseClient, tenantId: string, actorId: string | null, taskData: Record<string, unknown>): Promise<Record<string, unknown>> {
  const keys = Object.keys(taskData).filter((key) => {
    const v = taskData[key]
    // File objects only (a list of plain ids could be anything, e.g. user ids).
    return isAttachmentFile(v) || (Array.isArray(v) && v.length > 0 && v.some(isAttachmentFile)) || isSignatureLike(v)
  })
  // Rows / items (a List, a repeating section): signatures inside them (any level) are re-read the same way.
  const rowKeys = Object.keys(taskData).filter((key) => !keys.includes(key) && Array.isArray(taskData[key]) && rowSignatureIds(taskData[key]).length > 0)
  if (!keys.length && !rowKeys.length) return taskData
  const ids = [...new Set(keys.flatMap((key) => attachmentIds(isSignatureLike(taskData[key]) ? (taskData[key] as { file: unknown }).file : taskData[key])).concat(rowKeys.flatMap((key) => rowSignatureIds(taskData[key]))))]
  const rows = new Map<string, FormFileRow>()
  if (actorId && ids.length) {
    const { data } = await (db as any).from('form_files').select(FILE_COLUMNS).eq('tenant_id', tenantId).eq('uploaded_by', actorId).in('id', ids).in('status', ['pending', 'bound'])
    for (const row of (data ?? []) as FormFileRow[]) rows.set(String(row.id).toLowerCase(), row)
  }
  const out = { ...taskData }
  // A Signature: its PNG re-read; the person and the time are the tester's / now, never as sent.
  const cleanSignature = (v: unknown) => {
    const row = rows.get(attachmentIds((v as { file: unknown }).file)[0] ?? '')
    const sig = normalizeSignatureValue(v)
    return row && sig ? { file: presentFormFile(row), method: sig.method, ...(sig.typed_name ? { typed_name: sig.typed_name } : {}), signed_at: new Date().toISOString(), ...(actorId ? { user_id: actorId } : {}) } : null
  }
  const cleanRows = (list: unknown[]): unknown[] => list.map((row) => {
    if (!isPlainObject(row)) return row
    const next: Record<string, unknown> = { ...row }
    for (const [k, v] of Object.entries(row)) {
      if (isSignatureLike(v)) next[k] = cleanSignature(v)
      else if (Array.isArray(v)) next[k] = cleanRows(v)
    }
    return next
  })
  for (const key of rowKeys) out[key] = cleanRows(taskData[key] as unknown[])
  for (const key of keys) {
    const v = taskData[key]
    if (isSignatureLike(v)) {
      out[key] = cleanSignature(v)
      continue
    }
    const files = attachmentIds(v).map((id) => rows.get(id)).filter((r): r is FormFileRow => Boolean(r)).map(presentFormFile)
    // An Image field holds one file object (not a list).
    if (isAttachmentFile(v)) { out[key] = files[0] ?? null; continue }
    out[key] = files
    out[attachmentsCountKey(key)] = files.length
  }
  return out
}

/** The PNG ids of signatures inside rows / items (any level). */
function rowSignatureIds(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list.flatMap((row) => (isPlainObject(row) ? Object.values(row).flatMap((v) => (isSignatureLike(v) ? attachmentIds((v as { file: unknown }).file) : Array.isArray(v) ? rowSignatureIds(v) : [])) : []))
}

function isSignatureLike(value: unknown): boolean {
  return isPlainObject(value) && isAttachmentFile(value.file) && (value.method === 'draw' || value.method === 'type')
}

/**
 * A request body that names a form attachment (its /attachments/<id> link,
 * its storage reference, or a file object as JSON — what a file input of a
 * Call Reference / storage connector upload becomes) → the file's bytes and
 * MIME type, read for `tenantId` only. Null when the body isn't a form file.
 */
export async function readFormFileBody(body: string, tenantId: string | null | undefined): Promise<{ bytes: Uint8Array; mime_type: string; name: string } | null> {
  if (!tenantId || typeof body !== 'string' || body.length > 4096) return null
  let value: unknown = body.trim()
  if (typeof value === 'string' && value.startsWith('{')) {
    try { value = JSON.parse(value) } catch { /* not JSON */ }
  }
  if (!formFileTarget(value)) return null
  const { createServiceClient } = await import('@/lib/cron-auth')
  const file = await readWorkflowFile(createServiceClient() as AnySupabaseClient, tenantId, value)
  if (!file) throw new Error('The attached file was not found (or belongs to another workspace)')
  return { bytes: file.bytes, mime_type: file.mime_type, name: file.name }
}

/**
 * Upload operations whose body template is JSON but whose API takes
 * multipart (Box `multipart/form-data`: `attributes` + `file`; Google Drive
 * `multipart/related`: metadata + media): when a field of the JSON names a
 * form attachment, build the real multipart body — the other fields as the
 * metadata, the file's bytes as the file part. Null when no field names a
 * form file (the body is sent as before).
 */
export async function buildFormFileMultipart(body: string, contentType: string, tenantId: string | null | undefined): Promise<{ body: FormData | Uint8Array; contentType: string | null } | null> {
  if (!tenantId || !body.trim().startsWith('{')) return null
  let json: Record<string, unknown>
  try { json = JSON.parse(body) } catch { return null }
  if (!isPlainObject(json)) return null
  const fileKeys = Object.keys(json).filter((key) => formFileTarget(json[key]))
  if (!fileKeys.length) return null
  const { createServiceClient } = await import('@/lib/cron-auth')
  const db = createServiceClient() as AnySupabaseClient
  const files = new Map<string, WorkflowFileBytes>()
  for (const key of fileKeys) {
    const file = await readWorkflowFile(db, tenantId, json[key])
    if (!file) throw new Error('The attached file was not found (or belongs to another workspace)')
    files.set(key, file)
  }
  const meta: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(json)) if (!files.has(key)) meta[key] = value

  if (/^multipart\/related/i.test(contentType)) {
    const file = files.get(fileKeys[0])!
    if (typeof meta.mimeType === 'string' && (!meta.mimeType || meta.mimeType === 'application/octet-stream')) meta.mimeType = file.mime_type
    if (typeof meta.name === 'string' && !meta.name) meta.name = file.name
    const boundary = `ut-${crypto.randomUUID()}`
    const enc = new TextEncoder()
    const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${file.mime_type}\r\n\r\n`)
    const tail = enc.encode(`\r\n--${boundary}--\r\n`)
    const out = new Uint8Array(head.length + file.bytes.length + tail.length)
    out.set(head, 0)
    out.set(file.bytes, head.length)
    out.set(tail, head.length + file.bytes.length)
    return { body: out, contentType: `multipart/related; boundary=${boundary}` }
  }
  const form = new FormData()
  for (const [key, value] of Object.entries(meta)) form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
  for (const [key, file] of files) form.append(key, new Blob([file.bytes as unknown as BlobPart], { type: file.mime_type }), file.name)
  // fetch sets multipart/form-data with its boundary.
  return { body: form, contentType: null }
}


/**
 * A run started from a start form: its uploads (context `start`, this
 * workflow, still pending) are bound to the run (the engine calls this when
 * the run row exists — async starts get it from the queue). Deleting the run
 * then orphans them. Never throws.
 */
export async function bindStartRunFiles(db: AnySupabaseClient, tenantId: string, workflowId: string, runId: string, variables: Record<string, unknown> | null | undefined): Promise<void> {
  try {
    const ids = new Set<string>()
    for (const value of Object.values(variables ?? {})) {
      const list = Array.isArray(value) ? value : [value]
      for (const entry of list) if (isAttachmentFile(entry)) ids.add(String(entry.id).toLowerCase())
    }
    if (!ids.size) return
    await (db as any).from('form_files').update({ status: 'bound', run_id: runId, bound_at: new Date().toISOString(), expires_at: null })
      .eq('tenant_id', tenantId).eq('workflow_id', workflowId).eq('context_kind', 'start').eq('status', 'pending').in('id', [...ids])
  } catch (error) {
    console.warn('[form-files] binding start files failed:', error instanceof Error ? error.message : error)
  }
}

/* ── API / MCP / CLI uploads ─────────────────────────────────────────── */

export interface ApiUploadInput {
  task_id?: string
  form_id?: string
  /** A workflow's start form. */
  workflow_id?: string
  field_key: string
  name: string
  size?: number
  content_base64?: string
}

export type ApiUploadResult = { mode: 'uploaded'; file: AttachmentFile } | InitDirectUploadResult

function apiUploadContext(input: ApiUploadInput): UploadContext {
  const given = [input.task_id && 'task', input.form_id && 'form', input.workflow_id && 'workflow'].filter(Boolean)
  if (given.length !== 1) throw ServiceError.validation('Pass exactly one of task_id, form_id or workflow_id')
  if (input.task_id) return { kind: 'task', taskId: input.task_id }
  if (input.form_id) return { kind: 'form', formId: input.form_id }
  return { kind: 'start', workflowId: input.workflow_id! }
}

/**
 * POST /files/uploads (REST, MCP, CLI, SDK): the content in the request
 * (base64; checked and stored at once), or a direct upload (signed URL, then
 * complete). Same contexts, permissions and checks as the browser.
 */
export async function apiUploadFile(ctx: ServiceContext, input: ApiUploadInput): Promise<ApiUploadResult> {
  if (!ctx.actorId) throw ServiceError.forbidden('Forbidden: uploads need a user-bound credential (a personal API key, OAuth or a signed-in user)')
  const context = apiUploadContext(input)
  if (typeof input.content_base64 === 'string' && input.content_base64.length) {
    const clean = input.content_base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) throw ServiceError.validation('content_base64 is not valid base64')
    const bytes = new Uint8Array(Buffer.from(clean, 'base64'))
    const file = await uploadFormFile(ctx, { context, field_key: input.field_key, name: input.name, bytes, declared_size: input.size ?? null })
    return { mode: 'uploaded', file }
  }
  if (!input.size) throw ServiceError.validation('Pass content_base64, or size to start a direct upload')
  return initDirectUpload(ctx, { context, field_key: input.field_key, name: input.name, size: input.size })
}
