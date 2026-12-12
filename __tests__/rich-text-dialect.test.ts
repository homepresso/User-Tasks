/** Rich text: colour (named, never a style) and tables survive sanitising; Markdown options for other dialects (Northwind: ++u++, {teal}…{/}, no \_ escaping). */
import { describe, expect, it } from 'vitest'
import { RICH_TEXT_SAMPLE_COLORS, richTextToMarkdown, sanitizeRichText } from '@/lib/forms/rich-text'

const html = '<p>Hi <strong>first_name</strong>, <u>see</u> <span data-color="teal">this</span> <span data-color="Bad;color:red" style="color:red">no</span></p><table><tr><th>Class</th><th>Price</th></tr><tr><td>Pottery</td><td>$50</td></tr></table><p>end</p>'

describe('rich text colour and tables', () => {
  it('sanitising keeps a named colour and a table; drops styles and bad names', () => {
    // Only a field with colours / tables keeps them (default: as before).
    expect(sanitizeRichText(html)).not.toMatch(/<span|<table/)
    const clean = sanitizeRichText(html, { colors: true, tables: true })
    expect(clean).toContain('<span data-color="teal">this</span>')
    expect(clean).not.toMatch(/style=|Bad;color/)
    expect(clean).toContain('<table><tr><th>Class</th><th>Price</th></tr><tr><td>Pottery</td><td>$50</td></tr></table>')
    expect(sanitizeRichText('<table onclick="x"><tr><td><script>alert(1)</script>a</td></tr></table>', { tables: true })).not.toMatch(/onclick|script/)
    expect(sanitizeRichText('<p><span>plain</span></p>', { colors: true })).toBe('<p>plain</p>')
  })
  it('default Markdown is unchanged in spirit: escaping on, no underline / colour markers; tables as pipe tables', () => {
    const md = richTextToMarkdown(html)
    expect(md).toContain('**first\\_name**')
    expect(md).toContain('see this no')
    expect(md).toContain('Class | Price\n-- | --\nPottery | $50')
  })
  it('the Northwind dialect: no escaping, ++underline++, {teal}…{/}', () => {
    const md = richTextToMarkdown(html, { escape: false, underline: '++', color: '{name}…{/}' })
    expect(md).toContain('Hi **first_name**, ++see++ {teal}this{/} no')
    expect(md).toContain('Class | Price\n-- | --\nPottery | $50')
    expect(md.endsWith('end')).toBe(true)
  })
  it('a sample palette', () => {
    expect(RICH_TEXT_SAMPLE_COLORS.map((c) => c.name)).toEqual(['teal', 'coral', 'mustard', 'mint', 'grey'])
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RichTextField } from '@/components/forms/rich-text-field'
import { promptFieldSchema } from '@/lib/apps/schema'

describe('rich text field config', () => {
  it('colour and table buttons only when the field offers them; the palette styles the names', () => {
    const plain = renderToStaticMarkup(createElement(RichTextField, { id: 'b', value: '', onChange: () => {} }))
    expect(plain).not.toMatch(/Text colour|aria-label="Table"/)
    const html = renderToStaticMarkup(createElement(RichTextField, { id: 'body', value: '<p>x</p>', onChange: () => {}, config: { colors: [{ name: 'teal', hex: '#2D5D60' }], tables: true } }))
    expect(html).toMatch(/aria-label="Text colour"/)
    expect(html).toMatch(/aria-label="Table"/)
    expect(html).toMatch(/span\[data-color="teal"\]\{color:#2D5D60\}/)
  })
  it('prompt rich_text takes markdown options, colors and tables', () => {
    const f = promptFieldSchema.parse({ name: 'body', label: 'Body', kind: 'rich_text', output: 'markdown', markdown: { escape: false, underline: '++', color: '{name}…{/}' }, colors: [{ name: 'teal', hex: '#2D5D60' }], tables: true })
    expect(f.markdown).toEqual({ escape: false, underline: '++', color: '{name}…{/}' })
    expect(promptFieldSchema.safeParse({ name: 'b', label: 'B', kind: 'rich_text', colors: [{ name: 'Bad Name', hex: 'red' }] }).success).toBe(false)
  })
})
