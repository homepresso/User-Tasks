import { afterEach, describe, expect, it, vi } from 'vitest'
// The shared reference executor resolves the provider host through the egress guard.
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { __testing } from '@/lib/workflow-engine'
import { referenceOutputValue } from '@/lib/response-schema'
import { STEP_INPUTS_MAX_BYTES, STEP_INPUT_REDACTED, stepInputsForStorage } from '@/lib/workflow-step-inputs'
import { stepInputFields } from '@/lib/services/run-timeline'
import { StepValues } from '@/components/automations/step-values'

/**
 * Contract: a run records what each calling / building step sent (resolved
 * inputs, redacted and bounded) on node_results[id].inputs, and a reference
 * output whose path the response lacks maps to null — never the whole
 * response (the Northwind push step: error_text → push_error was the whole
 * { ok: true, … } result).
 */

type Ctx = Parameters<typeof __testing.executeNode>[3]
type Node = Parameters<typeof __testing.executeNode>[0]

// A Firebase callable-shaped reference: catalogue outputs with no path.
const callableRef = {
  id: 'ref-fn',
  tenant_id: 'tenant-1',
  name: 'Firebase: Call Function',
  request_config: { method: 'POST', path_template: '/fn' },
  inputs: [
    { name: 'data', type: 'object' },
    { name: 'function_name' },
    { name: 'api_key' },
    { name: 'pin', secret: true },
    { name: 'note' },
  ],
  outputs: ['ok', 'result', 'error_status', 'error_code', 'error_text', 'error_details', 'auth', 'as_uid', 'as_user'].map((name) => ({ name, path: '' })),
  integration: { id: 'int-1', tenant_id: 'tenant-1', name: 'Firebase', config: { base_url: 'https://fn.example.com', auth_type: 'none' } },
}

const okResponse = { ok: true, auth: 'user', as_uid: 'u-1', as_user: 'signed_in', result: { success: true, messageId: 'm-1' } }

function makeCtx(ref: unknown = callableRef) {
  const chain: Record<string, unknown> = { select: () => chain, eq: () => chain, single: async () => ({ data: structuredClone(ref), error: null }) }
  return {
    supabase: { from: () => chain },
    tenantId: 'tenant-1',
    variables: {} as Record<string, unknown>,
    liveBindings: {},
    nodeResults: {} as Record<string, { status: string; output?: unknown; inputs?: Record<string, unknown> }>,
    executedNodes: new Set<string>(),
    executionTrace: [],
    logs: [],
  } as unknown as Ctx & { variables: Record<string, unknown>; nodeResults: Record<string, { status: string; output?: any; inputs?: Record<string, any> }> }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('referenceOutputValue', () => {
  const response = { ok: true, data: { items: [{ id: 7 }] }, '@odata.nextLink': 'next' }
  it('a missing path is null, never the whole response', () => {
    expect(referenceOutputValue(response, 'error_text')).toBeNull()
    expect(referenceOutputValue(response, 'data.missing.deep')).toBeNull()
    expect(referenceOutputValue('plain text', 'error_text')).toBeNull()
  })
  it('a root path is the whole response', () => {
    for (const p of ['', '$', '.', '  ', null, undefined]) expect(referenceOutputValue(response, p)).toBe(response)
  })
  it('reads paths, $.paths, indexes and dotted keys', () => {
    expect(referenceOutputValue(response, 'data')).toEqual(response.data)
    expect(referenceOutputValue(response, '$.data.items[0].id')).toBe(7)
    expect(referenceOutputValue(response, 'data.items.0.id')).toBe(7)
    expect(referenceOutputValue(response, '@odata.nextLink')).toBe('next')
    expect(referenceOutputValue(response, 'ok')).toBe(true)
  })
})

describe('call_reference: outputs and recorded inputs', () => {
  it('error outputs of a successful call stay null; ok / result map; inputs are recorded with secrets redacted', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(okResponse), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const map = (v: string) => ({ enabled: true, variableName: v })
    const node = {
      id: 'push', type: 'call_reference', label: 'Push', position: { x: 0, y: 0 },
      config: {
        reference_id: 'ref-fn',
        input_mappings: { data: '{{push_data}}', function_name: 'sendNotificationToUser', api_key: 'sk-live-abcdef123456', pin: '{{pin_code}}', note: '{{long_note}}' },
        output_mappings: { ok: map('push_ok'), result: map('push_result'), error_text: map('push_error'), error_status: map('push_status'), error_details: map('push_details') },
      },
    } as unknown as Node
    const ctx = makeCtx()
    ctx.variables.push_data = { userId: 'u-1', title: 'Hello', body: 'Your order shipped', type: 'order', notificationId: 'n-1', actionUrl: '/orders/1' }
    ctx.variables.pin_code = '987654'
    ctx.variables.long_note = 'x'.repeat(5000)
    await __testing.executeNode(node, [node], [], ctx)

    expect(ctx.nodeResults.push.status).toBe('success')
    expect(ctx.variables.push_ok).toBe(true)
    expect(ctx.variables.push_result).toEqual({ success: true, messageId: 'm-1' })
    expect(ctx.variables.push_error).toBeNull()
    expect(ctx.variables.push_status).toBeNull()
    expect(ctx.variables.push_details).toBeNull()

    const inputs = ctx.nodeResults.push.inputs!
    expect(inputs.data).toEqual(ctx.variables.push_data)
    expect(inputs.function_name).toBe('sendNotificationToUser')
    expect(inputs.api_key).toBe(STEP_INPUT_REDACTED)
    expect(inputs.pin).toBe(STEP_INPUT_REDACTED) // input flagged secret on the reference
    expect(String(inputs.note).length).toBeLessThan(1100)
    expect(String(inputs.note)).toMatch(/… \[\+4000 chars\]$/)
    expect(JSON.stringify(inputs)).not.toContain('sk-live')
    expect(JSON.stringify(inputs)).not.toContain('987654')
    expect(JSON.stringify(inputs).length).toBeLessThanOrEqual(STEP_INPUTS_MAX_BYTES)
  })

  it('records inputs on a failed call too', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    const node = {
      id: 'push2', type: 'call_reference', label: 'Push 2', position: { x: 0, y: 0 },
      config: { reference_id: 'ref-fn', input_mappings: { function_name: 'sendNotificationToUser' } },
    } as unknown as Node
    const ctx = makeCtx()
    await __testing.executeNode(node, [node], [], ctx).catch(() => undefined)
    expect(ctx.nodeResults.push2?.inputs?.function_name).toBe('sendNotificationToUser')
  })

  it('a step marked sensitive records no inputs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(okResponse), { status: 200, headers: { 'content-type': 'application/json' } })))
    const node = {
      id: 'push3', type: 'call_reference', label: 'Push 3', position: { x: 0, y: 0 },
      config: { reference_id: 'ref-fn', sensitive: true, input_mappings: { function_name: 'secretFn' } },
    } as unknown as Node
    const ctx = makeCtx()
    await __testing.executeNode(node, [node], [], ctx)
    expect(ctx.nodeResults.push3.status).toBe('success')
    expect(ctx.nodeResults.push3.inputs).toBeUndefined()
  })
})

