/**
 * EC2: instances, security groups, volumes, snapshots, AMIs, tags, regions,
 * VPCs / subnets. EC2 Query protocol (lists as Name.N), XML responses with
 * camelCase members; every change action supports DryRun.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import type { AwsActionContext, AwsActionSpec } from './types'
import { DRY_RUN_INPUT, PAGE_INPUTS, bool, compact, ec2Filters, int, list, objList, paginate, reqStr, str } from './helpers'
import { tagList } from '../query'
import { asArray } from '../xml'

const EC2 = 'EC2'

/** EC2 tagSet → { key: value }. */
export function ec2TagMap(tagSet: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const t of asArray(tagSet as any)) {
    if (t && typeof t.key === 'string') out[t.key] = String(t.value ?? '')
  }
  return out
}

/** An EC2 list item with tagSet replaced by a tags map. */
export function ec2Item(item: any): any {
  if (!item || typeof item !== 'object') return item
  const { tagSet, ...rest } = item
  return tagSet === undefined ? rest : { ...rest, tags: ec2TagMap(tagSet) }
}

export function shapeInstance(item: any, includeRaw = false) {
  const tags = ec2TagMap(item?.tagSet)
  return {
    instance_id: item?.instanceId ?? '',
    name: tags.Name ?? '',
    state: item?.instanceState?.name ?? '',
    instance_type: item?.instanceType ?? '',
    image_id: item?.imageId ?? '',
    launch_time: item?.launchTime ?? '',
    availability_zone: item?.placement?.availabilityZone ?? '',
    private_ip: item?.privateIpAddress ?? '',
    public_ip: item?.ipAddress ?? '',
    vpc_id: item?.vpcId ?? '',
    subnet_id: item?.subnetId ?? '',
    platform: item?.platformDetails ?? item?.platform ?? '',
    security_group_ids: asArray(item?.groupSet).map((g: any) => g?.groupId).filter(Boolean),
    iam_instance_profile: item?.iamInstanceProfile?.arn ?? '',
    tags,
    ...(includeRaw ? { raw: item } : {}),
  }
}

function stateChanges(data: any) {
  return asArray(data?.instancesSet).map((i: any) => ({
    instance_id: i?.instanceId ?? '',
    previous_state: i?.previousState?.name ?? '',
    current_state: i?.currentState?.name ?? '',
  }))
}

function tagSpec(resourceType: string, tags: unknown) {
  const t = tagList(tags)
  return t.length ? [{ ResourceType: resourceType, Tag: t }] : undefined
}

function dry(v: Record<string, any>) {
  return bool(v.dry_run) ? { DryRun: true } : {}
}

/** Dry-run results pass through; other results are shaped. */
function orDry(data: any, shape: () => Record<string, any>): Record<string, any> {
  return data?.dry_run ? data : shape()
}

const ec2 = (ctx: AwsActionContext, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service: 'ec2', action, params, idempotent })

const INSTANCE_IDS = { name: 'instance_ids', type: 'array' as const, required: true, description: 'Instance IDs (i-…): a list, JSON array or comma-separated text' }
const FILTERS = { name: 'filters', type: 'object' as const, required: false, description: 'EC2 filters, e.g. {"instance-state-name":["running"],"tag:env":"prod"}' }

