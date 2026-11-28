/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hash } from '@smithy/hash-node'
import { HttpRequest } from '@smithy/protocol-http'
import { SignatureV4 } from '@smithy/signature-v4'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { asArray, parseAwsXml } from '@/lib/connectors/aws/xml'
import { flattenQueryParams, tagList, tagMap } from '@/lib/connectors/aws/query'
import { buildAwsRequest, callAws, clearAwsCredentialCache, encodeFormBody, resolveCredentials, validateConnection, type AwsConnection } from '@/lib/connectors/aws/client'
import { AwsError, awsError, isThrottleCode } from '@/lib/connectors/aws/errors'
import { AWS_SERVICES, normaliseCustomEndpoint, resolveEndpoint } from '@/lib/connectors/aws/services'
import { signRequest } from '@/lib/aws/sigv4'

/**
 * lib/connectors/aws: XML / Query protocol handling, request building and
 * signing, AWS error mapping, throttling retries, AssumeRole caching. All
 * HTTP is mocked; credentials are obviously fake.
 */

const CONN: AwsConnection = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'eu-west-1', partition: 'aws', endpoint: null }
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)

interface Sent { url: string; method: string; headers: Record<string, string>; body: string }

function mockFetch(responder: (req: Sent, n: number) => Response | Promise<Response>) {
  const sent: Sent[] = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = String(v)
    const req = { url: String(input), method: String(init.method ?? 'GET'), headers, body: typeof init.body === 'string' ? init.body : '' }
    sent.push(req)
    return responder(req, sent.length)
  }) as unknown as typeof fetch
  return { sent, fetchImpl }
}

const xml = (body: string, status = 200, headers: Record<string, string> = {}) => new Response(body, { status, headers: { 'content-type': 'text/xml', ...headers } })
const noSleep = async () => {}

beforeEach(() => clearAwsCredentialCache())
afterEach(() => vi.useRealTimers())

describe('parseAwsXml', () => {
  it('turns EC2 nested item lists into arrays (same-name nesting)', () => {
    const doc = parseAwsXml(`<?xml version="1.0" encoding="UTF-8"?>
<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">
  <requestId>req-1</requestId>
  <reservationSet>
    <item><reservationId>r-1</reservationId><instancesSet>
      <item><instanceId>i-1</instanceId><instanceState><code>16</code><name>running</name></instanceState>
        <tagSet><item><key>Name</key><value>web &amp; api</value></item></tagSet><groupSet/></item>
      <item><instanceId>i-2</instanceId><tagSet/></item>
    </instancesSet></item>
  </reservationSet>
</DescribeInstancesResponse>`)
    const root = doc.DescribeInstancesResponse
    expect(root.requestId).toBe('req-1')
    expect(root.reservationSet).toHaveLength(1)
    expect(root.reservationSet[0].instancesSet.map((i: any) => i.instanceId)).toEqual(['i-1', 'i-2'])
    expect(root.reservationSet[0].instancesSet[0].tagSet).toEqual([{ key: 'Name', value: 'web & api' }])
    expect(root.reservationSet[0].instancesSet[0].groupSet).toEqual([])
    expect(root.reservationSet[0].instancesSet[1].tagSet).toEqual([])
  })

  it('turns Query member lists into arrays and keeps CDATA and entities', () => {
    const doc = parseAwsXml(`<ListUsersResponse><ListUsersResult><Users>
      <member><UserName>a</UserName><Path><![CDATA[/x<y>/]]></Path></member>
      <member><UserName>b&#x27;s</UserName></member>
    </Users><IsTruncated>false</IsTruncated></ListUsersResult></ListUsersResponse>`)
    const users = doc.ListUsersResponse.ListUsersResult.Users
    expect(users.map((u: any) => u.UserName)).toEqual(['a', "b's"])
    expect(users[0].Path).toBe('/x<y>/')
  })

  it('repeated named children (RDS / S3 lists) become arrays, a single one stays an object', () => {
    const two = parseAwsXml('<R><DBInstances><DBInstance><Id>a</Id></DBInstance><DBInstance><Id>b</Id></DBInstance></DBInstances></R>')
    expect(two.R.DBInstances.DBInstance.map((d: any) => d.Id)).toEqual(['a', 'b'])
    const one = parseAwsXml('<R><DBInstances><DBInstance><Id>a</Id></DBInstance></DBInstances></R>')
    expect(asArray(one.R.DBInstances.DBInstance)).toEqual([{ Id: 'a' }])
  })

  it('rejects malformed XML', () => {
    expect(() => parseAwsXml('<a><b></a>')).toThrow(/Mismatched/)
    expect(() => parseAwsXml('<a>')).toThrow(/Unclosed/)
  })
})

