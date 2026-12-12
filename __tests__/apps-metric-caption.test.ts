import { describe, expect, it } from 'vitest'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { alertAccent, captionInputs, captionPaths, renderCaption } from '@/lib/apps/metric-caption'

const record = { allTime: { countAllTime: 134, refundedAllTime: 8 }, mercury: { ok: false }, secret: 'never sent' }
const rows = [{ amount: 10 }, { amount: '5' }, { amount: null }]

describe('metric captions', () => {
  it('schema on metric and kpi; existing configs unchanged', () => {
    const c = { caption: '{{count}} charges', caption_when: [{ if: { field: 'mercury.ok', op: '==', value: false }, text: 'Could not reach Mercury', tone: 'danger' }], alert: { op: '>', value: 0, accent: 'rose' } }
    expect(WIDGET_CONFIG_SCHEMAS.metric.parse({ source: 'reference', ...c })).toMatchObject(c)
    expect(WIDGET_CONFIG_SCHEMAS.kpi.parse(c)).toMatchObject({ alert: c.alert })
    expect(Object.keys(WIDGET_CONFIG_SCHEMAS.metric.parse({}))).not.toContain('caption')
    expect(WIDGET_CONFIG_SCHEMAS.metric.safeParse({ alert: { op: 'like', value: 1 } }).success).toBe(false)
  })
  it('the server sends only the named values', () => {
    const c = { caption: '{{value.allTime.countAllTime}} payments · {{value.allTime.refundedAllTime|currency}} refunded · {{count}} rows · {{sum.amount|currency}}', caption_when: [{ if: { field: 'mercury.ok', op: '==', value: false }, text: 'x' }] }
    expect(captionPaths(c)).toEqual({ values: ['allTime.countAllTime', 'allTime.refundedAllTime', 'mercury.ok'], sums: ['amount'], avgs: [], count: true })
    const inputs = captionInputs(c, record, rows)!
    expect(inputs.values).toEqual({ 'allTime.countAllTime': 134, 'allTime.refundedAllTime': 8, 'mercury.ok': false })
    expect(JSON.stringify(inputs)).not.toContain('never sent')
    expect(inputs.count).toBe(3)
    expect(inputs.sums.amount).toBe(15)
    expect(captionInputs({}, record, rows)).toBeNull()
  })
  it('renders tokens with formats; caption_when wins with its tone', () => {
    const c = { caption: '{{value.allTime.countAllTime}} payments · {{value.allTime.refundedAllTime|currency}} refunded' }
    expect(renderCaption(c, captionInputs(c, record, rows), 42)).toEqual({ text: '134 payments · $8.00 refunded', tone: null })
    const w = { caption: 'across all services', caption_when: [{ if: { field: 'mercury.ok', op: '==', value: false }, text: 'Could not reach Mercury', tone: 'danger' }] }
    expect(renderCaption(w, captionInputs(w, record, rows), 1)).toEqual({ text: 'Could not reach Mercury', tone: 'danger' })
    expect(renderCaption(w, captionInputs(w, { mercury: { ok: true } }, rows), 1)?.text).toBe('across all services')
    expect(renderCaption({ caption: '{{value}} of target', caption_when: [{ if: { field: 'value', op: '==', value: 0 }, text: 'nothing to look at' }] }, null, 0)?.text).toBe('nothing to look at')
    expect(renderCaption({ caption: '{{value|percent}}' }, null, 12.5)?.text).toMatch(/^1[23](\.5)?%$/)
    expect(renderCaption({}, null, 1)).toBeNull()
  })
  it('alert accent only when the number meets the condition', () => {
    expect(alertAccent({ op: '>', value: 0, accent: 'rose' }, 3)).toBe('rose')
    expect(alertAccent({ op: '>', value: 0, accent: 'rose' }, 0)).toBeNull()
    expect(alertAccent(null, 3)).toBeNull()
    expect(alertAccent({ op: '>', value: 0 }, null)).toBeNull()
  })
})
