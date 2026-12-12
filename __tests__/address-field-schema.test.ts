import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  TASK_FIELD_TYPES, coerceTaskFieldValues, fieldDefinitionProblems, fieldInputProblems, mergeTaskFieldValues, normalizeTaskFields, validateTaskFieldValues,
} from '@/lib/task-field-schema'
import { addressFillPatch, normalizeAddressConfig, storedAddressValues } from '@/lib/forms/address-field'
import { promptFieldSchema, PROMPT_FIELD_KINDS } from '@/lib/apps/schema-base'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { unpickedAddressFields } from '@/lib/apps/prompt-values'
import { USER_TASK_FIELD_TYPES_DOC } from '@/lib/mcp/workflow-node-docs'
import { AddressAutocomplete, addressFailureMode } from '@/components/address/address-autocomplete'
import { addressTargetFor } from '@/components/forms/address-field'

const CONN = '44444444-4444-4444-8444-444444444444'
const ADDRESS = { formatted: '1 A St, Denver, CO 80202, USA', line1: '1 A St', line2: '', city: 'Denver', region: 'CO', postcode: '80202', country: 'United States', country_code: 'US', lat: 39.7, lng: -104.9, place_id: 'ChIJabcdefghij', provider: 'google' }

describe('field type "address": definition', () => {
  it('is a field type with its config normalized (unknown keys and bad values dropped)', () => {
    expect(TASK_FIELD_TYPES).toContain('address')
    const [f] = normalizeTaskFields([{ key: 'location', label: 'Location', type: 'address', placeholder: 'Start typing', address: { connector_id: CONN.toUpperCase(), countries: 'us, ca, bad1', allow_manual: false, output: 'structured', fill: { city: 'city', lat: 'Bad Key!', evil: 'x' }, public_lookup: true, api_key: 'nope' } }])
    expect(f).toMatchObject({ key: 'location', type: 'address', placeholder: 'Start typing' })
    expect(f.address).toEqual({ connector_id: CONN, countries: ['US', 'CA'], allow_manual: false, output: 'structured', fill: { city: 'city' }, public_lookup: true })
    expect(normalizeAddressConfig({ connector_id: 'not-a-uuid', allow_manual: true })).toEqual({})
    expect(fieldInputProblems([{ key: 'a', label: 'A', type: 'address' }]).errors).toEqual([])
  })

  it('designer problems: a fill target that is not a field, a key clash with <key>_address', () => {
    const fields = (address: unknown, extra: unknown[] = []) => normalizeTaskFields([{ key: 'location', label: 'Location', type: 'address', address }, { key: 'city', label: 'City', type: 'text' }, ...extra])
    // No connector yet is allowed (a plain text input until one is chosen).
    expect(fieldDefinitionProblems(fields({}))).toEqual({})
    expect(fieldDefinitionProblems(fields({ connector_id: CONN, fill: { postcode: 'zip' } }))).toHaveProperty('location', expect.stringMatching(/no field “zip”/))
    expect(fieldDefinitionProblems(fields({ connector_id: CONN, fill: { city: 'city' } }))).toEqual({})
    expect(fieldDefinitionProblems(fields({ connector_id: CONN }, [{ key: 'location_address', label: 'X', type: 'text' }]))).toHaveProperty('location', expect.stringMatching(/location_address/))
  })

  it('is documented for MCP (workflow field types) with its settings', () => {
    expect(USER_TASK_FIELD_TYPES_DOC).toContain('address (Address autocomplete)')
    expect(USER_TASK_FIELD_TYPES_DOC).toContain('{{task_data.<key>_address}}')
  })
})

describe('field type "address": values', () => {
  const fields = normalizeTaskFields([{ key: 'location', label: 'Location', type: 'address', required: true, address: { connector_id: CONN } }])

  it('validates text (and an address object for structured fields) and coerces to the formatted text', () => {
    expect(validateTaskFieldValues(fields, { location: '1 A St' })).toEqual({})
    expect(validateTaskFieldValues(fields, { location: '' })).toHaveProperty('location')
    expect(validateTaskFieldValues(fields, { location: ADDRESS })).toEqual({})
    expect(validateTaskFieldValues(fields, { location: { nope: 1 } })).toHaveProperty('location')
    expect(validateTaskFieldValues(fields, { location: 'x'.repeat(2001) })).toHaveProperty('location')
    expect(coerceTaskFieldValues(fields, { location: ADDRESS })).toEqual({ location: ADDRESS.formatted })
    expect(coerceTaskFieldValues(fields, { location: '  ' })).toEqual({ location: null })
  })

  it('a submission stores the text and the picked address as <key>_address (cleaned, only while the text matches)', () => {
    const meta = { fields: [{ key: 'location', label: 'Location', type: 'address', address: { connector_id: CONN } }] }
    const picked = mergeTaskFieldValues(meta, { location: ADDRESS.formatted, location_address: { ...ADDRESS, extra: '<b>' } })
    expect(picked.errors).toEqual({})
    expect(picked.templateValues.location).toBe(ADDRESS.formatted)
    expect(picked.templateValues.location_address).toEqual(ADDRESS)
    const edited = mergeTaskFieldValues(meta, { location: '1 A St, Denver (back door)', location_address: ADDRESS })
    expect(edited.templateValues.location_address).toBeNull()
    const typed = mergeTaskFieldValues(meta, { location: 'somewhere' })
    expect(typed.templateValues).toMatchObject({ location: 'somewhere', location_address: null })
  })

  it('output "structured" stores the object as the value; manual entry off refuses a typed address', () => {
    const structured = mergeTaskFieldValues({ fields: [{ key: 'location', label: 'Location', type: 'address', address: { connector_id: CONN, output: 'structured' } }] }, { location: ADDRESS.formatted, location_address: ADDRESS })
    expect(structured.templateValues.location).toEqual(ADDRESS)
    const strictMeta = { fields: [{ key: 'location', label: 'Location', type: 'address', address: { connector_id: CONN, allow_manual: false } }] }
    expect(mergeTaskFieldValues(strictMeta, { location: 'typed by hand' }).errors).toHaveProperty('location', expect.stringMatching(/choose an address/))
    expect(mergeTaskFieldValues(strictMeta, { location: ADDRESS.formatted, location_address: ADDRESS }).errors).toEqual({})
    // Drafts (partial saves) don't enforce it.
    expect(mergeTaskFieldValues(strictMeta, { location: 'typed' }, { partial: true }).errors).toEqual({})
  })

  it('fill patches other fields from a pick (numbers for coordinates)', () => {
    expect(addressFillPatch({ fill: { city: 'city', lat: 'lat', postcode: 'zip' } }, ADDRESS as never)).toEqual({ city: 'Denver', lat: 39.7, zip: '80202' })
    expect(addressFillPatch({ fill: { city: 'city' } }, null)).toEqual({ city: null })
    expect(storedAddressValues('a', {}, '', ADDRESS).values).toEqual({ a: null, a_address: null })
  })
})

