/**
 * Prompt extras: up to 30 fields in sections / steps, option labels,
 * max_length (client counter + server check), token insertion, color / icon
 * kinds, and reference pickers over plain values / merged lists.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { promptSchema, promptFieldSchema } from '@/lib/apps/schema'
import { insertToken, optionLabel, overLimitPromptFields, promptGroups } from '@/lib/apps/prompt-values'
import { checkPromptLimits, promptLimits, slotValues } from '@/lib/services/app-rule-actions'
import { itemsAt, mapReferenceOptions, plainOptionPaths } from '@/lib/services/app-prompt-options'

vi.mock('@/lib/server-read', () => ({ serverQuery: vi.fn() }))

const field = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, ...extra })

describe('schema', () => {
  it('30 fields, sections naming real fields, layout', () => {
    const fields = Array.from({ length: 30 }, (_, i) => field(`f${i}`))
    expect(promptSchema.safeParse({ title: 'Class', fields, sections: [{ title: 'Basics', fields: ['f0', 'f1'] }], layout: 'steps' }).success).toBe(true)
    expect(promptSchema.safeParse({ title: 'Class', fields: [...fields, field('f30')] }).success).toBe(false)
    const bad = promptSchema.safeParse({ title: 'x', fields: [field('a')], sections: [{ title: 'S', fields: ['nope'] }] })
    expect(bad.success).toBe(false)
    expect(bad.error?.issues.map((i) => i.message)).toContain('"nope" is not a field of this prompt')
  })
  it('field extras', () => {
    expect(promptFieldSchema.parse(field('a', { kind: 'select', options: ['all', 'hosts_no_bank'], option_labels: { hosts_no_bank: 'Hosts without a bank account' }, max_length: 4000, show_counter: true, width: 'half', help: 'h', tokens: [{ token: '{{firstName}}', label: 'First name' }] }))).toMatchObject({ max_length: 4000 })
    expect(promptFieldSchema.parse(field('c', { kind: 'color', options: ['#4FC3F7'], allow_custom: true })).kind).toBe('color')
    expect(promptFieldSchema.parse(field('i', { kind: 'icon', options: ['Star'] })).kind).toBe('icon')
    expect(promptFieldSchema.safeParse(field('a', { max_length: 0 })).success).toBe(false)
    expect(promptFieldSchema.parse(field('t', { kind: 'reference', options_reference: { reference_id: 'r', value_field: '.', results_path: 'row.commonTopics', results_paths: ['row.hostTopics'] } })).options_reference?.results_paths).toEqual(['row.hostTopics'])
  })
})

describe('pure helpers', () => {
  it('groups by sections; unnamed fields go last; no sections → one group', () => {
    const fs = [field('a'), field('b'), field('c')]
    expect(promptGroups(fs, [{ title: 'S1', fields: ['b'] }]).map((g) => [g.title, g.fields.map((f) => f.name)])).toEqual([['S1', ['b']], [null, ['a', 'c']]])
    expect(promptGroups(fs, null)).toHaveLength(1)
  })
  it('labels, limits, token insertion', () => {
    expect(optionLabel({ hosts_no_bank: 'Hosts without a bank account' }, 'HOSTS_NO_BANK')).toBe('Hosts without a bank account')
    expect(optionLabel(undefined, 'x')).toBe('x')
    expect(overLimitPromptFields([{ name: 't', max_length: 3 }], { t: 'abcd' })).toEqual(['t'])
    expect(overLimitPromptFields([{ name: 't', max_length: 3 }], { t: '😀😀😀' })).toEqual([])
    expect(insertToken('Hi there', '{{name}}', 3, 3)).toEqual({ text: 'Hi {{name}}there', caret: 11 })
  })
})

describe('server limit', () => {
  const rule = { then: [{ type: 'prompt', title: 'Msg', fields: [{ name: 'body', label: 'Body', max_length: 4000 }, { name: 'title', label: 'T', max_length: 5 }] }, { type: 'start_workflow', workflow_id: 'w', inputs: { body: '{{prompt.body}}', title: '{{prompt.title}}', note: 'Re: {{prompt.title}}' } }] }
  const action = rule.then[1] as never
  it('keeps long values up to the limit (+1 to detect overflow) and refuses over-long ones', () => {
    const limits = promptLimits(rule)
    expect(limits.get('body')?.max_length).toBe(4000)
    const slots = Object.keys(slotValues(action, {}, limits))
    const bodySlot = slots.find((k) => k.includes('body'))!
    const titleSlot = slots.find((k) => k.endsWith('title'))!
    const long = slotValues(action, { [bodySlot]: 'x'.repeat(3500) }, limits)
    expect(long[bodySlot]).toHaveLength(3500)
    expect(() => checkPromptLimits(action, long, limits)).not.toThrow()
    expect(() => checkPromptLimits(action, slotValues(action, { [titleSlot]: 'toolong' }, limits), limits)).toThrow(/longer than 5/)
    expect(() => checkPromptLimits(action, slotValues(action, { [bodySlot]: 'x'.repeat(5000) }, limits), limits)).toThrow(/longer than 4,000/)
  })
})

describe('plain-value pickers', () => {
  it('reads plain lists and merges them without duplicates', () => {
    const o = { value_field: '.', results_path: 'row.commonTopics', results_paths: ['row.hostTopics'] }
    const paths = plainOptionPaths(o)!
    expect(paths).toEqual(['row.commonTopics', 'row.hostTopics'])
    const items = itemsAt({ 'row.commonTopics': ['Billing', 'Other'], 'row.hostTopics': ['Payouts', 'Other'] }, paths)
    expect(mapReferenceOptions(items, o)).toEqual([{ value: 'Billing', label: 'Billing' }, { value: 'Other', label: 'Other' }, { value: 'Payouts', label: 'Payouts' }])
    expect(plainOptionPaths({ value_field: 'id', results_path: 'rows' })).toBeNull()
    expect(mapReferenceOptions([{ a: { __proto__: 1 } }], { value_field: '__proto__.x' })).toEqual([])
  })
})

describe('dialog fields', () => {
  it('labels, counter, tokens, colour and icon fields', async () => {
    const { FieldInput } = await import('@/components/apps/prompt-dialog')
    const html = (f: Record<string, unknown>, value: string) => renderToStaticMarkup(createElement(FieldInput, { id: 'x', field: { name: 'x', label: 'X', ...f } as never, value, set: () => {} }))
    expect(html({ kind: 'select', options: ['hosts_no_bank'], option_labels: { hosts_no_bank: 'Hosts without a bank account' } }, '')).toContain('Hosts without a bank account')
    const counted = html({ kind: 'textarea', max_length: 10, tokens: [{ token: '{{firstName}}', label: 'First name' }] }, 'Hello there!')
    expect(counted).toContain('data-prompt-counter')
    expect(counted).toContain('12 / 10')
    expect(counted).toContain('At most 10 characters')
    expect(counted).toContain('data-prompt-token="{{firstName}}"')
    expect(html({ kind: 'text', max_length: 100 }, 'hi')).not.toContain('data-prompt-counter')
    expect(html({ kind: 'color', options: ['#4FC3F7', 'red'] }, '#4FC3F7')).toContain('data-swatch="#4FC3F7"')
    expect(html({ kind: 'color', options: ['#4FC3F7', 'red'] }, '')).not.toContain('data-swatch="red"')
    expect(html({ kind: 'icon', options: ['Star', 'Trash2'] }, 'Star')).toContain('aria-label="Trash2"')
  })
})

describe('reference filters: is_set / is_not_set', () => {
  it('match missing / blank / empty values in memory and are never sent to the API', async () => {
    const { filterInMemory, splitMemoryClauses } = await import('@/lib/apps/memory-where')
    const { resolveReferenceInputs } = await import('@/lib/apps/reference-source')
    const { referenceClauseSchema } = await import('@/lib/apps/schema')
    const rows = [{ id: 1, p: { r: 'x' } }, { id: 2, p: { r: '' } }, { id: 3 }, { id: 4, p: { r: [] } }]
    const ctx = { userId: null, email: null, filters: {} }
    expect(filterInMemory(rows, [{ field: 'p.r', op: 'is_not_set' }] as never, ctx).map((r) => r.id)).toEqual([2, 3, 4])
    expect(filterInMemory(rows, [{ field: 'p.r', op: 'is_set' }] as never, ctx).map((r) => r.id)).toEqual([1])
    expect(referenceClauseSchema.parse({ field: 'a', op: 'is_not_set' }).op).toBe('is_not_set')
    const split = splitMemoryClauses({ where: { build: [{ field: 'a', op: 'is_set' }, { field: 'b', op: '==', value: 'x' }] } } as never, [])
    expect(split.memory).toEqual([{ field: 'a', op: 'is_set' }])
    expect(resolveReferenceInputs({ where: { build: [{ field: 'a', op: 'is_set' }, { field: 'b', op: '==', value: 'x' }] } } as never, ['where'], ctx as never).where).toBe('[{"field":"b","op":"==","value":"x"}]')
    // Bound to a filter: only while it has a value.
    expect(filterInMemory(rows, [{ field: 'p.r', op: 'is_not_set', from: { filter: 'bank' } }] as never, ctx)).toHaveLength(4)
    expect(filterInMemory(rows, [{ field: 'p.r', op: 'is_not_set', from: { filter: 'bank' } }] as never, { ...ctx, filters: { bank: 'none' } })).toHaveLength(3)
  })
})
