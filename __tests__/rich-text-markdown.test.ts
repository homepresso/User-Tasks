import { describe, expect, it } from 'vitest'
import { richTextToMarkdown } from '@/lib/forms/rich-text'

describe('rich text → Markdown', () => {
  it('converts the allowlisted markup', () => {
    expect(richTextToMarkdown('<p>Hello <strong>Sam</strong> and <em>you</em></p><p>Second <s>old</s> <code>x</code></p>')).toBe('Hello **Sam** and _you_\n\nSecond ~~old~~ `x`')
    expect(richTextToMarkdown('<h3>Title</h3><ul><li>One</li><li>Two</li></ul><ol><li>A</li><li>B</li></ol>')).toBe('### Title\n\n- One\n- Two\n\n1. A\n2. B')
    expect(richTextToMarkdown('<p>See <a href="https://example.com/x">this</a></p><blockquote><p>quoted</p></blockquote>')).toBe('See [this](https://example.com/x)\n\n> quoted')
  })
  it('escapes Markdown characters in text and drops unsafe markup', () => {
    expect(richTextToMarkdown('<p>2*3 = 6_x</p><script>alert(1)</script>')).toBe('2\\*3 = 6\\_x')
    expect(richTextToMarkdown('<p><a href="javascript:alert(1)">x</a></p>')).not.toContain('javascript')
    expect(richTextToMarkdown('')).toBe('')
  })
})

describe('rich text prompt fields', () => {
  it('schema, length counted on the text, server sanitising', async () => {
    const { promptFieldSchema, WIDGET_CONFIG_SCHEMAS } = await import('@/lib/apps/schema')
    const { promptTextLength } = await import('@/lib/apps/prompt-values')
    const { checkPromptLimits, promptLimits, slotValues } = await import('@/lib/services/app-rule-actions')
    expect(promptFieldSchema.parse({ name: 'body', label: 'Body', kind: 'rich_text', output: 'markdown', toolbar: 'full', tokens: [{ token: '{{firstName}}', label: 'First name' }] }).output).toBe('markdown')
    expect(WIDGET_CONFIG_SCHEMAS.input.parse({ variable: 'b', kind: 'rich_text', output: 'html' }).kind).toBe('rich_text')
    expect(promptTextLength({ kind: 'rich_text' }, '<p><strong>Hi</strong></p>')).toBe(2)
    const rule = { then: [{ type: 'prompt', title: 'x', fields: [{ name: 'body', label: 'B', kind: 'rich_text', max_length: 5 }] }, { type: 'start_workflow', workflow_id: 'w', inputs: { body: '{{prompt.body}}' } }] }
    const action = rule.then[1] as never
    const limits = promptLimits(rule)
    const slot = Object.keys(slotValues(action, {}, limits))[0]
    const clean = checkPromptLimits(action, slotValues(action, { [slot]: '<p onclick="x()">Hi<script>alert(1)</script></p>' }, limits), limits)
    expect(clean[slot]).toBe('<p>Hi</p>')
    expect(() => checkPromptLimits(action, slotValues(action, { [slot]: '<p>Hello world</p>' }, limits), limits)).toThrow(/longer than 5/)
  })
})
