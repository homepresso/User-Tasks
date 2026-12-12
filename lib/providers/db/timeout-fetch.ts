/**
 * Request timeout for the shared supabase-js clients (pen test SC-F3).
 *
 * supabase-js has no timeout of its own: a database / PostgREST / Supabase
 * Auth that accepts connections but stops answering left every route that
 * touched it (the landing page, /login, the API) hanging until the platform
 * killed the function. Every service, session and identity client now gets
 * a fetch that aborts after DB_REQUEST_TIMEOUT_MS (default 10 000; 0 turns
 * the timeout off). A timed-out call fails with a DbTimeoutError, which
 * supabase-js returns as `{ error: { message: 'DbTimeoutError: …' } }`
 * (PostgREST) or throws (Storage, Auth); apiRoute answers it 503 with
 * Retry-After, pages show the error boundary.
 *
 * Long legitimate calls opt out per client (getServiceDb({ timeoutMs })):
 * storage transfers and the workflow queue processor use LONG_DB_TIMEOUT_MS,
 * the cache store a short one.
 */

export const DEFAULT_DB_TIMEOUT_MS = 10_000
/** Exports, storage transfers, queue processing: bounded, but generously. */
export const LONG_DB_TIMEOUT_MS = 120_000
export const DB_TIMEOUT_RETRY_AFTER_SECONDS = 5

export const DB_TIMEOUT_ERROR_NAME = 'DbTimeoutError'

export class DbTimeoutError extends Error {
  readonly code = 'DB_TIMEOUT'
  constructor(readonly timeoutMs: number) {
    super(`Database request timed out after ${timeoutMs} ms`)
    this.name = DB_TIMEOUT_ERROR_NAME
  }
}

/** DB_REQUEST_TIMEOUT_MS (0 or "off" = no timeout); default 10 s. */
export function dbRequestTimeoutMs(): number {
  const raw = process.env.DB_REQUEST_TIMEOUT_MS?.trim().toLowerCase()
  if (!raw) return DEFAULT_DB_TIMEOUT_MS
  if (raw === 'off' || raw === 'none') return 0
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_DB_TIMEOUT_MS
}

/**
 * A fetch that aborts after `timeoutMs` (0 / null = no timeout: `base` as is).
 * A caller's own signal still works (whichever fires first); only our timer
 * turns into a DbTimeoutError.
 */
export function timeoutFetch(timeoutMs: number | null | undefined, base: typeof fetch = fetch): typeof fetch {
  if (!timeoutMs || timeoutMs <= 0) return base
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const timer = new AbortController()
    let handle: ReturnType<typeof setTimeout> | undefined
    // Raced as well as signalled: an in-process fetch (the postgres provider)
    // may not watch the signal, and the caller must be released regardless.
    const expired = new Promise<never>((_, reject) => {
      handle = setTimeout(() => {
        const error = new DbTimeoutError(timeoutMs)
        timer.abort(error)
        reject(error)
      }, timeoutMs)
    })
    const signal = init?.signal ? AbortSignal.any([init.signal, timer.signal]) : timer.signal
    try {
      return await Promise.race([base(input, { ...init, signal }), expired])
    } catch (error) {
      if (timer.signal.aborted && !init?.signal?.aborted) throw new DbTimeoutError(timeoutMs)
      throw error
    } finally {
      clearTimeout(handle)
      expired.catch(() => undefined)
    }
  }) as typeof fetch
}

/**
 * True for a database timeout however it surfaced: the DbTimeoutError, a
 * supabase-js `{ message: 'DbTimeoutError: …' }` error object, or an Error
 * built from that message (lib/services dbError), possibly as a `cause`.
 */
export function isDbTimeoutError(error: unknown, depth = 0): boolean {
  if (!error || depth > 4) return false
  if (error instanceof DbTimeoutError) return true
  const e = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown }
  if (e.name === DB_TIMEOUT_ERROR_NAME || e.code === 'DB_TIMEOUT') return true
  if (typeof e.message === 'string' && e.message.includes(`${DB_TIMEOUT_ERROR_NAME}:`)) return true
  return isDbTimeoutError(e.cause, depth + 1)
}
