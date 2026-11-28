import type { ReferenceRisk, ReferenceTemplate } from '../registry'

/**
 * The Azure connector's actions (reference templates), grouped for the docs.
 *
 * Path conventions understood by lib/connectors/azure/executor:
 *  - `/subscriptions/…`, `/providers/…`, `{{resource_id}}…`: Azure Resource
 *    Manager in the connector's cloud. A missing api-version on a resource
 *    id is resolved from the resource provider (latest stable version).
 *  - `/_kv/{{vault_name}}/…`: the Key Vault data plane (vault token scope).
 *  - `/_graph/…`: Microsoft Graph. `/_la/…`: the Log Analytics query API.
 *  - `/_internal/azure/<operation>`: multi-step operations run by the
 *    executor (merge app settings, scale a node pool, role assignments, the
 *    generic ARM call, operation status).
 *
 * Control inputs (`wait_for_completion`, `wait_timeout_seconds`, `all_pages`,
 * `max_pages`) are location 'body' and not placed by any template: the
 * executor reads them, nothing sends them to Azure.
 */

export const AZURE_API_VERSIONS = {
  resources: '2021-04-01',
  subscriptions: '2022-12-01',
  compute: '2024-07-01',
  disks: '2023-04-02',
  web: '2023-12-01',
  aks: '2024-05-01',
  storage: '2023-05-01',
  keyVaultManagement: '2023-07-01',
  keyVault: '7.4',
  authorization: '2022-04-01',
  deployments: '2022-09-01',
  metrics: '2021-05-01',
  metricAlerts: '2018-03-01',
  activityLog: '2015-04-01',
  alerts: '2019-03-01',
  costManagement: '2023-03-01',
  consumption: '2021-10-01',
  resourceGraph: '2021-03-01',
  network: '2023-09-01',
} as const

const V = AZURE_API_VERSIONS

type Input = ReferenceTemplate['inputs'][number]
type Output = ReferenceTemplate['outputs'][number]

// ─── Inputs ───

const str = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'string', required: false, description, ...extra })
const req = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'string', required: true, description, ...extra })
const num = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'number', required: false, description, ...extra })
const bool = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'boolean', required: false, description, ...extra })
const obj = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'object', required: false, description, ...extra })
const arr = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'array', required: false, description, ...extra })

const SUB = str('subscription_id', 'Subscription ID (the connector\'s default subscription when empty)')
const RG = req('resource_group', 'Resource group name')
const LOCATION = req('location', 'Azure region (e.g. eastus, westeurope)')
const TAGS = obj('tags', 'Tags as a JSON object, e.g. {"env":"prod","owner":"ops"}')
const RESOURCE_ID = req('resource_id', 'Full resource ID: /subscriptions/<id>/resourceGroups/<rg>/providers/<namespace>/<type>/<name>')

/** List paging inputs. */
const PAGING: Input[] = [
  str('next_link', 'next_link from the previous page (continues that listing)'),
  bool('all_pages', 'Follow next links and return every page (capped by max_pages and 10,000 items)', { location: 'body', defaultValue: 'false' }),
  num('max_pages', 'Most pages to fetch when all_pages is on (default 10, at most 50)', { location: 'body', defaultValue: '10' }),
]
const TOP = num('top', 'Items per page')

/** Long-running operation inputs. */
const LRO: Input[] = [
  bool('wait_for_completion', 'Wait until Azure finishes the operation (otherwise return the operation URL at once)', { location: 'body', defaultValue: 'true' }),
  num('wait_timeout_seconds', 'Longest wait in seconds (default 120, at most 600); a longer operation returns status InProgress and its operation_url', { location: 'body', defaultValue: '120' }),
]

// ─── Outputs ───

const LIST_OUT: Output[] = [{ name: 'value', type: 'array' }, { name: 'count', type: 'number' }, { name: 'next_link', type: 'string' }, { name: 'truncated', type: 'boolean' }]
const LRO_OUT: Output[] = [{ name: 'status', type: 'string' }, { name: 'done', type: 'boolean' }, { name: 'operation_url', type: 'string' }, { name: 'result', type: 'object' }, { name: 'error', type: 'object' }]
const RESOURCE_OUT: Output[] = [{ name: 'id', type: 'string' }, { name: 'name', type: 'string' }, { name: 'type', type: 'string' }, { name: 'location', type: 'string' }, { name: 'tags', type: 'object' }, { name: 'properties', type: 'object' }]

function t(
  key: string,
  name: string,
  description: string,
  risk: ReferenceRisk,
  method: string,
  pathTemplate: string,
  inputs: Input[],
  outputs: Output[],
  bodyTemplate?: string,
): ReferenceTemplate {
  return { key, name, description, risk, method, pathTemplate, inputs, outputs, ...(bodyTemplate !== undefined ? { bodyTemplate } : {}), ...(bodyTemplate !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}) }
}

const list = (key: string, name: string, description: string, path: string, inputs: Input[] = []) =>
  t(key, name, `${description} Pass next_link back for the next page, or set all_pages.`, 'read', 'GET', path, [...inputs, ...PAGING], LIST_OUT)

// ─── Paths ───

const SUB_PATH = '/subscriptions/{{subscription_id}}'
const RG_PATH = `${SUB_PATH}/resourceGroups/{{resource_group}}`
const VM = `${RG_PATH}/providers/Microsoft.Compute/virtualMachines/{{vm_name}}`
const VMSS = `${RG_PATH}/providers/Microsoft.Compute/virtualMachineScaleSets/{{scale_set_name}}`
const SITE = `${RG_PATH}/providers/Microsoft.Web/sites/{{app_name}}`
const AKS = `${RG_PATH}/providers/Microsoft.ContainerService/managedClusters/{{cluster_name}}`
const STORAGE = `${RG_PATH}/providers/Microsoft.Storage/storageAccounts/{{account_name}}`
const DEPLOY_RG = `${SUB_PATH}/resourcegroups/{{resource_group}}/providers/Microsoft.Resources/deployments/{{deployment_name}}`
const DEPLOY_SUB = `${SUB_PATH}/providers/Microsoft.Resources/deployments/{{deployment_name}}`
const NSG = `${RG_PATH}/providers/Microsoft.Network/networkSecurityGroups/{{nsg_name}}`
const KV = '/_kv/{{vault_name}}'

const VM_IN = [SUB, RG, req('vm_name', 'Virtual machine name')]
const VMSS_IN = [SUB, RG, req('scale_set_name', 'Scale set name')]
const SITE_IN = [SUB, RG, req('app_name', 'App Service or Function app name')]
const AKS_IN = [SUB, RG, req('cluster_name', 'AKS cluster name')]
const STORAGE_IN = [SUB, RG, req('account_name', 'Storage account name (3-24 lowercase letters and digits)')]
const DEPLOY_IN = [SUB, RG, req('deployment_name', 'Deployment name')]
const VAULT = req('vault_name', 'Key Vault name (the <name> in https://<name>.vault.azure.net)')
const DEPLOY_BODY_IN = [
  obj('template', 'ARM template (JSON object). Bicep: compile with `az bicep build` first. Use this or template_link'),
  obj('template_link', 'Template link instead of an inline template: {"uri":"https://…/azuredeploy.json"}'),
  obj('parameters', 'Parameters: {"name":{"value":…}} — plain values ({"name":"x"}) are wrapped for you', { defaultValue: '{}' }),
]