describe('app prompts and the Input widget', () => {
  it('prompt kind "address" with a connector id (strict: no unknown keys)', () => {
    expect(PROMPT_FIELD_KINDS).toContain('address')
    expect(promptFieldSchema.safeParse({ name: 'location', label: 'Address', kind: 'address', address: { connector_id: CONN, countries: ['US'] } }).success).toBe(true)
    expect(promptFieldSchema.safeParse({ name: 'location', label: 'Address', kind: 'address', address: { connector_id: 'x' } }).success).toBe(false)
    expect(promptFieldSchema.safeParse({ name: 'location', label: 'Address', kind: 'address', address: { connector_id: CONN, api_key: 'k' } }).success).toBe(false)
  })

  it('Input widget kind "address"', () => {
    expect(WIDGET_CONFIG_SCHEMAS.input.safeParse({ variable: 'addr', kind: 'address', address: { connector_id: CONN } }).success).toBe(true)
  })

  it('a strict prompt address counts as missing until a suggestion is picked', () => {
    const fields = [{ name: 'location', kind: 'address', address: { allow_manual: false } }]
    expect(unpickedAddressFields(fields, { location: 'typed' })).toHaveLength(1)
    expect(unpickedAddressFields(fields, { location: ADDRESS.formatted, location_address: JSON.stringify(ADDRESS) })).toHaveLength(0)
    expect(unpickedAddressFields([{ name: 'location', kind: 'address' }], { location: 'typed' })).toHaveLength(0)
  })
})

describe('renderer: where requests go, and degradation to text', () => {
  const field = { key: 'location', address: { connector_id: CONN } }

  it('targets: task / form by id and field key (never a connector), public only when opted in, preview by connector', () => {
    expect(addressTargetFor({ kind: 'task', taskId: 't1' }, field)).toEqual({ kind: 'session', body: { task_id: 't1', field_key: 'location' } })
    expect(addressTargetFor({ kind: 'form', formId: 'f1' }, field)).toEqual({ kind: 'session', body: { form_id: 'f1', field_key: 'location' } })
    expect(addressTargetFor({ kind: 'form', formId: 'f1', anonymous: { token: 'tok', uploadKey: 'u' } }, field).kind).toBe('none')
    expect(addressTargetFor({ kind: 'form', formId: 'f1', anonymous: { token: 'tok', uploadKey: 'u' } }, { key: 'location', address: { connector_id: CONN, public_lookup: true } })).toEqual({ kind: 'public', token: 'tok', uploadKey: 'u', fieldKey: 'location' })
    expect(addressTargetFor({ kind: 'preview' }, field)).toEqual({ kind: 'session', body: { connector_id: CONN } })
    expect(addressTargetFor(null, field).kind).toBe('none')
  })

  it('with a source it is an ARIA combobox; without one it is a plain text input with a hint', () => {
    const base = { id: 'loc', label: 'Location', value: '', onChange: () => {}, onPick: () => {} }
    const live = renderToStaticMarkup(h(AddressAutocomplete, { ...base, target: { kind: 'session', body: { form_id: 'f1', field_key: 'location' } } }))
    expect(live).toMatch(/role="combobox"/)
    expect(live).toMatch(/aria-autocomplete="list"/)
    expect(live).toContain('autoComplete="off"')
    const plain = renderToStaticMarkup(h(AddressAutocomplete, { ...base, value: '12 High St', target: { kind: 'none', reason: 'Address suggestions appear when the form is filled in' } }))
    expect(plain).not.toContain('role="combobox"')
    expect(plain).toContain('value="12 High St"')
    expect(plain).toContain('autoComplete="street-address"')
    expect(plain).toContain('Address suggestions appear when the form is filled in')
  })

  it('a failed request degrades to text, except a rate limit (temporary)', () => {
    expect(addressFailureMode(429)).toBe('retry')
    for (const status of [400, 403, 404, 500, 502, undefined]) expect(addressFailureMode(status)).toBe('degrade')
  })
})
