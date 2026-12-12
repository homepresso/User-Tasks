/**
 * Email previews rendered on the server: renderEmailPreview renders a Send
 * Email step, a workflow notification or an email template draft with
 * sample or recent-run values, through EXACTLY the render path of the real
 * send — lib/email-editor/render.ts renderSendEmailStep, the function the
 * workflow engine's send_email node calls, with the template loaded by the
 * same loader (lib/email-templates loadEmailTemplate) and the same app_url
 * default. It never sends: this module does not import the email provider.
 *
 * Authz: the permission to edit what is previewed — templates and Send Email
 * steps are workflow building blocks, so workflows.edit or workflows.create
 * (lib/services/email-templates.ts). Values from a recent run need that run
 * to be in the caller's run scope (lib/services/run-visibility.ts), the same
 * rule as opening the run.
 */

import { getDb, requireAny, ServiceError, type ServiceContext } from './context'
import { dbError } from './_shared'
import { applyScope, requireVisibleRun, resolveRunScope, runScopeFilter } from './run-visibility'
import { loadEmailTemplate, sanitizeEmailHtml, htmlToPlainText } from '@/lib/email-templates'
import { renderSendEmailStep, type RenderableTemplate, type TemplateVariableMappings } from '@/lib/email-editor/render'
import { mappingFilled, sampleValues, templateVariables } from '@/lib/email-editor/variables'
import { resolveExpression, type ExpressionContext } from '@/lib/expression-resolver'
import { configuredAppUrl } from '@/lib/config/bootstrap'

/* eslint-disable @typescript-eslint/no-explicit-any -- run variables are free-form JSON */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const EMAIL_PREVIEW_PERMISSIONS = ['workflows.edit', 'workflows.create'] as const
export const EMAIL_PREVIEW_LIMITS = { subject: 2000, html: 250_000, text: 100_000, address: 2000 } as const

export interface EmailPreviewInput {
  /** A saved template (the step's email_template_id / a User Task's notification_template_id). */
  template_id?: string | null
  /** A template draft (the template editor's unsaved content); ignored when template_id is set. */
  template?: { subject: string; html_body: string; text_body?: string | null; variables?: unknown } | null
  /** Custom subject / HTML body (a Send Email step without a template). */
  subject?: string | null
  body?: string | null
  to?: string | null
  from?: string | null
  reply_to?: string | null
  /** The step's variable mappings (template_variables: variable → expression). */
  mappings?: Record<string, unknown> | null
  /** Sample values ({{name}}, {{form.x}}, …): built-in samples, or values added on top of a run's. */
  variables?: Record<string, unknown> | null
  /** Sample task record ({{task.title}}). */
  task?: Record<string, unknown> | null
  /** Use the variables of this run (in the caller's run scope) as the values. */
  run_id?: string | null
}

export interface EmailPreviewResult {
  subject: string
  html: string
  text: string
  to: string
  from: string
  reply_to: string
  template: { id: string; name: string } | null
  /** Where the values came from. */
  values: 'sample' | 'run'
}

const cap = (value: unknown, max: number) => String(value ?? '').slice(0, max)

/**
 * Render an email exactly as it would be sent, with sample or run values.
 * Nothing is sent and nothing is stored.
 */
