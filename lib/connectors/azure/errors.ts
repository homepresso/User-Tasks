import type { AzurePlane } from './clouds'

/**
 * Azure error bodies → one clear message that keeps the provider's code.
 *
 *  - ARM / Key Vault / Graph / Log Analytics: { error: { code, message, innererror? } }
 *  - Entra token errors: "AADSTS<nnnnnn>: …" inside the token request failure
 *
 * Hints say what to fix (role, scope, cloud, tenant, api-version). Never
 * includes credential values: only the provider's code and message.
 */

export interface AzureErrorInfo {
  code: string
  message: string
  hint?: string
  /** Key Vault and Graph put the specific reason one level down. */
  innerCode?: string
}

const ROLE_HINT = 'The service principal has no role that allows this action at this scope: assign one (see the connector\'s Recommended permissions) on the subscription, resource group or resource. New role assignments can take a few minutes to apply.'
const CLOUD_HINT = 'Check the tenant ID and that the connector\'s cloud (Azure, US Government or China) matches the subscription.'

const CODE_HINTS: Array<[RegExp, string]> = [
  [/^(AuthorizationFailed|LinkedAuthorizationFailed|AuthorizationPermissionMismatch)$/i, ROLE_HINT],
  [/^(InvalidAuthenticationToken.*|ExpiredAuthenticationToken|AuthenticationFailed)$/i, `Azure rejected the access token. ${CLOUD_HINT}`],
  [/^(SubscriptionNotFound|InvalidSubscriptionId|SubscriptionNotRegistered)$/i, `Check the subscription ID and that the service principal has a role on it. ${CLOUD_HINT}`],
  [/^(ResourceGroupNotFound)$/i, 'No resource group with that name in this subscription.'],
  [/^(ResourceNotFound|NotFound|ParentResourceNotFound|SecretNotFound|Request_ResourceNotFound|PathNotFoundError)$/i, 'Check the name, resource group and subscription.'],
  [/^MissingSubscriptionRegistration$/i, 'Register the resource provider on the subscription first (Register Resource Provider action).'],
  [/^(NoRegisteredProviderFound|InvalidResourceType|InvalidApiVersionParameter|InvalidApiVersion)$/i, 'This api-version is not supported for the resource type: leave api_version empty to use the latest stable one.'],
  [/^(TooManyRequests|RequestThrottled|Throttled|SubscriptionRequestsThrottled)$/i, 'Azure throttled the request (it was retried with backoff). Try again later or run it less often.'],
  [/^(Conflict|OperationNotAllowed|AnotherOperationInProgress|OperationPreempted|RetryableError)$/i, 'The resource is busy or in a state that does not allow this (another operation may be running).'],
  [/^(QuotaExceeded|SkuNotAvailable|OperationNotAllowedQuota|AllocationFailed|ZonalAllocationFailed)$/i, 'Quota or capacity: request a quota increase, or try another size, zone or region.'],
  [/^(ForbiddenByRbac)$/i, 'Assign the service principal Key Vault Secrets User (read) or Key Vault Secrets Officer (write) on the vault.'],
  [/^(ForbiddenByPolicy|AccessDenied)$/i, 'Give the service principal an access policy on the vault with the needed secret permissions (get, list, set, delete).'],
  [/^(ForbiddenByFirewall|ForbiddenByConnection)$/i, 'The vault\'s firewall blocks this server: allow its outbound address or use a private endpoint.'],
  [/^(Authorization_RequestDenied|Forbidden)$/i, 'Missing permission: for Microsoft Graph grant the application permission (User.Read.All, GroupMember.ReadWrite.All …) with admin consent; for Azure resources assign a role.'],
  [/^(InsufficientAccessError)$/i, 'Assign the service principal Log Analytics Reader (or Reader) on the workspace.'],
  [/^(DeploymentFailed|InvalidTemplate|InvalidTemplateDeployment)$/i, 'See the details and List Deployment Operations for the resource that failed.'],
  [/^(RoleAssignmentExists)$/i, 'That principal already has this role at this scope.'],
  [/^(PrincipalNotFound)$/i, 'No principal with that object ID (a new one can take a minute to replicate: set principal_type).'],
]

