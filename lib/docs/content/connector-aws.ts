import type { DocPageDef } from '../types'
import { AWS_ACTIONS } from '@/lib/connectors/aws/actions'
import { sampleReadOnlyPolicy } from '@/lib/connectors/aws/permissions'

/**
 * The AWS management connector page. The reference tables are generated
 * from the action catalogue (lib/connectors/aws/actions), so every
 * reference is documented with its inputs, outputs, risk and IAM actions.
 */

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

const RISK_LABEL = { read: 'read', write: 'write', destructive: '**destructive**' } as const

function actionTables(): string {
  const groups = new Map<string, typeof AWS_ACTIONS>()
  for (const action of AWS_ACTIONS) {
    const list = groups.get(action.group) ?? []
    list.push(action)
    groups.set(action.group, list)
  }
  const out: string[] = []
  for (const [group, actions] of groups) {
    out.push(`### ${group}`, '', '| Reference | Risk | What it does | Inputs (* required) | Outputs | IAM actions |', '|---|---|---|---|---|---|')
    for (const a of actions) {
      const inputs = a.inputs
        .filter((i) => !['page_size', 'next_token', 'all_pages', 'region', 'dry_run'].includes(i.name))
        .map((i) => `\`${i.name}\`${i.required ? '*' : ''}`)
      const extras = [a.paginated ? 'paging' : '', a.dryRun ? '`dry_run`' : '', a.global ? '' : '`region`'].filter(Boolean)
      out.push(`| \`${a.key}\` ${cell(a.name)} | ${RISK_LABEL[a.risk]} | ${cell(a.description)} | ${cell([...inputs, ...extras].join(', ') || '—')} | ${cell(a.outputs.map((o) => `\`${o.name}\``).join(', '))} | ${cell(a.permissions.join(', '))} |`)
    }
    out.push('')
  }
  return out.join('\n')
}

function examples(): string {
  return AWS_ACTIONS.filter((a) => a.example).map((a) => `- **${a.name}** (\`${a.key}\`): \`${cell(JSON.stringify(a.example))}\``).join('\n')
}

const counts = (() => {
  const by = { read: 0, write: 0, destructive: 0 }
  for (const a of AWS_ACTIONS) by[a.risk]++
  return by
})()

