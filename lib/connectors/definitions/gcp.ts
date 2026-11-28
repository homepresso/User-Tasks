import type { ConnectorDefinition } from '../registry'
import { GCP_REFERENCE_TEMPLATES } from '../gcp/templates'

/**
 * Google Cloud management connector: Compute Engine, Cloud Run, Functions,
 * GKE, Cloud SQL, Storage buckets, IAM, Pub/Sub, Secret Manager, Logging,
 * Monitoring, Billing and any googleapis.com call, with a service-account
 * key and optional impersonation. Runtime: lib/connectors/gcp (executor
 * 'gcp' in lib/reference-executor). Keeps firebase / google_* as they are.
 */

function keyProjectId(json: unknown): string {
  if (typeof json !== 'string' || !json.trim()) return ''
  try {
    const parsed = JSON.parse(json)
    return typeof parsed?.project_id === 'string' ? parsed.project_id : ''
  } catch {
    return ''
  }
}

export const GCP_RECOMMENDED_ROLES = [
  'Read-only (inventory, logs, metrics): roles/viewer, roles/logging.viewer, roles/monitoring.viewer',
  'Compute Engine operations (start / stop / resize / snapshot): roles/compute.instanceAdmin.v1 (add roles/compute.storageAdmin for disks and snapshots; roles/compute.securityAdmin for firewall rules)',
  'Cloud Run deploys and traffic: roles/run.developer plus roles/iam.serviceAccountUser on the service\'s runtime service account',
  'Cloud Functions: roles/cloudfunctions.developer · GKE node pools: roles/container.clusterAdmin · Cloud SQL start / stop / backup: roles/cloudsql.editor',
  'Storage buckets: roles/storage.admin (bucket IAM included) · Pub/Sub: roles/pubsub.editor · Secret Manager: roles/secretmanager.admin (or secretAccessor / secretVersionAdder for one secret)',
  'IAM changes (bindings, service accounts, keys, custom roles): roles/resourcemanager.projectIamAdmin, roles/iam.serviceAccountAdmin, roles/iam.serviceAccountKeyAdmin, roles/iam.roleAdmin — grant only to a connector that needs them',
  'APIs: roles/serviceusage.serviceUsageAdmin · Billing: roles/billing.viewer on the billing account',
  'Impersonation: the key\'s service account needs roles/iam.serviceAccountTokenCreator on the impersonated account',
]

export const gcpConnector: ConnectorDefinition = {
  key: 'gcp',
  name: 'Google Cloud',
  description: 'Manage Google Cloud: Compute Engine VMs, Cloud Run, Functions, GKE, Cloud SQL, Storage buckets, IAM, Pub/Sub, Secret Manager, Logging, Monitoring and Billing',
  category: 'cloud',
  icon: 'Cloud',
  color: '#4285F4',
  docsUrl: 'https://cloud.google.com/apis/docs/overview',
  recommendedPermissions: {
    title: 'Recommended IAM roles (least privilege: pick the rows you need)',
    items: GCP_RECOMMENDED_ROLES,
    note: 'Grant roles to the service account on the project (or a folder). Use a separate connector with a read-only account for agents that only report. Enable each API you use (APIs & Services → Library).',
  },
  fields: [
    {
      key: 'project_id',
      label: 'Project ID',
      type: 'text',
      placeholder: 'my-project-123',
      helpText: 'Default project for every action (actions take project_id to use another). Defaults to the key\'s project_id.',
    },
    {
      key: 'region',
      label: 'Default region',
      type: 'text',
      placeholder: 'us-central1',
      helpText: 'Used by Cloud Run, Functions and regional actions when no region is given.',
    },
    {
      key: 'zone',
      label: 'Default zone',
      type: 'text',
      placeholder: 'us-central1-a',
      helpText: 'Used by Compute Engine actions when no zone is given.',
    },
    {
      key: 'billing_account_id',
      label: 'Billing account ID',
      type: 'text',
      placeholder: '000000-000000-000000',
      helpText: 'Optional: for the budget actions.',
    },
    {
      key: 'impersonate_account',
      label: 'Impersonate service account',
      type: 'text',
      placeholder: 'ops-automation@my-project.iam.gserviceaccount.com',
      helpText: 'Optional: act as this service account (short-lived tokens through IAM Credentials). The key\'s account needs Service Account Token Creator on it.',
    },
    {
      key: 'universe_domain',
      label: 'Universe domain',
      type: 'text',
      placeholder: 'googleapis.com',
      defaultValue: 'googleapis.com',
      helpText: 'Leave as googleapis.com unless you use a sovereign Google Cloud universe.',
    },
    {
      key: 'endpoint_overrides',
      label: 'Endpoint overrides (JSON)',
      type: 'textarea',
      placeholder: '{"compute": "https://compute-myendpoint.p.googleapis.com"}',
      validation: { type: 'json_object', message: 'Endpoint overrides must be a JSON object of service → https base URL' },
      helpText: 'Optional: send a service\'s calls to another https endpoint (Private Service Connect, restricted VIP). Keys are service names (compute, run, storage …).',
    },
  ],
  credentialFields: [
    {
      key: 'service_account_json',
      label: 'Service Account JSON key',
      type: 'textarea',
      required: true,
      validation: { type: 'json_object' },
      placeholder: '{\n  "type": "service_account",\n  "project_id": "...",\n  "client_email": "...",\n  "private_key": "..."\n}',
      helpText: 'IAM & Admin → Service accounts → Keys → Add key → JSON. Stored encrypted; never shown again.',
      exampleText: '{"type":"service_account","project_id":"my-project","client_email":"usertasks-ops@my-project.iam.gserviceaccount.com"}',
    },
  ],
  referenceTemplates: GCP_REFERENCE_TEMPLATES,
  buildIntegrationConfig: (config, credentials) => {
    const project = String(config.project_id || keyProjectId(credentials.service_account_json) || '').trim()
    return {
      base_url: 'https://cloudresourcemanager.googleapis.com',
      auth_type: 'bearer',
      auth_config: {
        _executor: 'gcp',
        service_account_json: credentials.service_account_json,
        default_project: project,
        impersonate_account: String(config.impersonate_account ?? '').trim(),
        universe_domain: String(config.universe_domain ?? '').trim() || 'googleapis.com',
        endpoint_overrides: typeof config.endpoint_overrides === 'string' ? config.endpoint_overrides : config.endpoint_overrides ? JSON.stringify(config.endpoint_overrides) : '',
      },
    }
  },
}
