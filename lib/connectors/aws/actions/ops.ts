/**
 * Systems Manager (Run Command, Parameter Store), Secrets Manager,
 * CloudWatch alarms / metrics, CloudWatch Logs, Cost Explorer,
 * Organizations and STS.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import type { AwsActionContext, AwsActionSpec } from './types'
import { PAGE_INPUTS, bool, compact, ec2Filters, int, list, num, obj, paginate, reqStr, str } from './helpers'
import { tagList } from '../query'
import { asArray } from '../xml'
import { AwsError } from '../errors'

const json = (ctx: AwsActionContext, service: string, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service, action, params: compact(params), idempotent })

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** How long a call may wait for a result: the asked seconds, inside the caller's budget (minus 5 s for the last request). */
function waitBudgetMs(ctx: AwsActionContext, seconds: number | undefined): number {
  const asked = Math.max(0, Math.min(seconds ?? 0, 300)) * 1000
  const budget = Math.max(0, (ctx.options.timeoutMs ?? 30_000) - 5_000)
  return Math.min(asked, budget)
}

function isoTime(value: unknown, name: string, fallbackMs: number): Date {
  const s = str(value)
  if (!s) return new Date(fallbackMs)
  const relative = /^-(\d+)\s*(m|h|d)$/.exec(s)
  if (relative) {
    const n = Number(relative[1])
    const unit = relative[2] === 'm' ? 60_000 : relative[2] === 'h' ? 3_600_000 : 86_400_000
    return new Date(Date.now() - n * unit)
  }
  const t = Date.parse(s)
  if (!Number.isFinite(t)) throw new Error(`Input "${name}" must be an ISO date-time (or relative, e.g. -1h, -30m, -7d)`)
  return new Date(t)
}

function dimensions(value: unknown): Array<{ Name: string; Value: string }> {
  const o = obj(value, 'dimensions')
  return o ? Object.entries(o).map(([Name, v]) => ({ Name, Value: String(v) })) : []
}

// ─── Systems Manager ───

const SSM = 'Systems Manager'
const SSM_TERMINAL = new Set(['Success', 'Cancelled', 'TimedOut', 'Failed', 'Cancelling', 'Undeliverable', 'Terminated', 'InvalidPlatform', 'AccessDenied', 'DeliveryTimedOut', 'ExecutionTimedOut'])

/** Parameter Store values: SecureString values are only ever returned under secret_value (masked in logs and run history). */
function shapeParameter(p: any) {
  const secure = p?.Type === 'SecureString'
  return {
    name: p?.Name ?? '', type: p?.Type ?? '', version: p?.Version ?? null, last_modified: p?.LastModifiedDate ?? '', arn: p?.ARN ?? '',
    value: secure ? '' : (p?.Value ?? ''),
    ...(secure ? { secret_value: p?.Value ?? '' } : {}),
  }
}

function shapeInvocation(d: any) {
  return {
    status: d?.Status ?? '', status_details: d?.StatusDetails ?? '', response_code: d?.ResponseCode ?? null,
    stdout: d?.StandardOutputContent ?? '', stderr: d?.StandardErrorContent ?? '',
  }
}

