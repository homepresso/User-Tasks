import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { googleMapsConnector } from '@/lib/connectors/definitions/google-maps'
import { azureMapsConnector } from '@/lib/connectors/definitions/azure-maps'
import { CONNECTOR_CATALOG, getConnectorDefinition } from '@/lib/connectors/registry'
import { runConnectorProbe } from '@/lib/connectors/test-probes'
import { isSensitiveKey } from '@/lib/secret-keys'
import { encryptSensitiveFields } from '@/lib/secret-fields'
import { addressAutocomplete, addressConnectionFrom, addressDetails, AddressProviderError, effectiveCountries } from '@/lib/address/runtime'
import { encodeAzureSuggestionId } from '@/lib/address/azure'

/* eslint-disable @typescript-eslint/no-explicit-any */

afterEach(() => { vi.unstubAllGlobals() })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('map connector definitions', () => {
  it('are registered, read-only, and found by "Bing" searches (Azure Maps)', () => {
    expect(getConnectorDefinition('google_maps')).toBe(googleMapsConnector)
    expect(getConnectorDefinition('azure_maps')).toBe(azureMapsConnector)
    expect(CONNECTOR_CATALOG.filter((c) => c.key === 'google_maps' || c.key === 'azure_maps')).toHaveLength(2)
    for (const def of [googleMapsConnector, azureMapsConnector]) {
      expect(def.referenceTemplates.every((t) => t.risk === 'read')).toBe(true)
      expect(def.credentialFields.map((f) => f.key)).toEqual(['api_key'])
      expect(def.credentialFields[0].type).toBe('password')
    }
    expect(googleMapsConnector.referenceTemplates.map((t) => t.key)).toEqual(['address_autocomplete', 'place_details', 'geocode_address'])
    expect(azureMapsConnector.referenceTemplates.map((t) => t.key)).toEqual(['address_autocomplete', 'geocode_address', 'reverse_geocode'])
    expect(azureMapsConnector.description.toLowerCase()).toContain('bing maps')
  })

  it('keys are sensitive (encrypted at rest, masked) in both the connector credentials and the integration config', () => {
    expect(isSensitiveKey('api_key')).toBe(true)
    const g = googleMapsConnector.buildIntegrationConfig({}, { api_key: ' AIzaKEY ' })
    expect(g).toEqual({ base_url: 'https://places.googleapis.com', auth_type: 'api_key', auth_config: { key_name: 'X-Goog-Api-Key', key_value: 'AIzaKEY', add_to: 'header' } })
    expect(isSensitiveKey('key_value')).toBe(true)
    const a = azureMapsConnector.buildIntegrationConfig({ geography: 'eu' }, { api_key: 'azkey' })
    expect(a.base_url).toBe('https://eu.atlas.microsoft.com')
    expect(a.auth_config).toEqual({ key_name: 'subscription-key', key_value: 'azkey', add_to: 'header' })
    if (process.env.ENCRYPTION_KEY) expect(encryptSensitiveFields(g).auth_config.key_value).toMatch(/^enc:v1:/)
  })

  it('Place Details asks only for address fields (field mask header), templates use the session token', () => {
    const details = googleMapsConnector.referenceTemplates.find((t) => t.key === 'place_details')!
    expect(details.headers?.['X-Goog-FieldMask']).toContain('formattedAddress')
    expect(details.headers?.['X-Goog-FieldMask']).not.toContain('reviews')
    expect(details.pathTemplate).toContain('sessionToken={{session_token}}')
    const auto = googleMapsConnector.referenceTemplates.find((t) => t.key === 'address_autocomplete')!
    expect(auto.bodyTemplate).toContain('"sessionToken":{{session_token}}')
  })
})

