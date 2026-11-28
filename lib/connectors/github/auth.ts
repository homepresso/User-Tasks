/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
/**
 * GitHub connector authentication (server only).
 *
 *  - Personal access token (fine-grained or classic): sent as a Bearer token.
 *  - GitHub App: an RS256 JWT signed with the App's private key (Node crypto)
 *    is exchanged at POST {api}/app/installations/{id}/access_tokens for an
 *    installation token, cached until a minute before it expires (the shared
 *    token cache of lib/integrations/token-mint, keyed by workspace and a hash
 *    of the key material, so a rotated key never reuses an old token).
 *
 * The API base is api.github.com, a GitHub Enterprise Server's /api/v3 or a
 * GHE.com data-residency API host. Errors never carry the key or a token.
 */

import { createPrivateKey, createSign } from 'node:crypto'
import { connectorFetch, readCappedText } from '@/lib/integrations/http'
import { cachedMint, invalidateMintedToken } from '@/lib/integrations/token-mint'

export type GitHubAuthMode = 'pat' | 'app'

export { GITHUB_API_BASE, GITHUB_API_VERSION, GITHUB_USER_AGENT, GitHubAuthError, normalizeGitHubApiBase, githubGraphqlUrl } from './endpoints'
import { GITHUB_API_BASE, GITHUB_API_VERSION, GITHUB_USER_AGENT, GitHubAuthError } from './endpoints'


/** Private keys pasted into one-line fields keep their line breaks as "\n". */
export function normalizePrivateKey(raw: unknown): string {
  return String(raw ?? '').trim().replace(/\\n/g, '\n')
}

/** RS256 JWT a GitHub App signs to call /app endpoints (valid 9 minutes, issued 60 s in the past for clock skew). */
export function githubAppJwt(appId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const id = String(appId ?? '').trim()
  if (!id) throw new GitHubAuthError('The GitHub App ID (or client ID) is missing', undefined, 'bad_config')
  let key
  try {
    key = createPrivateKey(normalizePrivateKey(privateKeyPem))
  } catch {
    throw new GitHubAuthError('The GitHub App private key is not a valid PEM key (paste the whole .pem file GitHub generated)', undefined, 'bad_config')
  }
  if (key.asymmetricKeyType !== 'rsa') throw new GitHubAuthError('The GitHub App private key must be an RSA key', undefined, 'bad_config')
  const now = Math.floor(nowMs / 1000)
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat: now - 60, exp: now + 540, iss: /^\d+$/.test(id) ? Number(id) : id })}`
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url')
  return `${unsigned}.${signature}`
}

export interface GitHubAuthConfig {
  auth_mode?: string
  token?: string
  app_id?: string
  installation_id?: string | number
  private_key?: string
}

export interface GitHubAuthResult {
  authorization: string
  /** Minted installation token cache key (invalidate after a 401). */
  cacheKey?: string
  mode: GitHubAuthMode
}

export function githubAuthMode(cfg: GitHubAuthConfig): GitHubAuthMode {
  return cfg.auth_mode === 'app' ? 'app' : 'pat'
}

function baseHeaders(): Record<string, string> {
  return { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': GITHUB_API_VERSION, 'User-Agent': GITHUB_USER_AGENT }
}

/** Installation token for a GitHub App (cached). */
export async function githubInstallationToken(
  cfg: GitHubAuthConfig,
  apiBase: string,
  tenantId: string | null,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ token: string; cacheKey: string }> {
  const appId = String(cfg.app_id ?? '').trim()
  const installationId = String(cfg.installation_id ?? '').trim()
  const privateKey = normalizePrivateKey(cfg.private_key)
  if (!appId || !privateKey) throw new GitHubAuthError('GitHub App authentication needs the App ID and the private key', undefined, 'bad_config')
  if (!/^\d+$/.test(installationId)) throw new GitHubAuthError('GitHub App authentication needs the numeric installation ID (the number at the end of the App\'s Configure page URL)', undefined, 'bad_config')
  return cachedMint('github_app', tenantId, [apiBase, appId, installationId, privateKey], async () => {
    const jwt = githubAppJwt(appId, privateKey)
    const res = await connectorFetch(`${apiBase}/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      headers: { ...baseHeaders(), Authorization: `Bearer ${jwt}` },
    }, { timeoutMs: options.timeoutMs ?? 15_000, fetchImpl: options.fetchImpl, maxAttempts: 2 })
    const raw = await readCappedText(res, 256 * 1024)
    let payload: any = null
    try { payload = JSON.parse(raw) } catch { /* error page */ }
    if (res.ok && typeof payload?.token === 'string') {
      const expires = Date.parse(String(payload.expires_at ?? ''))
      const expiresInSec = Number.isFinite(expires) ? Math.max(60, Math.floor((expires - Date.now()) / 1000)) : 3000
      return { token: payload.token, expiresInSec }
    }
    const detail = typeof payload?.message === 'string' ? payload.message : `HTTP ${res.status}`
    if (res.status === 401) {
      throw new GitHubAuthError(`GitHub rejected the App's JWT (${detail}): check the App ID and private key, and that this server's clock is correct`, 401)
    }
    if (res.status === 404) {
      throw new GitHubAuthError(`GitHub App installation ${installationId} was not found for this App (${detail}): check the installation ID and that the App is still installed`, 404, 'not_found')
    }
    if (res.status === 403) throw new GitHubAuthError(`GitHub refused the installation token (${detail}): the installation may be suspended`, 403)
    throw new GitHubAuthError(`GitHub installation token request failed (${detail})`, res.status, 'unavailable')
  })
}

/** The Authorization header value for a request. */
export async function githubAuthorization(
  cfg: GitHubAuthConfig,
  apiBase: string,
  tenantId: string | null,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<GitHubAuthResult> {
  if (githubAuthMode(cfg) === 'app') {
    const minted = await githubInstallationToken(cfg, apiBase, tenantId, options)
    return { authorization: `Bearer ${minted.token}`, cacheKey: minted.cacheKey, mode: 'app' }
  }
  const token = String(cfg.token ?? '').trim()
  if (!token) throw new GitHubAuthError('The GitHub personal access token is missing', undefined, 'bad_config')
  return { authorization: `Bearer ${token}`, mode: 'pat' }
}

export { invalidateMintedToken as invalidateGitHubToken, baseHeaders as githubBaseHeaders }
