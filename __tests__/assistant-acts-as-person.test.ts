/**
 * F1 — the Agent acts strictly as the signed-in person.
 *
 *  - Its tool context is a "session on behalf of the person"
 *    (ServiceContext.onBehalfOfSession): per-item Edit grants count as they
 *    do in the app, so a grant-only editor gets build help on THEIR item
 *    (and nothing else); API keys / OAuth tokens still don't get grants.
 *  - The MCP gate's per-object path (lib/mcp/authz OBJECT_GRANT_TOOLS): an
 *    Edit grant (through the Agent) or an app's editors open the item's
 *    write tools; the role permission is still needed for everything else.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import { allowedDesignerToolNames, designerTools, personMcpContext } from '@/lib/assistants/tools/designer'
import { createMcpServer, type McpContext } from '@/lib/mcp/server'
import { checkToolObjectGrant, TOOL_PERMISSIONS } from '@/lib/mcp/authz'
import { actsAsSignedInPerson, fromMcpContext } from '@/lib/services/context'
import { canDesignObject, designGrantKinds } from '@/lib/services/design-access'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = 'tenant-a'
const ME = '0a000000-0000-4000-8000-000000000001'
const WF = '0f000000-0000-4000-8000-000000000001'
const WF2 = '0f000000-0000-4000-8000-000000000002'
const FORM = '0e000000-0000-4000-8000-000000000001'
const APP = '0d000000-0000-4000-8000-000000000001'
const APP2 = '0d000000-0000-4000-8000-000000000002'
const STAMP = '2026-11-20T10:00:00.000Z'

function seed(extra: Record<string, any[]> = {}) {
  return createMemorySupabase({
    object_permissions: [{ id: 'g1', tenant_id: T, object_type: 'workflow', object_id: WF, user_id: ME, role_id: null, team_id: null, can_view: true, can_edit: true, can_delete: false, can_execute: false }],
    user_roles: [], user_teams: [], teams: [],
    app_editors: [{ id: 'e1', tenant_id: T, app_id: APP, user_id: ME }],
    app_audience: [],
    apps: [
      { id: APP, tenant_id: T, slug: 'mine', name: 'Mine', menu: [], settings: {}, created_by: ME, created_at: STAMP, updated_at: STAMP },
      { id: APP2, tenant_id: T, slug: 'other', name: 'Other', menu: [], settings: {}, created_by: 'x', created_at: STAMP, updated_at: STAMP },
    ],
    app_pages: [],
    users: [{ id: ME, team_id: null, display_name: 'Grace', email: 'grace@example.com' }],
    workflows: [
      { id: WF, tenant_id: T, name: 'Granted', created_by: 'x', trigger_type: 'manual', trigger_config: {}, nodes: [], edges: [], is_active: false },
      { id: WF2, tenant_id: T, name: 'Not granted', created_by: 'x', trigger_type: 'manual', trigger_config: {}, nodes: [], edges: [], is_active: false },
    ],
    ...extra,
  }, { uuids: true })
}

let db: ReturnType<typeof seed>
beforeEach(() => { db = seed() })

/** A person with view permissions only, who holds an Edit grant on one workflow and edits one app. */
const VIEWER = ['workflows.view', 'forms.view', 'apps.view', 'tasks.view_own']

const agentCtx = (perms = VIEWER): McpContext => personMcpContext({ tenantId: T, userId: ME, permissions: new Set(perms), serviceDb: db })
const userKeyCtx = (perms = VIEWER): McpContext => ({ tenantId: T, supabase: db, actingUserId: ME, keyType: 'user', permissions: perms, scopes: { workflow_ids: [], table_ids: [] } })

describe('the Agent context is a session on behalf of the person', () => {
  it('fromMcpContext marks the Agent context (only) as on behalf of the signed-in person', () => {
    expect(fromMcpContext(agentCtx()).onBehalfOfSession).toBe(true)
    expect(actsAsSignedInPerson(fromMcpContext(agentCtx()))).toBe(true)
    // A user API key / OAuth token acting as the same person is not a session.
    expect(fromMcpContext(userKeyCtx()).onBehalfOfSession).toBeUndefined()
    expect(actsAsSignedInPerson(fromMcpContext(userKeyCtx()))).toBe(false)
    // It never turns the context into an RLS session (services keep their filters).
    expect(fromMcpContext(agentCtx()).authKind).toBe('mcp')
  })

  it('an Edit grant counts through the Agent (that workflow only), never for an API key', async () => {
    expect(await canDesignObject(fromMcpContext(agentCtx()), 'workflow', WF)).toBe(true)
    expect(await canDesignObject(fromMcpContext(agentCtx()), 'workflow', WF2)).toBe(false)
    expect(await canDesignObject(fromMcpContext(userKeyCtx()), 'workflow', WF)).toBe(false)
  })

  it('designGrantKinds: the kinds the person edits through a grant alone', async () => {
    expect([...await designGrantKinds(db, T, ME)].sort()).toEqual(['app', 'workflow'])
    expect([...await designGrantKinds(seed({ object_permissions: [], app_editors: [] }), T, ME)]).toEqual([])
  })
})

