/**
 * AWS service table: protocol, API version, signing name and endpoint rules
 * for every service the AWS connector calls (and the defaults the generic
 * "Call any AWS API" action uses for known services).
 *
 * Endpoint shapes (checked against the AWS endpoint tables, Nov 2026):
 *   regional   https://<prefix>.<region>.amazonaws.com       (aws, aws-us-gov)
 *              https://<prefix>.<region>.amazonaws.com.cn    (aws-cn)
 *   IAM        global: iam.amazonaws.com (us-east-1), iam.us-gov.amazonaws.com
 *              (us-gov-west-1), iam.cn-north-1.amazonaws.com.cn (cn-north-1)
 *   Cost Explorer: ce.us-east-1.amazonaws.com, ce.cn-northwest-1.amazonaws.com.cn
 *   Organizations: organizations.us-east-1.amazonaws.com,
 *              organizations.us-gov-west-1.amazonaws.com,
 *              organizations.cn-northwest-1.amazonaws.com.cn
 *
 * A custom endpoint (LocalStack, a VPC endpoint, a FIPS host) replaces the
 * host for every service; requests are still signed for the configured
 * region (or the service's global signing region).
 */
 

export type AwsPartition = 'aws' | 'aws-us-gov' | 'aws-cn'
export type AwsProtocol = 'query' | 'ec2' | 'json' | 'rest-json' | 'rest-xml'

export interface AwsServiceSpec {
  /** Endpoint prefix (also the service id used by the generic action). */
  id: string
  label: string
  /** SigV4 service name. */
  signingName: string
  protocol: AwsProtocol
  apiVersion?: string
  /** JSON protocol: X-Amz-Target prefix and content type version. */
  targetPrefix?: string
  jsonVersion?: '1.0' | '1.1'
  /** Global services: one endpoint (and signing region) per partition. */
  global?: Partial<Record<AwsPartition, { host: string; region: string }>>
}

export const AWS_SERVICES: Record<string, AwsServiceSpec> = {
  ec2: { id: 'ec2', label: 'EC2', signingName: 'ec2', protocol: 'ec2', apiVersion: '2016-11-15' },
  iam: {
    id: 'iam', label: 'IAM', signingName: 'iam', protocol: 'query', apiVersion: '2010-05-08',
    global: {
      aws: { host: 'iam.amazonaws.com', region: 'us-east-1' },
      'aws-us-gov': { host: 'iam.us-gov.amazonaws.com', region: 'us-gov-west-1' },
      'aws-cn': { host: 'iam.cn-north-1.amazonaws.com.cn', region: 'cn-north-1' },
    },
  },
  sts: { id: 'sts', label: 'STS', signingName: 'sts', protocol: 'query', apiVersion: '2011-06-15' },
  autoscaling: { id: 'autoscaling', label: 'Auto Scaling', signingName: 'autoscaling', protocol: 'query', apiVersion: '2011-01-01' },
  cloudformation: { id: 'cloudformation', label: 'CloudFormation', signingName: 'cloudformation', protocol: 'query', apiVersion: '2010-05-15' },
  rds: { id: 'rds', label: 'RDS', signingName: 'rds', protocol: 'query', apiVersion: '2014-10-31' },
  monitoring: { id: 'monitoring', label: 'CloudWatch', signingName: 'monitoring', protocol: 'query', apiVersion: '2010-08-01' },
  elasticloadbalancing: { id: 'elasticloadbalancing', label: 'Elastic Load Balancing v2', signingName: 'elasticloadbalancing', protocol: 'query', apiVersion: '2015-12-01' },
  sns: { id: 'sns', label: 'SNS', signingName: 'sns', protocol: 'query', apiVersion: '2010-03-31' },
  ecs: { id: 'ecs', label: 'ECS', signingName: 'ecs', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'AmazonEC2ContainerServiceV20141113' },
  ssm: { id: 'ssm', label: 'Systems Manager', signingName: 'ssm', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'AmazonSSM' },
  secretsmanager: { id: 'secretsmanager', label: 'Secrets Manager', signingName: 'secretsmanager', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'secretsmanager' },
  logs: { id: 'logs', label: 'CloudWatch Logs', signingName: 'logs', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'Logs_20140328' },
  dynamodb: { id: 'dynamodb', label: 'DynamoDB', signingName: 'dynamodb', protocol: 'json', jsonVersion: '1.0', targetPrefix: 'DynamoDB_20120810' },
  kms: { id: 'kms', label: 'KMS', signingName: 'kms', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'TrentService' },
  ce: {
    id: 'ce', label: 'Cost Explorer', signingName: 'ce', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'AWSInsightsIndexService',
    global: {
      aws: { host: 'ce.us-east-1.amazonaws.com', region: 'us-east-1' },
      'aws-cn': { host: 'ce.cn-northwest-1.amazonaws.com.cn', region: 'cn-northwest-1' },
    },
  },
  organizations: {
    id: 'organizations', label: 'Organizations', signingName: 'organizations', protocol: 'json', jsonVersion: '1.1', targetPrefix: 'AWSOrganizationsV20161128',
    global: {
      aws: { host: 'organizations.us-east-1.amazonaws.com', region: 'us-east-1' },
      'aws-us-gov': { host: 'organizations.us-gov-west-1.amazonaws.com', region: 'us-gov-west-1' },
      'aws-cn': { host: 'organizations.cn-northwest-1.amazonaws.com.cn', region: 'cn-northwest-1' },
    },
  },
  lambda: { id: 'lambda', label: 'Lambda', signingName: 'lambda', protocol: 'rest-json' },
  s3: { id: 's3', label: 'S3', signingName: 's3', protocol: 'rest-xml' },
}

