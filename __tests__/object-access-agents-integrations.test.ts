/**
 * Object grants enforced for agents, integrations (their references and
 * connectors) and API keys (lib/services/object-access): a matrix of paths ×
 * people. A person outside an object's grants is denied (not found) and the
 * object is trimmed from lists; a person granted directly, through a role or
 * a team, and an owner / admin (Manage roles) keep access; a View grant does
 * not allow Execute / Edit / Delete; objects without grants behave as before;
 * another workspace's objects and grants never count.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake clients and MCP tool handlers */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/deletion-queue', () => ({ enqueueDeletionJob: vi.fn(async () => {}), kickDeletionProcessor: vi.fn(), processDeletionQueueBatch: vi.fn(async () => ({})) }))
vi.mock('@/lib/process-queue', () => ({ kickAgentQueueProcessor: vi.fn() }))
vi.mock('@/lib/api-auth-cache', () => ({ invalidateCredentialCache: vi.fn(async () => {}) }))
vi.mock('@/lib/reference-executor', () => ({ executeReference: vi.fn(async () => ({ status: 200, data: { ok: true }, headers: {} })) }))

import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'
import type { ServiceContext } from '@/lib/services/context'
import * as agents from '@/lib/services/agents'
import * as integrations from '@/lib/services/integrations'
import * as references from '@/lib/services/references'
import * as connectors from '@/lib/services/connectors'
import * as apiKeys from '@/lib/services/api-keys'
import { reads as agentReads } from '@/lib/services/ui-reads/agents'
import { reads as integrationReads } from '@/lib/services/ui-reads/integrations'
import { reads as settingsReads } from '@/lib/services/ui-reads/settings'
import { registerAgentTools } from '@/lib/mcp/tools/agents'
import { registerIntegrationTools } from '@/lib/mcp/tools/integrations'

const T = '10000000-0000-4000-8000-000000000001'
const OTHER = '10000000-0000-4000-8000-000000000002'
const OUT = '20000000-0000-4000-8000-000000000001'
const USR = '20000000-0000-4000-8000-000000000002'
const ROLER = '20000000-0000-4000-8000-000000000003'
const TEAMER = '20000000-0000-4000-8000-000000000004'
const VIEWER = '20000000-0000-4000-8000-000000000005'
const OWNER = '20000000-0000-4000-8000-000000000006'
const ROLE = '30000000-0000-4000-8000-000000000001'
const TEAM = '30000000-0000-4000-8000-000000000002'
const OTHER_TEAM = '30000000-0000-4000-8000-000000000003'
const A1 = '40000000-0000-4000-8000-000000000001' // restricted agent
const A2 = '40000000-0000-4000-8000-000000000002' // open agent
const AX = '40000000-0000-4000-8000-000000000003' // other workspace
const I1 = '50000000-0000-4000-8000-000000000001' // restricted integration
const I2 = '50000000-0000-4000-8000-000000000002' // open integration
const R1 = '60000000-0000-4000-8000-000000000001' // reference of I1
const R2 = '60000000-0000-4000-8000-000000000002' // reference of I2
const C1 = '61000000-0000-4000-8000-000000000001' // connector of I1
const C2 = '61000000-0000-4000-8000-000000000002' // connector of I2
const K1 = '70000000-0000-4000-8000-000000000001' // restricted key
const K2 = '70000000-0000-4000-8000-000000000002' // open key
const RUN1 = '80000000-0000-4000-8000-000000000001'
const RUN2 = '80000000-0000-4000-8000-000000000002'

const ALL = { can_view: true, can_edit: true, can_delete: true, can_execute: true }
const VIEW = { can_view: true, can_edit: false, can_delete: false, can_execute: false }

function grantsOn(type: string, objectId: string, tenant = T) {
  return [
    { id: `${type}-u-${objectId}`, tenant_id: tenant, object_type: type, object_id: objectId, user_id: USR, role_id: null, team_id: null, ...ALL },
    { id: `${type}-r-${objectId}`, tenant_id: tenant, object_type: type, object_id: objectId, user_id: null, role_id: ROLE, team_id: null, ...ALL },
    { id: `${type}-t-${objectId}`, tenant_id: tenant, object_type: type, object_id: objectId, user_id: null, role_id: null, team_id: TEAM, ...ALL },
    { id: `${type}-v-${objectId}`, tenant_id: tenant, object_type: type, object_id: objectId, user_id: VIEWER, role_id: null, team_id: null, ...VIEW },
  ]
}

let fake: FakeSupabase

