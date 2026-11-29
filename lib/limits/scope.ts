import { AsyncLocalStorage } from 'node:async_hooks'
import { registerLimitScope } from './state'

/**
 * The workspace whose limit overrides apply inside a server call, for code
 * that reads limits far from its service context (the import parsers, the
 * report readers). `withLimitTenant(ctx.tenantId, fn)` at a service entry
 * point makes every limitValue() inside fn — across awaits — use that
 * workspace's overrides; an explicit `tenantId` option still wins. Outside a
 * scope (and in the browser) limits are instance-wide. Server only.
 */

const store = new AsyncLocalStorage<string | null>()

registerLimitScope(() => store.getStore())

export function withLimitTenant<T>(tenantId: string | null | undefined, fn: () => T): T {
  return store.run(tenantId ?? null, fn)
}
