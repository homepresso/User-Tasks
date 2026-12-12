/**
 * Custom reference templates that are JSON documents (a Firebase callable's
 * `data`, a JSON body param): a token inside a string literal is JSON-escaped,
 * so typed text with quotes, backslashes, new lines or unicode keeps the JSON
 * valid; tokens outside strings behave as before.
 */
import { describe, expect, it } from 'vitest'
import { renderTemplateValue } from '@/lib/custom-references/inputs'

const tricky = 'Say "hi" \\ C:\\temp\nline 2\ttab — émoji 🎉 \u0001'

describe('JSON-safe tokens in JSON templates', () => {
  it('escapes values inside string literals (quotes, backslashes, new lines, unicode, control chars)', () => {
    const out = renderTemplateValue('{"subject":"{{input.subject}}","to":"x@example.com"}', { subject: tricky }) as string
    expect(JSON.parse(out)).toEqual({ subject: tricky, to: 'x@example.com' })
    const mixed = renderTemplateValue('{"note":"Re: {{input.subject}} ({{input.n}})"}', { subject: 'a "b"', n: 3 }) as string
    expect(JSON.parse(mixed)).toEqual({ note: 'Re: a "b" (3)' })
    const list = renderTemplateValue('["{{input.a}}", "{{input.b}}"]', { a: 'x"y', b: 'line\nbreak' }) as string
    expect(JSON.parse(list)).toEqual(['x"y', 'line\nbreak'])
    // An escaped quote in the template does not end the string.
    expect(JSON.parse(renderTemplateValue('{"q":"say \\"{{input.s}}\\""}', { s: 'a"b' }) as string)).toEqual({ q: 'say "a"b"' })
  })
  it('values outside string literals are unchanged (numbers, pre-encoded JSON inputs, |json)', () => {
    expect(JSON.parse(renderTemplateValue('{"limit":{{input.n}},"body":{{input.body_json}}}', { n: 25, body_json: '"Hi \\"Sam\\""' }) as string)).toEqual({ limit: 25, body: 'Hi "Sam"' })
    expect(JSON.parse(renderTemplateValue('{"where":{{input.where|json}},"s":"{{input.s|json_inner}}"}', { where: [{ f: 'a' }], s: 'q"' }) as string)).toEqual({ where: [{ f: 'a' }], s: 'q"' })
  })
  it('non-JSON templates and whole tokens behave as before', () => {
    expect(renderTemplateValue('users/{{input.id}}', { id: 'a"b' })).toBe('users/a"b')
    expect(renderTemplateValue('{{input.n}}', { n: 3 })).toBe(3)
    expect(renderTemplateValue('Hello "{{input.name}}"', { name: 'x"y' })).toBe('Hello "x"y"')
    expect(renderTemplateValue('{"a":"{{input.missing}}"}', {})).toBe('{"a":""}')
  })
})
