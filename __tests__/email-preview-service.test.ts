/**
 * The server email preview (lib/services/email-preview.ts): it renders with
 * the SAME function as the workflow engine's send_email node
 * (renderSendEmailStep), loads templates with the same loader, never calls
 * the email provider, checks the edit permission and the run scope.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- test fixtures */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmail = vi.fn(async () => ({ success: true, id: 'never' }))
vi.mock('@/lib/email', () => ({ outboundEmailBudget: async () => ({ ok: true, retryAfterMs: 0 }), allowedWorkspaceFrom: async (_t: string, f?: string | null) => ({ ok: true, from: f || undefined }), sendEmail: (...a: unknown[]) => (sendEmail as any)(...a) }))
const providerSend = vi.fn()
vi.mock('@/lib/providers/email', () => ({ getEmailProviderWithOptions: vi.fn(async () => ({ provider: { id: 'console', send: providerSend }, options: {} })) }))
vi.mock('@/lib/config/bootstrap', async (orig) => ({ ...(await orig()), configuredAppUrl: () => 'https://app.example.com' }))
const renderSpy = vi.fn()
vi.mock('@/lib/email-editor/render', async (orig) => {
  const real: any = await orig()
  return { ...real, renderSendEmailStep: (...a: unknown[]) => { renderSpy(...a); return real.renderSendEmailStep(...a) } }
})
let visible = true
vi.mock('@/lib/services/run-visibility', async (orig) => ({
  ...(await orig()),
  requireVisibleRun: async () => { if (!visible) { const { ServiceError } = await import('@/lib/services/context'); throw ServiceError.notFound('Run not found') } },
}))

import type { ServiceContext } from '@/lib/services/context'
import { renderEmailPreview, sampleMappings } from '@/lib/services/email-preview'
import { renderSendEmailStep } from '@/lib/email-editor/render'
import { createMemorySupabase } from './fixtures/supabase-memory'

const RUN = '0a000000-0000-4000-8000-0000000000a1'
const TPL = '0b000000-0000-4000-8000-0000000000b1'

function seed() {
  return createMemorySupabase({
    email_templates: [{
      id: TPL, tenant_id: 'tenant-a', name: 'Approval', description: null,
      subject: 'Approval: {{request_title}}', html_body: '<p>{{requester}} asks — <a href="{{task_url}}">open</a></p>', text_body: 'Approve {{request_title}}',
      variables: [{ name: 'request_title', label: 'Request', sample: 'Laptop' }, { name: 'requester', label: 'Requester', sample: 'Sam' }],
    }],
    workflow_runs: [{ id: RUN, tenant_id: 'tenant-a', workflow_id: 'wf-1', variables: { request_title: 'Monitor <27">', requester: 'Alex', form: { amount: '$120.00' } } }],
  })
}

function ctx(supabase: any, permissions: string[] = ['workflows.edit']): ServiceContext {
  return { supabase, tenantId: 'tenant-a', actorId: 'user-1', permissions: new Set(permissions), authKind: 'session', source: 'ui' } as ServiceContext
}

beforeEach(() => { sendEmail.mockClear(); providerSend.mockClear(); renderSpy.mockClear(); visible = true })

