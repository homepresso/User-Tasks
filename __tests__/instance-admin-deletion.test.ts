import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'

/**
 * Cloud admin 1.2.0: deleting workspaces and people. Scheduled deletion
 * suspends, restore undoes it, purge / force delete remove everything; the
 * guards (own workspace, the app's workspace, yourself, instance admins,
 * last owner, paid / legal hold) hold, and every step is audited, force
 * deletes with `forced: true`. Inventory counts are numbers, never configs.
 */

vi.mock('@/lib/admin/infrastructure', () => ({ viewerCanSeeInfrastructure: vi.fn(async () => false) }))
vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn(async () => ({ ok: true, remaining: 1, retryAfterMs: 0 })), resetRateLimit: vi.fn(async () => undefined) }))
vi.mock('@/lib/api-auth-cache', () => ({ invalidateCredentialCache: vi.fn(async () => undefined) }))
vi.mock('@/lib/invitations', () => ({ INVITATION_TTL_MS: 1, newInvitationToken: () => 'x', sendInvitationEmail: vi.fn() }))
const licensing = vi.hoisted(() => ({ listTenantEntitlements: vi.fn(async (): Promise<any[]> => []), grantTenantEntitlement: vi.fn() }))
vi.mock('@/lib/licensing/admin', () => licensing)
vi.mock('@/lib/licensing/paused-runs', () => ({ resumeLicencePausedRuns: vi.fn() }))
vi.mock('@/lib/services/instance-admin/auth-state', () => ({
  unlockAccount: vi.fn(), revokeSessions: vi.fn(async () => 1), sendPasswordReset: vi.fn(), accountStates: vi.fn(async () => new Map()),
  lockedAccounts: vi.fn(async () => []), authKind: vi.fn(async () => 'builtin'),
}))
const storage = vi.hoisted(() => {
  const objects: Record<string, string[]> = { logos: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/logo.png', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/logo.png'] }
  return {
    objects,
    provider: {
      list: vi.fn(async (bucket: string, prefix: string) => ({ objects: (objects[bucket] ?? []).filter((k) => k.startsWith(prefix)).map((key) => ({ key })), cursor: null })),
      delete: vi.fn(async (bucket: string, keys: string[]) => { objects[bucket] = (objects[bucket] ?? []).filter((k) => !keys.includes(k)) }),
    },
  }
})
vi.mock('@/lib/providers/storage', () => ({ getStorageProvider: async () => storage.provider }))
vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => { throw new Error('tests inject the service db') } }))

import { setInstanceAdminCheckForTests, setInstanceServiceDbForTests } from '@/lib/services/instance-admin/access'
import { runInstanceAction } from '@/lib/services/instance-admin'
import { resetInstanceActionsForTests } from '@/lib/services/instance-admin/actions'
import { runDueWorkspacePurges, workspaceStoragePrefixes } from '@/lib/services/instance-admin/deletion'
import { countAppWidgets, countFormParts, countWorkflowActions } from '@/lib/services/instance-admin/inventory'
import { INSTANCE_ACTION_INPUTS } from '@/lib/instance-admin/schema'
import type { ServiceContext } from '@/lib/services/context'

const ADMIN = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const MEMBER = '33333333-3333-4333-8333-333333333333'
const BOTH = '44444444-4444-4444-8444-444444444444'
const HOME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACME = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const OWNER_ROLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccc01'
const REASON = 'Customer asked to close the account (ticket 2001)'

let fake: FakeSupabase

