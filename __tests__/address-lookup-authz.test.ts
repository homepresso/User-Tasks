import { beforeEach, describe, expect, it, vi } from 'vitest'

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * lib/services/address-lookup.ts: the connector comes from the saved field
 * (never the request), tenant scoping, public-form opt-in, rate limit,
 * input validation, and friendly provider failures.
 */

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const FORM = '33333333-3333-4333-8333-333333333333'
const CONN = '44444444-4444-4444-8444-444444444444'
const FOREIGN_CONN = '55555555-5555-4555-8555-555555555555'
const OPENAI_CONN = '66666666-6666-4666-8666-666666666666'
const TASK = '77777777-7777-4777-8777-777777777777'

const state = {
  rows: {} as Record<string, any[]>,
  rate: { ok: true, retryAfterMs: 0 },
  fetch: vi.fn(),
}

/** A minimal PostgREST-ish builder over in-memory rows (eq / in filters, maybeSingle, thenable). */
function fakeDb() {
  return {
    from(table: string) {
      const filters: Array<(r: any) => boolean> = []
      const b: any = {
        select: () => b,
        order: () => b,
        eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return b },
        in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return b },
        is: () => b,
        maybeSingle: async () => ({ data: (state.rows[table] ?? []).find((r) => filters.every((f) => f(r))) ?? null, error: null }),
        then: (res: any) => res({ data: (state.rows[table] ?? []).filter((r) => filters.every((f) => f(r))), error: null }),
      }
      return b
    },
  }
}

vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig() as any), serviceRoleClient: async () => fakeDb() }))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn(async () => state.rate) }))
vi.mock('@/lib/services/object-access', () => ({
  requireObjectAccess: vi.fn(async () => {}),
  deniedObjectIds: vi.fn(async () => new Set<string>()),
}))
vi.mock('@/lib/integrations/http', () => ({ connectorFetch: (url: string, init: RequestInit) => state.fetch(url, init) }))
vi.mock('@/lib/services/form-lookup', () => ({
  loadLookupTask: vi.fn(async (_ctx: any, _db: any, id: string) => {
    if (id !== TASK) throw Object.assign(new Error('Task not found'), { code: 'not_found' })
    return { id: TASK, metadata: { fields: [{ key: 'site', label: 'Site', type: 'address', address: { connector_id: CONN } }] } }
  }),
}))
vi.mock('@/lib/services/apps', () => ({
  getPresentedPage: vi.fn(async () => ({ layout: { rows: [{ widgets: [{ type: 'actions', config: { buttons: [{ action: { kind: 'start_workflow', prompt: { title: 'Save', fields: [{ name: 'location', label: 'Address', kind: 'address', address: { connector_id: CONN } }, { name: 'notes', label: 'Notes', kind: 'text' }] } } }] } }] }] } })),
  getApp: vi.fn(async () => ({ rules: [] })),
}))

import { addressDetails, addressSuggest, findAddressPromptField, listAddressConnectors, type AddressSource } from '@/lib/services/address-lookup'
import { ServiceError, type ServiceContext } from '@/lib/services/context'
import { addressSourceOf, AddressBody } from '@/lib/address/route'

function ctx(over: Partial<ServiceContext> = {}): ServiceContext {
  return { supabase: {} as any, tenantId: TENANT, actorId: 'user-1', permissions: new Set(['forms.submit', 'tasks.complete', 'apps.view']), authKind: 'session', source: 'ui', ...over }
}

function anon(formId = FORM): ServiceContext {
  return { supabase: {} as any, tenantId: TENANT, actorId: null, permissions: new Set(['forms.submit']), authKind: 'anonymous', source: 'anonymous', anonymous: { formId, ipHash: 'iphash', uploads: { enabled: false, maxBytes: 0, maxFiles: 0 } } }
}

const googleRow = (id: string, tenant: string, extra: Record<string, unknown> = {}) => ({
  id, tenant_id: tenant, connector_key: 'google_maps', config: { countries: 'US' }, is_enabled: true, integration_id: `int-${id}`, display_name: 'Maps',
  integration: { id: `int-${id}`, is_active: true, config: { base_url: 'https://places.googleapis.com', auth_type: 'api_key', auth_config: { key_name: 'X-Goog-Api-Key', key_value: 'SERVER-KEY', add_to: 'header' } } },
  ...extra,
})

function formRow(fieldAddress: Record<string, unknown>) {
  return { id: FORM, tenant_id: TENANT, fields: [{ key: 'location', label: 'Location', type: 'address', address: fieldAddress }, { key: 'city', label: 'City', type: 'text' }] }
}

