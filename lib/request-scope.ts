import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Request-scoped memo (server only): work that several parts of ONE request
 * would repeat — the app page and the viewer's role for each widget of a
 * batched read, an API reference's row for each widget and lookup that reads
 * it — runs once and the callers share its promise.
 *
 *  - The scope is one HTTP request (the batched read route opens it), so a
 *    memoised answer is only ever reused for the same signed-in person in the
 *    same request; keys still carry the tenant and the actor.
 *  - Outside a scope (workflows, MCP, tests) requestMemo just runs the work.
 *  - A rejected promise stays memoised for the rest of the request (the same
 *    question gets the same answer); nothing outlives the request.
 */

const storage = new AsyncLocalStorage<Map<string, Promise<unknown>>>()

/** Run fn with a fresh request scope. */
export function runInRequestScope<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run(new Map(), fn)
}

/** Is a request scope open? */
export function inRequestScope(): boolean {
  return storage.getStore() !== undefined
}

/** The memoised result of fn for key within the current request (fn runs once); outside a scope, fn's result. */
export function requestMemo<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const store = storage.getStore()
  if (!store) return fn()
  const hit = store.get(key)
  if (hit) return hit as Promise<T>
  const p = fn()
  store.set(key, p)
  return p
}
