/**
 * The Agent reads a form's draft before editing (review coverage F4): its
 * edits go to the draft, so forms_get on the Agent path asks for the draft
 * (when the person can edit) and the summary says which content it is — a
 * second edit then builds on the first instead of overwriting it.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- MCP payloads */
import { describe, expect, it, vi } from 'vitest'
import { designerTools } from '@/lib/assistants/tools/designer'
import { assistantInstructions } from '@/lib/assistants/prompts'

const FORM_ID = '6f1d2c3b-1a2b-4c3d-8e9f-0a1b2c3d4e5f'
function server() {
  const seen: any[] = []
  return {
    seen,
    getHandler: (name: string) => vi.fn(async (args: any) => {
      seen.push({ name, args })
      const form = { id: FORM_ID, name: 'X', version: 3, fields: [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B (draft edit)', type: 'text' }], content: args.version === 'draft' ? 'draft' : 'published', draft: { updated_by: 'u' } }
      return { content: [{ type: 'text', text: JSON.stringify({ form }) }] }
    }),
  }
}

describe('forms_get on the Agent path', () => {
  it('an editor gets the draft, and the summary says it is the draft', async () => {
    const s = server()
    const tools = designerTools({ server: s as any, permissions: new Set(['forms.view', 'forms.edit']), allTools: true })
    const { result } = await tools.find((t) => t.name === 'forms_get')!.run({ form_id: FORM_ID }, { emit: () => {}, toolCallId: 'x' } as any) as any
    expect(s.seen[0].args.version).toBe('draft')
    expect(result.form).toMatchObject({ content: 'draft', has_draft: true })
    expect(result.form.fields.map((f: any) => f.key)).toEqual(['a', 'b'])
  })

  it('an explicit version is kept; a viewer reads the published version', async () => {
    const s = server()
    const tools = designerTools({ server: s as any, permissions: new Set(['forms.view', 'forms.edit']), allTools: true })
    await tools.find((t) => t.name === 'forms_get')!.run({ form_id: FORM_ID, version: 'published' }, { emit: () => {}, toolCallId: 'x' } as any)
    expect(s.seen[0].args.version).toBe('published')
    const v = server()
    const viewer = designerTools({ server: v as any, permissions: new Set(['forms.view']), allTools: true })
    await viewer.find((t) => t.name === 'forms_get')!.run({ form_id: FORM_ID }, { emit: () => {}, toolCallId: 'x' } as any)
    expect(v.seen[0].args.version).toBeUndefined()
  })

  it('the guidance says to edit from a fresh read of the draft', () => {
    expect(assistantInstructions('designer')).toContain('forms_get gives you the draft')
  })
})
