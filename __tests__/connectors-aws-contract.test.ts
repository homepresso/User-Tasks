/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { runConnectorTemplate, TEST_TENANT, type RecordedRequest } from './helpers/connector-contract'
import { CONNECTOR_CATALOG, getConnectorDefinition } from '@/lib/connectors/registry'
import { referenceRisk } from '@/lib/connectors/reference-risk'
import { isSensitiveKey } from '@/lib/secret-keys'
import { AWS_ACTIONS } from '@/lib/connectors/aws/actions'
import { AWS_REFERENCE_TEMPLATES } from '@/lib/connectors/definitions/aws'
import { clearAwsCredentialCache } from '@/lib/connectors/aws/client'
import { executeAwsReference, redactAwsLogData } from '@/lib/connectors/aws/executor'
import { probeAwsConnection } from '@/lib/connectors/aws/probe'
import { getDocPage } from '@/lib/docs/registry'
import { parseMarkdown } from '@/lib/docs/markdown'

/**
 * Contract tests for the `aws` management connector: every template is
 * complete (inputs, outputs, risk, docs), destructive actions are marked,
 * secret outputs are masked in the call log, and representative templates
 * run through the real runtime (lib/reference-executor → lib/connectors/aws
 * → lib/integrations/http) with fetch replaced. Credentials are fake.
 */

const CREDS = { access_key_id: 'AKIDEXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', session_token: '' }
const CONFIG = { region: 'eu-west-1', partition: 'aws', role_arn: '', external_id: '', role_session_name: '', role_duration_seconds: '', endpoint_url: '' }

const xml = (body: string, status = 200, headers: Record<string, string> = {}) => new Response(body, { status, headers: { 'content-type': 'text/xml', ...headers } })
const awsJson = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/x-amz-json-1.1', ...headers } })

function run(template: string, inputs: Record<string, any>, respond: (req: RecordedRequest) => Response | Promise<Response>, config: Record<string, any> = {}) {
  return runConnectorTemplate({ connector: 'aws', template, inputs, config: { ...CONFIG, ...config }, credentials: CREDS, respond })
}

function form(body: string | null): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(body ?? ''))
}

beforeEach(() => clearAwsCredentialCache())
afterEach(() => vi.unstubAllGlobals())

