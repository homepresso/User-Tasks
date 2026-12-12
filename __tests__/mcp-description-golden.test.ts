import { describe, expect, it } from 'vitest'

import { mcpDescriptionGolden } from './fixtures/mcp-description-golden'

import { buildMcpInfoPayload } from '@/lib/mcp/metadata'
import { createMcpServer } from '@/lib/mcp/server'
import { MCP_READABILITY_GUIDANCE } from '@/lib/mcp/descriptions'

describe('MCP description golden set', () => {
  const server = createMcpServer({
    tenantId: 'test-tenant',
    supabase: {},
    actingUserId: 'test-user',
    keyType: 'tenant',
    scopes: {
      workflow_ids: [],
      table_ids: [],
    },
  })

  it('keeps the curated high-value tool descriptions stable', () => {
    const payload = buildMcpInfoPayload(server)
    const toolsByName = new Map(payload.tools.map((tool) => [tool.name, tool.description]))

    for (const [toolName, expectedDescription] of Object.entries(mcpDescriptionGolden)) {
      expect(toolsByName.has(toolName), `${toolName} should exist in the MCP payload`).toBe(true)
      expect(toolsByName.get(toolName)).toBe(expectedDescription)
    }
  })

  it('the build tools carry the "readable in the designer" contract', () => {
    const payload = buildMcpInfoPayload(server)
    const desc = new Map(payload.tools.map((tool) => [tool.name, tool.description]))
    for (const name of ['workflows_create', 'workflows_update']) expect(desc.get(name), name).toContain(MCP_READABILITY_GUIDANCE.workflow)
    for (const name of ['forms_create', 'forms_update']) expect(desc.get(name), name).toContain(MCP_READABILITY_GUIDANCE.form)
    for (const name of ['apps_create', 'apps_update', 'apps_page_update', 'apps_apply_spec']) expect(desc.get(name), name).toContain(MCP_READABILITY_GUIDANCE.app)
  })
})
