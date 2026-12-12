/**
 * Concurrency slots in the configured cache store: "at most N at once" caps
 * for long-lived work (event streams, pen test SC-F7) that hold across server
 * instances when the store is shared (postgres / redis).
 *
 * A scope with max N is N keys `slot:<scope>:<i>`; a holder takes one with
 * setIfAbsent and a TTL, renews it while it runs and deletes it when done.
 * A crashed holder's slot frees itself when the TTL lapses, so the TTL bounds
 * how long a dead stream can keep its place. Acquiring several scopes is
 * all-or-nothing.
 *
 * A failing store degrades to in-process slots (never to "unlimited").
 */

import { randomUUID } from 'crypto'
import { getCacheStore } from '@/lib/providers/cache'
import { createMemoryCacheStore } from '@/lib/providers/cache/memory'
import type { CacheStore as BaseCacheStore } from '@/lib/providers/cache/types'

export interface SlotScope {
  /** e.g. `sse:key:<keyId>`. */
  name: string
  max: number
}

export interface SlotLease {
  /** Extend every slot's TTL; false when a slot was lost (expired and taken). */
  renew(): Promise<boolean>
  release(): Promise<void>
}

export type SlotResult = { ok: true; lease: SlotLease } | { ok: false; scope: SlotScope }

const fallbackStore = createMemoryCacheStore()

async function storeOrFallback(): Promise<BaseCacheStore> {
  try {
    return await getCacheStore()
  } catch {
    return fallbackStore
  }
}

async function tryAcquire(store: BaseCacheStore, scope: SlotScope, token: string, ttlMs: number): Promise<string | null> {
  const n = Math.max(1, Math.floor(scope.max))
  // Start at a random slot so concurrent openers don't all race for slot 0.
  const start = Math.floor(Math.random() * n)
  for (let j = 0; j < n; j++) {
    const key = `slot:${scope.name}:${(start + j) % n}`
    if (await store.setIfAbsent(key, token, ttlMs)) return key
  }
  return null
}

/** Take one slot in every scope, or none. */
export async function acquireSlots(scopes: SlotScope[], ttlMs: number): Promise<SlotResult> {
  let store = await storeOrFallback()
  const token = randomUUID()
  const held: string[] = []
  const releaseHeld = async (keys: string[]) => {
    await Promise.all(keys.map((key) => store.delete(key).catch(() => undefined)))
  }
  try {
    for (const scope of scopes) {
      const key = await tryAcquire(store, scope, token, ttlMs)
      if (!key) {
        await releaseHeld(held)
        return { ok: false, scope }
      }
      held.push(key)
    }
  } catch {
    // The shared store failed part-way: drop what we took there, count in-process.
    await releaseHeld(held)
    held.length = 0
    store = fallbackStore
    for (const scope of scopes) {
      const key = await tryAcquire(store, scope, token, ttlMs)
      if (!key) {
        await releaseHeld(held)
        return { ok: false, scope }
      }
      held.push(key)
    }
  }

  let released = false
  return {
    ok: true,
    lease: {
      async renew() {
        if (released) return false
        let intact = true
        for (const key of held) {
          try {
            const owner = await store.get(key)
            if (owner !== null && owner !== token) { intact = false; continue }
            await store.set(key, token, ttlMs)
          } catch {
            /* store hiccup: the TTL still frees the slot if we die */
          }
        }
        return intact
      },
      async release() {
        if (released) return
        released = true
        await Promise.all(held.map(async (key) => {
          try {
            if ((await store.get(key)) === token) await store.delete(key)
          } catch {
            /* expires by TTL */
          }
        }))
      },
    },
  }
}