function seed(): FakeSupabase {
  const f = createFakeSupabase({
    tenants: [
      { id: HOME, name: 'Cloud HQ', slug: 'cloud-hq', deleted_at: null, purge_detail: {} },
      { id: ACME, name: 'Acme Robotics', slug: 'acme', deleted_at: null, purge_detail: {} },
      { id: OTHER, name: 'Other Co', slug: 'other', deleted_at: null, purge_detail: {} },
    ],
    users: [
      { id: ADMIN, email: 'ops@cloud.example', display_name: 'Ops', tenant_id: HOME, current_tenant_id: HOME, deleted_at: null },
      { id: OWNER, email: 'owner@acme.example', display_name: 'Ada', tenant_id: ACME, current_tenant_id: ACME, deleted_at: null },
      { id: MEMBER, email: 'member@acme.example', display_name: 'Max', tenant_id: ACME, current_tenant_id: ACME, deleted_at: null },
      { id: BOTH, email: 'both@acme.example', display_name: 'Bo', tenant_id: ACME, current_tenant_id: ACME, deleted_at: null },
    ],
    user_memberships: [
      { id: 'm1', user_id: ADMIN, tenant_id: HOME, is_active: true },
      { id: 'm2', user_id: OWNER, tenant_id: ACME, is_active: true },
      { id: 'm3', user_id: MEMBER, tenant_id: ACME, is_active: true },
      { id: 'm4', user_id: BOTH, tenant_id: ACME, is_active: true },
      { id: 'm5', user_id: BOTH, tenant_id: OTHER, is_active: true },
    ],
    roles: [{ id: OWNER_ROLE, tenant_id: ACME, slug: 'owner', is_system: true }],
    user_roles: [{ id: 'ur1', tenant_id: ACME, user_id: OWNER, role_id: OWNER_ROLE }],
    api_keys: [{ id: 'k1', tenant_id: ACME, user_id: BOTH, is_revoked: false }],
    forms: [],
    object_audit_log: [],
    instance_admin_audit: [],
  })
  // purge_tenant_step: one step deletes the rows, the next hands back the people left, the last deletes the workspace.
  f.rpcs.purge_tenant_step = (args: any) => {
    const t = f.tables.tenants.find((r) => r.id === args.p_tenant_id)
    if (!t) return { data: { done: true, gone: true } }
    if (!t.deleted_at) return { error: { message: 'workspace_not_suspended' } }
    const people = f.tables.users.filter((u) => u.tenant_id === t.id)
    for (const u of people) {
      const other = f.tables.user_memberships.find((m) => m.user_id === u.id && m.tenant_id !== t.id && m.is_active)
      if (other) { u.tenant_id = other.tenant_id; if (u.current_tenant_id === t.id) u.current_tenant_id = other.tenant_id }
    }
    const left = f.tables.users.filter((u) => u.tenant_id === t.id)
    if (left.length) return { data: { done: false, deleted: 3, people: left.map((u) => u.id) } }
    f.tables.tenants = f.tables.tenants.filter((r) => r.id !== t.id)
    return { data: { done: true, deleted: 0 } }
  }
  f.rpcs.delete_user_account = (args: any) => {
    f.tables.users = f.tables.users.filter((u) => u.id !== args.p_user_id)
    f.tables.user_memberships = f.tables.user_memberships.filter((m) => m.user_id !== args.p_user_id)
    return { data: { mode: 'deleted' } }
  }
  return f
}

const ctx = (userId: string, tenantId = HOME): ServiceContext => ({ supabase: fake.client as never, tenantId, actorId: userId, permissions: null, authKind: 'session', source: 'ui' })
const tenant = (id: string) => fake.tables.tenants.find((t) => t.id === id)
const audits = (action: string) => fake.tables.instance_admin_audit.filter((a) => a.action === action)

beforeEach(() => {
  fake = seed()
  setInstanceServiceDbForTests(() => fake.client as never)
  setInstanceAdminCheckForTests(async (v) => v.email === 'ops@cloud.example')
  resetInstanceActionsForTests()
  licensing.listTenantEntitlements.mockResolvedValue([])
  storage.objects.logos = [`${ACME}/logo.png`, `${HOME}/logo.png`]
})

