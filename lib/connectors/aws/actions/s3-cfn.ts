/**
 * S3 bucket-level management (object actions stay in the aws_s3 connector)
 * and CloudFormation stacks / change sets.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import type { AwsActionContext, AwsActionSpec } from './types'
import { PAGE_INPUTS, bool, compact, int, jsonText, list, obj, paginate, reqStr, str } from './helpers'
import { tagList, tagMap } from '../query'
import { asArray, escapeXml } from '../xml'
import { AwsError } from '../errors'

// ─── S3 buckets ───

const S3 = 'S3 buckets'
const S3_NS = 'http://s3.amazonaws.com/doc/2006-03-01/'
const BUCKET = { name: 'bucket', type: 'string' as const, required: true, description: 'Bucket name' }

/**
 * Same rule as lib/aws-s3-executor isValidBucketName (not imported: this
 * catalogue is reachable from client bundles through the registry).
 */
export function isValidBucketName(bucket: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,253}[A-Za-z0-9]$/.test(bucket)) return false
  if (bucket.includes('..')) return false
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bucket)) return false
  return true
}

function bucketName(value: unknown): string {
  const b = reqStr(value, 'bucket')
  if (!isValidBucketName(b)) throw new Error(`Invalid S3 bucket name "${b}"`)
  return b
}

const s3 = (ctx: AwsActionContext, action: string, method: string, bucket: string, sub: string | null, body?: string, idempotent = method === 'GET') =>
  ctx.call({ service: 's3', action, method, path: `/${bucket}`, query: sub ? { [sub]: '' } : {}, body, idempotent, iamAction: `s3:${action}` })

/** S3 list containers name their members (<Buckets><Bucket>…). */
function named(container: any, member: string): any[] {
  if (Array.isArray(container)) return container
  return asArray(container?.[member])
}

const PAB_KEYS = ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets'] as const
const PAB_INPUTS: Record<(typeof PAB_KEYS)[number], string> = {
  BlockPublicAcls: 'block_public_acls', IgnorePublicAcls: 'ignore_public_acls', BlockPublicPolicy: 'block_public_policy', RestrictPublicBuckets: 'restrict_public_buckets',
}

