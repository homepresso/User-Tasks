import type { DocPageDef } from '../types'
import { googleMapsConnector } from '@/lib/connectors/definitions/google-maps'
import { azureMapsConnector } from '@/lib/connectors/definitions/azure-maps'
import type { ConnectorDefinition } from '@/lib/connectors/registry'

/**
 * Docs for address autocomplete: the Google Maps Platform and Azure Maps
 * connectors (their action tables come from the connector templates) and
 * the Address autocomplete control (forms, task forms, app prompts, the
 * Input widget).
 */

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

function actionTable(def: ConnectorDefinition): string {
  const rows = def.referenceTemplates.map((t) => `| ${cell(t.name)} | ${cell(t.description)} | ${t.inputs.map((i) => `\`${i.name}\`${i.required ? '*' : ''}`).join(', ') || '—'} |`)
  return `| Action | What it does | Inputs (* required) |\n|---|---|---|\n${rows.join('\n')}`
}

const OPTIONS = `| Setting | What it does |
|---|---|
| **Countries** | ISO 3166 two-letter codes, comma separated (\`US, CA\`). Only addresses in these countries are suggested. A field can narrow it further. |
| **Language** | BCP 47 code (\`en\`, \`en-US\`, \`fr\`) for suggestions and addresses. |
| **Location bias** | \`latitude,longitude[,radius in metres]\`: results near this point come first. Results elsewhere still appear. |
| **Suggest** | Street addresses (default), addresses and places, or businesses (Google). |`

export const GOOGLE_MAPS_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/google-maps',
  title: 'Google Maps Platform connector',
  description: 'Address autocomplete, place details and geocoding with the Google Places API (New): powers the Address autocomplete control on forms and apps, and geocodes addresses in workflows.',
  body: `
The **Google Maps Platform** connector (\`google_maps\`) uses the **Places API (New)**. It powers the [Address autocomplete control](/docs/tasks/address-autocomplete) on forms, task forms and apps, and gives workflows three read-only actions. The API key stays on the UserTasks server: it is encrypted at rest, masked on screen, and never sent to browsers.

## Set up in Google Cloud

1. In the [Google Cloud console](https://console.cloud.google.com/), pick or create a project with **billing enabled**.
2. Open **APIs & Services → Library**, search for **Places API (New)** and click **Enable**. The legacy "Places API" is not used.
3. Open **APIs & Services → Credentials → Create credentials → API key**.
4. Click the new key and restrict it:
   - **API restrictions → Restrict key → Places API (New)** only.
   - **Application restrictions**: **IP addresses** with your UserTasks server's outbound IP addresses (self-hosted), or **None** in the Try UserTasks sandbox. Don't use **HTTP referrers (websites)**: the key is used by the server, not by browsers, so referrer checks would block it.
5. Set quotas (**APIs & Services → Places API (New) → Quotas**) and a budget alert, so a busy public form can't run up a bill.

## Add the connector

1. Go to **Integrations → Connectors** and choose **Google Maps Platform**.
2. Paste the key into **API key**.
3. Optionally set the options below, then click **Test connection**. The test runs one address autocomplete call. A 403 means the key is wrong, Places API (New) isn't enabled, or the key's API restrictions don't include it.

${OPTIONS}

## Billing and sessions

Each pick in the control is one **session**: the browser makes a session token, the server sends it on every autocomplete call and on the Place Details call that ends the session, and Google bills them together. Place Details asks only for address fields (\`${'id, formattedAddress, addressComponents, postalAddress, location'}\`), so it uses the Essentials price. Suggestions are only asked for after 3 characters and a short pause in typing.

## Attribution

Google's terms require Google attribution when predictions are shown without a Google map. The control shows **powered by Google** under the suggestions whenever this connector answers.

## Workflow actions

${actionTable(googleMapsConnector)}

**Geocode an address in a workflow:** add a **Call API reference** step with *Google Maps Platform: Geocode Address*, \`address\` = \`{{task_data.location}}\`. The coordinates are \`{{<step>.places.0.location.latitude}}\` and \`.longitude\`. An Address autocomplete field already stores them: \`{{task_data.location_address.lat}}\`.
`,
}

export const AZURE_MAPS_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/azure-maps',
  title: 'Azure Maps connector (Bing Maps replacement)',
  description: 'Address autocomplete, geocoding and reverse geocoding with Azure Maps, Microsoft\'s replacement for Bing Maps: powers the Address autocomplete control on forms and apps.',
  body: `
The **Azure Maps** connector (\`azure_maps\`) uses the Azure Maps Search API. It powers the [Address autocomplete control](/docs/tasks/address-autocomplete) and gives workflows geocoding and reverse geocoding. The subscription key stays on the UserTasks server: it is encrypted at rest, masked on screen, and never sent to browsers.

## Looking for Bing Maps?

Bing Maps for Enterprise is being retired: Microsoft no longer issues new Bing Maps keys and directs customers to **Azure Maps**. Bing Maps keys don't work with Azure Maps, so create an Azure Maps account as below. UserTasks has no separate Bing Maps connector.

## Set up in Azure

1. In the [Azure portal](https://portal.azure.com/), choose **Create a resource → Azure Maps**, pick a subscription, resource group and name, and the **Gen2** pricing tier.
2. Open the account, then **Authentication**, and copy the **Primary key** (Shared Key authentication).
3. Note the account's data residency if you need it (United States or Europe).

## Add the connector

1. Go to **Integrations → Connectors** and choose **Azure Maps**.
2. Paste the key into **Subscription key** and pick the **Geography** (Global, United States or Europe).
3. Optionally set the options below, then click **Test connection** (one address search).

${OPTIONS}

Azure Maps takes one country per request. With several countries the results are filtered to them on the server.

**Rotate the key** with no downtime: paste the **Secondary key** into the connector, then regenerate the primary key in Azure.

## How suggestions work

Address autocomplete uses the Search API's *Geocode Autocomplete*. Where an account or region doesn't offer it yet, UserTasks falls back to the generally available geocoder with the typed text. A picked suggestion that has no coordinates is geocoded once to fill \`lat\` / \`lng\`. The control shows **© Microsoft Azure Maps** under the suggestions.

## Workflow actions

${actionTable(azureMapsConnector)}
`,
}