export const SSM_ACTIONS: AwsActionSpec[] = [
  {
    key: 'ssm_send_command', name: 'Systems Manager: Run Command', group: SSM, risk: 'destructive',
    description: 'Run shell or PowerShell commands on managed instances (by ID or tag). Optionally waits for a single instance\'s output',
    permissions: ['ssm:SendCommand', 'ssm:GetCommandInvocation (to wait)'],
    inputs: [
      { name: 'instance_ids', type: 'array', required: false, description: 'Managed instance IDs' },
      { name: 'targets', type: 'object', required: false, description: 'Target by tag instead, e.g. {"tag:role":["web"]}' },
      { name: 'commands', type: 'array', required: false, description: 'Commands to run (one per line or a JSON array)' },
      { name: 'document_name', type: 'string', required: false, description: 'SSM document: AWS-RunShellScript (Linux) or AWS-RunPowerShellScript (Windows)', defaultValue: 'AWS-RunShellScript' },
      { name: 'parameters', type: 'object', required: false, description: 'Document parameters (overrides commands), e.g. {"commands":["uptime"]}' },
      { name: 'comment', type: 'string', required: false, description: 'Comment (shown in the console)' },
      { name: 'timeout_seconds', type: 'number', required: false, description: 'Seconds the command may run on the instance' },
      { name: 'wait_seconds', type: 'number', required: false, description: 'Wait up to this long for the result (one instance only; limited by the step timeout)', defaultValue: '0' },
    ],
    outputs: [{ name: 'command_id', type: 'string' }, { name: 'status', type: 'string' }, { name: 'stdout', type: 'string' }, { name: 'stderr', type: 'string' }, { name: 'response_code', type: 'number' }],
    example: { instance_ids: ['i-0123456789abcdef0'], commands: ['systemctl restart nginx'], wait_seconds: 20 },
    run: async (ctx, v) => {
      const ids = list(v.instance_ids)
      const targets = ec2Filters(v.targets).map((f) => ({ Key: f.Name, Values: f.Value }))
      if (!ids.length && !targets.length) throw new Error('Give instance_ids or targets')
      const params = obj(v.parameters, 'parameters') ?? (list(v.commands).length ? { commands: list(v.commands) } : undefined)
      if (!params) throw new Error('Give commands or parameters')
      const res = await json(ctx, 'ssm', 'SendCommand', {
        InstanceIds: ids, Targets: targets, DocumentName: str(v.document_name) ?? 'AWS-RunShellScript',
        Parameters: Object.fromEntries(Object.entries(params).map(([k, val]) => [k, Array.isArray(val) ? val.map(String) : [String(val)]])),
        Comment: str(v.comment)?.slice(0, 100), TimeoutSeconds: int(v.timeout_seconds, 'timeout_seconds'),
      })
      const command = res.data?.Command ?? {}
      const commandId = command.CommandId ?? ''
      const out: Record<string, any> = { command_id: commandId, status: command.Status ?? '', stdout: '', stderr: '', response_code: null }
      const wait = waitBudgetMs(ctx, num(v.wait_seconds, 'wait_seconds'))
      if (!wait || ids.length !== 1 || !commandId) return out
      const sleep = ctx.options.sleep ?? defaultSleep
      const deadline = Date.now() + wait
      for (let i = 0; i < Math.floor(wait / 2000) && Date.now() + 2000 <= deadline; i++) {
        await sleep(2000)
        try {
          const inv = await json(ctx, 'ssm', 'GetCommandInvocation', { CommandId: commandId, InstanceId: ids[0] }, true)
          Object.assign(out, shapeInvocation(inv.data))
          if (SSM_TERMINAL.has(inv.data?.Status)) break
        } catch (error) {
          // The invocation is not registered for a moment after SendCommand.
          if (!(error instanceof AwsError && error.code === 'InvocationDoesNotExist')) throw error
        }
      }
      return out
    },
  },
  {
    key: 'ssm_get_command_invocation', name: 'Systems Manager: Get Command Result', group: SSM, risk: 'read',
    description: 'Status and output of a command on one instance', permissions: ['ssm:GetCommandInvocation'],
    inputs: [{ name: 'command_id', type: 'string', required: true, description: 'Command ID' }, { name: 'instance_id', type: 'string', required: true, description: 'Instance ID' }],
    outputs: [{ name: 'status', type: 'string' }, { name: 'status_details', type: 'string' }, { name: 'response_code', type: 'number' }, { name: 'stdout', type: 'string' }, { name: 'stderr', type: 'string' }],
    run: async (ctx, v) => {
      const res = await json(ctx, 'ssm', 'GetCommandInvocation', { CommandId: reqStr(v.command_id, 'command_id'), InstanceId: reqStr(v.instance_id, 'instance_id') }, true)
      return shapeInvocation(res.data)
    },
  },
  {
    key: 'ssm_list_command_invocations', name: 'Systems Manager: List Command Results', group: SSM, risk: 'read', paginated: true,
    description: 'Per-instance status (and output) of a command sent to many instances', permissions: ['ssm:ListCommandInvocations'],
    inputs: [{ name: 'command_id', type: 'string', required: true, description: 'Command ID' }, ...PAGE_INPUTS],
    outputs: [{ name: 'invocations', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxResults', maxLimit: 50, items: (d) => asArray(d?.CommandInvocations) },
        (extra) => ({ service: 'ssm', action: 'ListCommandInvocations', idempotent: true, params: { CommandId: reqStr(v.command_id, 'command_id'), Details: true, ...extra } }))
      const invocations = page.items.map((i: any) => ({
        instance_id: i?.InstanceId ?? '', status: i?.Status ?? '', status_details: i?.StatusDetails ?? '',
        stdout: asArray(i?.CommandPlugins).map((p: any) => p?.Output ?? '').join('\n'),
        response_code: asArray(i?.CommandPlugins)[0]?.ResponseCode ?? null,
      }))
      return { invocations, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ssm_get_parameter', name: 'Parameter Store: Get Parameter', group: SSM, risk: 'read',
    description: 'Read a parameter. SecureString values (with decrypt) come back in secret_value, masked in logs and run history',
    permissions: ['ssm:GetParameter', 'kms:Decrypt (SecureString with decrypt)'],
    secretOutputs: ['secret_value'],
    inputs: [
      { name: 'name', type: 'string', required: true, description: 'Parameter name, e.g. /app/prod/db-host' },
      { name: 'decrypt', type: 'boolean', required: false, description: 'Decrypt SecureString values', defaultValue: 'false' },
    ],
    outputs: [{ name: 'name', type: 'string' }, { name: 'type', type: 'string' }, { name: 'value', type: 'string' }, { name: 'secret_value', type: 'string' }, { name: 'version', type: 'number' }, { name: 'last_modified', type: 'string' }, { name: 'arn', type: 'string' }],
    run: async (ctx, v) => {
      const res = await json(ctx, 'ssm', 'GetParameter', { Name: reqStr(v.name, 'name'), WithDecryption: bool(v.decrypt) === true }, true)
      return shapeParameter(res.data?.Parameter)
    },
  },
  {
    key: 'ssm_get_parameters_by_path', name: 'Parameter Store: Get Parameters by Path', group: SSM, risk: 'read', paginated: true,
    description: 'Read every parameter under a path (SecureString values in secret_value)',
    permissions: ['ssm:GetParametersByPath', 'kms:Decrypt (SecureString with decrypt)'],
    secretOutputs: ['parameters[].secret_value'],
    inputs: [
      { name: 'path', type: 'string', required: true, description: 'Path, e.g. /app/prod/' },
      { name: 'recursive', type: 'boolean', required: false, description: 'Include nested paths', defaultValue: 'true' },
      { name: 'decrypt', type: 'boolean', required: false, description: 'Decrypt SecureString values', defaultValue: 'false' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'parameters', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxResults', maxLimit: 10, items: (d) => asArray(d?.Parameters) },
        (extra) => ({ service: 'ssm', action: 'GetParametersByPath', idempotent: true, params: { Path: reqStr(v.path, 'path'), Recursive: bool(v.recursive) ?? true, WithDecryption: bool(v.decrypt) === true, ...extra } }))
      return { parameters: page.items.map(shapeParameter), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ssm_put_parameter', name: 'Parameter Store: Put Parameter', group: SSM, risk: 'destructive',
    description: 'Create or update a parameter. Put secrets in secret_value (stored as SecureString, masked in logs); plain settings in value',
    permissions: ['ssm:PutParameter', 'kms:Encrypt (SecureString with a customer key)'],
    inputs: [
      { name: 'name', type: 'string', required: true, description: 'Parameter name, e.g. /app/prod/feature-flag' },
      { name: 'value', type: 'string', required: false, description: 'Plain value (String / StringList)' },
      { name: 'secret_value', type: 'string', required: false, description: 'Secret value (stored as SecureString)' },
      { name: 'type', type: 'string', required: false, description: 'String, StringList or SecureString (default: SecureString for secret_value, else String)' },
      { name: 'overwrite', type: 'boolean', required: false, description: 'Replace an existing parameter', defaultValue: 'false' },
      { name: 'description', type: 'string', required: false, description: 'Description' },
      { name: 'kms_key_id', type: 'string', required: false, description: 'KMS key for SecureString (default: aws/ssm)' },
      { name: 'tags', type: 'object', required: false, description: 'Tags (new parameters only)' },
    ],
    outputs: [{ name: 'version', type: 'number' }, { name: 'tier', type: 'string' }],
    run: async (ctx, v) => {
      const secret = typeof v.secret_value === 'string' ? v.secret_value : str(v.secret_value)
      const plain = typeof v.value === 'string' ? v.value : str(v.value)
      if ((secret === undefined || secret === '') === (plain === undefined || plain === '')) throw new Error('Give exactly one of value or secret_value')
      const type = str(v.type) ?? (secret ? 'SecureString' : 'String')
      if (!['String', 'StringList', 'SecureString'].includes(type)) throw new Error('type must be String, StringList or SecureString')
      if (secret && type !== 'SecureString') throw new Error('secret_value is stored as SecureString: leave type empty or set SecureString')
      if (plain && type === 'SecureString') throw new Error('Use secret_value for a SecureString parameter')
      const overwrite = bool(v.overwrite) === true
      const res = await json(ctx, 'ssm', 'PutParameter', {
        Name: reqStr(v.name, 'name'), Value: secret || plain, Type: type, Overwrite: overwrite || undefined, Description: str(v.description),
        KeyId: type === 'SecureString' ? str(v.kms_key_id) : undefined, Tags: overwrite ? undefined : tagList(v.tags),
      })
      return { version: res.data?.Version ?? null, tier: res.data?.Tier ?? '' }
    },
  },
  {
    key: 'ssm_delete_parameter', name: 'Parameter Store: Delete Parameter', group: SSM, risk: 'destructive',
    description: 'Delete a parameter', permissions: ['ssm:DeleteParameter'],
    inputs: [{ name: 'name', type: 'string', required: true, description: 'Parameter name' }],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      await json(ctx, 'ssm', 'DeleteParameter', { Name: reqStr(v.name, 'name') })
      return { deleted: true }
    },
  },
]

// ─── Secrets Manager ───

const SM = 'Secrets Manager'
const SECRET_ID = { name: 'secret_id', type: 'string' as const, required: true, description: 'Secret name or ARN' }

export const SECRETS_MANAGER_ACTIONS: AwsActionSpec[] = [
  {
    key: 'secretsmanager_list_secrets', name: 'Secrets Manager: List Secrets', group: SM, risk: 'read', paginated: true,
    description: 'List secrets (names, descriptions, rotation and last-changed dates; never values)', permissions: ['secretsmanager:ListSecrets'],
    inputs: [{ name: 'name_prefix', type: 'string', required: false, description: 'Only names starting with this' }, ...PAGE_INPUTS],
    outputs: [{ name: 'secrets', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const prefix = str(v.name_prefix)
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxResults', maxLimit: 100, items: (d) => asArray(d?.SecretList) },
        (extra) => ({ service: 'secretsmanager', action: 'ListSecrets', idempotent: true, params: compact({ Filters: prefix ? [{ Key: 'name', Values: [prefix] }] : undefined, ...extra }) }))
      return { secrets: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'secretsmanager_describe_secret', name: 'Secrets Manager: Describe Secret', group: SM, risk: 'read',
    description: 'A secret\'s metadata: rotation, versions, tags, last accessed (not the value)', permissions: ['secretsmanager:DescribeSecret'],
    inputs: [SECRET_ID],
    outputs: [{ name: 'secret', type: 'object' }, { name: 'rotation_enabled', type: 'boolean' }, { name: 'last_rotated', type: 'string' }],
    run: async (ctx, v) => {
      const res = await json(ctx, 'secretsmanager', 'DescribeSecret', { SecretId: reqStr(v.secret_id, 'secret_id') }, true)
      return { secret: res.data ?? {}, rotation_enabled: res.data?.RotationEnabled === true, last_rotated: res.data?.LastRotatedDate ?? '' }
    },
  },
  {
    key: 'secretsmanager_get_secret_value', name: 'Secrets Manager: Get Secret Value', group: SM, risk: 'read',
    description: 'Read a secret value. Returned in secret_string (and secret_json when it is JSON), masked in logs and run history',
    permissions: ['secretsmanager:GetSecretValue', 'kms:Decrypt (customer-managed key)'],
    secretOutputs: ['secret_string', 'secret_json', 'secret_binary'],
    inputs: [SECRET_ID, { name: 'version_stage', type: 'string', required: false, description: 'AWSCURRENT (default), AWSPREVIOUS or a custom stage' }, { name: 'version_id', type: 'string', required: false, description: 'A specific version' }],
    outputs: [{ name: 'secret_string', type: 'string' }, { name: 'secret_json', type: 'object' }, { name: 'secret_binary', type: 'string' }, { name: 'name', type: 'string' }, { name: 'arn', type: 'string' }, { name: 'version_id', type: 'string' }, { name: 'version_stages', type: 'array' }],
    run: async (ctx, v) => {
      const res = await json(ctx, 'secretsmanager', 'GetSecretValue', { SecretId: reqStr(v.secret_id, 'secret_id'), VersionStage: str(v.version_stage), VersionId: str(v.version_id) }, true)
      const d = res.data ?? {}
      let parsed: unknown = null
      if (typeof d.SecretString === 'string' && /^\s*[{[]/.test(d.SecretString)) {
        try { parsed = JSON.parse(d.SecretString) } catch { parsed = null }
      }
      return {
        secret_string: d.SecretString ?? '', secret_json: parsed, secret_binary: d.SecretBinary ?? '',
        name: d.Name ?? '', arn: d.ARN ?? '', version_id: d.VersionId ?? '', version_stages: asArray(d.VersionStages),
      }
    },
  },
  {
    key: 'secretsmanager_create_secret', name: 'Secrets Manager: Create Secret', group: SM, risk: 'destructive',
    description: 'Create a secret (the value is masked in logs and run history)', permissions: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource', 'kms:GenerateDataKey (customer-managed key)'],
    inputs: [
      { name: 'name', type: 'string', required: true, description: 'Secret name, e.g. prod/app/db' },
      { name: 'secret_string', type: 'string', required: true, description: 'Secret value (text or JSON)' },
      { name: 'description', type: 'string', required: false, description: 'Description' },
      { name: 'kms_key_id', type: 'string', required: false, description: 'KMS key (default: aws/secretsmanager)' },
      { name: 'tags', type: 'object', required: false, description: 'Tags' },
    ],
    outputs: [{ name: 'arn', type: 'string' }, { name: 'name', type: 'string' }, { name: 'version_id', type: 'string' }],
    run: async (ctx, v) => {
      const value = typeof v.secret_string === 'object' && v.secret_string !== null ? JSON.stringify(v.secret_string) : String(v.secret_string ?? '')
      if (!value) throw new Error('Input "secret_string" is required')
      const res = await json(ctx, 'secretsmanager', 'CreateSecret', { Name: reqStr(v.name, 'name'), SecretString: value, Description: str(v.description), KmsKeyId: str(v.kms_key_id), Tags: tagList(v.tags), ClientRequestToken: globalThis.crypto.randomUUID() })
      return { arn: res.data?.ARN ?? '', name: res.data?.Name ?? '', version_id: res.data?.VersionId ?? '' }
    },
  },
  {
    key: 'secretsmanager_put_secret_value', name: 'Secrets Manager: Put Secret Value', group: SM, risk: 'destructive',
    description: 'Store a new value for a secret (becomes AWSCURRENT; the old one AWSPREVIOUS)', permissions: ['secretsmanager:PutSecretValue', 'kms:GenerateDataKey (customer-managed key)'],
    inputs: [SECRET_ID, { name: 'secret_string', type: 'string', required: true, description: 'New secret value (text or JSON)' }],
    outputs: [{ name: 'arn', type: 'string' }, { name: 'version_id', type: 'string' }, { name: 'version_stages', type: 'array' }],
    run: async (ctx, v) => {
      const value = typeof v.secret_string === 'object' && v.secret_string !== null ? JSON.stringify(v.secret_string) : String(v.secret_string ?? '')
      if (!value) throw new Error('Input "secret_string" is required')
      const res = await json(ctx, 'secretsmanager', 'PutSecretValue', { SecretId: reqStr(v.secret_id, 'secret_id'), SecretString: value, ClientRequestToken: globalThis.crypto.randomUUID() })
      return { arn: res.data?.ARN ?? '', version_id: res.data?.VersionId ?? '', version_stages: asArray(res.data?.VersionStages) }
    },
  },
  {
    key: 'secretsmanager_rotate_secret', name: 'Secrets Manager: Rotate Secret', group: SM, risk: 'destructive',
    description: 'Rotate a secret now with its rotation function (or set up rotation)', permissions: ['secretsmanager:RotateSecret', 'lambda:InvokeFunction (rotation function)'],
    inputs: [
      SECRET_ID,
      { name: 'rotation_lambda_arn', type: 'string', required: false, description: 'Rotation function ARN (only to set or change it)' },
      { name: 'rotate_after_days', type: 'number', required: false, description: 'Rotation schedule in days (only to set or change it)' },
      { name: 'rotate_immediately', type: 'boolean', required: false, description: 'Rotate now (default true)', defaultValue: 'true' },
    ],
    outputs: [{ name: 'arn', type: 'string' }, { name: 'version_id', type: 'string' }],
    run: async (ctx, v) => {
      const days = int(v.rotate_after_days, 'rotate_after_days')
      const res = await json(ctx, 'secretsmanager', 'RotateSecret', {
        SecretId: reqStr(v.secret_id, 'secret_id'), RotationLambdaARN: str(v.rotation_lambda_arn), RotationRules: days ? { AutomaticallyAfterDays: days } : undefined,
        RotateImmediately: bool(v.rotate_immediately) ?? true, ClientRequestToken: globalThis.crypto.randomUUID(),
      })
      return { arn: res.data?.ARN ?? '', version_id: res.data?.VersionId ?? '' }
    },
  },
  {
    key: 'secretsmanager_delete_secret', name: 'Secrets Manager: Delete Secret', group: SM, risk: 'destructive',
    description: 'Schedule a secret for deletion after a recovery window (7–30 days), or delete it immediately', permissions: ['secretsmanager:DeleteSecret'],
    inputs: [
      SECRET_ID,
      { name: 'recovery_window_days', type: 'number', required: false, description: 'Days before deletion (7–30)', defaultValue: '30' },
      { name: 'force_without_recovery', type: 'boolean', required: false, description: 'Delete immediately with no way to restore it', defaultValue: 'false' },
    ],
    outputs: [{ name: 'arn', type: 'string' }, { name: 'deletion_date', type: 'string' }],
    run: async (ctx, v) => {
      const force = bool(v.force_without_recovery) === true
      const days = int(v.recovery_window_days, 'recovery_window_days') ?? 30
      if (!force && (days < 7 || days > 30)) throw new Error('recovery_window_days must be 7–30')
      const res = await json(ctx, 'secretsmanager', 'DeleteSecret', { SecretId: reqStr(v.secret_id, 'secret_id'), ...(force ? { ForceDeleteWithoutRecovery: true } : { RecoveryWindowInDays: days }) })
      return { arn: res.data?.ARN ?? '', deletion_date: res.data?.DeletionDate != null ? String(res.data.DeletionDate) : '' }
    },
  },
]

// ─── CloudWatch ───

const CW = 'CloudWatch'
const cw = (ctx: AwsActionContext, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service: 'monitoring', action, params: compact(params), idempotent, iamAction: `cloudwatch:${action}` })

export const CLOUDWATCH_ACTIONS: AwsActionSpec[] = [
  {
    key: 'cloudwatch_describe_alarms', name: 'CloudWatch: Describe Alarms', group: CW, risk: 'read', paginated: true,
    description: 'Metric and composite alarms with their state (optionally only ALARM ones)', permissions: ['cloudwatch:DescribeAlarms'],
    inputs: [
      { name: 'alarm_names', type: 'array', required: false, description: 'Only these alarms' },
      { name: 'name_prefix', type: 'string', required: false, description: 'Only names starting with this' },
      { name: 'state', type: 'string', required: false, description: 'OK, ALARM or INSUFFICIENT_DATA' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'metric_alarms', type: 'array' }, { name: 'composite_alarms', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const composite: any[] = []
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxRecords', maxLimit: 100, items: (d) => { composite.push(...asArray(d?.CompositeAlarms)); return asArray(d?.MetricAlarms) } },
        (extra) => ({ service: 'monitoring', action: 'DescribeAlarms', idempotent: true, iamAction: 'cloudwatch:DescribeAlarms', params: compact({ AlarmNames: list(v.alarm_names), AlarmNamePrefix: str(v.name_prefix), StateValue: str(v.state), AlarmTypes: ['MetricAlarm', 'CompositeAlarm'], ...extra }) }))
      return { metric_alarms: page.items, composite_alarms: composite, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'cloudwatch_set_alarm_state', name: 'CloudWatch: Set Alarm State', group: CW, risk: 'write',
    description: 'Set an alarm\'s state temporarily (test its actions; the next evaluation resets it)', permissions: ['cloudwatch:SetAlarmState'],
    inputs: [
      { name: 'alarm_name', type: 'string', required: true, description: 'Alarm name' },
      { name: 'state', type: 'string', required: true, description: 'OK, ALARM or INSUFFICIENT_DATA' },
      { name: 'reason', type: 'string', required: true, description: 'Reason (shown in history)' },
    ],
    outputs: [{ name: 'success', type: 'boolean' }],
    run: async (ctx, v) => {
      await cw(ctx, 'SetAlarmState', { AlarmName: reqStr(v.alarm_name, 'alarm_name'), StateValue: reqStr(v.state, 'state'), StateReason: reqStr(v.reason, 'reason') })
      return { success: true }
    },
  },
  {
    key: 'cloudwatch_set_alarm_actions', name: 'CloudWatch: Enable or Disable Alarm Actions', group: CW, risk: 'write',
    description: 'Mute (or unmute) the notifications and actions of alarms, e.g. during maintenance', permissions: ['cloudwatch:EnableAlarmActions', 'cloudwatch:DisableAlarmActions'],
    inputs: [{ name: 'alarm_names', type: 'array', required: true, description: 'Alarm names' }, { name: 'enabled', type: 'boolean', required: true, description: 'true to enable, false to disable' }],
    outputs: [{ name: 'success', type: 'boolean' }, { name: 'enabled', type: 'boolean' }],
    run: async (ctx, v) => {
      const names = list(v.alarm_names)
      if (!names.length) throw new Error('Input "alarm_names" is required')
      const enabled = bool(v.enabled)
      if (enabled === undefined) throw new Error('Input "enabled" must be true or false')
      await cw(ctx, enabled ? 'EnableAlarmActions' : 'DisableAlarmActions', { AlarmNames: names })
      return { success: true, enabled }
    },
  },
  {
    key: 'cloudwatch_put_metric_alarm', name: 'CloudWatch: Create or Update Alarm', group: CW, risk: 'write',
    description: 'Create or replace a metric alarm', permissions: ['cloudwatch:PutMetricAlarm'],
    inputs: [
      { name: 'alarm_name', type: 'string', required: true, description: 'Alarm name' },
      { name: 'namespace', type: 'string', required: true, description: 'Metric namespace, e.g. AWS/EC2' },
      { name: 'metric_name', type: 'string', required: true, description: 'Metric, e.g. CPUUtilization' },
      { name: 'dimensions', type: 'object', required: false, description: 'Dimensions, e.g. {"InstanceId":"i-0123456789abcdef0"}' },
      { name: 'statistic', type: 'string', required: false, description: 'Average, Sum, Minimum, Maximum or SampleCount', defaultValue: 'Average' },
      { name: 'period_seconds', type: 'number', required: false, description: 'Period (seconds)', defaultValue: '300' },
      { name: 'evaluation_periods', type: 'number', required: false, description: 'Periods to evaluate', defaultValue: '1' },
      { name: 'threshold', type: 'number', required: true, description: 'Threshold' },
      { name: 'comparison', type: 'string', required: false, description: 'GreaterThanThreshold, GreaterThanOrEqualToThreshold, LessThanThreshold, LessThanOrEqualToThreshold', defaultValue: 'GreaterThanThreshold' },
      { name: 'alarm_actions', type: 'array', required: false, description: 'SNS topic / action ARNs to run in ALARM' },
      { name: 'description', type: 'string', required: false, description: 'Description' },
      { name: 'treat_missing_data', type: 'string', required: false, description: 'missing, notBreaching, breaching or ignore' },
    ],
    outputs: [{ name: 'success', type: 'boolean' }],
    run: async (ctx, v) => {
      const threshold = num(v.threshold, 'threshold')
      if (threshold === undefined) throw new Error('Input "threshold" is required')
      await cw(ctx, 'PutMetricAlarm', {
        AlarmName: reqStr(v.alarm_name, 'alarm_name'), Namespace: reqStr(v.namespace, 'namespace'), MetricName: reqStr(v.metric_name, 'metric_name'),
        Dimensions: dimensions(v.dimensions), Statistic: str(v.statistic) ?? 'Average', Period: int(v.period_seconds, 'period_seconds') ?? 300,
        EvaluationPeriods: int(v.evaluation_periods, 'evaluation_periods') ?? 1, Threshold: threshold, ComparisonOperator: str(v.comparison) ?? 'GreaterThanThreshold',
        AlarmActions: list(v.alarm_actions), AlarmDescription: str(v.description), TreatMissingData: str(v.treat_missing_data),
      })
      return { success: true }
    },
  },
  {
    key: 'cloudwatch_delete_alarms', name: 'CloudWatch: Delete Alarms', group: CW, risk: 'destructive',
    description: 'Delete alarms', permissions: ['cloudwatch:DeleteAlarms'],
    inputs: [{ name: 'alarm_names', type: 'array', required: true, description: 'Alarm names (up to 100)' }],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      const names = list(v.alarm_names)
      if (!names.length) throw new Error('Input "alarm_names" is required')
      await cw(ctx, 'DeleteAlarms', { AlarmNames: names })
      return { deleted: true }
    },
  },
  {
    key: 'cloudwatch_get_metric_statistics', name: 'CloudWatch: Get Metric Statistics', group: CW, risk: 'read',
    description: 'Datapoints of a metric over a time range (e.g. average CPU of an instance over the last hour)', permissions: ['cloudwatch:GetMetricStatistics'],
    inputs: [
      { name: 'namespace', type: 'string', required: true, description: 'Namespace, e.g. AWS/EC2' },
      { name: 'metric_name', type: 'string', required: true, description: 'Metric, e.g. CPUUtilization' },
      { name: 'dimensions', type: 'object', required: false, description: 'Dimensions, e.g. {"InstanceId":"i-0123456789abcdef0"}' },
      { name: 'start_time', type: 'string', required: false, description: 'ISO time or relative (-1h, -30m, -7d); default -1h', defaultValue: '-1h' },
      { name: 'end_time', type: 'string', required: false, description: 'ISO time (default now)' },
      { name: 'period_seconds', type: 'number', required: false, description: 'Period (seconds)', defaultValue: '300' },
      { name: 'statistics', type: 'array', required: false, description: 'Average, Sum, Minimum, Maximum, SampleCount', defaultValue: 'Average' },
      { name: 'unit', type: 'string', required: false, description: 'Unit filter, e.g. Percent' },
    ],
    outputs: [{ name: 'label', type: 'string' }, { name: 'datapoints', type: 'array' }],
    example: { namespace: 'AWS/EC2', metric_name: 'CPUUtilization', dimensions: { InstanceId: 'i-0123456789abcdef0' }, start_time: '-3h' },
    run: async (ctx, v) => {
      const end = isoTime(v.end_time, 'end_time', Date.now())
      const start = isoTime(v.start_time ?? '-1h', 'start_time', end.getTime() - 3_600_000)
      const res = await cw(ctx, 'GetMetricStatistics', {
        Namespace: reqStr(v.namespace, 'namespace'), MetricName: reqStr(v.metric_name, 'metric_name'), Dimensions: dimensions(v.dimensions),
        StartTime: start.toISOString(), EndTime: end.toISOString(), Period: int(v.period_seconds, 'period_seconds') ?? 300,
        Statistics: list(v.statistics ?? 'Average'), Unit: str(v.unit),
      }, true)
      const datapoints = asArray(res.data?.Datapoints)
        .map((d: any) => Object.fromEntries(Object.entries(d ?? {}).map(([k, val]) => [k, k === 'Timestamp' || k === 'Unit' ? val : Number(val)])))
        .sort((a: any, b: any) => String(a.Timestamp).localeCompare(String(b.Timestamp)))
      return { label: res.data?.Label ?? '', datapoints }
    },
  },
  {
    key: 'cloudwatch_list_metrics', name: 'CloudWatch: List Metrics', group: CW, risk: 'read', paginated: true,
    description: 'Find metrics by namespace, name or dimension', permissions: ['cloudwatch:ListMetrics'],
    inputs: [
      { name: 'namespace', type: 'string', required: false, description: 'Namespace, e.g. AWS/Lambda' },
      { name: 'metric_name', type: 'string', required: false, description: 'Metric name' },
      { name: 'dimensions', type: 'object', required: false, description: 'Dimension filter, e.g. {"FunctionName":"nightly-report"}' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'metrics', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', items: (d) => asArray(d?.Metrics) },
        (extra) => ({ service: 'monitoring', action: 'ListMetrics', idempotent: true, iamAction: 'cloudwatch:ListMetrics', params: compact({ Namespace: str(v.namespace), MetricName: str(v.metric_name), Dimensions: dimensions(v.dimensions), ...extra }) }))
      return { metrics: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'cloudwatch_put_metric_data', name: 'CloudWatch: Publish Metric', group: CW, risk: 'write',
    description: 'Publish a custom metric value (e.g. approvals waiting, process duration)', permissions: ['cloudwatch:PutMetricData'],
    inputs: [
      { name: 'namespace', type: 'string', required: true, description: 'Custom namespace (not AWS/…), e.g. UserTasks/Approvals' },
      { name: 'metric_name', type: 'string', required: true, description: 'Metric name' },
      { name: 'value', type: 'number', required: true, description: 'Value' },
      { name: 'unit', type: 'string', required: false, description: 'Count, Seconds, Percent, …', defaultValue: 'Count' },
      { name: 'dimensions', type: 'object', required: false, description: 'Dimensions, e.g. {"Process":"purchase-order"}' },
    ],
    outputs: [{ name: 'success', type: 'boolean' }],
    run: async (ctx, v) => {
      const namespace = reqStr(v.namespace, 'namespace')
      if (/^AWS\//.test(namespace)) throw new Error('Custom metrics cannot use an AWS/ namespace')
      const value = num(v.value, 'value')
      if (value === undefined) throw new Error('Input "value" is required')
      await cw(ctx, 'PutMetricData', { Namespace: namespace, MetricData: [compact({ MetricName: reqStr(v.metric_name, 'metric_name'), Value: value, Unit: str(v.unit) ?? 'Count', Dimensions: dimensions(v.dimensions) })] })
      return { success: true }
    },
  },
]

// ─── CloudWatch Logs ───

const LOGS = 'CloudWatch Logs'
const LOGS_TERMINAL = new Set(['Complete', 'Failed', 'Cancelled', 'Timeout', 'Unknown'])

function queryRows(results: unknown): Array<Record<string, string>> {
  return asArray(results as any).map((row: any) => Object.fromEntries(asArray(row).filter((c: any) => c?.field && c.field !== '@ptr').map((c: any) => [c.field, c.value ?? ''])))
}

export const LOGS_ACTIONS: AwsActionSpec[] = [
  {
    key: 'logs_describe_log_groups', name: 'CloudWatch Logs: List Log Groups', group: LOGS, risk: 'read', paginated: true,
    description: 'List log groups with retention and stored bytes', permissions: ['logs:DescribeLogGroups'],
    inputs: [{ name: 'name_prefix', type: 'string', required: false, description: 'Only names starting with this, e.g. /aws/lambda/' }, ...PAGE_INPUTS],
    outputs: [{ name: 'log_groups', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'nextToken', tokenOut: 'nextToken', limitIn: 'limit', maxLimit: 50, items: (d) => asArray(d?.logGroups) },
        (extra) => ({ service: 'logs', action: 'DescribeLogGroups', idempotent: true, params: compact({ logGroupNamePrefix: str(v.name_prefix), ...extra }) }))
      return { log_groups: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'logs_filter_log_events', name: 'CloudWatch Logs: Search Log Events', group: LOGS, risk: 'read', paginated: true,
    description: 'Log events of a group matching a filter pattern in a time range', permissions: ['logs:FilterLogEvents'],
    inputs: [
      { name: 'log_group', type: 'string', required: true, description: 'Log group name' },
      { name: 'filter_pattern', type: 'string', required: false, description: 'Filter pattern, e.g. ERROR or { $.level = "error" }' },
      { name: 'log_streams', type: 'array', required: false, description: 'Only these log streams' },
      { name: 'start_time', type: 'string', required: false, description: 'ISO time or relative (-15m, -1h); default -1h', defaultValue: '-1h' },
      { name: 'end_time', type: 'string', required: false, description: 'ISO time (default now)' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'events', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const end = isoTime(v.end_time, 'end_time', Date.now())
      const start = isoTime(v.start_time ?? '-1h', 'start_time', end.getTime() - 3_600_000)
      const page = await paginate(ctx, v, { tokenIn: 'nextToken', tokenOut: 'nextToken', limitIn: 'limit', maxLimit: 10000, items: (d) => asArray(d?.events) },
        (extra) => ({ service: 'logs', action: 'FilterLogEvents', idempotent: true, params: compact({ logGroupName: reqStr(v.log_group, 'log_group'), filterPattern: str(v.filter_pattern), logStreamNames: list(v.log_streams), startTime: start.getTime(), endTime: end.getTime(), ...extra }) }))
      const events = page.items.map((e: any) => ({ timestamp: e?.timestamp != null ? new Date(Number(e.timestamp)).toISOString() : '', message: e?.message ?? '', log_stream: e?.logStreamName ?? '' }))
      return { events, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'logs_run_query', name: 'CloudWatch Logs: Run Insights Query', group: LOGS, risk: 'read',
    description: 'Run a Logs Insights query and wait for the rows (or return query_id to fetch later with Get Query Results)',
    permissions: ['logs:StartQuery', 'logs:GetQueryResults'],
    inputs: [
      { name: 'log_groups', type: 'array', required: true, description: 'Log group names (up to 50)' },
      { name: 'query', type: 'string', required: true, description: 'Insights query, e.g. fields @timestamp, @message | filter @message like /ERROR/ | sort @timestamp desc | limit 20' },
      { name: 'start_time', type: 'string', required: false, description: 'ISO time or relative (-1h, -1d); default -1h', defaultValue: '-1h' },
      { name: 'end_time', type: 'string', required: false, description: 'ISO time (default now)' },
      { name: 'limit', type: 'number', required: false, description: 'Rows (max 10,000)' },
      { name: 'wait_seconds', type: 'number', required: false, description: 'Wait up to this long for results (limited by the step timeout)', defaultValue: '20' },
    ],
    outputs: [{ name: 'query_id', type: 'string' }, { name: 'status', type: 'string' }, { name: 'rows', type: 'array' }, { name: 'statistics', type: 'object' }],
    run: async (ctx, v) => {
      const end = isoTime(v.end_time, 'end_time', Date.now())
      const start = isoTime(v.start_time ?? '-1h', 'start_time', end.getTime() - 3_600_000)
      const started = await json(ctx, 'logs', 'StartQuery', {
        logGroupNames: list(v.log_groups), queryString: reqStr(v.query, 'query'),
        startTime: Math.floor(start.getTime() / 1000), endTime: Math.floor(end.getTime() / 1000), limit: int(v.limit, 'limit'),
      })
      const queryId = String(started.data?.queryId ?? '')
      const out: Record<string, any> = { query_id: queryId, status: 'Scheduled', rows: [], statistics: {} }
      const wait = waitBudgetMs(ctx, num(v.wait_seconds, 'wait_seconds') ?? 20)
      const sleep = ctx.options.sleep ?? defaultSleep
      const deadline = Date.now() + wait
      for (let i = 0; queryId && i < Math.floor(wait / 1000) && Date.now() + 1000 <= deadline; i++) {
        await sleep(1000)
        const res = await json(ctx, 'logs', 'GetQueryResults', { queryId }, true)
        out.status = res.data?.status ?? out.status
        out.rows = queryRows(res.data?.results)
        out.statistics = res.data?.statistics ?? {}
        if (LOGS_TERMINAL.has(out.status)) break
      }
      return out
    },
  },
  {
    key: 'logs_get_query_results', name: 'CloudWatch Logs: Get Query Results', group: LOGS, risk: 'read',
    description: 'Status and rows of a Logs Insights query', permissions: ['logs:GetQueryResults'],
    inputs: [{ name: 'query_id', type: 'string', required: true, description: 'Query ID from Run Insights Query' }],
    outputs: [{ name: 'status', type: 'string' }, { name: 'rows', type: 'array' }, { name: 'statistics', type: 'object' }],
    run: async (ctx, v) => {
      const res = await json(ctx, 'logs', 'GetQueryResults', { queryId: reqStr(v.query_id, 'query_id') }, true)
      return { status: res.data?.status ?? '', rows: queryRows(res.data?.results), statistics: res.data?.statistics ?? {} }
    },
  },
]

// ─── Cost Explorer ───

const CE = 'Cost Explorer'

function dateOnly(value: unknown, name: string, fallback: Date): string {
  const s = str(value)
  if (!s) return fallback.toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`Input "${name}" must be a date (YYYY-MM-DD)`)
  return s
}

function monthStart(d: Date): Date { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)) }

export const COST_ACTIONS: AwsActionSpec[] = [
  {
    key: 'ce_get_cost_and_usage', name: 'Cost Explorer: Get Cost and Usage', group: CE, risk: 'read', global: true,
    description: 'Cost (USD) by day or month, optionally grouped by service, account, region or tag. Each call costs USD 0.01',
    permissions: ['ce:GetCostAndUsage'],
    inputs: [
      { name: 'start_date', type: 'string', required: false, description: 'First day (YYYY-MM-DD, default: first of this month)' },
      { name: 'end_date', type: 'string', required: false, description: 'Day after the last day (exclusive; default: today)' },
      { name: 'granularity', type: 'string', required: false, description: 'DAILY, MONTHLY or HOURLY', defaultValue: 'MONTHLY' },
      { name: 'metric', type: 'string', required: false, description: 'UnblendedCost, AmortizedCost, NetUnblendedCost, BlendedCost or UsageQuantity', defaultValue: 'UnblendedCost' },
      { name: 'group_by', type: 'string', required: false, description: 'SERVICE, LINKED_ACCOUNT, REGION, USAGE_TYPE, or tag:<key>' },
      { name: 'filter', type: 'object', required: false, description: 'Cost Explorer filter expression (JSON), e.g. {"Dimensions":{"Key":"SERVICE","Values":["Amazon Elastic Compute Cloud - Compute"]}}' },
    ],
    outputs: [{ name: 'rows', type: 'array' }, { name: 'total', type: 'number' }, { name: 'unit', type: 'string' }, { name: 'start_date', type: 'string' }, { name: 'end_date', type: 'string' }],
    example: { start_date: '2026-11-01', end_date: '2026-12-01', group_by: 'SERVICE' },
    run: async (ctx, v) => {
      const today = new Date()
      const start = dateOnly(v.start_date, 'start_date', monthStart(today))
      let end = dateOnly(v.end_date, 'end_date', today)
      if (end <= start) end = new Date(Date.parse(start) + 86_400_000).toISOString().slice(0, 10)
      const metric = str(v.metric) ?? 'UnblendedCost'
      const groupBy = str(v.group_by)
      const groups = groupBy ? [groupBy.startsWith('tag:') ? { Type: 'TAG', Key: groupBy.slice(4) } : { Type: 'DIMENSION', Key: groupBy.toUpperCase() }] : undefined
      const rows: any[] = []
      let total = 0
      let unit = ''
      let token: string | undefined
      for (let pageNo = 0; pageNo < 20; pageNo++) {
        const res = await json(ctx, 'ce', 'GetCostAndUsage', { TimePeriod: { Start: start, End: end }, Granularity: (str(v.granularity) ?? 'MONTHLY').toUpperCase(), Metrics: [metric], GroupBy: groups, Filter: obj(v.filter, 'filter'), NextPageToken: token }, true)
        for (const period of asArray(res.data?.ResultsByTime)) {
          const periodStart = period?.TimePeriod?.Start ?? ''
          const periodEnd = period?.TimePeriod?.End ?? ''
          const entries = asArray(period?.Groups).length
            ? asArray(period.Groups).map((g: any) => ({ group: asArray(g?.Keys).join(' / '), m: g?.Metrics?.[metric] }))
            : [{ group: 'Total', m: period?.Total?.[metric] }]
          for (const e of entries) {
            const amount = Number(e.m?.Amount ?? 0)
            unit = unit || e.m?.Unit || ''
            total += amount
            rows.push({ start: periodStart, end: periodEnd, group: e.group, amount: Math.round(amount * 100) / 100, unit: e.m?.Unit ?? '', estimated: period?.Estimated === true })
          }
        }
        token = res.data?.NextPageToken || undefined
        if (!token) break
      }
      return { rows, total: Math.round(total * 100) / 100, unit, start_date: start, end_date: end }
    },
  },
  {
    key: 'ce_get_cost_forecast', name: 'Cost Explorer: Get Cost Forecast', group: CE, risk: 'read', global: true,
    description: 'Forecast cost (USD) from today to an end date (default: end of this month). Each call costs USD 0.01',
    permissions: ['ce:GetCostForecast'],
    inputs: [
      { name: 'end_date', type: 'string', required: false, description: 'Forecast until this day (exclusive; default: first of next month)' },
      { name: 'granularity', type: 'string', required: false, description: 'DAILY or MONTHLY', defaultValue: 'MONTHLY' },
      { name: 'metric', type: 'string', required: false, description: 'UNBLENDED_COST, AMORTIZED_COST, NET_UNBLENDED_COST or BLENDED_COST', defaultValue: 'UNBLENDED_COST' },
    ],
    outputs: [{ name: 'total', type: 'number' }, { name: 'unit', type: 'string' }, { name: 'by_period', type: 'array' }],
    run: async (ctx, v) => {
      const today = new Date()
      const start = today.toISOString().slice(0, 10)
      const nextMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1))
      const end = dateOnly(v.end_date, 'end_date', nextMonth)
      const res = await json(ctx, 'ce', 'GetCostForecast', { TimePeriod: { Start: start, End: end }, Metric: (str(v.metric) ?? 'UNBLENDED_COST').toUpperCase(), Granularity: (str(v.granularity) ?? 'MONTHLY').toUpperCase() }, true)
      return {
        total: Math.round(Number(res.data?.Total?.Amount ?? 0) * 100) / 100,
        unit: res.data?.Total?.Unit ?? '',
        by_period: asArray(res.data?.ForecastResultsByTime).map((p: any) => ({ start: p?.TimePeriod?.Start ?? '', end: p?.TimePeriod?.End ?? '', amount: Math.round(Number(p?.MeanValue ?? 0) * 100) / 100 })),
      }
    },
  },
]

// ─── Organizations and STS ───

const ORG = 'Organizations'

export const ORG_STS_ACTIONS: AwsActionSpec[] = [
  {
    key: 'organizations_describe_organization', name: 'Organizations: Describe Organization', group: ORG, risk: 'read', global: true,
    description: 'The organization this account belongs to (ID, management account, feature set)', permissions: ['organizations:DescribeOrganization'],
    inputs: [],
    outputs: [{ name: 'organization', type: 'object' }],
    run: async (ctx) => {
      const res = await json(ctx, 'organizations', 'DescribeOrganization', {}, true)
      return { organization: res.data?.Organization ?? {} }
    },
  },
  {
    key: 'organizations_list_accounts', name: 'Organizations: List Accounts', group: ORG, risk: 'read', global: true, paginated: true,
    description: 'Accounts of the organization with status and email (management or delegated admin account)', permissions: ['organizations:ListAccounts'],
    inputs: [...PAGE_INPUTS],
    outputs: [{ name: 'accounts', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxResults', maxLimit: 20, items: (d) => asArray(d?.Accounts) },
        (extra) => ({ service: 'organizations', action: 'ListAccounts', idempotent: true, params: extra }))
      return { accounts: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'organizations_describe_account', name: 'Organizations: Describe Account', group: ORG, risk: 'read', global: true,
    description: 'One member account (name, email, status, joined)', permissions: ['organizations:DescribeAccount'],
    inputs: [{ name: 'account_id', type: 'string', required: true, description: '12-digit account ID' }],
    outputs: [{ name: 'account', type: 'object' }],
    run: async (ctx, v) => {
      const id = reqStr(v.account_id, 'account_id')
      if (!/^\d{12}$/.test(id)) throw new Error('account_id must be 12 digits')
      const res = await json(ctx, 'organizations', 'DescribeAccount', { AccountId: id }, true)
      return { account: res.data?.Account ?? {} }
    },
  },
  {
    key: 'sts_get_caller_identity', name: 'STS: Get Caller Identity', group: 'STS', risk: 'read',
    description: 'The account, ARN and user ID the connector acts as (after AssumeRole, the role session)', permissions: ['none (always allowed)'],
    inputs: [],
    outputs: [{ name: 'account', type: 'string' }, { name: 'arn', type: 'string' }, { name: 'user_id', type: 'string' }],
    run: async (ctx) => {
      const res = await ctx.call({ service: 'sts', action: 'GetCallerIdentity', params: {}, idempotent: true })
      return { account: res.data?.Account ?? '', arn: res.data?.Arn ?? '', user_id: res.data?.UserId ?? '' }
    },
  },
]
