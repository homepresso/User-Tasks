import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const read = vi.hoisted(() => ({ last: null as unknown, value: null as unknown }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async (_ctx: unknown, _c: unknown, extra: unknown) => { read.last = extra; return read.value }) }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { DATA_WIDGET_TYPES, WIDGET_CATALOG, isDataWidget } from '@/lib/apps/widgets'
import { MORE_TYPES } from '@/lib/services/app-widgets-more'
import { composerPreview } from '@/lib/services/app-reference-widgets'
import { widgetBindings } from '@/lib/apps/governance'
import { PreviewBody, draftPreview, draftValues } from '@/components/apps/widgets/composer-widget'

const REF = '0f000000-0000-4000-8000-0000000000c9'
const config = { fields: [{ variable: 'subject', kind: 'text', label: 'Subject', max_length: 150 }, { variable: 'body', kind: 'rich_text', output: 'html' }], starters: [{ label: 'Reminder', values: { subject: 'See you' } }], persist: true,
  preview: { kind: 'html', reference_id: REF, reference_inputs: { subject: '{{var.subject}}', body: '{{var.body}}' }, html_field: 'html', subject_field: 'subject' } }

describe('composer', () => {
  it('schema and catalogue', () => {
    const c = WIDGET_CONFIG_SCHEMAS.composer.parse(config)
    expect(c.fields[1].kind).toBe('rich_text')
    expect(c.layout).toBe('side')
    expect(WIDGET_CATALOG.some((e) => e.type === 'composer')).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.composer.safeParse({ preview: { kind: 'fax' } }).success).toBe(false)
  })
  it('the preview reads its reference with the draft (full length), only var / param keys', async () => {
    read.value = { records: [], single: { html: '<p>Hi</p>', subject: 'See you' }, truncated: false, name: 'Email preview', cached: false, next_cursor: null }
    const long = 'x'.repeat(5000)
    const out = await composerPreview({} as never, config as never, { params: { draft: { 'var.body': long, 'var.subject': 'S', 'filter.evil': 'no' } }, filters: { team: 't1' }, widgetKey: 'w', preview: false } as never) as { preview: { html: string; subject: string } }
    expect(out.preview).toMatchObject({ html: '<p>Hi</p>', subject: 'See you' })
    const filters = (read.last as { filters: Record<string, unknown> }).filters
    expect(filters['var.body']).toHaveLength(5000)
    expect(filters.team).toBe('t1')
    expect(filters['filter.evil']).toBeUndefined()
  })
  it('no preview configured / a failed read', async () => {
    expect(await composerPreview({} as never, { preview: null } as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never)).toMatchObject({ preview: null })
    read.value = { type: 'empty', reason: 'No access' }
    expect(await composerPreview({} as never, config as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never)).toMatchObject({ preview: null, reason: 'No access' })
  })
  it('is a data widget: the widget data service reads its preview (live bug: "This widget has no data", the reference was never called)', () => {
    expect(isDataWidget('composer')).toBe(true)
    // Every type the data services answer must be a data widget, or getWidgetData refuses it before reading.
    for (const t of MORE_TYPES) expect(DATA_WIDGET_TYPES, t).toContain(t)
  })
  it('says why there is nothing to preview', async () => {
    read.value = { records: [], single: null, truncated: false, name: 'Email preview', cached: false, next_cursor: null }
    expect(await composerPreview({} as never, config as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never)).toMatchObject({ preview: null, reason: expect.stringMatching(/returned nothing to preview/) })
    read.value = { records: [], single: { email_html: '<p>x</p>', ok: true }, truncated: false, name: 'Email preview', cached: false, next_cursor: null }
    expect(await composerPreview({} as never, config as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never)).toMatchObject({ preview: null, reason: expect.stringMatching(/has no html, subject field \(it has: email_html, ok\)/) })
  })
  it('governance binds the preview reference (optional)', () => {
    const objs = widgetBindings({ id: 'c', type: 'composer', w: 12, h: 8, config } as never).objects.filter((o) => o.kind === 'reference')
    expect(objs).toEqual([expect.objectContaining({ id: REF, optional: true })])
  })
  it('draft values and preview kinds (HTML only in a sandboxed frame)', () => {
    expect(draftValues([{ variable: 'a' }, { variable: 'b' }, { variable: null }], { a: 'x', b: null })).toEqual({ 'var.a': 'x' })
    const html = renderToStaticMarkup(createElement(PreviewBody, { data: { type: 'composer', name: 'x', cached: false, preview: { kind: 'html', html: '<p>Hi<script>x</script></p>', text: null, subject: 'S', title: null, body: null } } }))
    expect(html).toContain('<iframe')
    expect(html).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"')
    expect(html).not.toContain('<script>x')
    expect(renderToStaticMarkup(createElement(PreviewBody, { data: { type: 'composer', name: 'x', cached: false, preview: { kind: 'push', html: null, text: null, subject: null, title: 'Class tomorrow', body: 'Bring <b>clay</b>' } } }))).toContain('Bring &lt;b&gt;clay&lt;/b&gt;')
    expect(renderToStaticMarkup(createElement(PreviewBody, { data: undefined }))).toContain('Fill in the draft')
  })
  it('a preview straight from the draft (no reference): push card / SMS from the named variables, plain text', () => {
    const p = WIDGET_CONFIG_SCHEMAS.composer.parse({ fields: [{ variable: 'push_title', kind: 'text' }, { variable: 'push_message', kind: 'rich_text' }], preview: { kind: 'push', title_from: 'push_title', body_from: 'push_message', app_name: 'Northwind' } }).preview!
    const out = draftPreview(p, { push_title: 'Class tonight', push_message: '<p>See you at <b>7</b></p><p>Bring clay</p>' })
    expect(out).toMatchObject({ kind: 'push', title: 'Class tonight', body: 'See you at 7\nBring clay' })
    const html = renderToStaticMarkup(createElement(PreviewBody, { data: { type: 'composer', preview: out, name: null, cached: false }, appName: 'Northwind' }))
    expect(html).toMatch(/Northwind · now/)
    expect(html).toMatch(/Class tonight/)
    // A reference preview, or one naming nothing: not drawn locally.
    expect(draftPreview({ ...p, reference_id: REF } as never, {})).toBeNull()
    expect(draftPreview({ kind: 'push' } as never, {})).toBeNull()
  })
  it('starters can also set page filters', () => {
    const c = WIDGET_CONFIG_SCHEMAS.composer.parse({ starters: [{ label: 'No bank', values: { subject: 'Add your bank' }, filters: { audience: 'hosts_no_bank' } }] })
    expect(c.starters?.[0].filters).toEqual({ audience: 'hosts_no_bank' })
  })
})
