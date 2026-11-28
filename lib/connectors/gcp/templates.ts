import type { ReferenceRisk, ReferenceTemplate } from '../registry'

/**
 * Google Cloud management actions (the gcp connector's reference templates),
 * in groups for the docs page. Executed by lib/connectors/gcp/executor:
 * REST templates against the service's base URL, or /_gcp/<op> multi-step
 * actions (lib/connectors/gcp/ops).
 *
 * Conventions:
 *  - project_id, region and zone default to the connector's settings.
 *  - List actions: page_size / page_token, nextPageToken out; all_pages
 *    follows the token (max_pages, default 10, hard cap 50 pages / 5000 items).
 *  - Actions that start a long-running operation return a normalised
 *    operation (done, status, operation_url …); wait_for_completion polls it
 *    (wait_timeout_seconds, default 60, max 600). Get operation reads one later.
 *  - risk: 'read' | 'write' | 'destructive' (deletes, IAM / access changes,
 *    secret reads and writes): agents ask a person before a destructive call.
 */

type Input = ReferenceTemplate['inputs'][number]
type Output = ReferenceTemplate['outputs'][number]

export interface GcpTemplateGroup {
  id: string
  title: string
  /** The API(s) to enable for this group. */
  apis: string[]
  templates: ReferenceTemplate[]
}

const s = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'string', required: false, description, ...extra })
const req = (name: string, description: string, extra: Partial<Input> = {}): Input => s(name, description, { required: true, ...extra })
const num = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'number', required: false, description, ...extra })
const bool = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'boolean', required: false, description, ...extra })
const obj = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'object', required: false, description, ...extra })
const arr = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'array', required: false, description, ...extra })
const o = (name: string, type = 'string'): Output => ({ name, type })

const PROJECT = s('project_id', "Project ID (default: the connector's project)")
const ZONE = s('zone', "Zone, e.g. us-central1-a (default: the connector's zone)")
const REGION = s('region', "Region, e.g. us-central1 (default: the connector's region)")
const PAGE: Input[] = [
  num('page_size', 'Items per page (provider default when empty)'),
  s('page_token', 'nextPageToken from the previous page'),
  bool('all_pages', 'Follow nextPageToken and return every page merged (max_pages, hard cap 50 pages / 5000 items)'),
  num('max_pages', 'With all_pages: most pages to read (default 10, max 50)'),
]
const WAIT: Input[] = [
  bool('wait_for_completion', 'Poll the long-running operation until it finishes (bounded by wait_timeout_seconds)', { defaultValue: 'false' }),
  num('wait_timeout_seconds', 'Longest wait for the operation, in seconds (default 60, max 600); on timeout the result has timed_out: true and status 202', { defaultValue: '60' }),
]
const DRY_RUN = bool('dry_run', 'Validate or preview only: nothing is changed', { defaultValue: 'false' })
const COMPUTE_FILTER = s('filter', 'Filter expression, e.g. status = RUNNING or labels.env = prod')

/** Normalised operation (lib/connectors/gcp/lro). */
const OP_OUT: Output[] = [
  o('done', 'boolean'), o('status'), o('operation_url'), o('operation_name'), o('target'),
  o('error', 'object'), o('response', 'object'), o('operation', 'object'), o('timed_out', 'boolean'),
]
const listOut = (key: string): Output[] => [o(key, 'array'), o('nextPageToken'), o('pages', 'number'), o('truncated', 'boolean')]

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' }

function t(def: Omit<ReferenceTemplate, 'headers'> & { risk: ReferenceRisk; headers?: Record<string, string> }): ReferenceTemplate {
  return { headers: JSON_HEADERS, ...def }
}

// ─── Identity, projects and IAM policy ───────────────────────────────────

const CRM = 'https://cloudresourcemanager.googleapis.com'