export const S3_BUCKET_ACTIONS: AwsActionSpec[] = [
  {
    key: 's3_list_buckets', name: 'S3: List Buckets', group: S3, risk: 'read', paginated: true,
    description: 'List the account\'s S3 buckets with creation date and region', permissions: ['s3:ListAllMyBuckets'],
    inputs: [{ name: 'prefix', type: 'string', required: false, description: 'Only bucket names starting with this' }, ...PAGE_INPUTS],
    outputs: [{ name: 'buckets', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const prefix = str(v.prefix)
      const page = await paginate(ctx, v, {
        tokenIn: 'continuation-token', tokenOut: 'ListAllMyBucketsResult.ContinuationToken', limitIn: 'max-buckets', maxLimit: 10000,
        items: (d) => named(d?.ListAllMyBucketsResult?.Buckets, 'Bucket'),
      }, (extra) => ({
        service: 's3', action: 'ListBuckets', method: 'GET', path: '/', idempotent: true, iamAction: 's3:ListAllMyBuckets',
        query: Object.fromEntries(Object.entries({ ...extra, ...(prefix ? { prefix } : {}) }).map(([k, val]) => [k, String(val)])),
      }))
      return {
        buckets: page.items.map((b: any) => ({ name: b?.Name ?? '', created: b?.CreationDate ?? '', region: b?.BucketRegion ?? '' })),
        next_token: page.next_token, truncated: page.truncated,
      }
    },
  },
  {
    key: 's3_create_bucket', name: 'S3: Create Bucket', group: S3, risk: 'write',
    description: 'Create a bucket in the connector region (or the region input). New buckets block public access by default', permissions: ['s3:CreateBucket'],
    inputs: [BUCKET],
    outputs: [{ name: 'bucket', type: 'string' }, { name: 'region', type: 'string' }, { name: 'location', type: 'string' }],
    run: async (ctx, v) => {
      const bucket = bucketName(v.bucket)
      const region = str(v.region) ?? ctx.conn.region
      const body = region === 'us-east-1' ? undefined
        : `<CreateBucketConfiguration xmlns="${S3_NS}"><LocationConstraint>${escapeXml(region)}</LocationConstraint></CreateBucketConfiguration>`
      const res = await s3(ctx, 'CreateBucket', 'PUT', bucket, null, body)
      return { bucket, region, location: res.headers.location ?? `/${bucket}` }
    },
  },
  {
    key: 's3_delete_bucket', name: 'S3: Delete Bucket', group: S3, risk: 'destructive',
    description: 'Delete an empty bucket (AWS refuses while it holds objects or versions)', permissions: ['s3:DeleteBucket'],
    inputs: [BUCKET],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      await s3(ctx, 'DeleteBucket', 'DELETE', bucketName(v.bucket), null)
      return { deleted: true }
    },
  },
  {
    key: 's3_get_bucket_policy', name: 'S3: Get Bucket Policy', group: S3, risk: 'read',
    description: 'The bucket policy (JSON), or exists = false when there is none', permissions: ['s3:GetBucketPolicy'],
    inputs: [BUCKET],
    outputs: [{ name: 'exists', type: 'boolean' }, { name: 'policy', type: 'object' }],
    run: async (ctx, v) => {
      try {
        const res = await s3(ctx, 'GetBucketPolicy', 'GET', bucketName(v.bucket), 'policy')
        return { exists: true, policy: typeof res.data?._raw === 'string' ? res.data._raw : res.data }
      } catch (error) {
        if (error instanceof AwsError && error.code === 'NoSuchBucketPolicy') return { exists: false, policy: null }
        throw error
      }
    },
  },
  {
    key: 's3_put_bucket_policy', name: 'S3: Set Bucket Policy', group: S3, risk: 'destructive',
    description: 'Replace the bucket policy (can grant access to other accounts or the public)', permissions: ['s3:PutBucketPolicy'],
    inputs: [BUCKET, { name: 'policy', type: 'object', required: true, description: 'Bucket policy document (JSON)' }],
    outputs: [{ name: 'success', type: 'boolean' }],
    run: async (ctx, v) => {
      const policy = jsonText(v.policy, 'policy')
      if (!policy) throw new Error('Input "policy" is required')
      await s3(ctx, 'PutBucketPolicy', 'PUT', bucketName(v.bucket), 'policy', policy)
      return { success: true }
    },
  },
  {
    key: 's3_delete_bucket_policy', name: 'S3: Delete Bucket Policy', group: S3, risk: 'destructive',
    description: 'Remove the bucket policy', permissions: ['s3:DeleteBucketPolicy'],
    inputs: [BUCKET],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      await s3(ctx, 'DeleteBucketPolicy', 'DELETE', bucketName(v.bucket), 'policy')
      return { deleted: true }
    },
  },
  {
    key: 's3_get_bucket_versioning', name: 'S3: Get Bucket Versioning', group: S3, risk: 'read',
    description: 'Versioning status: Enabled, Suspended or empty (never enabled)', permissions: ['s3:GetBucketVersioning'],
    inputs: [BUCKET],
    outputs: [{ name: 'status', type: 'string' }, { name: 'mfa_delete', type: 'string' }],
    run: async (ctx, v) => {
      const res = await s3(ctx, 'GetBucketVersioning', 'GET', bucketName(v.bucket), 'versioning')
      const c = res.data?.VersioningConfiguration ?? {}
      return { status: typeof c.Status === 'string' ? c.Status : '', mfa_delete: typeof c.MfaDelete === 'string' ? c.MfaDelete : '' }
    },
  },
  {
    key: 's3_put_bucket_versioning', name: 'S3: Set Bucket Versioning', group: S3, risk: 'write',
    description: 'Enable or suspend versioning on a bucket', permissions: ['s3:PutBucketVersioning'],
    inputs: [BUCKET, { name: 'status', type: 'string', required: true, description: 'Enabled or Suspended', defaultValue: 'Enabled' }],
    outputs: [{ name: 'status', type: 'string' }],
    run: async (ctx, v) => {
      const raw = String(v.status ?? 'Enabled').trim().toLowerCase()
      if (raw !== 'enabled' && raw !== 'suspended') throw new Error('status must be Enabled or Suspended')
      const status = raw === 'enabled' ? 'Enabled' : 'Suspended'
      await s3(ctx, 'PutBucketVersioning', 'PUT', bucketName(v.bucket), 'versioning', `<VersioningConfiguration xmlns="${S3_NS}"><Status>${status}</Status></VersioningConfiguration>`)
      return { status }
    },
  },
  {
    key: 's3_get_public_access_block', name: 'S3: Get Public Access Block', group: S3, risk: 'read',
    description: 'The bucket\'s Block Public Access settings (configured = false when none are set)', permissions: ['s3:GetBucketPublicAccessBlock'],
    inputs: [BUCKET],
    outputs: [{ name: 'configured', type: 'boolean' }, { name: 'block_public_acls', type: 'boolean' }, { name: 'ignore_public_acls', type: 'boolean' }, { name: 'block_public_policy', type: 'boolean' }, { name: 'restrict_public_buckets', type: 'boolean' }],
    run: async (ctx, v) => {
      try {
        const res = await s3(ctx, 'GetBucketPublicAccessBlock', 'GET', bucketName(v.bucket), 'publicAccessBlock')
        const c = res.data?.PublicAccessBlockConfiguration ?? {}
        return { configured: true, ...Object.fromEntries(PAB_KEYS.map((k) => [PAB_INPUTS[k], String(c[k]) === 'true'])) }
      } catch (error) {
        if (error instanceof AwsError && error.code === 'NoSuchPublicAccessBlockConfiguration') {
          return { configured: false, ...Object.fromEntries(PAB_KEYS.map((k) => [PAB_INPUTS[k], false])) }
        }
        throw error
      }
    },
  },
  {
    key: 's3_put_public_access_block', name: 'S3: Set Public Access Block', group: S3, risk: 'destructive',
    description: 'Set the bucket\'s Block Public Access settings (all four default to true; turning any off can expose data)', permissions: ['s3:PutBucketPublicAccessBlock'],
    inputs: [
      BUCKET,
      ...PAB_KEYS.map((k) => ({ name: PAB_INPUTS[k], type: 'boolean' as const, required: false, description: k.replace(/([A-Z])/g, ' $1').trim(), defaultValue: 'true' })),
    ],
    outputs: [{ name: 'success', type: 'boolean' }, { name: 'configuration', type: 'object' }],
    run: async (ctx, v) => {
      const config = Object.fromEntries(PAB_KEYS.map((k) => [k, bool(v[PAB_INPUTS[k]]) ?? true]))
      const xml = `<PublicAccessBlockConfiguration xmlns="${S3_NS}">${PAB_KEYS.map((k) => `<${k}>${config[k]}</${k}>`).join('')}</PublicAccessBlockConfiguration>`
      await s3(ctx, 'PutBucketPublicAccessBlock', 'PUT', bucketName(v.bucket), 'publicAccessBlock', xml)
      return { success: true, configuration: Object.fromEntries(PAB_KEYS.map((k) => [PAB_INPUTS[k], config[k]])) }
    },
  },
]