describe('renderEmailPreview shares the send path', () => {
  it('the workflow engine sends what renderSendEmailStep renders (one function for both)', () => {
    const engine = readFileSync(path.join(process.cwd(), 'lib/workflow-engine.ts'), 'utf8')
    const step = engine.slice(engine.indexOf('case "send_email": {'), engine.indexOf('// ─── File to Base64'))
    expect(step).toContain('renderSendEmailStep(config, ctx, emailTemplate)')
    expect(step).toContain('loadEmailTemplate(')
    // No second render path left in the step.
    expect(step).not.toMatch(/renderEmailTemplate\(|renderTemplateHtml\(|emailSubjectLine\(/)
    const service = readFileSync(path.join(process.cwd(), 'lib/services/email-preview.ts'), 'utf8')
    expect(service).toContain('renderSendEmailStep(')
    expect(service).toContain('loadEmailTemplate(')
    // The preview module cannot send: it imports neither the sender nor the providers.
    expect(service).not.toMatch(/from '@\/lib\/email'|@\/lib\/providers\/email|sendEmail/)
  })

  it('a custom subject / body renders exactly as the step would (escaped values, one header line)', async () => {
    const config = { to: '{{who}}', from: 'Ops <ops@example.com>', subject: 'Hi {{name}}\r\nBcc: x@evil', body: '<p>{{name}}</p>' }
    const variables = { who: 'a@example.com, b@example.com', name: '<b>Jo</b>' }
    const preview = await renderEmailPreview(ctx(seed()), { ...config, variables })
    expect(renderSpy).toHaveBeenCalledTimes(1)
    const sent = renderSendEmailStep(config, { variables: { ...variables, app_url: 'https://app.example.com' } }, null)
    expect(preview.subject).toBe(sent.subject)
    expect(preview.html).toBe(sent.html)
    expect(preview.to).toBe('a@example.com, b@example.com')
    expect(preview.from).toBe('Ops <ops@example.com>')
    expect(preview.subject).toBe('Hi <b>Jo</b> Bcc: x@evil')
    expect(preview.html).toBe('<p>&lt;b&gt;Jo&lt;/b&gt;</p>')
    expect(sendEmail).not.toHaveBeenCalled()
    expect(providerSend).not.toHaveBeenCalled()
  })

  it('a saved template with a recent run’s values matches the send (mappings resolved against the run)', async () => {
    const supabase = seed()
    const preview = await renderEmailPreview(ctx(supabase), { template_id: TPL, run_id: RUN, mappings: { requester: '{{requester}} ({{form.amount}})' }, to: 'x@example.com' })
    expect(preview.values).toBe('run')
    expect(preview.template).toEqual({ id: TPL, name: 'Approval' })
    expect(preview.subject).toBe('Approval: Monitor <27">')
    expect(preview.html).toContain('Alex ($120.00) asks')
    expect(preview.text).toBe('Approve Monitor <27">')
    const template = supabase.tables.email_templates[0] as any
    const sent = renderSendEmailStep({ template_variables: { requester: '{{requester}} ({{form.amount}})' } }, { variables: { ...supabase.tables.workflow_runs[0].variables, app_url: 'https://app.example.com' } }, template)
    expect(preview.html).toBe(sent.html)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('sample values: the template’s declared samples, mappings that read nothing left out', async () => {
    const preview = await renderEmailPreview(ctx(seed()), { template_id: TPL, mappings: { requester: '{{form.requester_name}}', request_title: 'Fixed title' } })
    expect(preview.values).toBe('sample')
    expect(preview.subject).toBe('Approval: Fixed title')
    expect(preview.html).toContain('Sam asks')
    expect(sampleMappings({ a: '{{missing}}', b: 'literal', c: '{{here}}', d: '' }, { variables: { here: 'x' } })).toEqual({ b: 'literal', c: '{{here}}' })
  })

  it('a draft template is sanitised like a save', async () => {
    const preview = await renderEmailPreview(ctx(seed()), { template: { subject: 'S', html_body: '<p onclick="x()">Hi</p><script>bad()</script>' } })
    expect(preview.html).not.toMatch(/script|onclick/)
    expect(preview.text).toBe('Hi')
  })

  it('needs the permission to edit workflows / templates', async () => {
    await expect(renderEmailPreview(ctx(seed(), ['workflows.view']), { subject: 'x', body: 'y' })).rejects.toThrow()
    await expect(renderEmailPreview(ctx(seed(), ['workflows.create']), { subject: 'x', body: 'y' })).resolves.toBeTruthy()
  })

  it('a run outside the caller’s run scope, or another workspace’s template, is not found', async () => {
    visible = false
    await expect(renderEmailPreview(ctx(seed()), { template_id: TPL, run_id: RUN })).rejects.toThrow(/Run not found/)
    visible = true
    const other = { ...ctx(seed()), tenantId: 'tenant-b' } as ServiceContext
    await expect(renderEmailPreview(other, { template_id: TPL })).rejects.toThrow(/not found/)
  })
})