const suggestionReply = () => new Response(JSON.stringify({ suggestions: [{ placePrediction: { placeId: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', structuredFormat: { mainText: { text: '1600 Amphitheatre Pkwy' }, secondaryText: { text: 'Mountain View, CA' } } } }] }), { status: 200 })

beforeEach(() => {
  state.rate = { ok: true, retryAfterMs: 0 }
  state.fetch = vi.fn(async () => suggestionReply())
  state.rows = {
    forms: [formRow({ connector_id: CONN })],
    tenant_connectors: [
      googleRow(CONN, TENANT),
      googleRow(FOREIGN_CONN, OTHER),
      { ...googleRow(OPENAI_CONN, TENANT), connector_key: 'openai' },
    ],
  }
})

const form: AddressSource = { kind: 'form', form_id: FORM }

describe('the connector comes from the saved field', () => {
  it('a form field: suggestions from its connector, key only in the provider request', async () => {
    const out = await addressSuggest(ctx(), form, { field_key: 'location', query: '1600 Amph', session_token: '6f1c1e2a-1d4b-4f39-9a51-0b1c2d3e4f5a' })
    expect(out).toEqual({ provider: 'google', suggestions: [{ id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', primary: '1600 Amphitheatre Pkwy', secondary: 'Mountain View, CA' }] })
    expect(JSON.stringify(out)).not.toContain('SERVER-KEY')
    const [url, init] = state.fetch.mock.calls[0]
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete')
    expect(init.headers['X-Goog-Api-Key']).toBe('SERVER-KEY')
    expect(JSON.parse(init.body)).toMatchObject({ sessionToken: '6f1c1e2a-1d4b-4f39-9a51-0b1c2d3e4f5a', includedRegionCodes: ['us'] })
  })

  it('the request body cannot name a connector for a saved surface (strict schema; connector_id is the designer preview only)', () => {
    expect(AddressBody.safeParse({ form_id: FORM, field_key: 'location', query: 'abc', connector: CONN }).success).toBe(false)
    // form_id wins over connector_id: the saved field decides.
    expect(addressSourceOf({ form_id: FORM, connector_id: FOREIGN_CONN, field_key: 'location' })).toEqual({ kind: 'form', form_id: FORM })
  })

  it('a field that is not an address field, or a missing field, is refused', async () => {
    await expect(addressSuggest(ctx(), form, { field_key: 'city', query: 'abc' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(addressSuggest(ctx(), form, { field_key: 'nope', query: 'abc' })).rejects.toMatchObject({ code: 'not_found' })
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it('a task form field (task authorisation by loadLookupTask)', async () => {
    const out = await addressSuggest(ctx(), { kind: 'task', task_id: TASK }, { field_key: 'site', query: 'abcd' })
    expect(out.suggestions).toHaveLength(1)
  })

  it('an app prompt field saved on the page', async () => {
    const out = await addressSuggest(ctx(), { kind: 'app', app: 'crm', page: 'home' }, { field_key: 'location', query: 'abcd' })
    expect(out.suggestions).toHaveLength(1)
    await expect(addressSuggest(ctx(), { kind: 'app', app: 'crm', page: 'home' }, { field_key: 'notes', query: 'abcd' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(addressSuggest(ctx({ authKind: 'api_key' }), { kind: 'app', app: 'crm', page: 'home' }, { field_key: 'location', query: 'abcd' })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('finds prompt fields and Input widgets of kind address only', () => {
    const layout = { a: [{ name: 'x', kind: 'text', label: 'X' }, { variable: 'addr', kind: 'address', address: { connector_id: CONN } }] }
    expect(findAddressPromptField(layout, 'addr')).toMatchObject({ variable: 'addr' })
    expect(findAddressPromptField(layout, 'x')).toBeNull()
  })
})

describe('tenant scoping', () => {
  it('a field pointing at another workspace\'s connector gets nothing', async () => {
    state.rows.forms = [formRow({ connector_id: FOREIGN_CONN })]
    await expect(addressSuggest(ctx(), form, { field_key: 'location', query: 'abcd' })).rejects.toMatchObject({ code: 'validation_error' })
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it('a non-map connector is refused, a switched-off one too', async () => {
    state.rows.forms = [formRow({ connector_id: OPENAI_CONN })]
    await expect(addressSuggest(ctx(), form, { field_key: 'location', query: 'abcd' })).rejects.toMatchObject({ code: 'validation_error' })
    state.rows.forms = [formRow({ connector_id: CONN })]
    state.rows.tenant_connectors = [googleRow(CONN, TENANT, { is_enabled: false })]
    await expect(addressSuggest(ctx(), form, { field_key: 'location', query: 'abcd' })).rejects.toThrow(/switched off/)
  })

  it('another workspace\'s form is not found', async () => {
    await expect(addressSuggest(ctx({ tenantId: OTHER }), form, { field_key: 'location', query: 'abcd' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('designer preview names a connector but needs a designer permission (and stays in the workspace)', async () => {
    const preview: AddressSource = { kind: 'preview', connector_id: CONN }
    await expect(addressSuggest(ctx(), preview, { query: 'abcd' })).rejects.toMatchObject({ code: 'forbidden' })
    const designer = ctx({ permissions: new Set(['forms.edit']) })
    expect((await addressSuggest(designer, preview, { query: 'abcd' })).suggestions).toHaveLength(1)
    await expect(addressSuggest(designer, { kind: 'preview', connector_id: FOREIGN_CONN }, { query: 'abcd' })).rejects.toMatchObject({ code: 'validation_error' })
  })

  it('lists only this workspace\'s map connectors, without config or keys', async () => {
    const list = await listAddressConnectors(ctx({ permissions: new Set(['forms.edit']) }))
    expect(list).toEqual([{ id: CONN, name: 'Maps', connector_key: 'google_maps', provider: 'google', is_enabled: true }])
    await expect(listAddressConnectors(ctx())).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('public form links', () => {
  it('refused unless the designer turned on public suggestions for the field', async () => {
    await expect(addressSuggest(anon(), form, { field_key: 'location', query: 'abcd' })).rejects.toMatchObject({ code: 'forbidden' })
    state.rows.forms = [formRow({ connector_id: CONN, public_lookup: true })]
    expect((await addressSuggest(anon(), form, { field_key: 'location', query: 'abcd' })).suggestions).toHaveLength(1)
  })

  it('only the link\'s own form, and never a task / app / preview source', async () => {
    state.rows.forms = [formRow({ connector_id: CONN, public_lookup: true })]
    await expect(addressSuggest(anon('99999999-9999-4999-8999-999999999999'), form, { field_key: 'location', query: 'abcd' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(addressSuggest(anon(), { kind: 'preview', connector_id: CONN }, { query: 'abcd' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(addressSuggest(anon(), { kind: 'task', task_id: TASK }, { field_key: 'site', query: 'abcd' })).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('limits and validation', () => {
  it('fewer than 3 characters asks nothing; more than 200 is refused', async () => {
    expect(await addressSuggest(ctx(), form, { field_key: 'location', query: 'ab' })).toEqual({ provider: 'google', suggestions: [], too_short: true })
    await expect(addressSuggest(ctx(), form, { field_key: 'location', query: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'validation_error' })
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it('rate limited per caller (429 with retry-after)', async () => {
    state.rate = { ok: false, retryAfterMs: 5000 }
    const err = await addressSuggest(ctx(), form, { field_key: 'location', query: 'abcd' }).catch((e) => e)
    expect(err).toBeInstanceOf(ServiceError)
    expect(err.code).toBe('rate_limited')
    expect(err.details).toEqual({ retry_after_ms: 5000 })
    expect(state.fetch).not.toHaveBeenCalled()
  })

  it('a provider failure is a friendly 502 (no provider detail), so the control degrades to text', async () => {
    state.fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'API key not valid. key=SERVER-KEY' } }), { status: 400 }))
    const err = await addressSuggest(ctx(), form, { field_key: 'location', query: 'abcd' }).catch((e) => e)
    expect(err.status).toBe(502)
    expect(err.message).toBe('Address suggestions are not available right now')
  })

  it('details: unknown ids are a validation error; a good one returns the normalized address', async () => {
    await expect(addressDetails(ctx(), form, { field_key: 'location', id: '' })).rejects.toMatchObject({ code: 'validation_error' })
    await expect(addressDetails(ctx(), form, { field_key: 'location', id: 'not a place id' })).rejects.toMatchObject({ code: 'validation_error' })
    state.fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', formattedAddress: '1 A St, Denver, CO 80202, USA', addressComponents: [{ longText: 'Denver', types: ['locality'] }, { longText: 'Colorado', shortText: 'CO', types: ['administrative_area_level_1'] }, { longText: 'United States', shortText: 'US', types: ['country'] }], location: { latitude: 39.7, longitude: -104.9 } }), { status: 200 }))
    const out = await addressDetails(ctx(), form, { field_key: 'location', id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', session_token: 'sess-12345678' })
    expect(out.address).toMatchObject({ city: 'Denver', region: 'CO', country_code: 'US', lat: 39.7, lng: -104.9, provider: 'google' })
    expect(state.fetch.mock.calls[0][0]).toContain('sessionToken=sess-12345678')
  })
})
