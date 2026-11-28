import type { AwsActionSpec } from './types'
import { REGION_INPUT } from './helpers'
import { EC2_ACTIONS } from './ec2'
import { AUTOSCALING_ACTIONS, ECS_ACTIONS, LAMBDA_ACTIONS, RDS_ACTIONS } from './compute'
import { IAM_ACTIONS } from './iam'
import { CLOUDFORMATION_ACTIONS, S3_BUCKET_ACTIONS } from './s3-cfn'
import { CLOUDWATCH_ACTIONS, COST_ACTIONS, LOGS_ACTIONS, ORG_STS_ACTIONS, SECRETS_MANAGER_ACTIONS, SSM_ACTIONS } from './ops'
import { GENERIC_ACTIONS } from './generic'

export type { AwsActionSpec, AwsRisk } from './types'

/** Every action of the aws connector, in catalogue order. Regional actions get a region input. */
export const AWS_ACTIONS: AwsActionSpec[] = [
  ...EC2_ACTIONS,
  ...AUTOSCALING_ACTIONS,
  ...ECS_ACTIONS,
  ...LAMBDA_ACTIONS,
  ...RDS_ACTIONS,
  ...IAM_ACTIONS,
  ...S3_BUCKET_ACTIONS,
  ...CLOUDFORMATION_ACTIONS,
  ...SSM_ACTIONS,
  ...SECRETS_MANAGER_ACTIONS,
  ...CLOUDWATCH_ACTIONS,
  ...LOGS_ACTIONS,
  ...COST_ACTIONS,
  ...ORG_STS_ACTIONS,
  ...GENERIC_ACTIONS,
].map((action) => (action.global || action.inputs.some((i) => i.name === 'region') ? action : { ...action, inputs: [...action.inputs, REGION_INPUT] }))

const BY_KEY = new Map(AWS_ACTIONS.map((action) => [action.key, action]))

export function getAwsAction(key: string): AwsActionSpec | undefined {
  return BY_KEY.get(key)
}

/** Template path of an action: the executor reads the key back from it. */
export const AWS_PATH_PREFIX = '/_internal/aws/'
