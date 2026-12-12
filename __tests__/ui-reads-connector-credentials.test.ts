/**
 * integrations.connectors for a signed-in person (pen test F-2 follow-up,
 * migration 20270216100000): the person's client never selects
 * tenant_connectors.credentials (end users aren't granted the column); the
 * read loads them with the service role for the rows the person may see, in
 * their workspace only, and returns them masked. With no visible rows the
 * service role isn't touched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemorySupabase } from './fixtures/supabase-memory'
import type { ServiceContext } from '@/lib/services/context'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

const service = vi.hoisted(() => ({ db: null as any, created: 0 }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => { service.created++; return service.db } }))

import { runUiRead } from '@/lib/services/ui-reads'

const ROW = { id: 'c1', tenant_id: 'tenant-a', connector_key: 'github', display_name: 'GitHub', integration_id: null, config: { api_key: 'cfg-secret-123456' }, is_enabled: true, created_at: '2026-10-01' }

function ctx(db: any): ServiceContext {
  return { db, supabase: db, tenantId: 'tenant-a', actorId: 'user-1', permissions: new Set(['integrations.view']), authKind: 'session', source: 'ui' }
}

beforeEach(() => { service.created = 0 })

describe('integrations.connectors credentials', () => {
  it('loads credentials with the service role for visible rows of this workspace and masks them', async () => {
    const user = createMemorySupabase({ tenant_connectors: [ROW] })
    service.db = createMemorySupabase({ tenant_connectors: [
      { ...ROW, credentials: { token: 'ghp_SECRETSECRETSECRET' } },
      { id: 'c1', tenant_id: 'tenant-b', credentials: { token: 'OTHER-TENANT-SECRET' } },
    ] })
    const res = await runUiRead(ctx(user), { name: 'integrations.connectors', args: undefined })
    expect(res).toMatchObject({ ok: true })
    const text = JSON.stringify((res as any).data)
    expect(text).not.toContain('ghp_SECRETSECRETSECRET')
    expect(text).not.toContain('OTHER-TENANT-SECRET')
    expect(text).not.toContain('cfg-secret-123456')
    expect((res as any).data[0].credentials).toHaveProperty('token')
    expect(service.created).toBe(1)
  })

  it('touches no service client when the person sees no connectors', async () => {
    const res = await runUiRead(ctx(createMemorySupabase({ tenant_connectors: [] })), { name: 'integrations.connectors', args: undefined })
    expect(res).toMatchObject({ ok: true, data: [] })
    expect(service.created).toBe(0)
  })
})