// ─── CloudFormation ───

const CFN = 'CloudFormation'
const STACK = { name: 'stack_name', type: 'string' as const, required: true, description: 'Stack name or ID' }
const TEMPLATE_INPUTS = [
  { name: 'template_body', type: 'string' as const, required: false, description: 'Template body (YAML or JSON), up to 51,200 bytes' },
  { name: 'template_url', type: 'string' as const, required: false, description: 'Template in S3 (https URL) instead of a body' },
  { name: 'parameters', type: 'object' as const, required: false, description: 'Stack parameters, e.g. {"Env":"prod","InstanceType":"t3.small"}' },
  { name: 'capabilities', type: 'array' as const, required: false, description: 'CAPABILITY_IAM, CAPABILITY_NAMED_IAM, CAPABILITY_AUTO_EXPAND (templates that create IAM resources need them)' },
  { name: 'tags', type: 'object' as const, required: false, description: 'Stack tags' },
  { name: 'role_arn', type: 'string' as const, required: false, description: 'Service role CloudFormation uses for the change' },
]

function cfnTemplate(v: Record<string, any>, allowPrevious = false) {
  const body = str(v.template_body)
  const url = str(v.template_url)
  if (body && url) throw new Error('Give template_body or template_url, not both')
  if (!body && !url && !allowPrevious) throw new Error('template_body or template_url is required')
  const params = obj(v.parameters, 'parameters')
  return compact({
    TemplateBody: body,
    TemplateURL: url,
    UsePreviousTemplate: allowPrevious && !body && !url ? true : undefined,
    Parameters: params ? Object.entries(params).map(([k, val]) => ({ ParameterKey: k, ParameterValue: typeof val === 'object' ? JSON.stringify(val) : String(val) })) : undefined,
    Capabilities: list(v.capabilities),
    Tags: tagList(v.tags),
    RoleARN: str(v.role_arn),
  })
}

