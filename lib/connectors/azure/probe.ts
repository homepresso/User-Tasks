import { executeAzureReference } from './executor'
import { AZURE_API_VERSIONS } from './catalog'
import { AZURE_CLOUDS, normalizeAzureCloud } from './clouds'

/**
 * Test connection for the Azure connector: sign in (proves tenant, client
 * ID and secret / certificate), then read the default subscription (proves
 * a role on it and the right cloud) — or list subscriptions when none is
 * set. Messages say which of these failed and what to change.
 */
export async function probeAzure(integrationConfig: { auth_config?: Record<string, any> }, tenantId?: string | null): Promise<{ ok: boolean; message: string; statusCode?: number }> {
  const auth = integrationConfig.auth_config ?? {}
  const cloud = AZURE_CLOUDS[normalizeAzureCloud(auth.cloud)].label
  const sub = String(auth.subscription_id ?? '').trim()
  const path = sub
    ? `/subscriptions/${encodeURIComponent(sub)}?api-version=${AZURE_API_VERSIONS.subscriptions}`
    : `/subscriptions?api-version=${AZURE_API_VERSIONS.subscriptions}`
  const r = await executeAzureReference({ integrationConfig, method: 'GET', path, body: '', values: {}, timeout: 10_000, tenantId })
  if (r.status < 400) {
    if (sub) {
      const name = r.data?.displayName ? `"${r.data.displayName}"` : sub
      const state = r.data?.state ? ` (${r.data.state})` : ''
      return { ok: true, message: `Connected to ${cloud}: subscription ${name}${state} is readable.`, statusCode: r.status }
    }
    const count = Array.isArray(r.data?.value) ? r.data.value.length : 0
    return count
      ? { ok: true, message: `Connected to ${cloud}: the service principal can see ${count} subscription${count === 1 ? '' : 's'}. Set a default subscription to use actions without naming one.`, statusCode: r.status }
      : { ok: false, message: `Signed in to ${cloud}, but the service principal has no role on any subscription. Assign it Reader (or a narrower role) in the subscription's Access control (IAM).`, statusCode: r.status }
  }
  const code = String(r.data?.error?.code ?? '')
  if (r.status === 401 && /^AADSTS|TokenRequestFailed/.test(code)) {
    return { ok: false, message: `Sign-in failed (${code}): ${r.data?.hint ?? r.data?.error?.message ?? 'check the tenant ID, client ID and secret or certificate.'}`, statusCode: 401 }
  }
  if (r.status === 403 || code === 'AuthorizationFailed') {
    return { ok: false, message: `Signed in, but the service principal has no role on subscription ${sub}: assign Reader (or the roles your workflows need) in its Access control (IAM). (${code || 'HTTP 403'})`, statusCode: r.status }
  }
  if (r.status === 404 || code === 'SubscriptionNotFound' || code === 'InvalidSubscriptionId') {
    return { ok: false, message: `Signed in, but subscription ${sub} was not found in ${cloud}: check the subscription ID, the cloud, and that it belongs to this tenant. (${code || 'HTTP 404'})`, statusCode: r.status }
  }
  return { ok: false, message: r.error_message ?? `Azure answered HTTP ${r.status}`, statusCode: r.status }
}
