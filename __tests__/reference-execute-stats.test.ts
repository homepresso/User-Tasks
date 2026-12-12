/**
 * POST /api/v1/references/{id}/execute and MCP integrations_execute_reference
 * return a custom reference's row-limit stats (truncated, limit, stopped_by,
 * more_pages …) in a separate `stats` field, only when the reference has them
 * (GAPS 73): other references' responses are unchanged.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mocked executor results */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ result: {} as any }))
vi.mock('@/lib/reference-executor', () => ({ executeReference: async () => state.result }))
vi.mock('@/lib/services/object-access', async (orig) => ({ ...(await orig()), requireObjectAccess: async () => {}, canAccessObject: async () => true }))

import { executeReference, referenceReadStats } from '@/lib/services/references'
import { executeReferenceEndpoint } from '@/lib/api-schemas/integrations'
import type { ServiceContext } from '@/lib/services/context'

const db = {
  from: () => {
    const chain: any = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: { id: 'ref-1', request_config: { origin: 'custom' }, integration_id: null }, error: null }) }
    return chain
  },
}
const ctx = (): ServiceContext => ({ db, supabase: db, tenantId: 't-1', actorId: 'u-1', permissions: new Set(['integrations.test']), authKind: 'session', source: 'api' } as any)

describe('referenceReadStats', () => {
  it('picks the documented stats; drops anything else', () => {
    expect(referenceReadStats({ fetched: 1000, truncated: true, matched: 900, returned: 1000, limit: 1000, pages: 3, more_pages: true, stopped_by: 'rows', other: 'x' }))
      .toEqual({ truncated: true, limit: 1000, pages: 3, fetched: 1000, returned: 1000, matched: 900, stopped_by: 'rows', more_pages: true })
    expect(referenceReadStats({ truncated: false, returned: 5 })).toEqual({ truncated: false, returned: 5 })
    expect(referenceReadStats(undefined)).toBeNull()
    expect(referenceReadStats([1])).toBeNull()
  })
})

describe('executeReference: stats beside the data', () => {
  beforeEach(() => { state.result = {} })

  it('a custom reference that stopped at its row limit: stats with truncated / limit / stopped_by / more_pages', async () => {
    state.result = { status: 200, data: { rows: [{ id: 1 }], next_cursor: null }, shaping: { stages: {}, stats: { fetched: 50, truncated: true, returned: 50, limit: 50, pages: 1, more_pages: true, stopped_by: 'rows' } } }
    const res: any = await executeReference(ctx(), 'ref-1', {}, { readOnly: false })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ rows: [{ id: 1 }], next_cursor: null })
    expect(res.stats).toEqual({ truncated: true, limit: 50, stopped_by: 'rows', more_pages: true, pages: 1, fetched: 50, returned: 50 })
    expect(res.shaping).toBeUndefined()
    expect(executeReferenceEndpoint.response!.safeParse(res).success).toBe(true)
  })

  it('a reference without shaping stats: the response is unchanged (no stats key)', async () => {
    state.result = { status: 200, data: { ok: true }, headers: { a: 'b' } }
    const res: any = await executeReference(ctx(), 'ref-1', {})
    expect(res).toEqual({ status: 200, data: { ok: true }, headers: { a: 'b' } })
    expect('stats' in res).toBe(false)
  })
})
