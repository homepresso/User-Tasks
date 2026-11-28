import type { DocPageDef } from '../types'
import { GCP_RECOMMENDED_ROLES } from '@/lib/connectors/definitions/gcp'
import { GCP_TEMPLATE_GROUPS } from '@/lib/connectors/gcp/templates'

/**
 * Docs page for the Google Cloud (gcp) connector. The action tables are
 * generated from the connector's templates, so they never drift from what
 * ships (a contract test checks every action is listed).
 */

const RISK_LABEL = { read: 'Read', write: 'Change', destructive: '**Destructive**' } as const
const CONTROL = new Set(['page_size', 'page_token', 'all_pages', 'max_pages', 'wait_for_completion', 'wait_timeout_seconds'])
const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

function actionTables(): string {
  return GCP_TEMPLATE_GROUPS.map((group) => {
    const apis = group.apis.length ? `\n\nEnable: ${group.apis.map((a) => `\`${a}\``).join(', ')}.` : ''
    const rows = group.templates.map((t) => {
      const inputs = t.inputs.filter((i) => !CONTROL.has(i.name)).map((i) => `\`${i.name}\`${i.required ? '*' : ''}`)
      if (t.inputs.some((i) => i.name === 'all_pages')) inputs.push('paging')
      if (t.inputs.some((i) => i.name === 'wait_for_completion')) inputs.push('wait')
      const outputs = t.outputs.some((o) => o.name === 'operation_url') ? ['operation'] : t.outputs.filter((o) => !['pages', 'truncated'].includes(o.name)).map((o) => `\`${o.name}\``)
      return `| ${cell(t.name)} | ${RISK_LABEL[t.risk ?? 'write']} | ${cell(t.description)} | ${inputs.join(', ') || '—'} | ${outputs.join(', ') || '—'} |`
    })
    return `### ${group.title}${apis}\n\n| Action | Risk | What it does | Inputs (* required) | Outputs |\n|---|---|---|---|---|\n${rows.join('\n')}`
  }).join('\n\n')
}

const count = GCP_TEMPLATE_GROUPS.reduce((n, g) => n + g.templates.length, 0)