describe('query serialisation', () => {
  it('flattens EC2 style (Name.N) and Query style (Name.member.N)', () => {
    expect(flattenQueryParams({ InstanceId: ['i-1', 'i-2'], Filter: [{ Name: 'tag:env', Value: ['prod', 'dev'] }], DryRun: true }, 'ec2')).toEqual({
      'InstanceId.1': 'i-1', 'InstanceId.2': 'i-2', 'Filter.1.Name': 'tag:env', 'Filter.1.Value.1': 'prod', 'Filter.1.Value.2': 'dev', DryRun: 'true',
    })
    expect(flattenQueryParams({ Tags: [{ Key: 'env', Value: 'prod' }], Preferences: { MinHealthyPercentage: 90 }, Skip: '', 'Tags.Tag.1.Key': 'x' }, 'query')).toEqual({
      'Tags.member.1.Key': 'env', 'Tags.member.1.Value': 'prod', 'Preferences.MinHealthyPercentage': '90', 'Tags.Tag.1.Key': 'x',
    })
  })

  it('encodes form bodies with RFC 3986 escaping, sorted', () => {
    expect(encodeFormBody({ Version: '2016-11-15', Action: 'X', 'Filter.1.Value.1': "a b*(c)!'" })).toBe("Action=X&Filter.1.Value.1=a%20b%2A%28c%29%21%27&Version=2016-11-15")
  })

  it('accepts tags as a map or a list', () => {
    expect(tagList({ env: 'prod' })).toEqual([{ Key: 'env', Value: 'prod' }])
    expect(tagList('[{"key":"a","value":"b"}]')).toEqual([{ Key: 'a', Value: 'b' }])
    expect(tagMap([{ Key: 'a', Value: 'b' }])).toEqual({ a: 'b' })
    expect(() => tagList('nope')).toThrow(/JSON object/)
  })
})

