/**
 * App prompt email previews (lib/apps/prompt-preview.ts,
 * lib/services/app-prompt-preview.ts): the preview schema on prompts
 * (buttons, row actions, rule prompts), finding the SAVED preview, prompt /
 * row values reaching reference inputs as untrusted page values, refusing
 * references that write, the template mode's escaping, and the result
 * fields.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mocked rows and responses */
import { beforeEach, describe, expect, it, vi } from 'vitest'

let response: any = { status: 200, data: { subject: 'Hello Sam', html: '<p>Hi <b>Sam</b></p><script>x()</script>', text: 'Hi Sam', recipientCount: 12, renderedFor: 'sam@example.com' } }
const executeReference = vi.fn(async (_args: any) => response)
vi.mock('@/lib/reference-executor', () => ({ executeReference: (...a: unknown[]) => (executeReference as any)(...a) }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
let refRow: any = null
vi.mock('@/lib/services/_shared', async (orig) => ({
  ...(await orig()),
  serviceRoleClient: async () => recorder(refRow ? [refRow] : []).client,
  audit: vi.fn(async () => {}),
}))
vi.mock('@/lib/services/object-access', async (orig) => ({ ...(await orig()), requireObjectAccess: async () => {} }))
let savedPage: any = null
let savedRules: any = []
vi.mock('@/lib/services/apps', async (orig) => ({
  ...(await orig()),
  getPresentedPage: async () => savedPage,
  getApp: async () => ({ rules: savedRules }),
}))

import type { ServiceContext } from '@/lib/services/context'
import { promptSchema } from '@/lib/apps/schema'
import { ruleActionSchema } from '@/lib/apps/rules'
import { canonicalJson, emailFromRecord, findSavedPromptPreview, previewReferenceInputs, promptPreviewSchema } from '@/lib/apps/prompt-preview'
import { promptPreview, renderPromptTemplate } from '@/lib/services/app-prompt-preview'
import { _resetReferenceCache } from '@/lib/services/app-reference-source'
import { fixedInputNames } from '@/lib/integrations/identity-trust'
import { resolveReferenceInputs } from '@/lib/apps/reference-source'

const REF = '0f000000-0000-4000-8000-0000000000c1'

function recorder(rows: any[] = []) {
  const from = () => {
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (resolve: any) => resolve({ data: rows, count: rows.length, error: null })
        if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve({ data: rows[0] ?? null, error: null })
        return () => chain
      },
    })
    return chain
  }
  return { client: { from } }
}

const ctx = (permissions: string[] = ['apps.view', 'integrations.view'], authKind = 'session'): ServiceContext =>
  ({ supabase: {} as any, tenantId: 't1', actorId: 'u1', permissions: new Set(permissions), authKind, source: 'ui' } as ServiceContext)

const PREVIEW = {
  kind: 'email' as const, required: true, reference_id: REF,
  reference_inputs: { subject: '{{prompt.subject}}', class_id: '{{row.classId}}', audience_type: 'all', as_uid: '{{prompt.as_uid}}', status: '{{page.status}}' },
  html_field: 'html', subject_field: 'subject', text_field: 'text', to_field: 'renderedFor',
}
const PROMPT = { title: 'Send campaign', fields: [{ name: 'subject', label: 'Subject', required: true }], preview: PREVIEW, submit_label: 'Send' }

beforeEach(() => {
  _resetReferenceCache()
  executeReference.mockClear()
  refRow = { id: REF, name: 'Northwind · Email preview', inputs: [{ name: 'subject' }, { name: 'class_id' }, { name: 'audience_type' }, { name: 'as_uid' }, { name: 'status' }], request_config: { risk: 'read', connector_template: { key: 'call_function_read' } }, integration_id: null }
  savedPage = { id: 'p1', layout: { widgets: [{ id: 'actions', type: 'actions', config: { buttons: [{ label: 'Send', action: { kind: 'start_workflow', workflow_id: 'x', prompt: PROMPT } }] } }] } }
  savedRules = []
})

