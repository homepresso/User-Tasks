/**
 * Address autocomplete runtime (server only): one map connector's
 * autocomplete and details calls, egress guarded (lib/integrations/http),
 * with short timeouts and no retries (the person is typing). The key is read
 * from the connector's decrypted integration config and only ever sent to
 * the provider.
 */

import { connectorFetch } from '@/lib/integrations/http'
import {
  ADDRESS_LIMITS, addressProviderFor, parseCountryList, parseLocationBias,
  type AddressProvider, type AddressSuggestion, type NormalizedAddress,
} from './types'
import {
  GOOGLE_DETAILS_FIELD_MASK, GOOGLE_PLACES_BASE, googleAutocompleteBody, googleDetailsPath, isGooglePlaceId, normalizeGooglePlace, normalizeGoogleSuggestions,
} from './google'
import {
  azureAutocompletePath, azureBaseUrl, azureGeocodePath, azureSuggestions, decodeAzureSuggestionId, normalizeAzureFeatures,
} from './azure'

/* eslint-disable @typescript-eslint/no-explicit-any -- stored configs and provider JSON */

export interface AddressConnection {
  provider: AddressProvider
  baseUrl: string
  apiKey: string
  countries: string[]
  language: string | null
  bias: { lat: number; lng: number; radius: number } | null
  types: string | null
}

export class AddressProviderError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'AddressProviderError'
  }
}

const TIMEOUT_MS = 6000

/**
 * The connection a connector row describes: its key from the decrypted
 * integration config (auth_config.key_value), its options from the
 * connector config. Null when the connector is not a map connector or has
 * no key.
 */
export function addressConnectionFrom(connectorKey: string, connectorConfig: Record<string, any> | null | undefined, integrationConfig: Record<string, any> | null | undefined): AddressConnection | null {
  const provider = addressProviderFor(connectorKey)
  if (!provider) return null
  const apiKey = String(integrationConfig?.auth_config?.key_value ?? '').trim()
  if (!apiKey) return null
  const cfg = connectorConfig ?? {}
  const language = typeof cfg.language === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(cfg.language.trim()) ? cfg.language.trim() : null
  return {
    provider,
    baseUrl: provider === 'google' ? GOOGLE_PLACES_BASE : azureBaseUrl(cfg.geography),
    apiKey,
    countries: parseCountryList(cfg.countries),
    language,
    bias: parseLocationBias(cfg.location_bias),
    types: typeof cfg.types === 'string' ? cfg.types : null,
  }
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>

async function call(conn: AddressConnection, path: string, init: RequestInit, extraHeaders: Record<string, string>, fetchImpl?: FetchImpl): Promise<any> {
  const headers: Record<string, string> = { Accept: 'application/json', ...extraHeaders }
  if (conn.provider === 'google') headers['X-Goog-Api-Key'] = conn.apiKey
  else headers['subscription-key'] = conn.apiKey
  if (init.body) headers['Content-Type'] = 'application/json'
  const res = fetchImpl
    ? await fetchImpl(`${conn.baseUrl}${path}`, { ...init, headers })
    : await connectorFetch(`${conn.baseUrl}${path}`, { ...init, headers }, { timeoutMs: TIMEOUT_MS, maxAttempts: 1 })
  const json = await res.json().catch(() => null)
  if (!res.ok) {
    const detail = json?.error?.message ?? json?.error?.code ?? json?.message ?? `HTTP ${res.status}`
    throw new AddressProviderError(String(detail).slice(0, 300), res.status)
  }
  return json
}

/** The countries a call restricts to: the request's narrowing (only within the configured list), else the field's, else the connector's. */
export function effectiveCountries(conn: AddressConnection, fieldCountries: string[] | undefined, requested?: string | null): string[] {
  const configured = fieldCountries?.length ? fieldCountries : conn.countries
  const req = typeof requested === 'string' ? requested.trim().toUpperCase() : ''
  if (/^[A-Z]{2}$/.test(req) && (!configured.length || configured.includes(req))) return [req]
  return configured
}

export async function addressAutocomplete(
  conn: AddressConnection,
  input: { query: string; sessionToken?: string | null; countries?: string[] },
  deps: { fetchImpl?: FetchImpl } = {},
): Promise<AddressSuggestion[]> {
  const countries = input.countries ?? conn.countries
  if (conn.provider === 'google') {
    const body = googleAutocompleteBody({ query: input.query, sessionToken: input.sessionToken, countries, language: conn.language, bias: conn.bias, types: conn.types })
    const json = await call(conn, '/v1/places:autocomplete', { method: 'POST', body: JSON.stringify(body) }, {}, deps.fetchImpl)
    return normalizeGoogleSuggestions(json)
  }
  const options = { query: input.query, countries, language: conn.language, bias: conn.bias, types: conn.types, top: ADDRESS_LIMITS.maxSuggestions }
  let json: any
  try {
    json = await call(conn, azureAutocompletePath(options), { method: 'GET' }, {}, deps.fetchImpl)
  } catch (e) {
    // The preview autocomplete call isn't served everywhere: the GA geocoder answers the typed text instead.
    if (!(e instanceof AddressProviderError) || (e.status !== 400 && e.status !== 404)) throw e
    json = await call(conn, azureGeocodePath(options), { method: 'GET' }, {}, deps.fetchImpl)
  }
  let addresses = normalizeAzureFeatures(json)
  // Several countries: the API takes one, so the rest are filtered here.
  if (countries.length > 1) addresses = addresses.filter((a) => !a.country_code || countries.includes(a.country_code))
  return azureSuggestions(addresses)
}

export async function addressDetails(
  conn: AddressConnection,
  input: { id: string; sessionToken?: string | null; countries?: string[] },
  deps: { fetchImpl?: FetchImpl } = {},
): Promise<NormalizedAddress> {
  if (conn.provider === 'google') {
    if (!isGooglePlaceId(input.id)) throw new AddressProviderError('Unknown place', 400)
    const region = input.countries?.length === 1 ? input.countries[0] : null
    const json = await call(conn, googleDetailsPath(input.id, { sessionToken: input.sessionToken, language: conn.language, region }), { method: 'GET' }, { 'X-Goog-FieldMask': GOOGLE_DETAILS_FIELD_MASK }, deps.fetchImpl)
    const address = normalizeGooglePlace(json)
    if (!address) throw new AddressProviderError('The place has no address', 502)
    return address
  }
  const decoded = decodeAzureSuggestionId(input.id)
  if (!decoded) throw new AddressProviderError('Unknown place', 400)
  if (decoded.lat !== null && decoded.lng !== null) return decoded
  // An autocomplete suggestion without coordinates: geocode its text (one call).
  const json = await call(conn, azureGeocodePath({ query: decoded.formatted, countries: decoded.country_code ? [decoded.country_code] : [], top: 1 }), { method: 'GET' }, {}, deps.fetchImpl)
  const [hit] = normalizeAzureFeatures(json)
  return hit ? { ...decoded, lat: hit.lat, lng: hit.lng, postcode: decoded.postcode || hit.postcode, place_id: decoded.place_id || hit.place_id } : decoded
}