describe('json_build_object records the built values', () => {
  it('keeps the object (keys only in the output, values in inputs)', async () => {
    const node = {
      id: 'pdata', type: 'json_build_object', label: 'Push data', position: { x: 0, y: 0 },
      config: { output_var: 'push_data', fields: [{ key: 'userId', value: '{{uid}}' }, { key: 'title', value: 'Hi {{name}}' }, { key: 'access_token', value: 'tok-123456789' }] },
    } as unknown as Node
    const ctx = makeCtx()
    ctx.variables.uid = 'u-9'
    ctx.variables.name = 'Ada'
    await __testing.executeNode(node, [node], [], ctx)
    const r = ctx.nodeResults.pdata
    expect(r.output).toMatchObject({ variable: 'push_data', keys: ['userId', 'title', 'access_token'], field_count: 3 })
    expect(r.inputs).toEqual({ userId: 'u-9', title: 'Hi Ada', access_token: STEP_INPUT_REDACTED })
    // The variable itself keeps the real value for the next step.
    expect((ctx.variables.push_data as Record<string, unknown>).access_token).toBe('tok-123456789')
  })
})

describe('stepInputsForStorage', () => {
  it('redacts credential-shaped keys at any depth and auth headers', () => {
    const out = stepInputsForStorage({ headers: { Authorization: 'Bearer abc', 'X-API-Key': 'k', Accept: 'json' }, nested: { client_secret: 's', password: 'p', name: 'ok' } })!
    expect(out).toEqual({ headers: { Authorization: STEP_INPUT_REDACTED, 'X-API-Key': STEP_INPUT_REDACTED, Accept: 'json' }, nested: { client_secret: STEP_INPUT_REDACTED, password: STEP_INPUT_REDACTED, name: 'ok' } })
  })
  it('caps big lists and the total size', () => {
    const out = stepInputsForStorage({ rows: Array.from({ length: 500 }, (_, i) => ({ i, text: 'y'.repeat(300) })) })!
    const json = JSON.stringify(out)
    expect(json.length).toBeLessThanOrEqual(STEP_INPUTS_MAX_BYTES)
    const rows = out.rows as unknown[]
    expect(rows[rows.length - 1]).toMatch(/more$/)
  })
  it('falls back to a preview when nothing fits', () => {
    const wide = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`.padEnd(200, 'z'), 1]))
    const out = stepInputsForStorage(wide, { maxBytes: 1000 })!
    expect(out._truncated).toBe(true)
    expect(String(out.preview).length).toBe(1000)
  })
  it('keeps sensitive markers and wraps non-objects', () => {
    expect(stepInputsForStorage({ token_var: { $sensitive: true } })).toEqual({ token_var: { $sensitive: true } })
    expect(stepInputsForStorage('text')).toEqual({ value: 'text' })
    expect(stepInputsForStorage(undefined)).toBeNull()
  })
})

describe('run details UI and timeline', () => {
  it('StepValues renders key / value rows, Copy JSON and collapses long values', () => {
    const html = renderToStaticMarkup(createElement(StepValues, { title: 'Inputs', value: { function_name: 'sendNotificationToUser', data: { userId: 'u-1', body: 'z'.repeat(200) } }, empty: 'none' }))
    expect(html).toContain('data-step-values="inputs"')
    expect(html).toContain('function_name')
    expect(html).toContain('sendNotificationToUser')
    expect(html).toContain('Copy JSON')
    expect(html).toContain('data-step-value-collapsed')
  })
  it('StepValues shows the empty text when there is nothing', () => {
    const html = renderToStaticMarkup(createElement(StepValues, { title: 'Output', value: {}, empty: 'This step did not run.' }))
    expect(html).toContain('This step did not run.')
    expect(html).not.toContain('Copy JSON')
  })
  it('timeline fields from recorded inputs', () => {
    expect(stepInputFields({ function_name: 'f', data: { a: 1 }, empty: '', _body: 'b' })).toEqual([
      { label: 'function_name', value: 'f' }, { label: 'data', value: '{"a":1}' }, { label: 'body', value: 'b' },
    ])
    expect(stepInputFields(null)).toEqual([])
  })
})

/* ── Pen test 2026-12-09 V-3: HTTP step secrets in headers, body and URL path ── */

import { headersForRecord, redactSecretText, secretHeaderValues, urlForRecord } from '@/lib/workflow-step-inputs'
import { registerRunSecrets, scrubForRun } from '@/lib/workflow-secrets'

describe('HTTP step values as recorded (V-3)', () => {
  it('keeps only safe header values', () => {
    const headers = { 'Content-Type': 'application/json', Accept: 'text/csv', 'X-Auth': 'CANARYD', 'X-Shared': 'CANARYJ', Authorization: 'Bearer CANARYTOKEN', 'X-Empty': '' }
    expect(headersForRecord(headers)).toEqual({ 'Content-Type': 'application/json', Accept: 'text/csv', 'X-Auth': STEP_INPUT_REDACTED, 'X-Shared': STEP_INPUT_REDACTED, Authorization: STEP_INPUT_REDACTED, 'X-Empty': '' })
    expect(secretHeaderValues(headers).sort()).toEqual(['Bearer CANARYTOKEN', 'CANARYD', 'CANARYJ', 'CANARYTOKEN'].sort())
  })

  it('URLs keep their origin and first path segment; query values are masked', () => {
    expect(urlForRecord('https://hooks.slack.com/services/T000/B000/SECRETPATH?key=Q')).toBe('https://hooks.slack.com/services/***?key=***')
    expect(urlForRecord('https://u:p@api.example.com/v1')).toBe('https://api.example.com/v1')
    expect(urlForRecord('https://api.example.com')).toBe('https://api.example.com')
    expect(urlForRecord('not a url/with/path?x=1')).toBe('not a url/with/***')
  })

  it('masks credential-shaped fragments of a text body', () => {
    expect(redactSecretText('Bearer CANARYK token=CANARYL and plain words')).toBe(`Bearer ${STEP_INPUT_REDACTED} token=${STEP_INPUT_REDACTED} and plain words`)
  })

  it('header secrets registered for the run are scrubbed from errors and logs', () => {
    registerRunSecrets('run-v3', secretHeaderValues({ 'X-Auth': 'CANARYD1234', Authorization: 'Bearer CANARYTOKEN99' }))
    const scrubbed = JSON.stringify(scrubForRun('run-v3', { error: 'echo CANARYD1234 / CANARYTOKEN99', logs: ['Bearer CANARYTOKEN99'] }))
    expect(scrubbed).not.toMatch(/CANARY/)
  })

  it('the HTTP step records redacted headers, URL and body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })))
    const node = { id: 'h', type: 'http_request', label: 'H', position: { x: 0, y: 0 }, config: { url: 'https://hooks.slack.com/services/T0/B0/PATHSECRET?sig=Q1', method: 'POST', content_type: 'text', body: 'Bearer CANARYBODY1 token=CANARYBODY2', headers: [{ key: 'X-Shared', value: 'CANARYHDR' }, { key: 'Accept', value: 'application/json' }] } } as unknown as Node
    const ctx = makeCtx()
    await __testing.executeNode(node, [node], [], ctx)
    const recorded = JSON.stringify(ctx.nodeResults.h?.inputs ?? null)
    expect(recorded).not.toBe('null')
    expect(recorded).not.toMatch(/CANARY|PATHSECRET|Q1/)
    expect(recorded).toContain('application/json')
    expect(recorded).toContain('https://hooks.slack.com/services/***')
  })
})
