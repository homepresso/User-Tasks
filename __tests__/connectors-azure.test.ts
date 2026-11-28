import { createHash, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { runConnectorTemplate, isTokenEndpoint, type RecordedRequest } from './helpers/connector-contract'
import { getConnectorDefinition } from '@/lib/connectors/registry'
import { AZURE_ACTION_GROUPS, AZURE_REFERENCE_TEMPLATES } from '@/lib/connectors/azure/catalog'
import { azureEndpoints, azureScope } from '@/lib/connectors/azure/clouds'
import { azureErrorInfo, azureTokenErrorInfo } from '@/lib/connectors/azure/errors'
import { armResourceType, clearAzureApiVersionCache, executeAzureReference, pruneEmpty, resolveAzureTarget, setAzureSleepForTests, wrapDeploymentParameters } from '@/lib/connectors/azure/executor'
import { probeAzure } from '@/lib/connectors/azure/probe'
import { buildMicrosoftClientAssertion, parseMicrosoftCertificate } from '@/lib/integrations/ms-client-assertion'
import { clearMintedTokenCache } from '@/lib/integrations/token-mint'
import { AZURE_CONNECTOR_PAGE } from '@/lib/docs/content/azure-connector'
import { getDocPage } from '@/lib/docs/registry'
import { referenceRisk, riskRequiresApproval, riskRequiresConfirmation } from '@/lib/connectors/reference-risk'
import { toolNeedsApproval } from '@/lib/agent-executor'

/**
 * Azure management connector (lib/connectors/azure): templates run through
 * the real runtime (reference-executor → azure executor → token mint →
 * connectorFetch) with fetch replaced. All ids and credentials are fake.
 */

const TENANT = '11111111-2222-3333-4444-555555555555'
const SUB = 'aaaaaaaa-0000-0000-0000-000000000001'
const CLIENT = 'cccccccc-0000-0000-0000-000000000002'
const SECRET = 'fake-azure-client-secret'
const ARM = 'https://management.azure.com'
const CONFIG = { tenant_id: TENANT, subscription_id: SUB, cloud: 'public', arm_endpoint: '' }
const CREDS = { client_id: CLIENT, auth_method: 'client_secret', client_secret: SECRET, certificate_private_key: '', certificate_passphrase: '' }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const tokenResponse = () => json({ access_token: 'minted-azure-token', token_type: 'Bearer', expires_in: 3600 })

function run(template: string, inputs: Record<string, any> = {}, respond?: (req: RecordedRequest) => Response | Promise<Response>, extra: { config?: Record<string, any>; credentials?: Record<string, any> } = {}) {
  return runConnectorTemplate({
    connector: 'azure',
    template,
    inputs,
    config: { ...CONFIG, ...(extra.config ?? {}) },
    credentials: { ...CREDS, ...(extra.credentials ?? {}) },
    respond: respond ? (req) => (req.method === 'POST' && isTokenEndpoint(req.url) ? tokenResponse() : respond(req)) : undefined,
  })
}

/** Fake clock: the LRO poll delay advances time instead of waiting. */
let clockOffset = 0
beforeEach(() => {
  clockOffset = 0
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset)
  setAzureSleepForTests(async (ms) => { clockOffset += ms })
  clearAzureApiVersionCache()
  clearMintedTokenCache()
})
afterEach(() => {
  vi.restoreAllMocks()
  setAzureSleepForTests(null)
})

const providerCalls = (requests: RecordedRequest[]) => requests.filter((r) => !(r.method === 'POST' && isTokenEndpoint(r.url)))
const parsed = (url: string) => { const u = new URL(url); return { origin: u.origin, path: decodeURIComponent(u.pathname), query: Object.fromEntries(u.searchParams.entries()) } }

// ─── Catalogue contract ───

