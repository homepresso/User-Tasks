/** {{var.x|json}} / {{filter:x|json}} in app reference_inputs: the value inserted as a JSON literal. */
import { describe, expect, it } from 'vitest'
import { resolveReferenceInputs } from '@/lib/apps/reference-source'

const ctx = (filters: Record<string, unknown>) => ({ userId: 'u1', email: 'e@x.test', filters, maxLength: 20_000 }) as never

describe('JSON-literal binding', () => {
  it('escapes text into a valid JSON body; lists stay arrays', () => {
    const out = resolveReferenceInputs({ body_json: '{"body": {{var.body|json}}, "ids": {{filter:people|json}}}', plain: '{{var.body}}' }, ['body_json', 'plain'], ctx({ 'var.body': 'Hi "there"\nline 2', people: ['a', 'b'] }))
    expect(JSON.parse(out.body_json)).toEqual({ body: 'Hi "there"\nline 2', ids: ['a', 'b'] })
    expect(out.plain).toBe('Hi "there"\nline 2')
  })
  it('an empty value is null as JSON (the body stays valid)', () => {
    const out = resolveReferenceInputs({ body_json: '{"body": {{var.body|json}}}' }, ['body_json'], ctx({}))
    expect(JSON.parse(out.body_json)).toEqual({ body: null })
  })
})
