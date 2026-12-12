import { describe, expect, it } from 'vitest'
import {
  addressObjectKey, cleanAddressQuery, cleanSessionToken, normalizeAddressValue, parseCountryList, parseLocationBias,
} from '@/lib/address/types'
import { googleAutocompleteBody, googleDetailsPath, normalizeGooglePlace, normalizeGoogleSuggestions } from '@/lib/address/google'
import { azureAutocompletePath, azureGeocodePath, azureSuggestions, decodeAzureSuggestionId, encodeAzureSuggestionId, normalizeAzureFeature, normalizeAzureFeatures } from '@/lib/address/azure'

/** Places API (New) Place Details (field mask: id, formattedAddress, addressComponents, postalAddress, location, displayName). */
const GOOGLE_PLACE = {
  id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw',
  formattedAddress: '1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA',
  addressComponents: [
    { longText: '1600', shortText: '1600', types: ['street_number'] },
    { longText: 'Amphitheatre Parkway', shortText: 'Amphitheatre Pkwy', types: ['route'] },
    { longText: 'Mountain View', shortText: 'Mountain View', types: ['locality', 'political'] },
    { longText: 'Santa Clara County', shortText: 'Santa Clara County', types: ['administrative_area_level_2', 'political'] },
    { longText: 'California', shortText: 'CA', types: ['administrative_area_level_1', 'political'] },
    { longText: 'United States', shortText: 'US', types: ['country', 'political'] },
    { longText: '94043', shortText: '94043', types: ['postal_code'] },
  ],
  postalAddress: { regionCode: 'US', postalCode: '94043', administrativeArea: 'CA', locality: 'Mountain View', addressLines: ['1600 Amphitheatre Pkwy'] },
  location: { latitude: 37.4220094, longitude: -122.0847516 },
  displayName: { text: 'Google Building 40', languageCode: 'en' },
}

const AZURE_FEATURE = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [-122.33207, 47.60621] },
  properties: {
    type: 'Address',
    confidence: 'High',
    address: {
      addressLine: '400 Broad St',
      streetName: 'Broad St',
      streetNumber: '400',
      locality: 'Seattle',
      adminDistricts: [{ shortName: 'WA', name: 'Washington' }, { shortName: 'King County' }],
      postalCode: '98109',
      countryRegion: { ISO: 'US', name: 'United States' },
      formattedAddress: '400 Broad St, Seattle, WA 98109',
    },
  },
}

