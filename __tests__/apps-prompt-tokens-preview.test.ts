/** Prompt helper: token chips from a reference (following other prompt values) and a text preview (webhook payload + validity line). */
import { describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => ({ value: null as unknown, last: null as any }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async (_ctx: unknown, c: unknown, extra: unknown) => { read.last = { c, extra }; return read.value }) }))
const page = vi.hoisted(() => ({ layout: {} as any }))
vi.mock('@/lib/services/apps', async (orig) => ({ ...(await orig<object>()), getPresentedPage: vi.fn(async () => ({ id: 'p', layout: page.layout })), getApp: vi.fn(async () => null) }))

import { mapTokens, promptTokens } from '@/lib/services/app-prompt-options'
import { promptPreview, textFromRecord } from '@/lib/services/app-prompt-preview'
import { promptFieldSchema } from '@/lib/apps/schema'
import { promptPreviewSchema } from '@/lib/apps/prompt-preview'

const REF = '0f000000-0000-4000-8000-0000000000e1'
const ctx = { authKind: 'session', actorId: 'u', tenantId: 't' } as any

describe('tokens_reference', () => {
  const field = promptFieldSchema.parse({ name: 'template', label: 'Template', kind: 'textarea', tokens_reference: { reference_id: REF, reference_inputs: { events: '{{prompt.events}}' }, results_path: 'variables', token_field: 'name', label_field: 'label' } })
  it('reads the saved field’s reference with the prompt values; rows become chips', async () => {
    page.layout = { widgets: [{ id: 'a', type: 'actions', config: { buttons: [{ action: { prompt: { fields: [field] } } }] } }] }
    read.value = { records: [{ name: 'className', label: 'Class name' }, { name: '{{booking.id}}' }, { name: 'className' }], truncated: false, name: 'Vars', cached: false }
    const out = await promptTokens(ctx, { app: 'a', page: 'p', field: 'template', reference_id: REF, values: { events: 'booking.created' } })
    expect(out.tokens).toEqual([{ token: '{{className}}', label: 'Class name' }, { token: '{{booking.id}}', label: 'booking.id' }])
    expect(JSON.stringify(read.last)).toContain('booking.created')
  })
  it('a field not on the page is refused', async () => {
    page.layout = { widgets: [] }
    await expect(promptTokens(ctx, { app: 'a', page: 'p', field: 'template', reference_id: REF })).rejects.toThrow(/not on the page/)
  })
  it('mapTokens skips objects and blanks', () => {
    expect(mapTokens([{ n: { x: 1 } }, { n: '' }, { n: 'a' }], { token_field: 'n' })).toEqual([{ token: '{{a}}', label: 'a' }])
  })
})

describe('text preview', () => {
  const preview = promptPreviewSchema.parse({ kind: 'text', reference_id: REF, reference_inputs: { event: '{{prompt.events}}', template: '{{prompt.template}}' }, body_field: 'rendered', status_field: 'validJson', status_labels: { true: 'Valid JSON', false: 'Not valid JSON' }, trigger: 'live' })
  it('the body and its validity line', async () => {
    page.layout = { widgets: [{ id: 'a', type: 'actions', config: { buttons: [{ action: { prompt: { fields: [], preview } } }] } }] }
    read.value = { records: [], single: { rendered: '{"class":"Pottery"}', validJson: true }, truncated: false, name: 'Render', cached: false }
    const out: any = await promptPreview(ctx, { app: 'a', page: 'p', preview, values: { events: 'class.created', template: '{"class":"{{className}}"}' } })
    expect(out).toEqual({ kind: 'text', body: '{"class":"Pottery"}', status: 'Valid JSON', ok: true })
  })
  it('status text as is; objects as pretty JSON; email previews unchanged', () => {
    expect(textFromRecord({ body: { a: 1 }, s: 'Missing field' }, { status_field: 's' })).toEqual({ kind: 'text', body: '{\n  "a": 1\n}', status: 'Missing field', ok: null })
    expect(promptPreviewSchema.safeParse({ kind: 'email', reference_id: REF }).success).toBe(false)
    expect(promptPreviewSchema.parse({ reference_id: REF, html_field: 'html' }).kind).toBe('email')
    expect(promptPreviewSchema.safeParse({ kind: 'text' }).success).toBe(false)
  })
})
