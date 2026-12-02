/**
 * POST /api/references/execute, trusted processor path (the processor
 * secret verified; tenant_id / acting_user_id come from the body): object
 * grants on the reference's integration apply to acting_user_id like the
 * session path's grant — a restricted integration runs only when that
 * person may Execute it (or holds Manage roles); with no acting person
 * nobody vouches and it is refused. Refusals answer 404 (existence not
 * revealed) and nothing is executed. Unrestricted integrations run as
 * before.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fakes */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ executed: 0, client: null as unknown }))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}), getCachedUser: async () => null }))
vi.mock('@/lib/permissions-server', () => ({ getUserPermissions: async () => new Set() }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => state.client, isAuthorizedServiceCall: () => true }))
vi.mock('@/lib/reference-executor', () => ({ executeReference: async () => { state.executed++; return { success: true, data: {} } } }))

import { createFakeSupabase } from './helpers/fake-supabase'
import { POST } from '@/app/api/references/execute/route'

const T = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const ADMIN_ROLE = '66666666-6666-4666-8666-666666666666'
const BANK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const OPEN_INT = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2'
const BANK_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const OPEN_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2'

function seed(grantCaps: Record<string, boolean> = { can_execute: true }) {
  state.client = createFakeSupabase({
    integration_references: [
      { id: BANK_REF, tenant_id: T, integration_id: BANK },
      { id: OPEN_REF, tenant_id: T, integration_id: OPEN_INT },
    ],
    user_memberships: [OUTSIDER, GRANTED, ADMIN].map((u) => ({ tenant_id: T, user_id: u, is_active: true })),
    user_roles: [{ tenant_id: T, user_id: ADMIN, role_id: ADMIN_ROLE, role: { permissions: ['team.change_roles'] } }],
    user_teams: [], teams: [],
    object_permissions: [{ tenant_id: T, object_type: 'integration', object_id: BANK, user_id: GRANTED, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, ...grantCaps }],
  }).client
}

const call = (referenceId: string, actingUserId?: string) => POST(new Request('http://localhost/api/references/execute', {
  method: 'POST',
  body: JSON.stringify({ referenceId, inputs: {}, tenant_id: T, ...(actingUserId ? { acting_user_id: actingUserId } : {}) }),
}) as any)

describe('/api/references/execute processor path: object grants', () => {
  beforeEach(() => { state.executed = 0; seed() })

  it('refuses (404, nothing runs) for an acting person outside the grants, and with no acting person', async () => {
    expect((await call(BANK_REF, OUTSIDER)).status).toBe(404)
    expect((await call(BANK_REF)).status).toBe(404)
    expect(state.executed).toBe(0)
  })

  it('refuses a View-only grant (Execute is needed)', async () => {
    seed({ can_execute: false })
    expect((await call(BANK_REF, GRANTED)).status).toBe(404)
    expect(state.executed).toBe(0)
  })

  it('runs for a person granted Execute and for an owner / admin', async () => {
    expect((await call(BANK_REF, GRANTED)).status).toBe(200)
    expect((await call(BANK_REF, ADMIN)).status).toBe(200)
    expect(state.executed).toBe(2)
  })

  it('an unrestricted integration runs as before (with or without an acting person)', async () => {
    expect((await call(OPEN_REF)).status).toBe(200)
    expect((await call(OPEN_REF, OUTSIDER)).status).toBe(200)
    expect(state.executed).toBe(2)
  })
})