const projects: ReferenceTemplate[] = [
  t({
    key: 'get_identity', name: 'Get Identity', risk: 'read', method: 'GET', pathTemplate: '/_gcp/whoami',
    description: 'Who the connector acts as (service account, impersonated account) and whether it can read the default project. Use it to check the connection.',
    inputs: [],
    outputs: [o('service_account'), o('impersonated_service_account'), o('effective_identity'), o('project_id'), o('universe_domain'), o('project', 'object')],
  }),
  t({
    key: 'search_projects', name: 'Search Projects', risk: 'read', method: 'GET', baseUrl: CRM,
    pathTemplate: '/v3/projects:search?query={{query}}&pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Projects the connector can see. query uses Resource Manager syntax, e.g. labels.env:prod or parent:folders/123.',
    inputs: [s('query', 'Search query (empty = every visible project)'), ...PAGE],
    outputs: listOut('projects'),
  }),
  t({
    key: 'get_project', name: 'Get Project', risk: 'read', method: 'GET', baseUrl: CRM,
    pathTemplate: '/v3/projects/{{project_id}}',
    description: 'A project: number (name), ID, display name, state, parent and labels.',
    inputs: [PROJECT],
    outputs: [o('name'), o('projectId'), o('displayName'), o('state'), o('parent'), o('labels', 'object'), o('etag')],
  }),
  t({
    key: 'update_project_labels', name: 'Update Project Labels', risk: 'write', method: 'PATCH', baseUrl: CRM,
    pathTemplate: '/v3/projects/{{project_id}}?updateMask=labels', bodyTemplate: '{"labels": {{labels_json}}}',
    description: 'Replace the project\'s labels with labels_json (read them with Get Project first to keep existing ones). Returns an operation.',
    inputs: [PROJECT, obj('labels_json', 'All labels the project should have, e.g. {"env":"prod","cost-center":"cc-42"}', { required: true }), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'get_project_iam_policy', name: 'Get Project IAM Policy', risk: 'read', method: 'POST', baseUrl: CRM,
    pathTemplate: '/v3/projects/{{project_id}}:getIamPolicy', bodyTemplate: '{"options": {"requestedPolicyVersion": 3}}',
    description: 'The project\'s IAM policy (bindings of roles to members, with conditions) and its etag.',
    inputs: [PROJECT],
    outputs: [o('version', 'number'), o('bindings', 'array'), o('etag'), o('auditConfigs', 'array')],
  }),
  t({
    key: 'set_project_iam_policy', name: 'Set Project IAM Policy', risk: 'destructive', method: 'POST', baseUrl: CRM,
    pathTemplate: '/v3/projects/{{project_id}}:setIamPolicy', bodyTemplate: '{"policy": {{policy_json}}}',
    description: 'Replace the whole project IAM policy. policy_json must carry the etag from Get Project IAM Policy; a concurrent change makes Google refuse it (409 ABORTED). Prefer Add or Remove IAM Binding for single changes.',
    inputs: [PROJECT, obj('policy_json', 'The complete policy: {"bindings": [...], "etag": "...", "version": 3}', { required: true })],
    outputs: [o('version', 'number'), o('bindings', 'array'), o('etag')],
  }),
  t({
    key: 'modify_project_iam_binding', name: 'Add or Remove IAM Binding', risk: 'destructive', method: 'POST', pathTemplate: '/_gcp/iam_modify_binding',
    description: 'Grant or revoke one role for one member on the project: reads the policy, changes the binding and writes it back with its etag (retried on a concurrent change). dry_run shows the bindings before and after without writing. Public members (allUsers) need allow_public.',
    inputs: [
      PROJECT,
      req('action', 'add or remove', { defaultValue: 'add' }),
      req('role', 'Role, e.g. roles/storage.objectViewer or projects/my-project/roles/customRole'),
      req('member', 'Principal, e.g. user:ada@example.com, group:ops@example.com, serviceAccount:bot@my-project.iam.gserviceaccount.com'),
      obj('condition_json', 'Optional IAM condition: {"title": "...", "expression": "request.time < timestamp(\\"2027-01-01T00:00:00Z\\")"}'),
      bool('allow_public', 'Allow allUsers / allAuthenticatedUsers', { defaultValue: 'false' }),
      DRY_RUN,
    ],
    outputs: [o('action'), o('role'), o('member'), o('changed', 'boolean'), o('applied', 'boolean'), o('dry_run', 'boolean'), o('etag'), o('bindings_before', 'array'), o('bindings_after', 'array')],
  }),
  t({
    key: 'test_project_permissions', name: 'Test Project Permissions', risk: 'read', method: 'POST', baseUrl: CRM,
    pathTemplate: '/v3/projects/{{project_id}}:testIamPermissions', bodyTemplate: '{"permissions": {{permissions}}}',
    description: 'Which of the given permissions the connector has on the project (e.g. before a workflow runs).',
    inputs: [PROJECT, arr('permissions', 'Permissions, e.g. ["compute.instances.stop", "run.services.update"]', { required: true })],
    outputs: [o('permissions', 'array')],
  }),
]

// ─── Service Usage (APIs) ────────────────────────────────────────────────

const SU = 'https://serviceusage.googleapis.com'

const serviceUsage: ReferenceTemplate[] = [
  t({
    key: 'list_enabled_services', name: 'List Enabled APIs', risk: 'read', method: 'GET', baseUrl: SU,
    pathTemplate: '/v1/projects/{{project_id}}/services?filter=state:ENABLED&pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'APIs enabled in the project.',
    inputs: [PROJECT, ...PAGE],
    outputs: listOut('services'),
  }),
  t({
    key: 'enable_service', name: 'Enable API', risk: 'write', method: 'POST', baseUrl: SU,
    pathTemplate: '/v1/projects/{{project_id}}/services/{{service_name}}:enable',
    description: 'Enable an API in the project, e.g. run.googleapis.com. Returns an operation.',
    inputs: [PROJECT, req('service_name', 'API, e.g. compute.googleapis.com'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'disable_service', name: 'Disable API', risk: 'destructive', method: 'POST', baseUrl: SU,
    pathTemplate: '/v1/projects/{{project_id}}/services/{{service_name}}:disable', bodyTemplate: '{"disableDependentServices": {{disable_dependent_services}}}',
    description: 'Disable an API in the project. Resources that depend on it stop working.',
    inputs: [PROJECT, req('service_name', 'API, e.g. compute.googleapis.com'), bool('disable_dependent_services', 'Also disable APIs that depend on it', { defaultValue: 'false' }), ...WAIT],
    outputs: OP_OUT,
  }),
]

// ─── Compute Engine ──────────────────────────────────────────────────────

const GCE = 'https://compute.googleapis.com'
const GCE_P = '/compute/v1/projects/{{project_id}}'
const INSTANCE = req('instance', 'Instance name')
const INSTANCE_OUT: Output[] = [o('name'), o('id'), o('status'), o('machineType'), o('zone'), o('networkInterfaces', 'array'), o('disks', 'array'), o('labels', 'object'), o('labelFingerprint'), o('selfLink'), o('creationTimestamp')]
const computePaging = (path: string) => `${path}?filter={{filter}}&maxResults={{page_size}}&pageToken={{page_token}}&orderBy={{order_by}}`
const instanceAction = (key: string, name: string, verb: string, description: string, extraPath = '', extraInputs: Input[] = []): ReferenceTemplate => t({
  key, name, risk: 'write', method: 'POST', baseUrl: GCE,
  pathTemplate: `${GCE_P}/zones/{{zone}}/instances/{{instance}}/${verb}${extraPath}`,
  description, inputs: [PROJECT, ZONE, INSTANCE, ...extraInputs, ...WAIT], outputs: OP_OUT,
})

const compute: ReferenceTemplate[] = [
  t({
    key: 'list_zones', name: 'List Zones', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: computePaging(`${GCE_P}/zones`),
    description: 'Compute Engine zones and their status.',
    inputs: [PROJECT, COMPUTE_FILTER, s('order_by', 'Sort order, e.g. name'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'list_instances', name: 'List VM Instances', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: computePaging(`${GCE_P}/zones/{{zone}}/instances`),
    description: 'VM instances in a zone. filter examples: status = RUNNING, labels.env = prod, name = web-*.',
    inputs: [PROJECT, ZONE, COMPUTE_FILTER, s('order_by', 'Sort order: name or creationTimestamp desc'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'list_instances_all_zones', name: 'List VM Instances (All Zones)', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: `${GCE_P}/aggregated/instances?filter={{filter}}&maxResults={{page_size}}&pageToken={{page_token}}&returnPartialSuccess=true`,
    description: 'VM instances in every zone: items is a map of "zones/<zone>" → { instances: [...] }.',
    inputs: [PROJECT, COMPUTE_FILTER, ...PAGE],
    outputs: [o('items', 'object'), o('nextPageToken'), o('unreachables', 'array'), o('pages', 'number'), o('truncated', 'boolean')],
  }),
  t({
    key: 'get_instance', name: 'Get VM Instance', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/instances/{{instance}}`,
    description: 'One VM instance: status (RUNNING, TERMINATED …), machine type, disks, network interfaces, labels.',
    inputs: [PROJECT, ZONE, INSTANCE],
    outputs: INSTANCE_OUT,
  }),
  instanceAction('start_instance', 'Start VM Instance', 'start', 'Start a stopped (TERMINATED) instance.'),
  instanceAction('stop_instance', 'Stop VM Instance', 'stop', 'Stop an instance (it keeps its disks; you stop paying for vCPU and memory).', '?discardLocalSsd={{discard_local_ssd}}', [bool('discard_local_ssd', 'Discard local SSD data (required by Google for instances with local SSDs)')]),
  instanceAction('reset_instance', 'Reset VM Instance', 'reset', 'Hard-reset an instance (like pressing the reset button; unsaved memory is lost).'),
  instanceAction('suspend_instance', 'Suspend VM Instance', 'suspend', 'Suspend an instance (memory is saved to disk).'),
  instanceAction('resume_instance', 'Resume VM Instance', 'resume', 'Resume a suspended instance.'),
  t({
    key: 'delete_instance', name: 'Delete VM Instance', risk: 'destructive', method: 'DELETE', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/instances/{{instance}}`,
    description: 'Delete an instance. Boot and data disks marked auto-delete are deleted with it.',
    inputs: [PROJECT, ZONE, INSTANCE, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'create_instance', name: 'Create VM Instance', risk: 'write', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/instances?sourceInstanceTemplate={{source_instance_template}}`, bodyTemplate: '{{instance_json}}',
    description: 'Create an instance from an Instance resource (or from an instance template plus {"name": "..."}).',
    inputs: [
      PROJECT, ZONE,
      obj('instance_json', 'Instance resource, e.g. {"name":"web-1","machineType":"zones/us-central1-a/machineTypes/e2-small","disks":[{"boot":true,"autoDelete":true,"initializeParams":{"sourceImage":"projects/debian-cloud/global/images/family/debian-12"}}],"networkInterfaces":[{"network":"global/networks/default"}]}', { required: true }),
      s('source_instance_template', 'Optional instance template, e.g. global/instanceTemplates/web'),
      ...WAIT,
    ],
    outputs: OP_OUT,
  }),
  t({
    key: 'set_machine_type', name: 'Change Machine Type', risk: 'write', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/instances/{{instance}}/setMachineType`, bodyTemplate: '{"machineType": "zones/{{zone}}/machineTypes/{{machine_type}}"}',
    description: 'Resize an instance to another machine type. The instance must be stopped (stop, change, start).',
    inputs: [PROJECT, ZONE, INSTANCE, req('machine_type', 'Machine type, e.g. e2-standard-4 or n2-highmem-8'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'set_instance_labels', name: 'Set VM Instance Labels', risk: 'write', method: 'POST', pathTemplate: '/_gcp/compute_set_labels',
    description: 'Add, change or remove labels on an instance (reads the label fingerprint for you). dry_run shows the labels before and after.',
    inputs: [PROJECT, ZONE, INSTANCE, obj('labels_json', 'Labels to add or change, e.g. {"env":"prod"}'), s('remove_labels', 'Comma-separated label keys to remove'), DRY_RUN, ...WAIT],
    outputs: [...OP_OUT, o('labels_before', 'object'), o('labels_after', 'object')],
  }),
  t({
    key: 'get_serial_port_output', name: 'Get Serial Port Output', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/instances/{{instance}}/serialPort?port={{port}}&start={{start}}`,
    description: 'Console output of an instance (boot logs) for troubleshooting.',
    inputs: [PROJECT, ZONE, INSTANCE, num('port', 'Serial port 1-4 (default 1)'), num('start', 'Byte offset to start from (next from the previous call)')],
    outputs: [o('contents'), o('start'), o('next')],
  }),
  t({
    key: 'list_disks', name: 'List Disks', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: computePaging(`${GCE_P}/zones/{{zone}}/disks`),
    description: 'Persistent disks in a zone (size, type, status, users).',
    inputs: [PROJECT, ZONE, COMPUTE_FILTER, s('order_by', 'Sort order'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'resize_disk', name: 'Resize Disk', risk: 'write', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/disks/{{disk}}/resize`, bodyTemplate: '{"sizeGb": "{{size_gb}}"}',
    description: 'Grow a persistent disk (disks can only grow). Resize the file system inside the VM afterwards.',
    inputs: [PROJECT, ZONE, req('disk', 'Disk name'), { name: 'size_gb', type: 'number', required: true, description: 'New size in GB (larger than the current size)' }, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'create_disk_snapshot', name: 'Create Disk Snapshot', risk: 'write', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/disks/{{disk}}/createSnapshot`, bodyTemplate: '{"name": "{{snapshot_name}}", "description": {{description}}, "labels": {{labels_json}}}',
    description: 'Snapshot a persistent disk (e.g. before a change).',
    inputs: [PROJECT, ZONE, req('disk', 'Disk name'), req('snapshot_name', 'Snapshot name (lowercase letters, digits, hyphens)'), s('description', 'Description'), obj('labels_json', 'Labels, e.g. {"reason":"pre-upgrade"}'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'delete_disk', name: 'Delete Disk', risk: 'destructive', method: 'DELETE', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/disks/{{disk}}`,
    description: 'Delete a persistent disk (it must not be attached). Its data is gone unless snapshotted.',
    inputs: [PROJECT, ZONE, req('disk', 'Disk name'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'list_snapshots', name: 'List Snapshots', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: computePaging(`${GCE_P}/global/snapshots`),
    description: 'Disk snapshots in the project.',
    inputs: [PROJECT, COMPUTE_FILTER, s('order_by', 'Sort order'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'delete_snapshot', name: 'Delete Snapshot', risk: 'destructive', method: 'DELETE', baseUrl: GCE,
    pathTemplate: `${GCE_P}/global/snapshots/{{snapshot}}`,
    description: 'Delete a disk snapshot.',
    inputs: [PROJECT, req('snapshot', 'Snapshot name'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'list_instance_groups', name: 'List Managed Instance Groups', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: computePaging(`${GCE_P}/zones/{{zone}}/instanceGroupManagers`),
    description: 'Zonal managed instance groups (target size, template, status).',
    inputs: [PROJECT, ZONE, COMPUTE_FILTER, s('order_by', 'Sort order'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'resize_instance_group', name: 'Resize Managed Instance Group', risk: 'write', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/zones/{{zone}}/instanceGroupManagers/{{group}}/resize?size={{size}}`,
    description: 'Set the target size of a zonal managed instance group (scale out or in).',
    inputs: [PROJECT, ZONE, req('group', 'Instance group manager name'), { name: 'size', type: 'number', required: true, description: 'New target size (0 or more)' }, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'resize_regional_instance_group', name: 'Resize Regional Instance Group', risk: 'write', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/regions/{{region}}/instanceGroupManagers/{{group}}/resize?size={{size}}`,
    description: 'Set the target size of a regional managed instance group.',
    inputs: [PROJECT, REGION, req('group', 'Instance group manager name'), { name: 'size', type: 'number', required: true, description: 'New target size (0 or more)' }, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'list_firewalls', name: 'List Firewall Rules', risk: 'read', method: 'GET', baseUrl: GCE,
    pathTemplate: computePaging(`${GCE_P}/global/firewalls`),
    description: 'VPC firewall rules (direction, source ranges, allowed ports, target tags).',
    inputs: [PROJECT, COMPUTE_FILTER, s('order_by', 'Sort order'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'create_firewall', name: 'Create Firewall Rule', risk: 'destructive', method: 'POST', baseUrl: GCE,
    pathTemplate: `${GCE_P}/global/firewalls`, bodyTemplate: '{{firewall_json}}',
    description: 'Create a VPC firewall rule (opens or closes network access).',
    inputs: [PROJECT, obj('firewall_json', 'Firewall resource, e.g. {"name":"allow-https","network":"global/networks/default","direction":"INGRESS","allowed":[{"IPProtocol":"tcp","ports":["443"]}],"sourceRanges":["203.0.113.0/24"],"targetTags":["web"]}', { required: true }), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'delete_firewall', name: 'Delete Firewall Rule', risk: 'destructive', method: 'DELETE', baseUrl: GCE,
    pathTemplate: `${GCE_P}/global/firewalls/{{firewall}}`,
    description: 'Delete a VPC firewall rule.',
    inputs: [PROJECT, req('firewall', 'Firewall rule name'), ...WAIT],
    outputs: OP_OUT,
  }),
]

// ─── Cloud Run ───────────────────────────────────────────────────────────

const RUN = 'https://run.googleapis.com'
const RUN_P = '/v2/projects/{{project_id}}/locations/{{region}}'
const RUN_SERVICE = req('service', 'Cloud Run service name')

const cloudRun: ReferenceTemplate[] = [
  t({
    key: 'list_run_services', name: 'List Cloud Run Services', risk: 'read', method: 'GET', baseUrl: RUN,
    pathTemplate: `${RUN_P}/services?pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Cloud Run services in a region (region "-" lists every region).',
    inputs: [PROJECT, REGION, ...PAGE],
    outputs: listOut('services'),
  }),
  t({
    key: 'get_run_service', name: 'Get Cloud Run Service', risk: 'read', method: 'GET', baseUrl: RUN,
    pathTemplate: `${RUN_P}/services/{{service}}`,
    description: 'A Cloud Run service: URL, latest revisions, traffic split, template (image, env, scaling) and conditions.',
    inputs: [PROJECT, REGION, RUN_SERVICE],
    outputs: [o('name'), o('uri'), o('latestReadyRevision'), o('latestCreatedRevision'), o('traffic', 'array'), o('trafficStatuses', 'array'), o('template', 'object'), o('terminalCondition', 'object'), o('etag')],
  }),
  t({
    key: 'deploy_run_service', name: 'Deploy Cloud Run Revision', risk: 'write', method: 'PATCH', pathTemplate: '/_gcp/run_deploy',
    description: 'Deploy a new revision of an existing service: a new container image and/or environment variables (other settings kept). dry_run validates without deploying.',
    inputs: [
      PROJECT, REGION, RUN_SERVICE,
      s('image', 'Container image, e.g. us-docker.pkg.dev/my-project/app/web:1.4.2'),
      obj('env_json', 'Environment variables to set (null removes one), e.g. {"FEATURE_X":"on"}'),
      s('container_name', 'Container to change (default: the first)'),
      s('revision_suffix', 'Revision name suffix (default: generated)'),
      DRY_RUN, ...WAIT,
    ],
    outputs: OP_OUT,
  }),
  t({
    key: 'update_run_traffic', name: 'Update Cloud Run Traffic', risk: 'write', method: 'PATCH', pathTemplate: '/_gcp/run_update_traffic',
    description: 'Send traffic to the latest revision, to one revision (roll back), or split it with traffic_json. Percentages must add up to 100. dry_run validates only.',
    inputs: [
      PROJECT, REGION, RUN_SERVICE,
      s('revision', 'Send 100% to this revision (empty = latest)'),
      arr('traffic_json', 'Split, e.g. [{"type":"TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION","revision":"web-00012-abc","percent":90},{"type":"TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST","percent":10}]'),
      DRY_RUN, ...WAIT,
    ],
    outputs: OP_OUT,
  }),
  t({
    key: 'delete_run_service', name: 'Delete Cloud Run Service', risk: 'destructive', method: 'DELETE', baseUrl: RUN,
    pathTemplate: `${RUN_P}/services/{{service}}?validateOnly={{dry_run}}`,
    description: 'Delete a Cloud Run service and all its revisions. dry_run validates only.',
    inputs: [PROJECT, REGION, RUN_SERVICE, DRY_RUN, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'list_run_revisions', name: 'List Cloud Run Revisions', risk: 'read', method: 'GET', baseUrl: RUN,
    pathTemplate: `${RUN_P}/services/{{service}}/revisions?pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Revisions of a service (newest first), e.g. to pick one to roll back to.',
    inputs: [PROJECT, REGION, RUN_SERVICE, ...PAGE],
    outputs: listOut('revisions'),
  }),
  t({
    key: 'list_run_jobs', name: 'List Cloud Run Jobs', risk: 'read', method: 'GET', baseUrl: RUN,
    pathTemplate: `${RUN_P}/jobs?pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Cloud Run jobs in a region.',
    inputs: [PROJECT, REGION, ...PAGE],
    outputs: listOut('jobs'),
  }),
  t({
    key: 'run_job', name: 'Run Cloud Run Job', risk: 'write', method: 'POST', baseUrl: RUN,
    pathTemplate: `${RUN_P}/jobs/{{job}}:run`, bodyTemplate: '{"overrides": {{overrides_json}}}',
    description: 'Start an execution of a Cloud Run job. Optional overrides (args, env, task count, timeout). Returns an operation; with wait_for_completion the response is the finished execution.',
    inputs: [PROJECT, REGION, req('job', 'Job name'), obj('overrides_json', 'Overrides, e.g. {"containerOverrides":[{"args":["--date","2026-11-28"]}],"taskCount":1}'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'list_job_executions', name: 'List Job Executions', risk: 'read', method: 'GET', baseUrl: RUN,
    pathTemplate: `${RUN_P}/jobs/{{job}}/executions?pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Executions of a Cloud Run job, with succeeded / failed task counts.',
    inputs: [PROJECT, REGION, req('job', 'Job name'), ...PAGE],
    outputs: listOut('executions'),
  }),
]

// ─── Cloud Functions (2nd gen API) ───────────────────────────────────────

const GCF = 'https://cloudfunctions.googleapis.com'
const GCF_P = '/v2/projects/{{project_id}}/locations/{{region}}'

const functions: ReferenceTemplate[] = [
  t({
    key: 'list_functions', name: 'List Cloud Functions', risk: 'read', method: 'GET', baseUrl: GCF,
    pathTemplate: `${GCF_P}/functions?pageSize={{page_size}}&pageToken={{page_token}}&filter={{filter}}`,
    description: 'Cloud Functions (1st and 2nd gen) in a region (region "-" lists every region).',
    inputs: [PROJECT, REGION, s('filter', 'Filter, e.g. state="ACTIVE"'), ...PAGE],
    outputs: listOut('functions'),
  }),
  t({
    key: 'get_function', name: 'Get Cloud Function', risk: 'read', method: 'GET', baseUrl: GCF,
    pathTemplate: `${GCF_P}/functions/{{function}}`,
    description: 'A function: state, runtime, trigger, service config and URL.',
    inputs: [PROJECT, REGION, req('function', 'Function name')],
    outputs: [o('name'), o('state'), o('environment'), o('buildConfig', 'object'), o('serviceConfig', 'object'), o('eventTrigger', 'object'), o('url'), o('updateTime')],
  }),
  t({
    key: 'delete_function', name: 'Delete Cloud Function', risk: 'destructive', method: 'DELETE', baseUrl: GCF,
    pathTemplate: `${GCF_P}/functions/{{function}}`,
    description: 'Delete a Cloud Function.',
    inputs: [PROJECT, REGION, req('function', 'Function name'), ...WAIT],
    outputs: OP_OUT,
  }),
]

// ─── GKE ─────────────────────────────────────────────────────────────────

const GKE = 'https://container.googleapis.com'
const GKE_P = '/v1/projects/{{project_id}}/locations/{{location}}'
const GKE_LOCATION = req('location', 'Cluster location: a region (regional cluster) or zone (zonal cluster)')
const CLUSTER = req('cluster', 'Cluster name')
const NODE_POOL = req('node_pool', 'Node pool name')

const gke: ReferenceTemplate[] = [
  t({
    key: 'list_clusters', name: 'List GKE Clusters', risk: 'read', method: 'GET', baseUrl: GKE,
    pathTemplate: `${GKE_P}/clusters`,
    description: 'GKE clusters in a location ("-" = all locations).',
    inputs: [PROJECT, s('location', 'Region or zone ("-" = all)', { defaultValue: '-' })],
    outputs: [o('clusters', 'array'), o('missingZones', 'array')],
  }),
  t({
    key: 'get_cluster', name: 'Get GKE Cluster', risk: 'read', method: 'GET', baseUrl: GKE,
    pathTemplate: `${GKE_P}/clusters/{{cluster}}`,
    description: 'A GKE cluster: status, version, endpoint, node pools.',
    inputs: [PROJECT, GKE_LOCATION, CLUSTER],
    outputs: [o('name'), o('status'), o('currentMasterVersion'), o('endpoint'), o('location'), o('nodePools', 'array'), o('resourceLabels', 'object'), o('selfLink')],
  }),
  t({
    key: 'list_node_pools', name: 'List GKE Node Pools', risk: 'read', method: 'GET', baseUrl: GKE,
    pathTemplate: `${GKE_P}/clusters/{{cluster}}/nodePools`,
    description: 'Node pools of a cluster (machine type, size, autoscaling).',
    inputs: [PROJECT, GKE_LOCATION, CLUSTER],
    outputs: [o('nodePools', 'array')],
  }),
  t({
    key: 'resize_node_pool', name: 'Resize GKE Node Pool', risk: 'write', method: 'POST', baseUrl: GKE,
    pathTemplate: `${GKE_P}/clusters/{{cluster}}/nodePools/{{node_pool}}:setSize`, bodyTemplate: '{"nodeCount": {{node_count}}}',
    description: 'Set the node count of a node pool (per zone for multi-zone pools). Pools with autoscaling may change it again.',
    inputs: [PROJECT, GKE_LOCATION, CLUSTER, NODE_POOL, { name: 'node_count', type: 'number', required: true, description: 'Nodes per zone' }, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'set_node_pool_autoscaling', name: 'Set GKE Node Pool Autoscaling', risk: 'write', method: 'POST', baseUrl: GKE,
    pathTemplate: `${GKE_P}/clusters/{{cluster}}/nodePools/{{node_pool}}:setAutoscaling`,
    bodyTemplate: '{"autoscaling": {"enabled": {{enabled}}, "minNodeCount": {{min_node_count}}, "maxNodeCount": {{max_node_count}}}}',
    description: 'Turn node pool autoscaling on or off and set its limits.',
    inputs: [PROJECT, GKE_LOCATION, CLUSTER, NODE_POOL, { name: 'enabled', type: 'boolean', required: true, description: 'Autoscaling on' }, num('min_node_count', 'Minimum nodes per zone'), num('max_node_count', 'Maximum nodes per zone'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'delete_node_pool', name: 'Delete GKE Node Pool', risk: 'destructive', method: 'DELETE', baseUrl: GKE,
    pathTemplate: `${GKE_P}/clusters/{{cluster}}/nodePools/{{node_pool}}`,
    description: 'Delete a node pool and its nodes (workloads are rescheduled if other pools have room).',
    inputs: [PROJECT, GKE_LOCATION, CLUSTER, NODE_POOL, ...WAIT],
    outputs: OP_OUT,
  }),
]

// ─── Cloud SQL ───────────────────────────────────────────────────────────

const SQL = 'https://sqladmin.googleapis.com'
const SQL_P = '/v1/projects/{{project_id}}'
const SQL_INSTANCE = req('instance', 'Cloud SQL instance name')

const cloudSql: ReferenceTemplate[] = [
  t({
    key: 'list_sql_instances', name: 'List Cloud SQL Instances', risk: 'read', method: 'GET', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances?filter={{filter}}&maxResults={{page_size}}&pageToken={{page_token}}`,
    description: 'Cloud SQL instances (state, version, tier, region).',
    inputs: [PROJECT, s('filter', 'Filter, e.g. state:RUNNABLE or settings.userLabels.env:prod'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'get_sql_instance', name: 'Get Cloud SQL Instance', risk: 'read', method: 'GET', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances/{{instance}}`,
    description: 'A Cloud SQL instance: state (RUNNABLE, SUSPENDED, STOPPED …), activation policy, tier, IPs.',
    inputs: [PROJECT, SQL_INSTANCE],
    outputs: [o('name'), o('state'), o('databaseVersion'), o('region'), o('settings', 'object'), o('ipAddresses', 'array'), o('connectionName'), o('selfLink')],
  }),
  t({
    key: 'start_sql_instance', name: 'Start Cloud SQL Instance', risk: 'write', method: 'PATCH', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances/{{instance}}`, bodyTemplate: '{"settings": {"activationPolicy": "ALWAYS"}}',
    description: 'Start a stopped instance (activation policy ALWAYS).',
    inputs: [PROJECT, SQL_INSTANCE, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'stop_sql_instance', name: 'Stop Cloud SQL Instance', risk: 'write', method: 'PATCH', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances/{{instance}}`, bodyTemplate: '{"settings": {"activationPolicy": "NEVER"}}',
    description: 'Stop an instance (activation policy NEVER). Storage is still billed.',
    inputs: [PROJECT, SQL_INSTANCE, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'restart_sql_instance', name: 'Restart Cloud SQL Instance', risk: 'write', method: 'POST', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances/{{instance}}/restart`,
    description: 'Restart an instance (connections drop briefly).',
    inputs: [PROJECT, SQL_INSTANCE, ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'create_sql_backup', name: 'Create Cloud SQL Backup', risk: 'write', method: 'POST', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances/{{instance}}/backupRuns`, bodyTemplate: '{"description": {{description}}}',
    description: 'Take an on-demand backup of an instance.',
    inputs: [PROJECT, SQL_INSTANCE, s('description', 'Backup description'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'list_sql_backups', name: 'List Cloud SQL Backups', risk: 'read', method: 'GET', baseUrl: SQL,
    pathTemplate: `${SQL_P}/instances/{{instance}}/backupRuns?maxResults={{page_size}}&pageToken={{page_token}}`,
    description: 'Backups of an instance (status, type, window).',
    inputs: [PROJECT, SQL_INSTANCE, ...PAGE],
    outputs: listOut('items'),
  }),
]

// ─── Cloud Storage buckets ───────────────────────────────────────────────

const GCS = 'https://storage.googleapis.com'
const BUCKET = req('bucket', 'Bucket name')

const storage: ReferenceTemplate[] = [
  t({
    key: 'list_buckets', name: 'List Buckets', risk: 'read', method: 'GET', baseUrl: GCS,
    pathTemplate: '/storage/v1/b?project={{project_id}}&prefix={{prefix}}&maxResults={{page_size}}&pageToken={{page_token}}',
    description: 'Cloud Storage buckets in the project.',
    inputs: [PROJECT, s('prefix', 'Only buckets whose names start with this'), ...PAGE],
    outputs: listOut('items'),
  }),
  t({
    key: 'get_bucket', name: 'Get Bucket', risk: 'read', method: 'GET', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}',
    description: 'A bucket: location, storage class, versioning, lifecycle rules, labels, access settings.',
    inputs: [BUCKET],
    outputs: [o('name'), o('location'), o('storageClass'), o('versioning', 'object'), o('lifecycle', 'object'), o('labels', 'object'), o('iamConfiguration', 'object'), o('metageneration'), o('timeCreated')],
  }),
  t({
    key: 'create_bucket', name: 'Create Bucket', risk: 'write', method: 'POST', baseUrl: GCS,
    pathTemplate: '/storage/v1/b?project={{project_id}}',
    bodyTemplate: '{"name": "{{bucket}}", "location": {{location}}, "storageClass": {{storage_class}}, "labels": {{labels_json}}, "versioning": {"enabled": {{versioning}}}, "iamConfiguration": {"uniformBucketLevelAccess": {"enabled": true}, "publicAccessPrevention": "enforced"}}',
    description: 'Create a bucket with uniform bucket-level access and public access prevention on.',
    inputs: [PROJECT, BUCKET, s('location', 'Location, e.g. US, EU or us-central1', { defaultValue: 'US' }), s('storage_class', 'STANDARD, NEARLINE, COLDLINE or ARCHIVE', { defaultValue: 'STANDARD' }), obj('labels_json', 'Labels, e.g. {"team":"data"}'), bool('versioning', 'Keep old object versions', { defaultValue: 'false' })],
    outputs: [o('name'), o('id'), o('location'), o('storageClass'), o('timeCreated')],
  }),
  t({
    key: 'update_bucket', name: 'Update Bucket', risk: 'write', method: 'PATCH', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}', bodyTemplate: '{{patch_json}}',
    description: 'Patch bucket settings: labels, versioning, lifecycle, retention, default storage class …',
    inputs: [BUCKET, obj('patch_json', 'Fields to change, e.g. {"labels":{"team":"data"},"storageClass":"NEARLINE"}', { required: true })],
    outputs: [o('name'), o('labels', 'object'), o('versioning', 'object'), o('lifecycle', 'object'), o('metageneration')],
  }),
  t({
    key: 'set_bucket_versioning', name: 'Set Bucket Versioning', risk: 'write', method: 'PATCH', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}', bodyTemplate: '{"versioning": {"enabled": {{enabled}}}}',
    description: 'Turn object versioning on or off.',
    inputs: [BUCKET, { name: 'enabled', type: 'boolean', required: true, description: 'Versioning on' }],
    outputs: [o('name'), o('versioning', 'object')],
  }),
  t({
    key: 'set_bucket_lifecycle', name: 'Set Bucket Lifecycle', risk: 'write', method: 'PATCH', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}', bodyTemplate: '{"lifecycle": {"rule": {{rules_json}}}}',
    description: 'Replace the bucket\'s lifecycle rules ([] removes them all).',
    inputs: [BUCKET, arr('rules_json', 'Rules, e.g. [{"action":{"type":"Delete"},"condition":{"age":365}},{"action":{"type":"SetStorageClass","storageClass":"COLDLINE"},"condition":{"age":90}}]', { required: true })],
    outputs: [o('name'), o('lifecycle', 'object')],
  }),
  t({
    key: 'delete_bucket', name: 'Delete Bucket', risk: 'destructive', method: 'DELETE', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}',
    description: 'Delete an empty bucket (Google refuses a bucket that still has objects).',
    inputs: [BUCKET],
    outputs: [],
  }),
  t({
    key: 'get_bucket_iam_policy', name: 'Get Bucket IAM Policy', risk: 'read', method: 'GET', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}/iam?optionsRequestedPolicyVersion=3',
    description: 'Who can access the bucket (role bindings) and the policy etag.',
    inputs: [BUCKET],
    outputs: [o('bindings', 'array'), o('etag'), o('version', 'number')],
  }),
  t({
    key: 'set_bucket_iam_policy', name: 'Set Bucket IAM Policy', risk: 'destructive', method: 'PUT', baseUrl: GCS,
    pathTemplate: '/storage/v1/b/{{bucket}}/iam', bodyTemplate: '{{policy_json}}',
    description: 'Replace the bucket IAM policy. Include the etag from Get Bucket IAM Policy so a concurrent change is refused.',
    inputs: [BUCKET, obj('policy_json', 'Policy: {"bindings":[{"role":"roles/storage.objectViewer","members":["group:analysts@example.com"]}],"etag":"..."}', { required: true })],
    outputs: [o('bindings', 'array'), o('etag')],
  }),
]

// ─── IAM: service accounts, keys, roles ──────────────────────────────────

const IAM = 'https://iam.googleapis.com'
const SA = req('service_account', 'Service account email, e.g. bot@my-project.iam.gserviceaccount.com')

const iam: ReferenceTemplate[] = [
  t({
    key: 'list_service_accounts', name: 'List Service Accounts', risk: 'read', method: 'GET', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts?pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Service accounts in the project (email, display name, disabled).',
    inputs: [PROJECT, ...PAGE],
    outputs: listOut('accounts'),
  }),
  t({
    key: 'get_service_account', name: 'Get Service Account', risk: 'read', method: 'GET', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}',
    description: 'One service account.',
    inputs: [PROJECT, SA],
    outputs: [o('name'), o('email'), o('uniqueId'), o('displayName'), o('description'), o('disabled', 'boolean')],
  }),
  t({
    key: 'create_service_account', name: 'Create Service Account', risk: 'destructive', method: 'POST', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts',
    bodyTemplate: '{"accountId": "{{account_id}}", "serviceAccount": {"displayName": {{display_name}}, "description": {{description}}}}',
    description: 'Create a service account (grant it roles separately).',
    inputs: [PROJECT, req('account_id', 'Account ID: 6-30 lowercase letters, digits, hyphens (becomes <id>@<project>.iam.gserviceaccount.com)'), s('display_name', 'Display name'), s('description', 'Description')],
    outputs: [o('name'), o('email'), o('uniqueId'), o('displayName')],
  }),
  t({
    key: 'disable_service_account', name: 'Disable Service Account', risk: 'destructive', method: 'POST', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}:disable',
    description: 'Disable a service account: it can no longer authenticate (reversible with Enable).',
    inputs: [PROJECT, SA],
    outputs: [],
  }),
  t({
    key: 'enable_service_account', name: 'Enable Service Account', risk: 'destructive', method: 'POST', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}:enable',
    description: 'Re-enable a disabled service account.',
    inputs: [PROJECT, SA],
    outputs: [],
  }),
  t({
    key: 'delete_service_account', name: 'Delete Service Account', risk: 'destructive', method: 'DELETE', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}',
    description: 'Delete a service account (prefer Disable: deletion cannot be undone after 30 days and breaks its role bindings).',
    inputs: [PROJECT, SA],
    outputs: [],
  }),
  t({
    key: 'list_service_account_keys', name: 'List Service Account Keys', risk: 'read', method: 'GET', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}/keys?keyTypes={{key_types}}',
    description: 'Keys of a service account (id, type, validity, disabled). Never returns private key material.',
    inputs: [PROJECT, SA, s('key_types', 'USER_MANAGED or SYSTEM_MANAGED (empty = both)', { defaultValue: 'USER_MANAGED' })],
    outputs: [o('keys', 'array')],
  }),
  t({
    key: 'create_service_account_key', name: 'Create Service Account Key', risk: 'destructive', method: 'POST', pathTemplate: '/_gcp/create_service_account_key',
    description: 'Create a key and return the key file JSON once (private_key_json; masked in call logs). Store it in a secret store straight away. Prefer impersonation or workload identity over keys.',
    inputs: [PROJECT, SA],
    outputs: [o('name'), o('validAfterTime'), o('validBeforeTime'), o('keyAlgorithm'), o('private_key_json')],
  }),
  t({
    key: 'disable_service_account_key', name: 'Disable Service Account Key', risk: 'destructive', method: 'POST', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}/keys/{{key_id}}:disable',
    description: 'Disable a key (e.g. a leaked one) without deleting it.',
    inputs: [PROJECT, SA, req('key_id', 'Key ID (the last part of the key name)')],
    outputs: [],
  }),
  t({
    key: 'delete_service_account_key', name: 'Delete Service Account Key', risk: 'destructive', method: 'DELETE', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/serviceAccounts/{{service_account}}/keys/{{key_id}}',
    description: 'Delete a key permanently.',
    inputs: [PROJECT, SA, req('key_id', 'Key ID (the last part of the key name)')],
    outputs: [],
  }),
  t({
    key: 'list_predefined_roles', name: 'List Predefined Roles', risk: 'read', method: 'GET', baseUrl: IAM,
    pathTemplate: '/v1/roles?view={{view}}&pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Google\'s predefined roles (FULL view includes their permissions).',
    inputs: [s('view', 'BASIC or FULL', { defaultValue: 'BASIC' }), ...PAGE],
    outputs: listOut('roles'),
  }),
  t({
    key: 'list_custom_roles', name: 'List Custom Roles', risk: 'read', method: 'GET', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/roles?view={{view}}&showDeleted={{show_deleted}}&pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Custom roles defined in the project.',
    inputs: [PROJECT, s('view', 'BASIC or FULL', { defaultValue: 'BASIC' }), bool('show_deleted', 'Include deleted roles'), ...PAGE],
    outputs: listOut('roles'),
  }),
  t({
    key: 'get_role', name: 'Get Role', risk: 'read', method: 'GET', baseUrl: IAM,
    pathTemplate: '/v1/{{role_name}}',
    description: 'A predefined or custom role with its permissions.',
    inputs: [req('role_name', 'Role name, e.g. roles/compute.instanceAdmin.v1 or projects/my-project/roles/deployer')],
    outputs: [o('name'), o('title'), o('description'), o('includedPermissions', 'array'), o('stage'), o('etag')],
  }),
  t({
    key: 'create_custom_role', name: 'Create Custom Role', risk: 'destructive', method: 'POST', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/roles',
    bodyTemplate: '{"roleId": "{{role_id}}", "role": {"title": "{{title}}", "description": {{description}}, "includedPermissions": {{permissions}}, "stage": {{stage}}}}',
    description: 'Create a project custom role from a list of permissions.',
    inputs: [PROJECT, req('role_id', 'Role ID, e.g. vmOperator (letters, digits, _ and .)'), req('title', 'Title'), s('description', 'Description'), arr('permissions', 'Permissions, e.g. ["compute.instances.start","compute.instances.stop"]', { required: true }), s('stage', 'GA, BETA, ALPHA or DISABLED', { defaultValue: 'GA' })],
    outputs: [o('name'), o('title'), o('includedPermissions', 'array'), o('etag')],
  }),
  t({
    key: 'delete_custom_role', name: 'Delete Custom Role', risk: 'destructive', method: 'DELETE', baseUrl: IAM,
    pathTemplate: '/v1/projects/{{project_id}}/roles/{{role_id}}',
    description: 'Delete a project custom role (recoverable for 7 days with undelete).',
    inputs: [PROJECT, req('role_id', 'Role ID')],
    outputs: [o('name'), o('deleted', 'boolean')],
  }),
]

// ─── Pub/Sub ─────────────────────────────────────────────────────────────

const PUBSUB = 'https://pubsub.googleapis.com'
const PS_P = '/v1/projects/{{project_id}}'
const TOPIC = req('topic', 'Topic ID (short name)')
const SUBSCRIPTION = req('subscription', 'Subscription ID (short name)')

const pubsub: ReferenceTemplate[] = [
  t({
    key: 'list_topics', name: 'List Pub/Sub Topics', risk: 'read', method: 'GET', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/topics?pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Pub/Sub topics in the project.',
    inputs: [PROJECT, ...PAGE],
    outputs: listOut('topics'),
  }),
  t({
    key: 'create_topic', name: 'Create Pub/Sub Topic', risk: 'write', method: 'PUT', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/topics/{{topic}}`, bodyTemplate: '{"labels": {{labels_json}}, "messageRetentionDuration": {{message_retention}}}',
    description: 'Create a Pub/Sub topic (optionally with labels and message retention).',
    inputs: [PROJECT, TOPIC, obj('labels_json', 'Labels'), s('message_retention', 'Retention, e.g. 86400s (empty = none)')],
    outputs: [o('name'), o('labels', 'object')],
  }),
  t({
    key: 'delete_topic', name: 'Delete Pub/Sub Topic', risk: 'destructive', method: 'DELETE', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/topics/{{topic}}`,
    description: 'Delete a topic (its subscriptions are detached, not deleted).',
    inputs: [PROJECT, TOPIC],
    outputs: [],
  }),
  t({
    key: 'publish_message', name: 'Publish Pub/Sub Message', risk: 'write', method: 'POST', pathTemplate: '/_gcp/pubsub_publish',
    description: 'Publish one message. message is sent as UTF-8 text (objects as JSON); base64 encoding is done for you.',
    inputs: [PROJECT, TOPIC, { name: 'message', type: 'string', required: true, description: 'Message body (text or JSON)' }, obj('attributes_json', 'Attributes, e.g. {"source":"usertasks"}'), s('ordering_key', 'Ordering key (topic must have ordering enabled)')],
    outputs: [o('message_id'), o('messageIds', 'array')],
  }),
  t({
    key: 'list_subscriptions', name: 'List Pub/Sub Subscriptions', risk: 'read', method: 'GET', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/subscriptions?pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Subscriptions in the project.',
    inputs: [PROJECT, ...PAGE],
    outputs: listOut('subscriptions'),
  }),
  t({
    key: 'create_subscription', name: 'Create Pub/Sub Subscription', risk: 'write', method: 'PUT', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/subscriptions/{{subscription}}`,
    bodyTemplate: '{"topic": "projects/{{project_id}}/topics/{{topic}}", "ackDeadlineSeconds": {{ack_deadline_seconds}}, "filter": {{filter}}, "pushConfig": {{push_config_json}}, "labels": {{labels_json}}}',
    description: 'Create a pull (or push, with push_config_json) subscription on a topic.',
    inputs: [PROJECT, SUBSCRIPTION, TOPIC, num('ack_deadline_seconds', 'Ack deadline, 10-600 seconds', { defaultValue: '30' }), s('filter', 'Message filter, e.g. attributes.type = "invoice"'), obj('push_config_json', 'Push config, e.g. {"pushEndpoint":"https://example.com/push"}'), obj('labels_json', 'Labels')],
    outputs: [o('name'), o('topic'), o('ackDeadlineSeconds', 'number')],
  }),
  t({
    key: 'delete_subscription', name: 'Delete Pub/Sub Subscription', risk: 'destructive', method: 'DELETE', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/subscriptions/{{subscription}}`,
    description: 'Delete a subscription and its unacknowledged messages.',
    inputs: [PROJECT, SUBSCRIPTION],
    outputs: [],
  }),
  t({
    key: 'pull_messages', name: 'Pull Pub/Sub Messages', risk: 'write', method: 'POST', pathTemplate: '/_gcp/pubsub_pull',
    description: 'Pull messages from a subscription, decoded (data_text, data_json when JSON). auto_acknowledge acknowledges them; otherwise pass the ack_ids to Acknowledge Messages after processing.',
    inputs: [PROJECT, SUBSCRIPTION, num('max_messages', 'Most messages to return (1-1000, default 10)', { defaultValue: '10' }), bool('auto_acknowledge', 'Acknowledge the pulled messages', { defaultValue: 'false' })],
    outputs: [o('messages', 'array'), o('count', 'number'), o('acknowledged', 'boolean')],
  }),
  t({
    key: 'acknowledge_messages', name: 'Acknowledge Pub/Sub Messages', risk: 'write', method: 'POST', baseUrl: PUBSUB,
    pathTemplate: `${PS_P}/subscriptions/{{subscription}}:acknowledge`, bodyTemplate: '{"ackIds": {{ack_ids}}}',
    description: 'Acknowledge pulled messages so they are not delivered again.',
    inputs: [PROJECT, SUBSCRIPTION, arr('ack_ids', 'ack_id values from Pull Messages', { required: true })],
    outputs: [],
  }),
]

// ─── Secret Manager ──────────────────────────────────────────────────────

const SM = 'https://secretmanager.googleapis.com'
const SM_P = '/v1/projects/{{project_id}}'
const SECRET = req('secret', 'Secret ID (short name)')

const secrets: ReferenceTemplate[] = [
  t({
    key: 'list_secrets', name: 'List Secrets', risk: 'read', method: 'GET', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets?filter={{filter}}&pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Secrets (metadata only: names, labels, replication; never values).',
    inputs: [PROJECT, s('filter', 'Filter, e.g. labels.team=payments'), ...PAGE],
    outputs: listOut('secrets'),
  }),
  t({
    key: 'get_secret', name: 'Get Secret Metadata', risk: 'read', method: 'GET', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets/{{secret}}`,
    description: 'A secret\'s metadata (not its value).',
    inputs: [PROJECT, SECRET],
    outputs: [o('name'), o('labels', 'object'), o('replication', 'object'), o('createTime'), o('etag')],
  }),
  t({
    key: 'create_secret', name: 'Create Secret', risk: 'destructive', method: 'POST', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets?secretId={{secret}}`, bodyTemplate: '{"replication": {"automatic": {}}, "labels": {{labels_json}}}',
    description: 'Create an empty secret (automatic replication). Add its value with Add Secret Version.',
    inputs: [PROJECT, SECRET, obj('labels_json', 'Labels')],
    outputs: [o('name'), o('createTime')],
  }),
  t({
    key: 'add_secret_version', name: 'Add Secret Version', risk: 'destructive', method: 'POST', pathTemplate: '/_gcp/secret_add_version',
    description: 'Store a new value for a secret (it becomes "latest"). The value is never written to call logs.',
    inputs: [PROJECT, SECRET, { name: 'secret_value', type: 'string', required: true, description: 'The secret value (text)' }],
    outputs: [o('name'), o('state'), o('createTime')],
  }),
  t({
    key: 'access_secret_version', name: 'Access Secret Version', risk: 'destructive', method: 'GET', pathTemplate: '/_gcp/secret_access',
    description: 'Read a secret value (secret_value). High risk: agents ask a person first, and the value is masked in call logs.',
    inputs: [PROJECT, SECRET, s('version', 'Version number or latest', { defaultValue: 'latest' })],
    outputs: [o('name'), o('secret_value'), o('data_crc32c')],
  }),
  t({
    key: 'list_secret_versions', name: 'List Secret Versions', risk: 'read', method: 'GET', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets/{{secret}}/versions?filter={{filter}}&pageSize={{page_size}}&pageToken={{page_token}}`,
    description: 'Versions of a secret and their state (ENABLED, DISABLED, DESTROYED).',
    inputs: [PROJECT, SECRET, s('filter', 'Filter, e.g. state:ENABLED'), ...PAGE],
    outputs: listOut('versions'),
  }),
  t({
    key: 'disable_secret_version', name: 'Disable Secret Version', risk: 'destructive', method: 'POST', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets/{{secret}}/versions/{{version}}:disable`,
    description: 'Disable a version (it can no longer be accessed; reversible).',
    inputs: [PROJECT, SECRET, req('version', 'Version number')],
    outputs: [o('name'), o('state')],
  }),
  t({
    key: 'destroy_secret_version', name: 'Destroy Secret Version', risk: 'destructive', method: 'POST', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets/{{secret}}/versions/{{version}}:destroy`,
    description: 'Destroy a version\'s value permanently.',
    inputs: [PROJECT, SECRET, req('version', 'Version number')],
    outputs: [o('name'), o('state')],
  }),
  t({
    key: 'delete_secret', name: 'Delete Secret', risk: 'destructive', method: 'DELETE', baseUrl: SM,
    pathTemplate: `${SM_P}/secrets/{{secret}}`,
    description: 'Delete a secret and all its versions.',
    inputs: [PROJECT, SECRET],
    outputs: [],
  }),
]

// ─── Cloud Logging and Monitoring ────────────────────────────────────────

const LOGGING = 'https://logging.googleapis.com'
const MONITORING = 'https://monitoring.googleapis.com'

const observability: ReferenceTemplate[] = [
  t({
    key: 'query_logs', name: 'Query Logs', risk: 'read', method: 'POST', baseUrl: LOGGING,
    pathTemplate: '/v2/entries:list',
    bodyTemplate: '{"resourceNames": ["projects/{{project_id}}"], "filter": {{filter}}, "orderBy": {{order_by}}, "pageSize": {{page_size}}, "pageToken": {{page_token}}}',
    description: 'Log entries matching a Logging query, newest first by default. Always bound it in time, e.g. severity>=ERROR AND timestamp>="2026-11-28T00:00:00Z".',
    inputs: [PROJECT, req('filter', 'Logging query, e.g. resource.type="cloud_run_revision" AND severity>=ERROR AND timestamp>="2026-11-28T00:00:00Z"'), s('order_by', 'timestamp desc or timestamp asc', { defaultValue: 'timestamp desc' }), ...PAGE],
    outputs: listOut('entries'),
  }),
  t({
    key: 'write_log_entry', name: 'Write Log Entry', risk: 'write', method: 'POST', baseUrl: LOGGING,
    pathTemplate: '/v2/entries:write',
    bodyTemplate: '{"logName": "projects/{{project_id}}/logs/{{log_id}}", "resource": {"type": "global"}, "labels": {{labels_json}}, "entries": [{"severity": {{severity}}, "jsonPayload": {{payload_json}}, "textPayload": {{text}}}]}',
    description: 'Write an entry to a Cloud Logging log (e.g. an approval decision, for audit). Give text or payload_json.',
    inputs: [PROJECT, req('log_id', 'Log ID, e.g. usertasks-approvals'), s('severity', 'DEFAULT, INFO, NOTICE, WARNING, ERROR …', { defaultValue: 'INFO' }), s('text', 'Text payload'), obj('payload_json', 'Structured payload'), obj('labels_json', 'Labels')],
    outputs: [],
  }),
  t({
    key: 'list_time_series', name: 'List Metric Time Series', risk: 'read', method: 'GET', baseUrl: MONITORING,
    pathTemplate: '/v3/projects/{{project_id}}/timeSeries?filter={{filter}}&interval.startTime={{start_time}}&interval.endTime={{end_time}}&aggregation.alignmentPeriod={{alignment_period}}&aggregation.perSeriesAligner={{per_series_aligner}}&aggregation.crossSeriesReducer={{cross_series_reducer}}&aggregation.groupByFields={{group_by_field}}&view={{view}}&pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Cloud Monitoring metric data, e.g. CPU of VMs: filter metric.type="compute.googleapis.com/instance/cpu/utilization".',
    inputs: [
      PROJECT,
      req('filter', 'Monitoring filter, e.g. metric.type="run.googleapis.com/request_count" AND resource.labels.service_name="web"'),
      req('start_time', 'Start (RFC 3339), e.g. 2026-11-28T00:00:00Z'),
      req('end_time', 'End (RFC 3339)'),
      s('alignment_period', 'Alignment period, e.g. 300s'),
      s('per_series_aligner', 'e.g. ALIGN_MEAN, ALIGN_RATE, ALIGN_MAX'),
      s('cross_series_reducer', 'e.g. REDUCE_SUM, REDUCE_MEAN'),
      s('group_by_field', 'Group by, e.g. resource.labels.zone'),
      s('view', 'FULL or HEADERS', { defaultValue: 'FULL' }),
      ...PAGE,
    ],
    outputs: [...listOut('timeSeries'), o('unit')],
  }),
  t({
    key: 'list_alert_policies', name: 'List Alert Policies', risk: 'read', method: 'GET', baseUrl: MONITORING,
    pathTemplate: '/v3/projects/{{project_id}}/alertPolicies?filter={{filter}}&pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Cloud Monitoring alert policies (conditions, enabled, notification channels).',
    inputs: [PROJECT, s('filter', 'Filter, e.g. enabled=true'), ...PAGE],
    outputs: listOut('alertPolicies'),
  }),
  t({
    key: 'set_alert_policy_enabled', name: 'Enable or Disable Alert Policy', risk: 'write', method: 'PATCH', baseUrl: MONITORING,
    pathTemplate: '/v3/projects/{{project_id}}/alertPolicies/{{alert_policy}}?updateMask=enabled', bodyTemplate: '{"enabled": {{enabled}}}',
    description: 'Turn an alert policy on or off (e.g. mute during a maintenance window).',
    inputs: [PROJECT, req('alert_policy', 'Alert policy ID (the last part of its name)'), { name: 'enabled', type: 'boolean', required: true, description: 'Enabled' }],
    outputs: [o('name'), o('displayName'), o('enabled', 'boolean')],
  }),
]

// ─── Billing ─────────────────────────────────────────────────────────────

const billing: ReferenceTemplate[] = [
  t({
    key: 'get_project_billing_info', name: 'Get Project Billing Info', risk: 'read', method: 'GET', baseUrl: 'https://cloudbilling.googleapis.com',
    pathTemplate: '/v1/projects/{{project_id}}/billingInfo',
    description: 'Whether billing is enabled on the project and its billing account.',
    inputs: [PROJECT],
    outputs: [o('name'), o('projectId'), o('billingAccountName'), o('billingEnabled', 'boolean')],
  }),
  t({
    key: 'list_budgets', name: 'List Budgets', risk: 'read', method: 'GET', baseUrl: 'https://billingbudgets.googleapis.com',
    pathTemplate: '/v1/billingAccounts/{{billing_account_id}}/budgets?pageSize={{page_size}}&pageToken={{page_token}}',
    description: 'Budgets of a billing account (amount, thresholds, scope), e.g. a 5,000 USD monthly budget.',
    inputs: [s('billing_account_id', "Billing account ID, e.g. 000000-000000-000000 (default: the connector's)"), ...PAGE],
    outputs: listOut('budgets'),
  }),
  t({
    key: 'get_budget', name: 'Get Budget', risk: 'read', method: 'GET', baseUrl: 'https://billingbudgets.googleapis.com',
    pathTemplate: '/v1/billingAccounts/{{billing_account_id}}/budgets/{{budget}}',
    description: 'One budget: amount, filter (projects, services) and alert thresholds.',
    inputs: [s('billing_account_id', "Billing account ID (default: the connector's)"), req('budget', 'Budget ID')],
    outputs: [o('name'), o('displayName'), o('amount', 'object'), o('budgetFilter', 'object'), o('thresholdRules', 'array'), o('etag')],
  }),
]

// ─── Operations and generic calls ────────────────────────────────────────

const generic: ReferenceTemplate[] = [
  t({
    key: 'get_operation', name: 'Get Operation Status', risk: 'read', method: 'GET', pathTemplate: '/_gcp/get_operation',
    description: 'The current state of a long-running operation started by another action (pass its operation_url). wait_for_completion waits for it to finish.',
    inputs: [req('operation_url', 'operation_url returned by the action'), ...WAIT],
    outputs: OP_OUT,
  }),
  t({
    key: 'call_api_read', name: 'Call Google Cloud API (Read)', risk: 'read', method: 'GET', pathTemplate: '/_gcp/call_api_read',
    description: 'GET any Google Cloud REST URL on googleapis.com (the long tail not covered by other actions), e.g. https://compute.googleapis.com/compute/v1/projects/my-project/regions.',
    inputs: [req('url', 'https URL on *.googleapis.com'), obj('query_json', 'Extra query parameters, e.g. {"filter":"status = UP"}'), ...PAGE.slice(2)],
    outputs: [o('data', 'object')],
  }),
  t({
    key: 'call_api', name: 'Call Google Cloud API', risk: 'destructive', method: 'POST', pathTemplate: '/_gcp/call_api',
    description: 'Call any Google Cloud REST method on googleapis.com with any HTTP method. Treated as destructive (agents ask first). Operations in the answer are normalised and can be awaited.',
    inputs: [req('url', 'https URL on *.googleapis.com'), req('method', 'GET, POST, PUT, PATCH or DELETE', { defaultValue: 'GET' }), obj('body_json', 'JSON body'), obj('query_json', 'Extra query parameters'), ...WAIT],
    outputs: [o('data', 'object'), ...OP_OUT],
  }),
]

export const GCP_TEMPLATE_GROUPS: GcpTemplateGroup[] = [
  { id: 'projects', title: 'Identity, projects and IAM policy', apis: ['cloudresourcemanager.googleapis.com'], templates: projects },
  { id: 'apis', title: 'APIs (Service Usage)', apis: ['serviceusage.googleapis.com'], templates: serviceUsage },
  { id: 'compute', title: 'Compute Engine', apis: ['compute.googleapis.com'], templates: compute },
  { id: 'run', title: 'Cloud Run', apis: ['run.googleapis.com'], templates: cloudRun },
  { id: 'functions', title: 'Cloud Functions', apis: ['cloudfunctions.googleapis.com'], templates: functions },
  { id: 'gke', title: 'Google Kubernetes Engine', apis: ['container.googleapis.com'], templates: gke },
  { id: 'sql', title: 'Cloud SQL', apis: ['sqladmin.googleapis.com'], templates: cloudSql },
  { id: 'storage', title: 'Cloud Storage buckets', apis: ['storage.googleapis.com'], templates: storage },
  { id: 'iam', title: 'IAM: service accounts, keys and roles', apis: ['iam.googleapis.com'], templates: iam },
  { id: 'pubsub', title: 'Pub/Sub', apis: ['pubsub.googleapis.com'], templates: pubsub },
  { id: 'secrets', title: 'Secret Manager', apis: ['secretmanager.googleapis.com'], templates: secrets },
  { id: 'observability', title: 'Cloud Logging and Monitoring', apis: ['logging.googleapis.com', 'monitoring.googleapis.com'], templates: observability },
  { id: 'billing', title: 'Billing', apis: ['cloudbilling.googleapis.com', 'billingbudgets.googleapis.com'], templates: billing },
  { id: 'generic', title: 'Operations and any Google Cloud API', apis: [], templates: generic },
]

export const GCP_REFERENCE_TEMPLATES: ReferenceTemplate[] = GCP_TEMPLATE_GROUPS.flatMap((g) => g.templates)
