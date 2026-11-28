/**
 * "Call any AWS API": the long tail. Known services (lib/connectors/aws/
 * services) need only service + action + params; others give the protocol
 * and its API version / target prefix. Always destructive (the action is
 * not known in advance) and its response is never written to the call log.
 */
 

import type { AwsActionSpec } from './types'
import { compact, obj, reqStr, str } from './helpers'
import { AWS_SERVICES, type AwsProtocol, type AwsServiceSpec } from '../services'

const PROTOCOLS: AwsProtocol[] = ['query', 'ec2', 'json', 'rest-json', 'rest-xml']
const SERVICE_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const ACTION_RE = /^[A-Za-z][A-Za-z0-9]{1,127}$/

export const GENERIC_ACTIONS: AwsActionSpec[] = [
  {
    key: 'aws_call_api', name: 'AWS: Call Any API', group: 'Any AWS API', risk: 'destructive',
    description: 'Call any AWS API action by service and action name (Query, EC2, JSON or REST protocols). For actions without a ready-made reference',
    permissions: ['the IAM action being called'],
    inputs: [
      { name: 'service', type: 'string', required: true, description: 'Endpoint prefix, e.g. ec2, iam, sns, dynamodb, kms, elasticloadbalancing' },
      { name: 'action', type: 'string', required: true, description: 'API action, e.g. DescribeLoadBalancers' },
      { name: 'params', type: 'object', required: false, description: 'Request parameters with AWS member names (JSON). Query lists may be JSON arrays' },
      { name: 'protocol', type: 'string', required: false, description: 'query, ec2, json, rest-json or rest-xml (needed for services not built in)' },
      { name: 'api_version', type: 'string', required: false, description: 'Query / EC2 protocol API version, e.g. 2010-03-31' },
      { name: 'target_prefix', type: 'string', required: false, description: 'JSON protocol X-Amz-Target prefix, e.g. DynamoDB_20120810' },
      { name: 'json_version', type: 'string', required: false, description: 'JSON protocol version: 1.0 or 1.1', defaultValue: '1.1' },
      { name: 'signing_name', type: 'string', required: false, description: 'SigV4 service name when it differs from service' },
      { name: 'method', type: 'string', required: false, description: 'REST protocols: HTTP method', defaultValue: 'GET' },
      { name: 'path', type: 'string', required: false, description: 'REST protocols: request path, e.g. /2015-03-31/functions/' },
      { name: 'query', type: 'object', required: false, description: 'REST protocols: query string parameters' },
      { name: 'body', type: 'string', required: false, description: 'REST protocols: request body (JSON text or XML)' },
    ],
    outputs: [{ name: 'status', type: 'number' }, { name: 'data', type: 'object' }, { name: 'request_id', type: 'string' }],
    example: { service: 'sns', action: 'Publish', params: { TopicArn: 'arn:aws:sns:us-east-1:123456789012:ops-alerts', Message: 'Deploy approved' } },
    run: async (ctx, v) => {
      const service = reqStr(v.service, 'service').toLowerCase()
      if (!SERVICE_ID_RE.test(service)) throw new Error('service must be an AWS endpoint prefix such as ec2 or sns')
      const action = reqStr(v.action, 'action')
      if (!ACTION_RE.test(action)) throw new Error('action must be an AWS API action name such as DescribeInstances')
      const known = AWS_SERVICES[service]
      const protocol = (str(v.protocol) ?? known?.protocol) as AwsProtocol | undefined
      if (!protocol || !PROTOCOLS.includes(protocol)) throw new Error(`Give protocol (${PROTOCOLS.join(', ')}) for the ${service} service`)
      const jsonVersion = str(v.json_version) ?? known?.jsonVersion ?? '1.1'
      if (jsonVersion !== '1.0' && jsonVersion !== '1.1') throw new Error('json_version must be 1.0 or 1.1')
      const spec: AwsServiceSpec = compact({
        id: service,
        label: known?.label ?? service,
        signingName: str(v.signing_name) ?? known?.signingName ?? service,
        protocol,
        apiVersion: str(v.api_version) ?? (known?.protocol === protocol ? known?.apiVersion : undefined),
        targetPrefix: str(v.target_prefix) ?? (known?.protocol === protocol ? known?.targetPrefix : undefined),
        jsonVersion: jsonVersion as '1.0' | '1.1',
        global: known?.global,
      }) as AwsServiceSpec
      if ((protocol === 'query' || protocol === 'ec2') && !spec.apiVersion) throw new Error('api_version is required for this service')
      if (protocol === 'json' && !spec.targetPrefix) throw new Error('target_prefix is required for this service')
      const params = obj(v.params, 'params') ?? {}
      const rest = protocol === 'rest-json' || protocol === 'rest-xml'
      const queryObj = obj(v.query, 'query')
      const body = v.body === undefined || v.body === '' ? undefined : typeof v.body === 'string' ? v.body : JSON.stringify(v.body)
      const res = await ctx.call({
        service, spec, action,
        ...(rest
          ? { method: (str(v.method) ?? 'GET').toUpperCase(), path: str(v.path) ?? '/', query: queryObj ? Object.fromEntries(Object.entries(queryObj).map(([k, val]) => [k, String(val)])) : {}, body }
          : { params }),
        idempotent: /^(Describe|List|Get)/.test(action) && (!rest || (str(v.method) ?? 'GET').toUpperCase() === 'GET'),
        iamAction: `${spec.signingName}:${action}`,
      })
      return { status: res.status, data: res.data, request_id: res.requestId ?? '' }
    },
  },
]
