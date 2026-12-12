import type { ConnectorDefinition } from '../registry'
import { AZURE_AUTOCOMPLETE_VERSION, AZURE_GEOCODE_VERSION, azureBaseUrl } from '@/lib/address/azure'
import { mapOptionFields } from './google-maps'

/**
 * Azure Maps — address autocomplete and geocoding (Search API). Microsoft's
 * replacement for Bing Maps for Enterprise (Bing Maps no longer issues new
 * keys and directs customers to Azure Maps), so "Bing Maps" searches find it.
 * Powers the Address autocomplete control (lib/address/*). Shared-key auth;
 * the key stays on the server (credential `api_key`: encrypted, masked).
 */
export const azureMapsConnector: ConnectorDefinition = {
  key: 'azure_maps',
  name: 'Azure Maps',
  description: 'Address autocomplete, geocoding and reverse geocoding with Azure Maps (the replacement for Bing Maps) — powers the Address autocomplete control on forms and apps',
  category: 'productivity',
  icon: 'Globe',
  color: '#0078D4',
  docsUrl: 'https://learn.microsoft.com/rest/api/maps/search',
  recommendedPermissions: {
    title: 'Azure setup',
    items: [
      'Create an Azure Maps account (Azure portal → Create a resource → Azure Maps, pricing tier Gen2)',
      'Azure Maps account → Authentication → copy the Primary key (shared key)',
      'Coming from Bing Maps for Enterprise: Bing Maps keys do not work here — create an Azure Maps account instead',
      'Pick the geography that matches the account\'s data residency (Global, United States or Europe)',
    ],
    note: 'The key is used only by the UserTasks server. Rotate it from the account\'s Authentication page (use the secondary key while you rotate).',
  },
  fields: [
    {
      key: 'geography',
      label: 'Geography',
      type: 'select',
      options: [
        { value: 'global', label: 'Global (atlas.microsoft.com)' },
        { value: 'us', label: 'United States (us.atlas.microsoft.com)' },
        { value: 'eu', label: 'Europe (eu.atlas.microsoft.com)' },
      ],
      defaultValue: 'global',
      helpText: 'Where requests are processed (data residency)',
    },
    ...mapOptionFields('azure'),
  ],
  credentialFields: [
    {
      key: 'api_key',
      label: 'Subscription key',
      type: 'password',
      required: true,
      helpText: 'Azure portal → your Azure Maps account → Authentication → Shared Key Authentication → Primary Key',
    },
  ],
  referenceTemplates: [
    {
      key: 'address_autocomplete', risk: 'read', name: 'Address Autocomplete',
      description: 'Suggestions for partly typed text (Geocode Autocomplete). Each feature has properties.address (formattedAddress, locality, adminDistricts, postalCode, countryRegion).',
      method: 'GET', pathTemplate: `/geocode:autocomplete?api-version=${AZURE_AUTOCOMPLETE_VERSION}&query={{query}}&countryRegion={{country}}&top={{top}}&language={{language}}&resultTypeGroups={{result_type_groups}}`,
      inputs: [
        { name: 'query', type: 'string', required: true, description: 'The typed text' },
        { name: 'country', type: 'string', required: false, description: 'Restrict to one country (ISO code), e.g. US' },
        { name: 'top', type: 'number', required: false, description: 'Suggestions to return (1–20)', defaultValue: '5' },
        { name: 'language', type: 'string', required: false, description: 'Language, e.g. en-US' },
        { name: 'result_type_groups', type: 'string', required: false, description: 'Address, Place or Address,Place', defaultValue: 'Address' },
      ],
      outputs: [{ name: 'features', type: 'array' }],
    },
    {
      key: 'geocode_address', risk: 'read', name: 'Geocode Address',
      description: 'An address to coordinates and a normalized address. features[0].geometry.coordinates is [longitude, latitude].',
      method: 'GET', pathTemplate: `/geocode?api-version=${AZURE_GEOCODE_VERSION}&query={{address}}&countryRegion={{country}}&top={{top}}`,
      inputs: [
        { name: 'address', type: 'string', required: true, description: 'The address to geocode' },
        { name: 'country', type: 'string', required: false, description: 'Restrict to one country (ISO code)' },
        { name: 'top', type: 'number', required: false, description: 'Matches to return (1–20)', defaultValue: '1' },
      ],
      outputs: [{ name: 'features', type: 'array' }],
    },
    {
      key: 'reverse_geocode', risk: 'read', name: 'Reverse Geocode',
      description: 'Coordinates to the nearest address. features[0].properties.address.formattedAddress is the address.',
      method: 'GET', pathTemplate: `/reverse-geocode?api-version=${AZURE_GEOCODE_VERSION}&coordinates={{longitude}},{{latitude}}`,
      inputs: [
        { name: 'latitude', type: 'number', required: true, description: 'Latitude, e.g. 47.6062' },
        { name: 'longitude', type: 'number', required: true, description: 'Longitude, e.g. -122.3321' },
      ],
      outputs: [{ name: 'features', type: 'array' }],
    },
  ],
  buildIntegrationConfig: (config, credentials) => ({
    base_url: azureBaseUrl(config.geography),
    auth_type: 'api_key',
    auth_config: { key_name: 'subscription-key', key_value: String(credentials.api_key ?? '').trim(), add_to: 'header' },
  }),
}
