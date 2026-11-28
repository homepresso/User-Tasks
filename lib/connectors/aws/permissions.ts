/**
 * Recommended IAM permissions for the aws connector, derived from the action
 * catalogue (each action declares the IAM actions it needs).
 */

import { AWS_ACTIONS } from './actions'
import type { AwsRisk } from './actions/types'

const IAM_ACTION_RE = /^[a-z0-9-]+:[A-Za-z*]+$/

/** IAM actions of the catalogue (only real action names; notes like "(to wait)" dropped). */
export function iamActionsFor(filter: (risk: AwsRisk, key: string) => boolean = () => true): string[] {
  const out = new Set<string>()
  for (const action of AWS_ACTIONS) {
    if (!filter(action.risk, action.key)) continue
    for (const permission of action.permissions) {
      const name = permission.split(/\s/)[0]
      if (IAM_ACTION_RE.test(name)) out.add(name)
    }
  }
  return [...out].sort()
}

/** Change actions (write + destructive) a policy would list. */
export const AWS_RECOMMENDED_POLICY_ACTIONS = iamActionsFor((risk) => risk !== 'read')

/** A sample read-only policy document for the docs page. */
export function sampleReadOnlyPolicy(): string {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [{ Sid: 'UserTasksAwsRead', Effect: 'Allow', Action: iamActionsFor((risk, key) => risk === 'read' && !key.startsWith('secretsmanager_get') && !key.startsWith('ssm_get_parameter')), Resource: '*' }],
  }, null, 2)
}
