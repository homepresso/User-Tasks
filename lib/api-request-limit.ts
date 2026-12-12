/**
 * Per-credential and per-workspace request limits for the API surfaces that
 * authenticate with an API key or OAuth token: /api/v1 (apiRoute and the
 * hand-written routes), /api/mcp, OData and extension APIs — everything that
 * goes through validateApiKey (pen test SC-F2).
 *
 * Token buckets in the configured cache store (shared across server
 * instances with the postgres or redis store): one per API key / OAuth token
 * and one per workspace, taken from together in one atomic step. A bucket
 * holds 10 seconds of its rate (at least 20 requests) for bursts and refills
 * continuously. Rates are the instance limits api.requests_per_key_per_minute
 * and api.requests_per_workspace_per_minute (both overridable per workspace).
 *
 * Stores without token buckets (an older database without migration
 * 20270218100000) count fixed one-minute windows instead; a failing store
 * counts in-process — degraded, never unlimited.
 */

import { getCacheStore } from '@/lib/providers/cache'
import { memoryTake } from '@/lib/providers/cache/memory'
import type { TokenBucket } from '@/lib/providers/cache/types'
import { limitValue } from '@/lib/limits/state'
import { rateLimit } from '@/lib/rate-limit'

const BURST_SECONDS = 10
const MIN_BURST = 20

export type ApiRequestDecision =
  | { ok: true }
  | { ok: false; scope: 'key' | 'workspace'; retryAfterMs: number; limitPerMinute: number }

/** The bucket for a sustained rate (requests per minute). */
export function bucketFor(key: string, perMinute: number): TokenBucket {
  const refillPerSec = Math.max(perMinute, 1) / 60
  return { key, refillPerSec, capacity: Math.max(MIN_BURST, Math.ceil(refillPerSec * BURST_SECONDS)) }
}

let lastWarning = 0
function warn(message: string) {
  if (Date.now() - lastWarning < 60_000) return
  lastWarning = Date.now()
  console.warn(`[api-request-limit] ${message}; counting in-process until it recovers`)
}

/** Take one request from the credential's and its workspace's buckets. */
export async function takeApiRequest(input: { tenantId: string; keyId: string; authKind?: string }): Promise<ApiRequestDecision> {
  const perKey = limitValue('api.requests_per_key_per_minute', { tenantId: input.tenantId })
  const perWorkspace = limitValue('api.requests_per_workspace_per_minute', { tenantId: input.tenantId })
  const buckets = [
    bucketFor(`api-req:key:${input.authKind === 'oauth' ? 'oauth' : 'key'}:${input.keyId}`, perKey),
    bucketFor(`api-req:ws:${input.tenantId}`, perWorkspace),
  ]
  const limits = [perKey, perWorkspace]
  const refuse = (index: number, retryAfterMs: number): ApiRequestDecision => ({
    ok: false,
    scope: index === 0 ? 'key' : 'workspace',
    retryAfterMs: Math.max(1, retryAfterMs),
    limitPerMinute: limits[index],
  })

  let store
  try {
    store = await getCacheStore()
  } catch (error) {
    warn(`cache store unavailable: ${(error as Error).message}`)
  }
  let fixedWindows = Boolean(store && !store.take)
  if (store?.take) {
    try {
      const result = await store.take(buckets)
      return result.ok ? { ok: true } : refuse(result.limitedIndex ?? 0, result.retryAfterMs)
    } catch (error) {
      const message = (error as Error).message
      // The database lacks app_cache_take (migration 20270218100000): shared fixed windows.
      if (/app_cache_take/.test(message)) fixedWindows = true
      else warn(message)
    }
  }
  if (!fixedWindows) {
    const result = memoryTake(buckets)
    return result.ok ? { ok: true } : refuse(result.limitedIndex ?? 0, result.retryAfterMs)
  }
  // A store without token buckets: fixed one-minute windows.
  for (let i = 0; i < buckets.length; i++) {
    const hit = await rateLimit(buckets[i].key, { max: limits[i], windowMs: 60_000 })
    if (!hit.ok) return refuse(i, hit.retryAfterMs)
  }
  return { ok: true }
}

export function apiRequestLimitMessage(decision: Extract<ApiRequestDecision, { ok: false }>): string {
  return decision.scope === 'key'
    ? `Rate limit exceeded for this API credential (${decision.limitPerMinute} requests per minute); retry after the Retry-After header`
    : `This workspace's API rate limit is exceeded (${decision.limitPerMinute} requests per minute across its keys); retry after the Retry-After header`
}