export const AWS_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/aws',
  title: 'AWS (management)',
  description: 'Automate AWS from workflows and agents: EC2, Auto Scaling, ECS, Lambda, RDS, IAM, S3 buckets, CloudFormation, Systems Manager, Secrets Manager, CloudWatch, Cost Explorer and any other AWS API.',
  tocDepth: 2,
  body: `
The **AWS (management)** connector (\`aws\`) gives workflows, AI agents, MCP clients, the REST API and the CLI ${AWS_ACTIONS.length} ready-made references for the operations a platform team automates: ${counts.read} read, ${counts.write} write and ${counts.destructive} destructive. File uploads and downloads stay in the [AWS S3 connector](/docs/integrations/connectors) (\`aws_s3\`); this connector manages buckets, not objects.

It runs on the server with no AWS SDK: requests are signed with Signature Version 4 and sent through the egress guard, Query / EC2 / REST-XML answers are parsed to JSON, and every list can page.

## Set up

1. In AWS, create an IAM user for automation (or use an existing one) and an **access key** for it. For production, give the user only \`sts:AssumeRole\` and put the real permissions on a role (below).
2. In UserTasks: **Integrations → Connectors → AWS (management)**. Enter the access key ID and secret, the **default region** and the **partition** (AWS, AWS GovCloud (US) or AWS China).
3. Optional: **Role to assume** (role ARN), **External ID**, **Role session name** and **duration**. Every call then uses the role's temporary credentials. They are cached until five minutes before they expire and renewed automatically.
4. **Test connection** calls STS GetCallerIdentity (allowed for every identity) and shows the account and ARN the connector acts as.
5. Choose which references to create: all of them, or only the ones you need (for example only the read references to start).

Temporary credentials (a **session token**) work too, but stop when they expire. A role to assume is better.

### Connection test messages

| Message says | What to fix |
|---|---|
| AWS did not recognise the access key | The access key ID is wrong, deleted, or belongs to another partition (a GovCloud key on AWS, for example). |
| AWS rejected the request signature | The secret access key is wrong. |
| temporary credentials … have expired | Paste a new session token, or use an access key with a role to assume. |
| could not assume *role* | The key's policy must allow \`sts:AssumeRole\` on the role, the role's trust policy must name the user or account, and the external ID must match. |
| does not resolve / not available in *region* | The region is wrong, not enabled for the account (opt-in regions), or the service isn't offered there. |

## Permissions

Give the connector only what the references you enable need. Each reference's IAM actions are in the tables below. A read-only start:

\`\`\`json
${sampleReadOnlyPolicy()}
\`\`\`

(Secret reads, \`secretsmanager:GetSecretValue\` and \`ssm:GetParameter*\`, are left out on purpose: add them only for the secrets a process needs.)

For change actions, scope by resource and tag, for example only instances tagged \`managed-by = usertasks\`:

\`\`\`json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["ec2:StartInstances", "ec2:StopInstances", "ec2:RebootInstances"],
    "Resource": "arn:aws:ec2:*:123456789012:instance/*",
    "Condition": { "StringEquals": { "aws:ResourceTag/managed-by": "usertasks" } }
  }]
}
\`\`\`

The role's **trust policy** for AssumeRole with an external ID:

\`\`\`json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::123456789012:user/usertasks-automation" },
    "Action": "sts:AssumeRole",
    "Condition": { "StringEquals": { "sts:ExternalId": "your-external-id" } }
  }]
}
\`\`\`

## Safety

- **Risk on every reference.** Each reference is marked **read**, **write** or **destructive**. Destructive covers deleting, terminating, every IAM change, opening security group ports, bucket policies and public access, running commands on instances (Run Command), stack updates, and writing or rotating secrets. An **agent** always waits for a person to approve a destructive call (the approval can't be switched off for these tools), and MCP clients must pass \`confirm: true\` to run one.
- **Dry runs.** EC2 change actions take \`dry_run\`: AWS checks permissions and parameters without making the change and the reference returns \`dry_run: true, would_succeed: true\` (or the permission error). Lambda **Invoke** with \`dry_run\` checks that the caller may invoke the function. CloudFormation **Create Change Set** previews a stack change and **Describe Change Set** lists what would be added, modified, replaced or removed. **Execute Change Set** applies it.
- **Secrets stay out of logs.** Secret outputs use secret names: \`secret_string\` / \`secret_json\` (Secrets Manager), \`secret_value\` (Parameter Store SecureString), \`secret_access_key\` (new IAM access keys). They are masked in the integration call log and left out of reportable run variables. If you map one to a workflow variable, give the variable a secret-shaped name too (for example \`db_secret\`), or it is reported like any other value. Secret inputs (\`secret_string\`, \`secret_value\`) are masked in the call log too. Put plain settings in Parameter Store with \`value\` and secrets with \`secret_value\`. Lambda environment variables are not secret inputs, so keep secrets out of them. Call Any API never logs its response.
- **Credentials** are encrypted at rest, decrypted only for the call, and never appear in outputs, errors or logs. AWS error messages are checked for access key IDs and signatures before they are shown.
- **Retries.** Throttling (\`Throttling\`, \`RequestLimitExceeded\`, \`TooManyRequestsException\`, HTTP 429 …) is retried with exponential backoff and \`Retry-After\` for every call: AWS didn't process a throttled request. Server errors (5xx) and network failures are retried only for reads. All retries fit inside the step's timeout.
- **Errors** keep the AWS code: the reference returns the HTTP status and \`{ error: true, code, kind, message, request_id }\`, and the workflow step's \`status\` lets you branch. \`kind\` is \`credentials\`, \`expired\`, \`permission\`, \`not_found\`, \`region\`, \`throttled\`, \`validation\`, \`conflict\` or \`server\`. A permission error names the IAM action to add.

## Paging

List references take \`page_size\` and \`next_token\` and return \`next_token\` (null on the last page) and \`truncated\`. With \`all_pages: true\` they follow the pages for you, up to 20 pages or 2,000 items. When the cap is reached, \`truncated\` is true and \`next_token\` continues from there.

## Regions, partitions and custom endpoints

- Regional references take an optional \`region\` input that overrides the connector's default region (it must be in the same partition). IAM, Organizations and Cost Explorer are global and are signed for the partition's home region automatically.
- **Custom endpoint** sends every call to one origin instead of AWS. Use it for LocalStack (\`http://localhost:4566\`), a VPC interface endpoint or a FIPS host. Requests are still signed for the configured region. A private address must be allowed with \`EGRESS_PRIVATE_ALLOW\` on the server (see [Self-hosting](/docs/self-hosting)).
- Self-hosted installs need nothing else: no AWS SDK, CLI or extra service.

## References

${actionTables()}

### Call Any API

\`aws_call_api\` covers the long tail. Give \`service\` (the endpoint prefix) and \`action\`, and \`params\` with AWS member names. For built-in services (ec2, iam, sts, autoscaling, cloudformation, rds, monitoring, elasticloadbalancing, sns, ecs, ssm, secretsmanager, logs, dynamodb, kms, ce, organizations, lambda, s3) that is all. For others, also give \`protocol\` and the \`api_version\` (Query / EC2) or \`target_prefix\` (JSON). For REST services, give \`method\`, \`path\`, \`query\` and \`body\`. Query lists can be JSON arrays: \`{"Filter":[{"Name":"tag:env","Value":["prod"]}]}\` is sent as \`Filter.1.Name=…&Filter.1.Value.1=…\` (EC2) or \`….member.N\` (Query). It is always **destructive**, because the action isn't known in advance.

## Examples

${examples()}

From a workflow, add **Call API / Reference**, pick the connector's reference and map the inputs. An agent can use any of the references as a tool. Destructive ones wait for approval. Cost Explorer charges USD 0.01 per API call, so cache cost reports in a data table rather than calling it on every task.

\`\`\`bash
usertasks references execute <ec2_stop_instances reference id> --set inputs:='{"instance_ids":["i-0123456789abcdef0"],"dry_run":true}'
\`\`\`

## Limits

- One call per step: long-running changes (stack creates, instance refreshes, RDS snapshots) return at once. Poll **Describe Stacks**, **Describe Scaling Activities** or **Describe DB Snapshots** in a loop with a delay, or wait with a timer step.
- **Run Command** waits for output only for a single instance and only up to \`wait_seconds\` (inside the step timeout). Use **Get Command Result** or **List Command Results** afterwards.
- **Logs Insights** waits up to \`wait_seconds\`, then returns \`query_id\` for **Get Query Results**.
- Responses over 20 MB are refused. Use paging.
`,
}
