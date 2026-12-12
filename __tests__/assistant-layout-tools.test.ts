/**
 * The in-app Agent's small-step tools for big workflows and forms:
 * workflows_layout / workflows_patch / forms_patch are offered (tool group
 * "edits", up front in the workflow / form builder), confirmed on a card
 * that lists exactly what they do, forced to drafts, and read with a
 * compact outline instead of the whole definition.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- MCP payloads */
import { describe, expect, it, vi } from 'vitest'
import { allowedDesignerToolNames, designerTools, draftOnlyArgs, TOOL_GROUPS } from '@/lib/assistants/tools/designer'
import { compactRead } from '@/lib/assistants/tools/compact-reads'
import { assistantInstructions } from '@/lib/assistants/prompts'
import { bigWorkflow } from './helpers/big-workflow'

const WF = 'ffffffff-ffff-4fff-8fff-fffffffffff1'
const FORM = '6f1c2c0e-2b8a-4c55-9a43-0d2f6e3a9b11'
const PERMS = ['workflows.view', 'workflows.edit', 'forms.view', 'forms.edit']
const mcp = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] })

function serverWith(calls: Array<[string, any]>) {
  const definition = { ...bigWorkflow(), user_variables: [], trigger_config: {}, sections: [], tags: [] }
  const form = { id: FORM, name: 'Access', version: 3, fields: [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text' }], layout: null, theme: { source: 'workspace' }, buttons: null, header: null }
  return {
    getHandler: (name: string) => vi.fn(async (args: any) => {
      calls.push([name, args])
      if (name === 'workflows_get_definition') return mcp({ workflow_id: WF, definition })
      if (name === 'forms_get') return mcp({ form })
      if (name === 'workflows_layout') return mcp({ workflow_id: WF, changed: true, moved: 40, nodes: 45 })
      if (name === 'forms_patch') return mcp({ form_id: FORM, saved_to: 'draft', applied: ['x'] })
      return mcp({})
    }),
  } as any
}

describe('Agent: layout / patch tools', () => {
  it('are offered to editors (and to grant-only editors), in the edits group — up front in the workflow / form builder', () => {
    const names = allowedDesignerToolNames(new Set(PERMS))
    for (const t of ['workflows_layout', 'workflows_patch', 'forms_patch']) expect(names).toContain(t)
    expect(allowedDesignerToolNames(new Set(['workflows.view']))).not.toContain('workflows_layout')
    expect(allowedDesignerToolNames(new Set(['workflows.view']), new Set(['workflow']))).toContain('workflows_patch')
    expect(TOOL_GROUPS.edits.match.test('workflows_layout')).toBe(true)
    const general = designerTools({ server: serverWith([]), permissions: new Set(PERMS) })
    expect(general.find((t) => t.name === 'workflows_layout')!.group).toBe('edits')
    const inBuilder = designerTools({ server: serverWith([]), permissions: new Set(PERMS), area: 'workflow' })
    expect(inBuilder.find((t) => t.name === 'workflows_layout')!.group).toBeUndefined()
    expect(inBuilder.find((t) => t.name === 'workflows_layout')!.mode).toBe('write')
  })

  it('tidies a 46-node workflow in one small call: the card says what moves and that nothing else changes', async () => {
    const calls: Array<[string, any]> = []
    const tools = designerTools({ server: serverWith(calls), permissions: new Set(PERMS), area: 'workflow' })
    const layout = tools.find((t) => t.name === 'workflows_layout')!
    const args = { workflow_id: WF, mode: 'auto' }
    expect(JSON.stringify(args).length).toBeLessThan(100)
    const card = await layout.confirm!(args)
    expect(card.title).toBe('Update workflow “Big”')
    expect(card.lines.join('\n')).toMatch(/Tidied the layout/)
    expect(card.lines.join('\n')).toMatch(/steps move — steps, settings and connections stay exactly as they are/)
    const emitted: any[] = []
    const out = await layout.run(args, { emit: (e: any) => emitted.push(e), toolCallId: 't1' } as any)
    expect(out.result).toMatchObject({ changed: true, moved: 40 })
    expect(calls.some(([n, a]) => n === 'workflows_layout' && a.mode === 'auto')).toBe(true)
    expect(emitted.find((e) => e.type === 'changed')).toMatchObject({ kind: 'workflow', id: WF, action: 'updated' })
  })

  it('a bad patch op is an error before any card', async () => {
    const tools = designerTools({ server: serverWith([]), permissions: new Set(PERMS), area: 'workflow' })
    const patch = tools.find((t) => t.name === 'workflows_patch')!
    await expect(patch.confirm!({ workflow_id: WF, ops: [{ op: 'remove_edge', edge_id: 'nope' }] })).rejects.toThrow(/Can't apply that change: ops\[0\]: no edge/)
    const card = await patch.confirm!({ workflow_id: WF, ops: [{ op: 'update_node', node_id: 's3', label: 'Check total' }] })
    expect(card.lines[0]).toBe('Changed “Step s3”: label → “Check total”')
  })

  it('forms_patch goes to the draft', async () => {
    expect(draftOnlyArgs('forms_patch', { form_id: FORM, ops: [], save_to: 'published', expected_version: 2 })).toEqual({ form_id: FORM, ops: [], save_to: 'draft' })
    const calls: Array<[string, any]> = []
    const tools = designerTools({ server: serverWith(calls), permissions: new Set(PERMS), area: 'form' })
    const patch = tools.find((t) => t.name === 'forms_patch')!
    const card = await patch.confirm!({ form_id: FORM, ops: [{ op: 'move_field', key: 'b', before: 'a', new_row: true }, { op: 'theme', set: { radius: 4 } }] })
    expect(card.lines.join('\n')).toMatch(/Moved “B” before “A”/)
    expect(card.lines.join('\n')).toMatch(/draft/)
    await patch.run({ form_id: FORM, ops: [{ op: 'theme', set: { radius: 4 } }] }, { emit: () => {}, toolCallId: 't2' } as any)
    expect(calls.find(([n]) => n === 'forms_patch')![1].save_to).toBe('draft')
  })

  it('outline reads: step ids, labels and positions without settings, a fraction of the definition', () => {
    const definition = { ...bigWorkflow(), user_variables: [], trigger_config: {} }
    const outline = compactRead('workflows_get_definition', { workflow_id: WF, outline: true }, { workflow_id: WF, definition })
    expect(outline.outline).toBe(true)
    expect(outline.steps).toHaveLength(45)
    expect(outline.steps[1]).toEqual({ id: 's1', type: 'set_variable', label: 'Step s1', x: expect.any(Number), y: expect.any(Number) })
    expect(outline.sections).toEqual([{ id: 'sec', label: 'Approval', steps: 3 }])
    expect(JSON.stringify(outline)).not.toContain('variable_name')
    const formOutline = compactRead('forms_get', { outline: true }, { form: { id: FORM, name: 'F', fields: [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text' }], layout: { rows: [{ columns: 2, cells: [{ field_key: 'a', span: 1 }, { field_key: 'b', span: 1 }] }] }, theme: { source: 'workspace' } } })
    expect(formOutline.form.grid.rows).toEqual(['a | b  [2 col]'])
  })

  it('the prompt points layout / big edits at the small-step tools and never at "too big"', () => {
    const text = assistantInstructions({ groups: ['designer'], canBuild: true })
    expect(text).toContain('workflows_layout')
    expect(text).toContain('forms_patch')
    expect(text).toMatch(/Never tell the person a workflow or form is too big to change/)
  })
})