export const ADDRESS_AUTOCOMPLETE_PAGE: DocPageDef = {
  slug: 'tasks/address-autocomplete',
  title: 'Address autocomplete',
  description: 'An address field that suggests real addresses as people type, from Google Maps Platform or Azure Maps, and stores the formatted address plus city, postcode, latitude and longitude for workflows.',
  body: `
The **Address autocomplete** control suggests real addresses as people type. When someone picks a suggestion, the field gets the formatted address, and the parts of the address (street, city, region, postcode, country, coordinates) are stored beside it for workflows. You can use it in forms and task forms (field type \`address\`), in app prompts (kind \`address\`), and in an app's Input widget (kind \`address\`).

Suggestions come from a map connector: [Google Maps Platform](/docs/integrations/google-maps) or [Azure Maps](/docs/integrations/azure-maps). Add one first.

## Add it to a form

1. In the form designer, drag **Address autocomplete** from the **Text** group of the palette.
2. In its properties, choose the **Map connector**.
3. Optionally set:
   - **Countries**: only suggest addresses in these countries (\`US, CA\`). Empty uses the connector's setting.
   - **Allow typing an address that isn't a suggestion**: on by default. When it's off, the form can't be submitted until an address is picked.
   - **Value for workflows**: the formatted address as text (default), or the address object.
   - **Fill other fields when an address is picked**: copy parts of the address into other fields, for example *Address line 1 → street*, *City → city*, *Postcode → zip*, *Latitude → lat*.
   - **Suggestions on public form links**: off by default. Turn it on to let anonymous visitors of a public link get suggestions. Each one counts against your map quota.

## What is stored

| Value | Example |
|---|---|
| \`{{task_data.location}}\` (the field) | \`1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA\` |
| \`{{task_data.location_address}}\` | the picked address, or null when typed by hand |
| \`{{task_data.location_address.line1}}\` | \`1600 Amphitheatre Pkwy\` |
| \`.line2\`, \`.city\`, \`.region\`, \`.postcode\` | \`\`, \`Mountain View\`, \`CA\`, \`94043\` |
| \`.country\`, \`.country_code\` | \`United States\`, \`US\` |
| \`.lat\`, \`.lng\` | \`37.4220\`, \`-122.0841\` |
| \`.place_id\`, \`.provider\` | the provider's id, \`google\` or \`azure\` |

With **Value for workflows: Address object**, the field itself holds the object: \`{{task_data.location.city}}\`, \`{{task_data.location.formatted}}\`. A typed address is still text.

If someone edits the text after picking, the picked address is dropped and the text is kept as a manual entry.

## In apps

**Prompt fields:** in the app spec, a prompt field of kind \`address\`:

\`\`\`json
{ "name": "location", "label": "Address", "kind": "address",
  "address": { "connector_id": "<map connector id>", "countries": ["US"] } }
\`\`\`

\`{{prompt.location}}\` is the formatted address. \`{{prompt.location_address.city}}\`, \`.postcode\`, \`.lat\` and \`.lng\` are its parts, for example \`latitude: "{{prompt.location_address.lat}}"\` in a Start workflow button's inputs.

**Input widget:** \`kind: "address"\` with \`address: { connector_id }\`. The bound variable gets the formatted address. Declare a variable named \`<variable>_address\` to get the picked address too.

## Security and reliability

- **Keys stay on the server.** The browser asks UserTasks for suggestions and says only where the control is (a task, a form, an app page) and which field. The server reads the connector from the saved field. A request can't name another connector, and the connector must belong to the same workspace.
- **Who can ask:** people who can fill in the task or form, or open the app page. On public form links, only when the designer turned on **Suggestions on public form links** for that field.
- **Limits:** at most 60 searches a minute per person (or per visitor IP address on public links), 3 to 200 characters per search, and a short pause in typing before each search.
- **If the provider fails** (a quota, an outage, a revoked key), the control says so and works as a plain text field. A field that doesn't allow manual entry then can't be submitted until suggestions work again.
`,
}

export const ADDRESS_INTEGRATION_PAGES: DocPageDef[] = [GOOGLE_MAPS_CONNECTOR_PAGE, AZURE_MAPS_CONNECTOR_PAGE]
