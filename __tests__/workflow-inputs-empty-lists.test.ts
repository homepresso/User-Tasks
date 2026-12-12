/** GAPS 70: an app can clear a list — text / json inputs keep "[]"; attachments and other types treat it as not provided (as before). */
import { describe, expect, it } from 'vitest'
import { isEmptyInputFor, validateWorkflowInputs, type WorkflowInputField } from '@/lib/workflow-inputs'

const f = (key: string, type: WorkflowInputField['type'], extra: Partial<WorkflowInputField> = {}) => ({ key, label: key, type, required: false, default: null, description: '', options: null, ...extra }) as WorkflowInputField

describe('empty lists as workflow inputs', () => {
  it('a text input keeps "[]" instead of falling back to its default', () => {
    const out = validateWorkflowInputs([f('photos', 'text', { default: '["a.jpg"]' as never })], { photos: '[]' })
    expect(out.values.photos).toBe('[]')
    expect(out.errors).toEqual([])
  })
  it('a json input keeps an empty list / object', () => {
    expect(validateWorkflowInputs([f('tiers', 'json')], { tiers: '[]' }).values.tiers).toEqual([])
    expect(validateWorkflowInputs([f('tiers', 'json')], { tiers: [] }).values.tiers).toEqual([])
    expect(validateWorkflowInputs([f('cfg', 'json')], { cfg: '{}' }).values.cfg).toEqual({})
  })
  it('unchanged: attachments, other types, blanks and required checks', () => {
    expect(isEmptyInputFor('attachments', '[]')).toBe(true)
    expect(isEmptyInputFor('number', '[]')).toBe(true)
    expect(isEmptyInputFor('select', [])).toBe(true)
    expect(isEmptyInputFor('text', '  ')).toBe(true)
    expect(isEmptyInputFor('text', null)).toBe(true)
    const req = validateWorkflowInputs([f('name', 'text', { required: true })], { name: '' })
    expect(req.errors.map((e) => e.field)).toEqual(['name'])
    expect(validateWorkflowInputs([f('n', 'number', { default: 5 as never })], { n: '[]' }).values.n).toBeUndefined()
  })
})
