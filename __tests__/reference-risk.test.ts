/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
import { describe, it, expect } from 'vitest'
import { normalizeReferenceRisk, referenceRisk, riskRequiresApproval, riskRequiresConfirmation } from '@/lib/connectors/reference-risk'
import { toolNeedsApproval } from '@/lib/agent-executor'
import { withReferenceRisks } from '@/lib/agents/prepare'
import { currentConnectorReference, templateHash } from '@/lib/connectors/reference-upgrade'
import type { AgentTool } from '@/lib/agent-tool-defs'
import type { ReferenceTemplate } from '@/lib/connectors/registry'

const template = (key: string, risk?: ReferenceTemplate['risk']): ReferenceTemplate => ({
  key, name: key, description: key, method: 'DELETE', pathTemplate: `/things/{{id}}`,
  inputs: [{ name: 'id', type: 'string', required: true, description: 'id', location: 'path' }], outputs: [], ...(risk ? { risk } : {}),
})

describe('reference risk', () => {
  it('normalizes only the three known values', () => {
    expect(normalizeReferenceRisk('read')).toBe('read')
    expect(normalizeReferenceRisk('destructive')).toBe('destructive')
    expect(normalizeReferenceRisk('DESTRUCTIVE')).toBeNull()
    expect(normalizeReferenceRisk(undefined)).toBeNull()
  })

  it('prefers the current template risk, then the stored one', () => {
    const def = { referenceTemplates: [template('delete_thing', 'destructive')] }
    expect(referenceRisk({ request_config: { connector_template: { key: 'delete_thing' }, risk: 'write' } }, def)).toBe('destructive')
    expect(referenceRisk({ request_config: { risk: 'write' } }, def)).toBe('write')
    expect(referenceRisk({ request_config: { connector_template: { key: 'gone' }, risk: 'read' } }, def)).toBe('read')
    expect(referenceRisk({ request_config: {} })).toBeNull()
    expect(referenceRisk(null)).toBeNull()
  })

  it('gates only destructive calls', () => {
    expect(riskRequiresApproval('destructive')).toBe(true)
    expect(riskRequiresApproval('write')).toBe(false)
    expect(riskRequiresConfirmation('destructive')).toBe(true)
    expect(riskRequiresConfirmation(null)).toBe(false)
  })

  it('an upgraded generated reference carries the template risk', () => {
    const old = template('delete_thing')
    const ref: { inputs: any[]; request_config: Record<string, any> } = {
      inputs: [{ name: 'id', type: 'string', required: true, location: 'path', default_value: '' }],
      request_config: { method: 'DELETE', path_template: '/things/{{id}}', body_template: '', headers: {}, connector_template: { key: 'delete_thing', hash: templateHash(old) } },
    }
    const next = { ...template('delete_thing', 'destructive'), pathTemplate: '/v2/things/{{id}}' }
    const upgraded = currentConnectorReference(ref, { referenceTemplates: [next] } as any)
    expect(upgraded.request_config.risk).toBe('destructive')
  })
})

describe('agent approvals and reference risk', () => {
  const ref = (risk?: AgentTool['risk']): AgentTool => ({ id: 't', type: 'reference', name: 'gh_delete_repo', description: '', referenceId: 'r1', ...(risk ? { risk } : {}) })

  it('a destructive reference always needs approval', () => {
    expect(toolNeedsApproval(ref('destructive'), [])).toBe(true)
    expect(toolNeedsApproval(ref('write'), [])).toBe(false)
    expect(toolNeedsApproval(ref(), [])).toBe(false)
  })

  it('"every tool" skips read references but not unknown or write ones', () => {
    expect(toolNeedsApproval(ref('read'), ['*'])).toBe(false)
    expect(toolNeedsApproval(ref('write'), ['*'])).toBe(true)
    expect(toolNeedsApproval(ref(), ['*'])).toBe(true)
    expect(toolNeedsApproval(ref('read'), ['gh_delete_repo'])).toBe(true)
  })

  it('a run re-reads the risk from the reference, ignoring the stored claim', async () => {
    const rows = [
      { id: 'r1', request_config: { risk: 'destructive' }, integration: { type: 'unknown_type' } },
      { id: 'r2', request_config: {}, integration: null },
    ]
    const filters: Record<string, unknown> = {}
    const db: any = {
      from: (table: string) => {
        expect(table).toBe('integration_references')
        const q: any = {
          select: () => q,
          eq: (k: string, v: unknown) => { filters[k] = v; return q },
          in: (k: string, v: unknown) => { filters[k] = v; return Promise.resolve({ data: rows }) },
        }
        return q
      },
    }
    const tools: AgentTool[] = [
      { id: 'a', type: 'reference', name: 'a', description: '', referenceId: 'r1', risk: 'read' },
      { id: 'b', type: 'reference', name: 'b', description: '', referenceId: 'r2', risk: 'read' },
      { id: 'c', type: 'builtin', name: 'calculate', description: '' },
    ]
    const out = await withReferenceRisks(db, 'tenant-1', tools)
    expect(filters.tenant_id).toBe('tenant-1')
    expect(out[0].risk).toBe('destructive')
    expect(out[1].risk).toBeUndefined()
    expect(out[2]).toBe(tools[2])
  })
})
