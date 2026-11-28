/**
 * Reference executor entry for the `aws` connector (auth_config._executor
 * = 'aws'). Templates are `/_internal/aws/<action key>`; the action reads
 * the resolved input values directly (no URL / body template rendering).
 *
 *  - Connection problems (missing keys, bad region / role ARN) throw: the
 *    step fails, as for other non-HTTP executors.
 *  - AWS errors come back as { status, data: { error, code, message … },
 *    error_message } so a workflow can branch on them.
 *  - Input mistakes come back as status 400 (InvalidInput).
 *  - logData is what the call log stores: secret-shaped keys masked, and
 *    nothing at all from the generic "Call any AWS API" action.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import { isSensitiveKey } from '@/lib/secret-keys'
import { AwsError } from './errors'
import { callAws, validateConnection, type AwsCallOptions, type AwsConnection } from './client'
import { normaliseCustomEndpoint, partitionOfRegion, isValidAwsRegion, type AwsPartition } from './services'
import { AWS_PATH_PREFIX, getAwsAction } from './actions'

export interface AwsReferenceResult {
  status: number
  data: any
  error_message?: string
  /** Redacted copy of data for integration_call_logs. */
  logData: unknown
  logUrl: string
}

const PARTITIONS = new Set<AwsPartition>(['aws', 'aws-us-gov', 'aws-cn'])

/** The connection stored by the aws connector definition (decrypted auth_config). */
export function connectionFromAuthConfig(auth: Record<string, any> | null | undefined): AwsConnection {
  const a = auth ?? {}
  const region = String(a.region ?? '').trim() || 'us-east-1'
  const rawPartition = String(a.partition ?? '').trim()
  const partition = (PARTITIONS.has(rawPartition as AwsPartition) ? rawPartition : partitionOfRegion(region)) as AwsPartition
  const duration = Number(a.role_duration_seconds)
  return {
    accessKeyId: String(a.access_key_id ?? '').trim(),
    secretAccessKey: String(a.secret_access_key ?? '').trim(),
    ...(a.session_token ? { sessionToken: String(a.session_token).trim() } : {}),
    region,
    partition,
    endpoint: normaliseCustomEndpoint(a.endpoint_url),
    ...(a.role_arn ? { roleArn: String(a.role_arn).trim() } : {}),
    ...(a.external_id ? { externalId: String(a.external_id).trim() } : {}),
    ...(a.role_session_name ? { roleSessionName: String(a.role_session_name).trim() } : {}),
    ...(Number.isFinite(duration) && duration > 0 ? { roleDurationSeconds: Math.floor(duration) } : {}),
  }
}

const LOG_SECRET_RE = /secret|password|passphrase|private_?key|session_?token|access_?token|credentials/i

function isLogSecretKey(key: string): boolean {
  if (/^next_?token$/i.test(key) || /^nextmarker$/i.test(key)) return false
  return isSensitiveKey(key) || LOG_SECRET_RE.test(key)
}

/** Deep copy with secret-shaped keys masked (bounded depth). */
export function redactAwsLogData(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redactAwsLogData(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isLogSecretKey(k) && v !== '' && v !== null && v !== undefined ? '***' : redactAwsLogData(v, depth + 1)
  }
  return out
}

export async function executeAwsReference(
  integrationConfig: any,
  requestConfig: any,
  values: Record<string, any>,
  options: AwsCallOptions & { timeout?: number } = {},
): Promise<AwsReferenceResult> {
  const path = String(requestConfig?.path_template ?? '')
  const key = path.startsWith(AWS_PATH_PREFIX) ? path.slice(AWS_PATH_PREFIX.length) : ''
  const action = getAwsAction(key)
  if (!action) throw new Error(`Unknown AWS connector action "${key || path}". Regenerate the connector's references.`)

  const conn = connectionFromAuthConfig(integrationConfig?.auth_config)
  validateConnection(conn)

  const regionOverride = !action.global && typeof values?.region === 'string' && values.region.trim() ? values.region.trim() : undefined
  if (regionOverride && !isValidAwsRegion(regionOverride)) throw new Error(`Invalid AWS region "${regionOverride}"`)
  if (regionOverride && !conn.endpoint && partitionOfRegion(regionOverride) !== conn.partition) {
    throw new Error(`Region ${regionOverride} is not in the connector's ${conn.partition} partition`)
  }
  const callOptions: AwsCallOptions = { ...options, timeoutMs: options.timeoutMs ?? options.timeout ?? 30_000 }
  const effectiveRegion = regionOverride ?? conn.region
  const logUrl = `aws://${effectiveRegion}/${key}`

  try {
    const data = await action.run({
      conn,
      options: callOptions,
      call: (req) => callAws(conn, { ...req, region: req.region ?? regionOverride }, callOptions),
    }, values ?? {})
    return {
      status: 200,
      data,
      logData: key === 'aws_call_api' ? { _redacted: 'The response of Call Any API is not logged', status: data?.status ?? null, request_id: data?.request_id ?? '' } : redactAwsLogData(data),
      logUrl,
    }
  } catch (error) {
    if (error instanceof AwsError) {
      const status = error.status >= 400 ? error.status : 502
      const data = { error: true, code: error.code, kind: error.kind, message: error.message, ...(error.requestId ? { request_id: error.requestId } : {}) }
      return { status, data, error_message: error.message, logData: data, logUrl }
    }
    const message = (error as Error)?.message ?? String(error)
    const data = { error: true, code: 'InvalidInput', kind: 'validation', message }
    return { status: 400, data, error_message: message, logData: data, logUrl }
  }
}
