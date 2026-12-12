import { describe, expect, it } from 'vitest'
import { deployerContext, deployMissingPermissions } from '@/lib/github-sync/deploy'
import { createEmptyAssetIdMaps } from '@/lib/portability/id-maps'
import type { ServiceContext } from '@/lib/services/context'

/**
 * GitHub-sync deploy as the deployer (pen test 2026-12-09 F-7): the import
 * used `permissions: null`, so anyone with sync.deploy could write roles,
 * MCP servers and log destinations. Now the deployer's live permissions
 * (capped by the starting credential) and config_apply's per-section checks.
 */
const TENANT = 't-1'
const fakeDb = (actor: { member: boolean; permissions?: string[] } | null, calls: unknown[] = []) => ({
  rpc: async (name: string, args: unknown) => { calls.push({ name, args }); return { data: actor, error: null } },
}) as any

const ctxWith = (permissions: string[]) => ({ tenantId: TENANT, permissions: new Set(permissions) }) as unknown as ServiceContext

describe('deployerContext', () => {
  it('uses the deployer\'s live permissions, capped by the credential ceiling', async () => {
    const calls: any[] = []
    const ctx = await deployerContext(fakeDb({ member: true, permissions: ['sync.deploy', 'workflows.view', 'workflows.edit', 'team.change_roles'] }, calls), {
      tenant_id: TENANT, created_by: 'u-1', source: { permission_ceiling: ['sync.deploy', 'workflows.view', 'workflows.edit'] },
    })
    expect(calls[0]).toEqual({ name: 'user_jobs_actor', args: { p_user: 'u-1', p_tenant: TENANT } })
    expect([...(ctx.permissions as Set<string>)].sort()).toEqual(['sync.deploy', 'workflows.edit', 'workflows.view'])
    expect(ctx.actorId).toBe('u-1')
  })

  it('refuses a former member, and a deployment with nobody to act as', async () => {
    await expect(deployerContext(fakeDb({ member: false }), { tenant_id: TENANT, created_by: 'u-1', source: {} })).rejects.toThrow(/no longer a member/)
    await expect(deployerContext(fakeDb(null), { tenant_id: TENANT, created_by: null, source: {} })).rejects.toThrow(/no person or credential/)
    const keyOnly = await deployerContext(fakeDb(null), { tenant_id: TENANT, created_by: null, source: { permission_ceiling: ['sync.deploy'] } })
    expect([...(keyOnly.permissions as Set<string>)]).toEqual(['sync.deploy'])
  })
})

describe('deployMissingPermissions', () => {
  const manifest = {
    format_version: 3,
    workflows: [{ id: 'wf-new' }, { id: 'wf-old' }],
    roles: [{ id: 'role-1', name: 'Admin', permissions: ['*'] }],
    mcp_servers: [{ id: 'mcp-1' }],
    log_destinations: [{ id: 'ld-1' }],
  }

  it('a deployer without role / settings permissions is refused those sections', () => {
    const seed = createEmptyAssetIdMaps()
    seed.workflow['wf-old'] = 'local-wf'
    const missing = deployMissingPermissions(ctxWith(['sync.deploy', 'workflows.view', 'workflows.create', 'workflows.edit']), manifest, seed)
    expect(missing.map((m) => m.section).sort()).toEqual(['log_destinations', 'log_destinations', 'mcp_servers', 'mcp_servers', 'roles', 'roles'].sort())
    expect(missing).toContainEqual({ section: 'roles', permission: 'team.change_roles' })
  })

  it('create vs edit follows the asset map; full rights pass', () => {
    const seed = createEmptyAssetIdMaps()
    seed.workflow['wf-old'] = 'local-wf'
    const onlyEdit = deployMissingPermissions(ctxWith(['sync.deploy', 'workflows.view', 'workflows.edit']), { workflows: [{ id: 'wf-old' }] }, seed)
    expect(onlyEdit).toEqual([])
    const needsCreate = deployMissingPermissions(ctxWith(['sync.deploy', 'workflows.view', 'workflows.edit']), { workflows: [{ id: 'wf-new' }] }, seed)
    expect(needsCreate).toEqual([{ section: 'workflows', permission: 'workflows.create' }])
    const all = deployMissingPermissions(ctxWith(['sync.deploy', 'workflows.view', 'workflows.create', 'workflows.edit', 'team.view_members', 'team.change_roles', 'settings.view', 'settings.edit', 'observability.view']), manifest, seed)
    expect(all).toEqual([])
  })

  it('needs sync.deploy itself and refuses unknown sections', () => {
    const missing = deployMissingPermissions(ctxWith([]), { surprise: [{ id: 'x' }] }, createEmptyAssetIdMaps())
    expect(missing).toContainEqual({ section: 'github_sync', permission: 'sync.deploy' })
    expect(missing).toContainEqual({ section: 'surprise', permission: 'unknown section' })
  })
})
