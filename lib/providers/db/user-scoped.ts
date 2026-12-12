import { requireServiceDb } from './index'

/**
 * End-user (RLS-scoped) clients: the session cookie client and identity
 * clients register here. Two kinds of database work go through privilegedDb(),
 * which swaps a registered user client for the service role (any other client
 * — already service role, or a test double — is used as is):
 *  - writes end users are not granted: the audit and log tables (pen test
 *    2026-12-09 F-9, migration 20270216100100);
 *  - integrity checks that must see every row whatever the caller may read
 *    (e.g. "is this retention policy still in use"), after the caller's own
 *    permission check. Always filter by the tenant.
 */
const userScopedClients = new WeakSet<object>()

export function markUserScopedDb<T>(db: T): T {
  if (db && typeof db === 'object') userScopedClients.add(db as object)
  return db
}

export function isUserScopedDb(db: unknown): boolean {
  return !!db && typeof db === 'object' && userScopedClients.has(db as object)
}

/** The service role in place of a user-scoped client (see above); other clients unchanged. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function privilegedDb<T = any>(db: T): T {
  return isUserScopedDb(db) ? (requireServiceDb() as unknown as T) : db
}
