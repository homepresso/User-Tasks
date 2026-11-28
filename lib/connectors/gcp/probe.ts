import { GcpAuthError } from './auth'
import { errorResult, GcpClient, GcpRequestError } from './client'
import { GCP_OPS } from './ops'
/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */

/**
 * Connection test for the gcp connector: mint a token (and impersonate, when
 * set), then read the default project. Messages say which part failed:
 * the key, impersonation, the project / permission, or a disabled API.
 */
export async function probeGcp(integrationConfig: { auth_config?: Record<string, any> }, options: { tenantId?: string | null; fetchImpl?: typeof fetch } = {}): Promise<{ ok: boolean; message: string; statusCode?: number }> {
  const authCfg = integrationConfig.auth_config ?? {}
  try {
    const client = new GcpClient({ authCfg, tenantId: options.tenantId ?? null, timeoutMs: 20_000, fetchImpl: options.fetchImpl })
    const result = await GCP_OPS.whoami(client, {})
    const who = result.data?.effective_identity ?? 'the service account'
    const via = result.data?.impersonated_service_account ? ` (impersonated by ${result.data.service_account})` : ''
    if (result.status < 400) {
      if (!result.data?.project_id) return { ok: true, message: `Authenticated as ${who}${via}. Set a Project ID to test project access.`, statusCode: 200 }
      return { ok: true, message: `Connected as ${who}${via} to project ${result.data.project?.projectId ?? result.data.project_id}.`, statusCode: 200 }
    }
    const code = String(result.error_message ?? '').split(' ')[0]
    const projectId = result.data?.project_id
    const detail = result.error_message ?? `HTTP ${result.status}`
    if (result.status === 403 && code !== 'SERVICE_DISABLED') {
      return { ok: false, statusCode: 403, message: `Authenticated as ${who}${via}, but it cannot read project ${projectId}: grant it a role on the project (at least roles/browser or roles/viewer), and check the project ID. ${detail}` }
    }
    if (result.status === 404) return { ok: false, statusCode: 404, message: `Authenticated as ${who}${via}, but project ${projectId} was not found. Check the Project ID. ${detail}` }
    return { ok: false, statusCode: result.status, message: `Authenticated as ${who}${via}, but reading project ${projectId} failed: ${detail}` }
  } catch (error: any) {
    if (error instanceof GcpAuthError || error instanceof GcpRequestError) return { ok: false, statusCode: error.status, message: error.message }
    if (error?.name === 'EgressBlockedError') return { ok: false, message: String(error.message) }
    return { ok: false, message: `Google Cloud connection test failed: ${String(error?.message ?? error)}` }
  }
}

export { errorResult }
