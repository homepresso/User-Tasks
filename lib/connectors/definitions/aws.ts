import type { ConnectorDefinition, ReferenceTemplate } from '../registry'
import { awsS3Connector } from './aws-s3'
import { AWS_ACTIONS, AWS_PATH_PREFIX } from '../aws/actions'
import { AWS_PARTITIONS, partitionDomain, partitionOfRegion, normaliseCustomEndpoint, type AwsPartition } from '../aws/services'
import { AWS_RECOMMENDED_POLICY_ACTIONS } from '../aws/permissions'

/**
 * AWS management connector (key `aws`): EC2, Auto Scaling, ECS, Lambda,
 * RDS, IAM, S3 buckets, CloudFormation, Systems Manager, Secrets Manager,
 * CloudWatch, Logs, Cost Explorer, Organizations, STS and a generic "call
 * any AWS API" action. Runs in lib/connectors/aws (SigV4 over the Query /
 * EC2 / JSON / REST protocols). The aws_s3 connector keeps object actions.
 */

const regionOptions = [
  ...(awsS3Connector.fields.find((field) => field.key === 'region')?.options ?? []),
  { value: 'us-gov-west-1', label: 'AWS GovCloud (US-West)' },
  { value: 'us-gov-east-1', label: 'AWS GovCloud (US-East)' },
  { value: 'cn-north-1', label: 'China (Beijing)' },
  { value: 'cn-northwest-1', label: 'China (Ningxia)' },
]

export const AWS_REFERENCE_TEMPLATES: ReferenceTemplate[] = AWS_ACTIONS.map((action) => ({
  key: action.key,
  name: action.name,
  description: action.description,
  method: 'POST',
  pathTemplate: `${AWS_PATH_PREFIX}${action.key}`,
  risk: action.risk,
  inputs: action.inputs.map((input) => ({
    name: input.name,
    type: input.type,
    required: Boolean(input.required),
    description: input.description,
    ...(input.defaultValue !== undefined ? { defaultValue: input.defaultValue } : {}),
    location: 'body' as const,
  })),
  outputs: action.outputs,
}))

export const awsConnector: ConnectorDefinition = {
  key: 'aws',
  name: 'AWS (management)',
  description: 'Manage AWS: EC2, Auto Scaling, ECS, Lambda, RDS, IAM, S3 buckets, CloudFormation, Systems Manager, Secrets Manager, CloudWatch, Cost Explorer and any other AWS API',
  category: 'cloud',
  icon: 'Cloud',
  color: '#FF9900',
  docsUrl: '/docs/integrations/aws',
  recommendedPermissions: {
    title: 'IAM policy (least privilege)',
    items: [
      'Read-only start: attach the AWS managed ReadOnlyAccess or ViewOnlyAccess policy and enable only the read references.',
      `For change actions, allow only the ones you enable, e.g. ${AWS_RECOMMENDED_POLICY_ACTIONS.slice(0, 6).join(', ')} …`,
      'Scope with resource ARNs and conditions (aws:ResourceTag/env, ec2:ResourceTag/managed-by = usertasks).',
      'AssumeRole: the access key needs sts:AssumeRole on the role; the role\'s trust policy names that principal and requires the external ID.',
    ],
    note: 'The docs page lists the IAM action of every reference and a sample policy. Destructive references (delete, terminate, IAM, secrets) always need a person\'s approval when an agent uses them.',
  },
  fields: [
    {
      key: 'region', label: 'Default region', type: 'select', required: true, options: regionOptions, defaultValue: 'us-east-1',
      helpText: 'Regional references run here unless their region input says otherwise.',
    },
    {
      key: 'partition', label: 'Partition', type: 'select', required: false, options: AWS_PARTITIONS, defaultValue: 'aws',
      helpText: 'AWS (commercial), AWS GovCloud (US) or AWS China. Must match the region.',
    },
    {
      key: 'role_arn', label: 'Role to assume (optional)', type: 'text', required: false,
      placeholder: 'arn:aws:iam::123456789012:role/UserTasksAutomation',
      helpText: 'The access key assumes this role (sts:AssumeRole) and every call uses the role\'s temporary credentials, renewed automatically.',
    },
    {
      key: 'external_id', label: 'External ID (optional)', type: 'text', required: false,
      helpText: 'Required when the role\'s trust policy has an sts:ExternalId condition.',
    },
    {
      key: 'role_session_name', label: 'Role session name', type: 'text', required: false, defaultValue: 'usertasks',
      helpText: 'Shown in CloudTrail as the session that made each call.',
    },
    {
      key: 'role_duration_seconds', label: 'Role session duration (seconds)', type: 'number', required: false, defaultValue: '3600',
      helpText: '900–43200, up to the role\'s maximum session duration.',
    },
    {
      key: 'endpoint_url', label: 'Custom endpoint (optional)', type: 'text', required: false,
      placeholder: 'http://localhost:4566',
      validation: { type: 'url' },
      helpText: 'Send every call to this origin instead of AWS (LocalStack, a VPC endpoint). A private address must be allowed with EGRESS_PRIVATE_ALLOW.',
    },
  ],
  credentialFields: [
    {
      key: 'access_key_id', label: 'Access key ID', type: 'text', placeholder: 'AKIA...', required: true,
      helpText: 'IAM → Users → your automation user → Security credentials → Create access key',
    },
    {
      key: 'secret_access_key', label: 'Secret access key', type: 'password', required: true,
      helpText: 'Shown once when the access key is created',
    },
    {
      key: 'session_token', label: 'Session token (optional)', type: 'password', required: false,
      helpText: 'Only for temporary credentials (they stop working when they expire; prefer a role to assume).',
    },
  ],
  referenceTemplates: AWS_REFERENCE_TEMPLATES,
  buildIntegrationConfig: (config, credentials) => {
    const region = String(config.region || 'us-east-1').trim()
    const partition = (String(config.partition || '').trim() || partitionOfRegion(region)) as AwsPartition
    let endpoint: string | null = null
    try { endpoint = normaliseCustomEndpoint(config.endpoint_url) } catch { endpoint = String(config.endpoint_url ?? '').trim() || null }
    const duration = Number(config.role_duration_seconds)
    return {
      base_url: endpoint ?? `https://sts.${region}.${partitionDomain(partition)}`,
      auth_type: 'api_key',
      auth_config: {
        _executor: 'aws',
        access_key_id: String(credentials.access_key_id ?? '').trim(),
        secret_access_key: credentials.secret_access_key,
        ...(credentials.session_token ? { session_token: credentials.session_token } : {}),
        region,
        partition,
        ...(endpoint ? { endpoint_url: endpoint } : {}),
        ...(config.role_arn ? { role_arn: String(config.role_arn).trim() } : {}),
        ...(config.role_arn && config.external_id ? { external_id: String(config.external_id).trim() } : {}),
        ...(config.role_arn && config.role_session_name ? { role_session_name: String(config.role_session_name).trim() } : {}),
        ...(config.role_arn && Number.isFinite(duration) && duration > 0 ? { role_duration_seconds: Math.floor(duration) } : {}),
      },
    }
  },
}
