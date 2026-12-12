/**
 * Small edits to a workflow draft (lib/workflow-patch): the layout tool
 * (the designer's Tidy, named moves, sections, swimlanes) changes nothing
 * but positions and groups; the patch ops edit steps and connections by id.
 */
import { describe, expect, it } from 'vitest'
import { applyWorkflowLayout, applyWorkflowPatch, WorkflowPatchError } from '@/lib/workflow-patch'
import { LAYOUT, tidyWorkflow } from '@/lib/workflow-layout'
import { nodeBox } from '@/lib/workflow-edge-routing'

/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures */

import { bigWorkflow } from './helpers/big-workflow'

const without = (node: any, ...keys: string[]) => { const out = { ...node }; for (const k of keys) delete out[k]; return out }

describe('workflows_layout: mode auto (the designer\'s Tidy)', () => {
  it('lays out a 46-node workflow with the same engine as the canvas and changes nothing but positions and section boxes', () => {
    const draft = bigWorkflow()
    expect(draft.nodes).toHaveLength(46)
    const snapshot = structuredClone(draft)
    const r = applyWorkflowLayout(draft, { mode: 'auto' })
    // Identical to the Tidy button.
    const tidy = tidyWorkflow({ nodes: snapshot.nodes, edges: snapshot.edges, swimlanes: snapshot.swimlanes })
    expect(r.nodes).toEqual(tidy.nodes)
    expect(r.swimlanes).toEqual(tidy.swimlanes)
    // Everything but position (and a section's box) is byte-identical; order kept; input untouched.
    expect(draft).toEqual(snapshot)
    expect(r.nodes.map((x) => x.id)).toEqual(snapshot.nodes.map((x) => x.id))
    r.nodes.forEach((node, i) => {
      const before = snapshot.nodes[i]
      if (node.type === 'section_group') {
        expect(without(node, 'position', 'config')).toEqual(without(before, 'position', 'config'))
        expect(without(node.config, 'width', 'height')).toEqual(without(before.config, 'width', 'height'))
      } else {
        expect(JSON.stringify(without(node, 'position'))).toBe(JSON.stringify(without(before, 'position')))
      }
      expect(node.position.x % LAYOUT.GRID).toBe(0)
    })
    expect(r.summary.mode).toBe('auto')
    expect(r.summary.nodes).toBe(45)
    expect(r.summary.moved).toBeGreaterThan(30)
    expect(r.summary.moved).toBeLessThanOrEqual(r.summary.nodes)
    expect(r.summary.sections).toBe(1)
    expect(r.summary.bounds.width).toBeGreaterThan(0)
    // The section box holds its members.
    const sec = r.nodes.find((x) => x.id === 'sec')!
    for (const id of ['s20', 's21', 'reject_log']) {
      const b = nodeBox(r.nodes.find((x) => x.id === id)!)
      expect(b.x).toBeGreaterThanOrEqual(sec.position.x)
      expect(b.x + b.width).toBeLessThanOrEqual(sec.position.x + sec.config.width)
    }
  })

  it('refuses a call that changes nothing', () => {
    expect(() => applyWorkflowLayout(bigWorkflow(), {})).toThrow(WorkflowPatchError)
  })
})

describe('workflows_layout: positions, sections, swimlanes', () => {
  it('moves only the named node; every other node is the same object', () => {
    const draft = bigWorkflow()
    const r = applyWorkflowLayout(draft, { positions: [{ node_id: 's5', x: 1000, y: 2000 }] })
    expect(r.nodes.find((x) => x.id === 's5')!.position).toEqual({ x: 1000, y: 2000 })
    r.nodes.forEach((node, i) => { if (node.id !== 's5') expect(node).toBe(draft.nodes[i]) })
    expect(r.swimlanes).toEqual(draft.swimlanes)
    expect(r.summary.moved).toBe(1)
  })

  it('moving a section moves its steps with it', () => {
    const draft = bigWorkflow()
    const sec = draft.nodes.find((x) => x.id === 'sec')!
    const member = draft.nodes.find((x) => x.id === 's21')!
    const r = applyWorkflowLayout(draft, { positions: [{ node_id: 'sec', x: sec.position.x + 100, y: sec.position.y + 40 }] })
    expect(r.nodes.find((x) => x.id === 's21')!.position).toEqual({ x: member.position.x + 100, y: member.position.y + 40 })
  })

  it('unknown node ids are refused', () => {
    expect(() => applyWorkflowLayout(bigWorkflow(), { positions: [{ node_id: 'nope', x: 0, y: 0 }] })).toThrow(/no node with id "nope"/)
  })

  it('adds, updates and removes sections; a new section fits around its steps', () => {
    const draft = bigWorkflow()
    const r = applyWorkflowLayout(draft, { sections: [{ op: 'add', id: 'intake', label: 'Intake', node_ids: ['s1', 's2', 's3'] }] })
    const sec = r.nodes.find((x) => x.id === 'intake')!
    expect(sec.type).toBe('section_group')
    expect(sec.label).toBe('Intake')
    for (const id of ['s1', 's2', 's3']) {
      const node = r.nodes.find((x) => x.id === id)!
      expect(node.sectionId).toBe('intake')
      const b = nodeBox(node)
      expect(b.x).toBeGreaterThanOrEqual(sec.position.x)
      expect(b.y).toBeGreaterThan(sec.position.y)
      expect(b.x + b.width).toBeLessThanOrEqual(sec.position.x + sec.config.width)
      expect(b.y + b.height).toBeLessThanOrEqual(sec.position.y + sec.config.height)
    }
    const r2 = applyWorkflowLayout({ ...draft, nodes: r.nodes }, { sections: [{ op: 'update', id: 'intake', label: 'Start', remove_node_ids: ['s3'] }, { op: 'remove', id: 'sec' }] })
    expect(r2.nodes.find((x) => x.id === 'intake')!.label).toBe('Start')
    expect(r2.nodes.find((x) => x.id === 's3')!.sectionId).toBeUndefined()
    expect(r2.nodes.some((x) => x.id === 'sec')).toBe(false)
    expect(r2.nodes.find((x) => x.id === 's20')!.sectionId).toBeUndefined()
    expect(() => applyWorkflowLayout(draft, { sections: [{ op: 'add', label: 'X', node_ids: ['trigger'] }] })).toThrow(/trigger/)
  })

  it('adds, updates and removes swimlanes', () => {
    const draft = bigWorkflow()
    const r = applyWorkflowLayout(draft, { swimlanes: [{ op: 'add', id: 'lane2', label: 'Review' }, { op: 'update', id: 'lane1', label: 'Request' }] })
    expect(r.swimlanes.map((l) => [l.id, l.label, l.y])).toEqual([['lane1', 'Request', 0], ['lane2', 'Review', 400]])
    expect(r.nodes.every((node, i) => node === draft.nodes[i])).toBe(true)
    expect(applyWorkflowLayout(draft, { swimlanes: [{ op: 'remove', id: 'lane1' }] }).swimlanes).toEqual([])
  })
})

