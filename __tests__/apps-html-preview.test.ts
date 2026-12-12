import { describe, expect, it } from 'vitest'
import { cleanPreviewHtml, htmlPreviewDoc, HTML_PREVIEW_SANDBOX } from '@/lib/apps/html-preview'
import { formatColumnValue } from '@/lib/apps/field-format'
import { columnFormatSchema } from '@/lib/apps/schema'

describe('sandboxed HTML preview', () => {
  const evil = '<div style="color:red" onclick="steal()">Hi <b>Ada</b></div><script>alert(1)</script><img src="https://x/y.png" onerror="x()"><a href="javascript:alert(1)">l</a><iframe src="https://e"></iframe><meta http-equiv="refresh" content="0;url=https://e"><base href="https://e/"><form action="https://e"><input name="p"></form>'
  it('keeps the look (styles, images) and removes anything that runs, navigates or embeds', () => {
    const out = cleanPreviewHtml(evil)
    expect(out).toContain('style="color:red"')
    expect(out).toContain('<b>Ada</b>')
    expect(out).toContain('src="https://x/y.png"')
    for (const bad of ['<script', 'alert(1)', 'onclick', 'onerror', 'javascript:', '<iframe', 'http-equiv', '<base', '<form', '<input']) expect(out.toLowerCase()).not.toContain(bad.toLowerCase())
  })
  it('the document carries a CSP with no scripts / frames / forms; the frame sandbox allows no scripts or same origin', () => {
    const doc = htmlPreviewDoc('<p>x</p>')
    expect(doc).toContain("default-src 'none'")
    expect(doc).toContain("form-action 'none'")
    expect(doc).toContain('<base target="_blank">')
    expect(HTML_PREVIEW_SANDBOX).not.toMatch(/allow-scripts|allow-same-origin|allow-forms/)
  })
  it('in grids and cards an html field shows its text', () => {
    expect(formatColumnValue('html', '<h1>Spring sale</h1><p>20% off</p>', columnFormatSchema.parse({ format: 'html' }))!.value).toMatch(/Spring sale\s+20% off/)
  })
})
