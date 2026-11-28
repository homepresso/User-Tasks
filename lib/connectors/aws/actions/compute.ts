/**
 * Auto Scaling, ECS, Lambda and RDS actions.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import type { AwsActionContext, AwsActionSpec } from './types'
import { PAGE_INPUTS, DRY_RUN_INPUT, bool, compact, int, list, obj, paginate, reqStr, str } from './helpers'
import { tagList } from '../query'
import { asArray } from '../xml'

// ─── Auto Scaling ───

const ASG = 'Auto Scaling'
const ASG_NAME = { name: 'group_name', type: 'string' as const, required: true, description: 'Auto Scaling group name' }

export const AUTOSCALING_ACTIONS: AwsActionSpec[] = [
  {
    key: 'autoscaling_describe_groups', name: 'Auto Scaling: Describe Groups', group: ASG, risk: 'read', paginated: true,
    description: 'List Auto Scaling groups with min / max / desired capacity and instances', permissions: ['autoscaling:DescribeAutoScalingGroups'],
    inputs: [{ name: 'group_names', type: 'array', required: false, description: 'Only these group names' }, ...PAGE_INPUTS],
    outputs: [{ name: 'groups', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxRecords', maxLimit: 100, items: (d) => asArray(d?.AutoScalingGroups) },
        (extra) => ({ service: 'autoscaling', action: 'DescribeAutoScalingGroups', idempotent: true, params: compact({ AutoScalingGroupNames: list(v.group_names), ...extra }) }))
      return { groups: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'autoscaling_set_desired_capacity', name: 'Auto Scaling: Set Desired Capacity', group: ASG, risk: 'write',
    description: 'Scale an Auto Scaling group to a number of instances (within its min and max)', permissions: ['autoscaling:SetDesiredCapacity'],
    inputs: [
      ASG_NAME,
      { name: 'desired_capacity', type: 'number', required: true, description: 'Number of instances' },
      { name: 'honor_cooldown', type: 'boolean', required: false, description: 'Wait for the cooldown period to end first', defaultValue: 'false' },
    ],
    outputs: [{ name: 'success', type: 'boolean' }],
    example: { group_name: 'web-asg', desired_capacity: 4 },
    run: async (ctx, v) => {
      const desired = int(v.desired_capacity, 'desired_capacity')
      if (desired === undefined || desired < 0) throw new Error('desired_capacity must be 0 or more')
      await ctx.call({ service: 'autoscaling', action: 'SetDesiredCapacity', params: compact({ AutoScalingGroupName: reqStr(v.group_name, 'group_name'), DesiredCapacity: desired, HonorCooldown: bool(v.honor_cooldown) || undefined }) })
      return { success: true }
    },
  },
  {
    key: 'autoscaling_update_group', name: 'Auto Scaling: Update Group Size', group: ASG, risk: 'write',
    description: 'Change the minimum, maximum and / or desired capacity of an Auto Scaling group', permissions: ['autoscaling:UpdateAutoScalingGroup'],
    inputs: [
      ASG_NAME,
      { name: 'min_size', type: 'number', required: false, description: 'Minimum size' },
      { name: 'max_size', type: 'number', required: false, description: 'Maximum size' },
      { name: 'desired_capacity', type: 'number', required: false, description: 'Desired capacity' },
    ],
    outputs: [{ name: 'success', type: 'boolean' }],
    run: async (ctx, v) => {
      const params = compact({ MinSize: int(v.min_size, 'min_size'), MaxSize: int(v.max_size, 'max_size'), DesiredCapacity: int(v.desired_capacity, 'desired_capacity') })
      if (!Object.keys(params).length) throw new Error('Give min_size, max_size or desired_capacity')
      await ctx.call({ service: 'autoscaling', action: 'UpdateAutoScalingGroup', params: { AutoScalingGroupName: reqStr(v.group_name, 'group_name'), ...params } })
      return { success: true }
    },
  },
  {
    key: 'autoscaling_start_instance_refresh', name: 'Auto Scaling: Start Instance Refresh', group: ASG, risk: 'write',
    description: 'Replace the instances of a group in batches (rolling update to the current launch template)', permissions: ['autoscaling:StartInstanceRefresh'],
    inputs: [
      ASG_NAME,
      { name: 'min_healthy_percentage', type: 'number', required: false, description: 'Capacity that must stay healthy during the refresh (%)', defaultValue: '90' },
      { name: 'instance_warmup', type: 'number', required: false, description: 'Seconds before a new instance counts as healthy' },
    ],
    outputs: [{ name: 'instance_refresh_id', type: 'string' }],
    run: async (ctx, v) => {
      const res = await ctx.call({ service: 'autoscaling', action: 'StartInstanceRefresh', params: compact({
        AutoScalingGroupName: reqStr(v.group_name, 'group_name'),
        Preferences: compact({ MinHealthyPercentage: int(v.min_healthy_percentage, 'min_healthy_percentage'), InstanceWarmup: int(v.instance_warmup, 'instance_warmup') }),
      }) })
      return { instance_refresh_id: res.data?.InstanceRefreshId ?? '' }
    },
  },
  {
    key: 'autoscaling_describe_activities', name: 'Auto Scaling: Describe Scaling Activities', group: ASG, risk: 'read', paginated: true,
    description: 'Recent scaling activities of a group (launches, terminations, failures)', permissions: ['autoscaling:DescribeScalingActivities'],
    inputs: [{ ...ASG_NAME, required: false }, ...PAGE_INPUTS],
    outputs: [{ name: 'activities', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'NextToken', tokenOut: 'NextToken', limitIn: 'MaxRecords', maxLimit: 100, items: (d) => asArray(d?.Activities) },
        (extra) => ({ service: 'autoscaling', action: 'DescribeScalingActivities', idempotent: true, params: compact({ AutoScalingGroupName: str(v.group_name), ...extra }) }))
      return { activities: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
]

// ─── ECS ───

const ECS = 'ECS'
const CLUSTER = { name: 'cluster', type: 'string' as const, required: false, description: 'Cluster name or ARN (default cluster when empty)' }
const ecsCall = (ctx: AwsActionContext, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service: 'ecs', action, params: compact(params), idempotent })

export const ECS_ACTIONS: AwsActionSpec[] = [
  {
    key: 'ecs_list_clusters', name: 'ECS: List Clusters', group: ECS, risk: 'read', paginated: true,
    description: 'List ECS cluster ARNs', permissions: ['ecs:ListClusters'],
    inputs: [...PAGE_INPUTS],
    outputs: [{ name: 'cluster_arns', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'nextToken', tokenOut: 'nextToken', limitIn: 'maxResults', maxLimit: 100, items: (d) => asArray(d?.clusterArns) },
        (extra) => ({ service: 'ecs', action: 'ListClusters', idempotent: true, params: extra }))
      return { cluster_arns: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ecs_list_services', name: 'ECS: List Services', group: ECS, risk: 'read', paginated: true,
    description: 'List the services of a cluster', permissions: ['ecs:ListServices'],
    inputs: [CLUSTER, ...PAGE_INPUTS],
    outputs: [{ name: 'service_arns', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'nextToken', tokenOut: 'nextToken', limitIn: 'maxResults', maxLimit: 100, items: (d) => asArray(d?.serviceArns) },
        (extra) => ({ service: 'ecs', action: 'ListServices', idempotent: true, params: compact({ cluster: str(v.cluster), ...extra }) }))
      return { service_arns: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ecs_describe_services', name: 'ECS: Describe Services', group: ECS, risk: 'read',
    description: 'Desired / running counts, deployments and events of up to 10 services', permissions: ['ecs:DescribeServices'],
    inputs: [CLUSTER, { name: 'services', type: 'array', required: true, description: 'Service names or ARNs (up to 10)' }],
    outputs: [{ name: 'services', type: 'array' }, { name: 'failures', type: 'array' }],
    run: async (ctx, v) => {
      const services = list(v.services)
      if (!services.length || services.length > 10) throw new Error('Give 1–10 services')
      const res = await ecsCall(ctx, 'DescribeServices', { cluster: str(v.cluster), services }, true)
      return { services: asArray(res.data?.services), failures: asArray(res.data?.failures) }
    },
  },
  {
    key: 'ecs_update_service', name: 'ECS: Update Service', group: ECS, risk: 'write',
    description: 'Change a service\'s desired count or task definition, or force a new deployment', permissions: ['ecs:UpdateService', 'iam:PassRole (new task definition roles)'],
    inputs: [
      CLUSTER,
      { name: 'service', type: 'string', required: true, description: 'Service name or ARN' },
      { name: 'desired_count', type: 'number', required: false, description: 'Number of tasks to run' },
      { name: 'task_definition', type: 'string', required: false, description: 'Task definition family:revision or ARN' },
      { name: 'force_new_deployment', type: 'boolean', required: false, description: 'Restart tasks with the same definition (pulls a new image tag)', defaultValue: 'false' },
    ],
    outputs: [{ name: 'service', type: 'object' }, { name: 'desired_count', type: 'number' }, { name: 'running_count', type: 'number' }],
    run: async (ctx, v) => {
      const res = await ecsCall(ctx, 'UpdateService', {
        cluster: str(v.cluster), service: reqStr(v.service, 'service'), desiredCount: int(v.desired_count, 'desired_count'),
        taskDefinition: str(v.task_definition), forceNewDeployment: bool(v.force_new_deployment) || undefined,
      })
      const s = res.data?.service ?? {}
      return { service: s, desired_count: s.desiredCount ?? null, running_count: s.runningCount ?? null }
    },
  },
  {
    key: 'ecs_scale_service', name: 'ECS: Scale Service', group: ECS, risk: 'write',
    description: 'Set the number of tasks a service runs', permissions: ['ecs:UpdateService'],
    inputs: [CLUSTER, { name: 'service', type: 'string', required: true, description: 'Service name or ARN' }, { name: 'desired_count', type: 'number', required: true, description: 'Number of tasks' }],
    outputs: [{ name: 'service', type: 'object' }, { name: 'desired_count', type: 'number' }, { name: 'running_count', type: 'number' }],
    example: { cluster: 'prod', service: 'api', desired_count: 6 },
    run: async (ctx, v) => {
      const desired = int(v.desired_count, 'desired_count')
      if (desired === undefined || desired < 0) throw new Error('desired_count must be 0 or more')
      const res = await ecsCall(ctx, 'UpdateService', { cluster: str(v.cluster), service: reqStr(v.service, 'service'), desiredCount: desired })
      const s = res.data?.service ?? {}
      return { service: s, desired_count: s.desiredCount ?? desired, running_count: s.runningCount ?? null }
    },
  },
  {
    key: 'ecs_list_tasks', name: 'ECS: List Tasks', group: ECS, risk: 'read', paginated: true,
    description: 'List task ARNs of a cluster (optionally one service\'s, running or stopped)', permissions: ['ecs:ListTasks'],
    inputs: [
      CLUSTER,
      { name: 'service', type: 'string', required: false, description: 'Only this service\'s tasks' },
      { name: 'desired_status', type: 'string', required: false, description: 'RUNNING (default), PENDING or STOPPED' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'task_arns', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'nextToken', tokenOut: 'nextToken', limitIn: 'maxResults', maxLimit: 100, items: (d) => asArray(d?.taskArns) },
        (extra) => ({ service: 'ecs', action: 'ListTasks', idempotent: true, params: compact({ cluster: str(v.cluster), serviceName: str(v.service), desiredStatus: str(v.desired_status), ...extra }) }))
      return { task_arns: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ecs_describe_tasks', name: 'ECS: Describe Tasks', group: ECS, risk: 'read',
    description: 'Status, containers and stop reasons of up to 100 tasks', permissions: ['ecs:DescribeTasks'],
    inputs: [CLUSTER, { name: 'tasks', type: 'array', required: true, description: 'Task IDs or ARNs (up to 100)' }],
    outputs: [{ name: 'tasks', type: 'array' }, { name: 'failures', type: 'array' }],
    run: async (ctx, v) => {
      const tasks = list(v.tasks)
      if (!tasks.length || tasks.length > 100) throw new Error('Give 1–100 tasks')
      const res = await ecsCall(ctx, 'DescribeTasks', { cluster: str(v.cluster), tasks }, true)
      return { tasks: asArray(res.data?.tasks), failures: asArray(res.data?.failures) }
    },
  },
  {
    key: 'ecs_run_task', name: 'ECS: Run Task', group: ECS, risk: 'write',
    description: 'Start one-off tasks from a task definition (batch jobs, migrations)', permissions: ['ecs:RunTask', 'iam:PassRole (task / execution roles)'],
    inputs: [
      CLUSTER,
      { name: 'task_definition', type: 'string', required: true, description: 'Task definition family[:revision] or ARN' },
      { name: 'count', type: 'number', required: false, description: 'Number of tasks (1–10)', defaultValue: '1' },
      { name: 'launch_type', type: 'string', required: false, description: 'FARGATE, EC2 or EXTERNAL' },
      { name: 'subnets', type: 'array', required: false, description: 'awsvpc subnets (required for Fargate)' },
      { name: 'security_groups', type: 'array', required: false, description: 'awsvpc security groups' },
      { name: 'assign_public_ip', type: 'boolean', required: false, description: 'Assign a public IP (Fargate)', defaultValue: 'false' },
      { name: 'overrides', type: 'object', required: false, description: 'AWS task overrides JSON, e.g. {"containerOverrides":[{"name":"app","command":["migrate"]}]}' },
      { name: 'started_by', type: 'string', required: false, description: 'Tag shown as startedBy', defaultValue: 'usertasks' },
    ],
    outputs: [{ name: 'tasks', type: 'array' }, { name: 'task_arns', type: 'array' }, { name: 'failures', type: 'array' }],
    run: async (ctx, v) => {
      const subnets = list(v.subnets)
      const res = await ecsCall(ctx, 'RunTask', {
        cluster: str(v.cluster), taskDefinition: reqStr(v.task_definition, 'task_definition'), count: int(v.count, 'count') ?? 1,
        launchType: str(v.launch_type), overrides: obj(v.overrides, 'overrides'), startedBy: str(v.started_by),
        networkConfiguration: subnets.length ? { awsvpcConfiguration: compact({ subnets, securityGroups: list(v.security_groups), assignPublicIp: bool(v.assign_public_ip) ? 'ENABLED' : 'DISABLED' }) } : undefined,
      })
      const tasks = asArray(res.data?.tasks)
      return { tasks, task_arns: tasks.map((t: any) => t?.taskArn).filter(Boolean), failures: asArray(res.data?.failures) }
    },
  },
  {
    key: 'ecs_stop_task', name: 'ECS: Stop Task', group: ECS, risk: 'write',
    description: 'Stop a running task (a service starts a replacement)', permissions: ['ecs:StopTask'],
    inputs: [CLUSTER, { name: 'task', type: 'string', required: true, description: 'Task ID or ARN' }, { name: 'reason', type: 'string', required: false, description: 'Reason shown in the task\'s stoppedReason' }],
    outputs: [{ name: 'task', type: 'object' }],
    run: async (ctx, v) => {
      const res = await ecsCall(ctx, 'StopTask', { cluster: str(v.cluster), task: reqStr(v.task, 'task'), reason: str(v.reason) })
      return { task: res.data?.task ?? {} }
    },
  },
]

// ─── Lambda ───

const LAMBDA = 'Lambda'
const FUNCTION_NAME_RE = /^(arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,140}(:[A-Za-z0-9$_-]{1,128})?$/
const QUALIFIER_RE = /^(\$LATEST|[A-Za-z0-9_-]{1,128})$/

function functionName(value: unknown): string {
  const name = reqStr(value, 'function_name')
  if (!FUNCTION_NAME_RE.test(name)) throw new Error('function_name must be a Lambda function name or ARN')
  return name
}

function qualifierQuery(value: unknown): Record<string, string> {
  const q = str(value)
  if (!q) return {}
  if (!QUALIFIER_RE.test(q)) throw new Error('qualifier must be a version number, alias or $LATEST')
  return { Qualifier: q }
}

const FUNCTION = { name: 'function_name', type: 'string' as const, required: true, description: 'Function name or ARN' }

export const LAMBDA_ACTIONS: AwsActionSpec[] = [
  {
    key: 'lambda_list_functions', name: 'Lambda: List Functions', group: LAMBDA, risk: 'read', paginated: true,
    description: 'List Lambda functions with runtime, memory, timeout and last change', permissions: ['lambda:ListFunctions'],
    inputs: [...PAGE_INPUTS],
    outputs: [{ name: 'functions', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'Marker', tokenOut: 'NextMarker', limitIn: 'MaxItems', maxLimit: 50, items: (d) => asArray(d?.Functions) },
        (extra) => ({ service: 'lambda', action: 'ListFunctions', method: 'GET', path: '/2015-03-31/functions/', query: Object.fromEntries(Object.entries(extra).map(([k, val]) => [k, String(val)])), idempotent: true, iamAction: 'lambda:ListFunctions' }))
      return { functions: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'lambda_get_function', name: 'Lambda: Get Function', group: LAMBDA, risk: 'read',
    description: 'Configuration, tags and reserved concurrency of a function', permissions: ['lambda:GetFunction'],
    inputs: [FUNCTION, { name: 'qualifier', type: 'string', required: false, description: 'Version or alias' }],
    outputs: [{ name: 'configuration', type: 'object' }, { name: 'tags', type: 'object' }, { name: 'concurrency', type: 'object' }],
    run: async (ctx, v) => {
      const res = await ctx.call({ service: 'lambda', action: 'GetFunction', method: 'GET', path: `/2015-03-31/functions/${functionName(v.function_name)}`, query: qualifierQuery(v.qualifier), idempotent: true, iamAction: 'lambda:GetFunction' })
      // Code.Location is a presigned download URL: not returned.
      return { configuration: res.data?.Configuration ?? {}, tags: res.data?.Tags ?? {}, concurrency: res.data?.Concurrency ?? {} }
    },
  },
  {
    key: 'lambda_invoke', name: 'Lambda: Invoke Function', group: LAMBDA, risk: 'write', dryRun: true,
    description: 'Invoke a function synchronously (returns its result) or asynchronously (Event)', permissions: ['lambda:InvokeFunction'],
    inputs: [
      FUNCTION,
      { name: 'payload', type: 'object', required: false, description: 'JSON event passed to the function' },
      { name: 'invocation_type', type: 'string', required: false, description: 'RequestResponse (wait for the result) or Event (async)', defaultValue: 'RequestResponse' },
      { name: 'qualifier', type: 'string', required: false, description: 'Version or alias' },
      { name: 'include_logs', type: 'boolean', required: false, description: 'Return the last 4 KB of the execution log (synchronous only)', defaultValue: 'false' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'status_code', type: 'number' }, { name: 'result', type: 'object' }, { name: 'function_error', type: 'string' }, { name: 'executed_version', type: 'string' }, { name: 'log_tail', type: 'string' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    example: { function_name: 'nightly-report', payload: { date: '2026-11-28' } },
    run: async (ctx, v) => {
      const dryRun = bool(v.dry_run) === true
      const type = dryRun ? 'DryRun' : (str(v.invocation_type) ?? 'RequestResponse')
      if (!['RequestResponse', 'Event', 'DryRun'].includes(type)) throw new Error('invocation_type must be RequestResponse or Event')
      const payload = v.payload === undefined || v.payload === '' ? '{}' : typeof v.payload === 'string' ? v.payload : JSON.stringify(v.payload)
      const res = await ctx.call({
        service: 'lambda', action: 'Invoke', method: 'POST', path: `/2015-03-31/functions/${functionName(v.function_name)}/invocations`,
        query: qualifierQuery(v.qualifier), body: payload, iamAction: 'lambda:InvokeFunction',
        headers: { 'x-amz-invocation-type': type, ...(bool(v.include_logs) && type === 'RequestResponse' ? { 'x-amz-log-type': 'Tail' } : {}), 'content-type': 'application/json' },
      })
      if (dryRun) return { dry_run: true, would_succeed: true, status_code: res.status }
      const result = res.data && typeof res.data === 'object' && '_raw' in res.data && Object.keys(res.data).length === 1 ? res.data._raw : res.data
      const logTail = res.headers['x-amz-log-result'] ? Buffer.from(res.headers['x-amz-log-result'], 'base64').toString('utf8') : ''
      return { status_code: res.status, result, function_error: res.headers['x-amz-function-error'] ?? '', executed_version: res.headers['x-amz-executed-version'] ?? '', log_tail: logTail }
    },
  },
  {
    key: 'lambda_update_function_configuration', name: 'Lambda: Update Function Configuration', group: LAMBDA, risk: 'write',
    description: 'Change memory, timeout, environment variables, handler or description of a function', permissions: ['lambda:UpdateFunctionConfiguration'],
    inputs: [
      FUNCTION,
      { name: 'memory_mb', type: 'number', required: false, description: 'Memory (128–10240 MB)' },
      { name: 'timeout_seconds', type: 'number', required: false, description: 'Timeout (1–900 s)' },
      { name: 'environment', type: 'object', required: false, description: 'Environment variables (replaces all of them). Avoid secrets here: they show in run history' },
      { name: 'description', type: 'string', required: false, description: 'Description' },
      { name: 'handler', type: 'string', required: false, description: 'Handler, e.g. index.handler' },
      { name: 'runtime', type: 'string', required: false, description: 'Runtime, e.g. nodejs22.x' },
    ],
    outputs: [{ name: 'configuration', type: 'object' }, { name: 'last_update_status', type: 'string' }],
    run: async (ctx, v) => {
      const env = obj(v.environment, 'environment')
      const body = compact({
        MemorySize: int(v.memory_mb, 'memory_mb'), Timeout: int(v.timeout_seconds, 'timeout_seconds'), Description: str(v.description),
        Handler: str(v.handler), Runtime: str(v.runtime), Environment: env ? { Variables: Object.fromEntries(Object.entries(env).map(([k, val]) => [k, String(val)])) } : undefined,
      })
      if (!Object.keys(body).length) throw new Error('Nothing to change: give at least one setting')
      const res = await ctx.call({ service: 'lambda', action: 'UpdateFunctionConfiguration', method: 'PUT', path: `/2015-03-31/functions/${functionName(v.function_name)}/configuration`, body: JSON.stringify(body), iamAction: 'lambda:UpdateFunctionConfiguration' })
      const { Environment: _env, ...configuration } = res.data ?? {}
      return { configuration: { ...configuration, environment_keys: Object.keys(_env?.Variables ?? {}) }, last_update_status: res.data?.LastUpdateStatus ?? '' }
    },
  },
  {
    key: 'lambda_put_function_concurrency', name: 'Lambda: Set Reserved Concurrency', group: LAMBDA, risk: 'write',
    description: 'Reserve concurrency for a function (0 stops all invocations: an emergency brake)', permissions: ['lambda:PutFunctionConcurrency'],
    inputs: [FUNCTION, { name: 'reserved_concurrency', type: 'number', required: true, description: 'Concurrent executions to reserve (0 = throttle everything)' }],
    outputs: [{ name: 'reserved_concurrency', type: 'number' }],
    run: async (ctx, v) => {
      const n = int(v.reserved_concurrency, 'reserved_concurrency')
      if (n === undefined || n < 0) throw new Error('reserved_concurrency must be 0 or more')
      const name = functionName(v.function_name)
      const res = await ctx.call({ service: 'lambda', action: 'PutFunctionConcurrency', method: 'PUT', path: `/2017-10-31/functions/${name}/concurrency`, body: JSON.stringify({ ReservedConcurrentExecutions: n }), iamAction: 'lambda:PutFunctionConcurrency' })
      return { reserved_concurrency: res.data?.ReservedConcurrentExecutions ?? n }
    },
  },
]

// ─── RDS ───

const RDS = 'RDS'
const DB_ID = { name: 'db_instance_id', type: 'string' as const, required: true, description: 'DB instance identifier' }

/** RDS lists use named members (<DBInstances><DBInstance>…), not <member>. */
function rdsList(container: any, member: string): any[] {
  if (Array.isArray(container)) return container
  return asArray(container?.[member])
}

