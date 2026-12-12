/**
 * CacheStore: small shared state that used to live in a per-process Map —
 * rate-limit windows, invalidation generations (credential and config
 * caches), short-lived claims (idempotency). Values are short strings; the
 * store is never the source of truth for anything, so losing it (a restart
 * of the memory store, an evicted Redis key, an UNLOGGED table after a
 * crash) only resets windows and forces cache reloads.
 *
 * Keys are namespaced by the caller (`rl:…`, `gen:…`, `idem:…`); shared
 * stores add `cache.key_prefix` (default `usertasks:`) so several instances
 * can share one Redis.
 */

export interface RateLimitResult {
  ok: boolean
  remaining: number
  retryAfterMs: number
}

export interface RateLimitOptions {
  max: number
  windowMs: number
}

/** One token bucket: holds up to `capacity` tokens, refilled continuously at `refillPerSec`. */
export interface TokenBucket {
  key: string
  capacity: number
  refillPerSec: number
}

export interface TakeResult {
  /** True when every bucket had the tokens (and they were taken from all of them). */
  ok: boolean
  /** Index of the bucket that refused (the one with the longest wait), null when ok. */
  limitedIndex: number | null
  retryAfterMs: number
  /** Tokens left per bucket, after the take. */
  remaining: number[]
}

export interface CacheStore {
  readonly id: string
  /** Runs fully on-premises / air-gapped (plan: provider catalogue). */
  readonly onPrem: boolean
  /** State is shared by every process using the store (false: this process only). */
  readonly shared: boolean
  /** How often shared invalidation generations are re-read (ms; 0 = every check). */
  readonly invalidationCheckMs: number
  get(key: string): Promise<string | null>
  /** Set a value, expiring after ttlMs (no expiry without it). */
  set(key: string, value: string, ttlMs?: number): Promise<void>
  /** Set only when absent (or expired); true when this call set it. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>
  delete(key: string): Promise<void>
  /**
   * Record a hit in a fixed window that starts at the key's first hit and
   * lasts windowMs: ok while the window holds at most `max` hits.
   */
  hit(key: string, options: RateLimitOptions): Promise<RateLimitResult>
  /**
   * Take `cost` tokens (default 1) from every bucket, or from none when any
   * lacks them: one atomic step. Optional: stores without it are counted with
   * fixed windows instead (lib/api-request-limit).
   */
  take?(buckets: TokenBucket[], cost?: number): Promise<TakeResult>
  /** Atomically increment a counter (no expiry); returns the new value. */
  incr(key: string): Promise<number>
  /** Round trip to the backend; resolves with a one-line description. */
  ping(): Promise<string>
  /** Release connections (CLI, tests). */
  close?(): Promise<void>
}

export class CacheStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CacheStoreError'
  }
}

/** The result of a hit counted `count` times in a window with `ttlMs` left. */
export function windowResult(count: number, ttlMs: number, max: number): RateLimitResult {
  if (count > max) return { ok: false, remaining: 0, retryAfterMs: Math.max(0, ttlMs) }
  return { ok: true, remaining: max - count, retryAfterMs: 0 }
}

export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0].slice(0, 300)
}

/**
 * The token-bucket step on in-memory state (the memory store, and the
 * fallback when a shared store fails). `states` maps key → tokens + last
 * refill time and is updated in place.
 */
export function takeFromBuckets(
  states: Map<string, { tokens: number; at: number }>,
  buckets: TokenBucket[],
  cost: number,
  now: number,
): TakeResult {
  const levels = buckets.map((bucket) => {
    const capacity = Math.max(1, bucket.capacity)
    const state = states.get(bucket.key)
    const rate = Math.max(bucket.refillPerSec, 1e-6)
    const tokens = state ? Math.min(capacity, state.tokens + (Math.max(0, now - state.at) / 1000) * rate) : capacity
    return { tokens, rate }
  })
  let limitedIndex: number | null = null
  let retryAfterMs = 0
  levels.forEach(({ tokens, rate }, i) => {
    if (tokens >= cost) return
    const wait = Math.ceil(((cost - tokens) / rate) * 1000)
    if (wait > retryAfterMs) { retryAfterMs = wait; limitedIndex = i }
  })
  const ok = limitedIndex === null
  const remaining = levels.map(({ tokens }, i) => {
    const left = ok ? tokens - cost : tokens
    states.delete(buckets[i].key)
    states.set(buckets[i].key, { tokens: left, at: now })
    return left
  })
  return { ok, limitedIndex, retryAfterMs, remaining }
}