describe('Test connection (fetch mocked)', () => {
  it('Google: one autocomplete call with the key in X-Goog-Api-Key (never in the URL)', async () => {
    const calls: Array<{ url: string; init: any }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => { calls.push({ url: String(url), init }); return json({ suggestions: [{ placePrediction: { placeId: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', structuredFormat: { mainText: { text: '1600 Amphitheatre Pkwy' } } } }] }) }))
    const creds = { api_key: 'AIzaTEST' }
    const result = await runConnectorProbe('google_maps', { countries: 'US' }, creds, googleMapsConnector.buildIntegrationConfig({}, creds) as any)
    expect(result.ok).toBe(true)
    expect(result.message).toMatch(/Google Places API \(New\).*1 suggestion/)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://places.googleapis.com/v1/places:autocomplete')
    expect(calls[0].url).not.toContain('AIzaTEST')
    const headers = new Headers(calls[0].init.headers)
    expect(headers.get('x-goog-api-key')).toBe('AIzaTEST')
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ input: '1600 Amphitheatre Parkway', includedRegionCodes: ['us'] })
  })

  it('Google: a 403 explains the API / key restriction', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { code: 403, message: 'Places API (New) has not been used in project 123 before or it is disabled.' } }, 403)))
    const creds = { api_key: 'AIzaTEST' }
    const result = await runConnectorProbe('google_maps', {}, creds, googleMapsConnector.buildIntegrationConfig({}, creds) as any)
    expect(result.ok).toBe(false)
    expect(result.statusCode).toBe(403)
    expect(result.message).toMatch(/disabled.*Places API \(New\) is enabled/)
  })

  it('Azure: subscription-key header; falls back to the GA geocoder when autocomplete is not served', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
      calls.push(String(url))
      expect(new Headers(init.headers).get('subscription-key')).toBe('az-key')
      if (String(url).includes('geocode:autocomplete')) return json({ error: { code: 'NotFound', message: 'Resource not found' } }, 404)
      return json({ type: 'FeatureCollection', features: [] })
    }))
    const creds = { api_key: 'az-key' }
    const result = await runConnectorProbe('azure_maps', {}, creds, azureMapsConnector.buildIntegrationConfig({}, creds) as any)
    expect(result.ok).toBe(true)
    expect(calls.map((u) => new URL(u).pathname)).toEqual(['/geocode:autocomplete', '/geocode'])
    expect(calls.every((u) => !u.includes('az-key'))).toBe(true)
  })

  it('no key: asks for it without calling out', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const result = await runConnectorProbe('azure_maps', {}, {}, azureMapsConnector.buildIntegrationConfig({}, {}) as any)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/subscription key/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('runtime', () => {
  const google = addressConnectionFrom('google_maps', { countries: 'US, CA', language: 'en', types: 'address' }, googleMapsConnector.buildIntegrationConfig({}, { api_key: 'k' }))!
  const azure = addressConnectionFrom('azure_maps', { countries: 'US' }, azureMapsConnector.buildIntegrationConfig({}, { api_key: 'k' }))!

  it('reads the connection from the connector config + integration config (null for other connectors / no key)', () => {
    expect(google).toMatchObject({ provider: 'google', countries: ['US', 'CA'], language: 'en', types: 'address' })
    expect(addressConnectionFrom('openai', {}, { auth_config: { key_value: 'x' } })).toBeNull()
    expect(addressConnectionFrom('google_maps', {}, { auth_config: {} })).toBeNull()
  })

  it('countries: a request may only narrow within the configured list', () => {
    expect(effectiveCountries(google, undefined, 'ca')).toEqual(['CA'])
    expect(effectiveCountries(google, undefined, 'FR')).toEqual(['US', 'CA'])
    expect(effectiveCountries(google, ['NZ'], null)).toEqual(['NZ'])
    expect(effectiveCountries({ ...google, countries: [] }, undefined, 'FR')).toEqual(['FR'])
  })

  it('Google details sends the session token and the field mask', async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://places.googleapis.com/v1/places/ChIJj61dQgK6j4AR4GeTYWZsKWw?sessionToken=sess-12345678&languageCode=en')
      expect((init.headers as Record<string, string>)['X-Goog-FieldMask']).toContain('addressComponents')
      return json({ id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', formattedAddress: '1 A St', location: { latitude: 1, longitude: 2 } })
    })
    const a = await addressDetails(google, { id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', sessionToken: 'sess-12345678', countries: ['US', 'CA'] }, { fetchImpl })
    expect(a).toMatchObject({ formatted: '1 A St', lat: 1, lng: 2, provider: 'google' })
    await expect(addressDetails(google, { id: '../../etc' }, { fetchImpl })).rejects.toBeInstanceOf(AddressProviderError)
  })

  it('Azure details decodes the id (no call) or geocodes once when it had no coordinates', async () => {
    const fetchImpl = vi.fn(async () => json({ features: [{ geometry: { coordinates: [-122.3, 47.6] }, properties: { address: { formattedAddress: '400 Broad St', postalCode: '98109' } } }] }))
    const withCoords = encodeAzureSuggestionId({ formatted: 'x', line1: '', line2: '', city: '', region: '', postcode: '', country: '', country_code: 'US', lat: 1, lng: 2, place_id: '', provider: 'azure' })
    expect(await addressDetails(azure, { id: withCoords }, { fetchImpl })).toMatchObject({ lat: 1, lng: 2 })
    expect(fetchImpl).not.toHaveBeenCalled()
    const noCoords = encodeAzureSuggestionId({ formatted: '400 Broad St, Seattle', line1: '400 Broad St', line2: '', city: 'Seattle', region: 'WA', postcode: '', country: '', country_code: 'US', lat: null, lng: null, place_id: '', provider: 'azure' })
    expect(await addressDetails(azure, { id: noCoords }, { fetchImpl })).toMatchObject({ lat: 47.6, lng: -122.3, postcode: '98109', city: 'Seattle' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('Azure autocomplete filters to several countries client-side; provider errors surface as AddressProviderError', async () => {
    const two = { ...azure, countries: ['US', 'CA'] }
    const fetchImpl = vi.fn(async () => json({ features: [
      { properties: { address: { formattedAddress: 'A, US', countryRegion: { ISO: 'US' } } } },
      { properties: { address: { formattedAddress: 'B, FR', countryRegion: { ISO: 'FR' } } } },
    ] }))
    const out = await addressAutocomplete(two, { query: 'abc', countries: ['US', 'CA'] }, { fetchImpl })
    expect(out.map((s) => s.primary)).toEqual(['A, US'])
    const failing = vi.fn(async () => json({ error: { message: 'Access denied' } }, 401))
    await expect(addressAutocomplete(azure, { query: 'abc' }, { fetchImpl: failing })).rejects.toMatchObject({ status: 401 })
  })
})
