/**
 * An app prompt's email preview (lib/apps/prompt-preview.ts): the email the
 * prompt's action would send, rendered on the server from the prompt values —
 * only for a preview SAVED on the page / app (found by its content in the
 * saved page or the app's rules; the request's copy only identifies it), as
 * the signed-in person:
 *
 *  - reference: read through the shared widget read path
 *    (lib/services/app-reference-source.ts readReferenceSource — the same
 *    rules as the prompt's reference pickers, lib/services/app-prompt-
 *    options.ts): View integrations or the preview's allow_viewers,
 *    integration grants, declared inputs only, the executor's readOnly flag,
 *    cache and rate limit. A reference that writes is refused before it runs
 *    (reference risk write / destructive, custom write kinds). Prompt and row
 *    values reach the inputs as page values, never as designer-fixed ones.
 *    Credentials, URLs and the rest of the response stay on the server.
 *  - template: rendered with the email template rules (values escaped;
 *    {{{x}}} raw and sanitised).
 *
 * The HTML returned is sanitised (sanitizeEmailHtml); the browser shows it in
 * the sandboxed EmailPreview. Nothing is sent.
 */

import { ServiceError, type ServiceContext } from './context'
import { getApp, getPresentedPage, type PreviewOptions } from './apps'
import { readReferenceSource } from './app-reference-source'
import { canonicalJson, emailFromRecord, findSavedPromptPreview, previewReferenceInputs, type PreviewedEmail, type PromptPreview } from '@/lib/apps/prompt-preview'
import { sanitizeEmailHtml } from '@/lib/email-templates'
import { emailSubjectLine, renderEmailTemplate } from '@/lib/email-editor/render'

/* eslint-disable @typescript-eslint/no-explicit-any -- saved configs are walked as JSON */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const PROMPT_PREVIEW_HTML_MAX = 500_000
/** Longest input value a preview reference gets (a message body; widgets keep 400). */
export const PROMPT_PREVIEW_INPUT_MAX = 20_000

export interface PromptPreviewInput {
  app: string
  page: string
  /** The prompt's preview config as the page has it (identifies the saved one). */
  preview: unknown
  /** The prompt values (text). */
  values: Record<string, string>
  /** A row action: the row it was clicked on. */
  row?: Record<string, unknown> | null
  filters?: Record<string, unknown>
  draft?: boolean | null
  as_role?: 'viewer' | 'contributor' | null
}

/** The saved preview the request names, from the page (layout, rules) or the app's rules; 404 when it isn't there. */
export async function savedPromptPreview(ctx: ServiceContext, input: Pick<PromptPreviewInput, 'app' | 'page' | 'preview' | 'draft' | 'as_role'>): Promise<PromptPreview> {
  const options: PreviewOptions = { draft: !!input.draft, as_role: input.as_role ?? null }
  const wanted = canonicalJson(input.preview)
  const page = await getPresentedPage(ctx, input.app, input.page, options)
  let saved = findSavedPromptPreview(page, wanted)
  if (!saved) {
    const app = await getApp(ctx, input.app, { version: options.draft ? 'draft' : 'published' }).catch(() => null)
    saved = app ? findSavedPromptPreview((app as any).rules, wanted) : null
  }
  if (!saved) throw ServiceError.notFound('This preview is not on the page')
  return saved
}

/** Render a saved preview's template from the prompt values (pure). */
export function renderPromptTemplate(template: NonNullable<PromptPreview['template']>, scope: { prompt: Record<string, string>; row?: Record<string, unknown> | null; filters?: Record<string, unknown> }): PreviewedEmail {
  const variables: Record<string, unknown> = { prompt: scope.prompt, row: scope.row ?? {}, filter: scope.filters ?? {} }
  const rendered = renderEmailTemplate({ subject: template.subject, html_body: template.html, text_body: template.text ?? '' }, { variables })
  return { subject: rendered.subject, html: rendered.html, text: rendered.text, to: '', from: '' }
}

