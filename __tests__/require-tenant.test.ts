import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null, rpc: vi.fn(), from: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: state.rpc, from: state.from }),
  getCachedUser: async () => state.user,
}))

import { requireTenant } from '@/lib/actions/require-tenant'

/** Pen test 2026-12-09 F-8: the tenant follows get_current_tenant_id(), never the raw users row. */
describe('requireTenant', () => {
  beforeEach(() => { state.user = { id: 'u1' }; state.rpc.mockReset(); state.from.mockReset() })

  it('uses get_current_tenant_id()', async () => {
    state.rpc.mockResolvedValue({ data: 't1', error: null })
    await expect(requireTenant()).resolves.toMatchObject({ tenantId: 't1' })
    expect(state.rpc).toHaveBeenCalledWith('get_current_tenant_id')
    expect(state.from).not.toHaveBeenCalled()
  })

  it('refuses a deactivated membership / suspended workspace (NULL)', async () => {
    state.rpc.mockResolvedValue({ data: null, error: null })
    await expect(requireTenant()).rejects.toThrow('No tenant')
  })

  it('refuses when signed out', async () => {
    state.user = null
    await expect(requireTenant()).rejects.toThrow('Not authenticated')
  })
})
