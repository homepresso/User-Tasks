/** Prompt fields with show_if / disable_if over other prompt fields (achievement criteria by type). */
import { describe, expect, it } from 'vitest'
import { promptFieldSchema } from '@/lib/apps/schema'
import { missingPromptFields, promptFieldDisabled, promptFieldShown, sentPromptValues, visiblePromptFields } from '@/lib/apps/prompt-values'

const fields = [
  promptFieldSchema.parse({ name: 'type', label: 'Type', kind: 'select', options: ['streak', 'classes'] }),
  promptFieldSchema.parse({ name: 'days', label: 'Days in a row', kind: 'number', required: true, show_if: { conditions: [{ column: 'prompt.type', operator: 'eq', value: 'streak' }] } }),
  promptFieldSchema.parse({ name: 'count', label: 'Classes', kind: 'number', required: true, show_if: { conditions: [{ column: 'type', operator: 'eq', value: 'classes' }] } }),
  promptFieldSchema.parse({ name: 'photos', label: 'Photos', kind: 'file', show_if: { conditions: [{ column: 'prompt.type', operator: 'eq', value: 'classes' }] } }),
  promptFieldSchema.parse({ name: 'code', label: 'Code', kind: 'text', disable_if: { conditions: [{ column: 'prompt.type', operator: 'is_not_set' }] } }),
]

describe('prompt field conditions', () => {
  it('shows a field only while the other field holds; hidden required fields do not block', () => {
    const v = { type: 'streak', days: '', count: '', photos: 'f1', photos_kept: '[]', code: 'x' }
    expect(visiblePromptFields(fields, v).map((f) => f.name)).toEqual(['type', 'days', 'code'])
    expect(missingPromptFields(visiblePromptFields(fields, v), v).map((f) => f.name)).toEqual(['days'])
    expect(promptFieldShown(fields[2], { type: 'classes' })).toBe(true)
  })
  it('hidden fields (and their _kept / _files) are not sent', () => {
    expect(sentPromptValues(fields, { type: 'streak', days: '7', count: '3', photos: 'f1', photos_kept: '[]', code: 'x' })).toEqual({ type: 'streak', days: '7', code: 'x' })
  })
  it('disable_if makes a field read-only', () => {
    expect(promptFieldDisabled(fields[4], { type: '' })).toBe(true)
    expect(promptFieldDisabled(fields[4], { type: 'streak' })).toBe(false)
  })
})
