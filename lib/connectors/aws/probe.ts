/**
 * Connection test for the aws connector: STS GetCallerIdentity (always
 * allowed, no IAM permission needed), after AssumeRole when a role is set.
 * Messages say what to fix: the key, the secret, the role's trust policy /
 * external ID, the region or partition.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import { AwsError } from './errors'
import { callAws, validateConnection, type AwsCallOptions } from './client'
import { connectionFromAuthConfig } from './executor'

export interface AwsProbeResult { ok: boolean; message: string; statusCode?: number }

export async function probeAwsConnection(authConfig: Record<string, any> | null | undefined, options: AwsCallOptions = {}): Promise<AwsProbeResult> {
  let conn
  try {
    conn = connectionFromAuthConfig(authConfig)
    validateConnection(conn)
  } catch (error) {
    return { ok: false, message: (error as Error).message }
  }
  try {
    const res = await callAws(conn, { service: 'sts', action: 'GetCallerIdentity', params: {}, idempotent: true }, { timeoutMs: 15_000, ...options })
    const account = String(res.data?.Account ?? '')
    const arn = String(res.data?.Arn ?? '')
    const where = conn.endpoint ? ` via ${conn.endpoint}` : ` (${conn.partition}, ${conn.region})`
    return { ok: true, message: `Connected to AWS account ${account || 'unknown'} as ${arn || 'unknown identity'}${conn.roleArn ? ' (assumed role)' : ''}${where}.` }
  } catch (error) {
    if (error instanceof AwsError) {
      if (conn.roleArn && /sts:AssumeRole/.test(error.message) && error.kind === 'permission') {
        return {
          ok: false, statusCode: error.status,
          message: `The access key works but could not assume ${conn.roleArn} (${error.code}). Check that the key's policy allows sts:AssumeRole on the role, that the role's trust policy names this user or account, and that the external ID matches the trust policy's sts:ExternalId condition.`,
        }
      }
      return { ok: false, message: error.message, statusCode: error.status }
    }
    return { ok: false, message: (error as Error)?.message ?? 'AWS connection test failed' }
  }
}
