import { createHash } from 'node:crypto'
import { approxBytes } from '@/lib/json-size'

/**
 * The shared response cache for API reference READS (app widgets, their
 * lookups, cards): one entry per workspace + reference (and its current
 * definition) + resolved inputs + the trust of those inputs + the viewer when
 * the answer depends on who is asking — NOT per widget, so two widgets (or a
 * widget and a lookup) asking the same question share one answer.
 * __tests__/reference-read-cache.test.ts.
 *
 *  - In-flight sharing: identical reads running at the same time make ONE
 *    provider call and share its promise (a page with seven widgets over one
 *    callable calls it once).
 *  - Fresh for the reading widget's cache_ttl_s; then stale-while-revalidate:
 *    for a while longer (staleWindowMs) the stale answer is returned at once
 *    and ONE background refresh runs (after the response, via next/server
 *    after() where a request is open).
 *  - fresh: true (an explicit refresh, a refresh after an action) never reads
 *    the cache; it shares only an in-flight read that was itself fresh.
 *  - Bounded: entries, bytes (one answer over MAX_ENTRY_BYTES — a very large
 *    row-limit read — is not kept, only shared while in flight) and age;
 *    least recently used goes first. Failed reads are never kept.
 *
 * Callers check access BEFORE asking (readReferenceSource: viewer, integration
 * grant, read-only reference): a hit never skips a permission check. Only
 * reads use this; references that change data are refused before it.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies */

export const MAX_ENTRIES = 500
/** Total size kept in this process (REFERENCE_READ_CACHE_MB, default 48; 0 turns the cache off, in-flight sharing stays). */
export const MAX_TOTAL_BYTES = Math.max(0, Number(process.env.REFERENCE_READ_CACHE_MB ?? 48) || 0) * 1024 * 1024
/**
 * Largest single answer kept (REFERENCE_READ_CACHE_ENTRY_MB, default 16 MB, at
 * most a third of the total). Row limits let a custom reference read up to
 * 50,000 rows (references.max_rows_ceiling): a read of ~10,000 typical rows
 * (a few MB) is still cached and shared, but one larger than this is NOT
 * kept — caching it would evict every other widget's answer. Identical reads
 * running at the same time still share one call (in-flight sharing has no
 * size limit), and the read itself is bounded by references.max_read_bytes.
 */
export const MAX_ENTRY_BYTES = Math.min(
  Math.max(1, Number(process.env.REFERENCE_READ_CACHE_ENTRY_MB ?? 16) || 16) * 1024 * 1024,
  Math.max(1024 * 1024, Math.floor(MAX_TOTAL_BYTES / 3)),
)
/** Entries older than this are dropped whatever the reader's TTL. */
export const MAX_AGE_MS = 30 * 60_000
/** How long after its TTL a stale answer is still returned (while one refresh runs): 4 × TTL, at most 10 minutes. */
export const staleWindowMs = (ttlMs: number) => Math.min(ttlMs * 4, 10 * 60_000)

interface Entry { data: unknown; at: number; bytes: number }
interface Flight { promise: Promise<unknown>; fresh: boolean }

const cache = new Map<string, Entry>()
const inflight = new Map<string, Flight>()
let totalBytes = 0

export const readCacheDeps = {
  now: () => Date.now(),
  /** Keep a background refresh alive past the response (next/server after); tests replace it. */
  background: (p: Promise<unknown>) => { void scheduleAfter(p) },
}

async function scheduleAfter(p: Promise<unknown>) {
  try {
    const { after } = await import('next/server')
    after(p)
  } catch {
    // Not inside a request (tests, scripts): the promise runs on its own.
  }
}

export function _resetReadCache() { cache.clear(); inflight.clear(); totalBytes = 0 }
export function _readCacheStats() { return { entries: cache.size, bytes: totalBytes, inflight: inflight.size } }

