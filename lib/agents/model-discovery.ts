/**
 * Model discovery for model servers (server only): the connection test of the
 * Ollama and "Self-hosted model (OpenAI-compatible)" connectors, and the model
 * suggestions of the agent designer and Settings → Agent.
 *
 *   OpenAI-compatible  GET {base}/models          → { data: [{ id }] }
 *   Ollama             GET {base}/v1/models, else GET {base}/api/tags → { models: [{ name }] }
 *
 * {base} is the chat endpoint without `/chat/completions`
 * (lib/agents/provider.ts resolveChatUrl), so the list comes from the same
 * place the agent will call. Every request goes through modelFetch (egress
 * policy + pinned transport); a refused address gets the plain message of
 * lib/agents/model-egress.ts. Read-only (GET), bounded (10 s), never retried.
 */
import { modelFetch } from '@/lib/egress-guard'
import { modelEgressMessageFor } from './model-egress'
import { resolveAgentEndpoint, type AgentProviderKind } from './provider'

export interface ModelDiscovery {
  ok: boolean
  /** Model ids the server lists (sorted, de-duplicated, capped). */
  models: string[]
  /** One line for the person: what was found, or what is wrong and what to do. */
  message: string
  status?: number
  /** The URL that was listed (no credentials: base URLs cannot carry any). */
  url?: string
}

const DISCOVERY_TIMEOUT_MS = 10_000
const MAX_MODELS = 500

/** The models URL next to a chat completions URL. */
export function modelsUrlFor(chatUrl: string): string {
  return chatUrl.replace(/\/chat\/completions$/i, '/models')
}

/** Ollama's native list, at the server root (a base URL ending in /v1 is stripped). */
export function ollamaTagsUrl(chatUrl: string): string {
  return chatUrl.replace(/\/chat\/completions$/i, '').replace(/\/v1$/i, '') + '/api/tags'
}

/** Model ids from the usual list shapes (OpenAI `data`, Ollama `models`, a bare array). */
export function parseModelList(payload: unknown): string[] {
  const p = payload as Record<string, unknown> | unknown[] | null
  const list: unknown[] = Array.isArray(p) ? p
    : p && typeof p === 'object' && Array.isArray((p as Record<string, unknown>).data) ? (p as { data: unknown[] }).data
      : p && typeof p === 'object' && Array.isArray((p as Record<string, unknown>).models) ? (p as { models: unknown[] }).models
        : []
  const ids = list.map((m) => {
    if (typeof m === 'string') return m
    if (m && typeof m === 'object') {
      const o = m as Record<string, unknown>
      for (const k of ['id', 'name', 'model']) if (typeof o[k] === 'string' && o[k]) return o[k] as string
    }
    return ''
  }).map((s) => s.trim()).filter((s) => s && s.length <= 300)
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b)).slice(0, MAX_MODELS)
}

/** A fetch failure as plain words (connection refused, unknown host, TLS) instead of "fetch failed". */
export function networkDetail(error: unknown, url?: string): string {
  const e = error as { message?: string; code?: string; cause?: { code?: string; message?: string } } | null
  const code = String(e?.cause?.code ?? e?.code ?? '')
  const where = (() => { try { const u = new URL(String(url ?? '')); return u.host } catch { return 'the server' } })()
  if (code === 'ECONNREFUSED') return `connection refused by ${where} — check the server is running and listening on that address and port (a server bound to 127.0.0.1 on another machine is not reachable)`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `the host name of ${where} could not be resolved — check the base URL`
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return `${where} closed the connection — check the protocol (http:// or https://) and the port`
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `${where} is not reachable from this server (no route) — check firewalls and the address`
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return `connecting to ${where} timed out — check firewalls and the address`
  if (/certificate|self[- ]signed|UNABLE_TO_VERIFY|CERT_/i.test(`${code} ${e?.cause?.message ?? ''}`)) return `${where}'s TLS certificate is not trusted — use a certificate from a trusted CA, or add your CA with NODE_EXTRA_CA_CERTS`
  return e?.cause?.message || e?.message || 'network error'
}