describe('prompt preview schema', () => {
  it('a prompt takes a reference preview or a template preview', () => {
    expect(promptSchema.safeParse(PROMPT).success).toBe(true)
    expect(promptSchema.safeParse({ ...PROMPT, preview: { kind: 'email', template: { subject: 'Hi {{prompt.subject}}', html: '<p>{{prompt.body}}</p>' } } }).success).toBe(true)
    expect(promptSchema.safeParse({ ...PROMPT, preview: null }).success).toBe(true)
  })

  it('refuses both, neither, a reference without html_field, other kinds and unknown keys', () => {
    expect(promptPreviewSchema.safeParse({ kind: 'email' }).success).toBe(false)
    expect(promptPreviewSchema.safeParse({ ...PREVIEW, template: { subject: 's', html: 'h' } }).success).toBe(false)
    expect(promptPreviewSchema.safeParse({ kind: 'email', reference_id: REF }).success).toBe(false)
    expect(promptPreviewSchema.safeParse({ ...PREVIEW, kind: 'sms' }).success).toBe(false)
    expect(promptPreviewSchema.safeParse({ ...PREVIEW, url: 'https://x' }).success).toBe(false)
  })

  it('rule "prompt" actions take it too', () => {
    const parsed = ruleActionSchema.safeParse({ type: 'prompt', ...PROMPT })
    expect(parsed.success).toBe(true)
  })
})

describe('saved preview and inputs', () => {
  it('finds the saved preview by content (key order does not matter)', () => {
    const { html_field, ...rest } = PREVIEW
    const reordered = JSON.parse(JSON.stringify({ html_field, ...rest }))
    expect(findSavedPromptPreview(savedPage, reordered)?.reference_id).toBe(REF)
    expect(findSavedPromptPreview(savedPage, { ...PREVIEW, html_field: 'body' })).toBeNull()
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: undefined }] })).toBe('{"a":[2,{"d":3}],"b":1}')
  })

  it('prompt / row values reach the inputs as page values — never as designer-fixed ones', () => {
    const mapped = previewReferenceInputs(PREVIEW.reference_inputs, { prompt: { subject: 'Hi {{me_email}}', as_uid: 'admin-uid' }, row: { classId: 'c1' } })
    expect(mapped.inputs.subject).toMatch(/^\{\{filter:var\.__pv\d\}\}$/)
    expect(mapped.inputs.audience_type).toBe('all')
    expect(mapped.inputs.status).toBe('{{filter:status}}')
    const fixed = fixedInputNames(mapped.inputs, /^\{\{\s*(me_id|me_email)\s*\}\}$/)
    expect(fixed).toEqual(['audience_type'])
    expect(fixed).not.toContain('as_uid')
    const resolved = resolveReferenceInputs(mapped.inputs, Object.keys(mapped.inputs), { userId: 'u1', email: 'me@example.com', filters: { ...mapped.filters, status: 'open' } })
    // A value is substituted once: a token typed into the prompt stays text.
    expect(resolved).toEqual({ subject: 'Hi {{me_email}}', class_id: 'c1', audience_type: 'all', as_uid: 'admin-uid', status: 'open' })
  })

  it('|json passes a value as a JSON string literal (a JSON body input placed unquoted)', () => {
    const mapped = previewReferenceInputs({ body_json: '{{prompt.body|json}}', subject: '{{prompt.body}}' }, { prompt: { body: 'Hi "Sam",\n\nSee you' }, row: null })
    const resolved = resolveReferenceInputs(mapped.inputs, ['body_json', 'subject'], { userId: null, email: null, filters: mapped.filters })
    expect(resolved.body_json).toBe('"Hi \\"Sam\\",\\n\\nSee you"')
    expect(JSON.parse(resolved.body_json)).toBe('Hi "Sam",\n\nSee you')
    expect(resolved.subject).toBe('Hi "Sam",\n\nSee you')
  })

  it('reads the configured result fields', () => {
    expect(emailFromRecord({ data: { html: '<p>x</p>', s: 'S' } }, { html_field: 'data.html', subject_field: 'data.s' })).toEqual({ html: '<p>x</p>', subject: 'S', text: '', to: '', from: '' })
    expect(emailFromRecord({ html: '' }, { html_field: 'html' })).toBeNull()
    expect(emailFromRecord({ html: 'x', to: ['a@x', 'b@x'] }, { html_field: 'html', to_field: 'to' })?.to).toBe('a@x, b@x')
  })
})

