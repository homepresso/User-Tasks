/**
 * Azure Maps (the successor of Bing Maps for Enterprise): request builders
 * and response normalizers (pure; the server performs the calls,
 * lib/address/runtime.ts). Shared-key auth: the `subscription-key` header.
 *
 *  - Autocomplete: GET /geocode:autocomplete (Search API, preview version)
 *    — when the account / region does not serve it, the runtime falls back
 *    to the GA geocoder below with the typed text.
 *  - Geocode: GET /geocode?api-version=2025-01-01 (GA)
 *  - Reverse geocode: GET /reverse-geocode?api-version=2025-01-01
 *
 * Azure has no "details by id" call: a suggestion's id carries the address
 * it stands for (encoded, `az1.` + base64url JSON), and details decodes it
 * — geocoding the formatted text when the suggestion had no coordinates.
 */

import type { AddressSuggestion, NormalizedAddress } from './types'
import { ADDRESS_LIMITS, normalizeAddressValue } from './types'

export const AZURE_GEOCODE_VERSION = '2025-01-01'
export const AZURE_AUTOCOMPLETE_VERSION = '2025-06-01-preview'

export function azureBaseUrl(geography: unknown): string {
  if (geography === 'us') return 'https://us.atlas.microsoft.com'
  if (geography === 'eu') return 'https://eu.atlas.microsoft.com'
  return 'https://atlas.microsoft.com'
}

export interface AzureQueryOptions {
  query: string
  countries?: string[]
  language?: string | null
  bias?: { lat: number; lng: number } | null
  types?: string | null
  top?: number
}

export function azureAutocompletePath(o: AzureQueryOptions): string {
  const q = new URLSearchParams({ 'api-version': AZURE_AUTOCOMPLETE_VERSION, query: o.query, top: String(o.top ?? 5) })
  // One country region per call (the API takes a single ISO code).
  if (o.countries?.length === 1) q.set('countryRegion', o.countries[0])
  if (o.language) q.set('language', o.language)
  if (o.bias) q.set('coordinates', `${o.bias.lng},${o.bias.lat}`)
  q.set('resultTypeGroups', o.types === 'address' ? 'Address' : 'Address,Place')
  return `/geocode:autocomplete?${q.toString()}`
}

export function azureGeocodePath(o: AzureQueryOptions): string {
  const q = new URLSearchParams({ 'api-version': AZURE_GEOCODE_VERSION, query: o.query, top: String(o.top ?? 5) })
  if (o.countries?.length === 1) q.set('countryRegion', o.countries[0])
  if (o.language) q.set('view', 'Auto')
  if (o.bias) q.set('coordinates', `${o.bias.lng},${o.bias.lat}`)
  return `/geocode?${q.toString()}`
}

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON */

/** One GeoJSON feature (geocode or autocomplete) as a normalized address. */
export function normalizeAzureFeature(feature: any): NormalizedAddress | null {
  const props = feature?.properties ?? {}
  const a = props.address ?? {}
  const number = String(a.streetNumber ?? '')
  const street = String(a.streetName ?? '')
  const line1 = String(a.addressLine ?? '') || [number, street].filter(Boolean).join(' ') || String(props.name ?? '')
  const districts: any[] = Array.isArray(a.adminDistricts) ? a.adminDistricts : []
  const code = String(a.countryRegion?.ISO ?? a.countryRegion?.iso ?? '').toUpperCase()
  const region = String(districts[0]?.shortName ?? districts[0]?.name ?? '')
  const formatted = String(a.formattedAddress ?? '') || [line1, a.locality, region, a.postalCode].filter(Boolean).join(', ')
  if (!formatted) return null
  const point = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates
    : Array.isArray(props.geocodePoints?.[0]?.geometry?.coordinates) ? props.geocodePoints[0].geometry.coordinates : null
  const lng = point ? Number(point[0]) : NaN
  const lat = point ? Number(point[1]) : NaN
  return {
    formatted,
    line1,
    line2: '',
    city: String(a.locality ?? a.neighborhood ?? ''),
    region,
    postcode: String(a.postalCode ?? ''),
    country: String(a.countryRegion?.name ?? ''),
    country_code: /^[A-Z]{2}$/.test(code) ? code : '',
    lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
    lng: Number.isFinite(lng) && Math.abs(lng) <= 180 ? lng : null,
    place_id: typeof feature?.id === 'string' ? feature.id : '',
    provider: 'azure',
  }
}

export function normalizeAzureFeatures(payload: any): NormalizedAddress[] {
  const features = Array.isArray(payload?.features) ? payload.features : []
  return features.map(normalizeAzureFeature).filter((x: NormalizedAddress | null): x is NormalizedAddress => x !== null)
}

const PREFIX = 'az1.'

function b64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

/** A suggestion id that carries its address (compact keys). */
export function encodeAzureSuggestionId(address: NormalizedAddress): string {
  const compact = { f: address.formatted, a: address.line1, c: address.city, r: address.region, p: address.postcode, n: address.country, k: address.country_code, y: address.lat, x: address.lng, i: address.place_id }
  return PREFIX + b64url(JSON.stringify(compact))
}

export function decodeAzureSuggestionId(id: unknown): NormalizedAddress | null {
  if (typeof id !== 'string' || !id.startsWith(PREFIX) || id.length > 2000) return null
  try {
    const c = JSON.parse(Buffer.from(id.slice(PREFIX.length), 'base64url').toString('utf8'))
    const address = normalizeAddressValue({ formatted: c.f, line1: c.a, city: c.c, region: c.r, postcode: c.p, country: c.n, country_code: c.k, lat: c.y, lng: c.x, place_id: c.i, provider: 'azure' })
    return address
  } catch {
    return null
  }
}

export function azureSuggestions(addresses: NormalizedAddress[]): AddressSuggestion[] {
  return addresses.slice(0, ADDRESS_LIMITS.maxSuggestions).map((a) => {
    const rest = [a.city, a.region, a.postcode, a.country].filter(Boolean).join(', ')
    return { id: encodeAzureSuggestionId(a), primary: a.line1 || a.formatted, secondary: a.line1 ? rest : '' }
  })
}
