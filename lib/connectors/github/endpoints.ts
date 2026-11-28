/** GitHub server endpoints and constants. Pure: safe for the connector definition and browser bundles. */

export const GITHUB_API_BASE = 'https://api.github.com'
export const GITHUB_API_VERSION = '2022-11-28'
export const GITHUB_USER_AGENT = 'UserTasks-GitHub-Connector'

export class GitHubAuthError extends Error {
  constructor(message: string, readonly status?: number, readonly code: 'bad_credentials' | 'bad_config' | 'not_found' | 'unavailable' = 'bad_credentials') {
    super(message)
    this.name = 'GitHubAuthError'
  }
}

/**
 * The REST API root for a server URL: github.com → api.github.com; a GHE.com
 * host → its api. host; any other host → {origin}/api/v3 (GitHub Enterprise
 * Server). An URL that already is an API root is kept.
 */
export function normalizeGitHubApiBase(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!text) return GITHUB_API_BASE
  let url: URL
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    throw new GitHubAuthError('The GitHub server URL is not a valid URL', undefined, 'bad_config')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new GitHubAuthError('The GitHub server URL must be https', undefined, 'bad_config')
  const host = url.host.toLowerCase()
  if (host === 'github.com' || host === 'www.github.com' || host === 'api.github.com') return GITHUB_API_BASE
  if (host.endsWith('.ghe.com')) return `https://${host.startsWith('api.') ? host : `api.${host}`}`
  const path = url.pathname.replace(/\/+$/, '')
  if (/\/api\/v3$/i.test(path)) return `${url.protocol}//${url.host}${path}`
  return `${url.protocol}//${url.host}${path}/api/v3`
}

/** GraphQL endpoint for an API base (GHES serves it at /api/graphql, not /api/v3/graphql). */
export function githubGraphqlUrl(apiBase: string): string {
  return /\/api\/v3$/i.test(apiBase) ? apiBase.replace(/\/api\/v3$/i, '/api/graphql') : `${apiBase}/graphql`
}
