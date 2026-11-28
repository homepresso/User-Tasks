/**
 * Azure clouds (Public, US Government, China) and the endpoints and token
 * audiences the Azure connector uses in each one. Pure and client-safe.
 */

export type AzureCloud = 'public' | 'usgov' | 'china'

/** Which API a request goes to: Resource Manager, Key Vault data plane, Microsoft Graph or Log Analytics. */
export type AzurePlane = 'arm' | 'keyvault' | 'graph' | 'loganalytics'

export interface AzureCloudEndpoints {
  label: string
  /** Entra ID sign-in host (must be one lib/integrations/token-mint accepts). */
  authorityHost: string
  arm: string
  armAudience: string
  /** Key Vault DNS suffix: https://<vault>.<suffix>. */
  keyVaultSuffix: string
  keyVaultAudience: string
  graph: string
  logAnalytics: string
  logAnalyticsAudience: string
  portal: string
}

export const AZURE_CLOUDS: Record<AzureCloud, AzureCloudEndpoints> = {
  public: {
    label: 'Azure (global)',
    authorityHost: 'login.microsoftonline.com',
    arm: 'https://management.azure.com',
    armAudience: 'https://management.azure.com',
    keyVaultSuffix: 'vault.azure.net',
    keyVaultAudience: 'https://vault.azure.net',
    graph: 'https://graph.microsoft.com',
    logAnalytics: 'https://api.loganalytics.io',
    logAnalyticsAudience: 'https://api.loganalytics.io',
    portal: 'https://portal.azure.com',
  },
  usgov: {
    label: 'Azure US Government',
    authorityHost: 'login.microsoftonline.us',
    arm: 'https://management.usgovcloudapi.net',
    armAudience: 'https://management.usgovcloudapi.net',
    keyVaultSuffix: 'vault.usgovcloudapi.net',
    keyVaultAudience: 'https://vault.usgovcloudapi.net',
    graph: 'https://graph.microsoft.us',
    logAnalytics: 'https://api.loganalytics.us',
    logAnalyticsAudience: 'https://api.loganalytics.us',
    portal: 'https://portal.azure.us',
  },
  china: {
    label: 'Azure China (21Vianet)',
    authorityHost: 'login.chinacloudapi.cn',
    arm: 'https://management.chinacloudapi.cn',
    armAudience: 'https://management.chinacloudapi.cn',
    keyVaultSuffix: 'vault.azure.cn',
    keyVaultAudience: 'https://vault.azure.cn',
    graph: 'https://microsoftgraph.chinacloudapi.cn',
    logAnalytics: 'https://api.loganalytics.azure.cn',
    logAnalyticsAudience: 'https://api.loganalytics.azure.cn',
    portal: 'https://portal.azure.cn',
  },
}

export function normalizeAzureCloud(value: unknown): AzureCloud {
  const v = String(value ?? '').trim().toLowerCase()
  if (v === 'usgov' || v === 'azureusgovernment' || v === 'us_gov' || v === 'usgovernment') return 'usgov'
  if (v === 'china' || v === 'azurechinacloud' || v === 'cn') return 'china'
  return 'public'
}

/**
 * Endpoints for a stored auth_config: the cloud's defaults, with the
 * optional Resource Manager endpoint override (Azure Stack Hub, a private
 * proxy or a local test double). Overrides must be https and are still
 * egress-guarded on every call.
 */
export function azureEndpoints(auth: Record<string, any> | null | undefined): AzureCloudEndpoints {
  const base = AZURE_CLOUDS[normalizeAzureCloud(auth?.cloud)]
  const override = String(auth?.arm_endpoint ?? '').trim().replace(/\/+$/, '')
  if (!override) return base
  let url: URL
  try { url = new URL(override) } catch { throw new Error('The Resource Manager endpoint override is not a valid URL') }
  if (url.protocol !== 'https:') throw new Error('The Resource Manager endpoint override must use https://')
  const audience = String(auth?.arm_audience ?? '').trim().replace(/\/+$/, '') || base.armAudience
  return { ...base, arm: url.origin, armAudience: audience }
}

/** OAuth scope (`<audience>/.default`) for a plane. */
export function azureScope(endpoints: AzureCloudEndpoints, plane: AzurePlane): string {
  switch (plane) {
    case 'keyvault': return `${endpoints.keyVaultAudience}/.default`
    case 'graph': return `${endpoints.graph}/.default`
    case 'loganalytics': return `${endpoints.logAnalyticsAudience}/.default`
    default: return `${endpoints.armAudience}/.default`
  }
}
