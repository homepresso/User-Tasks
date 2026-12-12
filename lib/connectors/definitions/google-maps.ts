import type { ConnectorDefinition, ConnectorField } from '../registry'
import { GOOGLE_DETAILS_FIELD_MASK, GOOGLE_PLACES_BASE, GOOGLE_SEARCH_FIELD_MASK } from '@/lib/address/google'

/**
 * Google Maps Platform — Places API (New). Powers the Address autocomplete
 * control (lib/address/*, lib/services/address-lookup.ts) and gives
 * workflows address autocomplete, place details and geocoding references.
 * The API key stays on the server (credential `api_key`: encrypted, masked).
 */

/** Options shared by the map connectors (country restriction, language, bias). */
export function mapOptionFields(provider: 'google' | 'azure'): ConnectorField[] {
  return [
    {
      key: 'countries',
      label: 'Countries',
      type: 'text',
      placeholder: 'US, CA',
      helpText: provider === 'google'
        ? 'Only suggest addresses in these countries: ISO 3166 two-letter codes, comma separated (at most 15). Empty: anywhere. A field can narrow it further.'
        : 'Only suggest addresses in these countries: ISO 3166 two-letter codes, comma separated. Azure Maps takes one country per call; with several, results are filtered to them. Empty: anywhere.',
    },
    {
      key: 'language',
      label: 'Language',
      type: 'text',
      placeholder: 'en',
      helpText: 'Language of the suggestions and addresses (BCP 47, e.g. en, en-US, fr). Empty: the provider default.',
    },
    {
      key: 'location_bias',
      label: 'Location bias',
      type: 'text',
      placeholder: '39.7392,-104.9903,50000',
      helpText: provider === 'google'
        ? 'Prefer results near a point: latitude,longitude[,radius in metres, at most 50000]. Results elsewhere still appear.'
        : 'Prefer results near a point: latitude,longitude. Results elsewhere still appear.',
    },
    {
      key: 'types',
      label: 'Suggest',
      type: 'select',
      options: provider === 'google'
        ? [
            { value: 'address', label: 'Street addresses' },
            { value: 'geocode', label: 'Addresses and places (geocode)' },
            { value: 'establishment', label: 'Businesses and places (establishment)' },
            { value: 'any', label: 'Anything' },
          ]
        : [
            { value: 'address', label: 'Street addresses' },
            { value: 'any', label: 'Addresses and places' },
          ],
      defaultValue: 'address',
    },
  ]
}

export const googleMapsConnector: ConnectorDefinition = {
  key: 'google_maps',
  name: 'Google Maps Platform',
  description: 'Address autocomplete, place details and geocoding with the Google Places API (New) — powers the Address autocomplete control on forms and apps',
  category: 'productivity',
  icon: 'Globe',
  color: '#34A853',
  docsUrl: 'https://developers.google.com/maps/documentation/places/web-service/op-overview',
  recommendedPermissions: {
    title: 'Google Cloud setup',
    items: [
      'Enable "Places API (New)" in the Google Cloud project (APIs & Services → Library)',
      'Create an API key (APIs & Services → Credentials) and restrict it: API restrictions → Places API (New) only',
      'Application restrictions: IP addresses (your UserTasks server\'s outbound IPs) or None — the key is used only by the server, never in browsers, so do not use HTTP referrer restrictions',
      'Billing must be enabled on the project; set a budget alert and per-day quotas for Autocomplete and Place Details',
    ],
    note: 'Autocomplete and the Place Details call that follows share a session token, so Google bills them as one session.',
  },
  fields: mapOptionFields('google'),
  credentialFields: [
    {
      key: 'api_key',
      label: 'API key',
      type: 'password',
      placeholder: 'AIza...',
      required: true,
      helpText: 'Google Cloud console → APIs & Services → Credentials → Create credentials → API key, restricted to Places API (New)',
    },
  ],
  referenceTemplates: [
    {
      key: 'address_autocomplete', risk: 'read', name: 'Address Autocomplete',
      description: 'Suggestions for partly typed text (Places Autocomplete). Pass the same session_token to the Place Details call that follows so both bill as one session.',
      method: 'POST', pathTemplate: '/v1/places:autocomplete',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: '{"input":"{{input}}","sessionToken":{{session_token}},"includedRegionCodes":{{region_codes}},"languageCode":{{language}},"includedPrimaryTypes":{{included_types}}}',
      inputs: [
        { name: 'input', type: 'string', required: true, description: 'The typed text, e.g. "1600 Amphi"' },
        { name: 'session_token', type: 'string', required: false, description: 'A UUID shared by the autocomplete calls and the Place Details call of one session' },
        { name: 'region_codes', type: 'array', required: false, description: 'Restrict to these countries (lower-case ISO codes), e.g. ["us","ca"]' },
        { name: 'language', type: 'string', required: false, description: 'Language code, e.g. en' },
        { name: 'included_types', type: 'array', required: false, description: 'Primary types, e.g. ["street_address","premise"] or ["establishment"]' },
      ],
      outputs: [{ name: 'suggestions', type: 'array' }],
    },
    {
      key: 'place_details', risk: 'read', name: 'Place Details',
      description: 'The address of a place id (formatted address, components, postal address, location). Ends an autocomplete session when given its session_token.',
      method: 'GET', pathTemplate: '/v1/places/{{place_id}}?sessionToken={{session_token}}&languageCode={{language}}',
      headers: { 'X-Goog-FieldMask': GOOGLE_DETAILS_FIELD_MASK },
      inputs: [
        { name: 'place_id', type: 'string', required: true, description: 'Place id from Address Autocomplete or Geocode Address' },
        { name: 'session_token', type: 'string', required: false, description: 'The autocomplete session token (bills the session)' },
        { name: 'language', type: 'string', required: false, description: 'Language code, e.g. en' },
      ],
      outputs: [
        { name: 'id', type: 'string' }, { name: 'formattedAddress', type: 'string' }, { name: 'addressComponents', type: 'array' },
        { name: 'postalAddress', type: 'object' }, { name: 'location', type: 'object' }, { name: 'displayName', type: 'object' },
      ],
    },
    {
      key: 'geocode_address', risk: 'read', name: 'Geocode Address',
      description: 'An address or place name to coordinates and a normalized address (Places Text Search; the first match). places[0].location has latitude / longitude.',
      method: 'POST', pathTemplate: '/v1/places:searchText',
      headers: { 'Content-Type': 'application/json', 'X-Goog-FieldMask': GOOGLE_SEARCH_FIELD_MASK },
      bodyTemplate: '{"textQuery":"{{address}}","pageSize":{{max_results}},"regionCode":{{region_code}},"languageCode":{{language}}}',
      inputs: [
        { name: 'address', type: 'string', required: true, description: 'The address to geocode, e.g. "1600 Pennsylvania Ave NW, Washington DC"' },
        { name: 'max_results', type: 'number', required: false, description: 'Matches to return (1–20)', defaultValue: '1' },
        { name: 'region_code', type: 'string', required: false, description: 'Prefer this country (ISO code), e.g. us' },
        { name: 'language', type: 'string', required: false, description: 'Language code, e.g. en' },
      ],
      outputs: [{ name: 'places', type: 'array' }],
    },
  ],
  buildIntegrationConfig: (_config, credentials) => ({
    base_url: GOOGLE_PLACES_BASE,
    auth_type: 'api_key',
    auth_config: { key_name: 'X-Goog-Api-Key', key_value: String(credentials.api_key ?? '').trim(), add_to: 'header' },
  }),
}
