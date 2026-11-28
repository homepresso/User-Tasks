import type { ConnectorDefinition } from '../registry'
import { AZURE_REFERENCE_TEMPLATES } from './catalog'
import { AZURE_CLOUDS, azureEndpoints, normalizeAzureCloud } from './clouds'

/**
 * Azure management connector (key `azure`): Resource Manager, Key Vault
 * secrets, Azure Monitor, Log Analytics, Resource Graph, Cost Management and
 * basic Microsoft Entra users / groups, with one Entra service principal
 * (client secret or certificate). Runtime: lib/connectors/azure/executor.
 * The storage / AI connectors (azure_blob, azure_openai …) are separate.
 */

export const AZURE_RECOMMENDED_ROLES = [
  'Reader on the subscription: every list / get action, Resource Graph, metrics, alerts and the activity log',
  'Virtual Machine Contributor (VMs and scale sets: start, stop, deallocate, restart, resize, run command), Website Contributor (App Service and Function apps), Azure Kubernetes Service Contributor Role (start / stop / scale AKS) — on the resource groups the workflows manage',
  'Storage Account Contributor (storage accounts), Network Contributor (NSG rules), Contributor only where templates deploy arbitrary resources',
  'Role Based Access Control Administrator (create / delete role assignments) — ideally with a condition that limits the roles it may assign',
  'Key Vault Secrets User (read secrets) or Key Vault Secrets Officer (set / delete) on each vault — or vault access policies',
  'Log Analytics Reader on the workspaces queried; Cost Management Reader for costs and budgets',
  'Microsoft Graph application permissions (only for the Entra actions): User.Read.All, GroupMember.Read.All, and GroupMember.ReadWrite.All to add / remove members — with admin consent',
]

export const azureConnector: ConnectorDefinition = {
  key: 'azure',
  name: 'Microsoft Azure',
  description: 'Manage Azure resources: VMs, scale sets, App Service, AKS, storage accounts, Key Vault secrets, role assignments, ARM deployments (with what-if), Monitor, Log Analytics, Resource Graph and costs',
  category: 'cloud',
  icon: 'CloudCog',
  color: '#0078D4',
  docsUrl: 'https://learn.microsoft.com/en-us/rest/api/azure/',
  recommendedPermissions: {
    title: 'Recommended Azure roles (least privilege)',
    items: AZURE_RECOMMENDED_ROLES,
    note: 'Create an app registration (Entra ID → App registrations), add a client secret or upload a certificate, then assign it roles in Access control (IAM) at the narrowest scope that works. Start with Reader and add write roles only for the actions your workflows use. Delete, access, secret and template-deployment actions are marked destructive: agents always ask a person first.',
  },
  fields: [
    {
      key: 'tenant_id',
      label: 'Directory (tenant) ID',
      type: 'text',
      placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      required: true,
      validation: { type: 'uuid' },
      helpText: 'Entra ID → Overview → Tenant ID',
    },
    {
      key: 'subscription_id',
      label: 'Default subscription ID',
      type: 'text',
      placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      required: false,
      validation: { type: 'uuid' },
      helpText: 'Used by actions whose subscription_id is left empty, and by Test connection. Each action can name another subscription.',
    },
    {
      key: 'cloud',
      label: 'Cloud',
      type: 'select',
      required: true,
      defaultValue: 'public',
      options: (Object.keys(AZURE_CLOUDS) as Array<keyof typeof AZURE_CLOUDS>).map((value) => ({ value, label: AZURE_CLOUDS[value].label })),
      helpText: 'Sign-in and API endpoints: global Azure, Azure US Government or Azure China (21Vianet).',
    },
    {
      key: 'arm_endpoint',
      label: 'Resource Manager endpoint override (advanced)',
      type: 'text',
      required: false,
      placeholder: 'https://management.azure.com',
      validation: { type: 'url' },
      helpText: 'Only for Azure Stack Hub, a private Resource Manager proxy or a test double. Leave empty to use the cloud\'s endpoint. Must be https; private addresses need EGRESS_PRIVATE_ALLOW on a self-hosted server.',
    },
  ],
  credentialFields: [
    {
      key: 'client_id',
      label: 'Application (client) ID',
      type: 'text',
      required: true,
      validation: { type: 'uuid' },
      helpText: 'The app registration (service principal) the connector signs in as.',
    },
    {
      key: 'auth_method',
      label: 'Credential',
      type: 'select',
      required: true,
      defaultValue: 'client_secret',
      options: [
        { value: 'client_secret', label: 'Client secret' },
        { value: 'certificate', label: 'Certificate' },
      ],
    },
    {
      key: 'client_secret',
      label: 'Client secret',
      type: 'password',
      visibleWhen: { field: 'auth_method', notEquals: 'certificate' },
      requiredWhen: { field: 'auth_method', notEquals: 'certificate' },
      helpText: 'The secret\'s Value (shown once when created), not its Secret ID.',
    },
    {
      key: 'certificate_private_key',
      label: 'Certificate (PEM: private key + certificate)',
      type: 'textarea',
      placeholder: '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----',
      visibleWhen: { field: 'auth_method', equals: 'certificate' },
      requiredWhen: { field: 'auth_method', equals: 'certificate' },
      helpText: 'Upload the public certificate (.cer / .pem) to the app registration (Certificates & secrets), and paste the private key with the certificate here.',
    },
    {
      key: 'certificate_passphrase',
      label: 'Private key passphrase (if encrypted)',
      type: 'password',
      visibleWhen: { field: 'auth_method', equals: 'certificate' },
    },
  ],
  referenceTemplates: AZURE_REFERENCE_TEMPLATES,
  buildIntegrationConfig: (config, credentials) => {
    const cloud = normalizeAzureCloud(config.cloud)
    const authMethod = credentials.auth_method === 'certificate' ? 'certificate' : 'client_secret'
    const auth: Record<string, any> = {
      token: '',
      _executor: 'azure_arm',
      tenant_id: config.tenant_id,
      client_id: credentials.client_id,
      auth_method: authMethod,
      cloud,
      ...(config.subscription_id ? { subscription_id: config.subscription_id } : {}),
      ...(config.arm_endpoint ? { arm_endpoint: String(config.arm_endpoint).trim() } : {}),
    }
    if (authMethod === 'certificate') {
      auth.certificate_private_key = credentials.certificate_private_key
      if (credentials.certificate_passphrase) auth.certificate_passphrase = credentials.certificate_passphrase
    } else {
      auth.client_secret = credentials.client_secret
    }
    let baseUrl = AZURE_CLOUDS[cloud].arm
    try { baseUrl = azureEndpoints(auth).arm } catch { /* invalid override: the test reports it */ }
    return { base_url: baseUrl, auth_type: 'bearer', auth_config: auth }
  },
}
