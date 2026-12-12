import { z } from 'zod'

/**
 * A prompt's optional preview step (pure, client-safe; zod only so
 * lib/apps/schema-base.ts can import it without a cycle):
 * __tests__/app-prompt-preview.test.ts.
 *
 * For a button / row action / rule prompt whose action sends an email: the
 * person fills the prompt → Preview shows the email (components/email-
 * templates/email-preview.tsx) → Back to edit, or Send. With `required`,
 * Send is enabled only after a preview of the current values.
 *
 * The email comes from the server, never from the browser
 * (lib/services/app-prompt-preview.ts), for the preview SAVED on the page /
 * app (its config is taken from the saved page, never from the request):
 *
 *  - reference: an API reference that renders the email from the prompt
 *    values. It must be a READ (a reference that writes is refused — the
 *    reference risk / custom write kinds, lib/integrations/reference-
 *    changes.ts; e.g. Firebase "Call Callable Function (Read)"), read with
 *    the same rules as the prompt's reference pickers (View integrations or
 *    allow_viewers, integration grants, declared inputs only, the executor's
 *    readOnly flag). reference_inputs are text with {{prompt.<field>}}
 *    (or {{prompt.<field>|json}}: a JSON string literal, quotes and newlines
 *    escaped, for an input a JSON body takes unquoted),
 *    {{row.<key>}} (the row a row action was clicked on), {{page.<filter>}} /
 *    {{filter.<id>}}, {{var.<name>}}, {{me_id}}, {{me_email}}; those values
 *    are never treated as designer-fixed (identity inputs stay untrusted).
 *    The fields of the result (at results_path; the first row of a list)
 *    give html (html_field), subject, text, to and from.
 *  - template: { subject, html, text? } rendered on the server from the
 *    prompt values with the email template rules — {{prompt.x}},
 *    {{row.x}}, {{filter.x}} are HTML-escaped; {{{prompt.x}}} is raw,
 *    sanitised HTML.
 */

const fieldPath = z.string().trim().regex(/^[A-Za-z0-9_.[\]-]{1,80}$/, 'A field path, e.g. data.html')
const inputName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/)

export const promptPreviewSchema = z.object({
  /** email: the email step; text: a rendered text body (a webhook payload, a JSON document) with an optional validity line. */
  kind: z.enum(['email', 'text']).default('email'),
  /** text: the result field holding the body (default "rendered", then "body", "text"). */
  body_field: fieldPath.nullable().optional(),
  /** text: a result field for the line under the body — true / false shows status_labels, text shows as is (e.g. validJson). */
  status_field: fieldPath.nullable().optional(),
  status_labels: z.object({ true: z.string().max(60), false: z.string().max(60) }).strict().optional(),
  /** text: button (a Preview step, default) or live (a pane under the fields, refreshed as values change). */
  trigger: z.enum(['button', 'live']).optional(),
  /** The preview button's text (default "Preview"). */
  label: z.string().trim().max(40).nullable().optional(),
  /** Send is enabled only after the current values were previewed. */
  required: z.boolean().optional(),
  reference_id: z.string().max(64).nullable().optional(),
  reference_inputs: z.record(inputName, z.string().max(2000)).optional(),
  results_path: z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/).nullable().optional(),
  html_field: fieldPath.nullable().optional(),
  subject_field: fieldPath.nullable().optional(),
  text_field: fieldPath.nullable().optional(),
  to_field: fieldPath.nullable().optional(),
  from_field: fieldPath.nullable().optional(),
  /** App viewers without View integrations may run the preview reference (like a picker's allow_viewers). */
  allow_viewers: z.boolean().optional(),
  template: z.object({
    subject: z.string().max(500),
    html: z.string().max(50_000),
    text: z.string().max(20_000).nullable().optional(),
  }).strict().nullable().optional(),
}).strict().superRefine((p, ctx) => {
  const hasRef = !!p.reference_id
  const hasTemplate = !!p.template
  if (hasRef === hasTemplate) ctx.addIssue({ code: 'custom', message: 'A preview needs either reference_id (with html_field) or template — not both', path: hasRef ? ['template'] : ['reference_id'] })
  if (p.kind !== 'text' && hasRef && !p.html_field) ctx.addIssue({ code: 'custom', message: 'html_field is required with reference_id (the result field holding the email HTML)', path: ['html_field'] })
  if (p.kind === 'text' && !hasRef) ctx.addIssue({ code: 'custom', message: 'A text preview reads an API reference (reference_id)', path: ['reference_id'] })
})
export type PromptPreview = z.output<typeof promptPreviewSchema>

