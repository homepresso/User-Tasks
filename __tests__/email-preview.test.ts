/**
 * EmailPreview (components/email-templates/email-preview.tsx): the sandboxed
 * iframe (no scripts, srcdoc escaped as an attribute, CSP, active content
 * stripped), the From / To / subject header, the plain-text tab, loading and
 * error states — and the template editor's preview pane rendering with it.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EmailPreview, emailPreviewDocument } from '@/components/email-templates/email-preview'
import { EmailPreviewFrame } from '@/components/email-templates/email-preview-frame'
import { renderEmailTemplate } from '@/lib/email-editor/render'
import { sampleValues, templateVariables } from '@/lib/email-editor/variables'

const EVIL = '<p>Hi</p><script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">x</a><iframe src="https://evil.example"></iframe><form action="https://evil.example"><input></form><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">"\'><script>alert(4)</script>'

function iframeOf(markup: string): string {
  const m = /<iframe\b[^>]*>/.exec(markup)
  expect(m).toBeTruthy()
  return m![0]
}

describe('EmailPreview sandbox', () => {
  it('builds a document with no active content and a no-script CSP', () => {
    const doc = emailPreviewDocument({ html: EVIL, subject: 'S' })
    expect(doc).not.toMatch(/<script/i)
    expect(doc).not.toMatch(/onerror/i)
    expect(doc).not.toMatch(/javascript:/i)
    expect(doc).not.toMatch(/<iframe/i)
    expect(doc).not.toMatch(/<form/i)
    expect(doc).not.toMatch(/http-equiv="refresh"/i)
    expect(doc).not.toMatch(/<base href/i)
    expect(doc).toContain("script-src 'none'")
    expect(doc).toContain("default-src 'none'")
    expect(doc).toContain("connect-src 'none'")
  })

  it('remote images follow the image policy (https / data, or data only when blocked)', () => {
    expect(emailPreviewDocument({ html: '<img src="https://x/y.png">', subject: '' })).toContain('img-src data: cid: https: http:')
    expect(emailPreviewDocument({ html: '<img src="https://x/y.png">', subject: '', remoteImages: false })).toContain('img-src data: cid;'.replace(';', '') )
    expect(emailPreviewDocument({ html: '', subject: '', remoteImages: false })).not.toContain('https:')
  })

  it('renders an iframe with sandbox="" and the document escaped inside srcdoc', () => {
    const markup = renderToStaticMarkup(createElement(EmailPreview, { html: EVIL, subject: '"><script>alert(5)</script>', from: 'Ops <ops@example.com>', to: 'a@example.com' }))
    const iframe = iframeOf(markup)
    expect(iframe).toContain('sandbox=""')
    expect(iframe).toContain('referrerPolicy="no-referrer"'.toLowerCase().replace('referrerpolicy', 'referrerPolicy'))
    // The whole document sits in ONE attribute: no raw quote or tag can end it early.
    const srcdoc = /srcDoc="([^"]*)"/i.exec(iframe)?.[1] ?? ''
    expect(srcdoc.length).toBeGreaterThan(100)
    expect(srcdoc).not.toContain('<')
    expect(srcdoc).toContain('&lt;!doctype html&gt;')
    // Nothing executable anywhere in the page markup.
    expect(markup).not.toMatch(/<script/i)
    // The header values are escaped twice over (HTML in the doc, then the attribute).
    expect(srcdoc).toContain('&amp;lt;script&amp;gt;alert(5)')
    expect(srcdoc).toContain('Ops &amp;lt;ops@example.com&amp;gt;')
    expect(srcdoc).toContain('to a@example.com')
  })

  it('the header shows From / To / subject / preheader', () => {
    const doc = emailPreviewDocument({ html: '<p>x</p>', subject: 'Your order', preheader: 'Ships today', from: 'Shop <s@example.com>', to: 'jordan@example.com' })
    expect(doc).toContain('Your order')
    expect(doc).toContain('Shop &lt;s@example.com&gt; · to jordan@example.com')
    expect(doc).toContain('Ships today')
    expect(emailPreviewDocument({ html: '<p>x</p>', subject: 'S' })).toContain('UserTasks · to me')
  })

  it('plain text is shown as text (never as HTML) with the HTML / Plain text switch', () => {
    const markup = renderToStaticMarkup(createElement(EmailPreview, { html: '<p>x</p>', subject: 'S', text: '<b>bold?</b>\nline 2', initialPart: 'text' }))
    expect(markup).toContain('data-email-preview-text')
    expect(markup).toContain('&lt;b&gt;bold?&lt;/b&gt;')
    expect(markup).not.toContain('<iframe')
    expect(markup).toContain('Plain text')
    // No text part: no switch.
    expect(renderToStaticMarkup(createElement(EmailPreview, { html: '<p>x</p>', subject: 'S' }))).not.toContain('Plain text')
  })

  it('loading and error states', () => {
    const loading = renderToStaticMarkup(createElement(EmailPreview, { html: '', subject: '', loading: true }))
    expect(loading).toContain('data-email-preview-loading')
    expect(loading).toContain('aria-busy="true"')
    const error = renderToStaticMarkup(createElement(EmailPreview, { html: '<p>x</p>', subject: 'S', error: 'Template not found' }))
    expect(error).toContain('role="alert"')
    expect(error).toContain('Template not found')
    expect(error).not.toContain('<iframe')
  })

  it('EmailPreviewFrame is the same component (older imports keep working)', () => {
    expect(EmailPreviewFrame).toBe(EmailPreview)
  })
})

describe('template editor preview rendering', () => {
  it('renders the draft with sample values: escaped values, raw *_html sanitised, in the sandboxed frame', () => {
    const subject = 'Approval: {{request_title}}'
    const html = '<p>Hello {{requester}}</p><div>{{{notes_html}}}</div><a href="{{task_url}}">Open</a>'
    const variables = templateVariables({ subject, html_body: html })
    const samples = sampleValues(variables, { requester: '<img src=x onerror=alert(1)>', notes_html: '<b>ok</b><script>bad()</script>', request_title: 'Laptop' }, 'https://app.example.com')
    const rendered = renderEmailTemplate({ subject, html_body: html, text_body: 'Hello {{requester}}' }, { variables: samples })
    expect(rendered.subject).toBe('Approval: Laptop')
    expect(rendered.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(rendered.html).toContain('<b>ok</b>')
    expect(rendered.html).not.toContain('<script>')
    const markup = renderToStaticMarkup(createElement(EmailPreview, { html: rendered.html, subject: rendered.subject, text: rendered.text, from: 'UserTasks <noreply@example.com>', to: 'me@example.com' }))
    const iframe = iframeOf(markup)
    expect(iframe).toContain('sandbox=""')
    expect(iframe).toContain('Approval: Laptop')
    expect(markup).toContain('Plain text')
  })
})
