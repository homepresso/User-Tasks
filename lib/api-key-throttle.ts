/**
 * Throttles in front of API credential validation (pen test SC-F1).
 *
 * Every limit counts in the configured cache store (lib/rate-limit), shared
 * across server instances when the store is (postgres / redis; the cloud
 * default since SC-F2), and falls back to in-process counting if the store
 * fails.
 *
 *  - Failed validations per client IP (`api.auth_failures_per_ip_per_minute`):
 *    past the limit the IP is blocked for the rest of the window and its
 *    requests are answered 429 before any database lookup or hash.
 *  - Legacy key checks (keys created before key_sha256, which still need one
 *    bcrypt compare until they are upgraded): checked BEFORE the bcrypt runs,
 *    per presented prefix (`api.legacy_key_checks_per_prefix_per_minute`),
 *    per IP (the same per-IP failure budget) and per server instance at once
 *    (`api.legacy_key_checks_concurrent`), so a flood of wrong secrets on a
 *    known prefix can no longer occupy the event loop.
 *
 * Successful validations are cached (lib/api-auth-cache) and keys created or
 * used since SC-F1 are looked up by SHA-256, so legitimate clients do not
 * reach these paths in normal operation.
 */

import { getCacheStore } from '@/lib/providers/cache'
import { createMemoryCacheStore } from '@/lib/providers/cache/memory'
import type { CacheStore as BaseCacheStore } from '@/lib/providers/cache/types'
import { limitValue } from '@/lib/limits/state'
import { rateLimit } from '@/lib/rate-limit'

const WINDOW_MS = 60_000

export const API_AUTH_THROTTLE = {
  get failuresPerIp() { return limitValue('api.auth_failures_per_ip_per_minute') },
  get legacyChecksPerPrefix() { return limitValue('api.legacy_key_checks_per_prefix_per_minute') },
  get legacyChecksConcurrent() { return limitValue('api.legacy_key_checks_concurrent') },
}

const memoryStore = createMemoryCacheStore()

async function store(): Promise<BaseCacheStore> {
  try {
    return await getCacheStore()
  } catch {
    return memoryStore
  }
}

const blockKey = (ip: string) => `api-auth-block:ip:${ip}`

/** Milliseconds this IP stays blocked after too many failures (0 = not blocked). */
export async function apiAuthBlockedFor(ip: string | null, now = Date.now()): Promise<number> {
  if (!ip) return 0
  try {
    const until = Number(await (await store()).get(blockKey(ip)))
    return Number.isFinite(until) && until > now ? until - now : 0
  } catch {
    return 0
  }
}

/** Count a failed validation from this IP; blocks the IP once over the limit. */
export async function recordApiAuthFailure(ip: string | null): Promise<void> {
  if (!ip) return
  const result = await rateLimit(`api-auth-fail:ip:${ip}`, { max: API_AUTH_THROTTLE.failuresPerIp, windowMs: WINDOW_MS })
  if (result.ok) return
  const ttl = Math.max(1_000, result.retryAfterMs)
  try {
    await (await store()).set(blockKey(ip), String(Date.now() + ttl), ttl)
  } catch {
    /* the window itself still refuses further legacy checks */
  }
}

let legacyChecksRunning = 0

/** Test hook. */
export function legacyKeyChecksRunningForTests(): number {
  return legacyChecksRunning
}

export type LegacyCheckGate = { ok: true; release: () => void } | { ok: false; retryAfterMs: number }

/**
 * Permission to run one legacy (bcrypt) key check for `prefix` from `ip`.
 * Must be asked BEFORE the compare; call release() when it is done.
 */
export async function beginLegacyKeyCheck(ip: string | null, prefix: string): Promise<LegacyCheckGate> {
  if (legacyChecksRunning >= API_AUTH_THROTTLE.legacyChecksConcurrent) return { ok: false, retryAfterMs: 1_000 }
  legacyChecksRunning++
  let released = false
  const release = () => {
    if (released) return
    released = true
    legacyChecksRunning--
  }
  try {
    const perPrefix = await rateLimit(`api-key-legacy:prefix:${prefix}`, { max: API_AUTH_THROTTLE.legacyChecksPerPrefix, windowMs: WINDOW_MS })
    if (!perPrefix.ok) {
      release()
      return { ok: false, retryAfterMs: perPrefix.retryAfterMs }
    }
    if (ip) {
      const perIp = await rateLimit(`api-key-legacy:ip:${ip}`, { max: API_AUTH_THROTTLE.failuresPerIp, windowMs: WINDOW_MS })
      if (!perIp.ok) {
        release()
        return { ok: false, retryAfterMs: perIp.retryAfterMs }
      }
    }
    return { ok: true, release }
  } catch (error) {
    release()
    throw error
  }
}