describe('workflows_patch ops', () => {
  it('update_node merges config keys, unsets and relabels; other steps untouched', () => {
    const draft = bigWorkflow()
    const r = applyWorkflowPatch(draft, [{ op: 'update_node', node_id: 's3', label: 'Set total', config: { value: '{{y}}' }, unset: ['nested'] }])
    const s3 = r.nodes.find((x) => x.id === 's3')!
    expect(s3.label).toBe('Set total')
    // The edited step's config is canonicalised like any hand-written step (set_variable also gets `expression`).
    expect(s3.config).toMatchObject({ variable_name: 'v3', value: '{{y}}' })
    expect(s3.config.nested).toBeUndefined()
    r.nodes.forEach((node, i) => { if (node.id !== 's3') expect(node).toBe(draft.nodes[i]) })
    expect(r.edges).toEqual(draft.edges)
    expect(r.touched_node_ids).toEqual(['s3'])
  })

  it('add_node after a step, insert_node on an edge, remove_node with reconnect', () => {
    const draft = bigWorkflow()
    const r = applyWorkflowPatch(draft, [
      { op: 'add_node', node: { id: 'mail', type: 'log', label: 'Notify', config: { message: 'hi' } }, after: 's40' },
      { op: 'insert_node', node: { id: 'audit', type: 'log', label: 'Audit' }, source: 's1', target: 's2' },
      { op: 'remove_node', node_id: 's5', reconnect: true },
    ])
    expect(r.added_node_ids).toEqual(['mail', 'audit'])
    expect(r.edges.some((x) => x.source === 's40' && x.target === 'mail')).toBe(true)
    expect(r.edges.some((x) => x.source === 's1' && x.target === 's2')).toBe(false)
    expect(r.edges.some((x) => x.source === 's1' && x.target === 'audit')).toBe(true)
    expect(r.edges.some((x) => x.source === 'audit' && x.target === 's2')).toBe(true)
    expect(r.nodes.some((x) => x.id === 's5')).toBe(false)
    expect(r.edges.some((x) => x.source === 's5' || x.target === 's5')).toBe(false)
    expect(r.edges.some((x) => x.source === 's4' && x.target === 's6')).toBe(true)
    expect(r.nodes.find((x) => x.id === 'mail')!.position.y).toBeGreaterThan(draft.nodes.find((x) => x.id === 's40')!.position.y)
  })

  it('edges: add, relabel / retarget, remove; rename and describe', () => {
    const draft = bigWorkflow()
    const r = applyWorkflowPatch(draft, [
      { op: 'add_edge', id: 'x1', source: 'note1', target: 'end' },
      { op: 'update_edge', source: 's20', target: 'reject_log', new_label: 'Declined' },
      { op: 'remove_edge', edge_id: 'x1' },
      { op: 'rename', name: 'Big (v2)' },
      { op: 'set_description', description: null },
    ])
    expect(r.edges.find((x) => x.source === 's20' && x.target === 'reject_log')!.label).toBe('Declined')
    expect(r.edges.some((x) => x.id === 'x1')).toBe(false)
    expect(r.name).toBe('Big (v2)')
    expect(r.description).toBeNull()
  })

  it('a failing op throws and names it (nothing is returned to save)', () => {
    const draft = bigWorkflow()
    expect(() => applyWorkflowPatch(draft, [{ op: 'update_node', node_id: 's1', label: 'ok' }, { op: 'add_edge', source: 's1', target: 'ghost' }])).toThrow(/ops\[1\]: no node with id "ghost"/)
    expect(() => applyWorkflowPatch(draft, [{ op: 'add_node', node: { id: 's1', type: 'log' } }])).toThrow(/already exists/)
    expect(() => applyWorkflowPatch(draft, [{ op: 'add_node', node: { type: 'not_a_type' } }])).toThrow(/unknown node type/)
    expect(() => applyWorkflowPatch(draft, [{ op: 'remove_node', node_id: 'trigger' }])).toThrow(/trigger cannot be removed/)
    expect(() => applyWorkflowPatch(draft, [{ op: 'remove_node', node_id: 's10', reconnect: true }])).toThrow(/one outgoing path/)
  })
})