export async function promptPreview(ctx: ServiceContext, input: PromptPreviewInput): Promise<PreviewedEmail> {
  if (ctx.authKind !== 'session') throw ServiceError.forbidden('App prompts act as the signed-in person')
  const saved = await savedPromptPreview(ctx, input)
  const values = Object.fromEntries(Object.entries(input.values ?? {}).slice(0, 20).map(([k, v]) => [k, String(v ?? '').slice(0, 20_000)]))
  const row = input.row && typeof input.row === 'object' && !Array.isArray(input.row) ? input.row : null
  const filters = (input.filters ?? {}) as Record<string, unknown>

  let email: PreviewedEmail | null
  if (saved.kind === 'text') return textPreview(ctx, input, saved, values, row, filters)
  if (saved.template) {
    email = renderPromptTemplate(saved.template, { prompt: values, row, filters })
  } else {
    if (!saved.reference_id || !UUID_RE.test(saved.reference_id)) throw ServiceError.validation('Unknown reference')
    const mapped = previewReferenceInputs(saved.reference_inputs ?? {}, { prompt: values, row })
    const read = await readReferenceSource(ctx, {
      reference_id: saved.reference_id, reference_inputs: mapped.inputs, results_path: saved.results_path ?? null, allow_viewers: !!saved.allow_viewers, cache_ttl_s: 0,
    }, { filters: { ...filters, ...mapped.filters } as never, widgetKey: `${input.app}:${input.page}:prompt-preview:${saved.reference_id}`, preview: !!input.draft }, { cap: 1, inputMax: PROMPT_PREVIEW_INPUT_MAX, what: 'an email preview only reads (use a read-only reference, e.g. Call Callable Function (Read))' })
    if ('type' in read) throw ServiceError.validation(read.reason)
    email = emailFromRecord(read.single ?? read.records[0] ?? null, saved)
    if (!email) throw ServiceError.validation('The preview reference returned no email HTML (check html_field and results_path)')
  }
  const html = sanitizeEmailHtml(email.html)
  if (html.length > PROMPT_PREVIEW_HTML_MAX) throw ServiceError.validation('The email is too large to preview')
  return { subject: emailSubjectLine(email.subject).slice(0, 900), html, text: email.text.slice(0, 200_000), to: email.to.slice(0, 2000), from: email.from.slice(0, 400) }
}

/** A text preview's answer: the rendered body and the validity line. */
export interface PreviewedText { kind: 'text'; body: string; status: string | null; ok: boolean | null }

/** The body and status of a text preview from the reference's record (pure). */
export function textFromRecord(r: Record<string, unknown> | null, saved: Pick<PromptPreview, 'body_field' | 'status_field' | 'status_labels'>): PreviewedText | null {
  if (!r) return null
  const pickAt = (path: string) => path.replace(/\[(\d+)\]/g, '.$1').split('.').reduce((v: any, k) => (v == null || k === '__proto__' ? undefined : v[k]), r as any)
  const raw = saved.body_field ? pickAt(saved.body_field) : (r.rendered ?? r.body ?? r.text)
  if (raw === undefined || raw === null) return null
  const body = (typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2)).slice(0, 100_000)
  const st = saved.status_field ? pickAt(saved.status_field) : undefined
  const ok = typeof st === 'boolean' ? st : null
  const labels = saved.status_labels ?? { true: 'Valid', false: 'Not valid' }
  const status = st === undefined || st === null ? null : typeof st === 'boolean' ? (st ? labels.true : labels.false) : String(st).slice(0, 200)
  return { kind: 'text', body, status, ok }
}

async function textPreview(ctx: ServiceContext, input: PromptPreviewInput, saved: PromptPreview, values: Record<string, string>, row: Record<string, unknown> | null, filters: Record<string, unknown>): Promise<any> {
  if (!saved.reference_id || !UUID_RE.test(saved.reference_id)) throw ServiceError.validation('Unknown reference')
  const mapped = previewReferenceInputs(saved.reference_inputs ?? {}, { prompt: values, row })
  const read = await readReferenceSource(ctx, {
    reference_id: saved.reference_id, reference_inputs: mapped.inputs, results_path: saved.results_path ?? null, allow_viewers: !!saved.allow_viewers, cache_ttl_s: 0,
  }, { filters: { ...filters, ...mapped.filters } as never, widgetKey: `${input.app}:${input.page}:prompt-preview:${saved.reference_id}`, preview: !!input.draft }, { cap: 1, inputMax: PROMPT_PREVIEW_INPUT_MAX, what: 'a preview only reads (use a read-only reference)' })
  if ('type' in read) throw ServiceError.validation(read.reason)
  const out = textFromRecord((read.single ?? read.records[0] ?? null) as Record<string, unknown> | null, saved)
  if (!out) throw ServiceError.validation('The preview reference returned no body (check body_field and results_path)')
  return out
}

