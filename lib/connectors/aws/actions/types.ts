/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */
import type { AwsCallOptions, AwsConnection, AwsRequest, AwsResponse } from '../client'
import type { ReferenceRisk } from '../../registry'

/** ReferenceTemplate.risk (lib/connectors/registry). */
export type AwsRisk = ReferenceRisk

export interface AwsActionInput {
  name: string
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  required?: boolean
  description: string
  defaultValue?: string
}

export interface AwsActionOutput { name: string; type: string }

export interface AwsActionContext {
  conn: AwsConnection
  /** Signed call with the action's region override applied. */
  call: (req: AwsRequest) => Promise<AwsResponse>
  options: AwsCallOptions
}

export interface AwsActionSpec {
  key: string
  name: string
  description: string
  /** Docs / UI grouping (EC2, IAM …). */
  group: string
  risk: AwsRisk
  /** IAM actions the call needs (docs and the recommended policy). */
  permissions: string[]
  inputs: AwsActionInput[]
  outputs: AwsActionOutput[]
  /** Global service (IAM, Organizations, Cost Explorer): no region input. */
  global?: boolean
  /** Has page_size / next_token / all_pages inputs. */
  paginated?: boolean
  /** Has a dry_run input (EC2 DryRun, CloudFormation change set preview …). */
  dryRun?: boolean
  /** Output keys holding secret values: masked in the call log. */
  secretOutputs?: string[]
  /** Example inputs for the docs page. */
  example?: Record<string, unknown>
  run: (ctx: AwsActionContext, v: Record<string, any>) => Promise<Record<string, any>>
}
