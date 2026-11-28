import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/reference-executor', () => ({ executeReference: vi.fn(async () => ({ status: 200, data: { ok: true } })) }))

import { executeReference as runReference } from '@/lib/reference-executor'
import type { ServiceContext } from '@/lib/services/context'
import * as references from '@/lib/services/references'
import { createMemorySupabase } from './fixtures/supabase-memory'

function context(supabase: ReturnType<typeof createMemorySupabase>): ServiceContext {
  return { supabase: supabase as unknown as ServiceContext['supabase'], tenantId: 'tenant-a', actorId: 'user-1', permissions: new Set(['integrations.test']), authKind: 'api_key', source: 'mcp' } as ServiceContext
}

function seed() {
  return createMemorySupabase({
    integrations: [{ id: 'int-a', tenant_id: 'tenant-a', name: 'GitHub', type: 'github', is_active: true, config: { base_url: 'https://api.github.com' } }],
    integration_references: [
      { id: 'ref-del', tenant_id: 'tenant-a', integration_id: 'int-a', name: 'GitHub: Delete Repository', request_config: { method: 'DELETE', path_template: '/repos/{{owner}}/{{repo}}', risk: 'destructive', connector_template: { key: 'delete_repo', hash: 'x' } } },
      { id: 'ref-get', tenant_id: 'tenant-a', integration_id: 'int-a', name: 'GitHub: Get Repository', request_config: { method: 'GET', path_template: '/repos/{{owner}}/{{repo}}', risk: 'read' } },
      { id: 'ref-plain', tenant_id: 'tenant-a', integration_id: 'int-a', name: 'Hand-made', request_config: { method: 'DELETE', path_template: '/x' } },
    ],
  })
}

describe('MCP confirmation for destructive references', () => {
  it('refuses a destructive reference without confirm: true', async () => {
    const ctx = context(seed())
    await expect(references.executeReference(ctx, 'ref-del', {}, { requireConfirmationForDestructive: true }))
      .rejects.toMatchObject({ status: 409, details: { code: 'confirmation_required', risk: 'destructive' } })
    expect(runReference).not.toHaveBeenCalled()
    await expect(references.executeReference(ctx, 'ref-del', {}, { requireConfirmationForDestructive: true, confirm: true })).resolves.toMatchObject({ status: 200 })
  })

  it('runs read, unclassified and non-MCP calls as before', async () => {
    const ctx = context(seed())
    await expect(references.executeReference(ctx, 'ref-get', {}, { requireConfirmationForDestructive: true })).resolves.toMatchObject({ status: 200 })
    await expect(references.executeReference(ctx, 'ref-plain', {}, { requireConfirmationForDestructive: true })).resolves.toMatchObject({ status: 200 })
    await expect(references.executeReference(ctx, 'ref-del', {})).resolves.toMatchObject({ status: 200 })
  })
})