describe('endpoints', () => {
  it('resolves regional, global and partition endpoints', () => {
    expect(resolveEndpoint(AWS_SERVICES.ec2, 'eu-west-1', 'aws')).toEqual({ origin: 'https://ec2.eu-west-1.amazonaws.com', signingRegion: 'eu-west-1' })
    expect(resolveEndpoint(AWS_SERVICES.iam, 'eu-west-1', 'aws')).toEqual({ origin: 'https://iam.amazonaws.com', signingRegion: 'us-east-1' })
    expect(resolveEndpoint(AWS_SERVICES.iam, 'us-gov-west-1', 'aws-us-gov')).toEqual({ origin: 'https://iam.us-gov.amazonaws.com', signingRegion: 'us-gov-west-1' })
    expect(resolveEndpoint(AWS_SERVICES.ec2, 'cn-north-1', 'aws-cn').origin).toBe('https://ec2.cn-north-1.amazonaws.com.cn')
    expect(resolveEndpoint(AWS_SERVICES.ce, 'cn-north-1', 'aws-cn')).toEqual({ origin: 'https://ce.cn-northwest-1.amazonaws.com.cn', signingRegion: 'cn-northwest-1' })
    expect(() => resolveEndpoint(AWS_SERVICES.ce, 'us-gov-west-1', 'aws-us-gov')).toThrow(/not available/)
    expect(resolveEndpoint(AWS_SERVICES.ecs, 'eu-west-1', 'aws', 'http://localstack.internal:4566')).toEqual({ origin: 'http://localstack.internal:4566', signingRegion: 'eu-west-1' })
  })

  it('validates custom endpoints', () => {
    expect(normaliseCustomEndpoint('http://localhost:4566/')).toBe('http://localhost:4566')
    expect(normaliseCustomEndpoint('')).toBeNull()
    expect(() => normaliseCustomEndpoint('ftp://x')).toThrow()
    expect(() => normaliseCustomEndpoint('https://u:p@x')).toThrow(/credentials/)
    expect(() => normaliseCustomEndpoint('https://x/path')).toThrow(/origin/)
  })

  it('validates the connection', () => {
    expect(() => validateConnection({ ...CONN, accessKeyId: '' })).toThrow(/credentials missing/)
    expect(() => validateConnection({ ...CONN, region: 'nowhere' })).toThrow(/Invalid AWS region/)
    expect(() => validateConnection({ ...CONN, region: 'cn-north-1' })).toThrow(/partition/)
    expect(() => validateConnection({ ...CONN, roleArn: 'arn:aws:iam::12:role/x' })).toThrow(/Role ARN/)
    expect(() => validateConnection({ ...CONN, roleArn: 'arn:aws-cn:iam::123456789012:role/x' })).toThrow(/partition/)
    expect(() => validateConnection({ ...CONN, roleArn: 'arn:aws:iam::123456789012:role/ops/x', roleDurationSeconds: 60 })).toThrow(/900/)
    expect(() => validateConnection({ ...CONN, roleArn: 'arn:aws:iam::123456789012:role/ops/x', roleSessionName: 'usertasks' })).not.toThrow()
  })
})

