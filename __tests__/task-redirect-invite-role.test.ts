/**
 * "Allow invite on redirect": redirecting a task to an unknown email sends an
 * organisation invitation. Redirecting needs only tasks.complete, and the API
 * route writes with the service role, so before this test's fix
 * `invite_role: "owner"` in POST /api/v1/tasks/{id}/action gave any assignee
 * an Owner invitation for an address of their choice (sendInvitation needs
 * team.invite, plus team.change_roles for Admin / Owner).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ user: { id: 'alice' } as { id: string } | null, perms: new Set<string>(['tasks.complete']) }))
const invite = vi.hoisted(() => vi.fn(async (p: any) => ({ created: true, invitationId: 'inv-1', email: p.email, emailSent: true })))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: vi.fn() }))
vi.mock('@/lib/email', () => ({ outboundEmailBudget: async () => ({ ok: true, retryAfterMs: 0 }), allowedWorkspaceFrom: async (_t: string, f?: string | null) => ({ ok: true, from: f || undefined }), sendEmail: vi.fn(async () => ({ success: true })) }))
vi.mock('@/lib/invitations', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/invitations')>()), ensureTenantInvitation: invite }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), getCachedUser: vi.fn(async () => state.user), createClientWithUser: vi.fn() }))
vi.mock('@/lib/permissions-server', () => ({
  getUserPermissions: vi.fn(async () => state.perms),
  requirePermission: vi.fn(async (perm: string) => { if (!state.perms.has(perm)) throw new Error(`Forbidden: ${perm}`) }),
}))
vi.mock('@/lib/api-auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api-auth')>()), validateApiKey: vi.fn() }))

import { NextRequest } from 'next/server'
import { validateApiKey, type ApiKeySuccessResult } from '@/lib/api-auth'
import { createClient } from '@/lib/supabase/server'
import { POST as taskAction } from '@/app/api/v1/tasks/[id]/action/route'
import { rerouteTask } from '@/app/actions/task-queue'
import { resolveRedirectInviteRole } from '@/lib/invitation-roles'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows and loose results */

let admin: ReturnType<typeof createMemorySupabase>

function seed(taskActions: Record<string, unknown>) {
  admin = createMemorySupabase({
    tasks: [{ id: 't1', tenant_id: 'ta', title: 'Review', status: 'todo', is_workflow_task: false, event_id: null, assignee_id: 'alice', assigner_id: 'carl', allow_reassign: true, allow_escalate: true, deleted_at: null, metadata: { task_actions: { allow_invite_on_redirect: true, ...taskActions } } }],
    users: [{ id: 'alice', tenant_id: 'ta', email: 'alice@example.test', display_name: 'Alice' }],
    user_memberships: [{ tenant_id: 'ta', user_id: 'alice', is_active: true }],
    task_assignees: [], user_teams: [], lifecycle_events: [], notifications: [], invitations: [],
  })
  vi.mocked(createClient).mockImplementation(async () => admin as any)
}

function api(permissions: string[]) {
  vi.mocked(validateApiKey).mockResolvedValue({
    success: true, tenantId: 'ta', keyId: 'key-1', keyType: 'user', createdBy: 'alice', actingUserId: 'alice',
    scopes: { workflow_ids: [], table_ids: [] }, permissions,
    supabase: admin as unknown as ApiKeySuccessResult['supabase'], authKind: 'api_key', expiresAt: null,
  } as any)
}
const post = (body: unknown) => taskAction(
  new NextRequest('https://app.test/api/v1/tasks/t1/action', { method: 'POST', headers: { authorization: 'Bearer ut_test', 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: 't1' }) },
)

beforeEach(() => { invite.mockClear(); state.perms = new Set(['tasks.complete']); state.user = { id: 'alice' } })