function shapeStack(s: any) {
  return {
    stack_name: s?.StackName ?? '',
    stack_id: s?.StackId ?? '',
    status: s?.StackStatus ?? '',
    status_reason: s?.StackStatusReason ?? '',
    created: s?.CreationTime ?? '',
    last_updated: s?.LastUpdatedTime ?? '',
    drift_status: s?.DriftInformation?.StackDriftStatus ?? '',
    outputs: Object.fromEntries(asArray(s?.Outputs).map((o: any) => [o?.OutputKey, o?.OutputValue])),
    parameters: Object.fromEntries(asArray(s?.Parameters).map((p: any) => [p?.ParameterKey, p?.ParameterValue])),
    tags: tagMap(asArray(s?.Tags)),
  }
}

const cfn = (ctx: AwsActionContext, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service: 'cloudformation', action, params: compact(params), idempotent })

export const CLOUDFORMATION_ACTIONS: AwsActionSpec[] = [
  {
    key: 'cfn_describe_stacks', name: 'CloudFormation: Describe Stacks', group: CFN, risk: 'read', paginated: true,
    description: 'Stacks (or one stack) with status, outputs, parameters and tags', permissions: ['cloudformation:DescribeStacks'],
    inputs: [{ ...STACK, required: false, description: 'Only this stack' }, ...PAGE_INPUTS],
    outputs: [{ name: 'stacks', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', items: (d) => asArray(d?.Stacks) },
        (extra) => ({ service: 'cloudformation', action: 'DescribeStacks', idempotent: true, params: compact({ StackName: str(v.stack_name), ...extra }) }))
      return { stacks: page.items.map(shapeStack), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'cfn_describe_stack_events', name: 'CloudFormation: Describe Stack Events', group: CFN, risk: 'read', paginated: true,
    description: 'Recent events of a stack, newest first (resource status changes and failure reasons)', permissions: ['cloudformation:DescribeStackEvents'],
    inputs: [STACK, ...PAGE_INPUTS],
    outputs: [{ name: 'events', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', items: (d) => asArray(d?.StackEvents) },
        (extra) => ({ service: 'cloudformation', action: 'DescribeStackEvents', idempotent: true, params: compact({ StackName: reqStr(v.stack_name, 'stack_name'), ...extra }) }))
      return { events: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'cfn_list_stack_resources', name: 'CloudFormation: List Stack Resources', group: CFN, risk: 'read', paginated: true,
    description: 'Resources of a stack with their physical IDs and status', permissions: ['cloudformation:ListStackResources'],
    inputs: [STACK, ...PAGE_INPUTS],
    outputs: [{ name: 'resources', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', items: (d) => asArray(d?.StackResourceSummaries) },
        (extra) => ({ service: 'cloudformation', action: 'ListStackResources', idempotent: true, params: compact({ StackName: reqStr(v.stack_name, 'stack_name'), ...extra }) }))
      return { resources: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'cfn_validate_template', name: 'CloudFormation: Validate Template', group: CFN, risk: 'read',
    description: 'Check a template\'s syntax and list its parameters and required capabilities', permissions: ['cloudformation:ValidateTemplate'],
    inputs: [TEMPLATE_INPUTS[0], TEMPLATE_INPUTS[1]],
    outputs: [{ name: 'valid', type: 'boolean' }, { name: 'parameters', type: 'array' }, { name: 'capabilities', type: 'array' }, { name: 'description', type: 'string' }],
    run: async (ctx, v) => {
      const t = cfnTemplate({ template_body: v.template_body, template_url: v.template_url })
      const res = await cfn(ctx, 'ValidateTemplate', { TemplateBody: t.TemplateBody, TemplateURL: t.TemplateURL }, true)
      return { valid: true, parameters: asArray(res.data?.Parameters), capabilities: asArray(res.data?.Capabilities), description: res.data?.Description ?? '' }
    },
  },
  {
    key: 'cfn_create_stack', name: 'CloudFormation: Create Stack', group: CFN, risk: 'write',
    description: 'Create a stack from a template (poll Describe Stacks for CREATE_COMPLETE)', permissions: ['cloudformation:CreateStack', 'plus the permissions for every resource in the template (or iam:PassRole for role_arn)'],
    inputs: [
      STACK, ...TEMPLATE_INPUTS,
      { name: 'on_failure', type: 'string', required: false, description: 'ROLLBACK (default), DELETE or DO_NOTHING' },
      { name: 'timeout_minutes', type: 'number', required: false, description: 'Fail the creation after this many minutes' },
      { name: 'client_request_token', type: 'string', required: false, description: 'Idempotency token' },
    ],
    outputs: [{ name: 'stack_id', type: 'string' }],
    example: { stack_name: 'team-sandbox', template_url: 'https://example-bucket.s3.amazonaws.com/sandbox.yaml', parameters: { Owner: 'ops' } },
    run: async (ctx, v) => {
      const res = await cfn(ctx, 'CreateStack', { StackName: reqStr(v.stack_name, 'stack_name'), ...cfnTemplate(v), OnFailure: str(v.on_failure), TimeoutInMinutes: int(v.timeout_minutes, 'timeout_minutes'), ClientRequestToken: str(v.client_request_token) })
      return { stack_id: res.data?.StackId ?? '' }
    },
  },
  {
    key: 'cfn_update_stack', name: 'CloudFormation: Update Stack', group: CFN, risk: 'destructive',
    description: 'Update a stack (resources may be replaced or deleted; preview with Create Change Set first). Keeps the current template when none is given',
    permissions: ['cloudformation:UpdateStack', 'plus the permissions for the changed resources'],
    inputs: [STACK, ...TEMPLATE_INPUTS, { name: 'client_request_token', type: 'string', required: false, description: 'Idempotency token' }],
    outputs: [{ name: 'stack_id', type: 'string' }, { name: 'no_changes', type: 'boolean' }],
    run: async (ctx, v) => {
      try {
        const res = await cfn(ctx, 'UpdateStack', { StackName: reqStr(v.stack_name, 'stack_name'), ...cfnTemplate(v, true), ClientRequestToken: str(v.client_request_token) })
        return { stack_id: res.data?.StackId ?? '', no_changes: false }
      } catch (error) {
        if (error instanceof AwsError && /No updates are to be performed/i.test(error.providerMessage)) return { stack_id: '', no_changes: true }
        throw error
      }
    },
  },
  {
    key: 'cfn_delete_stack', name: 'CloudFormation: Delete Stack', group: CFN, risk: 'destructive',
    description: 'Delete a stack and the resources it created (except retained ones)', permissions: ['cloudformation:DeleteStack', 'plus delete permissions for the stack\'s resources'],
    inputs: [
      STACK,
      { name: 'retain_resources', type: 'array', required: false, description: 'Logical IDs to keep (only for stacks in DELETE_FAILED)' },
      { name: 'role_arn', type: 'string', required: false, description: 'Service role for the deletion' },
    ],
    outputs: [{ name: 'deleting', type: 'boolean' }],
    run: async (ctx, v) => {
      await cfn(ctx, 'DeleteStack', { StackName: reqStr(v.stack_name, 'stack_name'), RetainResources: list(v.retain_resources), RoleARN: str(v.role_arn) })
      return { deleting: true }
    },
  },
  {
    key: 'cfn_create_change_set', name: 'CloudFormation: Create Change Set (preview)', group: CFN, risk: 'write', dryRun: true,
    description: 'Preview what a create or update would change without changing anything (then Describe / Execute Change Set)',
    permissions: ['cloudformation:CreateChangeSet'],
    inputs: [
      STACK,
      { name: 'change_set_name', type: 'string', required: true, description: 'Change set name' },
      { name: 'change_set_type', type: 'string', required: false, description: 'UPDATE (default) or CREATE (new stack)', defaultValue: 'UPDATE' },
      ...TEMPLATE_INPUTS,
    ],
    outputs: [{ name: 'change_set_id', type: 'string' }, { name: 'stack_id', type: 'string' }],
    run: async (ctx, v) => {
      const type = (str(v.change_set_type) ?? 'UPDATE').toUpperCase()
      if (!['UPDATE', 'CREATE', 'IMPORT'].includes(type)) throw new Error('change_set_type must be UPDATE or CREATE')
      const res = await cfn(ctx, 'CreateChangeSet', { StackName: reqStr(v.stack_name, 'stack_name'), ChangeSetName: reqStr(v.change_set_name, 'change_set_name'), ChangeSetType: type, ...cfnTemplate(v, type === 'UPDATE') })
      return { change_set_id: res.data?.Id ?? '', stack_id: res.data?.StackId ?? '' }
    },
  },
  {
    key: 'cfn_describe_change_set', name: 'CloudFormation: Describe Change Set', group: CFN, risk: 'read',
    description: 'The changes a change set would make (Add / Modify / Remove, and whether resources are replaced)', permissions: ['cloudformation:DescribeChangeSet'],
    inputs: [{ ...STACK, required: false, description: 'Stack name (when change_set is a name, not an ARN)' }, { name: 'change_set', type: 'string', required: true, description: 'Change set name or ARN' }],
    outputs: [{ name: 'status', type: 'string' }, { name: 'execution_status', type: 'string' }, { name: 'status_reason', type: 'string' }, { name: 'changes', type: 'array' }],
    run: async (ctx, v) => {
      const res = await cfn(ctx, 'DescribeChangeSet', { ChangeSetName: reqStr(v.change_set, 'change_set'), StackName: str(v.stack_name) }, true)
      const changes = asArray(res.data?.Changes).map((c: any) => {
        const r = c?.ResourceChange ?? {}
        return { action: r.Action ?? '', logical_id: r.LogicalResourceId ?? '', physical_id: r.PhysicalResourceId ?? '', resource_type: r.ResourceType ?? '', replacement: r.Replacement ?? '' }
      })
      return { status: res.data?.Status ?? '', execution_status: res.data?.ExecutionStatus ?? '', status_reason: res.data?.StatusReason ?? '', changes }
    },
  },
  {
    key: 'cfn_execute_change_set', name: 'CloudFormation: Execute Change Set', group: CFN, risk: 'destructive',
    description: 'Apply a previewed change set to its stack', permissions: ['cloudformation:ExecuteChangeSet', 'plus the permissions for the changed resources'],
    inputs: [{ ...STACK, required: false, description: 'Stack name (when change_set is a name, not an ARN)' }, { name: 'change_set', type: 'string', required: true, description: 'Change set name or ARN' }],
    outputs: [{ name: 'executing', type: 'boolean' }],
    run: async (ctx, v) => {
      await cfn(ctx, 'ExecuteChangeSet', { ChangeSetName: reqStr(v.change_set, 'change_set'), StackName: str(v.stack_name) })
      return { executing: true }
    },
  },
]