const AADSTS_HINTS: Array<[RegExp, string]> = [
  [/AADSTS7000215/, 'The client secret is wrong: paste the secret Value (not its Secret ID).'],
  [/AADSTS7000222/, 'The client secret has expired: create a new one on the app registration.'],
  [/AADSTS700016/, 'No app with this client ID in that tenant: check the client ID, the tenant ID and the cloud.'],
  [/AADSTS(90002|900023|90072)/, 'Tenant not found: check the tenant ID and the cloud (Azure, US Government or China).'],
  [/AADSTS(700027|700023|50012|500212)/, 'The certificate was not accepted: upload its public certificate (.cer) to the app registration and paste the matching private key.'],
  [/AADSTS7000112/, 'The application is disabled.'],
  [/AADSTS(50049|50128)/, 'Unknown or invalid authority: check the cloud and the tenant ID.'],
  [/AADSTS(53003|53000)/, 'Blocked by a Conditional Access policy for workload identities.'],
]

export function hintForAzureCode(code: string | undefined, status: number, plane?: AzurePlane): string | undefined {
  if (code) {
    for (const [re, hint] of CODE_HINTS) if (re.test(code)) return hint
  }
  if (status === 401) return `Azure rejected the access token. ${CLOUD_HINT}`
  if (status === 403) return plane === 'keyvault' ? 'Assign Key Vault Secrets User / Officer on the vault (or an access policy), and check the vault firewall.' : plane === 'graph' ? 'Grant the Microsoft Graph application permission with admin consent.' : ROLE_HINT
  if (status === 404) return 'Check the name, resource group and subscription.'
  if (status === 429) return 'Azure throttled the request (it was retried with backoff). Try again later.'
  return undefined
}

/** Error info from an Azure response body. */
export function azureErrorInfo(status: number, data: unknown, plane?: AzurePlane): AzureErrorInfo {
  const d: any = data && typeof data === 'object' ? data : {}
  const e: any = d.error && typeof d.error === 'object' ? d.error : d
  const inner = e?.innererror && typeof e.innererror === 'object' ? e.innererror : null
  const innerCode = typeof inner?.code === 'string' ? inner.code : undefined
  const code = String(e?.code ?? d.code ?? (status === 429 ? 'TooManyRequests' : `HTTP${status}`))
  let message = typeof e?.message === 'string' ? e.message : typeof d.message === 'string' ? d.message : typeof data === 'string' ? data : ''
  // Deployment and operation failures put the useful text in details[].
  const details: any[] = Array.isArray(e?.details) ? e.details : []
  const detail = details.find((x) => typeof x?.message === 'string')
  if (detail && (!message || /see details/i.test(message))) message = `${message ? `${message} ` : ''}${detail.code ? `${detail.code}: ` : ''}${detail.message}`
  if (!message) message = `Azure answered HTTP ${status}`
  message = message.replace(/\s+/g, ' ').trim().slice(0, 800)
  const innerHint = innerCode ? CODE_HINTS.find(([re]) => re.test(innerCode))?.[1] : undefined
  const hint = innerHint ?? hintForAzureCode(code, status, plane)
  return { code, message, ...(hint ? { hint } : {}), ...(innerCode ? { innerCode } : {}) }
}

export function azureErrorMessage(info: AzureErrorInfo): string {
  const code = info.innerCode && info.innerCode !== info.code ? `${info.code}/${info.innerCode}` : info.code
  return `${code}: ${info.message}${info.hint ? ` — ${info.hint}` : ''}`
}

/** Entra token failures (thrown by the token mint) → code + hint. */
export function azureTokenErrorInfo(error: unknown): AzureErrorInfo {
  const raw = String((error as any)?.message ?? error ?? 'Token request failed')
  const aad = /AADSTS\d+/.exec(raw)
  const code = aad ? aad[0] : 'TokenRequestFailed'
  let hint: string | undefined
  for (const [re, h] of AADSTS_HINTS) if (re.test(raw)) { hint = h; break }
  if (!hint && /certificate/i.test(raw)) hint = 'Paste the private key and the certificate together in one PEM, and the passphrase if the key is encrypted.'
  if (!hint && /missing tenant ID, client ID/i.test(raw)) hint = 'Fill in the tenant ID, client ID and the client secret or certificate.'
  // Entra messages carry a trace id / timestamp tail: keep the first sentence or two.
  const message = raw.replace(/\s*Trace ID:[\s\S]*$/i, '').replace(/\s+/g, ' ').trim().slice(0, 600)
  return { code, message, ...(hint ? { hint } : {}) }
}