export const EC2_ACTIONS: AwsActionSpec[] = [
  {
    key: 'ec2_describe_instances', name: 'EC2: Describe Instances', group: EC2, risk: 'read', paginated: true,
    description: 'List EC2 instances (optionally by ID or filter) with state, type, IPs and tags',
    permissions: ['ec2:DescribeInstances'],
    inputs: [
      { name: 'instance_ids', type: 'array', required: false, description: 'Only these instance IDs' },
      FILTERS,
      { name: 'include_raw', type: 'boolean', required: false, description: 'Include the full AWS instance record as raw', defaultValue: 'false' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'instances', type: 'array' }, { name: 'count', type: 'number' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    example: { filters: { 'tag:env': 'prod', 'instance-state-name': ['running'] } },
    run: async (ctx, v) => {
      const ids = list(v.instance_ids)
      const raw = bool(v.include_raw) === true
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000,
        items: (d) => asArray(d?.reservationSet).flatMap((r: any) => asArray(r?.instancesSet)),
      }, (extra) => ({ service: 'ec2', action: 'DescribeInstances', idempotent: true, params: compact({ InstanceId: ids, Filter: ec2Filters(v.filters), ...extra }) }))
      const instances = page.items.map((i) => shapeInstance(i, raw))
      return { instances, count: instances.length, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_describe_instance_status', name: 'EC2: Describe Instance Status', group: EC2, risk: 'read', paginated: true,
    description: 'Instance state plus system / instance status checks and scheduled events',
    permissions: ['ec2:DescribeInstanceStatus'],
    inputs: [
      { name: 'instance_ids', type: 'array', required: false, description: 'Only these instance IDs' },
      { name: 'include_all_instances', type: 'boolean', required: false, description: 'Include stopped instances too', defaultValue: 'true' },
      FILTERS, ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'statuses', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.instance_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000, items: (d) => asArray(d?.instanceStatusSet),
      }, (extra) => ({ service: 'ec2', action: 'DescribeInstanceStatus', idempotent: true, params: compact({ InstanceId: ids, IncludeAllInstances: bool(v.include_all_instances) ?? true, Filter: ec2Filters(v.filters), ...extra }) }))
      const statuses = page.items.map((s: any) => ({
        instance_id: s?.instanceId ?? '',
        state: s?.instanceState?.name ?? '',
        availability_zone: s?.availabilityZone ?? '',
        system_status: s?.systemStatus?.status ?? '',
        instance_status: s?.instanceStatus?.status ?? '',
        events: asArray(s?.eventsSet),
      }))
      return { statuses, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_start_instances', name: 'EC2: Start Instances', group: EC2, risk: 'write', dryRun: true,
    description: 'Start stopped EC2 instances', permissions: ['ec2:StartInstances'],
    inputs: [INSTANCE_IDS, DRY_RUN_INPUT],
    outputs: [{ name: 'instances', type: 'array' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'StartInstances', { InstanceId: list(v.instance_ids), ...dry(v) })
      return orDry(res.data, () => ({ instances: stateChanges(res.data) }))
    },
  },
  {
    key: 'ec2_stop_instances', name: 'EC2: Stop Instances', group: EC2, risk: 'write', dryRun: true,
    description: 'Stop running EC2 instances (optionally hibernate or force)', permissions: ['ec2:StopInstances'],
    inputs: [
      INSTANCE_IDS,
      { name: 'force', type: 'boolean', required: false, description: 'Force stop (no OS shutdown; last resort)', defaultValue: 'false' },
      { name: 'hibernate', type: 'boolean', required: false, description: 'Hibernate instead of stop (must be enabled on the instance)', defaultValue: 'false' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'instances', type: 'array' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'StopInstances', compact({ InstanceId: list(v.instance_ids), Force: bool(v.force) || undefined, Hibernate: bool(v.hibernate) || undefined, ...dry(v) }))
      return orDry(res.data, () => ({ instances: stateChanges(res.data) }))
    },
  },
  {
    key: 'ec2_reboot_instances', name: 'EC2: Reboot Instances', group: EC2, risk: 'write', dryRun: true,
    description: 'Reboot EC2 instances', permissions: ['ec2:RebootInstances'],
    inputs: [INSTANCE_IDS, DRY_RUN_INPUT],
    outputs: [{ name: 'rebooted', type: 'boolean' }, { name: 'instance_ids', type: 'array' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.instance_ids)
      const res = await ec2(ctx, 'RebootInstances', { InstanceId: ids, ...dry(v) })
      return orDry(res.data, () => ({ rebooted: String(res.data?.return ?? 'true') === 'true', instance_ids: ids }))
    },
  },
  {
    key: 'ec2_terminate_instances', name: 'EC2: Terminate Instances', group: EC2, risk: 'destructive', dryRun: true,
    description: 'Permanently terminate EC2 instances (instance store and delete-on-termination volumes are lost)', permissions: ['ec2:TerminateInstances'],
    inputs: [INSTANCE_IDS, DRY_RUN_INPUT],
    outputs: [{ name: 'instances', type: 'array' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'TerminateInstances', { InstanceId: list(v.instance_ids), ...dry(v) })
      return orDry(res.data, () => ({ instances: stateChanges(res.data) }))
    },
  },
  {
    key: 'ec2_run_instances', name: 'EC2: Run Instances', group: EC2, risk: 'write', dryRun: true,
    description: 'Launch new EC2 instances from an AMI',
    permissions: ['ec2:RunInstances', 'ec2:CreateTags', 'iam:PassRole (when an instance profile is given)'],
    inputs: [
      { name: 'image_id', type: 'string', required: true, description: 'AMI ID (ami-…)' },
      { name: 'instance_type', type: 'string', required: true, description: 'Instance type, e.g. t3.micro' },
      { name: 'count', type: 'number', required: false, description: 'Number of instances (all or nothing)', defaultValue: '1' },
      { name: 'subnet_id', type: 'string', required: false, description: 'Subnet (subnet-…)' },
      { name: 'security_group_ids', type: 'array', required: false, description: 'Security group IDs (sg-…)' },
      { name: 'key_name', type: 'string', required: false, description: 'EC2 key pair name' },
      { name: 'iam_instance_profile', type: 'string', required: false, description: 'Instance profile name or ARN' },
      { name: 'user_data', type: 'string', required: false, description: 'User data script (plain text; encoded for you)' },
      { name: 'tags', type: 'object', required: false, description: 'Tags for the instances and their volumes, e.g. {"Name":"web-1"}' },
      { name: 'client_token', type: 'string', required: false, description: 'Idempotency token: a retried call with the same token launches nothing new' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'reservation_id', type: 'string' }, { name: 'instances', type: 'array' }, { name: 'instance_ids', type: 'array' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    example: { image_id: 'ami-0123456789abcdef0', instance_type: 't3.micro', tags: { Name: 'build-runner' } },
    run: async (ctx, v) => {
      const count = int(v.count, 'count') ?? 1
      if (count < 1 || count > 100) throw new Error('count must be 1–100')
      const profile = str(v.iam_instance_profile)
      const userData = str(v.user_data)
      const tags = tagList(v.tags)
      const res = await ec2(ctx, 'RunInstances', compact({
        ImageId: reqStr(v.image_id, 'image_id'),
        InstanceType: reqStr(v.instance_type, 'instance_type'),
        MinCount: count, MaxCount: count,
        SubnetId: str(v.subnet_id),
        SecurityGroupId: list(v.security_group_ids),
        KeyName: str(v.key_name),
        IamInstanceProfile: profile ? (profile.startsWith('arn:') ? { Arn: profile } : { Name: profile }) : undefined,
        UserData: userData ? Buffer.from(userData, 'utf8').toString('base64') : undefined,
        TagSpecification: tags.length ? [{ ResourceType: 'instance', Tag: tags }, { ResourceType: 'volume', Tag: tags }] : undefined,
        ClientToken: str(v.client_token),
        ...dry(v),
      }))
      return orDry(res.data, () => {
        const instances = asArray(res.data?.instancesSet).map((i: any) => shapeInstance(i))
        return { reservation_id: res.data?.reservationId ?? '', instances, instance_ids: instances.map((i) => i.instance_id) }
      })
    },
  },
  {
    key: 'ec2_modify_instance_type', name: 'EC2: Change Instance Type', group: EC2, risk: 'write', dryRun: true,
    description: 'Resize a stopped instance to another instance type', permissions: ['ec2:ModifyInstanceAttribute'],
    inputs: [
      { name: 'instance_id', type: 'string', required: true, description: 'Instance ID (must be stopped)' },
      { name: 'instance_type', type: 'string', required: true, description: 'New instance type, e.g. m6i.large' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'modified', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'ModifyInstanceAttribute', { InstanceId: reqStr(v.instance_id, 'instance_id'), InstanceType: { Value: reqStr(v.instance_type, 'instance_type') }, ...dry(v) })
      return orDry(res.data, () => ({ modified: true }))
    },
  },
  // ── Security groups ──
  {
    key: 'ec2_describe_security_groups', name: 'EC2: Describe Security Groups', group: EC2, risk: 'read', paginated: true,
    description: 'List security groups with their inbound and outbound rules', permissions: ['ec2:DescribeSecurityGroups'],
    inputs: [{ name: 'group_ids', type: 'array', required: false, description: 'Only these group IDs' }, FILTERS, ...PAGE_INPUTS],
    outputs: [{ name: 'security_groups', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.group_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000, items: (d) => asArray(d?.securityGroupInfo),
      }, (extra) => ({ service: 'ec2', action: 'DescribeSecurityGroups', idempotent: true, params: compact({ GroupId: ids, Filter: ec2Filters(v.filters), ...extra }) }))
      return { security_groups: page.items.map(ec2Item), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_create_security_group', name: 'EC2: Create Security Group', group: EC2, risk: 'write', dryRun: true,
    description: 'Create a security group in a VPC (no inbound rules until you add them)', permissions: ['ec2:CreateSecurityGroup', 'ec2:CreateTags'],
    inputs: [
      { name: 'group_name', type: 'string', required: true, description: 'Group name' },
      { name: 'description', type: 'string', required: true, description: 'Group description' },
      { name: 'vpc_id', type: 'string', required: false, description: 'VPC (default VPC when empty)' },
      { name: 'tags', type: 'object', required: false, description: 'Tags, e.g. {"team":"ops"}' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'group_id', type: 'string' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'CreateSecurityGroup', compact({ GroupName: reqStr(v.group_name, 'group_name'), GroupDescription: reqStr(v.description, 'description'), VpcId: str(v.vpc_id), TagSpecification: tagSpec('security-group', v.tags), ...dry(v) }))
      return orDry(res.data, () => ({ group_id: res.data?.groupId ?? '' }))
    },
  },
  ...(['authorize', 'revoke'] as const).map((verb): AwsActionSpec => ({
    key: `ec2_${verb}_security_group_ingress`,
    name: `EC2: ${verb === 'authorize' ? 'Add' : 'Remove'} Inbound Rule`,
    group: EC2,
    // Opening a port changes who can reach a network: high risk.
    risk: verb === 'authorize' ? 'destructive' : 'write',
    dryRun: true,
    description: verb === 'authorize'
      ? 'Allow inbound traffic to a security group (a port range from CIDR blocks or another group)'
      : 'Remove an inbound rule from a security group (must match the rule exactly)',
    permissions: [verb === 'authorize' ? 'ec2:AuthorizeSecurityGroupIngress' : 'ec2:RevokeSecurityGroupIngress'],
    inputs: [
      { name: 'group_id', type: 'string', required: true, description: 'Security group ID (sg-…)' },
      { name: 'protocol', type: 'string', required: false, description: 'tcp, udp, icmp or -1 (all)', defaultValue: 'tcp' },
      { name: 'from_port', type: 'number', required: false, description: 'First port' },
      { name: 'to_port', type: 'number', required: false, description: 'Last port (default: from_port)' },
      { name: 'cidrs', type: 'array', required: false, description: 'IPv4 CIDR blocks, e.g. ["203.0.113.0/24"]' },
      { name: 'source_group_id', type: 'string', required: false, description: 'Allow traffic from this security group instead of CIDRs' },
      { name: 'rule_description', type: 'string', required: false, description: 'Rule description' },
      { name: 'ip_permissions', type: 'array', required: false, description: 'Advanced: AWS IpPermissions JSON (replaces the simple inputs)' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'success', type: 'boolean' }, { name: 'rules', type: 'array' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    example: verb === 'authorize' ? { group_id: 'sg-0123456789abcdef0', protocol: 'tcp', from_port: 443, cidrs: ['203.0.113.0/24'] } : undefined,
    run: async (ctx, v) => {
      let perms = objList(v.ip_permissions, 'ip_permissions')
      if (!perms.length) {
        const from = int(v.from_port, 'from_port')
        const protocol = str(v.protocol) ?? 'tcp'
        if (protocol !== '-1' && from === undefined) throw new Error('from_port is required (or use protocol -1 for all traffic)')
        const cidrs = list(v.cidrs)
        const source = str(v.source_group_id)
        if (!cidrs.length && !source) throw new Error('Give cidrs or source_group_id')
        const description = str(v.rule_description)
        perms = [compact({
          IpProtocol: protocol,
          FromPort: protocol === '-1' ? undefined : from,
          ToPort: protocol === '-1' ? undefined : (int(v.to_port, 'to_port') ?? from),
          IpRanges: cidrs.map((c) => compact({ CidrIp: c, Description: description })),
          Groups: source ? [compact({ GroupId: source, Description: description })] : undefined,
        })]
      }
      // EC2 Query serialises UserIdGroupPairs as IpPermissions.N.Groups.N.
      const res = await ec2(ctx, verb === 'authorize' ? 'AuthorizeSecurityGroupIngress' : 'RevokeSecurityGroupIngress', { GroupId: reqStr(v.group_id, 'group_id'), IpPermissions: perms, ...dry(v) })
      return orDry(res.data, () => ({ success: String(res.data?.return ?? 'true') === 'true', rules: asArray(res.data?.securityGroupRuleSet) }))
    },
  })),
  {
    key: 'ec2_delete_security_group', name: 'EC2: Delete Security Group', group: EC2, risk: 'destructive', dryRun: true,
    description: 'Delete a security group (fails while instances or other groups use it)', permissions: ['ec2:DeleteSecurityGroup'],
    inputs: [{ name: 'group_id', type: 'string', required: true, description: 'Security group ID (sg-…)' }, DRY_RUN_INPUT],
    outputs: [{ name: 'deleted', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'DeleteSecurityGroup', { GroupId: reqStr(v.group_id, 'group_id'), ...dry(v) })
      return orDry(res.data, () => ({ deleted: true }))
    },
  },
  // ── Volumes and snapshots ──
  {
    key: 'ec2_describe_volumes', name: 'EC2: Describe Volumes', group: EC2, risk: 'read', paginated: true,
    description: 'List EBS volumes with size, type, state and attachments', permissions: ['ec2:DescribeVolumes'],
    inputs: [{ name: 'volume_ids', type: 'array', required: false, description: 'Only these volume IDs' }, FILTERS, ...PAGE_INPUTS],
    outputs: [{ name: 'volumes', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.volume_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 500, items: (d) => asArray(d?.volumeSet),
      }, (extra) => ({ service: 'ec2', action: 'DescribeVolumes', idempotent: true, params: compact({ VolumeId: ids, Filter: ec2Filters(v.filters), ...extra }) }))
      return { volumes: page.items.map(ec2Item), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_create_volume', name: 'EC2: Create Volume', group: EC2, risk: 'write', dryRun: true,
    description: 'Create an EBS volume (empty or from a snapshot)', permissions: ['ec2:CreateVolume', 'ec2:CreateTags'],
    inputs: [
      { name: 'availability_zone', type: 'string', required: true, description: 'Availability Zone, e.g. us-east-1a' },
      { name: 'size_gib', type: 'number', required: false, description: 'Size in GiB (required without a snapshot)' },
      { name: 'volume_type', type: 'string', required: false, description: 'gp3, gp2, io1, io2, st1, sc1, standard', defaultValue: 'gp3' },
      { name: 'snapshot_id', type: 'string', required: false, description: 'Create from this snapshot' },
      { name: 'iops', type: 'number', required: false, description: 'Provisioned IOPS (gp3 / io1 / io2)' },
      { name: 'throughput', type: 'number', required: false, description: 'Throughput MiB/s (gp3)' },
      { name: 'encrypted', type: 'boolean', required: false, description: 'Encrypt the volume' },
      { name: 'kms_key_id', type: 'string', required: false, description: 'KMS key for encryption' },
      { name: 'tags', type: 'object', required: false, description: 'Tags' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'volume_id', type: 'string' }, { name: 'state', type: 'string' }, { name: 'volume', type: 'object' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'CreateVolume', compact({
        AvailabilityZone: reqStr(v.availability_zone, 'availability_zone'), Size: int(v.size_gib, 'size_gib'), VolumeType: str(v.volume_type),
        SnapshotId: str(v.snapshot_id), Iops: int(v.iops, 'iops'), Throughput: int(v.throughput, 'throughput'), Encrypted: bool(v.encrypted),
        KmsKeyId: str(v.kms_key_id), TagSpecification: tagSpec('volume', v.tags), ...dry(v),
      }))
      return orDry(res.data, () => ({ volume_id: res.data?.volumeId ?? '', state: res.data?.status ?? '', volume: ec2Item(res.data) }))
    },
  },
  {
    key: 'ec2_attach_volume', name: 'EC2: Attach Volume', group: EC2, risk: 'write', dryRun: true,
    description: 'Attach an EBS volume to an instance', permissions: ['ec2:AttachVolume'],
    inputs: [
      { name: 'volume_id', type: 'string', required: true, description: 'Volume ID (vol-…)' },
      { name: 'instance_id', type: 'string', required: true, description: 'Instance ID' },
      { name: 'device', type: 'string', required: true, description: 'Device name, e.g. /dev/sdf' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'state', type: 'string' }, { name: 'attachment', type: 'object' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'AttachVolume', { VolumeId: reqStr(v.volume_id, 'volume_id'), InstanceId: reqStr(v.instance_id, 'instance_id'), Device: reqStr(v.device, 'device'), ...dry(v) })
      return orDry(res.data, () => ({ state: res.data?.status ?? '', attachment: res.data }))
    },
  },
  {
    key: 'ec2_detach_volume', name: 'EC2: Detach Volume', group: EC2, risk: 'write', dryRun: true,
    description: 'Detach an EBS volume from its instance', permissions: ['ec2:DetachVolume'],
    inputs: [
      { name: 'volume_id', type: 'string', required: true, description: 'Volume ID (vol-…)' },
      { name: 'instance_id', type: 'string', required: false, description: 'Instance ID' },
      { name: 'force', type: 'boolean', required: false, description: 'Force detach (risk of data loss)', defaultValue: 'false' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'state', type: 'string' }, { name: 'attachment', type: 'object' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'DetachVolume', compact({ VolumeId: reqStr(v.volume_id, 'volume_id'), InstanceId: str(v.instance_id), Force: bool(v.force) || undefined, ...dry(v) }))
      return orDry(res.data, () => ({ state: res.data?.status ?? '', attachment: res.data }))
    },
  },
  {
    key: 'ec2_delete_volume', name: 'EC2: Delete Volume', group: EC2, risk: 'destructive', dryRun: true,
    description: 'Permanently delete a detached EBS volume', permissions: ['ec2:DeleteVolume'],
    inputs: [{ name: 'volume_id', type: 'string', required: true, description: 'Volume ID (vol-…)' }, DRY_RUN_INPUT],
    outputs: [{ name: 'deleted', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'DeleteVolume', { VolumeId: reqStr(v.volume_id, 'volume_id'), ...dry(v) })
      return orDry(res.data, () => ({ deleted: true }))
    },
  },
  {
    key: 'ec2_describe_snapshots', name: 'EC2: Describe Snapshots', group: EC2, risk: 'read', paginated: true,
    description: 'List EBS snapshots (your own by default)', permissions: ['ec2:DescribeSnapshots'],
    inputs: [
      { name: 'snapshot_ids', type: 'array', required: false, description: 'Only these snapshot IDs' },
      { name: 'owner', type: 'string', required: false, description: 'Owner: self, amazon or an account ID', defaultValue: 'self' },
      FILTERS, ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'snapshots', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.snapshot_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000, items: (d) => asArray(d?.snapshotSet),
      }, (extra) => ({ service: 'ec2', action: 'DescribeSnapshots', idempotent: true, params: compact({ SnapshotId: ids, Owner: ids.length ? undefined : list(v.owner ?? 'self'), Filter: ec2Filters(v.filters), ...extra }) }))
      return { snapshots: page.items.map(ec2Item), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_create_snapshot', name: 'EC2: Create Snapshot', group: EC2, risk: 'write', dryRun: true,
    description: 'Snapshot an EBS volume (point-in-time backup)', permissions: ['ec2:CreateSnapshot', 'ec2:CreateTags'],
    inputs: [
      { name: 'volume_id', type: 'string', required: true, description: 'Volume ID (vol-…)' },
      { name: 'description', type: 'string', required: false, description: 'Snapshot description' },
      { name: 'tags', type: 'object', required: false, description: 'Tags' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'snapshot_id', type: 'string' }, { name: 'state', type: 'string' }, { name: 'snapshot', type: 'object' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'CreateSnapshot', compact({ VolumeId: reqStr(v.volume_id, 'volume_id'), Description: str(v.description), TagSpecification: tagSpec('snapshot', v.tags), ...dry(v) }))
      return orDry(res.data, () => ({ snapshot_id: res.data?.snapshotId ?? '', state: res.data?.status ?? '', snapshot: ec2Item(res.data) }))
    },
  },
  {
    key: 'ec2_delete_snapshot', name: 'EC2: Delete Snapshot', group: EC2, risk: 'destructive', dryRun: true,
    description: 'Permanently delete an EBS snapshot', permissions: ['ec2:DeleteSnapshot'],
    inputs: [{ name: 'snapshot_id', type: 'string', required: true, description: 'Snapshot ID (snap-…)' }, DRY_RUN_INPUT],
    outputs: [{ name: 'deleted', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'DeleteSnapshot', { SnapshotId: reqStr(v.snapshot_id, 'snapshot_id'), ...dry(v) })
      return orDry(res.data, () => ({ deleted: true }))
    },
  },
  // ── AMIs ──
  {
    key: 'ec2_describe_images', name: 'EC2: Describe Images (AMIs)', group: EC2, risk: 'read', paginated: true,
    description: 'List AMIs (your own by default)', permissions: ['ec2:DescribeImages'],
    inputs: [
      { name: 'image_ids', type: 'array', required: false, description: 'Only these AMI IDs' },
      { name: 'owners', type: 'array', required: false, description: 'Owners: self, amazon, aws-marketplace or account IDs', defaultValue: 'self' },
      FILTERS, ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'images', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.image_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000, items: (d) => asArray(d?.imagesSet),
      }, (extra) => ({ service: 'ec2', action: 'DescribeImages', idempotent: true, params: compact({ ImageId: ids, Owner: ids.length ? undefined : list(v.owners ?? 'self'), Filter: ec2Filters(v.filters), ...extra }) }))
      return { images: page.items.map(ec2Item), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_create_image', name: 'EC2: Create Image (AMI)', group: EC2, risk: 'write', dryRun: true,
    description: 'Create an AMI from an instance', permissions: ['ec2:CreateImage', 'ec2:CreateTags'],
    inputs: [
      { name: 'instance_id', type: 'string', required: true, description: 'Instance ID' },
      { name: 'name', type: 'string', required: true, description: 'AMI name (unique in the account and region)' },
      { name: 'description', type: 'string', required: false, description: 'AMI description' },
      { name: 'no_reboot', type: 'boolean', required: false, description: 'Do not reboot the instance first (file system may be inconsistent)', defaultValue: 'false' },
      { name: 'tags', type: 'object', required: false, description: 'Tags for the AMI and its snapshots' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'image_id', type: 'string' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const tags = tagList(v.tags)
      const res = await ec2(ctx, 'CreateImage', compact({
        InstanceId: reqStr(v.instance_id, 'instance_id'), Name: reqStr(v.name, 'name'), Description: str(v.description), NoReboot: bool(v.no_reboot) || undefined,
        TagSpecification: tags.length ? [{ ResourceType: 'image', Tag: tags }, { ResourceType: 'snapshot', Tag: tags }] : undefined, ...dry(v),
      }))
      return orDry(res.data, () => ({ image_id: res.data?.imageId ?? '' }))
    },
  },
  {
    key: 'ec2_deregister_image', name: 'EC2: Deregister Image (AMI)', group: EC2, risk: 'destructive', dryRun: true,
    description: 'Deregister an AMI (its snapshots are kept unless deleted separately)', permissions: ['ec2:DeregisterImage'],
    inputs: [{ name: 'image_id', type: 'string', required: true, description: 'AMI ID (ami-…)' }, DRY_RUN_INPUT],
    outputs: [{ name: 'deregistered', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'DeregisterImage', { ImageId: reqStr(v.image_id, 'image_id'), ...dry(v) })
      return orDry(res.data, () => ({ deregistered: true }))
    },
  },
  // ── Tags ──
  {
    key: 'ec2_create_tags', name: 'EC2: Add or Update Tags', group: EC2, risk: 'write', dryRun: true,
    description: 'Add or overwrite tags on EC2 resources (instances, volumes, snapshots, AMIs, security groups …)', permissions: ['ec2:CreateTags'],
    inputs: [
      { name: 'resource_ids', type: 'array', required: true, description: 'Resource IDs' },
      { name: 'tags', type: 'object', required: true, description: 'Tags, e.g. {"owner":"ops","env":"prod"}' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'success', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    example: { resource_ids: ['i-0123456789abcdef0'], tags: { owner: 'ops' } },
    run: async (ctx, v) => {
      const tags = tagList(v.tags)
      if (!tags.length) throw new Error('Input "tags" is required')
      const res = await ec2(ctx, 'CreateTags', { ResourceId: list(v.resource_ids), Tag: tags, ...dry(v) })
      return orDry(res.data, () => ({ success: true }))
    },
  },
  {
    key: 'ec2_delete_tags', name: 'EC2: Remove Tags', group: EC2, risk: 'write', dryRun: true,
    description: 'Remove tags (by key) from EC2 resources', permissions: ['ec2:DeleteTags'],
    inputs: [
      { name: 'resource_ids', type: 'array', required: true, description: 'Resource IDs' },
      { name: 'tag_keys', type: 'array', required: true, description: 'Tag keys to remove' },
      DRY_RUN_INPUT,
    ],
    outputs: [{ name: 'success', type: 'boolean' }, { name: 'dry_run', type: 'boolean' }, { name: 'would_succeed', type: 'boolean' }],
    run: async (ctx, v) => {
      const keys = list(v.tag_keys)
      if (!keys.length) throw new Error('Input "tag_keys" is required')
      const res = await ec2(ctx, 'DeleteTags', { ResourceId: list(v.resource_ids), Tag: keys.map((Key) => ({ Key })), ...dry(v) })
      return orDry(res.data, () => ({ success: true }))
    },
  },
  // ── Network and regions ──
  {
    key: 'ec2_describe_vpcs', name: 'EC2: Describe VPCs', group: EC2, risk: 'read', paginated: true,
    description: 'List VPCs', permissions: ['ec2:DescribeVpcs'],
    inputs: [{ name: 'vpc_ids', type: 'array', required: false, description: 'Only these VPC IDs' }, FILTERS, ...PAGE_INPUTS],
    outputs: [{ name: 'vpcs', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.vpc_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000, items: (d) => asArray(d?.vpcSet),
      }, (extra) => ({ service: 'ec2', action: 'DescribeVpcs', idempotent: true, params: compact({ VpcId: ids, Filter: ec2Filters(v.filters), ...extra }) }))
      return { vpcs: page.items.map(ec2Item), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_describe_subnets', name: 'EC2: Describe Subnets', group: EC2, risk: 'read', paginated: true,
    description: 'List subnets with their VPC, Availability Zone and free addresses', permissions: ['ec2:DescribeSubnets'],
    inputs: [{ name: 'subnet_ids', type: 'array', required: false, description: 'Only these subnet IDs' }, FILTERS, ...PAGE_INPUTS],
    outputs: [{ name: 'subnets', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const ids = list(v.subnet_ids)
      const page = await paginate(ctx, ids.length ? { ...v, page_size: undefined } : v, {
        tokenIn: 'NextToken', tokenOut: 'nextToken', limitIn: 'MaxResults', maxLimit: 1000, items: (d) => asArray(d?.subnetSet),
      }, (extra) => ({ service: 'ec2', action: 'DescribeSubnets', idempotent: true, params: compact({ SubnetId: ids, Filter: ec2Filters(v.filters), ...extra }) }))
      return { subnets: page.items.map(ec2Item), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'ec2_describe_regions', name: 'EC2: Describe Regions', group: EC2, risk: 'read',
    description: 'List the regions enabled for the account (or all, with opt-in status)', permissions: ['ec2:DescribeRegions'],
    inputs: [{ name: 'all_regions', type: 'boolean', required: false, description: 'Include regions not enabled for the account', defaultValue: 'false' }],
    outputs: [{ name: 'regions', type: 'array' }],
    run: async (ctx, v) => {
      const res = await ec2(ctx, 'DescribeRegions', compact({ AllRegions: bool(v.all_regions) || undefined }), true)
      return { regions: asArray(res.data?.regionInfo).map((r: any) => ({ region: r?.regionName ?? '', endpoint: r?.regionEndpoint ?? '', opt_in_status: r?.optInStatus ?? '' })) }
    },
  },
]
