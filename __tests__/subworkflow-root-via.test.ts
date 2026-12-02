/**
 * A sub-workflow keeps its chain's root started_via (security review
 * 2026-11-29 finding 6): the value is signed over the run id, so a Set
 * Variable step or a value copied from another run does not verify.
 */
import { describe, expect, it } from 'vitest'
import { initiatorFromRunVariables, initiatorVariables, rootViaOfRun, stripInitiatorVariables } from '@/lib/workflow-initiator'

process.env.WORKFLOW_SIGNING_SECRET ??= 'subworkflow-root-test-signing-secret-0123456789'

describe('root started_via of a run chain', () => {
  it('a root run records its own channel; a sub-run its parent\'s verified root', () => {
    const parent = initiatorVariables({ userId: 'u1', via: 'agent' }, 'owner', { tenantId: 't1', runId: 'run-a' })
    expect(rootViaOfRun('t1', 'run-a', parent)).toBe('agent')
    const subInitiator = initiatorFromRunVariables(parent, 'subworkflow', rootViaOfRun('t1', 'run-a', parent))
    const child = initiatorVariables(subInitiator, 'owner', { tenantId: 't1', runId: 'run-b' })
    expect(child.workflow_started_via).toBe('subworkflow')
    expect(rootViaOfRun('t1', 'run-b', child)).toBe('agent')
  })

  it('test runs are tests; an unknown parent root is "system"', () => {
    expect(rootViaOfRun('t1', 'r', initiatorVariables({ userId: 'u1', via: 'ui' }, 'o', { tenantId: 't1', runId: 'r', test: true }))).toBe('test')
    expect(rootViaOfRun('t1', 'r', initiatorVariables({ userId: 'u1', via: 'subworkflow' }, 'o', { tenantId: 't1', runId: 'r' }))).toBe('system')
  })

  it('an overwritten value, a copied signature or another workspace does not verify', () => {
    const vars = initiatorVariables({ userId: 'u1', via: 'agent' }, 'o', { tenantId: 't1', runId: 'run-a' })
    expect(rootViaOfRun('t1', 'run-a', { ...vars, workflow_root_started_via: 'ui' })).toBeNull()
    expect(rootViaOfRun('t1', 'run-other', vars)).toBeNull()
    expect(rootViaOfRun('t2', 'run-a', vars)).toBeNull()
    expect(rootViaOfRun('t1', 'run-a', { workflow_root_started_via: 'ui' })).toBeNull()
  })

  it('callers can never set the root variables', () => {
    expect(stripInitiatorVariables({ a: 1, workflow_root_started_via: 'ui', workflow_root_sig: 'x' })).toEqual({ a: 1 })
  })
})
