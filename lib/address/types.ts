/**
 * Address autocomplete: the provider-neutral shapes (pure, client-safe).
 *
 * A map connector (Google Maps Platform, Azure Maps — lib/connectors/
 * definitions/google-maps.ts, azure-maps.ts) answers two calls through the
 * server (lib/services/address-lookup.ts; keys never reach the browser):
 *  - autocomplete: typed text → suggestions { id, primary, secondary };
 *  - details: a suggestion id → one normalized address (below).
 * The Address autocomplete control (forms: field type `address`, app
 * prompts: kind `address`) stores the formatted string as its value and the
 * normalized address beside it as `<key>_address`.
 */

import { isPlainObject } from '@/lib/utils/guards'

export const ADDRESS_PROVIDERS = ['google', 'azure'] as const
export type AddressProvider = (typeof ADDRESS_PROVIDERS)[number]

/** Connector keys that answer address autocomplete, and their provider. */
export const ADDRESS_CONNECTOR_KEYS: Readonly<Record<string, AddressProvider>> = {
  google_maps: 'google',
  azure_maps: 'azure',
}

export function addressProviderFor(connectorKey: string): AddressProvider | null {
  return Object.prototype.hasOwnProperty.call(ADDRESS_CONNECTOR_KEYS, connectorKey) ? ADDRESS_CONNECTOR_KEYS[connectorKey] : null
}

export const ADDRESS_LIMITS = {
  minQuery: 3,
  maxQuery: 200,
  maxSuggestions: 8,
  maxCountries: 15,
  /** Client debounce before a suggestion request (ms). */
  debounceMs: 300,
} as const

export interface AddressSuggestion {
  /** Opaque id the details call takes (a Google place id; an encoded Azure result). */
  id: string
  primary: string
  secondary: string
}

export interface NormalizedAddress {
  formatted: string
  line1: string
  line2: string
  city: string
  region: string
  postcode: string
  country: string
  /** ISO 3166-1 alpha-2, upper case ('' when unknown). */
  country_code: string
  lat: number | null
  lng: number | null
  place_id: string
  provider: AddressProvider | 'manual'
}

/** The parts of an address a field can copy into other fields. */
export const ADDRESS_PARTS = ['formatted', 'line1', 'line2', 'city', 'region', 'postcode', 'country', 'country_code', 'lat', 'lng', 'place_id'] as const
export type AddressPart = (typeof ADDRESS_PARTS)[number]

export const ADDRESS_PART_LABELS: Record<AddressPart, string> = {
  formatted: 'Full address',
  line1: 'Address line 1',
  line2: 'Address line 2',
  city: 'City / town',
  region: 'State / region',
  postcode: 'Postcode / ZIP',
  country: 'Country',
  country_code: 'Country code',
  lat: 'Latitude',
  lng: 'Longitude',
  place_id: 'Place id',
}

const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
const coord = (v: unknown, limit: number): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) && Math.abs(n) <= limit ? Math.round(n * 1e7) / 1e7 : null
}

/**
 * A stored / submitted address object, cleaned: known keys only, strings
 * bounded, coordinates in range. Null when it is not an address (no
 * formatted text).
 */
export function normalizeAddressValue(raw: unknown): NormalizedAddress | null {
  let value = raw
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try { value = JSON.parse(value) } catch { return null }
  }
  if (!isPlainObject(value)) return null
  const formatted = str(value.formatted, 500)
  if (!formatted) return null
  const code = str(value.country_code, 3).toUpperCase()
  const provider = value.provider === 'google' || value.provider === 'azure' ? value.provider : 'manual'
  return {
    formatted,
    line1: str(value.line1),
    line2: str(value.line2),
    city: str(value.city, 120),
    region: str(value.region, 120),
    postcode: str(value.postcode, 30),
    country: str(value.country, 120),
    country_code: /^[A-Z]{2}$/.test(code) ? code : '',
    lat: coord(value.lat, 90),
    lng: coord(value.lng, 180),
    place_id: str(value.place_id, 1000),
    provider,
  }
}

/** One part of an address as a form / prompt value (coordinates as numbers, missing → null). */
export function addressPartValue(address: NormalizedAddress, part: AddressPart): string | number | null {
  const v = address[part]
  if (part === 'lat' || part === 'lng') return typeof v === 'number' ? v : null
  return typeof v === 'string' && v ? v : null
}

/** "US, ca nz" → ['US', 'CA', 'NZ'] (ISO 3166-1 alpha-2, deduplicated, at most 15). */
export function parseCountryList(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[\s,;]+/) : []
  const out: string[] = []
  for (const p of parts) {
    const c = p.trim().toUpperCase()
    if (/^[A-Z]{2}$/.test(c) && !out.includes(c)) out.push(c)
    if (out.length >= ADDRESS_LIMITS.maxCountries) break
  }
  return out
}

/** "lat,lng[,radius_m]" → a bias point (radius default 50 km, at most 50 km). Null when not parseable. */
export function parseLocationBias(raw: unknown): { lat: number; lng: number; radius: number } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const [a, b, c] = raw.split(',').map((x) => Number(x.trim()))
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180) return null
  const radius = Number.isFinite(c) && c > 0 ? Math.min(c, 50_000) : 50_000
  return { lat: a, lng: b, radius }
}

/**
 * A session token as the browser sends it: Google wants a URL-safe base64
 * string of at most 36 characters (a UUID v4 is the usual one). Anything
 * else is dropped (the call then bills per request, it still works).
 */
export function cleanSessionToken(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{8,36}$/.test(raw) ? raw : null
}

/** The typed text, cleaned (control characters out, whitespace collapsed, at most 200 characters). */
export function cleanAddressQuery(raw: unknown): string {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, ADDRESS_LIMITS.maxQuery)
}

/** Derived prompt / form keys: `<name>_address` holds the normalized address. */
export function addressObjectKey(key: string): string {
  return `${key}_address`
}

/** An empty address (manual entry kept as formatted text only). */
export function manualAddress(text: string): NormalizedAddress {
  return { formatted: text.trim().slice(0, 500), line1: '', line2: '', city: '', region: '', postcode: '', country: '', country_code: '', lat: null, lng: null, place_id: '', provider: 'manual' }
}