export const GCP_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/google-cloud',
  title: 'Google Cloud connector',
  description: 'Automate Google Cloud operations from workflows, agents, the API and MCP: VMs, Cloud Run, GKE, Cloud SQL, buckets, IAM, Pub/Sub, secrets, logs and metrics, with approval for destructive actions.',
  tocDepth: 2,
  body: `
The **Google Cloud** connector (\`gcp\`) adds ${count} management actions for operations and platform teams: start, stop and resize VMs, deploy a Cloud Run revision and roll back its traffic, scale GKE node pools and instance groups, stop Cloud SQL instances out of hours, manage buckets, service accounts and IAM bindings, publish to Pub/Sub, rotate secrets, and read logs, metrics and budgets. Every action becomes a reference: a workflow step, an agent tool, an API call (\`POST /api/v1/references/{id}/execute\`) and an MCP tool. The existing Firebase, Gmail, Google Drive, Docs, Tasks and Gemini connectors are unchanged.

## Set up

1. In the Google Cloud console, open **IAM & Admin → Service accounts** and create a service account for UserTasks (for example \`usertasks-ops\`).
2. Grant it only the roles the workflows need (see [Permissions](#permissions)).
3. Open the account, then **Keys → Add key → Create new key → JSON**, and download the key file.
4. In UserTasks, go to **Integrations → Connectors → Cloud Storage** and choose **Google Cloud**. Paste the whole key file into **Service Account JSON key**.
5. Set **Project ID** (defaults to the key's project), and a **Default region** and **Default zone** if you use regional and zonal actions.
6. Click **Test connection**. It mints a token and reads the project, and says which part failed: the key, impersonation, a missing permission or a wrong project ID.

\`\`\`bash
usertasks connectors create -f gcp.yaml
usertasks connectors test <id>
\`\`\`

\`\`\`yaml
connector_key: gcp
name: Google Cloud (production)
config:
  project_id: my-project-123
  region: us-central1
  zone: us-central1-a
credentials:
  service_account_json: "\${GCP_SA_KEY_JSON}"
\`\`\`

The key is stored encrypted, is never shown again and is never written to logs. Tokens are short-lived (one hour) and cached per workspace until shortly before they expire.

### Impersonation (recommended)

Set **Impersonate service account** to act as another service account. UserTasks exchanges the key's token for a short-lived token of that account through the IAM Service Account Credentials API. Keep the key's own account powerless, and give the roles to the impersonated account. The key's account needs **Service Account Token Creator** (\`roles/iam.serviceAccountTokenCreator\`) on the impersonated account, and the project must have \`iamcredentials.googleapis.com\` enabled. You can also use one key with several connectors that impersonate different accounts, for example a read-only account for reporting agents and an operator account for approval workflows.

### Endpoints and self-hosting

The connector needs no extra services. Calls go straight to Google over HTTPS, and every request passes the server's egress guard. **Universe domain** (default \`googleapis.com\`) moves every call to another Google Cloud universe. **Endpoint overrides** sends one service's calls elsewhere, for example Private Service Connect: \`{"compute": "https://compute-myendpoint.p.googleapis.com"}\`. Credentials are only ever sent to HTTPS hosts in the universe domain, or to an override you configured.

## Permissions

Grant the service account the smallest set of roles. Pick the rows you need:

${GCP_RECOMMENDED_ROLES.map((r) => `- ${r}`).join('\n')}

Enable each API you use (**APIs & Services → Library**). A call to a disabled API fails with \`SERVICE_DISABLED\`, and the message names the API to enable.

## Safety

- **Risk levels.** Every action is marked **Read**, **Change** or **Destructive**. Destructive actions delete or terminate resources, change access (IAM policies and bindings, service accounts, keys, custom roles, firewall rules, disabling an API) or read or write secrets. Agents always ask a person to approve a destructive call, even when the agent's other tools run without approval. MCP clients must pass \`confirm: true\` to run one.
- **Dry run.** Cloud Run deploy, traffic and delete send \`validateOnly\`. **Add or Remove IAM Binding** and **Set VM Instance Labels** show the before and after without writing.
- **Concurrency.** IAM changes use the policy etag, and a concurrent change is retried. Label changes use the label fingerprint.
- **Public access.** **Create Bucket** turns on uniform bucket-level access and public access prevention. Granting a role to \`allUsers\` or \`allAuthenticatedUsers\` needs \`allow_public: true\`.
- **Secrets.** **Access Secret Version** returns \`secret_value\`, and **Create Service Account Key** returns \`private_key_json\`. The integration call log keeps a copy with these values masked. Secret inputs (\`secret_value\`) are masked in call logs too. The value is still in the workflow step's output for the next steps to use, so limit who can open those runs, and prefer impersonation over keys.
- **Generic calls.** **Call Google Cloud API** reaches any \`*.googleapis.com\` method and is treated as destructive. **Call Google Cloud API (Read)** only sends GET.

## How calls behave

- **Defaults.** \`project_id\`, \`region\`, \`zone\` and \`billing_account_id\` default to the connector's settings. A required path value that is still empty fails before anything is sent, and the error names the input.
- **Paging.** List actions take \`page_size\` and \`page_token\` and return \`nextPageToken\`. Set \`all_pages: true\` to follow the token and merge the pages (\`max_pages\`, default 10). The hard cap is 50 pages or 5,000 items, and \`truncated: true\` with the remaining \`nextPageToken\` says there is more.
- **Long-running operations.** Actions that start an operation return \`done\`, \`status\`, \`operation_url\`, \`target\`, \`error\` and \`response\`. Set \`wait_for_completion: true\` to poll until it finishes (\`wait_timeout_seconds\`, default 60, max 600). A failed operation fails the step with Google's error code. One still running after the wait returns status 202 with \`timed_out: true\`; pass its \`operation_url\` to **Get Operation Status** later. For operations that take many minutes (creating a GKE node pool, a large Cloud SQL backup), keep the wait short and poll **Get Operation Status** after a workflow **Wait** step instead of holding one step open.
- **Errors.** Failures keep Google's status and body, and \`error_message\` starts with Google's code, for example \`PERMISSION_DENIED (HTTP 403): Permission 'compute.instances.stop' denied …\`, followed by what to do.
- **Retries.** A 429 is retried after \`Retry-After\`. A 502, 503 or 504 is retried only for reads and other idempotent calls, with backoff, within the call's timeout. A 401 gets one retry with a fresh token.

## Examples

**Stop non-production VMs every evening (with approval).** A scheduled workflow runs **List VM Instances (All Zones)** with \`filter: labels.env = dev AND status = RUNNING\` and \`all_pages: true\`, creates an approval task listing them, then loops over the approved ones with **Stop VM Instance** and \`wait_for_completion: true\`.

**Roll back a bad deploy.** An agent with **Get Cloud Run Service**, **List Cloud Run Revisions** and **Update Cloud Run Traffic** finds the last ready revision and moves 100% of traffic to it. **Update Cloud Run Traffic** is a change, not destructive, so it runs without approval unless you require approval for every tool.

**Time-boxed access request.** A form collects the member, role and reason. After the manager approves, **Add or Remove IAM Binding** grants the role with a condition such as \`{"title": "until Friday", "expression": "request.time < timestamp(\\"2026-12-04T18:00:00Z\\")"}\`. The step is destructive, so an agent can't run it without a person's approval.

**Budget check.** **List Budgets** returns each budget's amount, for example \`{"specifiedAmount": {"currencyCode": "USD", "units": "5000"}}\`, and its thresholds. A workflow can compare it with **List Metric Time Series** and notify the owner.

## Actions

${actionTables()}
`,
}