describe('scheduled workspace deletion', () => {
  it('needs the slug typed, suspends the workspace, moves members out of it and audits both trails', async () => {
    await expect(runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'acm', reason: REASON })).rejects.toMatchObject({ code: 'validation_error' })
    const r = await runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'ACME', reason: REASON })
    expect(r.outcome).toBe('ok')
    const t = tenant(ACME)!
    expect(t.deleted_at).toBeTruthy()
    expect(t.purge_status).toBe('scheduled')
    const days = (new Date(String(t.purge_after)).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(29.9)
    expect(days).toBeLessThan(30.1)
    // A member of another workspace now lands there; a member of only this one has no current workspace.
    expect(fake.tables.users.find((u) => u.id === BOTH)).toMatchObject({ tenant_id: OTHER, current_tenant_id: OTHER })
    expect(fake.tables.users.find((u) => u.id === MEMBER)!.current_tenant_id).toBeNull()
    expect(audits('schedule_workspace_deletion').at(-1)).toMatchObject({ outcome: 'ok', target_tenant_id: ACME, reason: REASON })
    expect(fake.tables.object_audit_log.some((a) => a.tenant_id === ACME && a.action === 'support.schedule_workspace_deletion')).toBe(true)
  })

  it('grace is at least 7 days', () => {
    expect(INSTANCE_ACTION_INPUTS.schedule_workspace_deletion.safeParse({ workspace_id: ACME, confirm_slug: 'acme', reason: REASON, grace_days: 3 }).success).toBe(false)
  })

  it('refuses paid or legal-hold workspaces unless the override is ticked', async () => {
    licensing.listTenantEntitlements.mockResolvedValue([{ extension_id: 'sharepoint', status: 'active', source: 'stripe', ends_at: null }])
    await expect(runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'acme', reason: REASON })).rejects.toMatchObject({ status: 409 })
    expect(tenant(ACME)!.deleted_at).toBeNull()
    const r = await runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'acme', reason: REASON, override_checks: 'true' })
    expect(r.detail).toMatchObject({ overridden: true, paid: 'sharepoint' })
  })

  it('never the workspace the app runs in; being a member of one does not protect it', async () => {
    await expect(runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: HOME, confirm_slug: 'cloud-hq', reason: REASON })).rejects.toMatchObject({ status: 403 })
    // The admin's own current / home workspace, run from the app in another workspace: allowed.
    fake.tables.user_memberships.push({ id: 'm6', user_id: ADMIN, tenant_id: OTHER, is_active: true })
    const r = await runInstanceAction(ctx(ADMIN, ACME), 'schedule_workspace_deletion', { workspace_id: HOME, confirm_slug: 'cloud-hq', reason: REASON })
    expect(r.outcome).toBe('ok')
    expect(fake.tables.users.find((u) => u.id === ADMIN)).toMatchObject({ tenant_id: OTHER, current_tenant_id: OTHER })
    await runInstanceAction(ctx(ADMIN, ACME), 'restore_workspace', { workspace_id: HOME, reason: REASON })
    await expect(runInstanceAction(ctx(ADMIN, OTHER), 'force_delete_workspace', { workspace_id: OTHER, confirm_slug: 'other', confirm: 'DELETE', acknowledge: true, reason: REASON })).rejects.toMatchObject({ status: 403 })
    expect(tenant(HOME)!.deleted_at).toBeNull()
    expect(tenant(OTHER)).toBeTruthy()
    expect(audits('force_delete_workspace').at(-1)).toMatchObject({ outcome: 'refused' })
  })

  it('restore undoes the suspension', async () => {
    await runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'acme', reason: REASON })
    const r = await runInstanceAction(ctx(ADMIN), 'restore_workspace', { workspace_id: ACME, reason: REASON })
    expect(r.outcome).toBe('ok')
    expect(tenant(ACME)).toMatchObject({ deleted_at: null, purge_after: null, purge_status: null })
  })

  it('purge now needs a scheduled workspace, then deletes files, sole members and the workspace', async () => {
    await expect(runInstanceAction(ctx(ADMIN), 'purge_workspace', { workspace_id: ACME, confirm_slug: 'acme', acknowledge: true, reason: REASON })).rejects.toMatchObject({ status: 409 })
    await runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'acme', reason: REASON })
    const r = await runInstanceAction(ctx(ADMIN), 'purge_workspace', { workspace_id: ACME, confirm_slug: 'acme', acknowledge: 'true', reason: REASON })
    expect(r.detail).toMatchObject({ done: true, people_deleted: 2, forced: false })
    expect(tenant(ACME)).toBeUndefined()
    expect(fake.tables.users.map((u) => u.id).sort()).toEqual([ADMIN, BOTH].sort())
    expect(fake.tables.users.find((u) => u.id === BOTH)!.tenant_id).toBe(OTHER)
    expect(storage.objects.logos).toEqual([`${HOME}/logo.png`])
  })

  it('the purge job purges workspaces past their grace period only', async () => {
    await runInstanceAction(ctx(ADMIN), 'schedule_workspace_deletion', { workspace_id: ACME, confirm_slug: 'acme', reason: REASON })
    expect(await runDueWorkspacePurges({ deadline: Date.now() + 30_000 })).toMatchObject({ purged: 0 })
    tenant(ACME)!.purge_after = new Date(Date.now() - 1000).toISOString()
    expect(await runDueWorkspacePurges({ deadline: Date.now() + 30_000 })).toMatchObject({ purged: 1 })
    expect(tenant(ACME)).toBeUndefined()
  })
})