describe('aws connector catalogue', () => {
  const def = getConnectorDefinition('aws')!

  it('is registered next to aws_s3 (which keeps its object actions)', () => {
    expect(def).toBeDefined()
    expect(def.category).toBe('cloud')
    expect(getConnectorDefinition('aws_s3')?.referenceTemplates.map((t) => t.key)).toContain('put_object')
    expect(CONNECTOR_CATALOG.filter((c) => c.key === 'aws')).toHaveLength(1)
    expect(def.referenceTemplates.length).toBeGreaterThanOrEqual(100)
  })

  it('every template has a unique key, inputs, outputs, a risk, an IAM action and docs', () => {
    const docs = getDocPage('integrations/aws')!
    expect(docs).toBeDefined()
    const keys = new Set<string>()
    for (const template of def.referenceTemplates) {
      expect(keys.has(template.key), template.key).toBe(false)
      keys.add(template.key)
      expect(template.pathTemplate).toBe(`/_internal/aws/${template.key}`)
      expect(Array.isArray(template.inputs), template.key).toBe(true)
      expect(template.outputs.length, template.key).toBeGreaterThan(0)
      expect(['read', 'write', 'destructive'], template.key).toContain(template.risk)
      for (const input of template.inputs) {
        expect(input.description.length, `${template.key}.${input.name}`).toBeGreaterThan(3)
        expect(['string', 'number', 'boolean', 'object', 'array']).toContain(input.type)
      }
      expect(docs.body, template.key).toContain(`\`${template.key}\``)
    }
    for (const action of AWS_ACTIONS) expect(action.permissions.length, action.key).toBeGreaterThan(0)
  })

  it('marks deletes, terminations, IAM changes, access changes, command runs and secret writes destructive', () => {
    const destructive = /(_delete|_terminate|_deregister|^iam_(create|delete|attach|detach|add|remove|update)_|put_bucket_policy|put_public_access_block|^secretsmanager_(create|put|rotate|delete)|^ssm_send_command|^ssm_put_parameter|^aws_call_api$|_authorize_|^cfn_update_stack|^cfn_execute_change_set)/
    for (const template of def.referenceTemplates) {
      // Removing tags is a recoverable write (tags can be added back).
      if (destructive.test(template.key) && template.key !== 'ec2_delete_tags') expect(template.risk, template.key).toBe('destructive')
      if (/_(describe|list|get)_/.test(template.key) || /^(ce|organizations|sts)_/.test(template.key)) expect(template.risk, template.key).toBe('read')
    }
    // Stored references resolve to the template's risk (agents always ask before these).
    const ref = { request_config: { connector_template: { key: 'ec2_terminate_instances', hash: 'x' } } }
    expect(referenceRisk(ref, def)).toBe('destructive')
  })

  it('secret inputs and outputs use credential-shaped names (masked in call logs and run variables)', () => {
    for (const action of AWS_ACTIONS) {
      for (const out of action.secretOutputs ?? []) expect(isSensitiveKey(out.split('.').pop()!), `${action.key}.${out}`).toBe(true)
      for (const input of action.inputs) {
        if (/secret_(string|value)/.test(input.name)) expect(isSensitiveKey(input.name)).toBe(true)
      }
    }
  })

  it('regional actions take a region input, global ones do not; list actions page; EC2 changes dry-run', () => {
    for (const action of AWS_ACTIONS) {
      const names = action.inputs.map((i) => i.name)
      expect(names.includes('region'), action.key).toBe(!action.global)
      if (action.paginated) for (const n of ['page_size', 'next_token', 'all_pages']) expect(names, action.key).toContain(n)
      if (action.paginated) expect(action.outputs.map((o) => o.name), action.key).toContain('next_token')
      if (action.key.startsWith('ec2_') && action.risk !== 'read') expect(names, action.key).toContain('dry_run')
    }
  })

  it('builds the integration config (executor, partition, assumed role, custom endpoint)', () => {
    const built = def.buildIntegrationConfig(
      { region: 'us-gov-west-1', partition: 'aws-us-gov', role_arn: 'arn:aws-us-gov:iam::123456789012:role/Ops', external_id: 'ext', role_session_name: 'ut', role_duration_seconds: '1800', endpoint_url: '' },
      CREDS,
    )
    expect(built.base_url).toBe('https://sts.us-gov-west-1.amazonaws.com')
    expect(built.auth_config).toMatchObject({ _executor: 'aws', region: 'us-gov-west-1', partition: 'aws-us-gov', role_arn: 'arn:aws-us-gov:iam::123456789012:role/Ops', external_id: 'ext', role_session_name: 'ut', role_duration_seconds: 1800 })
    const local = def.buildIntegrationConfig({ ...CONFIG, endpoint_url: 'http://localhost:4566/' }, CREDS)
    expect(local.base_url).toBe('http://localhost:4566')
    expect(local.auth_config.endpoint_url).toBe('http://localhost:4566')
    expect(local.auth_config.role_arn).toBeUndefined()
  })

  it('has a docs page that parses, with every group and a permissions section', () => {
    const page = getDocPage('integrations/aws')!
    const blocks = parseMarkdown(page.body)
    expect(blocks.length).toBeGreaterThan(10)
    for (const heading of ['Set up', 'Permissions', 'Safety', 'Paging', 'References', 'Examples']) expect(page.body).toContain(`## ${heading}`)
    for (const group of new Set(AWS_ACTIONS.map((a) => a.group))) expect(page.body).toContain(`### ${group}`)
    expect(page.body).not.toMatch(/NZD|NZ\$/)
  })
})

