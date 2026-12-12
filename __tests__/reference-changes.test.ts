import { describe, expect, it } from 'vitest'
import { referenceChangesData } from '@/lib/integrations/reference-changes'
import { withRunVariable } from '@/lib/services/app-widgets'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake query */

describe('referenceChangesData', () => {
  it('connector risk write / destructive, custom write kinds; reads and unknown are not', () => {
    expect(referenceChangesData({ request_config: { risk: 'destructive' } })).toBe('destructive')
    expect(referenceChangesData({ request_config: { risk: 'write' } })).toBe('write')
    expect(referenceChangesData({ request_config: { origin: 'custom', custom: { kind: 'update' } } })).toBe('write')
    expect(referenceChangesData({ request_config: { risk: 'read' } })).toBeNull()
    expect(referenceChangesData({ request_config: {} })).toBeNull()
    expect(referenceChangesData(null)).toBeNull()
  })
})

describe('run-variable history filter', () => {
  it('is a plain containment filter on workflow_runs.variables (works without the GIN index, which only speeds it up)', () => {
    const calls: unknown[][] = []
    const q: any = { contains: (...a: unknown[]) => { calls.push(a); return q } }
    withRunVariable(q, 'ticket_id', 'T-1')
    expect(calls).toEqual([['variables', { ticket_id: 'T-1' }]])
  })
})