export async function renderEmailPreview(ctx: ServiceContext, input: EmailPreviewInput): Promise<EmailPreviewResult> {
  requireAny(ctx, EMAIL_PREVIEW_PERMISSIONS)
  const db = getDb(ctx)

  let template: (RenderableTemplate & { id?: string; name?: string }) | null = null
  if (input.template_id) {
    if (!UUID_RE.test(input.template_id)) throw ServiceError.validation('Unknown email template')
    template = await loadEmailTemplate(db, ctx.tenantId, input.template_id)
    if (!template) throw ServiceError.notFound('Email template not found')
  } else if (input.template) {
    // A draft: sanitised as saving it would be (lib/services/email-templates.ts).
    const html = sanitizeEmailHtml(input.template.html_body).trim()
    if (html.length > EMAIL_PREVIEW_LIMITS.html) throw ServiceError.validation('Template content is too large')
    template = {
      subject: cap(input.template.subject, EMAIL_PREVIEW_LIMITS.subject),
      html_body: html,
      text_body: cap(input.template.text_body, EMAIL_PREVIEW_LIMITS.text).trim() || htmlToPlainText(html),
      variables: input.template.variables,
    }
  }
  if (!template && String(input.body ?? '').length > EMAIL_PREVIEW_LIMITS.html) throw ServiceError.validation('The email body is too large')

  const runVariables = input.run_id ? await runSampleVariables(ctx, input.run_id) : null
  const appUrl = (configuredAppUrl() ?? '').replace(/\/+$/, '')
  // Sample values: the built-in variables' samples and the template's declared samples first.
  const samples = runVariables ? {} : sampleValues(template ? templateVariables(template, template.variables) : null, {}, appUrl || 'https://app.example.com')
  const variables: Record<string, any> = { ...samples, ...(input.variables ?? {}), ...(runVariables ?? {}) }
  // As the send_email node does before rendering.
  if (!variables.app_url) variables.app_url = appUrl
  const mappings = runVariables ? input.mappings ?? null : sampleMappings(input.mappings, { variables })

  const rendered = renderSendEmailStep(
    {
      to: cap(input.to, EMAIL_PREVIEW_LIMITS.address),
      from: cap(input.from, EMAIL_PREVIEW_LIMITS.address),
      reply_to: cap(input.reply_to, EMAIL_PREVIEW_LIMITS.address),
      subject: cap(input.subject, EMAIL_PREVIEW_LIMITS.subject),
      body: input.body ?? '',
      template_variables: mappings,
    },
    { variables, ...(input.task ? { task: input.task as Record<string, any> } : {}) },
    template,
  )
  return {
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text || htmlToPlainText(rendered.html),
    to: rendered.to,
    from: rendered.from,
    reply_to: rendered.replyTo,
    template: template && input.template_id ? { id: String(template.id ?? input.template_id), name: String(template.name ?? 'Template') } : null,
    values: runVariables ? 'run' : 'sample',
  }
}

/** A run's variables (sample values for a preview): the run must be in the caller's run scope. */
export async function runSampleVariables(ctx: ServiceContext, runId: string): Promise<Record<string, unknown>> {
  requireAny(ctx, EMAIL_PREVIEW_PERMISSIONS)
  if (!UUID_RE.test(runId)) throw ServiceError.validation('Unknown run')
  const { data, error } = await (getDb(ctx) as any).from('workflow_runs').select('id, workflow_id, variables').eq('tenant_id', ctx.tenantId).eq('id', runId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Run not found')
  await requireVisibleRun(ctx, { id: String(data.id), workflow_id: data.workflow_id ?? null })
  const v = data.variables
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export interface EmailSampleRun { id: string; workflow_id: string; workflow_name: string | null; title: string | null; status: string; started_at: string }

/**
 * Recent runs whose values a preview can use (newest first; the caller's
 * run scope; optionally one workflow). No run access → an empty list.
 */
export async function listEmailSampleRuns(ctx: ServiceContext, input: { workflow_id?: string | null; limit?: number | null } = {}): Promise<EmailSampleRun[]> {
  requireAny(ctx, EMAIL_PREVIEW_PERMISSIONS)
  let scope
  try { scope = await resolveRunScope(ctx) } catch (e) { if (e instanceof ServiceError) return []; throw e }
  const limit = Math.max(1, Math.min(25, Number(input.limit) || 10))
  let query = (getDb(ctx) as any).from('workflow_runs').select('id, workflow_id, title, status, started_at, workflow:workflows(name)').eq('tenant_id', ctx.tenantId)
  if (input.workflow_id) {
    if (!UUID_RE.test(input.workflow_id)) throw ServiceError.validation('Unknown workflow')
    query = query.eq('workflow_id', input.workflow_id)
  }
  const { data, error } = await applyScope(query, runScopeFilter(scope)).order('started_at', { ascending: false }).limit(limit)
  if (error) throw dbError(error)
  return ((data ?? []) as any[]).map((r) => ({
    id: String(r.id), workflow_id: String(r.workflow_id), workflow_name: r.workflow?.name ?? null,
    title: r.title ?? null, status: String(r.status ?? ''), started_at: String(r.started_at ?? ''),
  }))
}

/**
 * With sample values, a mapping whose expression reads nothing (a form field
 * or step output only a run has) is left out, so the template's declared
 * sample shows instead of a blank. Literal text stays as written.
 */
export function sampleMappings(mappings: TemplateVariableMappings | null | undefined, ctx: ExpressionContext): TemplateVariableMappings | null {
  if (!mappings || typeof mappings !== 'object') return null
  const out: TemplateVariableMappings = {}
  for (const [name, expression] of Object.entries(mappings)) {
    if (!mappingFilled(expression)) continue
    if (typeof expression !== 'string' || !expression.includes('{{')) { out[name] = expression; continue }
    const value = resolveExpression(expression, ctx)
    if (value !== undefined && value !== null && String(value).trim() !== '') out[name] = expression
  }
  return out
}