function seed() {
  return createFakeSupabase({
    agents: [
      { id: A1, tenant_id: T, name: 'Payroll agent', is_active: true, version: 1, output_config: {}, tools: [] },
      { id: A2, tenant_id: T, name: 'Helpdesk agent', is_active: true, version: 1, output_config: {}, tools: [] },
      { id: AX, tenant_id: OTHER, name: 'Other workspace agent', is_active: true, version: 1, output_config: {}, tools: [] },
    ],
    agent_runs: [
      { id: RUN1, tenant_id: T, agent_id: A1, status: 'completed' },
      { id: RUN2, tenant_id: T, agent_id: A2, status: 'completed' },
    ],
    integrations: [
      { id: I1, tenant_id: T, name: 'Payroll API', type: 'rest_api', is_active: true, config: { base_url: 'https://payroll.example.com' } },
      { id: I2, tenant_id: T, name: 'Weather API', type: 'rest_api', is_active: true, config: { base_url: 'https://weather.example.com' } },
    ],
    integration_references: [
      { id: R1, tenant_id: T, integration_id: I1, name: 'List salaries', request_config: { method: 'GET' } },
      { id: R2, tenant_id: T, integration_id: I2, name: 'Forecast', request_config: { method: 'GET' } },
    ],
    tenant_connectors: [
      { id: C1, tenant_id: T, integration_id: I1, connector_key: 'stripe', display_name: 'Payroll', is_enabled: true, config: {}, credentials: {} },
      { id: C2, tenant_id: T, integration_id: I2, connector_key: 'stripe', display_name: 'Weather', is_enabled: true, config: {}, credentials: {} },
    ],
    api_keys: [
      { id: K1, tenant_id: T, name: 'Payroll export key', is_revoked: false, created_at: '2026-11-02' },
      { id: K2, tenant_id: T, name: 'Status page key', is_revoked: false, created_at: '2026-11-01' },
    ],
    object_permissions: [
      ...grantsOn('agent', A1), ...grantsOn('integration', I1), ...grantsOn('api_key', K1),
      // Another workspace naming OUT on its own agent, and on ids that collide with ours: never counts here.
      { id: 'x1', tenant_id: OTHER, object_type: 'agent', object_id: A1, user_id: OUT, role_id: null, team_id: null, ...ALL },
      { id: 'x2', tenant_id: OTHER, object_type: 'agent', object_id: AX, user_id: OUT, role_id: null, team_id: null, ...ALL },
    ],
    user_roles: [{ tenant_id: T, user_id: ROLER, role_id: ROLE }, { tenant_id: OTHER, user_id: OUT, role_id: ROLE }],
    user_teams: [{ user_id: TEAMER, team_id: TEAM }, { user_id: OUT, team_id: OTHER_TEAM }],
    teams: [{ id: TEAM, tenant_id: T }, { id: OTHER_TEAM, tenant_id: OTHER }],
  })
}

const PERMS = ['agents.view', 'agents.edit', 'agents.test', 'agents.delete', 'integrations.view', 'integrations.edit', 'integrations.test',
  'integrations.delete', 'integrations.manage_references', 'settings.manage_api_keys', 'settings.view', 'data.view']

function ctx(userId: string, over: Partial<ServiceContext> = {}): ServiceContext {
  const permissions = new Set([...PERMS, ...(userId === OWNER ? ['team.change_roles'] : [])])
  return { db: fake.client, supabase: fake.client, tenantId: T, actorId: userId, permissions, authKind: 'mcp', source: 'mcp', ...over } as ServiceContext
}

const GRANTED = [USR, ROLER, TEAMER, OWNER]
const ids = (rows: any[]) => rows.map((r) => r.id).sort()

function mcpTools(register: (server: any, ctx: any) => void, userId: string) {
  const tools: Record<string, (args: any) => Promise<any>> = {}
  register({ tool: (name: string, _d: string, _s: unknown, handler: any) => { tools[name] = handler } }, {
    tenantId: T, supabase: fake.client, actingUserId: userId, keyType: 'user',
    permissions: [...PERMS, ...(userId === OWNER ? ['team.change_roles'] : [])],
  })
  return tools
}
const body = (res: any) => { const text = res.content[0].text as string; return res.isError ? { error: text } : JSON.parse(text) }

beforeEach(() => { fake = seed() })

/* ── Agents ─────────────────────────────────────────────────────────── */