describe('promptPreview (server)', () => {
  it('runs the saved read reference with the prompt values and returns the sanitised email', async () => {
    const out = await promptPreview(ctx(), { app: 'a', page: 'p', preview: PREVIEW, values: { subject: 'Spring classes' }, row: { classId: 'c9' }, filters: { status: 'open' } })
    expect(out).toEqual({ subject: 'Hello Sam', html: '<p>Hi <b>Sam</b></p>', text: 'Hi Sam', to: 'sam@example.com', from: '' })
    const call = executeReference.mock.calls[0][0]
    expect(call.readOnly).toBe(true)
    expect(call.inputValues).toMatchObject({ subject: 'Spring classes', class_id: 'c9', audience_type: 'all', status: 'open' })
    expect(call.inputTrust.fixed).toEqual(['audience_type'])
    // A long message body is not cut at the widgets' 400 characters.
    executeReference.mockClear()
    await promptPreview(ctx(), { app: 'a', page: 'p', preview: PREVIEW, values: { subject: 'x'.repeat(5000) } })
    expect(executeReference.mock.calls[0][0].inputValues.subject).toHaveLength(5000)
  })

  it('refuses a reference that writes, before it runs', async () => {
    for (const rc of [{ risk: 'write' }, { risk: 'destructive' }, { connector_template: { key: 'call_function' }, risk: 'destructive' }]) {
      refRow = { ...refRow, request_config: rc }
      await expect(promptPreview(ctx(), { app: 'a', page: 'p', preview: PREVIEW, values: { subject: 's' } })).rejects.toThrow(/changes data|destructive/)
    }
    expect(executeReference).not.toHaveBeenCalled()
  })

  it('only a preview saved on the page or the app’s rules; signed-in people only; integration access or allow_viewers', async () => {
    await expect(promptPreview(ctx(), { app: 'a', page: 'p', preview: { ...PREVIEW, reference_inputs: { subject: 'x' } }, values: {} })).rejects.toThrow(/not on the page/)
    await expect(promptPreview(ctx(['apps.view'], 'api_key'), { app: 'a', page: 'p', preview: PREVIEW, values: {} })).rejects.toThrow(/signed-in/)
    await expect(promptPreview(ctx(['apps.view']), { app: 'a', page: 'p', preview: PREVIEW, values: { subject: 's' } })).rejects.toThrow(/integration access/)
    savedPage = { id: 'p1', layout: { widgets: [] } }
    savedRules = [{ id: 'r1', then: [{ type: 'prompt', ...PROMPT, preview: { ...PREVIEW, allow_viewers: true } }] }]
    await expect(promptPreview(ctx(['apps.view']), { app: 'a', page: 'p', preview: { ...PREVIEW, allow_viewers: true }, values: { subject: 's' } })).resolves.toMatchObject({ subject: 'Hello Sam' })
  })

  it('no email HTML in the result is an error, not an empty preview', async () => {
    response = { status: 200, data: { subject: 'x' } }
    await expect(promptPreview(ctx(), { app: 'a', page: 'p', preview: PREVIEW, values: { subject: 's' } })).rejects.toThrow(/no email HTML/)
    response = { status: 200, data: { subject: 'Hello Sam', html: '<p>Hi <b>Sam</b></p>', text: 'Hi Sam', renderedFor: 'sam@example.com' } }
  })

  it('template mode: values escaped, {{{x}}} raw but sanitised, rendered on the server', async () => {
    const template = { subject: 'News: {{prompt.subject}}', html: '<h1>{{prompt.subject}}</h1><div>{{{prompt.body}}}</div><p>{{row.name}}</p>' }
    const out = renderPromptTemplate(template, { prompt: { subject: '<i>Big</i>\r\nBcc: x', body: '<b>ok</b><script>bad()</script>' }, row: { name: 'R&D' } })
    expect(out.subject).toBe('News: <i>Big</i> Bcc: x')
    expect(out.html).toContain('<h1>&lt;i&gt;Big&lt;/i&gt;')
    expect(out.html).toContain('<b>ok</b>')
    expect(out.html).not.toContain('<script')
    expect(out.html).toContain('R&amp;D')
    savedPage = { id: 'p1', layout: { widgets: [{ id: 'b', type: 'actions', config: { buttons: [{ action: { prompt: { ...PROMPT, preview: { kind: 'email', template } } } }] } }] } }
    const served = await promptPreview(ctx(['apps.view']), { app: 'a', page: 'p', preview: { kind: 'email', template }, values: { subject: 'Hi', body: '' } })
    expect(served.subject).toBe('News: Hi')
    expect(executeReference).not.toHaveBeenCalled()
  })
})