export interface AzureActionGroup {
  id: string
  title: string
  intro: string
  templates: ReferenceTemplate[]
}

export const AZURE_ACTION_GROUPS: AzureActionGroup[] = [
  {
    id: 'subscriptions',
    title: 'Subscriptions',
    intro: 'Subscriptions the service principal can see, and their regions.',
    templates: [
      list('list_subscriptions', 'List Subscriptions', 'List the subscriptions the service principal has a role on.', `/subscriptions?api-version=${V.subscriptions}`),
      t('get_subscription', 'Get Subscription', 'Get a subscription (display name, state, tenant).', 'read', 'GET', `${SUB_PATH}?api-version=${V.subscriptions}`, [SUB],
        [{ name: 'subscriptionId', type: 'string' }, { name: 'displayName', type: 'string' }, { name: 'state', type: 'string' }, { name: 'tenantId', type: 'string' }]),
      list('list_locations', 'List Locations', 'List the regions available to a subscription.', `${SUB_PATH}/locations?api-version=${V.subscriptions}`, [SUB]),
    ],
  },
  {
    id: 'resource-groups',
    title: 'Resource groups',
    intro: 'Create, read and delete resource groups.',
    templates: [
      list('list_resource_groups', 'List Resource Groups', 'List resource groups, optionally filtered (e.g. tagName eq \'env\' and tagValue eq \'prod\').', `${SUB_PATH}/resourcegroups?api-version=${V.resources}&$filter={{filter}}&$top={{top}}`,
        [SUB, str('filter', 'OData filter, e.g. tagName eq \'env\' and tagValue eq \'prod\''), TOP]),
      t('get_resource_group', 'Get Resource Group', 'Get a resource group (location, tags, provisioning state).', 'read', 'GET', `${SUB_PATH}/resourcegroups/{{resource_group}}?api-version=${V.resources}`, [SUB, RG], RESOURCE_OUT),
      t('create_or_update_resource_group', 'Create or Update Resource Group', 'Create a resource group, or update its tags. The tags given replace the group\'s tags.', 'write', 'PUT', `${SUB_PATH}/resourcegroups/{{resource_group}}?api-version=${V.resources}`,
        [SUB, RG, LOCATION, TAGS], RESOURCE_OUT, '{"location":"{{location}}","tags":{{tags}}}'),
      t('delete_resource_group', 'Delete Resource Group', 'Delete a resource group and EVERY resource in it. Cannot be undone.', 'destructive', 'DELETE', `${SUB_PATH}/resourcegroups/{{resource_group}}?api-version=${V.resources}`,
        [SUB, RG, ...LRO], LRO_OUT),
    ],
  },
  {
    id: 'resources',
    title: 'Resources (any type), tags and providers',
    intro: 'Generic actions on any resource by ID. api_version may be left empty: the latest stable version of the resource type is looked up for you.',
    templates: [
      list('list_resources', 'List Resources', 'List resources in a subscription, optionally filtered by type, tag or name.', `${SUB_PATH}/resources?api-version=${V.resources}&$filter={{filter}}&$expand={{expand}}&$top={{top}}`,
        [SUB, str('filter', 'OData filter, e.g. resourceType eq \'Microsoft.Compute/virtualMachines\' or tagName eq \'env\''), str('expand', 'Extra fields, e.g. createdTime,changedTime,provisioningState'), TOP]),
      list('list_resources_in_group', 'List Resources in Resource Group', 'List the resources in one resource group.', `${RG_PATH}/resources?api-version=${V.resources}&$filter={{filter}}&$top={{top}}`,
        [SUB, RG, str('filter', 'OData filter'), TOP]),
      t('get_resource', 'Get Resource by ID', 'Get any resource by its ID.', 'read', 'GET', '{{resource_id}}?api-version={{api_version}}',
        [RESOURCE_ID, str('api_version', 'API version (latest stable for the resource type when empty)')], RESOURCE_OUT),
      t('delete_resource', 'Delete Resource by ID', 'Delete any resource by its ID. Cannot be undone.', 'destructive', 'DELETE', '{{resource_id}}?api-version={{api_version}}',
        [RESOURCE_ID, str('api_version', 'API version (latest stable for the resource type when empty)'), ...LRO], LRO_OUT),
      t('get_tags', 'Get Tags', 'Get the tags of a subscription, resource group or resource.', 'read', 'GET', `{{resource_id}}/providers/Microsoft.Resources/tags/default?api-version=${V.resources}`,
        [req('resource_id', 'Scope: /subscriptions/<id>, a resource group ID or a resource ID')], [{ name: 'properties', type: 'object' }]),
      t('update_tags', 'Update Tags', 'Merge, replace or delete tags on a subscription, resource group or resource (no other property changes).', 'write', 'PATCH', `{{resource_id}}/providers/Microsoft.Resources/tags/default?api-version=${V.resources}`,
        [req('resource_id', 'Scope: /subscriptions/<id>, a resource group ID or a resource ID'), { ...TAGS, required: true }, str('operation', 'Merge (add or update), Replace (exactly these tags) or Delete (remove these tags)', { defaultValue: 'Merge' })],
        [{ name: 'properties', type: 'object' }], '{"operation":"{{operation}}","properties":{"tags":{{tags}}}}'),
      t('get_resource_provider', 'Get Resource Provider', 'Get a resource provider\'s registration state, resource types and API versions.', 'read', 'GET', `${SUB_PATH}/providers/{{namespace}}?api-version=${V.resources}`,
        [SUB, req('namespace', 'Provider namespace, e.g. Microsoft.ContainerService')], [{ name: 'namespace', type: 'string' }, { name: 'registrationState', type: 'string' }, { name: 'resourceTypes', type: 'array' }]),
      t('register_resource_provider', 'Register Resource Provider', 'Register a resource provider on the subscription (needed once before its resources can be created).', 'write', 'POST', `${SUB_PATH}/providers/{{namespace}}/register?api-version=${V.resources}`,
        [SUB, req('namespace', 'Provider namespace, e.g. Microsoft.ContainerService')], [{ name: 'namespace', type: 'string' }, { name: 'registrationState', type: 'string' }]),
    ],
  },
  {
    id: 'virtual-machines',
    title: 'Virtual machines',
    intro: 'Power operations, resize, run command, create and delete. Power operations are long-running: by default the action waits until Azure reports the result.',
    templates: [
      list('list_virtual_machines', 'List Virtual Machines', 'List the VMs in a subscription (status_only adds power state).', `${SUB_PATH}/providers/Microsoft.Compute/virtualMachines?api-version=${V.compute}&statusOnly={{status_only}}`,
        [SUB, bool('status_only', 'Return instance view (power state) instead of the full model')]),
      list('list_virtual_machines_in_group', 'List Virtual Machines in Resource Group', 'List the VMs in one resource group.', `${RG_PATH}/providers/Microsoft.Compute/virtualMachines?api-version=${V.compute}`, [SUB, RG]),
      t('get_virtual_machine', 'Get Virtual Machine', 'Get a VM, with its instance view (power state) by default.', 'read', 'GET', `${VM}?api-version=${V.compute}&$expand={{expand}}`,
        [...VM_IN, str('expand', 'instanceView (default) or userData', { defaultValue: 'instanceView' })], [...RESOURCE_OUT, { name: 'power_state', type: 'string' }]),
      t('get_vm_instance_view', 'Get VM Instance View', 'Get a VM\'s runtime status: power state, provisioning state, agent and disk status.', 'read', 'GET', `${VM}/instanceView?api-version=${V.compute}`,
        VM_IN, [{ name: 'power_state', type: 'string' }, { name: 'provisioning_state', type: 'string' }, { name: 'statuses', type: 'array' }, { name: 'vmAgent', type: 'object' }]),
      t('start_vm', 'Start VM', 'Start a stopped or deallocated VM.', 'write', 'POST', `${VM}/start?api-version=${V.compute}`, [...VM_IN, ...LRO], LRO_OUT),
      t('power_off_vm', 'Power Off VM', 'Stop a VM. It keeps its compute allocation and is still billed for compute; use Deallocate VM to stop billing.', 'write', 'POST', `${VM}/powerOff?api-version=${V.compute}&skipShutdown={{skip_shutdown}}`,
        [...VM_IN, bool('skip_shutdown', 'Skip the graceful OS shutdown'), ...LRO], LRO_OUT),
      t('deallocate_vm', 'Deallocate VM', 'Stop a VM and release its compute (no compute charges; a dynamic public IP is released).', 'write', 'POST', `${VM}/deallocate?api-version=${V.compute}&hibernate={{hibernate}}`,
        [...VM_IN, bool('hibernate', 'Hibernate instead (VMs with hibernation enabled)'), ...LRO], LRO_OUT),
      t('restart_vm', 'Restart VM', 'Restart a running VM.', 'write', 'POST', `${VM}/restart?api-version=${V.compute}`, [...VM_IN, ...LRO], LRO_OUT),
      t('resize_vm', 'Resize VM', 'Change a VM\'s size. Azure restarts the VM; some sizes need it deallocated first (List VM Sizes shows the sizes available).', 'write', 'PATCH', `${VM}?api-version=${V.compute}`,
        [...VM_IN, req('vm_size', 'New size, e.g. Standard_D4s_v5'), ...LRO], LRO_OUT, '{"properties":{"hardwareProfile":{"vmSize":"{{vm_size}}"}}}'),
      list('list_vm_sizes', 'List VM Sizes', 'List the sizes a VM can be resized to on its current hardware.', `${VM}/vmSizes?api-version=${V.compute}`, VM_IN),
      t('run_command_vm', 'Run Command on VM', 'Run a shell (Linux) or PowerShell (Windows) script on a VM through the VM agent and return its output.', 'destructive', 'POST', `${VM}/runCommand?api-version=${V.compute}`,
        [...VM_IN, str('command_id', 'RunShellScript (Linux) or RunPowerShellScript (Windows)', { defaultValue: 'RunShellScript' }), { ...arr('script', 'Script lines as a JSON array, or one string (split into lines)'), required: true },
          arr('parameters', 'Script parameters: [{"name":"x","value":"y"}]'), ...LRO],
        [...LRO_OUT, { name: 'output', type: 'string' }], '{"commandId":"{{command_id}}","script":{{script}},"parameters":{{parameters}}}'),
      t('create_or_update_vm', 'Create or Update VM', 'Create a VM, or update one, from a full virtual machine definition (the request body of the Virtual Machines - Create Or Update API).', 'write', 'PUT', `${VM}?api-version=${V.compute}`,
        [...VM_IN, { ...obj('vm', 'Virtual machine definition: {"location":…,"properties":{"hardwareProfile":…,"storageProfile":…,"osProfile":…,"networkProfile":…}}'), required: true }, ...LRO], LRO_OUT, '{{vm}}'),
      t('delete_vm', 'Delete VM', 'Delete a VM. Disks and NICs are deleted only when their deleteOption says so. Cannot be undone.', 'destructive', 'DELETE', `${VM}?api-version=${V.compute}&forceDeletion={{force_deletion}}`,
        [...VM_IN, bool('force_deletion', 'Force delete (skips graceful cleanup)'), ...LRO], LRO_OUT),
    ],
  },
  {
    id: 'scale-sets',
    title: 'VM scale sets',
    intro: 'Scale a scale set to a capacity and run power operations on all or some instances.',
    templates: [
      list('list_scale_sets', 'List Scale Sets', 'List the VM scale sets in a subscription.', `${SUB_PATH}/providers/Microsoft.Compute/virtualMachineScaleSets?api-version=${V.compute}`, [SUB]),
      t('get_scale_set', 'Get Scale Set', 'Get a VM scale set (SKU and capacity in sku).', 'read', 'GET', `${VMSS}?api-version=${V.compute}`, VMSS_IN, [...RESOURCE_OUT, { name: 'sku', type: 'object' }]),
      t('scale_scale_set', 'Scale Scale Set', 'Set the number of instances of a scale set.', 'write', 'PATCH', `${VMSS}?api-version=${V.compute}`,
        [...VMSS_IN, { ...num('capacity', 'Instance count'), required: true }, ...LRO], LRO_OUT, '{"sku":{"capacity":{{capacity}}}}'),
      t('start_scale_set', 'Start Scale Set Instances', 'Start all instances of a scale set, or the ones listed.', 'write', 'POST', `${VMSS}/start?api-version=${V.compute}`,
        [...VMSS_IN, arr('instance_ids', 'Instance IDs (all instances when empty)'), ...LRO], LRO_OUT, '{"instanceIds":{{instance_ids}}}'),
      t('power_off_scale_set', 'Power Off Scale Set Instances', 'Power off all instances of a scale set, or the ones listed (still billed; deallocate to stop billing).', 'write', 'POST', `${VMSS}/powerOff?api-version=${V.compute}`,
        [...VMSS_IN, arr('instance_ids', 'Instance IDs (all instances when empty)'), ...LRO], LRO_OUT, '{"instanceIds":{{instance_ids}}}'),
      t('deallocate_scale_set', 'Deallocate Scale Set Instances', 'Deallocate all instances of a scale set, or the ones listed.', 'write', 'POST', `${VMSS}/deallocate?api-version=${V.compute}`,
        [...VMSS_IN, arr('instance_ids', 'Instance IDs (all instances when empty)'), ...LRO], LRO_OUT, '{"instanceIds":{{instance_ids}}}'),
      t('restart_scale_set', 'Restart Scale Set Instances', 'Restart all instances of a scale set, or the ones listed.', 'write', 'POST', `${VMSS}/restart?api-version=${V.compute}`,
        [...VMSS_IN, arr('instance_ids', 'Instance IDs (all instances when empty)'), ...LRO], LRO_OUT, '{"instanceIds":{{instance_ids}}}'),
      list('list_scale_set_instances', 'List Scale Set Instances', 'List the VM instances of a scale set.', `${VMSS}/virtualMachines?api-version=${V.compute}`, VMSS_IN),
    ],
  },
  {
    id: 'disks',
    title: 'Disks and snapshots',
    intro: 'List managed disks and snapshots, and snapshot a disk before a risky change.',
    templates: [
      list('list_disks', 'List Disks', 'List the managed disks in a subscription.', `${SUB_PATH}/providers/Microsoft.Compute/disks?api-version=${V.disks}`, [SUB]),
      list('list_snapshots', 'List Snapshots', 'List the disk snapshots in a subscription.', `${SUB_PATH}/providers/Microsoft.Compute/snapshots?api-version=${V.disks}`, [SUB]),
      t('create_snapshot', 'Create Disk Snapshot', 'Snapshot a managed disk (incremental by default).', 'write', 'PUT', `${RG_PATH}/providers/Microsoft.Compute/snapshots/{{snapshot_name}}?api-version=${V.disks}`,
        [SUB, RG, req('snapshot_name', 'Snapshot name'), LOCATION, req('source_disk_id', 'Resource ID of the disk to snapshot'), bool('incremental', 'Incremental snapshot', { defaultValue: 'true' }), TAGS, ...LRO],
        LRO_OUT, '{"location":"{{location}}","tags":{{tags}},"properties":{"creationData":{"createOption":"Copy","sourceResourceId":"{{source_disk_id}}"},"incremental":{{incremental}}}}'),
    ],
  },
  {
    id: 'app-service',
    title: 'App Service and Function apps',
    intro: 'Restart, stop and start web and function apps, manage app settings and swap deployment slots.',
    templates: [
      list('list_web_apps', 'List Web and Function Apps', 'List the App Service and Function apps in a subscription (kind tells them apart).', `${SUB_PATH}/providers/Microsoft.Web/sites?api-version=${V.web}`, [SUB]),
      t('get_web_app', 'Get Web App', 'Get an App Service or Function app (state, host names, plan).', 'read', 'GET', `${SITE}?api-version=${V.web}`, SITE_IN, [...RESOURCE_OUT, { name: 'kind', type: 'string' }]),
      t('restart_web_app', 'Restart Web App', 'Restart an App Service or Function app.', 'write', 'POST', `${SITE}/restart?api-version=${V.web}&softRestart={{soft_restart}}&synchronous={{synchronous}}`,
        [...SITE_IN, bool('soft_restart', 'Soft restart (reload configuration without recycling the process)'), bool('synchronous', 'Return only when the restart has finished')], [{ name: 'success', type: 'boolean' }]),
      t('stop_web_app', 'Stop Web App', 'Stop an App Service or Function app.', 'write', 'POST', `${SITE}/stop?api-version=${V.web}`, SITE_IN, [{ name: 'success', type: 'boolean' }]),
      t('start_web_app', 'Start Web App', 'Start a stopped App Service or Function app.', 'write', 'POST', `${SITE}/start?api-version=${V.web}`, SITE_IN, [{ name: 'success', type: 'boolean' }]),
      t('list_app_settings', 'List App Settings', 'Read an app\'s application settings. Values often hold secrets: they are masked in call logs.', 'read', 'POST', `${SITE}/config/appsettings/list?api-version=${V.web}`,
        SITE_IN, [{ name: 'properties', type: 'object' }]),
      t('update_app_settings', 'Update App Settings', 'Add or change application settings (merged into the existing ones; the app restarts). remove deletes settings by name.', 'destructive', 'PUT', '/_internal/azure/update_app_settings',
        [...SITE_IN, { ...obj('settings', 'Settings to add or change: {"FEATURE_X":"on"}'), required: true }, arr('remove', 'Setting names to delete')], [{ name: 'changed', type: 'array' }, { name: 'removed', type: 'array' }, { name: 'setting_names', type: 'array' }]),
      list('list_slots', 'List Deployment Slots', 'List an app\'s deployment slots.', `${SITE}/slots?api-version=${V.web}`, SITE_IN),
      t('swap_slot', 'Swap Deployment Slot', 'Swap a deployment slot with production (or another slot).', 'write', 'POST', `${SITE}/slots/{{slot}}/slotsswap?api-version=${V.web}`,
        [...SITE_IN, req('slot', 'Source slot, e.g. staging'), str('target_slot', 'Target slot', { defaultValue: 'production' }), bool('preserve_vnet', 'Keep the virtual network integration', { defaultValue: 'true' }), ...LRO],
        LRO_OUT, '{"targetSlot":"{{target_slot}}","preserveVnet":{{preserve_vnet}}}'),
      list('list_functions', 'List Functions', 'List the functions in a Function app.', `${SITE}/functions?api-version=${V.web}`, SITE_IN),
    ],
  },
  {
    id: 'aks',
    title: 'Kubernetes (AKS)',
    intro: 'Start and stop clusters and scale node pools.',
    templates: [
      list('list_aks_clusters', 'List AKS Clusters', 'List the AKS clusters in a subscription.', `${SUB_PATH}/providers/Microsoft.ContainerService/managedClusters?api-version=${V.aks}`, [SUB]),
      t('get_aks_cluster', 'Get AKS Cluster', 'Get an AKS cluster (version, power state, node pools).', 'read', 'GET', `${AKS}?api-version=${V.aks}`, AKS_IN, RESOURCE_OUT),
      t('start_aks_cluster', 'Start AKS Cluster', 'Start a stopped AKS cluster.', 'write', 'POST', `${AKS}/start?api-version=${V.aks}`, [...AKS_IN, ...LRO], LRO_OUT),
      t('stop_aks_cluster', 'Stop AKS Cluster', 'Stop an AKS cluster (control plane and nodes; workloads stop).', 'write', 'POST', `${AKS}/stop?api-version=${V.aks}`, [...AKS_IN, ...LRO], LRO_OUT),
      list('list_aks_node_pools', 'List AKS Node Pools', 'List a cluster\'s node pools (count, VM size, autoscaling).', `${AKS}/agentPools?api-version=${V.aks}`, AKS_IN),
      t('scale_aks_node_pool', 'Scale AKS Node Pool', 'Set a node pool\'s node count (refused when the pool autoscales: change its min/max instead).', 'write', 'PUT', '/_internal/azure/scale_aks_node_pool',
        [...AKS_IN, req('node_pool', 'Node pool name'), { ...num('count', 'Node count'), required: true }, ...LRO], LRO_OUT),
    ],
  },
  {
    id: 'storage-accounts',
    title: 'Storage accounts',
    intro: 'Account-level management (Azure Blob Storage has its own connector for blobs).',
    templates: [
      list('list_storage_accounts', 'List Storage Accounts', 'List the storage accounts in a subscription.', `${SUB_PATH}/providers/Microsoft.Storage/storageAccounts?api-version=${V.storage}`, [SUB]),
      t('get_storage_account', 'Get Storage Account', 'Get a storage account (SKU, endpoints, network and security settings).', 'read', 'GET', `${STORAGE}?api-version=${V.storage}`, STORAGE_IN, [...RESOURCE_OUT, { name: 'sku', type: 'object' }, { name: 'kind', type: 'string' }]),
      t('create_storage_account', 'Create Storage Account', 'Create a storage account with secure defaults (TLS 1.2, HTTPS only, no anonymous blob access).', 'write', 'PUT', `${STORAGE}?api-version=${V.storage}`,
        [...STORAGE_IN, LOCATION, str('sku', 'SKU, e.g. Standard_LRS, Standard_ZRS, Standard_GRS', { defaultValue: 'Standard_LRS' }), str('kind', 'StorageV2 (default), BlockBlobStorage, FileStorage', { defaultValue: 'StorageV2' }), TAGS, ...LRO],
        LRO_OUT, '{"location":"{{location}}","sku":{"name":"{{sku}}"},"kind":"{{kind}}","tags":{{tags}},"properties":{"minimumTlsVersion":"TLS1_2","supportsHttpsTrafficOnly":true,"allowBlobPublicAccess":false}}'),
      t('update_storage_account', 'Update Storage Account', 'Change storage account properties or tags (only the fields given change).', 'write', 'PATCH', `${STORAGE}?api-version=${V.storage}`,
        [...STORAGE_IN, obj('properties', 'Properties to change, e.g. {"allowBlobPublicAccess":false,"minimumTlsVersion":"TLS1_2"}'), TAGS], RESOURCE_OUT, '{"properties":{{properties}},"tags":{{tags}}}'),
      t('delete_storage_account', 'Delete Storage Account', 'Delete a storage account and ALL of its data. Cannot be undone.', 'destructive', 'DELETE', `${STORAGE}?api-version=${V.storage}`, STORAGE_IN, [{ name: 'success', type: 'boolean' }]),
    ],
  },
  {
    id: 'key-vault',
    title: 'Key Vault secrets',
    intro: 'Secrets in a vault (data plane: the service principal needs Key Vault Secrets User to read, Key Vault Secrets Officer to change, or matching access policies). Secret values come back as secret_value, which run logs and call logs mask.',
    templates: [
      list('list_key_vaults', 'List Key Vaults', 'List the key vaults in a subscription.', `${SUB_PATH}/providers/Microsoft.KeyVault/vaults?api-version=${V.keyVaultManagement}&$top={{top}}`, [SUB, TOP]),
      list('list_secrets', 'List Secrets', 'List the secrets in a vault (names and attributes, never values).', `${KV}/secrets?api-version=${V.keyVault}&maxresults={{max_results}}`, [VAULT, num('max_results', 'Secrets per page (at most 25)')]),
      list('list_secret_versions', 'List Secret Versions', 'List the versions of a secret (attributes only).', `${KV}/secrets/{{name}}/versions?api-version=${V.keyVault}&maxresults={{max_results}}`,
        [VAULT, req('name', 'Secret name'), num('max_results', 'Versions per page (at most 25)')]),
      t('get_secret', 'Get Secret', 'Read a secret\'s value (latest version unless version is given). High risk: the value is returned to the caller.', 'destructive', 'GET', `${KV}/secrets/{{name}}/{{version}}?api-version=${V.keyVault}`,
        [VAULT, req('name', 'Secret name'), str('version', 'Version (latest when empty)')],
        [{ name: 'secret_value', type: 'string' }, { name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'id', type: 'string' }, { name: 'contentType', type: 'string' }, { name: 'attributes', type: 'object' }, { name: 'tags', type: 'object' }]),
      t('set_secret', 'Set Secret', 'Create a secret, or add a new version of it.', 'destructive', 'PUT', `${KV}/secrets/{{name}}?api-version=${V.keyVault}`,
        [VAULT, req('name', 'Secret name (letters, digits and dashes)'), req('secret_value', 'Secret value'), str('content_type', 'Content type hint, e.g. text/plain'), TAGS, bool('enabled', 'Enabled', { defaultValue: 'true' }), str('expires', 'Expiry (ISO 8601 date-time or Unix seconds)')],
        [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'id', type: 'string' }, { name: 'attributes', type: 'object' }],
        '{"value":"{{secret_value}}","contentType":"{{content_type}}","tags":{{tags}},"attributes":{"enabled":{{enabled}},"exp":"{{expires}}"}}'),
      t('update_secret_attributes', 'Update Secret Attributes', 'Enable or disable a secret version, or change its expiry, content type or tags (the value does not change).', 'destructive', 'PATCH', `${KV}/secrets/{{name}}/{{version}}?api-version=${V.keyVault}`,
        [VAULT, req('name', 'Secret name'), str('version', 'Version (latest when empty)'), bool('enabled', 'Enabled'), str('expires', 'Expiry (ISO 8601 date-time or Unix seconds)'), str('content_type', 'Content type'), TAGS],
        [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'attributes', type: 'object' }],
        '{"contentType":"{{content_type}}","tags":{{tags}},"attributes":{"enabled":{{enabled}},"exp":"{{expires}}"}}'),
      t('delete_secret', 'Delete Secret', 'Delete a secret (all versions). With soft delete on (the default) it can be recovered until purged.', 'destructive', 'DELETE', `${KV}/secrets/{{name}}?api-version=${V.keyVault}`,
        [VAULT, req('name', 'Secret name')], [{ name: 'name', type: 'string' }, { name: 'recoveryId', type: 'string' }, { name: 'scheduledPurgeDate', type: 'number' }]),
    ],
  },
  {
    id: 'access',
    title: 'Access control (RBAC)',
    intro: 'Role assignments at any scope. Creating and deleting assignments changes who can do what: both always need approval when an agent calls them.',
    templates: [
      list('list_role_assignments', 'List Role Assignments', 'List role assignments at a scope (filter e.g. atScope() or principalId eq \'<id>\').', `{{scope}}/providers/Microsoft.Authorization/roleAssignments?api-version=${V.authorization}&$filter={{filter}}`,
        [req('scope', 'Scope: /subscriptions/<id>, a resource group ID or a resource ID'), str('filter', 'OData filter: atScope(), principalId eq \'<object id>\', assignedTo(\'<object id>\')')]),
      list('list_role_definitions', 'List Role Definitions', 'List role definitions at a scope (filter e.g. roleName eq \'Reader\').', `{{scope}}/providers/Microsoft.Authorization/roleDefinitions?api-version=${V.authorization}&$filter={{filter}}`,
        [req('scope', 'Scope: /subscriptions/<id>, a resource group ID or a resource ID'), str('filter', 'OData filter, e.g. roleName eq \'Reader\' or type eq \'BuiltInRole\'')]),
      t('create_role_assignment', 'Create Role Assignment', 'Assign a role (by name, e.g. Reader, or role definition ID) to a user, group or service principal at a scope.', 'destructive', 'PUT', '/_internal/azure/create_role_assignment',
        [req('scope', 'Scope: /subscriptions/<id>, a resource group ID or a resource ID'), req('role', 'Role name (e.g. Reader, Contributor) or role definition ID / GUID'), req('principal_id', 'Object ID of the user, group or service principal'),
          str('principal_type', 'User, Group or ServicePrincipal (recommended: avoids replication-delay errors for new principals)'), str('description', 'Why the assignment exists')],
        [{ name: 'id', type: 'string' }, { name: 'name', type: 'string' }, { name: 'properties', type: 'object' }, { name: 'already_existed', type: 'boolean' }]),
      t('delete_role_assignment', 'Delete Role Assignment', 'Delete a role assignment by its ID.', 'destructive', 'DELETE', `{{role_assignment_id}}?api-version=${V.authorization}`,
        [req('role_assignment_id', 'Role assignment ID: <scope>/providers/Microsoft.Authorization/roleAssignments/<guid>')], [{ name: 'id', type: 'string' }, { name: 'properties', type: 'object' }]),
    ],
  },
  {
    id: 'deployments',
    title: 'ARM template deployments',
    intro: 'Deploy ARM templates at resource group or subscription scope, preview them with what-if (a dry run that changes nothing), validate, follow and cancel them.',
    templates: [
      t('deploy_template', 'Deploy Template (Resource Group)', 'Deploy an ARM template to a resource group. Incremental mode adds and updates; Complete mode also DELETES resources not in the template. Run What-If first.', 'destructive', 'PUT', `${DEPLOY_RG}?api-version=${V.deployments}`,
        [...DEPLOY_IN, ...DEPLOY_BODY_IN, str('mode', 'Incremental (default) or Complete', { defaultValue: 'Incremental' }), ...LRO], LRO_OUT,
        '{"properties":{"mode":"{{mode}}","template":{{template}},"templateLink":{{template_link}},"parameters":{{parameters}}}}'),
      t('what_if_deployment', 'What-If Deployment (Resource Group)', 'Preview the changes a resource group deployment would make (create, modify, delete) without changing anything.', 'read', 'POST', `${DEPLOY_RG}/whatIf?api-version=${V.deployments}`,
        [...DEPLOY_IN, ...DEPLOY_BODY_IN, str('mode', 'Incremental (default) or Complete', { defaultValue: 'Incremental' }), str('result_format', 'FullResourcePayloads (default) or ResourceIdOnly', { defaultValue: 'FullResourcePayloads' }), ...LRO], LRO_OUT,
        '{"properties":{"mode":"{{mode}}","template":{{template}},"templateLink":{{template_link}},"parameters":{{parameters}},"whatIfSettings":{"resultFormat":"{{result_format}}"}}}'),
      t('validate_deployment', 'Validate Deployment (Resource Group)', 'Check that a template and parameters would be accepted, without deploying.', 'read', 'POST', `${DEPLOY_RG}/validate?api-version=${V.deployments}`,
        [...DEPLOY_IN, ...DEPLOY_BODY_IN, str('mode', 'Incremental (default) or Complete', { defaultValue: 'Incremental' }), ...LRO], LRO_OUT,
        '{"properties":{"mode":"{{mode}}","template":{{template}},"templateLink":{{template_link}},"parameters":{{parameters}}}}'),
      t('get_deployment', 'Get Deployment', 'Get a resource group deployment\'s state, outputs and error.', 'read', 'GET', `${DEPLOY_RG}?api-version=${V.deployments}`, DEPLOY_IN, [{ name: 'id', type: 'string' }, { name: 'name', type: 'string' }, { name: 'properties', type: 'object' }]),
      list('list_deployments', 'List Deployments', 'List a resource group\'s deployments (filter e.g. provisioningState eq \'Failed\').', `${SUB_PATH}/resourcegroups/{{resource_group}}/providers/Microsoft.Resources/deployments?api-version=${V.deployments}&$filter={{filter}}&$top={{top}}`,
        [SUB, RG, str('filter', 'OData filter, e.g. provisioningState eq \'Failed\''), TOP]),
      list('list_deployment_operations', 'List Deployment Operations', 'List the per-resource operations of a deployment (find which resource failed and why).', `${DEPLOY_RG}/operations?api-version=${V.deployments}`, DEPLOY_IN),
      t('cancel_deployment', 'Cancel Deployment', 'Cancel a running resource group deployment (resources already deployed stay).', 'write', 'POST', `${DEPLOY_RG}/cancel?api-version=${V.deployments}`, DEPLOY_IN, [{ name: 'success', type: 'boolean' }]),
      t('deploy_subscription_template', 'Deploy Template (Subscription)', 'Deploy an ARM template at subscription scope (resource groups, policies, role assignments).', 'destructive', 'PUT', `${DEPLOY_SUB}?api-version=${V.deployments}`,
        [SUB, req('deployment_name', 'Deployment name'), LOCATION, ...DEPLOY_BODY_IN, ...LRO], LRO_OUT,
        '{"location":"{{location}}","properties":{"mode":"Incremental","template":{{template}},"templateLink":{{template_link}},"parameters":{{parameters}}}}'),
      t('what_if_subscription_deployment', 'What-If Deployment (Subscription)', 'Preview the changes a subscription-scope deployment would make, without changing anything.', 'read', 'POST', `${DEPLOY_SUB}/whatIf?api-version=${V.deployments}`,
        [SUB, req('deployment_name', 'Deployment name'), LOCATION, ...DEPLOY_BODY_IN, ...LRO], LRO_OUT,
        '{"location":"{{location}}","properties":{"mode":"Incremental","template":{{template}},"templateLink":{{template_link}},"parameters":{{parameters}}}}'),
    ],
  },
  {
    id: 'monitor',
    title: 'Azure Monitor',
    intro: 'Metrics, fired alerts, metric alert rules and the activity log (who changed what).',
    templates: [
      list('list_metric_definitions', 'List Metric Definitions', 'List the metrics a resource emits (names, units, aggregations).', `{{resource_id}}/providers/Microsoft.Insights/metricDefinitions?api-version=${V.metrics}`, [RESOURCE_ID]),
      t('get_metrics', 'Get Metrics', 'Read metric values of a resource, e.g. Percentage CPU over the last hour.', 'read', 'GET',
        `{{resource_id}}/providers/Microsoft.Insights/metrics?api-version=${V.metrics}&metricnames={{metric_names}}&timespan={{timespan}}&interval={{interval}}&aggregation={{aggregation}}&$filter={{filter}}&top={{top}}`,
        [RESOURCE_ID, req('metric_names', 'Comma-separated metric names, e.g. Percentage CPU'), str('timespan', 'ISO 8601 interval, e.g. PT1H or 2026-11-01T00:00:00Z/2026-11-02T00:00:00Z', { defaultValue: 'PT1H' }),
          str('interval', 'Grain, e.g. PT1M, PT5M, PT1H', { defaultValue: 'PT5M' }), str('aggregation', 'Average, Maximum, Minimum, Total, Count', { defaultValue: 'Average' }), str('filter', 'Dimension filter'), TOP],
        [{ name: 'value', type: 'array' }, { name: 'timespan', type: 'string' }, { name: 'interval', type: 'string' }]),
      list('list_alerts', 'List Fired Alerts', 'List fired alerts (Alerts Management), newest first.',
        `${SUB_PATH}/providers/Microsoft.AlertsManagement/alerts?api-version=${V.alerts}&alertState={{alert_state}}&monitorCondition={{monitor_condition}}&severity={{severity}}&targetResourceGroup={{resource_group}}&timeRange={{time_range}}&pageCount={{top}}`,
        [SUB, str('alert_state', 'New, Acknowledged or Closed'), str('monitor_condition', 'Fired or Resolved'), str('severity', 'Sev0 … Sev4'), str('resource_group', 'Only alerts on this resource group'),
          str('time_range', '1h, 1d, 7d or 30d', { defaultValue: '1d' }), TOP]),
      t('change_alert_state', 'Change Alert State', 'Acknowledge or close a fired alert.', 'write', 'POST', `${SUB_PATH}/providers/Microsoft.AlertsManagement/alerts/{{alert_id}}/changestate?api-version=${V.alerts}&newState={{new_state}}`,
        [SUB, req('alert_id', 'Alert ID (the GUID at the end of the alert\'s id)'), req('new_state', 'New, Acknowledged or Closed')], [{ name: 'id', type: 'string' }, { name: 'properties', type: 'object' }]),
      list('list_metric_alert_rules', 'List Metric Alert Rules', 'List the metric alert rules in a subscription.', `${SUB_PATH}/providers/Microsoft.Insights/metricAlerts?api-version=${V.metricAlerts}`, [SUB]),
      t('set_metric_alert_rule_enabled', 'Enable or Disable Metric Alert Rule', 'Turn a metric alert rule on or off (e.g. during maintenance).', 'write', 'PATCH', `${RG_PATH}/providers/Microsoft.Insights/metricAlerts/{{rule_name}}?api-version=${V.metricAlerts}`,
        [SUB, RG, req('rule_name', 'Alert rule name'), { ...bool('enabled', 'Enabled'), required: true }], RESOURCE_OUT, '{"properties":{"enabled":{{enabled}}}}'),
      list('list_activity_log', 'List Activity Log', 'List activity log events (who did what, when) in a time window.', `${SUB_PATH}/providers/Microsoft.Insights/eventtypes/management/values?api-version=${V.activityLog}&$filter={{filter}}&$select={{select}}`,
        [SUB, req('filter', 'OData filter with a time window, e.g. eventTimestamp ge \'2026-11-27T00:00:00Z\' and eventTimestamp le \'2026-11-28T00:00:00Z\' and resourceGroupName eq \'rg-app\''),
          str('select', 'Fields, e.g. eventTimestamp,caller,operationName,status,resourceId')]),
    ],
  },
  {
    id: 'logs-and-queries',
    title: 'Log Analytics, Resource Graph and Cost Management',
    intro: 'Query logs with KQL, inventory resources across subscriptions with Resource Graph, and report costs (amounts in the billing currency, e.g. USD).',
    templates: [
      t('query_log_analytics', 'Query Log Analytics', 'Run a KQL query against a Log Analytics workspace. Returns rows as objects.', 'read', 'POST', '/_la/v1/workspaces/{{workspace_id}}/query',
        [req('workspace_id', 'Workspace ID (the GUID on the workspace overview page)'), req('query', 'KQL query, e.g. AzureActivity | where Level == "Error" | take 50'), str('timespan', 'ISO 8601 duration or interval, e.g. PT24H', { defaultValue: 'PT24H' })],
        [{ name: 'rows', type: 'array' }, { name: 'columns', type: 'array' }, { name: 'count', type: 'number' }, { name: 'tables', type: 'array' }], '{"query":"{{query}}","timespan":"{{timespan}}"}'),
      t('query_resource_graph', 'Query Resource Graph', 'Query resources across subscriptions with Resource Graph (KQL), e.g. every VM without an owner tag.', 'read', 'POST', `/providers/Microsoft.ResourceGraph/resources?api-version=${V.resourceGraph}`,
        [req('query', 'Resource Graph query, e.g. Resources | where type =~ \'microsoft.compute/virtualmachines\' | project name, location, tags'), arr('subscriptions', 'Subscription IDs (the connector default when empty)'),
          arr('management_groups', 'Management group IDs (instead of subscriptions)'), num('top', 'Rows per page (at most 1000)', { defaultValue: '100' }), str('skip_token', 'skip_token from the previous page'),
          bool('all_pages', 'Fetch every page (capped by max_pages and 10,000 rows)', { location: 'body', defaultValue: 'false' }), num('max_pages', 'Most pages when all_pages is on (default 10, at most 50)', { location: 'body', defaultValue: '10' })],
        [{ name: 'data', type: 'array' }, { name: 'count', type: 'number' }, { name: 'total_records', type: 'number' }, { name: 'skip_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
        '{"subscriptions":{{subscriptions}},"managementGroups":{{management_groups}},"query":"{{query}}","options":{"$top":{{top}},"$skipToken":"{{skip_token}}","resultFormat":"objectArray"}}'),
      t('query_costs', 'Query Costs', 'Cost Management query for a subscription: actual or amortized cost by day or month, grouped by e.g. ResourceGroupName or ServiceName. Returns rows as objects.', 'read', 'POST', `${SUB_PATH}/providers/Microsoft.CostManagement/query?api-version=${V.costManagement}`,
        [SUB, str('type', 'ActualCost, AmortizedCost or Usage', { defaultValue: 'ActualCost' }), str('timeframe', 'MonthToDate, BillingMonthToDate, TheLastMonth, WeekToDate or Custom', { defaultValue: 'MonthToDate' }),
          obj('time_period', 'For Custom: {"from":"2026-11-01T00:00:00Z","to":"2026-11-27T23:59:59Z"}'), str('granularity', 'None (totals) or Daily', { defaultValue: 'None' }),
          arr('grouping', 'Grouping, e.g. [{"type":"Dimension","name":"ResourceGroupName"}] (at most 2)', { defaultValue: '[]' }), obj('filter', 'Filter expression, e.g. {"dimensions":{"name":"ResourceGroupName","operator":"In","values":["rg-app"]}}'),
          str('next_link', 'next_link from the previous page')],
        [{ name: 'rows', type: 'array' }, { name: 'columns', type: 'array' }, { name: 'count', type: 'number' }, { name: 'next_link', type: 'string' }],
        '{"type":"{{type}}","timeframe":"{{timeframe}}","timePeriod":{{time_period}},"dataset":{"granularity":"{{granularity}}","aggregation":{"totalCost":{"name":"Cost","function":"Sum"}},"grouping":{{grouping}},"filter":{{filter}}}}'),
      list('list_budgets', 'List Budgets', 'List a subscription\'s budgets with current spend and forecast.', `${SUB_PATH}/providers/Microsoft.Consumption/budgets?api-version=${V.consumption}`, [SUB]),
    ],
  },
  {
    id: 'network',
    title: 'Network security groups',
    intro: 'Open or close ports, block an address: security rules change who can reach what, so the write actions always need approval for agents.',
    templates: [
      list('list_network_security_groups', 'List Network Security Groups', 'List the network security groups in a subscription, with their rules.', `${SUB_PATH}/providers/Microsoft.Network/networkSecurityGroups?api-version=${V.network}`, [SUB]),
      t('create_or_update_nsg_rule', 'Create or Update NSG Rule', 'Create or replace a security rule in a network security group.', 'destructive', 'PUT', `${NSG}/securityRules/{{rule_name}}?api-version=${V.network}`,
        [SUB, RG, req('nsg_name', 'Network security group name'), req('rule_name', 'Rule name'), { ...num('priority', 'Priority 100-4096 (lower runs first)'), required: true },
          str('direction', 'Inbound or Outbound', { defaultValue: 'Inbound' }), str('access', 'Allow or Deny', { defaultValue: 'Deny' }), str('protocol', 'Tcp, Udp, Icmp or *', { defaultValue: 'Tcp' }),
          str('source_address_prefix', 'Source CIDR, IP, service tag or *', { defaultValue: '*' }), str('source_port_range', 'Source ports', { defaultValue: '*' }),
          str('destination_address_prefix', 'Destination CIDR, IP, service tag or *', { defaultValue: '*' }), req('destination_port_range', 'Destination port or range, e.g. 22 or 8000-8100'), str('description', 'Why the rule exists'), ...LRO],
        LRO_OUT, '{"properties":{"priority":{{priority}},"direction":"{{direction}}","access":"{{access}}","protocol":"{{protocol}}","sourceAddressPrefix":"{{source_address_prefix}}","sourcePortRange":"{{source_port_range}}","destinationAddressPrefix":"{{destination_address_prefix}}","destinationPortRange":"{{destination_port_range}}","description":"{{description}}"}}'),
      t('delete_nsg_rule', 'Delete NSG Rule', 'Delete a security rule from a network security group.', 'destructive', 'DELETE', `${NSG}/securityRules/{{rule_name}}?api-version=${V.network}`,
        [SUB, RG, req('nsg_name', 'Network security group name'), req('rule_name', 'Rule name'), ...LRO], LRO_OUT),
    ],
  },
  {
    id: 'entra',
    title: 'Microsoft Entra ID (users and groups)',
    intro: 'Basic directory lookups and group membership through Microsoft Graph (no other UserTasks connector covers these). Needs Graph application permissions: User.Read.All, GroupMember.Read.All, and GroupMember.ReadWrite.All to change membership.',
    templates: [
      list('list_users', 'List Users', 'List directory users (filter e.g. startswith(displayName,\'A\')).', '/_graph/v1.0/users?$select={{select}}&$filter={{filter}}&$top={{top}}',
        [str('select', 'Fields', { defaultValue: 'id,displayName,userPrincipalName,mail,accountEnabled' }), str('filter', 'OData filter'), TOP]),
      t('get_user', 'Get User', 'Get a user by object ID or user principal name.', 'read', 'GET', '/_graph/v1.0/users/{{user_id}}?$select={{select}}',
        [req('user_id', 'Object ID or user principal name'), str('select', 'Fields', { defaultValue: 'id,displayName,userPrincipalName,mail,accountEnabled,jobTitle,department' })],
        [{ name: 'id', type: 'string' }, { name: 'displayName', type: 'string' }, { name: 'userPrincipalName', type: 'string' }, { name: 'mail', type: 'string' }, { name: 'accountEnabled', type: 'boolean' }]),
      list('list_groups', 'List Groups', 'List directory groups (filter e.g. displayName eq \'Ops\').', '/_graph/v1.0/groups?$select={{select}}&$filter={{filter}}&$top={{top}}',
        [str('select', 'Fields', { defaultValue: 'id,displayName,mail,securityEnabled,groupTypes' }), str('filter', 'OData filter'), TOP]),
      list('list_group_members', 'List Group Members', 'List the direct members of a group.', '/_graph/v1.0/groups/{{group_id}}/members?$select={{select}}&$top={{top}}',
        [req('group_id', 'Group object ID'), str('select', 'Fields', { defaultValue: 'id,displayName,userPrincipalName,mail' }), TOP]),
      t('add_group_member', 'Add Group Member', 'Add a user, group or service principal to a group (grants whatever the group grants).', 'destructive', 'POST', '/_graph/v1.0/groups/{{group_id}}/members/$ref',
        [req('group_id', 'Group object ID'), req('member_id', 'Object ID of the user, group or service principal to add')], [{ name: 'success', type: 'boolean' }], '{"member_id":"{{member_id}}"}'),
      t('remove_group_member', 'Remove Group Member', 'Remove a member from a group.', 'destructive', 'DELETE', '/_graph/v1.0/groups/{{group_id}}/members/{{member_id}}/$ref',
        [req('group_id', 'Group object ID'), req('member_id', 'Object ID of the member to remove')], [{ name: 'success', type: 'boolean' }]),
    ],
  },
  {
    id: 'generic',
    title: 'Any ARM API and operation status',
    intro: 'The escape hatch for everything else, and a status check for long-running operations started without waiting.',
    templates: [
      t('arm_request', 'Call Any ARM API', 'Call any Azure Resource Manager API in the connector\'s cloud: method, path and api-version. High risk: it can change or delete anything the service principal may.', 'destructive', 'POST', '/_internal/azure/arm_request',
        [req('method', 'GET, PUT, PATCH, POST or DELETE', { defaultValue: 'GET' }), req('path', 'Path from /subscriptions/… or /providers/… (a full https://management… URL is accepted)'),
          str('api_version', 'api-version (required unless the path has one)'), obj('body', 'JSON request body'), obj('query', 'Extra query parameters: {"$filter":"…"}'),
          bool('all_pages', 'For a list: follow next links (capped by max_pages and 10,000 items)', { location: 'body', defaultValue: 'false' }), num('max_pages', 'Most pages when all_pages is on (default 10, at most 50)', { location: 'body', defaultValue: '10' }), ...LRO],
        [{ name: 'status', type: 'string' }, { name: 'result', type: 'object' }, { name: 'value', type: 'array' }, { name: 'next_link', type: 'string' }, { name: 'operation_url', type: 'string' }]),
      t('get_operation_status', 'Get Operation Status', 'Check a long-running operation by the operation_url an action returned (status InProgress, Succeeded, Failed or Canceled, and the result once done).', 'read', 'GET', '/_internal/azure/operation_status',
        [req('operation_url', 'operation_url from an earlier action')], LRO_OUT),
    ],
  },
]

export const AZURE_REFERENCE_TEMPLATES: ReferenceTemplate[] = AZURE_ACTION_GROUPS.flatMap((group) => group.templates)