describe('azure connector catalogue', () => {
  const def = getConnectorDefinition('azure')!

  it('is registered with the full action catalogue', () => {
    expect(def).toBeTruthy()
    expect(def.referenceTemplates).toBe(AZURE_REFERENCE_TEMPLATES)
    expect(def.referenceTemplates.length).toBeGreaterThanOrEqual(100)
    const keys = def.referenceTemplates.map((t) => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    const names = def.referenceTemplates.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('gives every action inputs, outputs, a risk level and docs', () => {
    for (const t of def.referenceTemplates) {
      expect(t.description.length, t.key).toBeGreaterThan(10)
      expect(Array.isArray(t.inputs), t.key).toBe(true)
      expect(t.outputs.length, t.key).toBeGreaterThan(0)
      expect(['read', 'write', 'destructive'], t.key).toContain(t.risk)
      for (const input of t.inputs) expect(input.description, `${t.key}.${input.name}`).toBeTruthy()
      expect(AZURE_CONNECTOR_PAGE.body, t.key).toContain(`\`${t.key}\``)
      if (t.bodyTemplate && !t.bodyTemplate.startsWith('{{')) expect(() => JSON.parse(t.bodyTemplate!.replace(/\{\{\w+\}\}/g, '0')), t.key).not.toThrow()
    }
    expect(getDocPage('integrations/azure')).toBe(AZURE_CONNECTOR_PAGE)
  })

  it('marks deletes, access changes, secrets, run command, deployments and the generic call destructive', () => {
    const risk = Object.fromEntries(def.referenceTemplates.map((t) => [t.key, t.risk]))
    for (const t of def.referenceTemplates) if (t.method === 'DELETE') expect(risk[t.key], t.key).toBe('destructive')
    for (const key of ['create_role_assignment', 'delete_role_assignment', 'get_secret', 'set_secret', 'update_secret_attributes', 'delete_secret', 'run_command_vm',
      'deploy_template', 'deploy_subscription_template', 'arm_request', 'add_group_member', 'remove_group_member', 'create_or_update_nsg_rule', 'update_app_settings', 'delete_resource_group']) {
      expect(risk[key], key).toBe('destructive')
    }
    for (const key of ['what_if_deployment', 'validate_deployment', 'list_virtual_machines', 'query_costs', 'get_operation_status']) expect(risk[key], key).toBe('read')
    for (const t of def.referenceTemplates) if (t.method === 'GET' && !t.pathTemplate.includes('/_kv/')) expect(risk[t.key], t.key).toBe('read')
  })

  it('keeps control inputs out of the request (location body, never placed by a template)', () => {
    for (const t of def.referenceTemplates) {
      for (const input of t.inputs.filter((i) => ['wait_for_completion', 'wait_timeout_seconds', 'all_pages', 'max_pages'].includes(i.name))) {
        expect(input.location, `${t.key}.${input.name}`).toBe('body')
        expect(`${t.pathTemplate}${t.bodyTemplate ?? ''}`).not.toContain(`{{${input.name}}}`)
      }
    }
  })

  it('places every other input in the path or body', () => {
    const control = new Set(['wait_for_completion', 'wait_timeout_seconds', 'all_pages', 'max_pages', 'next_link'])
    for (const t of def.referenceTemplates) {
      if (t.pathTemplate.startsWith('/_internal/azure/')) continue
      for (const input of t.inputs) {
        if (control.has(input.name)) continue
        expect(`${t.pathTemplate}${t.bodyTemplate ?? ''}`, `${t.key}.${input.name}`).toContain(`{{${input.name}}}`)
      }
    }
  })

  it('groups every action exactly once for the docs', () => {
    expect(AZURE_ACTION_GROUPS.flatMap((g) => g.templates)).toEqual(AZURE_REFERENCE_TEMPLATES)
  })

  it('builds the integration for secret and certificate credentials and each cloud', () => {
    const secret = def.buildIntegrationConfig(CONFIG, CREDS)
    expect(secret).toMatchObject({ base_url: ARM, auth_type: 'bearer', auth_config: { _executor: 'azure_arm', tenant_id: TENANT, client_id: CLIENT, client_secret: SECRET, subscription_id: SUB, cloud: 'public' } })
    const cert = def.buildIntegrationConfig({ ...CONFIG, cloud: 'usgov' }, { client_id: CLIENT, auth_method: 'certificate', certificate_private_key: 'PEM', client_secret: 'stale' })
    expect(cert.base_url).toBe('https://management.usgovcloudapi.net')
    expect(cert.auth_config).toMatchObject({ auth_method: 'certificate', certificate_private_key: 'PEM' })
    expect(cert.auth_config.client_secret).toBeUndefined()
    expect(def.buildIntegrationConfig({ ...CONFIG, cloud: 'china' }, CREDS).base_url).toBe('https://management.chinacloudapi.cn')
    expect(def.buildIntegrationConfig({ ...CONFIG, arm_endpoint: 'https://arm.example.test/' }, CREDS).base_url).toBe('https://arm.example.test')
  })
})

describe('azure risk wiring (agents and MCP)', () => {
  it('generated Azure references gate destructive calls and treat reads as read-only', () => {
    const def = getConnectorDefinition('azure')!
    for (const t of def.referenceTemplates) {
      const ref = { request_config: { connector_template: { key: t.key } } }
      const risk = referenceRisk(ref, def)
      expect(risk, t.key).toBe(t.risk)
      const tool = { id: t.key, type: 'reference', name: t.key, description: '', referenceId: 'r', risk } as any
      expect(toolNeedsApproval(tool, []), t.key).toBe(t.risk === 'destructive')
      expect(riskRequiresApproval(risk), t.key).toBe(t.risk === 'destructive')
      expect(riskRequiresConfirmation(risk), t.key).toBe(t.risk === 'destructive')
      // "Every tool needs approval": reads stay free, writes wait.
      expect(toolNeedsApproval(tool, ['*']), t.key).toBe(t.risk !== 'read')
    }
  })
})

// ─── Requests sent ───

describe('azure requests', () => {
  const VM = `/subscriptions/${SUB}/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachines/vm-1`
  type Case = { template: string; inputs: Record<string, any>; method: string; origin?: string; path: string; query?: Record<string, string>; body?: unknown }
  const CASES: Case[] = [
    { template: 'list_subscriptions', inputs: {}, method: 'GET', path: '/subscriptions', query: { 'api-version': '2022-12-01' } },
    { template: 'get_subscription', inputs: {}, method: 'GET', path: `/subscriptions/${SUB}` },
    { template: 'list_resource_groups', inputs: { filter: "tagName eq 'env'", top: 5 }, method: 'GET', path: `/subscriptions/${SUB}/resourcegroups`, query: { 'api-version': '2021-04-01', $filter: "tagName eq 'env'", $top: '5' } },
    { template: 'create_or_update_resource_group', inputs: { resource_group: 'rg-new', location: 'eastus' }, method: 'PUT', path: `/subscriptions/${SUB}/resourcegroups/rg-new`, body: { location: 'eastus' } },
    { template: 'delete_resource_group', inputs: { resource_group: 'rg-old', subscription_id: 'bbbbbbbb-0000-0000-0000-000000000009' }, method: 'DELETE', path: '/subscriptions/bbbbbbbb-0000-0000-0000-000000000009/resourcegroups/rg-old' },
    { template: 'update_tags', inputs: { resource_id: VM, tags: { owner: 'ops' } }, method: 'PATCH', path: `${VM}/providers/Microsoft.Resources/tags/default`, body: { operation: 'Merge', properties: { tags: { owner: 'ops' } } } },
    { template: 'get_virtual_machine', inputs: { resource_group: 'rg-app', vm_name: 'vm-1' }, method: 'GET', path: VM, query: { 'api-version': '2024-07-01', $expand: 'instanceView' } },
    { template: 'start_vm', inputs: { resource_group: 'rg-app', vm_name: 'vm-1' }, method: 'POST', path: `${VM}/start` },
    { template: 'power_off_vm', inputs: { resource_group: 'rg-app', vm_name: 'vm-1', skip_shutdown: true }, method: 'POST', path: `${VM}/powerOff`, query: { 'api-version': '2024-07-01', skipShutdown: 'true' } },
    { template: 'resize_vm', inputs: { resource_group: 'rg-app', vm_name: 'vm-1', vm_size: 'Standard_D4s_v5' }, method: 'PATCH', path: VM, body: { properties: { hardwareProfile: { vmSize: 'Standard_D4s_v5' } } } },
    { template: 'run_command_vm', inputs: { resource_group: 'rg-app', vm_name: 'vm-1', script: 'uptime\ndf -h' }, method: 'POST', path: `${VM}/runCommand`, body: { commandId: 'RunShellScript', script: ['uptime', 'df -h'] } },
    { template: 'scale_scale_set', inputs: { resource_group: 'rg-app', scale_set_name: 'vmss-web', capacity: 4 }, method: 'PATCH', path: `/subscriptions/${SUB}/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachineScaleSets/vmss-web`, body: { sku: { capacity: 4 } } },
    { template: 'deallocate_scale_set', inputs: { resource_group: 'rg-app', scale_set_name: 'vmss-web' }, method: 'POST', path: `/subscriptions/${SUB}/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachineScaleSets/vmss-web/deallocate`, body: {} },
    { template: 'restart_web_app', inputs: { resource_group: 'rg-app', app_name: 'web-1', soft_restart: true }, method: 'POST', path: `/subscriptions/${SUB}/resourceGroups/rg-app/providers/Microsoft.Web/sites/web-1/restart`, query: { 'api-version': '2023-12-01', softRestart: 'true' } },
    { template: 'swap_slot', inputs: { resource_group: 'rg-app', app_name: 'web-1', slot: 'staging' }, method: 'POST', path: `/subscriptions/${SUB}/resourceGroups/rg-app/providers/Microsoft.Web/sites/web-1/slots/staging/slotsswap`, body: { targetSlot: 'production', preserveVnet: true } },
    { template: 'stop_aks_cluster', inputs: { resource_group: 'rg-k8s', cluster_name: 'aks-1' }, method: 'POST', path: `/subscriptions/${SUB}/resourceGroups/rg-k8s/providers/Microsoft.ContainerService/managedClusters/aks-1/stop` },
    { template: 'create_storage_account', inputs: { resource_group: 'rg-app', account_name: 'contosodata01', location: 'westeurope' }, method: 'PUT', path: `/subscriptions/${SUB}/resourceGroups/rg-app/providers/Microsoft.Storage/storageAccounts/contosodata01`,
      body: { location: 'westeurope', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: { minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true, allowBlobPublicAccess: false } } },
    { template: 'list_secrets', inputs: { vault_name: 'kv-ops' }, method: 'GET', origin: 'https://kv-ops.vault.azure.net', path: '/secrets', query: { 'api-version': '7.4' } },
    { template: 'set_secret', inputs: { vault_name: 'kv-ops', name: 'db-password', secret_value: 'p@ss', expires: '2027-01-01T00:00:00Z' }, method: 'PUT', origin: 'https://kv-ops.vault.azure.net', path: '/secrets/db-password',
      body: { value: 'p@ss', attributes: { enabled: true, exp: 1798761600 } } },
    { template: 'delete_role_assignment', inputs: { role_assignment_id: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleAssignments/dddddddd-0000-0000-0000-000000000003` }, method: 'DELETE',
      path: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleAssignments/dddddddd-0000-0000-0000-000000000003`, query: { 'api-version': '2022-04-01' } },
    { template: 'deploy_template', inputs: { resource_group: 'rg-app', deployment_name: 'release-42', template: { resources: [] }, parameters: { sku: 'S1', size: { value: 2 } } }, method: 'PUT',
      path: `/subscriptions/${SUB}/resourcegroups/rg-app/providers/Microsoft.Resources/deployments/release-42`, body: { properties: { mode: 'Incremental', template: { resources: [] }, parameters: { sku: { value: 'S1' }, size: { value: 2 } } } } },
    { template: 'what_if_deployment', inputs: { resource_group: 'rg-app', deployment_name: 'release-42', template_link: { uri: 'https://example.com/t.json' } }, method: 'POST',
      path: `/subscriptions/${SUB}/resourcegroups/rg-app/providers/Microsoft.Resources/deployments/release-42/whatIf`, body: { properties: { mode: 'Incremental', templateLink: { uri: 'https://example.com/t.json' }, parameters: {}, whatIfSettings: { resultFormat: 'FullResourcePayloads' } } } },
    { template: 'get_metrics', inputs: { resource_id: VM, metric_names: 'Percentage CPU' }, method: 'GET', path: `${VM}/providers/Microsoft.Insights/metrics`,
      query: { 'api-version': '2021-05-01', metricnames: 'Percentage CPU', timespan: 'PT1H', interval: 'PT5M', aggregation: 'Average' } },
    { template: 'change_alert_state', inputs: { alert_id: 'eeeeeeee-0000-0000-0000-000000000004', new_state: 'Acknowledged' }, method: 'POST', path: `/subscriptions/${SUB}/providers/Microsoft.AlertsManagement/alerts/eeeeeeee-0000-0000-0000-000000000004/changestate`,
      query: { 'api-version': '2019-03-01', newState: 'Acknowledged' } },
    { template: 'query_log_analytics', inputs: { workspace_id: 'ffffffff-0000-0000-0000-000000000005', query: 'Heartbeat | take 1' }, method: 'POST', origin: 'https://api.loganalytics.io', path: '/v1/workspaces/ffffffff-0000-0000-0000-000000000005/query', body: { query: 'Heartbeat | take 1', timespan: 'PT24H' } },
    { template: 'query_resource_graph', inputs: { query: 'Resources | count' }, method: 'POST', path: '/providers/Microsoft.ResourceGraph/resources',
      body: { subscriptions: [SUB], query: 'Resources | count', options: { $top: 100, resultFormat: 'objectArray' } } },
    { template: 'query_costs', inputs: { grouping: [{ type: 'Dimension', name: 'ResourceGroupName' }] }, method: 'POST', path: `/subscriptions/${SUB}/providers/Microsoft.CostManagement/query`,
      body: { type: 'ActualCost', timeframe: 'MonthToDate', dataset: { granularity: 'None', aggregation: { totalCost: { name: 'Cost', function: 'Sum' } }, grouping: [{ type: 'Dimension', name: 'ResourceGroupName' }] } } },
    { template: 'create_or_update_nsg_rule', inputs: { resource_group: 'rg-net', nsg_name: 'nsg-web', rule_name: 'deny-ssh', priority: 100, destination_port_range: '22' }, method: 'PUT',
      path: `/subscriptions/${SUB}/resourceGroups/rg-net/providers/Microsoft.Network/networkSecurityGroups/nsg-web/securityRules/deny-ssh`,
      body: { properties: { priority: 100, direction: 'Inbound', access: 'Deny', protocol: 'Tcp', sourceAddressPrefix: '*', sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '22' } } },
    { template: 'get_user', inputs: { user_id: 'ops@example.com' }, method: 'GET', origin: 'https://graph.microsoft.com', path: '/v1.0/users/ops@example.com' },
    { template: 'add_group_member', inputs: { group_id: 'g1', member_id: 'u1' }, method: 'POST', origin: 'https://graph.microsoft.com', path: '/v1.0/groups/g1/members/$ref', body: { '@odata.id': 'https://graph.microsoft.com/v1.0/directoryObjects/u1' } },
    { template: 'remove_group_member', inputs: { group_id: 'g1', member_id: 'u1' }, method: 'DELETE', origin: 'https://graph.microsoft.com', path: '/v1.0/groups/g1/members/u1/$ref' },
  ]

  it.each(CASES)('$template → $method $path', async (c) => {
    const { call, result } = await run(c.template, c.inputs)
    expect(result.status, JSON.stringify(result.data)).toBeLessThan(400)
    const u = parsed(call.url)
    expect(call.method).toBe(c.method)
    expect(u.origin).toBe(c.origin ?? ARM)
    expect(u.path).toBe(c.path)
    if (c.query) expect(u.query).toEqual(c.query)
    if (c.body !== undefined) expect(JSON.parse(call.body ?? 'null')).toEqual(c.body)
    expect(call.headers.authorization).toBe('Bearer ***')
  })

  it('every template sends to an Azure host with the plane\'s token scope', async () => {
    const def = getConnectorDefinition('azure')!
    for (const t of def.referenceTemplates) {
      const inputs: Record<string, any> = {}
      for (const i of t.inputs) {
        if (!i.required) continue
        inputs[i.name] = i.type === 'number' ? 2 : i.type === 'boolean' ? true : i.type === 'object' ? { a: 'b' } : i.type === 'array' ? ['x'] : ['resource_id', 'role_assignment_id', 'source_disk_id'].includes(i.name) ? `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm` : 'value-1'
      }
      if (t.key === 'arm_request') Object.assign(inputs, { method: 'GET', path: `/subscriptions/${SUB}/resourcegroups`, api_version: '2021-04-01' })
      if (t.key === 'get_operation_status') inputs.operation_url = `${ARM}/subscriptions/${SUB}/providers/Microsoft.Compute/locations/eastus/operations/op1?api-version=2024-07-01`
      if (t.key === 'create_role_assignment') Object.assign(inputs, { scope: `/subscriptions/${SUB}`, principal_id: '99999999-0000-0000-0000-000000000009', role: 'acdd72a7-3385-48ef-bd42-f606fba81ae7' })
      if (t.key === 'query_log_analytics') inputs.workspace_id = 'ws1'
      if (t.inputs.some((i) => i.name === 'template')) inputs.template = { resources: [] }
      if (t.key.includes('secret') || t.pathTemplate.includes('/_kv/')) inputs.vault_name = 'kv-ops'
      const tokenScopes: string[] = []
      const { requests, result } = await run(t.key, inputs, (req) => {
        if (/\/providers\/Microsoft\.ContainerService\/.*\/agentPools\//.test(req.url) && req.method === 'GET') return json({ properties: { count: 1, enableAutoScaling: false } })
        if (/\/config\/appsettings\/list/.test(req.url)) return json({ properties: {} })
        if (/\/providers\/Microsoft\.Compute\?/.test(req.url)) return json({ resourceTypes: [{ resourceType: 'virtualMachines', apiVersions: ['2024-07-01'] }] })
        return json({ ok: true })
      })
      for (const r of requests) if (isTokenEndpoint(r.url)) tokenScopes.push(new URLSearchParams(r.body ?? '').get('scope') ?? '')
      expect(result.status, `${t.key}: ${JSON.stringify(result.data)}`).toBeLessThan(400)
      const call = providerCalls(requests)[0]
      const host = new URL(call.url).host
      expect(host, t.key).toMatch(/^(management\.azure\.com|[a-z0-9-]+\.vault\.azure\.net|graph\.microsoft\.com|api\.loganalytics\.io)$/)
      const expectedScope = host.endsWith('vault.azure.net') ? 'https://vault.azure.net/.default' : host === 'graph.microsoft.com' ? 'https://graph.microsoft.com/.default' : host === 'api.loganalytics.io' ? 'https://api.loganalytics.io/.default' : 'https://management.azure.com/.default'
      expect(tokenScopes, t.key).toContain(expectedScope)
    }
  }, 60_000)

  it('uses the sovereign cloud\'s sign-in and endpoints', async () => {
    const { requests } = await run('get_subscription', {}, () => json({ subscriptionId: SUB }), { config: { cloud: 'usgov' } })
    const token = requests.find((r) => isTokenEndpoint(r.url))!
    expect(token.url).toBe(`https://login.microsoftonline.us/${TENANT}/oauth2/v2.0/token`)
    const form = new URLSearchParams(token.body ?? '')
    expect(form.get('scope')).toBe('https://management.usgovcloudapi.net/.default')
    expect(form.get('client_id')).toBe(CLIENT)
    expect(form.get('grant_type')).toBe('client_credentials')
    expect(providerCalls(requests)[0].url.startsWith('https://management.usgovcloudapi.net/subscriptions/')).toBe(true)
    const kv = azureEndpoints({ cloud: 'china' })
    expect(azureScope(kv, 'keyvault')).toBe('https://vault.azure.cn/.default')
    expect(kv.authorityHost).toBe('login.chinacloudapi.cn')
  })

  it('reports an empty subscription or resource group instead of calling Azure', async () => {
    const { requests, result } = await run('get_subscription', {}, undefined, { config: { subscription_id: '' } })
    expect(result.status).toBe(400)
    expect(result.error_message).toMatch(/subscription_id .*is required/)
    expect(providerCalls(requests)).toHaveLength(0)
    expect(() => resolveAzureTarget(azureEndpoints({}), `/subscriptions/${SUB}/resourceGroups//providers/x`)).toThrow(/resource_group is required/)
    expect(() => resolveAzureTarget(azureEndpoints({}), '/_kv/a/secrets')).toThrow(/vault_name/)
  })

  it('looks up the latest stable api-version when a resource id call has none', async () => {
    const id = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Web/sites/web-1/slots/staging`
    const { requests, result } = await run('get_resource', { resource_id: id }, (req) => {
      if (req.url.includes('/providers/Microsoft.Web?')) return json({ namespace: 'Microsoft.Web', resourceTypes: [{ resourceType: 'sites', apiVersions: ['2024-04-01'] }, { resourceType: 'sites/slots', apiVersions: ['2024-11-01-preview', '2023-12-01', '2024-04-01', '2022-03-01'] }] })
      return json({ id, name: 'web-1/staging' })
    })
    expect(result.status).toBe(200)
    const [lookup, call] = providerCalls(requests)
    expect(parsed(lookup.url).path).toBe(`/subscriptions/${SUB}/providers/Microsoft.Web`)
    expect(parsed(call.url).query['api-version']).toBe('2024-04-01')
    expect(armResourceType(id)).toEqual({ subscription: SUB, namespace: 'Microsoft.Web', type: 'sites/slots' })
  })
})

// ─── Long-running operations ───

describe('azure long-running operations', () => {
  const ASYNC = `${ARM}/subscriptions/${SUB}/providers/Microsoft.Compute/locations/eastus/operations/op-1?api-version=2024-07-01`

  it('follows Azure-AsyncOperation until it succeeds, then returns the resource', async () => {
    let polls = 0
    const { requests, result } = await run('resize_vm', { resource_group: 'rg', vm_name: 'vm-1', vm_size: 'Standard_B2s' }, (req) => {
      if (req.method === 'PATCH') return json({ properties: { provisioningState: 'Updating' } }, 200, { 'azure-asyncoperation': ASYNC, 'retry-after': '5' })
      if (req.url === ASYNC) return json({ status: ++polls < 3 ? 'InProgress' : 'Succeeded' }, 200, { 'retry-after': '2' })
      return json({ name: 'vm-1', properties: { hardwareProfile: { vmSize: 'Standard_B2s' }, provisioningState: 'Succeeded' } })
    })
    expect(result.status).toBe(200)
    expect(result.data).toMatchObject({ status: 'Succeeded', done: true, operation_url: ASYNC, result: { name: 'vm-1' }, error: null })
    expect(polls).toBe(3)
    expect(providerCalls(requests).map((r) => r.method)).toEqual(['PATCH', 'GET', 'GET', 'GET', 'GET'])
  })

  it('returns InProgress with the operation URL when not waiting, and when the wait runs out', async () => {
    const respond = (req: RecordedRequest) => req.url === ASYNC ? json({ status: 'InProgress' }, 200, { 'retry-after': '10' }) : json(null, 202, { 'azure-asyncoperation': ASYNC, location: ASYNC })
    const quick = await run('start_vm', { resource_group: 'rg', vm_name: 'vm-1', wait_for_completion: false }, respond)
    expect(quick.result.status).toBe(202)
    expect(quick.result.data).toMatchObject({ status: 'InProgress', done: false, operation_url: ASYNC })
    expect(providerCalls(quick.requests)).toHaveLength(1)

    const timed = await run('start_vm', { resource_group: 'rg', vm_name: 'vm-1', wait_timeout_seconds: 30 }, respond)
    expect(timed.result.status).toBe(202)
    expect(timed.result.data).toMatchObject({ status: 'InProgress', done: false, operation_url: ASYNC })
    expect(providerCalls(timed.requests).length).toBeLessThanOrEqual(5)
  })

  it('polls a Location header and returns its final body (What-If changes, Run Command output)', async () => {
    const LOC = `${ARM}/subscriptions/${SUB}/providers/Microsoft.Resources/locations/eastus/operationResults/abc?api-version=2022-09-01`
    let n = 0
    const { result } = await run('what_if_deployment', { resource_group: 'rg', deployment_name: 'd1', template: { resources: [] } }, (req) => {
      if (req.method === 'POST') return json(null, 202, { location: LOC, 'retry-after': '1' })
      return ++n < 2 ? json(null, 202) : json({ status: 'Succeeded', changes: [{ changeType: 'Create', resourceId: '/x' }] })
    })
    expect(result.status).toBe(200)
    expect(result.data.status).toBe('Succeeded')
    expect(result.data.result.changes[0].changeType).toBe('Create')

    const RC_ASYNC = `${ARM}/subscriptions/${SUB}/providers/Microsoft.Compute/locations/eastus/operations/rc?api-version=2024-07-01`
    const rc = await run('run_command_vm', { resource_group: 'rg', vm_name: 'vm-1', script: ['uptime'] }, (req) => {
      if (req.method === 'POST') return json(null, 202, { 'azure-asyncoperation': RC_ASYNC, location: `${RC_ASYNC}&kind=location` })
      if (req.url === RC_ASYNC) return json({ status: 'Succeeded' })
      return json({ value: [{ code: 'ProvisioningState/succeeded', message: 'Enable succeeded: \n[stdout]\n up 3 days\n' }] })
    })
    expect(rc.result.data.output).toContain('up 3 days')
  })

  it('fails the step with Azure\'s error when the operation fails', async () => {
    const { result } = await run('delete_resource_group', { resource_group: 'rg-locked' }, (req) => {
      if (req.method === 'DELETE') return json(null, 202, { 'azure-asyncoperation': ASYNC })
      return json({ status: 'Failed', error: { code: 'ScopeLocked', message: 'The scope is locked.' } })
    })
    expect(result.status).toBe(500)
    expect(result.data).toMatchObject({ status: 'Failed', done: true, error: { code: 'ScopeLocked' } })
    expect(result.error_message).toContain('ScopeLocked')
  })

  it('get_operation_status checks once and refuses links to other hosts', async () => {
    const inProgress = await run('get_operation_status', { operation_url: ASYNC }, () => json({ status: 'InProgress' }))
    expect(inProgress.result.data).toMatchObject({ status: 'InProgress', done: false })
    const done = await run('get_operation_status', { operation_url: ASYNC }, () => json({ status: 'Succeeded', properties: { output: 1 } }))
    expect(done.result.data).toMatchObject({ status: 'Succeeded', done: true, result: { output: 1 } })
    const evil = await run('get_operation_status', { operation_url: 'https://evil.example.com/op' })
    expect(evil.result.status).toBe(400)
    expect(providerCalls(evil.requests)).toHaveLength(0)
  })
})

// ─── Paging ───

describe('azure paging', () => {
  const page = (n: number, next?: string) => json({ value: [{ id: `vm-${n}` }], ...(next ? { nextLink: next } : {}) })
  const NEXT = (n: number) => `${ARM}/subscriptions/${SUB}/providers/Microsoft.Compute/virtualMachines?api-version=2024-07-01&$skiptoken=${n}`

  it('returns one page with next_link, and follows it on request', async () => {
    const one = await run('list_virtual_machines', {}, () => page(1, NEXT(2)))
    expect(one.result.data).toEqual({ value: [{ id: 'vm-1' }], count: 1, next_link: NEXT(2), truncated: false })
    const two = await run('list_virtual_machines', { next_link: NEXT(2) }, () => page(2))
    expect(providerCalls(two.requests)[0].url).toBe(NEXT(2))
    expect(two.result.data.value).toEqual([{ id: 'vm-2' }])
  })

  it('all_pages follows links up to max_pages and says when it stopped early', async () => {
    const respond = (req: RecordedRequest) => {
      const n = Number(new URL(req.url).searchParams.get('$skiptoken') ?? '1')
      return page(n, NEXT(n + 1))
    }
    const { result, requests } = await run('list_virtual_machines', { all_pages: true, max_pages: 3 }, respond)
    expect(result.data.value.map((v: any) => v.id)).toEqual(['vm-1', 'vm-2', 'vm-3'])
    expect(result.data.truncated).toBe(true)
    expect(result.data.next_link).toBe(NEXT(4))
    expect(providerCalls(requests)).toHaveLength(3)
  })

  it('refuses continuation links to another host', async () => {
    const { result, requests } = await run('list_virtual_machines', { next_link: 'https://evil.example.com/steal' })
    expect(result.status).toBe(400)
    expect(providerCalls(requests)).toHaveLength(0)
    const viaAll = await run('list_virtual_machines', { all_pages: true }, (req) => req.url.startsWith(ARM) ? page(1, 'https://evil.example.com/next') : page(9))
    expect(viaAll.result.status).toBe(400)
  })

  it('pages Resource Graph with $skipToken', async () => {
    const bodies: any[] = []
    const { result } = await run('query_resource_graph', { query: 'Resources', all_pages: true }, (req) => {
      const body = JSON.parse(req.body ?? '{}')
      bodies.push(body)
      return body.options?.$skipToken ? json({ data: [{ n: 2 }], count: 1, totalRecords: 2 }) : json({ data: [{ n: 1 }], count: 1, totalRecords: 2, $skipToken: 'tok' })
    })
    expect(result.data).toMatchObject({ data: [{ n: 1 }, { n: 2 }], count: 2, total_records: 2, skip_token: null, truncated: false })
    expect(bodies[1].options.$skipToken).toBe('tok')
  })

  it('shapes Log Analytics and Cost Management tables as row objects', async () => {
    const la = await run('query_log_analytics', { workspace_id: 'ws', query: 'Heartbeat' }, () => json({ tables: [{ name: 'PrimaryResult', columns: [{ name: 'Computer', type: 'string' }, { name: 'n', type: 'long' }], rows: [['vm-1', 3]] }] }))
    expect(la.result.data).toMatchObject({ rows: [{ Computer: 'vm-1', n: 3 }], count: 1 })
    const cost = await run('query_costs', {}, () => json({ properties: { nextLink: null, columns: [{ name: 'Cost', type: 'Number' }, { name: 'ResourceGroupName', type: 'String' }, { name: 'Currency', type: 'String' }], rows: [[1234.56, 'rg-app', 'USD']] } }))
    expect(cost.result.data.rows).toEqual([{ Cost: 1234.56, ResourceGroupName: 'rg-app', Currency: 'USD' }])
  })
})

// ─── Errors, retries, auth ───

describe('azure errors and auth', () => {
  it('keeps Azure\'s code and adds a hint (missing role)', async () => {
    const { result } = await run('start_vm', { resource_group: 'rg', vm_name: 'vm-1' }, () => json({ error: { code: 'AuthorizationFailed', message: "The client 'x' does not have authorization to perform action 'Microsoft.Compute/virtualMachines/start/action'." } }, 403))
    expect(result.status).toBe(403)
    expect(result.data.error.code).toBe('AuthorizationFailed')
    expect(result.error_message).toMatch(/^AuthorizationFailed: The client/)
    expect(result.error_message).toMatch(/assign one/)
  })

  it('maps Key Vault inner codes and deployment details', () => {
    const kv = azureErrorInfo(403, { error: { code: 'Forbidden', message: 'Caller is not authorized', innererror: { code: 'ForbiddenByRbac' } } }, 'keyvault')
    expect(kv).toMatchObject({ code: 'Forbidden', innerCode: 'ForbiddenByRbac' })
    expect(kv.hint).toMatch(/Key Vault Secrets User/)
    const dep = azureErrorInfo(400, { error: { code: 'InvalidTemplateDeployment', message: 'See details.', details: [{ code: 'SkuNotAvailable', message: 'Standard_X is not available in eastus.' }] } })
    expect(dep.message).toContain('SkuNotAvailable: Standard_X is not available')
  })

  it('reports sign-in failures with the AADSTS code and never the secret', async () => {
    const { result } = await runConnectorTemplate({
      connector: 'azure', template: 'list_subscriptions', config: CONFIG, credentials: CREDS,
      respond: (req) => isTokenEndpoint(req.url) ? json({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided. Trace ID: abc' }, 401) : json({}),
    })
    expect(result.status).toBe(401)
    expect(result.data.error.code).toBe('AADSTS7000215')
    expect(result.error_message).toMatch(/secret Value/)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(azureTokenErrorInfo(new Error('Microsoft token request failed: AADSTS700016: Application not found')).hint).toMatch(/client ID/)
  })

  it('retries throttled calls and mints a new token after a 401', async () => {
    let calls = 0
    const throttled = await run('list_resource_groups', {}, () => (++calls === 1 ? json({ error: { code: 'TooManyRequests', message: 'slow down' } }, 429, { 'retry-after': '0' }) : json({ value: [] })))
    expect(throttled.result.status).toBe(200)
    expect(calls).toBe(2)

    let seen = 0
    const reauth = await run('list_resource_groups', {}, () => (++seen === 1 ? json({ error: { code: 'ExpiredAuthenticationToken', message: 'expired' } }, 401) : json({ value: [] })))
    expect(reauth.result.status).toBe(200)
    expect(reauth.requests.filter((r) => isTokenEndpoint(r.url))).toHaveLength(2)
  })

  it('does not retry a failed POST action on 5xx', async () => {
    let calls = 0
    const { result } = await run('restart_web_app', { resource_group: 'rg', app_name: 'web' }, () => { calls++; return json({ error: { code: 'InternalServerError', message: 'boom' } }, 503) })
    expect(result.status).toBe(503)
    expect(calls).toBe(1)
  })
})

// ─── Secrets ───

describe('azure secret handling', () => {
  it('returns Key Vault values as secret_value and masks them in the call log copy', async () => {
    const { result } = await run('get_secret', { vault_name: 'kv-ops', name: 'db-password' }, () => json({ value: 'hunter2', id: 'https://kv-ops.vault.azure.net/secrets/db-password/0123abcd', attributes: { enabled: true } }))
    expect(result.data).toMatchObject({ secret_value: 'hunter2', name: 'db-password', version: '0123abcd' })
    expect(result.data.value).toBeUndefined()
    expect((result.log as any)?.responseBodyForLog).toBeUndefined()

    const direct = await withFetch((req) => isTokenEndpoint(req) ? tokenResponse() : json({ value: 'hunter2', id: 'https://kv-ops.vault.azure.net/secrets/db-password/1' }), () =>
      executeAzureReference({ integrationConfig: { auth_config: { _executor: 'azure_arm', tenant_id: TENANT, client_id: CLIENT, client_secret: SECRET } }, method: 'GET', path: '/_kv/kv-ops/secrets/db-password/', body: '', values: {} }))
    expect(direct.logData).toMatchObject({ secret_value: '***' })
    expect(JSON.stringify(direct.logData)).not.toContain('hunter2')
  })

  it('masks app setting values in the call log copy', async () => {
    const direct = await withFetch((req) => isTokenEndpoint(req) ? tokenResponse() : json({ properties: { DB_PASSWORD: 'p', FEATURE: 'on' } }), () =>
      executeAzureReference({ integrationConfig: { auth_config: { tenant_id: TENANT, client_id: CLIENT, client_secret: SECRET, subscription_id: SUB } }, method: 'POST', path: `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Web/sites/w/config/appsettings/list?api-version=2023-12-01`, body: '', values: {} }))
    expect(direct.data.properties.DB_PASSWORD).toBe('p')
    expect(direct.logData).toEqual({ properties: { DB_PASSWORD: '***', FEATURE: '***' } })
  })
})

// ─── Multi-step operations ───

describe('azure multi-step operations', () => {
  it('update_app_settings merges into the current settings', async () => {
    const { requests, result } = await run('update_app_settings', { resource_group: 'rg', app_name: 'web', settings: { FEATURE_X: 'on' }, remove: ['OLD'] }, (req) => {
      if (req.url.includes('/appsettings/list')) return json({ properties: { KEEP: '1', OLD: 'x', FEATURE_X: 'off' } })
      return json({ properties: JSON.parse(req.body ?? '{}').properties })
    })
    const put = providerCalls(requests).find((r) => r.method === 'PUT')!
    expect(JSON.parse(put.body!)).toEqual({ properties: { KEEP: '1', FEATURE_X: 'on' } })
    expect(result.data).toEqual({ changed: ['FEATURE_X'], removed: ['OLD'], setting_names: ['KEEP', 'FEATURE_X'] })
  })

  it('scale_aks_node_pool sets the count, and refuses autoscaling pools', async () => {
    const { requests, result } = await run('scale_aks_node_pool', { resource_group: 'rg', cluster_name: 'aks', node_pool: 'np1', count: 5 }, (req) =>
      req.method === 'GET' ? json({ properties: { count: 2, vmSize: 'Standard_D2s_v5', provisioningState: 'Succeeded', enableAutoScaling: false } }) : json({ properties: { count: 5, provisioningState: 'Succeeded' } }))
    const put = providerCalls(requests).find((r) => r.method === 'PUT')!
    expect(JSON.parse(put.body!)).toEqual({ properties: { count: 5, vmSize: 'Standard_D2s_v5', enableAutoScaling: false } })
    expect(result.data.status).toBe('Succeeded')
    const auto = await run('scale_aks_node_pool', { resource_group: 'rg', cluster_name: 'aks', node_pool: 'np1', count: 5 }, () => json({ properties: { enableAutoScaling: true, minCount: 1, maxCount: 3 } }))
    expect(auto.result.status).toBe(409)
    expect(auto.result.error_message).toMatch(/autoscales/)
  })

  it('create_role_assignment resolves a role name and reports an existing assignment', async () => {
    const PRINCIPAL = '99999999-0000-0000-0000-000000000009'
    const ROLE_ID = `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/acdd72a7-3385-48ef-bd42-f606fba81ae7`
    const { requests, result } = await run('create_role_assignment', { scope: `/subscriptions/${SUB}/resourceGroups/rg`, role: 'Reader', principal_id: PRINCIPAL, principal_type: 'User' }, (req) => {
      if (req.method === 'GET') return json({ value: [{ id: ROLE_ID, properties: { roleName: 'Reader' } }] })
      return json({ id: 'ra-1', properties: JSON.parse(req.body ?? '{}').properties }, 201)
    })
    const [lookup, put] = providerCalls(requests)
    expect(parsed(lookup.url).query.$filter).toBe("roleName eq 'Reader'")
    expect(parsed(put.url).path).toMatch(new RegExp(`^/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Authorization/roleAssignments/[0-9a-f-]{36}$`))
    expect(JSON.parse(put.body!)).toEqual({ properties: { roleDefinitionId: ROLE_ID, principalId: PRINCIPAL, principalType: 'User' } })
    expect(result.data.already_existed).toBe(false)

    const exists = await run('create_role_assignment', { scope: `/subscriptions/${SUB}`, role: 'acdd72a7-3385-48ef-bd42-f606fba81ae7', principal_id: PRINCIPAL }, (req) => {
      if (req.method === 'PUT') return json({ error: { code: 'RoleAssignmentExists', message: 'exists' } }, 409)
      return json({ value: [{ id: 'ra-old', properties: { roleDefinitionId: ROLE_ID, scope: `/subscriptions/${SUB}`, principalId: PRINCIPAL } }] })
    })
    expect(exists.result.status).toBe(200)
    expect(exists.result.data).toMatchObject({ id: 'ra-old', already_existed: true })
  })

  it('arm_request calls any ARM path on the connector\'s endpoint only', async () => {
    const ok = await run('arm_request', { method: 'POST', path: `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Sql/servers/s1/databases/db/pause`, api_version: '2023-08-01', wait_for_completion: false }, () => json(null, 202, { location: `${ARM}/op/1` }))
    expect(parsed(providerCalls(ok.requests)[0].url)).toMatchObject({ origin: ARM, query: { 'api-version': '2023-08-01' } })
    expect(ok.result.data).toMatchObject({ status: 'InProgress', operation_url: `${ARM}/op/1` })
    for (const path of ['//evil.example.com/x', 'https://evil.example.com/subscriptions', '/subscriptions/../x', 'subscriptions']) {
      const bad = await run('arm_request', { method: 'GET', path, api_version: '2021-04-01' })
      expect(bad.result.status, path).toBe(400)
      expect(providerCalls(bad.requests), path).toHaveLength(0)
    }
  })
})

// ─── Certificates ───

/** A throwaway self-signed certificate built with node:crypto only (no key material is committed). */
function selfSignedPem(): { pem: string; der: Buffer; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const len = (n: number) => { if (n < 128) return Buffer.from([n]); const b: number[] = []; for (let x = n; x; x >>= 8) b.unshift(x & 255); return Buffer.from([0x80 | b.length, ...b]) }
  const tlv = (tag: number, ...parts: Buffer[]) => { const c = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(c.length), c]) }
  const seq = (...p: Buffer[]) => tlv(0x30, ...p)
  const algo = seq(tlv(0x06, Buffer.from('2a864886f70d01010b', 'hex')), tlv(0x05))
  const name = seq(tlv(0x31, seq(tlv(0x06, Buffer.from('550403', 'hex')), tlv(0x0c, Buffer.from('usertasks-test')))))
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.from([1])), algo, name,
    seq(tlv(0x17, Buffer.from('250101000000Z')), tlv(0x17, Buffer.from('350101000000Z'))), name, publicKey.export({ type: 'spki', format: 'der' }))
  const der = seq(tbs, algo, tlv(0x03, Buffer.concat([Buffer.from([0]), cryptoSign('sha256', tbs, privateKey)])))
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----`
  return { pem: `${privateKey.export({ type: 'pkcs8', format: 'pem' })}${certPem}\n`, der, publicKey }
}

describe('azure certificate credentials', () => {
  it('signs an RS256 client assertion with the certificate thumbprints', () => {
    const { pem, der, publicKey } = selfSignedPem()
    const tokenUrl = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`
    const jwt = buildMicrosoftClientAssertion({ clientId: CLIENT, tokenUrl, certificatePem: pem, now: 1_800_000_000_000 })
    const [h, p, s] = jwt.split('.')
    const header = JSON.parse(Buffer.from(h, 'base64url').toString())
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString())
    expect(header).toMatchObject({ alg: 'RS256', typ: 'JWT', x5t: createHash('sha1').update(der).digest('base64url'), 'x5t#S256': createHash('sha256').update(der).digest('base64url') })
    expect(payload).toMatchObject({ aud: tokenUrl, iss: CLIENT, sub: CLIENT, nbf: 1_800_000_000, exp: 1_800_000_600 })
    expect(cryptoVerify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true)
    expect(() => parseMicrosoftCertificate(pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]+$/, ''))).toThrow(/BEGIN CERTIFICATE/)
    expect(() => parseMicrosoftCertificate('garbage')).toThrow()
  })

  it('sends the assertion instead of a secret on the token request', async () => {
    const { pem } = selfSignedPem()
    const { requests, result } = await run('list_subscriptions', {}, () => json({ value: [] }), { credentials: { auth_method: 'certificate', client_secret: '', certificate_private_key: pem } })
    expect(result.status).toBe(200)
    const form = new URLSearchParams(requests.find((r) => isTokenEndpoint(r.url))!.body ?? '')
    expect(form.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
    expect(form.get('client_assertion')?.split('.')).toHaveLength(3)
    expect(form.get('client_secret')).toBeNull()
  })
})

// ─── Connection test ───

describe('azure connection test', () => {
  const integration = (extra: Record<string, any> = {}) => getConnectorDefinition('azure')!.buildIntegrationConfig({ ...CONFIG, ...extra }, CREDS)

  it('says which step failed', async () => {
    const ok = await withFetch((url) => isTokenEndpoint(url) ? tokenResponse() : json({ subscriptionId: SUB, displayName: 'Production', state: 'Enabled' }), () => probeAzure(integration()))
    expect(ok).toMatchObject({ ok: true })
    expect(ok.message).toContain('"Production" (Enabled)')

    const noRole = await withFetch((url) => isTokenEndpoint(url) ? tokenResponse() : json({ error: { code: 'AuthorizationFailed', message: 'no' } }, 403), () => probeAzure(integration()))
    expect(noRole.ok).toBe(false)
    expect(noRole.message).toMatch(/no role on subscription/)

    const badSecret = await withFetch((url) => isTokenEndpoint(url) ? json({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' }, 401) : json({}), () => probeAzure(integration()))
    expect(badSecret.message).toMatch(/^Sign-in failed \(AADSTS7000215\)/)

    const wrongCloud = await withFetch((url) => isTokenEndpoint(url) ? tokenResponse() : json({ error: { code: 'SubscriptionNotFound', message: 'not found' } }, 404), () => probeAzure(integration()))
    expect(wrongCloud.message).toMatch(/not found in Azure \(global\)/)

    const none = await withFetch((url) => isTokenEndpoint(url) ? tokenResponse() : json({ value: [] }), () => probeAzure(integration({ subscription_id: '' })))
    expect(none).toMatchObject({ ok: false })
    expect(none.message).toMatch(/no role on any subscription/)
  })
})

// ─── Pure helpers ───

describe('azure helpers', () => {
  it('prunes empty optional values but keeps arrays and explicit empties', () => {
    expect(pruneEmpty({ a: null, b: '', c: { d: null, e: 1 }, f: [null, 1], g: {}, h: false })).toEqual({ c: { e: 1 }, f: [null, 1], g: {}, h: false })
  })
  it('wraps plain deployment parameters', () => {
    expect(wrapDeploymentParameters({ a: 1, b: { value: 2 }, c: { reference: { keyVault: {} } }, d: { nested: true } })).toEqual({ a: { value: 1 }, b: { value: 2 }, c: { reference: { keyVault: {} } }, d: { value: { nested: true } } })
  })
})

/** Run fn with global fetch answering by URL (token endpoint included). */
async function withFetch<T>(respond: (url: string) => Response, fn: () => Promise<T>): Promise<T> {
  clearMintedTokenCache()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => respond(String(input instanceof Request ? input.url : input))))
  try { return await fn() } finally { vi.unstubAllGlobals() }
}