export const AWS_PARTITIONS: { value: AwsPartition; label: string }[] = [
  { value: 'aws', label: 'AWS (commercial)' },
  { value: 'aws-us-gov', label: 'AWS GovCloud (US)' },
  { value: 'aws-cn', label: 'AWS China' },
]

export function partitionDomain(partition: AwsPartition): string {
  return partition === 'aws-cn' ? 'amazonaws.com.cn' : 'amazonaws.com'
}

/** The partition a region belongs to. */
export function partitionOfRegion(region: string): AwsPartition {
  if (region.startsWith('cn-')) return 'aws-cn'
  if (region.startsWith('us-gov-')) return 'aws-us-gov'
  return 'aws'
}

export const AWS_REGION_RE = /^[a-z]{2}(-gov|-iso[a-z]*)?-[a-z]+-\d{1,2}$/

export function isValidAwsRegion(region: string): boolean {
  return AWS_REGION_RE.test(region)
}

/** AWS endpoint hosts the connector talks to (a custom endpoint aside). */
export function isAwsHost(host: string): boolean {
  return /^[a-z0-9.-]+\.amazonaws\.com(\.cn)?$/i.test(host)
}

export interface ResolvedEndpoint {
  /** Origin without a trailing slash, e.g. https://ec2.eu-west-1.amazonaws.com */
  origin: string
  /** SigV4 region. */
  signingRegion: string
}

/**
 * Endpoint for a service call. `customEndpoint` (validated by the caller to
 * be an http(s) origin) wins; then the partition's global endpoint; then the
 * regional pattern.
 */
export function resolveEndpoint(
  service: AwsServiceSpec,
  region: string,
  partition: AwsPartition,
  customEndpoint?: string | null,
): ResolvedEndpoint {
  const global = service.global?.[partition]
  const signingRegion = global?.region ?? region
  if (customEndpoint) return { origin: customEndpoint.replace(/\/+$/, ''), signingRegion }
  if (global) return { origin: `https://${global.host}`, signingRegion }
  if (service.global && !global) {
    throw new Error(`${service.label} is not available in the ${partition} partition`)
  }
  return { origin: `https://${service.id}.${region}.${partitionDomain(partition)}`, signingRegion }
}

/**
 * Normalise a custom endpoint value: an http(s) origin (no path, query or
 * credentials). Returns null for empty input; throws for anything else.
 */
export function normaliseCustomEndpoint(value: unknown): string | null {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('Custom endpoint must be an http(s) URL such as http://localhost:4566') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Custom endpoint must use http or https')
  if (url.username || url.password) throw new Error('Custom endpoint must not contain credentials')
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) throw new Error('Custom endpoint must be an origin only (no path or query)')
  return `${url.protocol}//${url.host}`
}