describe('aws templates through the runtime', () => {
  it('EC2 Describe Instances: filters flattened, reservations shaped to instances', async () => {
    const { call, result } = await run('ec2_describe_instances', { filters: { 'tag:env': 'prod', 'instance-state-name': ['running'] }, page_size: 5 }, () => xml(`<DescribeInstancesResponse><requestId>r</requestId><reservationSet><item><instancesSet><item>
      <instanceId>i-0abc</instanceId><instanceType>t3.micro</instanceType><instanceState><name>running</name></instanceState><privateIpAddress>10.0.0.5</privateIpAddress>
      <placement><availabilityZone>eu-west-1a</availabilityZone></placement><tagSet><item><key>Name</key><value>web-1</value></item></tagSet><groupSet><item><groupId>sg-1</groupId></item></groupSet>
    </item></instancesSet></item></reservationSet><nextToken>tok-2</nextToken></DescribeInstancesResponse>`))
    expect(call.url).toBe('https://ec2.eu-west-1.amazonaws.com/')
    expect(form(call.body)).toMatchObject({ Action: 'DescribeInstances', Version: '2016-11-15', 'Filter.1.Name': 'tag:env', 'Filter.1.Value.1': 'prod', 'Filter.2.Name': 'instance-state-name', 'Filter.2.Value.1': 'running', MaxResults: '5' })
    expect(call.headers.authorization).toBe('***')
    expect(result.status).toBe(200)
    expect(result.data).toMatchObject({ count: 1, next_token: 'tok-2', truncated: false })
    expect(result.data.instances[0]).toMatchObject({ instance_id: 'i-0abc', name: 'web-1', state: 'running', instance_type: 't3.micro', private_ip: '10.0.0.5', availability_zone: 'eu-west-1a', security_group_ids: ['sg-1'], tags: { Name: 'web-1' } })
  })

  it('EC2 Terminate with dry_run: DryRun sent, would_succeed returned', async () => {
    const { call, result } = await run('ec2_terminate_instances', { instance_ids: 'i-1, i-2', dry_run: true }, () => xml('<Response><Errors><Error><Code>DryRunOperation</Code><Message>Request would have succeeded, but DryRun flag is set.</Message></Error></Errors></Response>', 412))
    expect(form(call.body)).toMatchObject({ Action: 'TerminateInstances', DryRun: 'true', 'InstanceId.1': 'i-1', 'InstanceId.2': 'i-2' })
    expect(result.status).toBe(200)
    expect(result.data).toMatchObject({ dry_run: true, would_succeed: true })
  })

  it('a region input overrides the connector region (same partition only)', async () => {
    const { call } = await run('ec2_describe_regions', { region: 'us-west-2' }, () => xml('<DescribeRegionsResponse><regionInfo><item><regionName>us-west-2</regionName></item></regionInfo></DescribeRegionsResponse>'))
    expect(call.url).toBe('https://ec2.us-west-2.amazonaws.com/')
    await expect(run('ec2_describe_regions', { region: 'cn-north-1' }, () => xml('<x/>'))).rejects.toThrow(/partition/)
  })

  it('all_pages follows IAM markers and stops at the hard cap', async () => {
    let n = 0
    const { requests, result } = await run('iam_list_users', { all_pages: true }, () => {
      n++
      return xml(`<ListUsersResponse><ListUsersResult><Users><member><UserName>u${n}</UserName></member></Users><IsTruncated>true</IsTruncated><Marker>m${n}</Marker></ListUsersResult></ListUsersResponse>`)
    })
    expect(requests).toHaveLength(20)
    expect(requests[0].url).toBe('https://iam.amazonaws.com/')
    expect(form(requests[1].body).Marker).toBe('m1')
    expect(result.data).toMatchObject({ truncated: true, next_token: 'm20' })
    expect(result.data.users).toHaveLength(20)
  })

  it('ECS Scale Service: JSON 1.1 target and body', async () => {
    const { call, result } = await run('ecs_scale_service', { cluster: 'prod', service: 'api', desired_count: 6 }, () => awsJson({ service: { serviceName: 'api', desiredCount: 6, runningCount: 4 } }))
    expect(call.headers['x-amz-target']).toBe('AmazonEC2ContainerServiceV20141113.UpdateService')
    expect(JSON.parse(call.body!)).toEqual({ cluster: 'prod', service: 'api', desiredCount: 6 })
    expect(result.data).toMatchObject({ desired_count: 6, running_count: 4 })
  })

  it('Lambda Invoke: payload, invocation type, function error and log tail', async () => {
    const { call, result } = await run('lambda_invoke', { function_name: 'nightly-report', payload: { date: '2026-11-28' }, include_logs: true }, () => new Response('{"errorMessage":"boom"}', {
      status: 200, headers: { 'content-type': 'application/json', 'x-amz-function-error': 'Unhandled', 'x-amz-log-result': Buffer.from('START RequestId: 1\nEND').toString('base64'), 'x-amz-executed-version': '$LATEST' },
    }))
    expect(call.url).toBe('https://lambda.eu-west-1.amazonaws.com/2015-03-31/functions/nightly-report/invocations')
    expect(call.headers['x-amz-invocation-type']).toBe('RequestResponse')
    expect(call.headers['x-amz-log-type']).toBe('Tail')
    expect(call.body).toBe('{"date":"2026-11-28"}')
    expect(result.data).toMatchObject({ status_code: 200, function_error: 'Unhandled', result: { errorMessage: 'boom' }, executed_version: '$LATEST', log_tail: 'START RequestId: 1\nEND' })
    const bad = await run('lambda_invoke', { function_name: '../../etc' }, () => awsJson({}))
    expect(bad.result.status).toBe(400)
    expect(bad.requests).toHaveLength(0)
  })

  it('RDS Describe DB Instances reads named members and the Marker', async () => {
    const { call, result } = await run('rds_describe_db_instances', {}, () => xml('<DescribeDBInstancesResponse><DescribeDBInstancesResult><DBInstances><DBInstance><DBInstanceIdentifier>db-1</DBInstanceIdentifier></DBInstance></DBInstances><Marker>mk</Marker></DescribeDBInstancesResult></DescribeDBInstancesResponse>'))
    expect(form(call.body)).toMatchObject({ Action: 'DescribeDBInstances', Version: '2014-10-31' })
    expect(result.data).toEqual({ db_instances: [{ DBInstanceIdentifier: 'db-1' }], next_token: 'mk', truncated: false })
  })

  it('S3 Set Public Access Block sends the XML document, MD5 and payload hash', async () => {
    const { call, result } = await run('s3_put_public_access_block', { bucket: 'example-bucket', block_public_policy: false }, () => new Response(null, { status: 200 }))
    expect(call.method).toBe('PUT')
    expect(call.url).toBe('https://s3.eu-west-1.amazonaws.com/example-bucket?publicAccessBlock=')
    expect(call.body).toContain('<BlockPublicPolicy>false</BlockPublicPolicy>')
    expect(call.body).toContain('<BlockPublicAcls>true</BlockPublicAcls>')
    expect(call.headers['content-md5']).toBeTruthy()
    expect(result.data.configuration).toEqual({ block_public_acls: true, ignore_public_acls: true, block_public_policy: false, restrict_public_buckets: true })
  })

  it('S3 Get Bucket Policy: JSON policy, or exists=false', async () => {
    const policy = { Version: '2012-10-17', Statement: [] }
    const ok = await run('s3_get_bucket_policy', { bucket: 'example-bucket' }, () => new Response(JSON.stringify(policy), { status: 200, headers: { 'content-type': 'application/json' } }))
    expect(ok.result.data).toEqual({ exists: true, policy })
    const none = await run('s3_get_bucket_policy', { bucket: 'example-bucket' }, () => xml('<Error><Code>NoSuchBucketPolicy</Code><Message>The bucket policy does not exist</Message></Error>', 404))
    expect(none.result.data).toEqual({ exists: false, policy: null })
  })

  it('CloudFormation: parameters as a map; "No updates" is not an error', async () => {
    const created = await run('cfn_create_stack', { stack_name: 'sandbox', template_url: 'https://example-bucket.s3.amazonaws.com/t.yaml', parameters: { Env: 'prod' }, capabilities: ['CAPABILITY_IAM'] }, () => xml('<CreateStackResponse><CreateStackResult><StackId>arn:stack</StackId></CreateStackResult></CreateStackResponse>'))
    expect(form(created.call.body)).toMatchObject({ Action: 'CreateStack', 'Parameters.member.1.ParameterKey': 'Env', 'Parameters.member.1.ParameterValue': 'prod', 'Capabilities.member.1': 'CAPABILITY_IAM' })
    expect(created.result.data).toEqual({ stack_id: 'arn:stack' })
    const same = await run('cfn_update_stack', { stack_name: 'sandbox' }, () => xml('<ErrorResponse><Error><Code>ValidationError</Code><Message>No updates are to be performed.</Message></Error></ErrorResponse>', 400))
    expect(form(same.call.body).UsePreviousTemplate).toBe('true')
    expect(same.result.data).toEqual({ stack_id: '', no_changes: true })
  })

  it('Parameter Store: secret_value is stored as SecureString; mistakes are InvalidInput', async () => {
    const put = await run('ssm_put_parameter', { name: '/app/db-password', secret_value: 'hunter2' }, () => awsJson({ Version: 3, Tier: 'Standard' }))
    expect(JSON.parse(put.call.body!)).toMatchObject({ Name: '/app/db-password', Type: 'SecureString', Value: 'hunter2' })
    expect(put.result.data).toEqual({ version: 3, tier: 'Standard' })
    const both = await run('ssm_put_parameter', { name: '/x', value: 'a', secret_value: 'b' }, () => awsJson({}))
    expect(both.result.status).toBe(400)
    expect(both.result.data).toMatchObject({ error: true, code: 'InvalidInput' })
    const read = await run('ssm_get_parameter', { name: '/app/db-password', decrypt: true }, () => awsJson({ Parameter: { Name: '/app/db-password', Type: 'SecureString', Value: 'hunter2', Version: 3 } }))
    expect(read.result.data).toMatchObject({ value: '', secret_value: 'hunter2', type: 'SecureString' })
  })

  it('AWS errors come back with status, code and an actionable message', async () => {
    const { result } = await run('iam_delete_user', { user_name: 'contractor' }, () => xml('<ErrorResponse><Error><Code>AccessDenied</Code><Message>not authorized to perform iam:DeleteUser</Message></Error><RequestId>rid</RequestId></ErrorResponse>', 403))
    expect(result.status).toBe(403)
    expect(result.data).toMatchObject({ error: true, code: 'AccessDenied', kind: 'permission', request_id: 'rid' })
    expect(result.error_message).toMatch(/Add "iam:DeleteUser"/)
  })

  it('Call Any API: known service via Query, unknown service needs a protocol', async () => {
    const { call, result } = await run('aws_call_api', { service: 'sns', action: 'Publish', params: { TopicArn: 'arn:aws:sns:eu-west-1:123456789012:ops', Message: 'Deploy approved' } }, () => xml('<PublishResponse><PublishResult><MessageId>mid-1</MessageId></PublishResult></PublishResponse>'))
    expect(call.url).toBe('https://sns.eu-west-1.amazonaws.com/')
    expect(form(call.body)).toMatchObject({ Action: 'Publish', Version: '2010-03-31', Message: 'Deploy approved' })
    expect(result.data).toMatchObject({ status: 200, data: { MessageId: 'mid-1' } })
    const unknown = await run('aws_call_api', { service: 'glue', action: 'GetJobs' }, () => awsJson({}))
    expect(unknown.result.status).toBe(400)
    expect(unknown.result.error_message).toMatch(/protocol/)
    const json = await run('aws_call_api', { service: 'glue', action: 'GetJobs', protocol: 'json', target_prefix: 'AWSGlue' }, () => awsJson({ Jobs: [] }))
    expect(json.call.headers['x-amz-target']).toBe('AWSGlue.GetJobs')
  })

  it('a custom endpoint (LocalStack) receives every call, signed for the region', async () => {
    const { call } = await run('sts_get_caller_identity', {}, () => xml('<GetCallerIdentityResponse><GetCallerIdentityResult><Account>000000000000</Account></GetCallerIdentityResult></GetCallerIdentityResponse>'), { endpoint_url: 'https://localstack.example.test:4566' })
    expect(call.url).toBe('https://localstack.example.test:4566/')
  })
})