describe('resolveRedirectInviteRole', () => {
  const has = (...perms: string[]) => (p: string) => perms.includes(p)
  it('uses the configured role (viewer by default) for a caller without team permissions', () => {
    expect(resolveRedirectInviteRole({ has: has() })).toEqual({ ok: true, role: 'viewer' })
    expect(resolveRedirectInviteRole({ configured: 'member', has: has() })).toEqual({ ok: true, role: 'member' })
    expect(resolveRedirectInviteRole({ configured: 'member', requested: 'member', has: has() })).toEqual({ ok: true, role: 'member' })
    expect(resolveRedirectInviteRole({ configured: 'bogus', has: has() })).toEqual({ ok: true, role: 'viewer' })
  })
  it('a configured Admin / Owner falls back to viewer without team.change_roles', () => {
    expect(resolveRedirectInviteRole({ configured: 'owner', has: has('team.invite') })).toEqual({ ok: true, role: 'viewer' })
    expect(resolveRedirectInviteRole({ configured: 'admin', has: has('team.invite', 'team.change_roles') })).toEqual({ ok: true, role: 'admin' })
  })
  it('a requested role needs team.invite, and team.change_roles for Admin / Owner', () => {
    expect(resolveRedirectInviteRole({ requested: 'member', has: has() }).ok).toBe(false)
    expect(resolveRedirectInviteRole({ requested: 'owner', has: has() }).ok).toBe(false)
    expect(resolveRedirectInviteRole({ requested: 'owner', has: has('team.invite') }).ok).toBe(false)
    expect(resolveRedirectInviteRole({ requested: 'owner', configured: 'owner', has: has('team.invite') }).ok).toBe(false)
    expect(resolveRedirectInviteRole({ requested: 'manager', has: has('team.invite') })).toEqual({ ok: true, role: 'manager' })
    expect(resolveRedirectInviteRole({ requested: 'owner', has: has('team.invite', 'team.change_roles') })).toEqual({ ok: true, role: 'owner' })
    expect(resolveRedirectInviteRole({ requested: 'root', has: has('team.invite', 'team.change_roles') }).ok).toBe(false)
  })
})

describe('POST /api/v1/tasks/{id}/action redirect + invite', () => {
  it.each(['owner', 'admin', 'manager', 'member'])('tasks.complete alone cannot invite as %s', async (role) => {
    for (const mode of ['single', 'many']) {
      seed({ redirect_assignment_mode: mode })
      api(['tasks.complete'])
      const res = await post({ action: 'redirect', target_email: 'outsider@example.test', invite_role: role })
      expect(res.status).toBe(403)
      expect(invite).not.toHaveBeenCalled()
    }
  })

  it('without invite_role the configured role is used; a configured owner becomes viewer', async () => {
    seed({ invite_role: 'member' })
    api(['tasks.complete'])
    expect((await post({ action: 'redirect', target_email: 'outsider@example.test' })).status).toBe(200)
    expect(invite.mock.calls[0][0]).toMatchObject({ email: 'outsider@example.test', role: 'member', tenantId: 'ta' })

    invite.mockClear()
    seed({ invite_role: 'owner' })
    api(['tasks.complete', 'team.invite'])
    expect((await post({ action: 'redirect', target_email: 'outsider@example.test' })).status).toBe(200)
    expect(invite.mock.calls[0][0]).toMatchObject({ role: 'viewer' })
  })

  it('a role manager may pick the role', async () => {
    seed({})
    api(['tasks.complete', 'team.invite', 'team.change_roles'])
    expect((await post({ action: 'redirect', target_email: 'outsider@example.test', invite_role: 'admin' })).status).toBe(200)
    expect(invite.mock.calls[0][0]).toMatchObject({ role: 'admin' })
  })
})

describe('redirectTask server action + invite', () => {
  it('a Manager (team.invite, no team.change_roles) cannot pass inviteRole owner', async () => {
    seed({})
    state.perms = new Set(['tasks.complete', 'team.invite'])
    await expect(rerouteTask('t1', 'redirect', { targetEmail: 'outsider@example.test', inviteRole: 'owner' })).rejects.toThrow(/team\.change_roles/)
    expect(invite).not.toHaveBeenCalled()
  })
})