describe('agents', () => {
  it('UI list / get: outside user trimmed and denied; granted user, role, team and owner allowed', async () => {
    // UI reads rely on RLS for the workspace (the fake has none): only this workspace's rows are compared.
    const here = (rows: any[]) => ids(rows).filter((id) => id !== AX)
    expect(here(await agentReads['agents.list'].run(ctx(OUT) as any, undefined as any))).toEqual([A2])
    expect(await agentReads['agents.get'].run(ctx(OUT) as any, { id: A1 })).toBeNull()
    expect(await agentReads['agents.runs'].run(ctx(OUT) as any, { agentId: A1, page: 0 })).toEqual({ rows: [], total: 0 })
    for (const who of GRANTED) {
      expect(here(await agentReads['agents.list'].run(ctx(who) as any, undefined as any)), who).toEqual([A1, A2])
      expect((await agentReads['agents.get'].run(ctx(who) as any, { id: A1 }))?.id, who).toBe(A1)
    }
  })

  it('MCP agents_list / agents_get / agents_runs_list (the Agent uses these with the person\'s permissions)', async () => {
    const out = mcpTools(registerAgentTools, OUT)
    expect(body(await out.agents_list({})).agents.map((a: any) => a.id)).toEqual([A2])
    expect(body(await out.agents_get({ agent_id: A1 })).error).toMatch(/not found/)
    expect(body(await out.agents_runs_list({})).runs.map((r: any) => r.id)).toEqual([RUN2])
    for (const who of GRANTED) {
      const t = mcpTools(registerAgentTools, who)
      expect(body(await t.agents_list({})).agents.map((a: any) => a.id).sort(), who).toEqual([A1, A2])
      expect(body(await t.agents_get({ agent_id: A1 })).id, who).toBe(A1)
    }
  })

  it('run (execute): outside user not found, View-only forbidden, granted allowed; open agent unchanged', async () => {
    await expect(agents.enqueueAgentRun(ctx(OUT), A1, { message: 'hi' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(agents.enqueueAgentRun(ctx(VIEWER), A1, { message: 'hi' })).rejects.toMatchObject({ code: 'forbidden' })
    for (const who of GRANTED) await expect(agents.enqueueAgentRun(ctx(who), A1, { message: 'hi' }), who).resolves.toMatchObject({ queued: true })
    await expect(agents.enqueueAgentRun(ctx(OUT), A2, { message: 'hi' })).resolves.toMatchObject({ queued: true })
    const mcp = mcpTools(registerAgentTools, OUT)
    expect(body(await mcp.agents_execute({ agent_id: A1, message: 'hi' })).error).toMatch(/not found/)
  })

  it('edit / delete / versions / runs: outside user denied; owner allowed', async () => {
    await expect(agents.updateAgent(ctx(OUT), A1, { name: 'x' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(agents.updateAgent(ctx(VIEWER), A1, { name: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(agents.deleteAgent(ctx(OUT), A1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(agents.deleteAgent(ctx(VIEWER), A1)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(agents.listAgentVersions(ctx(OUT), A1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(agents.getAgentRun(ctx(OUT), RUN1)).rejects.toMatchObject({ code: 'not_found' })
    expect((await agents.listAgentRuns(ctx(OUT))).runs.map((r: any) => r.id)).toEqual([RUN2])
    expect((await agents.listAgentRuns(ctx(USR))).runs.map((r: any) => r.id).sort()).toEqual([RUN1, RUN2])
    await expect(agents.updateAgent(ctx(OWNER), A1, { name: 'Payroll agent v2' })).resolves.toMatchObject({ name: 'Payroll agent v2' })
    await expect(agents.deleteAgent(ctx(USR), A1)).resolves.toMatchObject({ deleted: true })
  })

  it('binding a restricted integration to an agent needs a grant on it', async () => {
    await expect(agents.updateAgent(ctx(OUT), A2, { integration_id: I1 })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(agents.updateAgent(ctx(USR), A2, { integration_id: I1 })).resolves.toMatchObject({ integration_id: I1 })
  })

  it('another workspace: its agent is not found and its grants do not count', async () => {
    await expect(agents.enqueueAgentRun(ctx(OUT), AX, { message: 'hi' })).rejects.toMatchObject({ code: 'not_found' })
    // OUT holds a grant on A1 in OTHER, a role and a team there: still not here.
    await expect(agents.enqueueAgentRun(ctx(OUT), A1, { message: 'hi' })).rejects.toMatchObject({ code: 'not_found' })
  })
})

/* ── Integrations, references, connectors ───────────────────────────── */

describe('integrations', () => {
  it('list / get (service, UI, MCP): outside user trimmed and denied; granted allowed', async () => {
    expect((await integrations.listIntegrations(ctx(OUT), {}, { limit: null, offset: 0 })).integrations.map((i: any) => i.id)).toEqual([I2])
    await expect(integrations.getIntegration(ctx(OUT), I1)).rejects.toMatchObject({ code: 'not_found' })
    expect(ids(await integrationReads['integrations.list'].run(ctx(OUT) as any, undefined as any))).toEqual([I2])
    expect(await integrationReads['integrations.get'].run(ctx(OUT) as any, { id: I1 })).toBeNull()
    const out = mcpTools(registerIntegrationTools, OUT)
    expect(body(await out.integrations_list({})).integrations.map((i: any) => i.id)).toEqual([I2])
    expect(body(await out.integrations_get({ integration_id: I1 })).error).toMatch(/not found/)
    for (const who of GRANTED) {
      expect((await integrations.listIntegrations(ctx(who), {}, { limit: null, offset: 0 })).integrations.map((i: any) => i.id).sort(), who).toEqual([I1, I2])
      await expect(integrations.getIntegration(ctx(who), I1), who).resolves.toMatchObject({ id: I1 })
    }
  })

  it('test / edit / delete: View-only is not enough; outside user not found', async () => {
    await expect(integrations.testIntegration(ctx(OUT), I1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(integrations.testIntegration(ctx(VIEWER), I1)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(integrations.updateIntegration(ctx(VIEWER), I1, { name: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(integrations.deleteIntegration(ctx(OUT), I1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(integrations.updateIntegration(ctx(TEAMER), I1, { name: 'Payroll API v2' })).resolves.toMatchObject({ id: I1 })
  })

  it('references follow their integration: list trims, get / execute deny; MCP integrations_execute_reference', async () => {
    expect((await references.listReferences(ctx(OUT), {}, { limit: null, offset: 0 })).references.map((r: any) => r.id)).toEqual([R2])
    await expect(references.getReference(ctx(OUT), R1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(references.executeReference(ctx(VIEWER), R1, {})).rejects.toMatchObject({ code: 'forbidden' })
    expect(ids(await integrationReads['integrations.references'].run(ctx(OUT) as any, undefined as any))).toEqual([R2])
    const out = mcpTools(registerIntegrationTools, OUT)
    expect(body(await out.integrations_execute_reference({ reference_id: R1 })).error).toMatch(/not found/)
    expect(body(await out.integrations_execute_reference({ reference_id: R2 })).status).toBe(200)
    for (const who of GRANTED) {
      const t = mcpTools(registerIntegrationTools, who)
      expect(body(await t.integrations_execute_reference({ reference_id: R1 })).status, who).toBe(200)
    }
  })

  it('reference edits need the integration\'s Edit grant; bulk deletes skip the rest', async () => {
    await expect(references.updateReference(ctx(VIEWER), R1, { name: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(references.deleteReference(ctx(OUT), R1)).rejects.toMatchObject({ code: 'not_found' })
    expect(await references.bulkDeleteReferences(ctx(OUT), [R1, R2])).toEqual({ deleted: 1, ids: [R2] })
    expect(fake.tables.integration_references.map((r) => r.id)).toEqual([R1])
  })

  it('connectors follow their backing integration', async () => {
    expect((await connectors.listConnectors(ctx(OUT), {}, { limit: null, offset: 0 })).connectors.map((c: any) => c.id)).toEqual([C2])
    expect(ids(await integrationReads['integrations.connectors'].run(ctx(OUT) as any, undefined as any))).toEqual([C2])
    await expect(connectors.getConnector(ctx(OUT), C1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(connectors.deleteConnector(ctx(VIEWER), C1)).rejects.toMatchObject({ code: 'forbidden' })
    expect((await connectors.listConnectors(ctx(USR), {}, { limit: null, offset: 0 })).connectors.map((c: any) => c.id).sort()).toEqual([C1, C2])
  })
})

/* ── API keys ───────────────────────────────────────────────────────── */

describe('API keys', () => {
  it('list (service, settings page): keys with grants are trimmed for people outside them', async () => {
    expect((await apiKeys.listApiKeys(ctx(OUT), {}, { limit: null, offset: 0 })).api_keys.map((k: any) => k.id)).toEqual([K2])
    expect(ids((await settingsReads['settings.apiKeysPage'].run(ctx(OUT) as any, undefined as any)).apiKeys)).toEqual([K2])
    for (const who of GRANTED) {
      expect((await apiKeys.listApiKeys(ctx(who), {}, { limit: null, offset: 0 })).api_keys.map((k: any) => k.id).sort(), who).toEqual([K1, K2])
    }
  })

  it('revoke / delete need the Delete grant; bulk delete skips restricted keys', async () => {
    await expect(apiKeys.revokeApiKey(ctx(OUT), K1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(apiKeys.revokeApiKey(ctx(VIEWER), K1)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(apiKeys.deleteApiKey(ctx(VIEWER), K1)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(apiKeys.revokeApiKey(ctx(ROLER), K1)).resolves.toMatchObject({ revoked: true })
    await expect(apiKeys.revokeApiKey(ctx(OUT), K2)).resolves.toMatchObject({ revoked: true })
    await apiKeys.deleteApiKeys(ctx(OUT), [K1, K2])
    expect(fake.tables.api_keys.map((k) => k.id)).toEqual([K1])
  })
})
