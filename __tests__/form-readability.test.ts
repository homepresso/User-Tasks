/**
 * Form readability (lib/forms/readability): the default layout a flat form
 * gets on forms_create / forms_update (short fields side by side, long ones
 * full width, key-prefix groups as sections — never reordering, never
 * touching an arranged layout) and the readability tips.
 */
import { describe, expect, it } from 'vitest'
import { formReadabilityChecks, isFlatFormLayout, suggestFormLayout } from '@/lib/forms/readability'
import { normalizeFormLayout } from '@/lib/forms/layout'

const f = (key: string, type = 'text', label = key.replace(/_/g, ' ')) => ({ key, type, label: label.charAt(0).toUpperCase() + label.slice(1) })

const claim = [
  f('applicant_name'), f('applicant_email', 'email'), f('applicant_phone', 'phone'), f('applicant_address', 'address'),
  f('vehicle_make'), f('vehicle_model'), f('vehicle_year', 'number'),
  f('incident_date', 'date'), f('incident_location'), f('incident_description', 'textarea'), f('incident_photos', 'attachments'),
  f('notes', 'textarea'),
]
const keys = claim.map((x) => x.key)

describe('suggestFormLayout', () => {
  it('groups key prefixes into sections, two short fields a row, long fields full width, in field order', () => {
    const layout = suggestFormLayout(claim, null)!
    expect(layout.sections!.map((s) => s.title)).toEqual(['Applicant', 'Vehicle', 'Incident'])
    const order = layout.rows.flatMap((r) => r.cells.map((c) => c.field_key))
    expect(order).toEqual(keys)
    const rowOf = (key: string) => layout.rows.find((r) => r.cells.some((c) => c.field_key === key))!
    expect(rowOf('applicant_name')).toMatchObject({ columns: 2, section: 'applicant' })
    expect(rowOf('applicant_name').cells.map((c) => c.field_key)).toEqual(['applicant_name', 'applicant_email'])
    expect(rowOf('applicant_address')).toMatchObject({ columns: 1 })
    expect(rowOf('incident_description').cells).toHaveLength(1)
    expect(rowOf('notes').section).toBeUndefined()
    // The designer / save path accepts it as it is.
    const normalized = normalizeFormLayout(layout, keys)!
    expect(normalized.sections!.map((s) => s.key)).toEqual(['applicant', 'vehicle', 'incident'])
    expect(normalized.rows.flatMap((r) => r.cells.map((c) => c.field_key))).toEqual(keys)
  })

  it('without prefix groups it only pairs short fields', () => {
    const plain = Array.from({ length: 12 }, (_, i) => f(`q${i}`, i === 5 ? 'textarea' : 'text', `Question about topic ${i}`))
    const layout = suggestFormLayout(plain, undefined)!
    expect(layout.sections).toBeUndefined()
    expect(layout.rows[0]).toMatchObject({ columns: 2 })
  })

  it('keeps the layout\'s other settings (rules, state)', () => {
    const rules = [{ id: 'r', event: 'change', target: 'notes', then: [] }]
    expect(suggestFormLayout(claim, { rules })!.rules).toEqual(rules)
  })

  it('leaves small forms and arranged layouts alone', () => {
    expect(suggestFormLayout(claim.slice(0, 5), null)).toBeNull()
    const arranged = { rows: [{ columns: 2, cells: [{ field_key: 'applicant_name', span: 1 }, { field_key: 'applicant_email', span: 1 }] }] }
    expect(isFlatFormLayout(arranged)).toBe(false)
    expect(suggestFormLayout(claim, arranged)).toBeNull()
    expect(suggestFormLayout(claim, { mode: 'steps', pages: [{ id: 'p', title: 'P', rows: [] }], rows: [] })).toBeNull()
    expect(suggestFormLayout(claim, { rows: keys.map((k) => ({ columns: 1, cells: [{ field_key: k, span: 1 }] })), sections: [{ key: 's', title: 'S' }] })).toBeNull()
  })
})

describe('formReadabilityChecks', () => {
  it('flags missing / generic labels, flat layout with the arrange fix, help on complex fields, placeholder buttons', () => {
    const fields = [...claim, { key: 'field_1', type: 'text', label: 'Field 1' }, { key: 'who', type: 'user', label: '' }, { key: 'go', type: 'button', label: 'Button' }]
    const checks = formReadabilityChecks({ fields, layout: null, buttons: [{ id: 'submit', label: 'Click here', kind: 'submit' }], description: '', checkDescription: true })
    const byCode = (code: string) => checks.filter((c) => c.code === code)
    expect(byCode('generic_label').map((c) => c.field_key)).toEqual(['field_1'])
    expect(byCode('missing_label').map((c) => c.field_key)).toEqual(['who'])
    expect(byCode('missing_help').map((c) => c.field_key)).toEqual(expect.arrayContaining(['incident_photos', 'who']))
    expect(byCode('placeholder_button').map((c) => c.field_key ?? c.button_id)).toEqual(['go', 'submit'])
    expect(byCode('flat_layout')[0]).toMatchObject({ fix: 'arrange', hint: expect.stringContaining('forms_patch') })
    expect(byCode('no_sections')[0]).toMatchObject({ fix: 'arrange' })
    expect(byCode('no_description')).toHaveLength(1)
  })

  it('an arranged, labelled form has no warnings', () => {
    const layout = suggestFormLayout(claim, null)
    const help = claim.map((x) => (x.type === 'attachments' ? { ...x, help_text: 'Photos of the damage' } : x))
    expect(formReadabilityChecks({ fields: help, layout, buttons: [{ id: 'submit', label: 'Submit claim' }] }).filter((c) => c.severity === 'warning')).toEqual([])
  })
})