describe('Google Places (New) normalization', () => {
  it('maps suggestions to { id, primary, secondary } and skips query predictions', () => {
    const out = normalizeGoogleSuggestions({
      suggestions: [
        { placePrediction: { placeId: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', text: { text: '1600 Amphitheatre Pkwy, Mountain View, CA, USA' }, structuredFormat: { mainText: { text: '1600 Amphitheatre Pkwy' }, secondaryText: { text: 'Mountain View, CA, USA' } } } },
        { queryPrediction: { text: { text: 'pizza near me' } } },
        { placePrediction: { place: 'places/ChIJN1t_tDeuEmsRUsoyG83frY4', text: { text: 'Sydney Opera House' } } },
        { placePrediction: { placeId: 'bad id!', text: { text: 'x' } } },
      ],
    })
    expect(out).toEqual([
      { id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw', primary: '1600 Amphitheatre Pkwy', secondary: 'Mountain View, CA, USA' },
      { id: 'ChIJN1t_tDeuEmsRUsoyG83frY4', primary: 'Sydney Opera House', secondary: '' },
    ])
    expect(normalizeGoogleSuggestions(null)).toEqual([])
  })

  it('normalizes Place Details into the common address shape', () => {
    expect(normalizeGooglePlace(GOOGLE_PLACE)).toEqual({
      formatted: '1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA',
      line1: '1600 Amphitheatre Pkwy',
      line2: '',
      city: 'Mountain View',
      region: 'CA',
      postcode: '94043',
      country: 'United States',
      country_code: 'US',
      lat: 37.4220094,
      lng: -122.0847516,
      place_id: 'ChIJj61dQgK6j4AR4GeTYWZsKWw',
      provider: 'google',
    })
  })

  it('builds line1 from components when there is no postal address (number after the street in DE; long region names outside US/CA/AU)', () => {
    const place = {
      id: 'ChIJ2V-Mo_l1nkcRfZixfUq4DAE',
      formattedAddress: 'Unter den Linden 77, 10117 Berlin, Germany',
      addressComponents: [
        { longText: '77', types: ['street_number'] },
        { longText: 'Unter den Linden', types: ['route'] },
        { longText: 'Berlin', shortText: 'Berlin', types: ['locality'] },
        { longText: 'Berlin', shortText: 'BE', types: ['administrative_area_level_1'] },
        { longText: 'Germany', shortText: 'DE', types: ['country'] },
        { longText: '10117', types: ['postal_code'] },
      ],
      location: { latitude: 52.5163, longitude: 13.3777 },
    }
    const a = normalizeGooglePlace(place)!
    expect(a.line1).toBe('Unter den Linden 77')
    expect(a.region).toBe('Berlin')
    expect(a.country_code).toBe('DE')
    // UK: postal_town is the city.
    const uk = normalizeGooglePlace({ id: 'ChIJxxxxxxxxxx', formattedAddress: '10 Downing St, London SW1A 2AA, UK', addressComponents: [{ longText: 'London', types: ['postal_town'] }, { longText: 'United Kingdom', shortText: 'GB', types: ['country'] }] })!
    expect(uk.city).toBe('London')
    expect(uk.lat).toBeNull()
    expect(normalizeGooglePlace({})).toBeNull()
  })

  it('autocomplete body carries the session token, countries (lower case), language, bias and types', () => {
    expect(googleAutocompleteBody({ query: '1600 amph', sessionToken: 'tok-123456', countries: ['US', 'CA'], language: 'en', bias: { lat: 1, lng: 2, radius: 500 }, types: 'address' })).toEqual({
      input: '1600 amph',
      sessionToken: 'tok-123456',
      includedRegionCodes: ['us', 'ca'],
      languageCode: 'en',
      locationBias: { circle: { center: { latitude: 1, longitude: 2 }, radius: 500 } },
      includedPrimaryTypes: ['street_address', 'premise', 'subpremise', 'route'],
    })
    expect(googleAutocompleteBody({ query: 'x', types: 'any' })).toEqual({ input: 'x' })
    expect(googleDetailsPath('ChIJabc_def-1', { sessionToken: 'tok', language: 'en', region: 'US' })).toBe('/v1/places/ChIJabc_def-1?sessionToken=tok&languageCode=en&regionCode=us')
  })
})

describe('Azure Maps normalization', () => {
  it('normalizes a geocode feature (coordinates are [lng, lat])', () => {
    expect(normalizeAzureFeature(AZURE_FEATURE)).toEqual({
      formatted: '400 Broad St, Seattle, WA 98109',
      line1: '400 Broad St',
      line2: '',
      city: 'Seattle',
      region: 'WA',
      postcode: '98109',
      country: 'United States',
      country_code: 'US',
      lat: 47.60621,
      lng: -122.33207,
      place_id: '',
      provider: 'azure',
    })
  })

  it('reads geocodePoints when the feature has no geometry, and drops features without an address', () => {
    const noGeometry = { properties: { ...AZURE_FEATURE.properties, geocodePoints: [{ geometry: { type: 'Point', coordinates: [10, 20] } }] } }
    expect(normalizeAzureFeature(noGeometry)).toMatchObject({ lat: 20, lng: 10 })
    expect(normalizeAzureFeatures({ features: [AZURE_FEATURE, { properties: {} }] })).toHaveLength(1)
  })

  it('suggestion ids carry the address and decode back (tampered ids are refused)', () => {
    const address = normalizeAzureFeature(AZURE_FEATURE)!
    const [s] = azureSuggestions([address])
    expect(s.primary).toBe('400 Broad St')
    expect(s.secondary).toBe('Seattle, WA, 98109, United States')
    expect(s.id.startsWith('az1.')).toBe(true)
    expect(decodeAzureSuggestionId(s.id)).toEqual(address)
    expect(decodeAzureSuggestionId(encodeAzureSuggestionId({ ...address, lat: 999 }))?.lat).toBeNull()
    expect(decodeAzureSuggestionId('az1.not-json')).toBeNull()
    expect(decodeAzureSuggestionId('ChIJj61dQgK6j4AR4GeTYWZsKWw')).toBeNull()
  })

  it('request paths: one country, bias as lon,lat, Address type group', () => {
    const p = new URL(`https://x${azureAutocompletePath({ query: '400 Broad', countries: ['US'], bias: { lat: 47.6, lng: -122.3 }, types: 'address', top: 5 })}`)
    expect(p.pathname).toBe('/geocode:autocomplete')
    expect(p.searchParams.get('countryRegion')).toBe('US')
    expect(p.searchParams.get('coordinates')).toBe('-122.3,47.6')
    expect(p.searchParams.get('resultTypeGroups')).toBe('Address')
    const g = new URL(`https://x${azureGeocodePath({ query: 'a b', countries: ['US', 'CA'] })}`)
    expect(g.searchParams.get('countryRegion')).toBeNull()
    expect(g.searchParams.get('api-version')).toBe('2025-01-01')
  })
})

describe('shared helpers', () => {
  it('normalizeAddressValue keeps known keys, bounds coordinates and needs formatted text', () => {
    expect(normalizeAddressValue({ formatted: ' 1 Main St ', city: 'X', lat: '45.5', lng: 200, evil: '<script>', provider: 'nope' })).toEqual({
      formatted: '1 Main St', line1: '', line2: '', city: 'X', region: '', postcode: '', country: '', country_code: '', lat: 45.5, lng: null, place_id: '', provider: 'manual',
    })
    expect(normalizeAddressValue(JSON.stringify({ formatted: 'a', country_code: 'us' }))?.country_code).toBe('US')
    expect(normalizeAddressValue({ city: 'X' })).toBeNull()
    expect(normalizeAddressValue('plain text')).toBeNull()
  })

  it('parses countries, bias, session tokens and queries', () => {
    expect(parseCountryList('us, CA;nz  xx1 USA')).toEqual(['US', 'CA', 'NZ'])
    expect(parseCountryList(Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i) + 'A'))).toHaveLength(15)
    expect(parseLocationBias('39.7,-104.9')).toEqual({ lat: 39.7, lng: -104.9, radius: 50000 })
    expect(parseLocationBias('39.7,-104.9,1000')).toEqual({ lat: 39.7, lng: -104.9, radius: 1000 })
    expect(parseLocationBias('100,0')).toBeNull()
    expect(cleanSessionToken('6f1c1e2a-1d4b-4f39-9a51-0b1c2d3e4f5a')).toBe('6f1c1e2a-1d4b-4f39-9a51-0b1c2d3e4f5a')
    expect(cleanSessionToken('bad token!')).toBeNull()
    expect(cleanAddressQuery('  1600\n\tamph  ')).toBe('1600 amph')
    expect(cleanAddressQuery('x'.repeat(500))).toHaveLength(200)
    expect(addressObjectKey('location')).toBe('location_address')
  })
})