describe('secret redaction', () => {
  const integrationConfig = { auth_config: { _executor: 'aws', access_key_id: CREDS.access_key_id, secret_access_key: CREDS.secret_access_key, region: 'eu-west-1', partition: 'aws' } }

  it('masks secret outputs in the call log copy, not in the result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => awsJson({ Name: 'prod/db', ARN: 'arn:secret', SecretString: '{"password":"hunter2"}', VersionId: 'v1', VersionStages: ['AWSCURRENT'] })))
    const res = await executeAwsReference(integrationConfig, { path_template: '/_internal/aws/secretsmanager_get_secret_value' }, { secret_id: 'prod/db' })
    expect(res.data.secret_string).toBe('{"password":"hunter2"}')
    expect(res.data.secret_json).toEqual({ password: 'hunter2' })
    expect(JSON.stringify(res.logData)).not.toContain('hunter2')
    expect(res.logData).toMatchObject({ secret_string: '***', secret_json: '***', name: 'prod/db' })
  })

  it('never logs the response of Call Any API', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => awsJson({ SecretString: 'hunter2' })))
    const res = await executeAwsReference(integrationConfig, { path_template: '/_internal/aws/aws_call_api' }, { service: 'secretsmanager', action: 'GetSecretValue', params: { SecretId: 'x' } })
    expect(res.data.data.SecretString).toBe('hunter2')
    expect(JSON.stringify(res.logData)).not.toContain('hunter2')
  })

  it('redactAwsLogData masks nested secret-shaped keys but keeps paging tokens', () => {
    expect(redactAwsLogData({ access_key_id: 'AKID', secret_access_key: 'x', next_token: 't', Credentials: { SessionToken: 's' }, list: [{ SecretString: 'y' }] }))
      .toEqual({ access_key_id: 'AKID', secret_access_key: '***', next_token: 't', Credentials: '***', list: [{ SecretString: '***' }] })
  })

  it('reference-executor writes the masked copy to integration_call_logs', async () => {
    const def = getConnectorDefinition('aws')!
    const template = def.referenceTemplates.find((t) => t.key === 'iam_create_access_key')!
    const built = def.buildIntegrationConfig(CONFIG, CREDS)
    const inserts: any[] = []
    const reference = {
      id: 'ref-1', tenant_id: TEST_TENANT, integration_id: 'int-1', name: 'AWS: Create Access Key',
      inputs: template.inputs.map((i) => ({ ...i, id: i.name, default_value: i.defaultValue ?? '' })), outputs: template.outputs,
      request_config: { method: 'POST', path_template: template.pathTemplate, body_template: '', headers: {}, typed_placeholders: true, risk: template.risk },
      integration: { id: 'int-1', tenant_id: TEST_TENANT, name: 'AWS', type: 'aws', config: { ...built, template_vars: { region: 'eu-west-1' } } },
    }
    const builder = (table: string) => {
      const b: any = {
        select: () => b, eq: () => b, in: () => b, maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({ data: table === 'integration_references' ? reference : null, error: null }),
        insert: async (row: any) => { if (table === 'integration_call_logs') inserts.push(row); return { error: null } },
      }
      return b
    }
    vi.stubGlobal('fetch', vi.fn(async () => xml('<CreateAccessKeyResponse><CreateAccessKeyResult><AccessKey><UserName>ci</UserName><AccessKeyId>AKIANEWKEYEXAMPLE</AccessKeyId><Status>Active</Status><SecretAccessKey>brand-new-secret-value</SecretAccessKey></AccessKey></CreateAccessKeyResult></CreateAccessKeyResponse>')))
    const { executeReference } = await import('@/lib/reference-executor')
    const result = await executeReference({ supabase: { from: builder } as any, referenceId: 'ref-1', inputValues: { user_name: 'ci' }, expectedTenantId: TEST_TENANT })
    expect(result.data.secret_access_key).toBe('brand-new-secret-value')
    expect((result.log as any)?.responseBodyForLog).toBeUndefined()
    await vi.waitFor(() => expect(inserts).toHaveLength(1))
    expect(JSON.stringify(inserts[0].response_body)).not.toContain('brand-new-secret-value')
    expect(inserts[0].response_body).toMatchObject({ access_key_id: 'AKIANEWKEYEXAMPLE', secret_access_key: '***' })
    expect(inserts[0].url).toBe('aws://eu-west-1/iam_create_access_key')
  })
})