describe('request building and signing', () => {
  it('builds Query, JSON, REST-JSON and REST-XML requests', () => {
    const q = buildAwsRequest(CONN, { service: 'ec2', action: 'StopInstances', params: { InstanceId: ['i-1'], DryRun: true } })
    expect(q).toMatchObject({ method: 'POST', url: 'https://ec2.eu-west-1.amazonaws.com/', body: 'Action=StopInstances&DryRun=true&InstanceId.1=i-1&Version=2016-11-15' })
    expect(q.headers['content-type']).toBe('application/x-www-form-urlencoded; charset=utf-8')

    const j = buildAwsRequest(CONN, { service: 'ecs', action: 'UpdateService', params: { service: 'api', desiredCount: 2 } })
    expect(j.headers).toMatchObject({ 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AmazonEC2ContainerServiceV20141113.UpdateService' })
    expect(JSON.parse(j.body!)).toEqual({ service: 'api', desiredCount: 2 })

    const r = buildAwsRequest(CONN, { service: 'lambda', action: 'Invoke', method: 'POST', path: '/2015-03-31/functions/arn:aws:lambda:eu-west-1:123456789012:function:f/invocations', query: { Qualifier: '$LATEST' }, body: '{}' })
    expect(r.url).toBe('https://lambda.eu-west-1.amazonaws.com/2015-03-31/functions/arn:aws:lambda:eu-west-1:123456789012:function:f/invocations?Qualifier=%24LATEST')

    const s = buildAwsRequest(CONN, { service: 's3', action: 'PutBucketVersioning', method: 'PUT', path: '/example-bucket', query: { versioning: '' }, body: '<V/>' })
    expect(s.url).toBe('https://s3.eu-west-1.amazonaws.com/example-bucket?versioning=')
    expect(s.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
    expect(s.headers['content-md5']).toBeTruthy()

    expect(() => buildAwsRequest(CONN, { service: 'lambda', action: 'X', path: '/a/%2e%2e/b' })).toThrow(/Unsafe/)
    expect(() => buildAwsRequest(CONN, { service: 'lambda', action: 'X', path: '/a/../b' })).toThrow(/Unsafe/)
  })

  it('signs a Lambda ARN path the way the AWS SDK does (double-encoded canonical path)', async () => {
    const built = buildAwsRequest(CONN, { service: 'lambda', action: 'Invoke', method: 'POST', path: '/2015-03-31/functions/arn:aws:lambda:eu-west-1:123456789012:function:f/invocations', body: '{"a":1}', headers: { 'content-type': 'application/json' } })
    const ours = signRequest({ method: 'POST', url: built.url, headers: built.headers, body: built.body, region: 'eu-west-1', service: 'lambda', credentials: CONN, now: NOW })
    const url = new URL(built.url)
    // The SDK escapes the (already-encoded) path once more: encoded ARN on the wire, %253A in the canonical request.
    const sdk = await new SignatureV4({ service: 'lambda', region: 'eu-west-1', credentials: CONN, sha256: Hash.bind(null, 'sha256'), uriEscapePath: true, applyChecksum: false }).sign(new HttpRequest({
      method: 'POST', protocol: 'https:', hostname: url.hostname, path: url.pathname, headers: { ...built.headers, host: url.host }, body: built.body,
    }), { signingDate: new Date(NOW) })
    expect(ours.authorization).toBe((sdk.headers as Record<string, string>).authorization)
  })

  it('signs Query POSTs the way the AWS SDK does', async () => {
    const built = buildAwsRequest({ ...CONN, sessionToken: 'session/token+=' }, { service: 'iam', action: 'ListUsers', params: { MaxItems: 5 } })
    const ours = signRequest({ method: 'POST', url: built.url, headers: built.headers, body: built.body, region: built.signingRegion, service: 'iam', credentials: { ...CONN, sessionToken: 'session/token+=' }, now: NOW })
    const sdk = await new SignatureV4({ service: 'iam', region: 'us-east-1', credentials: { ...CONN, sessionToken: 'session/token+=' }, sha256: Hash.bind(null, 'sha256'), uriEscapePath: true, applyChecksum: false }).sign(new HttpRequest({
      method: 'POST', protocol: 'https:', hostname: 'iam.amazonaws.com', path: '/', headers: { ...built.headers, host: 'iam.amazonaws.com' }, body: built.body,
    }), { signingDate: new Date(NOW) })
    expect(ours.authorization).toBe((sdk.headers as Record<string, string>).authorization)
    expect(ours.authorization).toContain('/us-east-1/iam/aws4_request')
  })
})

describe('callAws', () => {
  it('parses Query results (Result wrapper and request id) and never sends Host itself', async () => {
    const { sent, fetchImpl } = mockFetch(() => xml('<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/ops</Arn></GetCallerIdentityResult><ResponseMetadata><RequestId>rid-1</RequestId></ResponseMetadata></GetCallerIdentityResponse>'))
    const res = await callAws(CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, { fetchImpl })
    expect(res.data).toEqual({ Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/ops' })
    expect(res.requestId).toBe('rid-1')
    expect(sent[0].url).toBe('https://sts.eu-west-1.amazonaws.com/')
    expect(sent[0].headers.host).toBeUndefined()
    expect(sent[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/sts\/aws4_request/)
  })

  it('maps Query, EC2 and JSON errors and keeps the AWS code', async () => {
    const queryErr = mockFetch(() => xml('<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>User: arn:aws:iam::123456789012:user/ops is not authorized</Message></Error><RequestId>r</RequestId></ErrorResponse>', 403))
    await expect(callAws(CONN, { service: 'iam', action: 'DeleteUser', params: {} }, { fetchImpl: queryErr.fetchImpl })).rejects.toMatchObject({ kind: 'permission', code: 'AccessDenied', status: 403, requestId: 'r' })
    await expect(callAws(CONN, { service: 'iam', action: 'DeleteUser', params: {} }, { fetchImpl: queryErr.fetchImpl })).rejects.toThrow(/Add "iam:DeleteUser"/)

    const ec2Err = mockFetch(() => xml('<Response><Errors><Error><Code>InvalidInstanceID.NotFound</Code><Message>The instance ID does not exist</Message></Error></Errors><RequestID>x</RequestID></Response>', 400))
    await expect(callAws(CONN, { service: 'ec2', action: 'StopInstances', params: {} }, { fetchImpl: ec2Err.fetchImpl })).rejects.toMatchObject({ kind: 'not_found', code: 'InvalidInstanceID.NotFound' })

    const jsonErr = mockFetch(() => new Response(JSON.stringify({ __type: 'com.amazonaws.secretsmanager#ResourceNotFoundException', message: 'Secrets Manager can\'t find the specified secret.' }), { status: 400, headers: { 'content-type': 'application/x-amz-json-1.1' } }))
    await expect(callAws(CONN, { service: 'secretsmanager', action: 'GetSecretValue', params: {} }, { fetchImpl: jsonErr.fetchImpl })).rejects.toMatchObject({ kind: 'not_found', code: 'ResourceNotFoundException' })

    const badKey = mockFetch(() => xml('<ErrorResponse><Error><Code>InvalidClientTokenId</Code><Message>The security token included in the request is invalid.</Message></Error></ErrorResponse>', 403))
    await expect(callAws(CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, { fetchImpl: badKey.fetchImpl })).rejects.toMatchObject({ kind: 'credentials' })
    const badSecret = mockFetch(() => xml('<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code><Message>bad AKIAIOSFODNN7EXAMPLE sig</Message></Error></ErrorResponse>', 403))
    const err = await callAws(CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, { fetchImpl: badSecret.fetchImpl }).catch((e) => e)
    expect(err.message).toMatch(/secret access key/)
    expect(err.message).not.toContain('AKIAIOSFODNN7EXAMPLE')
  })

  it('turns an EC2 DryRunOperation into a dry-run success', async () => {
    const { fetchImpl } = mockFetch(() => xml('<Response><Errors><Error><Code>DryRunOperation</Code><Message>Request would have succeeded, but DryRun flag is set.</Message></Error></Errors></Response>', 412))
    const res = await callAws(CONN, { service: 'ec2', action: 'TerminateInstances', params: { DryRun: true } }, { fetchImpl })
    expect(res.data).toEqual({ dry_run: true, would_succeed: true, message: 'Request would have succeeded, but DryRun flag is set.' })
  })

  it('retries throttling for every call, 5xx only for idempotent calls', async () => {
    const throttled = mockFetch((_, n) => (n < 3 ? xml('<ErrorResponse><Error><Code>Throttling</Code><Message>Rate exceeded</Message></Error></ErrorResponse>', 400) : xml('<SetDesiredCapacityResponse><ResponseMetadata><RequestId>ok</RequestId></ResponseMetadata></SetDesiredCapacityResponse>')))
    const sleep = vi.fn(noSleep)
    await callAws(CONN, { service: 'autoscaling', action: 'SetDesiredCapacity', params: {} }, { fetchImpl: throttled.fetchImpl, sleep })
    expect(throttled.sent).toHaveLength(3)
    expect(sleep).toHaveBeenCalledTimes(2)
    // Each attempt is signed afresh.
    expect(throttled.sent[0].headers.authorization).toBeTruthy()

    const server = mockFetch(() => xml('<ErrorResponse><Error><Code>InternalFailure</Code></Error></ErrorResponse>', 500))
    await expect(callAws(CONN, { service: 'ec2', action: 'RunInstances', params: {} }, { fetchImpl: server.fetchImpl, sleep: noSleep })).rejects.toMatchObject({ kind: 'server' })
    expect(server.sent).toHaveLength(1)
    const serverRead = mockFetch(() => xml('<ErrorResponse><Error><Code>InternalFailure</Code></Error></ErrorResponse>', 500))
    await expect(callAws(CONN, { service: 'ec2', action: 'DescribeInstances', params: {}, idempotent: true }, { fetchImpl: serverRead.fetchImpl, sleep: noSleep })).rejects.toMatchObject({ kind: 'server' })
    expect(serverRead.sent).toHaveLength(3)

    const persistent = mockFetch(() => new Response('{"__type":"ThrottlingException","message":"slow down"}', { status: 400, headers: { 'retry-after': '0' } }))
    await expect(callAws(CONN, { service: 'ssm', action: 'GetParameter', params: {} }, { fetchImpl: persistent.fetchImpl, sleep: noSleep })).rejects.toMatchObject({ kind: 'throttled', code: 'ThrottlingException' })
    expect(persistent.sent).toHaveLength(3)
  })

  it('re-signs an S3 bucket call for the bucket region once', async () => {
    const { sent, fetchImpl } = mockFetch((_, n) => (n === 1
      ? xml('<Error><Code>PermanentRedirect</Code><Message>wrong endpoint</Message></Error>', 301, { 'x-amz-bucket-region': 'us-west-2' })
      : xml('<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>')))
    const res = await callAws(CONN, { service: 's3', action: 'GetBucketVersioning', method: 'GET', path: '/example-bucket', query: { versioning: '' }, idempotent: true }, { fetchImpl })
    expect(res.data).toEqual({ VersioningConfiguration: { Status: 'Enabled' } })
    expect(sent.map((s) => new URL(s.url).host)).toEqual(['s3.eu-west-1.amazonaws.com', 's3.us-west-2.amazonaws.com'])
    expect(sent[1].headers.authorization).toContain('/us-west-2/s3/aws4_request')
  })

  it('does not follow a 307 Location: re-signs for x-amz-bucket-region instead', async () => {
    const { sent, fetchImpl } = mockFetch((_, n) => (n === 1
      ? xml('<Error><Code>TemporaryRedirect</Code></Error>', 307, { 'x-amz-bucket-region': 'ap-southeast-2', location: 'https://evil.example.com/steal' })
      : xml('<VersioningConfiguration/>')))
    await callAws(CONN, { service: 's3', action: 'GetBucketVersioning', method: 'GET', path: '/example-bucket', query: { versioning: '' }, idempotent: true }, { fetchImpl })
    expect(sent.map((s) => new URL(s.url).host)).toEqual(['s3.eu-west-1.amazonaws.com', 's3.ap-southeast-2.amazonaws.com'])
  })

  it('explains an unknown host (wrong region / partition)', async () => {
    const fetchImpl = vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }) as unknown as typeof fetch
    await expect(callAws(CONN, { service: 'ecs', action: 'ListClusters', params: {} }, { fetchImpl, sleep: noSleep })).rejects.toThrow(/does not resolve/)
  })
})

describe('AssumeRole credentials', () => {
  const ROLE_CONN: AwsConnection = { ...CONN, roleArn: 'arn:aws:iam::123456789012:role/UserTasksAutomation', externalId: 'ext-123', roleSessionName: 'usertasks' }
  const assumeXml = (expiresAt: Date, key = 'ASIATEMPKEYEXAMPLE') => xml(`<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>${key}</AccessKeyId><SecretAccessKey>temp-secret</SecretAccessKey><SessionToken>temp-session-token</SessionToken><Expiration>${expiresAt.toISOString()}</Expiration></Credentials><AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/UserTasksAutomation/usertasks</Arn></AssumedRoleUser></AssumeRoleResult></AssumeRoleResponse>`)
  const identityXml = () => xml('<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>')

  it('assumes the role once, signs calls with the temporary credentials and caches them', async () => {
    let clock = NOW
    const { sent, fetchImpl } = mockFetch((req) => (req.body.includes('Action=AssumeRole') ? assumeXml(new Date(NOW + 3600_000)) : identityXml()))
    const opts = { fetchImpl, now: () => clock }
    await callAws(ROLE_CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, opts)
    await callAws(ROLE_CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, opts)
    expect(sent.filter((s) => s.body.includes('Action=AssumeRole'))).toHaveLength(1)
    const assume = sent[0]
    expect(assume.body).toContain('ExternalId=ext-123')
    expect(assume.body).toContain('RoleArn=arn%3Aaws%3Aiam%3A%3A123456789012%3Arole%2FUserTasksAutomation')
    expect(assume.headers.authorization).toContain('Credential=AKIDEXAMPLE/')
    expect(sent[1].headers.authorization).toContain('Credential=ASIATEMPKEYEXAMPLE/')
    expect(sent[1].headers['x-amz-security-token']).toBe('temp-session-token')

    // Within five minutes of expiry the role is assumed again.
    clock = NOW + 3600_000 - 4 * 60_000
    await callAws(ROLE_CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, opts)
    expect(sent.filter((s) => s.body.includes('Action=AssumeRole'))).toHaveLength(2)
  })

  it('shares one AssumeRole between concurrent calls', async () => {
    const { sent, fetchImpl } = mockFetch((req) => (req.body.includes('Action=AssumeRole') ? assumeXml(new Date(NOW + 3600_000)) : identityXml()))
    await Promise.all([1, 2, 3].map(() => resolveCredentials(ROLE_CONN, { fetchImpl, now: () => NOW })))
    expect(sent).toHaveLength(1)
  })

  it('drops cached credentials AWS reports expired and retries once', async () => {
    let assumes = 0
    let calls = 0
    const { fetchImpl } = mockFetch((req) => {
      if (req.body.includes('Action=AssumeRole')) { assumes++; return assumeXml(new Date(NOW + 3600_000), assumes === 1 ? 'ASIAOLDEXAMPLE' : 'ASIANEWEXAMPLE') }
      calls++
      return calls === 1 ? xml('<ErrorResponse><Error><Code>ExpiredToken</Code><Message>The security token included in the request is expired</Message></Error></ErrorResponse>', 400) : identityXml()
    })
    const res = await callAws(ROLE_CONN, { service: 'sts', action: 'GetCallerIdentity', params: {} }, { fetchImpl, now: () => NOW })
    expect(res.data.Account).toBe('123456789012')
    expect(assumes).toBe(2)
  })

  it('reports an AssumeRole refusal as a permission error on sts:AssumeRole', async () => {
    const { fetchImpl } = mockFetch(() => xml('<ErrorResponse><Error><Code>AccessDenied</Code><Message>not authorized to perform: sts:AssumeRole</Message></Error></ErrorResponse>', 403))
    await expect(callAws(ROLE_CONN, { service: 'ec2', action: 'DescribeInstances', params: {} }, { fetchImpl })).rejects.toThrow(/sts:AssumeRole/)
  })
})

describe('awsError', () => {
  it('classifies codes and scrubs access keys', () => {
    expect(isThrottleCode('RequestLimitExceeded')).toBe(true)
    expect(isThrottleCode('SomethingThrottledError')).toBe(true)
    expect(isThrottleCode('AccessDenied')).toBe(false)
    const cases: Array<[string, number, string]> = [
      ['UnauthorizedOperation', 403, 'permission'], ['ExpiredTokenException', 400, 'expired'], ['OptInRequired', 403, 'region'],
      ['IncorrectInstanceState', 400, 'conflict'], ['ValidationError', 400, 'validation'], ['NoSuchBucket', 404, 'not_found'], ['ServiceUnavailable', 503, 'throttled'],
    ]
    for (const [code, status, kind] of cases) expect(awsError({ code, status, operation: 'ec2:X' }).kind, code).toBe(kind)
    const e = awsError({ code: 'AccessDenied', status: 403, providerMessage: 'key ASIAABCDEFGHIJKLMNOP denied', operation: 'iam:CreateUser' })
    expect(e).toBeInstanceOf(AwsError)
    expect(e.message).toContain('(AccessDenied)')
    expect(e.message).not.toContain('ASIAABCDEFGHIJKLMNOP')
  })
})
