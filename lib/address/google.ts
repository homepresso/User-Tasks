/**
 * Google Maps Platform — Places API (New): request builders and response
 * normalizers (pure; the server performs the calls, lib/address/runtime.ts).
 *
 *  - Autocomplete: POST https://places.googleapis.com/v1/places:autocomplete
 *  - Place Details: GET  https://places.googleapis.com/v1/places/{id}
 *    (X-Goog-FieldMask: only the address fields — Essentials pricing)
 *  - Text Search (geocode an address): POST /v1/places:searchText
 *
 * The same session token goes on the autocomplete calls and the details
 * call that ends the session, so Google bills them as one session.
 */

import type { AddressSuggestion, NormalizedAddress } from './types'
import { ADDRESS_LIMITS } from './types'

export const GOOGLE_PLACES_BASE = 'https://places.googleapis.com'
/** Place Details fields read (all Essentials / address fields). */
export const GOOGLE_DETAILS_FIELD_MASK = 'id,formattedAddress,shortFormattedAddress,addressComponents,postalAddress,location,displayName,types'
export const GOOGLE_SEARCH_FIELD_MASK = 'places.id,places.formattedAddress,places.addressComponents,places.postalAddress,places.location,places.displayName,places.types'

export type GooglePlaceTypes = 'address' | 'establishment' | 'geocode' | 'any'

/** includedPrimaryTypes per "types" option (Places API (New) Table A / B). */
export function googleIncludedTypes(types: unknown): string[] | undefined {
  switch (types) {
    case 'address': return ['street_address', 'premise', 'subpremise', 'route']
    case 'establishment': return ['establishment']
    case 'geocode': return ['geocode']
    default: return undefined
  }
}

export interface AutocompleteOptions {
  query: string
  sessionToken?: string | null
  countries?: string[]
  language?: string | null
  bias?: { lat: number; lng: number; radius: number } | null
  types?: GooglePlaceTypes | string | null
}

export function googleAutocompleteBody(o: AutocompleteOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { input: o.query }
  if (o.sessionToken) body.sessionToken = o.sessionToken
  if (o.countries?.length) body.includedRegionCodes = o.countries.slice(0, ADDRESS_LIMITS.maxCountries).map((c) => c.toLowerCase())
  if (o.language) body.languageCode = o.language
  if (o.bias) body.locationBias = { circle: { center: { latitude: o.bias.lat, longitude: o.bias.lng }, radius: o.bias.radius } }
  const included = googleIncludedTypes(o.types)
  if (included) body.includedPrimaryTypes = included
  return body
}

export function googleDetailsPath(placeId: string, o: { sessionToken?: string | null; language?: string | null; region?: string | null }): string {
  const q = new URLSearchParams()
  if (o.sessionToken) q.set('sessionToken', o.sessionToken)
  if (o.language) q.set('languageCode', o.language)
  if (o.region) q.set('regionCode', o.region.toLowerCase())
  const qs = q.toString()
  return `/v1/places/${encodeURIComponent(placeId)}${qs ? `?${qs}` : ''}`
}

/** A Google place id as the details call takes it (letters, digits, - and _). */
export function isGooglePlaceId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{10,1000}$/.test(id)
}

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON */

export function normalizeGoogleSuggestions(payload: any): AddressSuggestion[] {
  const list = Array.isArray(payload?.suggestions) ? payload.suggestions : []
  const out: AddressSuggestion[] = []
  for (const s of list) {
    const p = s?.placePrediction
    const id = typeof p?.placeId === 'string' ? p.placeId : typeof p?.place === 'string' ? String(p.place).replace(/^places\//, '') : ''
    if (!isGooglePlaceId(id)) continue
    const main = p?.structuredFormat?.mainText?.text ?? p?.text?.text ?? ''
    const secondary = p?.structuredFormat?.secondaryText?.text ?? ''
    if (!main) continue
    out.push({ id, primary: String(main).slice(0, 300), secondary: String(secondary).slice(0, 300) })
    if (out.length >= ADDRESS_LIMITS.maxSuggestions) break
  }
  return out
}

/** Countries whose street number is written after the street name. */
const NUMBER_AFTER_STREET = new Set(['DE', 'AT', 'CH', 'NL', 'BE', 'IT', 'ES', 'PT', 'PL', 'CZ', 'SK', 'SE', 'NO', 'DK', 'FI', 'IS', 'HU', 'SI', 'HR', 'RS', 'GR', 'TR', 'BR', 'AR', 'CL', 'CO', 'MX', 'PE', 'UY', 'RU', 'UA', 'IL'])
/** Countries whose addresses use the state's short code (CA, NSW…). */
const SHORT_REGION = new Set(['US', 'CA', 'AU', 'BR', 'MX'])

export function normalizeGooglePlace(place: any): NormalizedAddress | null {
  if (!place || typeof place !== 'object') return null
  const components: any[] = Array.isArray(place.addressComponents) ? place.addressComponents : []
  const find = (type: string) => components.find((c) => Array.isArray(c?.types) && c.types.includes(type))
  const long = (type: string) => String(find(type)?.longText ?? '')
  const short = (type: string) => String(find(type)?.shortText ?? '')
  const countryCode = (short('country') || String(place.postalAddress?.regionCode ?? '')).toUpperCase()
  const number = long('street_number')
  const route = long('route')
  const street = number && route ? (NUMBER_AFTER_STREET.has(countryCode) ? `${route} ${number}` : `${number} ${route}`) : route || number
  const lines: string[] = Array.isArray(place.postalAddress?.addressLines) ? place.postalAddress.addressLines.map(String).filter(Boolean) : []
  const premise = long('premise')
  const sub = long('subpremise')
  const line1 = lines[0] || street || premise || String(place.displayName?.text ?? '')
  const line2 = lines[1] || (sub && !line1.includes(sub) ? sub : '')
  const city = long('locality') || long('postal_town') || long('sublocality_level_1') || long('sublocality') || String(place.postalAddress?.locality ?? '') || long('administrative_area_level_2')
  const region = (SHORT_REGION.has(countryCode) ? short('administrative_area_level_1') : long('administrative_area_level_1')) || String(place.postalAddress?.administrativeArea ?? '')
  const postcode = long('postal_code') || String(place.postalAddress?.postalCode ?? '')
  const formatted = String(place.formattedAddress ?? '') || [line1, city, region, postcode].filter(Boolean).join(', ')
  if (!formatted) return null
  const lat = Number(place.location?.latitude)
  const lng = Number(place.location?.longitude)
  return {
    formatted,
    line1,
    line2,
    city,
    region,
    postcode,
    country: long('country'),
    country_code: /^[A-Z]{2}$/.test(countryCode) ? countryCode : '',
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    place_id: typeof place.id === 'string' ? place.id : '',
    provider: 'google',
  }
}