describe('opened on its own (no ids): the typed slug / email finds the target', () => {
  it('force delete finds the workspace by its slug', async () => {
    const r = await runInstanceAction(ctx(ADMIN), 'force_delete_workspace', { confirm_slug: 'acme', confirm: 'DELETE', acknowledge: true, reason: REASON })
    expect(r).toMatchObject({ workspace_id: ACME })
    expect(tenant(ACME)).toBeUndefined()
  })

  it('an unknown slug is a clear 404, and the guards still hold', async () => {
    await expect(runInstanceAction(ctx(ADMIN), 'force_delete_workspace', { confirm_slug: 'nope', confirm: 'DELETE', acknowledge: true, reason: REASON })).rejects.toMatchObject({ status: 404, message: expect.stringContaining('nope') })
    await expect(runInstanceAction(ctx(ADMIN), 'force_delete_workspace', { confirm_slug: 'cloud-hq', confirm: 'DELETE', acknowledge: true, reason: REASON })).rejects.toMatchObject({ status: 403 })
  })

  it('delete finds the person by email; validation errors name the field', async () => {
    const r = await runInstanceAction(ctx(ADMIN), 'delete_user', { confirm_email: 'Member@Acme.example', reason: REASON })
    expect(r).toMatchObject({ user_id: MEMBER })
    await expect(runInstanceAction(ctx(ADMIN), 'force_delete_workspace', { confirm: 'DELETE', acknowledge: true, reason: REASON })).rejects.toMatchObject({ message: expect.stringContaining('confirm_slug') })
  })
})

describe('force delete workspace', () => {
  it('needs slug, DELETE and the acknowledgement', () => {
    const base = { workspace_id: ACME, confirm_slug: 'acme', reason: REASON }
    expect(INSTANCE_ACTION_INPUTS.force_delete_workspace.safeParse({ ...base, confirm: 'delete', acknowledge: true }).success).toBe(false)
    expect(INSTANCE_ACTION_INPUTS.force_delete_workspace.safeParse({ ...base, confirm: 'DELETE' }).success).toBe(false)
    expect(INSTANCE_ACTION_INPUTS.force_delete_workspace.safeParse({ ...base, confirm: 'DELETE', acknowledge: true }).success).toBe(true)
  })

  it('skips the grace period and the paid check, and is audited as forced', async () => {
    licensing.listTenantEntitlements.mockResolvedValue([{ extension_id: 'sharepoint', status: 'active', source: 'stripe', ends_at: null }])
    const r = await runInstanceAction(ctx(ADMIN), 'force_delete_workspace', { workspace_id: ACME, confirm_slug: 'acme', confirm: 'DELETE', acknowledge: true, reason: REASON })
    expect(r.detail).toMatchObject({ done: true, forced: true, paid: 'sharepoint' })
    expect(tenant(ACME)).toBeUndefined()
    expect(audits('force_delete_workspace').at(-1)).toMatchObject({ outcome: 'ok', target_tenant_id: ACME })
    expect((audits('force_delete_workspace').at(-1)!.detail as any).forced).toBe(true)
  })
})

