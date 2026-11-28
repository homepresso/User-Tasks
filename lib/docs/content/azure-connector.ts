import type { DocPageDef } from '../types'
import type { ReferenceTemplate } from '@/lib/connectors/registry'
import { AZURE_ACTION_GROUPS } from '@/lib/connectors/azure/catalog'
import { AZURE_RECOMMENDED_ROLES } from '@/lib/connectors/azure/definition'

/**
 * The Azure connector's page. The action reference below the hand-written
 * part is generated from the connector's templates, so every action is
 * documented with its inputs, outputs and risk.
 */

const RISK_LABEL: Record<string, string> = { read: 'read', write: 'write', destructive: '**destructive**' }

const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\n/g, ' ')

function actionMarkdown(template: ReferenceTemplate): string {
  const control = new Set(['wait_for_completion', 'wait_timeout_seconds', 'all_pages', 'max_pages', 'next_link'])
  const inputs = template.inputs.filter((input) => !control.has(input.name))
  const extras = [
    template.inputs.some((input) => input.name === 'wait_for_completion') ? 'long-running (wait_for_completion, wait_timeout_seconds)' : '',
    template.inputs.some((input) => input.name === 'all_pages') ? 'paged (next_link, all_pages, max_pages)' : '',
  ].filter(Boolean)
  const lines = [
    `#### ${template.name}`,
    '',
    `\`${template.key}\` · risk: ${RISK_LABEL[template.risk ?? 'write']}${extras.length ? ` · ${extras.join(' · ')}` : ''}`,
    '',
    template.description,
    '',
  ]
  if (inputs.length) {
    lines.push('| Input | Type | Required | Description |', '|---|---|---|---|')
    for (const input of inputs) {
      lines.push(`| \`${input.name}\` | ${input.type} | ${input.required ? 'yes' : 'no'} | ${cell(input.description)}${input.defaultValue ? ` (default \`${cell(input.defaultValue)}\`)` : ''} |`)
    }
    lines.push('')
  }
  lines.push(`Outputs: ${template.outputs.map((output) => `\`${output.name}\` (${output.type})`).join(', ')}.`, '')
  return lines.join('\n')
}

function actionReference(): string {
  return AZURE_ACTION_GROUPS.map((group) => [
    `### ${group.title}`,
    '',
    group.intro,
    '',
    ...group.templates.map(actionMarkdown),
  ].join('\n')).join('\n')
}

const ACTION_COUNT = AZURE_ACTION_GROUPS.reduce((sum, group) => sum + group.templates.length, 0)

export const AZURE_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/azure',
  title: 'Microsoft Azure connector',
  description: 'Manage Azure from workflows and agents: VMs, scale sets, App Service, AKS, storage, Key Vault secrets, role assignments, ARM deployments with what-if, Monitor, Log Analytics, Resource Graph and costs.',
  tocDepth: 3,
  body: `
The **Microsoft Azure** connector (key \`azure\`) gives workflows, agents, the API and MCP ${ACTION_COUNT} ready-made actions for running Azure: power and scale operations, deployments, access control, secrets, monitoring and cost reports. It signs in as one Entra ID service principal and works in global Azure, Azure US Government and Azure China. The storage and AI connectors (Azure Blob Storage, Azure OpenAI and others) stay separate.

## Set up

1. In the Azure portal, go to **Microsoft Entra ID → App registrations → New registration**. Note the **Application (client) ID** and **Directory (tenant) ID**.
2. Under **Certificates & secrets**, either create a **client secret** (copy its **Value**), or upload a **certificate** (the public \`.cer\`/\`.pem\`). Certificates are recommended for production: nothing reusable is stored in UserTasks except a private key that only signs short-lived assertions.
3. Give the app roles in **Access control (IAM)** on the subscription, resource groups or resources it should manage (see [Permissions](#permissions)).
4. In UserTasks, go to **Integrations → Connectors → Cloud** and choose **Microsoft Azure**. Enter the tenant ID, an optional **default subscription ID**, the **cloud**, the client ID and the secret or certificate (paste the private key and the certificate together in one PEM; add the passphrase if the key is encrypted).
5. Click **Test connection**. It signs in and reads the default subscription (or lists subscriptions). The message says whether sign-in failed (wrong tenant, client ID, secret or certificate), the app has no role on the subscription, or the subscription is in another tenant or cloud.

\`\`\`yaml title="azure.yaml"
connector_key: azure
display_name: Azure (production)
# Only the actions this workspace uses (omit for all of them):
reference_mode: selected
reference_template_keys: [list_virtual_machines, start_vm, deallocate_vm, get_operation_status, query_costs]
config:
  tenant_id: 00000000-0000-0000-0000-000000000000
  subscription_id: 11111111-1111-1111-1111-111111111111
  cloud: public
credentials:
  client_id: 22222222-2222-2222-2222-222222222222
  auth_method: client_secret
  client_secret: \${env:AZURE_CLIENT_SECRET}
\`\`\`

\`\`\`bash
usertasks connectors create -f azure.yaml
usertasks connectors test <id>
\`\`\`

Secrets and private keys are encrypted at rest and never shown again. Tokens are minted per API (Resource Manager, Key Vault, Microsoft Graph, Log Analytics), kept in memory until shortly before they expire, and never logged.

### Clouds and endpoints

| Cloud | Sign-in | Resource Manager |
|---|---|---|
| Azure (global) | login.microsoftonline.com | management.azure.com |
| Azure US Government | login.microsoftonline.us | management.usgovcloudapi.net |
| Azure China (21Vianet) | login.chinacloudapi.cn | management.chinacloudapi.cn |

Key Vault, Microsoft Graph and Log Analytics follow the cloud too. **Resource Manager endpoint override** (advanced) points the connector at Azure Stack Hub, a private Resource Manager proxy or a test double; it must be https, and a private address needs \`EGRESS_PRIVATE_ALLOW\` on a self-hosted server. Nothing else is needed to self-host: the connector calls Azure's REST APIs directly with Node's built-in crypto and fetch.

## Permissions

Give the service principal the narrowest roles that cover the actions you use:

${AZURE_RECOMMENDED_ROLES.map((role) => `- ${role}`).join('\n')}

A 403 answer names the missing permission: the action's error keeps Azure's code (for example \`AuthorizationFailed\`) and adds what to change.

## Safety

- **Risk levels.** Every action is marked **read**, **write** or **destructive**. Destructive actions delete or terminate resources, change access (role assignments, group membership, network security rules), read or write secrets, run commands on VMs, deploy templates, or call any ARM API. An agent always asks a person before it runs one, and an MCP client must pass \`confirm: true\`.
- **Dry runs.** **What-If Deployment** shows what a template would create, change or delete without changing anything. Run it first, and put its result in an approval task before **Deploy Template**.
- **Secrets.** **Get Secret** returns the value as \`secret_value\`. Run history and assistant views mask keys like that, and the integration call log stores \`***\` in its place. App setting values from **List App Settings** are masked in the call log too.
- **Retries.** Throttling (429) is retried with backoff for every call and honours \`Retry-After\`; 5xx answers are retried only for reads, PUT and DELETE. Other errors come back at once with Azure's code and message.
- **Links.** Paging links and operation URLs must stay on the Azure host they came from, so a crafted link cannot send the token elsewhere.

## Long-running operations

Starting a VM, deleting a resource group or deploying a template runs in the background on Azure. Those actions follow Azure's \`Azure-AsyncOperation\` or \`Location\` header and, by default, wait until the operation ends (\`wait_timeout_seconds\`, default 120, at most 600). They return:

| Output | Meaning |
|---|---|
| \`status\` | \`Succeeded\`, \`Failed\`, \`Canceled\` or \`InProgress\` (still running when the wait ended) |
| \`done\` | true once Azure finished |
| \`operation_url\` | Pass to **Get Operation Status** to check again later |
| \`result\` | The resource or the operation's result (for example the What-If changes, or Run Command output) |
| \`error\` | Azure's error code and message when it failed |

Set \`wait_for_completion\` to false to return at once, then check with **Get Operation Status** — for example from a loop with a delay in a workflow. A failed operation fails the step with Azure's error.

## Paging

List actions return \`value\`, \`count\` and \`next_link\`. Pass \`next_link\` back to get the next page, or set \`all_pages\` to follow the links for you, up to \`max_pages\` (default 10, at most 50) and 10,000 items. \`truncated\` is true when more remained. Resource Graph pages with \`skip_token\` the same way.

## Examples

**Approve before deallocating idle VMs.** A scheduled workflow runs **Query Resource Graph** with \`Resources | where type =~ 'microsoft.compute/virtualmachines' and tags.autoshutdown == 'true' | project id, name, resourceGroup\`, sends the list to an approval task, then loops over the approved VMs with **Deallocate VM**.

**Cost report.** **Query Costs** with \`timeframe\` \`MonthToDate\` and \`grouping\` \`[{"type":"Dimension","name":"ResourceGroupName"}]\` returns rows such as \`{"Cost": 1234.56, "ResourceGroupName": "rg-app", "Currency": "USD"}\`. Post the top five to Teams, or open a task when a group passes USD 5,000.

**Safe template rollout.** **What-If Deployment** → an approval task showing \`result.changes\` → **Deploy Template** → **Get Deployment** outputs into the next step.

**Just-in-time access.** An access request form → approval → **Create Role Assignment** (\`role\` \`Reader\`, \`principal_id\` from the form, \`principal_type\` \`User\`) → a timer → **Delete Role Assignment** with the returned \`id\`.

## Any other Azure API

**Call Any ARM API** takes a method, a path (from \`/subscriptions/…\` or \`/providers/…\`), an \`api_version\`, an optional body and query, and the same waiting and paging options. It reaches only the connector's Resource Manager endpoint. For a resource ID, **Get Resource by ID** and **Delete Resource by ID** look up the latest stable api-version for the resource type when you leave \`api_version\` empty.

## Action reference

${actionReference()}
`,
}
