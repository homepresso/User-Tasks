import { describe, expect, it } from 'vitest'
import { buildMcpInfoPayload } from '@/lib/mcp/metadata'
import { createMcpServer } from '@/lib/mcp/server'
import { TASK_FIELD_TYPES, FIELD_TYPE_ALIASES } from '@/lib/task-field-schema'
import { richTextTextKey } from '@/lib/forms/rich-text'

const server = createMcpServer({ tenantId: 't', supabase: {}, actingUserId: 'u', keyType: 'tenant', scopes: { workflow_ids: [], table_ids: [] } })
const tools = new Map(buildMcpInfoPayload(server).tools.map((tool) => [tool.name, tool]))
const create = String(tools.get('workflows_create')?.description ?? '')

describe('workflows_create docs: User Task field types', () => {
  it('lists every field type the task field schema supports', () => {
    const listed = /visible_when \{[^}]*\}\): ((?:[a-z_]+\|)+[a-z_]+)\./.exec(create)?.[1]?.split('|') ?? []
    expect(listed.sort()).toEqual([...TASK_FIELD_TYPES].sort())
    for (const type of TASK_FIELD_TYPES) expect(create).toContain(type)
  })

  it('no longer restricts fields to text|number|date|boolean|choice', () => {
    expect(create).not.toContain('type text|number|date|boolean|choice')
  })

  it('documents rich_text settings and its plain-text copy', () => {
    expect(richTextTextKey('notes')).toBe('notes_text')
    expect(create).toContain('rich_text: { max_length')
    expect(create).toContain('toolbar: "basic"')
    expect(create).toContain('<key>_text → {{task_data.<key>_text}}')
  })

  it('documents text_list, currency, email / phone / url and the aliases', () => {
    expect(create).toContain('text_list: { style: "bulleted"|"numbered"|"plain"')
    expect(create).toContain('currency: "USD"')
    expect(create).toContain('email, phone, url')
    for (const alias of Object.keys(FIELD_TYPE_ALIASES)) expect(create).toContain(alias)
  })
})

describe('workflows_create docs: node-level options', () => {
  it('documents onError continue with the error variables, and executionMode', () => {
    expect(create).toContain('onError: "stop" (default) | "continue"')
    for (const v of ['{{has_error}}', '{{last_error}}', '{{last_error_node}}', '{{last_error_node_id}}', '{{last_error_node_type}}']) expect(create).toContain(v)
    expect(create).toContain('executionMode: "sync" (default')
  })
})
