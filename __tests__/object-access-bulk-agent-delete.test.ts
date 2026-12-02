/**
 * Bulk agent delete (app/actions/agents bulkDeleteAgents) with object
 * grants: an agent the caller may see but not delete (a View-only grant) is
 * skipped and reported per item in `failed`; the rest are still deleted;
 * agents restricted from the caller altogether (or of another workspace)
 * count as `missing`. Without agents.delete nothing is attempted.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fakes */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ fake: null as any, queued: [] as string[], perms: ['agents.view', 'agents.delete'] as string[] }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/deletion-queue', () => ({
  enqueueDeletionJob: vi.fn(async (_db: unknown, job: { targetId: string }) => { state.queued.push(job.targetId) }),
  kickDeletionProcessor: vi.fn(),
}))
vi.mock('@/lib/services/context', async (orig) => ({
  ...(await orig<typeof import('@/lib/services/context')>()),
  fromSession: vi.fn(async () => ({ supabase: state.fake.client, db: state.fake.client, tenantId: T, actorId: ME, permissions: new Set(state.perms), authKind: 'mcp', source: 'ui' })),
}))

import { createFakeSupabase } from './helpers/fake-supabase'
import { bulkDeleteAgents } from '@/app/actions/agents'

const T = '11111111-1111-4111-8111-111111111111'
const ME = '33333333-3333-4333-8333-333333333331'
const OTHER = '33333333-3333-4333-8333-333333333332'
const OPEN_AGENT = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const VIEW_ONLY = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
const HIDDEN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const SECOND_OPEN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4'

const grant = (id: string, user: string, caps: Record<string, boolean> = {}) => ({ id: `g-${id}-${user}`, tenant_id: T, object_type: 'agent', object_id: id, user_id: user, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, ...caps })

beforeEach(() => {
  state.queued = []
  state.perms = ['agents.view', 'agents.delete']
  state.fake = createFakeSupabase({
    agents: [OPEN_AGENT, VIEW_ONLY, HIDDEN, SECOND_OPEN].map((id, i) => ({ id, tenant_id: T, name: `Agent ${i + 1}` })),
    workflows: [], user_roles: [], user_teams: [], teams: [],
    object_permissions: [grant(VIEW_ONLY, ME), grant(HIDDEN, OTHER, { can_delete: true })],
  })
})

describe('bulk agent delete with object grants', () => {
  it('skips a forbidden agent (reported per item) and deletes the rest, even after it', async () => {
    const result = await bulkDeleteAgents([OPEN_AGENT, VIEW_ONLY, HIDDEN, SECOND_OPEN])
    expect(state.queued.sort()).toEqual([OPEN_AGENT, SECOND_OPEN].sort())
    expect(result.queued).toBe(2)
    expect(result.missing).toBe(1)
    expect(result.failed).toEqual([{ id: VIEW_ONLY, error: expect.stringMatching(/restricted/) }])
    expect(JSON.stringify(result)).not.toContain(HIDDEN)
  })

  it('without agents.delete nothing is attempted', async () => {
    state.perms = ['agents.view']
    await expect(bulkDeleteAgents([OPEN_AGENT])).rejects.toMatchObject({ code: 'forbidden' })
    expect(state.queued).toEqual([])
  })
})