describe('people', () => {
  it('remove from a workspace revokes their keys there and moves their home', async () => {
    const r = await runInstanceAction(ctx(ADMIN), 'remove_user_from_workspace', { workspace_id: ACME, user_id: BOTH, reason: REASON })
    expect(r.detail).toMatchObject({ api_keys_revoked: 1, home_moved: true })
    expect(fake.tables.user_memberships.some((m) => m.user_id === BOTH && m.tenant_id === ACME)).toBe(false)
    expect(fake.tables.users.find((u) => u.id === BOTH)).toMatchObject({ tenant_id: OTHER, current_tenant_id: OTHER })
    expect(fake.tables.api_keys[0].is_revoked).toBe(true)
  })

  it('remove refuses the last owner unless forced, and someone whose only workspace it is', async () => {
    await expect(runInstanceAction(ctx(ADMIN), 'remove_user_from_workspace', { workspace_id: ACME, user_id: OWNER, reason: REASON })).rejects.toMatchObject({ status: 409 })
    await expect(runInstanceAction(ctx(ADMIN), 'remove_user_from_workspace', { workspace_id: ACME, user_id: MEMBER, reason: REASON })).rejects.toMatchObject({ status: 409 })
  })

  it('delete needs the email typed; never yourself or an instance admin; not the last owner unless forced', async () => {
    await expect(runInstanceAction(ctx(ADMIN), 'delete_user', { user_id: MEMBER, confirm_email: 'someone@else', reason: REASON })).rejects.toMatchObject({ code: 'validation_error' })
    await expect(runInstanceAction(ctx(ADMIN), 'delete_user', { user_id: ADMIN, confirm_email: 'ops@cloud.example', reason: REASON })).rejects.toMatchObject({ status: 403 })
    await expect(runInstanceAction(ctx(ADMIN), 'force_delete_user', { user_id: ADMIN, confirm_email: 'ops@cloud.example', confirm: 'DELETE', acknowledge: true, reason: REASON })).rejects.toMatchObject({ status: 403 })
    await expect(runInstanceAction(ctx(ADMIN), 'delete_user', { user_id: OWNER, confirm_email: 'owner@acme.example', reason: REASON })).rejects.toMatchObject({ status: 409 })
    const forced = await runInstanceAction(ctx(ADMIN), 'force_delete_user', { user_id: OWNER, confirm_email: 'owner@acme.example', confirm: 'DELETE', acknowledge: true, reason: REASON })
    expect(forced.detail).toMatchObject({ forced: true, left_without_owner: 'Acme Robotics' })
    expect(fake.tables.users.some((u) => u.id === OWNER)).toBe(false)
  })

  it('delete everywhere is shown in the workspaces they belonged to', async () => {
    await runInstanceAction(ctx(ADMIN), 'delete_user', { user_id: BOTH, confirm_email: 'both@acme.example', reason: REASON })
    const rows = fake.tables.object_audit_log.filter((a) => a.action === 'support.delete_user').map((a) => a.tenant_id).sort()
    expect(rows).toEqual([ACME, OTHER].sort())
  })
})

describe('inventory counts (numbers only)', () => {
  it('counts actions without triggers, sections or End Workflow, by kind', () => {
    const nodes = [
      { type: 'task_created' }, { type: 'section_group' }, { type: 'end_workflow' },
      { type: 'condition' }, { type: 'send_email' }, { type: 'send_email' },
    ]
    const r = countWorkflowActions(nodes)
    expect(r.actions).toBe(3)
    expect(r.action_breakdown).toMatch(/\d/)
    expect(countWorkflowActions(null)).toEqual({ actions: 0, action_breakdown: '' })
  })

  it('counts form fields and pages, app widgets', () => {
    expect(countFormParts([{ key: 'a' }, { key: 'b' }], { mode: 'steps', pages: [{}, {}, {}] })).toEqual({ fields: 2, pages: 3 })
    expect(countFormParts([], null)).toEqual({ fields: 0, pages: 1 })
    expect(countAppWidgets([{ widgets: [{}, {}] }, { widgets: [{}] }, null])).toBe(3)
  })

  it('storage prefixes are the workspace’s own', () => {
    for (const p of workspaceStoragePrefixes(ACME)) expect(p.prefix).toContain(ACME)
  })
})
