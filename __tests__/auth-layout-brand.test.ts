/**
 * The signed-out pages' brand panel (app/(auth)/layout.tsx): the website's
 * look, with sandbox copy only on usertasks.com (cloud). A self-hosted
 * install's sign-in is neutral: no "Try UserTasks", no sandbox, no links to
 * the marketing site. Copy: lib/site-copy/sign-in.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import AuthLayout from '@/app/(auth)/layout'
import { SIGN_IN_BRAND, signInBrand } from '@/lib/site-copy/sign-in'

afterEach(() => { vi.unstubAllEnvs() })

function render(mode: 'cloud' | 'self_hosted') {
  vi.stubEnv('DEPLOYMENT_MODE', mode)
  return renderToStaticMarkup(createElement(AuthLayout, null, createElement('form', { id: 'the-form' })))
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ')

describe('auth layout brand panel', () => {
  it('cloud: the Try UserTasks sandbox, with the heading accent in GradientText', () => {
    const html = render('cloud')
    const copy = SIGN_IN_BRAND.cloud
    expect(signInBrand(true)).toBe(copy)
    expect(text(html)).toContain(copy.tagline)
    expect(text(html)).toContain(copy.intro)
    expect(html).toContain(`<span class="s-gradient-text">${copy.headingAccent}</span>`)
    for (const point of copy.points) expect(text(html)).toContain(point)
    expect(html).toContain(`href="${copy.link!.href}"`)
    // The wordmark goes back to the website.
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*aria-label="UserTasks home"|<a [^>]*aria-label="UserTasks home"[^>]*href="\/"/)
    expect(html).toContain('id="the-form"')
  })

  it('self-hosted: neutral copy, no sandbox wording and no marketing links', () => {
    const html = render('self_hosted')
    const copy = SIGN_IN_BRAND.selfHosted
    expect(signInBrand(false)).toBe(copy)
    expect(text(html)).toContain(copy.intro)
    expect(html).toContain(`<span class="s-gradient-text">${copy.headingAccent}</span>`)
    expect(html).not.toMatch(/sandbox|Try UserTasks|usertasks\.com|evaluation/i)
    expect(html).not.toMatch(/<a [^>]*href="\/(install|try)?"/)
    expect(html).toContain('id="the-form"')
  })

  it('draws the website splash, Inter headlines and one h1 per page (the form\'s own)', () => {
    const html = render('cloud')
    expect(html).toMatch(/class="site s-on-dark s-splash ut-auth-brand"/)
    // The brand headline is not a heading; each page's form brings its own h1.
    expect(html).not.toMatch(/<h[1-6][\s>]/)
    expect(html).not.toMatch(/class="[^"]*\bfont-display\b/)
    const source = ['app/(auth)/layout.tsx', 'app/(auth)/auth-heading.tsx', 'app/(auth)/login/login-form.tsx'].map((f) => readFileSync(f, 'utf8')).join('\n')
    expect(source).not.toMatch(/font-display|headings="display"/)
  })

  it('every heading accent is the closing words of its heading', () => {
    for (const copy of Object.values(SIGN_IN_BRAND)) {
      expect(copy.heading.endsWith(copy.headingAccent)).toBe(true)
      expect(copy.headingAccent.length).toBeLessThan(copy.heading.length)
    }
  })
})