async function getJson(url: string, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<{ status: number; body: unknown; text: string }> {
  const resp = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) })
  const text = await resp.text().catch(() => '')
  let body: unknown = null
  try { body = text ? JSON.parse(text) : null } catch { /* not JSON */ }
  return { status: resp.status, body, text }
}

function errorDetail(body: unknown, text: string): string {
  const b = body as { error?: unknown; message?: unknown; detail?: unknown } | null
  const e = b?.error
  const msg = typeof e === 'string' ? e : e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message
    : typeof b?.message === 'string' ? b.message : typeof b?.detail === 'string' ? b.detail : text
  return String(msg ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

function summary(name: string, models: string[]): string {
  if (!models.length) return `Connected to ${name}, but it lists no models — load or pull a model on the server, then test again (you can still type a model name)`
  const shown = models.slice(0, 8).join(', ')
  return `Connected to ${name} — found ${models.length} model${models.length === 1 ? '' : 's'}: ${shown}${models.length > 8 ? ', …' : ''}`
}

/**
 * List the models of a model server. `target`: the endpoint (kind, chat URL,
 * headers) or an integration ({ type, config } decrypted) to resolve it from.
 */
export async function discoverModels(
  target: { kind: AgentProviderKind; url: string; headers: Record<string, string> } | { type?: string | null; config: Record<string, unknown> },
  opts: { fetchImpl?: typeof fetch; name?: string } = {},
): Promise<ModelDiscovery> {
  const endpoint = 'kind' in target ? target : resolveAgentEndpoint(target as { type?: string | null; config: Record<string, unknown> })
  const fetchImpl = opts.fetchImpl ?? modelFetch
  const name = opts.name ?? (endpoint.kind === 'ollama' ? 'Ollama' : 'the model server')
  // A GET carries no body: only the auth / static headers.
  const headers = Object.fromEntries(Object.entries(endpoint.headers).filter(([k]) => k.toLowerCase() !== 'content-type'))
  const url = modelsUrlFor(endpoint.url)
  try {
    let res = await getJson(url, headers, fetchImpl)
    let listed = url
    // Older Ollama builds have no /v1/models: the native list.
    if (endpoint.kind === 'ollama' && (res.status === 404 || res.status === 405)) {
      listed = ollamaTagsUrl(endpoint.url)
      res = await getJson(listed, headers, fetchImpl)
    }
    if (res.status >= 200 && res.status < 300) {
      const models = parseModelList(res.body)
      if (res.body === null) return { ok: false, models: [], status: res.status, url: listed, message: `${listed} answered, but not with JSON — check the base URL points at the server's OpenAI-compatible API (usually ending in /v1)` }
      return { ok: true, models, status: res.status, url: listed, message: summary(name, models) }
    }
    const detail = errorDetail(res.body, res.text)
    const path = (() => { try { return new URL(listed).pathname } catch { return listed } })()
    const hint = res.status === 401 || res.status === 403 ? ' — the server rejected the API key (set or fix the key on the connection)'
      : res.status === 404 ? ` — the server has no models list at ${path}; check the base URL (most servers need /v1 at the end, e.g. http://10.0.0.5:8000/v1). You can still type the model name by hand`
        : ''
    return { ok: false, models: [], status: res.status, url: listed, message: `${name} answered ${res.status}${detail ? `: ${detail}` : ''}${hint}` }
  } catch (error) {
    const egress = modelEgressMessageFor(error, url)
    if (egress) return { ok: false, models: [], url, message: egress }
    const e = error as Error
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      return { ok: false, models: [], url, message: `${name} did not answer within ${DISCOVERY_TIMEOUT_MS / 1000} seconds — check the address, the port and firewalls` }
    }
    return { ok: false, models: [], url, message: `Could not reach ${name}: ${networkDetail(error, url)}` }
  }
}