/** The shared key: every part that changes the answer, hashed. */
export function readCacheKey(parts: {
  tenantId: string
  referenceId: string
  /** The reference's current definition (request config, inputs, integration): an edit is a new key. */
  definition: unknown
  inputs: Record<string, string>
  /** Inputs the designer fixed (identity inputs are honoured only from these). */
  trusted: Iterable<string>
  /** The viewer, when the reference acts as the signed-in person; '' otherwise. */
  viewer: string
  /** Anything else that changes the answer (a custom reference read at a lower row limit: `rows:<n>`). */
  variant?: string
}): string {
  const inputs = Object.keys(parts.inputs).sort().map((k) => [k, parts.inputs[k]])
  const def = createHash('sha256').update(JSON.stringify(parts.definition ?? null)).digest('hex')
  const key = [parts.tenantId, parts.referenceId, def, inputs, [...parts.trusted].sort(), parts.viewer]
  return createHash('sha256').update(JSON.stringify(parts.variant ? [...key, parts.variant] : key)).digest('hex')
}

export { approxBytes }

function store(key: string, data: unknown, at: number) {
  const bytes = approxBytes(data)
  const old = cache.get(key)
  if (old) { cache.delete(key); totalBytes -= old.bytes }
  if (bytes > MAX_ENTRY_BYTES || bytes > MAX_TOTAL_BYTES) return
  while (cache.size && (cache.size >= MAX_ENTRIES || totalBytes + bytes > MAX_TOTAL_BYTES)) {
    const [k, e] = cache.entries().next().value as [string, Entry]
    cache.delete(k)
    totalBytes -= e.bytes
  }
  cache.set(key, { data, at, bytes })
  totalBytes += bytes
}

export interface SharedReadResult { data: unknown; cached: boolean; stale: boolean; executed: boolean }

/**
 * The answer for key: the cache (fresh, or stale with a background refresh),
 * an identical read in flight, or run() (after admit(), which may throw, e.g.
 * a rate limit). ttlMs 0: never read from the cache (still shares in flight).
 */
export async function sharedRead(key: string, opts: { ttlMs: number; fresh?: boolean; run: () => Promise<unknown>; admit?: () => void; now?: number }): Promise<SharedReadResult> {
  const started = Date.now()
  const now = opts.now ?? readCacheDeps.now()
  /** When an answer arrives, on the caller's clock (tests move it). */
  const clock = () => (opts.now === undefined ? readCacheDeps.now() : opts.now + (Date.now() - started))
  const entry = cache.get(key)
  if (entry && now - entry.at > MAX_AGE_MS) { cache.delete(key); totalBytes -= entry.bytes }
  else if (entry && !opts.fresh && opts.ttlMs > 0) {
    const age = now - entry.at
    if (age < opts.ttlMs) { touch(key, entry); return { data: entry.data, cached: true, stale: false, executed: false } }
    if (age < opts.ttlMs + staleWindowMs(opts.ttlMs)) {
      touch(key, entry)
      if (!inflight.has(key)) readCacheDeps.background(start(key, opts.run, false, clock).catch(() => {}))
      return { data: entry.data, cached: true, stale: true, executed: false }
    }
  }
  const flying = inflight.get(key)
  if (flying && (!opts.fresh || flying.fresh)) return { data: await flying.promise, cached: false, stale: false, executed: false }
  opts.admit?.()
  return { data: await start(key, opts.run, !!opts.fresh, clock), cached: false, stale: false, executed: true }
}

function touch(key: string, entry: Entry) {
  cache.delete(key)
  cache.set(key, entry)
}

function start(key: string, run: () => Promise<unknown>, fresh: boolean, clock: () => number): Promise<unknown> {
  const flight: Flight = { fresh, promise: Promise.resolve() }
  flight.promise = (async () => {
    try {
      const data = await run()
      store(key, data, clock())
      return data
    } finally {
      if (inflight.get(key) === flight) inflight.delete(key)
    }
  })()
  inflight.set(key, flight)
  return flight.promise
}
