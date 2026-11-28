/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
/**
 * GitHub connection test: an identity call with the connector's credentials,
 * then (when a default repository or organization is set) an access check on
 * it. Messages separate bad credentials, missing permission / not visible,
 * SSO authorization, a wrong server URL and an unreachable server.
 */

import { EgressBlockedError } from '@/lib/egress-guard'
import { connectorFetch, readCappedText } from '@/lib/integrations/http'
import { GitHubAuthError, githubAuthorization, githubBaseHeaders, normalizeGitHubApiBase } from './auth'
import { mapGitHubError } from './executor'

export interface GitHubProbeResult {
  ok: boolean
  message: string
  statusCode?: number
}

const TIMEOUT_MS = 10_000

export async function probeGitHub(
  integrationConfig: { base_url?: string; auth_config?: Record<string, any> },
  config: Record<string, any>,
  options: { tenantId?: string | null; fetchImpl?: typeof fetch } = {},
): Promise<GitHubProbeResult> {
  const auth = integrationConfig.auth_config ?? {}
  let apiBase: string
  try {
    apiBase = normalizeGitHubApiBase(auth.api_base_url ?? integrationConfig.base_url)
  } catch (error) {
    return { ok: false, message: (error as Error).message }
  }
  const host = new URL(apiBase).host

  const get = async (path: string, authorization: string) => {
    const res = await connectorFetch(`${apiBase}${path}`, { headers: { ...githubBaseHeaders(), Authorization: authorization } }, { timeoutMs: TIMEOUT_MS, fetchImpl: options.fetchImpl, maxAttempts: 2 })
    const text = await readCappedText(res, 2 * 1024 * 1024)
    let json: any = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { res, text, json }
  }

  try {
    const authResult = await githubAuthorization(auth, apiBase, options.tenantId ?? null, { fetchImpl: options.fetchImpl, timeoutMs: TIMEOUT_MS })
    let identity: string
    if (authResult.mode === 'app') {
      const { res, json, text } = await get('/installation/repositories?per_page=1', authResult.authorization)
      if (!res.ok) return failure(res, json, text)
      identity = `GitHub App installation ${String(auth.installation_id)} (${Number(json?.total_count ?? 0)} repositories)`
    } else {
      const { res, json, text } = await get('/user', authResult.authorization)
      if (!res.ok) {
        if (res.status === 401) return { ok: false, statusCode: 401, message: `GitHub rejected the personal access token (bad credentials): it is invalid, expired or revoked. ${mapGitHubError(401, json, res.headers, text).message}` }
        return failure(res, json, text)
      }
      const expires = res.headers.get('github-authentication-token-expiration')
      const scopes = res.headers.get('x-oauth-scopes')
      identity = `${String(json?.login ?? 'unknown user')}${scopes ? ` (classic token scopes: ${scopes || 'none'})` : ''}${expires ? `; the token expires ${expires}` : ''}`
    }

    const owner = String(config.owner ?? '').trim()
    const repo = String(config.repo ?? '').trim()
    const org = String(config.org ?? '').trim()
    const checks: string[] = []
    if (owner && repo) {
      const { res, json, text } = await get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, authResult.authorization)
      if (!res.ok) {
        const mapped = mapGitHubError(res.status, json, res.headers, text)
        return { ok: false, statusCode: res.status, message: `Connected as ${identity}, but the default repository ${owner}/${repo} is not accessible: ${mapped.message}` }
      }
      const perms = json?.permissions ? Object.entries(json.permissions).filter(([, v]) => v).map(([k]) => k).join(', ') : ''
      checks.push(`repository ${owner}/${repo}${perms ? ` (${perms})` : ''}`)
    }
    if (org) {
      const { res, json, text } = await get(`/orgs/${encodeURIComponent(org)}`, authResult.authorization)
      if (!res.ok) {
        const mapped = mapGitHubError(res.status, json, res.headers, text)
        return { ok: false, statusCode: res.status, message: `Connected as ${identity}, but the default organization ${org} is not accessible: ${mapped.message}` }
      }
      checks.push(`organization ${org}`)
    }
    return { ok: true, statusCode: 200, message: `Connected to ${host} as ${identity}${checks.length ? `; can see ${checks.join(' and ')}` : ''}` }
  } catch (error) {
    if (error instanceof GitHubAuthError) return { ok: false, message: error.message, ...(error.status ? { statusCode: error.status } : {}) }
    if (error instanceof EgressBlockedError) return { ok: false, message: `${error.message}. A GitHub Enterprise Server on a private network must be allowed with EGRESS_PRIVATE_ALLOW.` }
    return { ok: false, message: `Could not reach ${host}: ${(error as Error)?.message ?? error}. Check the GitHub server URL.` }
  }

  function failure(res: Response, json: any, text: string): GitHubProbeResult {
    const mapped = mapGitHubError(res.status, json, res.headers, text)
    let message = mapped.message
    const sso = res.headers.get('x-github-sso')
    if (res.status === 403 && sso) message += `. The organization uses SAML SSO: authorize the token for it (${sso.replace(/^required;\s*url=/, '')})`
    if (res.status === 404 && /\/api\/v3$/.test(apiBase)) message += '. Check the GitHub Enterprise Server URL.'
    return { ok: false, statusCode: res.status, message }
  }
}
