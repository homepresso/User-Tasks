/**
 * Stored XSS through the email Design tab (2026-11-28 pass). A template's
 * design travels in a comment at the end of its HTML; readDesign gave its
 * blocks back verbatim, and the Design tab (the default tab when the HTML is
 * still what the design generates) put a text / footer / column block's html
 * straight into a contentEditable's innerHTML. The generated HTML is
 * sanitised, so the comparison that makes a design "editable" still passed
 * for a design whose block carried <img src=x onerror=…>: opening the
 * template ran the handler in the app's origin (CSP allows inline handlers).
 * readDesign now returns sanitised rich text, and the field sanitises again
 * before writing innerHTML.
 */
import { describe, expect, it } from 'vitest'
import { designToHtml, emptyDesign, readDesign, type EmailDesign } from '@/lib/email-editor/blocks'

const PAYLOAD = '<p>Hello</p><img src=x onerror="alert(document.cookie)"><svg/onload=alert(1)><a href="javascript:alert(1)">x</a>'

function crafted(): EmailDesign {
  const design = emptyDesign()
  design.blocks = [
    { id: 'b1', type: 'text', html: PAYLOAD },
    { id: 'b2', type: 'columns', left: PAYLOAD, right: '<p>ok</p>' },
    { id: 'b3', type: 'footer', html: PAYLOAD },
  ]
  return design
}

describe('readDesign never hands back unsafe rich text', () => {
  it('a crafted design stays editable but its rich text is sanitised', () => {
    const html = designToHtml(crafted())
    const { design, editable } = readDesign(html)
    expect(editable).toBe(true)
    const texts = (design?.blocks ?? []).flatMap((b) => {
      const r = b as Record<string, unknown>
      return [r.html, r.left, r.right].filter((v): v is string => typeof v === 'string')
    })
    expect(texts.length).toBe(4)
    for (const text of texts) {
      expect(text).not.toMatch(/onerror|onload|<img|<svg|javascript:/i)
    }
    expect(texts[0]).toContain('<p>Hello</p>')
  })

  it('a non-string rich-text field becomes an empty string', () => {
    const design = emptyDesign()
    design.blocks = [{ id: 'b1', type: 'text', html: { toString: () => '<img src=x onerror=alert(1)>' } as unknown as string }]
    const { design: read } = readDesign(designToHtml({ ...design, blocks: [{ id: 'b1', type: 'text', html: '' }] }).replace(/<!--ut-design:v1:[^>]*-->/, `<!--ut-design:v1:${Buffer.from(JSON.stringify({ version: 1, settings: design.settings, blocks: [{ id: 'b1', type: 'text', html: { a: 1 } }] })).toString('base64')}-->`))
    const block = read?.blocks[0] as { html?: unknown } | undefined
    expect(typeof block?.html).toBe('string')
  })
})
