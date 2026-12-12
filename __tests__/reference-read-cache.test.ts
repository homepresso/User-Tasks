/**
 * The shared read cache for API references (lib/services/reference-read-cache.ts) and the request
 * scope (lib/request-scope.ts): in-flight sharing, stale-while-revalidate, explicit refresh, key
 * isolation (tenant, viewer, input trust, the reference's definition), bounds, failures never kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _readCacheStats, _resetReadCache, approxBytes, MAX_ENTRY_BYTES, readCacheDeps, readCacheKey, sharedRead, staleWindowMs } from '@/lib/services/reference-read-cache'
import { inRequestScope, requestMemo, runInRequestScope } from '@/lib/request-scope'

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const base = { tenantId: 't1', referenceId: 'r1', definition: { path: '/x' }, inputs: { a: '1', b: '2' }, trusted: ['a'], viewer: '' }

let background: Array<Promise<unknown>> = []
beforeEach(() => { _resetReadCache(); background = []; readCacheDeps.background = (p) => { background.push(p) } })
afterEach(() => { readCacheDeps.background = (p) => { void p } })

describe('readCacheKey', () => {
  it('same question, same key (input order does not matter)', () => {
    expect(readCacheKey(base)).toBe(readCacheKey({ ...base, inputs: { b: '2', a: '1' }, trusted: ['a'] }))
  })
  it('isolates tenants, viewers, input trust, inputs and the reference definition', () => {
    const k = readCacheKey(base)
    for (const other of [
      { ...base, tenantId: 't2' },
      { ...base, viewer: 'user-2' },
      { ...base, trusted: [] },
      { ...base, inputs: { a: '1', b: '3' } },
      { ...base, definition: { path: '/y' } },
      { ...base, referenceId: 'r2' },
    ]) expect(readCacheKey(other)).not.toBe(k)
  })
})

describe('sharedRead', () => {
  it('identical reads in flight share one call', async () => {
    const d = deferred<unknown>()
    const run = vi.fn(() => d.promise)
    const key = readCacheKey(base)
    const reads = Array.from({ length: 7 }, () => sharedRead(key, { ttlMs: 60_000, run, now: 0 }))
    d.resolve({ rows: [1] })
    const out = await Promise.all(reads)
    expect(run).toHaveBeenCalledTimes(1)
    expect(out.every((r) => (r.data as { rows: number[] }).rows[0] === 1)).toBe(true)
    expect(out.filter((r) => r.executed)).toHaveLength(1)
  })

  it('fresh within the TTL; then stale-while-revalidate (one background refresh); then a real read', async () => {
    let n = 0
    const run = vi.fn(async () => ({ n: ++n }))
    const key = readCacheKey(base)
    expect((await sharedRead(key, { ttlMs: 60_000, run, now: 0 })).data).toEqual({ n: 1 })
    const hit = await sharedRead(key, { ttlMs: 60_000, run, now: 30_000 })
    expect(hit).toMatchObject({ cached: true, stale: false, data: { n: 1 } })
    // Past the TTL but inside the stale window: the old answer at once, one refresh behind it.
    const stale = await sharedRead(key, { ttlMs: 60_000, run, now: 61_000 })
    expect(stale).toMatchObject({ cached: true, stale: true, data: { n: 1 } })
    expect(background).toHaveLength(1)
    await Promise.all(background)
    expect(run).toHaveBeenCalledTimes(2)
    // Past TTL + stale window: a blocking read.
    const late = await sharedRead(key, { ttlMs: 60_000, run, now: 61_000 + 60_000 + staleWindowMs(60_000) + 1 })
    expect(late).toMatchObject({ cached: false, executed: true, data: { n: 3 } })
  })

  it('fresh (an explicit refresh) skips the cache and never joins a read that was not fresh', async () => {
    let n = 0
    const key = readCacheKey(base)
    await sharedRead(key, { ttlMs: 60_000, run: async () => ({ n: ++n }), now: 0 })
    const slow = deferred<unknown>()
    const stalled = sharedRead(readCacheKey({ ...base, inputs: { a: '9' } }), { ttlMs: 60_000, run: () => slow.promise, now: 0 })
    const fresh = await sharedRead(key, { ttlMs: 60_000, fresh: true, run: async () => ({ n: ++n }), now: 1 })
    expect(fresh).toMatchObject({ cached: false, executed: true, data: { n: 2 } })
    // A non-fresh read in flight is not joined by a fresh one.
    const other = readCacheKey({ ...base, inputs: { a: '9' } })
    const freshRun = vi.fn(async () => ({ fresh: true }))
    const f = await sharedRead(other, { ttlMs: 60_000, fresh: true, run: freshRun, now: 2 })
    expect(freshRun).toHaveBeenCalledTimes(1)
    expect(f.data).toEqual({ fresh: true })
    slow.resolve({ old: true })
    await stalled
  })

  it('TTL 0 never answers from the cache (still shares a read in flight)', async () => {
    const run = vi.fn(async () => ({ ok: 1 }))
    const key = readCacheKey(base)
    await sharedRead(key, { ttlMs: 0, run, now: 0 })
    await sharedRead(key, { ttlMs: 0, run, now: 1 })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('a failed read is never kept; a stale answer survives a failed refresh', async () => {
    const key = readCacheKey(base)
    await expect(sharedRead(key, { ttlMs: 60_000, run: async () => { throw new Error('boom') }, now: 0 })).rejects.toThrow('boom')
    expect(_readCacheStats().entries).toBe(0)
    await sharedRead(key, { ttlMs: 60_000, run: async () => ({ v: 1 }), now: 0 })
    const stale = await sharedRead(key, { ttlMs: 60_000, run: async () => { throw new Error('down') }, now: 70_000 })
    expect(stale.data).toEqual({ v: 1 })
    await Promise.all(background.map((p) => p.catch(() => {})))
    expect((await sharedRead(key, { ttlMs: 60_000, run: async () => ({ v: 2 }), now: 71_000 })).data).toEqual({ v: 1 })
  })

  it('admit runs only before a real call (cache hits and shared reads cost nothing)', async () => {
    const admit = vi.fn()
    const key = readCacheKey(base)
    const d = deferred<unknown>()
    const a = sharedRead(key, { ttlMs: 60_000, run: () => d.promise, admit, now: 0 })
    const b = sharedRead(key, { ttlMs: 60_000, run: () => d.promise, admit, now: 0 })
    d.resolve({})
    await Promise.all([a, b])
    await sharedRead(key, { ttlMs: 60_000, run: async () => ({}), admit, now: 10 })
    expect(admit).toHaveBeenCalledTimes(1)
    // A refused call (rate limit) is not made.
    const run = vi.fn(async () => ({}))
    await expect(sharedRead(readCacheKey({ ...base, viewer: 'v' }), { ttlMs: 60_000, run, admit: () => { throw new Error('429') }, now: 0 })).rejects.toThrow('429')
    expect(run).not.toHaveBeenCalled()
  })

  it('an answer over the per-entry limit is not kept; sizes are estimated without serialising', async () => {
    const big = { blob: 'x'.repeat(MAX_ENTRY_BYTES + 10) }
    const key = readCacheKey(base)
    await sharedRead(key, { ttlMs: 60_000, run: async () => big, now: 0 })
    expect(_readCacheStats().entries).toBe(0)
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `row-${i}`, name: 'Person', n: i }))
    const est = approxBytes({ rows })
    const real = JSON.stringify({ rows }).length
    expect(est / real).toBeGreaterThan(0.7)
    expect(est / real).toBeLessThan(1.4)
  })
})

describe('request scope', () => {
  it('memoises within one request only; outside a scope nothing is kept', async () => {
    const fn = vi.fn(async () => Math.random())
    const [a, b] = await runInRequestScope(async () => {
      expect(inRequestScope()).toBe(true)
      return Promise.all([requestMemo('k', fn), requestMemo('k', fn)])
    })
    expect(a).toBe(b)
    expect(fn).toHaveBeenCalledTimes(1)
    const c = await runInRequestScope(() => requestMemo('k', fn))
    expect(c).not.toBe(a)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(inRequestScope()).toBe(false)
    await requestMemo('k', fn)
    await requestMemo('k', fn)
    expect(fn).toHaveBeenCalledTimes(4)
  })
  it('concurrent requests never see each other\'s answers', async () => {
    const seen = await Promise.all(['alice', 'bob'].map((who) => runInRequestScope(async () => {
      await new Promise((r) => setTimeout(r, 5))
      return requestMemo('me', async () => who)
    })))
    expect(seen).toEqual(['alice', 'bob'])
  })
})