/** RDS tags serialise as Tags.Tag.N.Key / Value. */
function rdsTags(tags: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  tagList(tags).forEach((t, i) => { out[`Tags.Tag.${i + 1}.Key`] = t.Key; out[`Tags.Tag.${i + 1}.Value`] = t.Value })
  return out
}

const rds = (ctx: AwsActionContext, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service: 'rds', action, params: compact(params), idempotent })

function dbSummary(db: any) {
  return { db_instance_id: db?.DBInstanceIdentifier ?? '', status: db?.DBInstanceStatus ?? '', engine: db?.Engine ?? '', instance_class: db?.DBInstanceClass ?? '' }
}

export const RDS_ACTIONS: AwsActionSpec[] = [
  {
    key: 'rds_describe_db_instances', name: 'RDS: Describe DB Instances', group: RDS, risk: 'read', paginated: true,
    description: 'List RDS DB instances with engine, class, status and endpoint', permissions: ['rds:DescribeDBInstances'],
    inputs: [{ ...DB_ID, required: false, description: 'Only this DB instance' }, ...PAGE_INPUTS],
    outputs: [{ name: 'db_instances', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'Marker', tokenOut: 'Marker', limitIn: 'MaxRecords', maxLimit: 100, items: (d) => rdsList(d?.DBInstances, 'DBInstance') },
        (extra) => ({ service: 'rds', action: 'DescribeDBInstances', idempotent: true, params: compact({ DBInstanceIdentifier: str(v.db_instance_id), ...extra, ...(extra.MaxRecords !== undefined ? { MaxRecords: Math.max(20, Number(extra.MaxRecords)) } : {}) }) }))
      return { db_instances: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  ...([
    ['rds_start_db_instance', 'RDS: Start DB Instance', 'StartDBInstance', 'Start a stopped DB instance'],
    ['rds_stop_db_instance', 'RDS: Stop DB Instance', 'StopDBInstance', 'Stop a DB instance (AWS starts it again after 7 days)'],
    ['rds_reboot_db_instance', 'RDS: Reboot DB Instance', 'RebootDBInstance', 'Reboot a DB instance (optionally with Multi-AZ failover)'],
  ] as const).map(([key, name, action, description]): AwsActionSpec => ({
    key, name, group: RDS, risk: 'write', description, permissions: [`rds:${action}`],
    inputs: [
      DB_ID,
      ...(action === 'StopDBInstance' ? [{ name: 'snapshot_id', type: 'string' as const, required: false, description: 'Take a snapshot with this name before stopping' }] : []),
      ...(action === 'RebootDBInstance' ? [{ name: 'force_failover', type: 'boolean' as const, required: false, description: 'Fail over to the standby (Multi-AZ)', defaultValue: 'false' }] : []),
    ],
    outputs: [{ name: 'db_instance', type: 'object' }, { name: 'status', type: 'string' }],
    run: async (ctx, v) => {
      const res = await rds(ctx, action, {
        DBInstanceIdentifier: reqStr(v.db_instance_id, 'db_instance_id'),
        DBSnapshotIdentifier: action === 'StopDBInstance' ? str(v.snapshot_id) : undefined,
        ForceFailover: action === 'RebootDBInstance' ? (bool(v.force_failover) || undefined) : undefined,
      })
      const db = res.data?.DBInstance ?? {}
      return { db_instance: db, status: dbSummary(db).status }
    },
  })),
  ...([
    ['rds_start_db_cluster', 'RDS: Start Aurora Cluster', 'StartDBCluster', 'Start a stopped Aurora DB cluster'],
    ['rds_stop_db_cluster', 'RDS: Stop Aurora Cluster', 'StopDBCluster', 'Stop an Aurora DB cluster'],
  ] as const).map(([key, name, action, description]): AwsActionSpec => ({
    key, name, group: RDS, risk: 'write', description, permissions: [`rds:${action}`],
    inputs: [{ name: 'db_cluster_id', type: 'string', required: true, description: 'DB cluster identifier' }],
    outputs: [{ name: 'db_cluster', type: 'object' }, { name: 'status', type: 'string' }],
    run: async (ctx, v) => {
      const res = await rds(ctx, action, { DBClusterIdentifier: reqStr(v.db_cluster_id, 'db_cluster_id') })
      return { db_cluster: res.data?.DBCluster ?? {}, status: res.data?.DBCluster?.Status ?? '' }
    },
  })),
  {
    key: 'rds_create_db_snapshot', name: 'RDS: Create DB Snapshot', group: RDS, risk: 'write',
    description: 'Take a manual snapshot of a DB instance', permissions: ['rds:CreateDBSnapshot', 'rds:AddTagsToResource'],
    inputs: [DB_ID, { name: 'snapshot_id', type: 'string', required: true, description: 'Snapshot identifier' }, { name: 'tags', type: 'object', required: false, description: 'Tags' }],
    outputs: [{ name: 'snapshot', type: 'object' }, { name: 'status', type: 'string' }],
    run: async (ctx, v) => {
      const res = await rds(ctx, 'CreateDBSnapshot', { DBInstanceIdentifier: reqStr(v.db_instance_id, 'db_instance_id'), DBSnapshotIdentifier: reqStr(v.snapshot_id, 'snapshot_id'), ...rdsTags(v.tags) })
      return { snapshot: res.data?.DBSnapshot ?? {}, status: res.data?.DBSnapshot?.Status ?? '' }
    },
  },
  {
    key: 'rds_describe_db_snapshots', name: 'RDS: Describe DB Snapshots', group: RDS, risk: 'read', paginated: true,
    description: 'List DB snapshots (of one instance, or all)', permissions: ['rds:DescribeDBSnapshots'],
    inputs: [
      { ...DB_ID, required: false, description: 'Only this DB instance\'s snapshots' },
      { name: 'snapshot_type', type: 'string', required: false, description: 'automated, manual, shared, public or awsbackup' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'snapshots', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, { tokenIn: 'Marker', tokenOut: 'Marker', limitIn: 'MaxRecords', maxLimit: 100, items: (d) => rdsList(d?.DBSnapshots, 'DBSnapshot') },
        (extra) => ({ service: 'rds', action: 'DescribeDBSnapshots', idempotent: true, params: compact({ DBInstanceIdentifier: str(v.db_instance_id), SnapshotType: str(v.snapshot_type), ...extra, ...(extra.MaxRecords !== undefined ? { MaxRecords: Math.max(20, Number(extra.MaxRecords)) } : {}) }) }))
      return { snapshots: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'rds_delete_db_snapshot', name: 'RDS: Delete DB Snapshot', group: RDS, risk: 'destructive',
    description: 'Permanently delete a manual DB snapshot', permissions: ['rds:DeleteDBSnapshot'],
    inputs: [{ name: 'snapshot_id', type: 'string', required: true, description: 'Snapshot identifier' }],
    outputs: [{ name: 'snapshot', type: 'object' }, { name: 'status', type: 'string' }],
    run: async (ctx, v) => {
      const res = await rds(ctx, 'DeleteDBSnapshot', { DBSnapshotIdentifier: reqStr(v.snapshot_id, 'snapshot_id') })
      return { snapshot: res.data?.DBSnapshot ?? {}, status: res.data?.DBSnapshot?.Status ?? 'deleted' }
    },
  },
]
