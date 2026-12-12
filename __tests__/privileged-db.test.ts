import { describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ kind: 'service-role' }))
vi.mock('@/lib/providers/db', () => ({ requireServiceDb: () => service }))

import { isUserScopedDb, markUserScopedDb, privilegedDb } from '@/lib/providers/db/user-scoped'

/**
 * Pen test 2026-12-09 F-9: end users may not write the audit / log tables
 * (migration 20270216100100). Session (user-scoped) clients register
 * themselves; privilegedDb() swaps only those for the service role.
 */
describe('privilegedDb', () => {
  it('swaps a registered user-scoped client for the service role', () => {
    const session = markUserScopedDb({ kind: 'session' })
    expect(isUserScopedDb(session)).toBe(true)
    expect(privilegedDb(session)).toBe(service)
  })

  it('leaves other clients (service role, test doubles) alone', () => {
    const other = { kind: 'service-or-double' }
    expect(isUserScopedDb(other)).toBe(false)
    expect(privilegedDb(other)).toBe(other)
    expect(privilegedDb(null)).toBe(null)
  })

  it('writeAudit inserts through the service role for a session client, with the caller as actor', async () => {
    const inserted: unknown[] = []
    const svc = { from: (table: string) => ({ insert: async (row: unknown) => { inserted.push([table, row]); return { error: null } } }) }
    service.kind = 'x'
    Object.assign(service, svc)
    const { writeAudit } = await import('@/lib/audit-log')
    const session = markUserScopedDb({ from: () => { throw new Error('user client must not write the audit log') } })
    await writeAudit({ supabase: session as never, tenantId: 't1', actorId: 'u1', objectType: 'workflow', objectId: 'w1', action: 'update' })
    expect(inserted).toEqual([['object_audit_log', expect.objectContaining({ tenant_id: 't1', actor_id: 'u1', object_id: 'w1' })]])
  })
})
