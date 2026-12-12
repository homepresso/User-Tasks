import { describe, expect, it } from 'vitest'
import { promptSchema } from '@/lib/apps/schema-base'
import { listRows, missingPromptFields, serialiseList } from '@/lib/apps/prompt-values'
import { findReferenceField, mapReferenceOptions } from '@/lib/services/app-prompt-options'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReferenceOptionText } from '@/components/apps/prompt-dialog'

const REF = '0f000000-0000-4000-8000-0000000000c1'

describe('prompt field kinds', () => {
  const p = promptSchema.parse({
    title: 'Promo code', fields: [
      { name: 'active', label: 'Active', kind: 'toggle' },
      { name: 'days', label: 'Days', kind: 'multi_select', options: ['Mon', 'Tue'] },
      { name: 'class_id', label: 'Class', kind: 'reference', required: true, options_reference: { reference_id: REF, reference_inputs: { prefix: '{{page.q}}' }, results_path: 'rows', value_field: '_id', label_field: 'title' } },
      { name: 'tiers', label: 'Tiers', kind: 'list', required: true, columns: [{ name: 'hours', label: 'Hours before', kind: 'number' }, { name: 'refund', label: 'Refund %', kind: 'number' }] },
      { name: 'starts', label: 'Starts', kind: 'datetime' },
    ],
  })
  it('validates the new kinds and their settings', () => {
    expect(p.fields.map((f) => f.kind)).toEqual(['toggle', 'multi_select', 'reference', 'list', 'datetime'])
    expect(() => promptSchema.parse({ title: 't', fields: [{ name: 'x', label: 'X', kind: 'list', columns: [{ name: 'bad name', label: 'L' }] }] })).toThrow()
  })
  it('list values are JSON rows; blank rows are dropped; required lists need a row', () => {
    const v = serialiseList([{ hours: '48', refund: '100' }, { hours: '', refund: '' }])
    expect(JSON.parse(v)).toEqual([{ hours: '48', refund: '100' }])
    expect(listRows(v)).toEqual([{ hours: '48', refund: '100' }])
    expect(listRows('not json')).toEqual([])
    expect(missingPromptFields(p.fields, { class_id: '', tiers: '[]', active: 'false' }).map((f) => f.name)).toEqual(['class_id', 'tiers'])
    expect(missingPromptFields(p.fields, { class_id: 'c1', tiers: v }).length).toBe(0)
  })
  it('the options endpoint only serves a picker saved on the page (found by name and reference)', () => {
    const layout = { widgets: [{ id: 'b', type: 'actions', config: { buttons: [{ label: 'New', action: { kind: 'start_workflow', prompt: p } }] } }] }
    expect(findReferenceField(layout, 'class_id', REF)?.options_reference.value_field).toBe('_id')
    expect(findReferenceField(layout, 'class_id', '0f000000-0000-4000-8000-0000000000c2')).toBeNull()
    expect(findReferenceField(layout, 'tiers', REF)).toBeNull()
  })

  it('options_reference takes an optional description_field (a dotted path, at most 80)', () => {
    const base = { name: 'uid', label: 'User', kind: 'reference' as const }
    const ok = promptSchema.parse({ title: 't', fields: [{ ...base, options_reference: { reference_id: REF, value_field: 'uid', label_field: 'displayName', description_field: 'profile.email' } }] })
    expect(ok.fields[0].options_reference?.description_field).toBe('profile.email')
    expect(() => promptSchema.parse({ title: 't', fields: [{ ...base, options_reference: { reference_id: REF, value_field: 'uid', description_field: 'x'.repeat(81) } }] })).toThrow()
  })
})

describe('reference picker options', () => {
  const users = [
    { uid: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tV9w', displayName: 'Andy', profile: { email: 'andy@example.com' } },
    { uid: 'zY8xW6vU4tS2rQ0pO8nM6lK4jI2h', displayName: 'Andy', profile: { email: 'andy.k@example.com' } },
    { uid: 'u3', displayName: 'Sam', profile: { email: 'Sam' } },
    { uid: 'u4', displayName: 'Lee', profile: { email: 'x'.repeat(300) } },
    { uid: '', displayName: 'No id' },
  ]
  const ref = { value_field: 'uid', label_field: 'displayName', description_field: 'profile.email' }
  it('maps value, label and a description from a dotted path; drops blank values', () => {
    const o = mapReferenceOptions(users, ref)
    expect(o.slice(0, 2)).toEqual([
      { value: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tV9w', label: 'Andy', description: 'andy@example.com' },
      { value: 'zY8xW6vU4tS2rQ0pO8nM6lK4jI2h', label: 'Andy', description: 'andy.k@example.com' },
    ])
    expect(o).toHaveLength(4)
    // the same as the label → no description; capped at 200 characters
    expect(o[2]).toEqual({ value: 'u3', label: 'Sam' })
    expect(o[3].description).toHaveLength(200)
  })
  it('without description_field: no description (today\'s shape)', () => {
    expect(mapReferenceOptions(users, { value_field: 'uid', label_field: 'displayName' })[0]).toEqual({ value: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tV9w', label: 'Andy' })
  })
  it('a search the reference does not take matches the description too', () => {
    expect(mapReferenceOptions(users, ref, 'andy.k').map((x) => x.value)).toEqual(['zY8xW6vU4tS2rQ0pO8nM6lK4jI2h'])
    // the reference takes {{page.q}}: rows are already searched, nothing is filtered here
    expect(mapReferenceOptions(users, { ...ref, reference_inputs: { prefix: '{{page.q}}' } }, 'andy.k')).toHaveLength(4)
  })
  it('renders the description as a muted second line instead of the raw value', () => {
    const html = renderToStaticMarkup(createElement(ReferenceOptionText, { option: { value: 'aB3dE5fG7hJ9kL1mN3pQ5rS7tV9w', label: 'Andy', description: 'andy@example.com' } }))
    expect(html).toContain('andy@example.com')
    expect(html).toContain('data-option-description')
    expect(html).not.toContain('aB3dE5fG7hJ9kL1mN3pQ5rS7tV9w')
  })
  it('with no description: the raw value on the right, unless it is the same as the label', () => {
    expect(renderToStaticMarkup(createElement(ReferenceOptionText, { option: { value: 'c1', label: 'Pilates' } }))).toContain('data-option-value')
    const same = renderToStaticMarkup(createElement(ReferenceOptionText, { option: { value: 'Pilates', label: 'Pilates' } }))
    expect(same).not.toContain('data-option-value')
    expect(same.match(/Pilates/g)).toHaveLength(1)
  })
})