/** Stable JSON (sorted keys): the saved preview is found by its content. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/** The saved prompt preview equal to `wanted` anywhere in a saved config (a prompt: fields + preview), or null. */
export function findSavedPromptPreview(node: unknown, wanted: unknown, depth = 0): PromptPreview | null {
  const target = typeof wanted === 'string' ? wanted : canonicalJson(wanted)
  if (!node || typeof node !== 'object' || depth > 14) return null
  if (Array.isArray(node)) { for (const n of node) { const f = findSavedPromptPreview(n, target, depth + 1); if (f) return f } return null }
  const o = node as Record<string, unknown>
  if (Array.isArray(o.fields) && o.preview && typeof o.preview === 'object' && canonicalJson(o.preview) === target) {
    const parsed = promptPreviewSchema.safeParse(o.preview)
    return parsed.success ? parsed.data : null
  }
  for (const v of Object.values(o)) { const f = findSavedPromptPreview(v, target, depth + 1); if (f) return f }
  return null
}

const TOKEN = /\{\{\s*(prompt|row|page)\.([A-Za-z0-9_][A-Za-z0-9_.-]{0,79})\s*(\|\s*json\s*)?\}\}/g
const FILTER_ID = /^[a-z][a-z0-9_]{0,39}$/

/**
 * Preview reference inputs → inputs the shared reference reader resolves
 * (lib/apps/reference-source.ts): every {{prompt.x}} / {{row.x}} value is
 * passed as a page value under a generated key ({{filter:var.__pvN}}), so it
 * reaches only the inputs that name it and is never mistaken for a value the
 * designer fixed; {{page.<filter>}} reads the page filter ({{filter:<id>}}).
 */
export function previewReferenceInputs(
  inputs: Record<string, string> | null | undefined,
  values: { prompt: Record<string, string>; row: Record<string, unknown> | null | undefined },
): { inputs: Record<string, string>; filters: Record<string, string> } {
  const filters: Record<string, string> = {}
  const keys = new Map<string, string>()
  const out: Record<string, string> = {}
  for (const [name, raw] of Object.entries(inputs ?? {})) {
    out[name] = String(raw).replace(TOKEN, (whole, scope: string, path: string, json?: string) => {
      if (scope === 'page') return FILTER_ID.test(path) ? `{{filter:${path}}}` : ''
      const id = `${scope}.${path}${json ? '|json' : ''}`
      let key = keys.get(id)
      if (!key) {
        key = `var.__pv${keys.size}`
        keys.set(id, key)
        const v = scope === 'prompt' ? values.prompt[path] : pickPath(values.row ?? {}, path)
        const text = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
        // |json: the value as a JSON string literal (quotes, newlines escaped) for an input placed in a JSON body unquoted.
        filters[key] = json ? JSON.stringify(text) : text
      }
      return `{{filter:${key}}}`
    })
  }
  return { inputs: out, filters }
}

/** A dotted path of a record (a.b.0.c). */
export function pickPath(record: unknown, path: string): unknown {
  return path.split('.').filter(Boolean).reduce<unknown>((v, k) => (v === null || v === undefined || typeof v !== 'object' ? undefined : (v as Record<string, unknown>)[k]), record)
}

export interface PreviewedEmail { subject: string; html: string; text: string; to: string; from: string }

const textOf = (v: unknown): string => (v === null || v === undefined ? '' : Array.isArray(v) ? v.map(textOf).filter(Boolean).join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v))

/** The email in a reference result (the configured fields; html required). */
export function emailFromRecord(record: Record<string, unknown> | null | undefined, p: Pick<PromptPreview, 'html_field' | 'subject_field' | 'text_field' | 'to_field' | 'from_field'>): PreviewedEmail | null {
  if (!record || !p.html_field) return null
  const html = textOf(pickPath(record, p.html_field))
  if (!html.trim()) return null
  return {
    html,
    subject: p.subject_field ? textOf(pickPath(record, p.subject_field)) : '',
    text: p.text_field ? textOf(pickPath(record, p.text_field)) : '',
    to: p.to_field ? textOf(pickPath(record, p.to_field)) : '',
    from: p.from_field ? textOf(pickPath(record, p.from_field)) : '',
  }
}

/** A key for "these values were previewed" (preview.required): the prompt values, in order. */
export function previewValuesKey(values: Record<string, string>): string {
  return canonicalJson(values)
}