describe('grant-only editors get build help on their own items', () => {
  it('offers workflows_update (and the app draft tools) only with the grant', () => {
    const none = allowedDesignerToolNames(new Set(VIEWER))
    expect(none).not.toContain('workflows_update')
    expect(none).not.toContain('apps_apply_spec')
    const granted = allowedDesignerToolNames(new Set(VIEWER), new Set(['workflow', 'app'] as const))
    expect(granted).toContain('workflows_update')
    expect(granted).toEqual(expect.arrayContaining(['apps_apply_spec', 'apps_publish', 'apps_draft_discard', 'apps_version_restore']))
    // Never creating, publishing workflows, or forms without a form grant.
    for (const n of ['workflows_create', 'forms_update', 'forms_create', 'forms_publish', 'apps_access_grant']) expect(granted).not.toContain(n)
    const tools = designerTools({ server: createMcpServer(agentCtx()), permissions: new Set(VIEWER), grants: new Set(['workflow']), allTools: true })
    expect(tools.find((t) => t.name === 'workflows_update')?.mode).toBe('write')
  })

  it('the MCP gate opens the write for the granted workflow only, and only through the Agent', async () => {
    expect(await checkToolObjectGrant(agentCtx(), 'workflows_update', { workflow_id: WF })).toBe(true)
    expect(await checkToolObjectGrant(agentCtx(), 'workflows_update', { workflow_id: WF2 })).toBe(false)
    expect(await checkToolObjectGrant(userKeyCtx(), 'workflows_update', { workflow_id: WF })).toBe(false)
    // Not a tool in the map (create needs the role).
    expect(await checkToolObjectGrant(agentCtx(), 'workflows_create', { workflow_id: WF })).toBe(false)
  })

  it('a grant-only editor saves their granted workflow through the Agent; another workflow is refused at the gate', async () => {
    const server = createMcpServer(agentCtx())
    const handler = server.getHandler('workflows_update')!
    const ok = await handler({ workflow_id: WF, description: 'Edited by the Agent' })
    expect(ok.isError).toBeFalsy()
    expect(db.tables.workflows.find((w: any) => w.id === WF)?.description).toBe('Edited by the Agent')
    const refused = await handler({ workflow_id: WF2, description: 'x' })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toMatch(/workflows\.edit/)
    expect(db.tables.workflows.find((w: any) => w.id === WF2)?.description).toBeUndefined()
  })
})

describe('app writes need Build apps or being the app\'s editor', () => {
  it('every app design write maps to apps.manage (using an app stays apps.view)', () => {
    for (const t of ['apps_update', 'apps_page_create', 'apps_page_update', 'apps_page_delete', 'apps_pages_reorder', 'apps_apply_spec', 'apps_publish', 'apps_draft_discard', 'apps_version_restore']) {
      expect(TOOL_PERMISSIONS[t]).toBe('apps.manage')
    }
    expect(TOOL_PERMISSIONS.apps_run_rule_action).toBe('apps.view')
  })

  it('an editor of the app passes the gate for that app (any user credential); not for another app or a new one', async () => {
    expect(await checkToolObjectGrant(agentCtx(), 'apps_publish', { app_id: APP })).toBe(true)
    expect(await checkToolObjectGrant(userKeyCtx(), 'apps_update', { app_id: APP })).toBe(true)
    expect(await checkToolObjectGrant(agentCtx(), 'apps_publish', { app_id: APP2 })).toBe(false)
    expect(await checkToolObjectGrant(agentCtx(), 'apps_apply_spec', { app: { name: 'New' } })).toBe(false)
    const tenantKey: McpContext = { tenantId: T, supabase: db, keyType: 'tenant', permissions: VIEWER }
    expect(await checkToolObjectGrant(tenantKey, 'apps_update', { app_id: APP })).toBe(false)
  })
})
