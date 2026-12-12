/** soleOrgSlug: the workspace of a verified user with exactly one live, active membership. */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => { throw new Error('pass a db') } }))
import { soleOrgSlug } from '@/lib/providers/auth/provisioning'

function fakeDb(memberships: Array<{ tenant_id: string }>, tenants: Array<{ id: string; slug: string; deleted?: boolean }>) {
  const query = (rows: any[]) => {
    let out = rows
    const q: any = {
      select: () => q,
      eq: (col: string, val: unknown) => { if (col === 'is_active') out = out.filter((r) => r.is_active !== false); return q },
      in: (_c: string, ids: string[]) => { out = out.filter((r) => ids.includes(r.id)); return q },
      is: () => { out = out.filter((r) => !r.deleted); return q },
      limit: () => Promise.resolve({ data: out, error: null }),
    }
    return q
  }
  return { from: (table: string) => query(table === 'user_memberships' ? memberships : tenants) } as any
}

describe('soleOrgSlug', () => {
  it('one membership: its slug', async () => {
    expect(await soleOrgSlug('u', fakeDb([{ tenant_id: 't1' }], [{ id: 't1', slug: 'harbor-lane' }]))).toBe('harbor-lane')
  })
  it('several, none, or only deleted workspaces: null', async () => {
    expect(await soleOrgSlug('u', fakeDb([{ tenant_id: 't1' }, { tenant_id: 't2' }], [{ id: 't1', slug: 'a' }, { id: 't2', slug: 'b' }]))).toBeNull()
    expect(await soleOrgSlug('u', fakeDb([], []))).toBeNull()
    expect(await soleOrgSlug('u', fakeDb([{ tenant_id: 't1' }], [{ id: 't1', slug: 'a', deleted: true }]))).toBeNull()
  })
  it('two memberships, one workspace deleted: the live one', async () => {
    expect(await soleOrgSlug('u', fakeDb([{ tenant_id: 't1' }, { tenant_id: 't2' }], [{ id: 't1', slug: 'a', deleted: true }, { id: 't2', slug: 'b' }]))).toBe('b')
  })
})
