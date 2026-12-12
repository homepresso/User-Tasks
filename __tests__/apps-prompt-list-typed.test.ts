import { describe, expect, it } from 'vitest'
import { listRows, retypeListValue, serialiseList, typedCell } from '@/lib/apps/prompt-values'
import { retypePromptLists } from '@/lib/services/app-rule-actions'

const columns = [{ name: 'hours', kind: 'number' }, { name: 'refund', kind: 'number' }, { name: 'active', kind: 'toggle' }, { name: 'from', kind: 'date' }, { name: 'note', kind: 'text' }]

describe('prompt list values are typed per column', () => {
  it('numbers, booleans and dates come out typed; the JSON shape is unchanged', () => {
    const v = serialiseList([{ hours: '24', refund: '50', active: 'true', from: '2026-12-01', note: '24h' }, { hours: '', refund: '', active: 'false', from: '', note: '' }], columns)
    expect(JSON.parse(v)).toEqual([{ hours: 24, refund: 50, active: true, from: '2026-12-01', note: '24h' }])
    expect(listRows(v)).toEqual([{ hours: '24', refund: '50', active: 'true', from: '2026-12-01', note: '24h' }])
    expect(typedCell('number', '')).toBeNull()
    expect(typedCell('number', '1,250.5')).toBe(1250.5)
    expect(typedCell('toggle', 'false')).toBe(false)
  })
  it('the server re-types a {{prompt.<list>}} slot by the saved columns', () => {
    const rule = { then: [{ type: 'prompt', title: 'Tiers', fields: [{ name: 'tiers', label: 'Tiers', kind: 'list', columns }] }, { type: 'start_workflow', workflow_id: 'w', inputs: { tiers: '{{prompt.tiers}}', label: 'Policy {{prompt.tiers}}' } }] }
    const out = retypePromptLists(rule as never, rule.then[1] as never, { 'inputs.tiers': '[{"hours":"48","active":"true"}]', 'inputs.label': 'Policy x' })
    expect(JSON.parse(out['inputs.tiers'])).toEqual([{ hours: 48, active: true }])
    expect(out['inputs.label']).toBe('Policy x')
    expect(retypeListValue('not json', columns)).toBe('not json')
  })
})