describe('connection test', () => {
  const auth = { _executor: 'aws', access_key_id: CREDS.access_key_id, secret_access_key: CREDS.secret_access_key, region: 'eu-west-1', partition: 'aws' }

  it('reports the account and identity', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => xml('<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/usertasks</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>')))
    const probe = await probeAwsConnection(auth)
    expect(probe).toEqual({ ok: true, message: 'Connected to AWS account 123456789012 as arn:aws:iam::123456789012:user/usertasks (aws, eu-west-1).' })
  })

  it('tells a bad key from a bad secret and a refused role', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => xml('<ErrorResponse><Error><Code>InvalidClientTokenId</Code><Message>The security token included in the request is invalid.</Message></Error></ErrorResponse>', 403)))
    expect((await probeAwsConnection(auth)).message).toMatch(/did not recognise the access key/)
    vi.stubGlobal('fetch', vi.fn(async () => xml('<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code><Message>x</Message></Error></ErrorResponse>', 403)))
    expect((await probeAwsConnection(auth)).message).toMatch(/secret access key/)
    vi.stubGlobal('fetch', vi.fn(async () => xml('<ErrorResponse><Error><Code>AccessDenied</Code><Message>not authorized to perform: sts:AssumeRole</Message></Error></ErrorResponse>', 403)))
    const role = await probeAwsConnection({ ...auth, role_arn: 'arn:aws:iam::123456789012:role/Ops', external_id: 'ext' })
    expect(role.ok).toBe(false)
    expect(role.message).toMatch(/trust policy/)
    expect(role.message).toMatch(/external ID/)
    expect((await probeAwsConnection({ ...auth, region: 'mars-1' })).message).toMatch(/Invalid AWS region/)
  })
})

describe('reference templates export', () => {
  it('AWS_REFERENCE_TEMPLATES is what the definition registers', () => {
    expect(getConnectorDefinition('aws')!.referenceTemplates).toBe(AWS_REFERENCE_TEMPLATES)
    expect(AWS_REFERENCE_TEMPLATES).toHaveLength(AWS_ACTIONS.length)
  })
})
