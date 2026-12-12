/**
 * Site revamp, Phase 5: /deployment, /security, /open-source and /enterprise.
 * Each page renders one h1, its FAQ as structured data, only internal links
 * that resolve, and the facts the approved copy promises. The interim 302s
 * that pointed these paths elsewhere are gone, and every page is listed in
 * PUBLIC_PAGES (sitemap and llms.txt).
 */
import { existsSync, readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DeploymentPage } from '@/components/site/deployment-page'
import { EnterprisePage } from '@/components/site/enterprise-page'
import { OpenSourcePage } from '@/components/site/open-source-page'
import { SecurityPage } from '@/components/site/security-page'
import { getDocPage } from '@/lib/docs/registry'
import { PUBLIC_PAGES } from '@/lib/seo/public-pages'
import { REPOSITORY_URL } from '@/lib/site-links'

vi.stubEnv('NEXT_PUBLIC_REPOSITORY_URL', '')
afterAll(() => { vi.unstubAllEnvs() })

const PAGES = {
  '/deployment': DeploymentPage,
  '/security': SecurityPage,
  '/open-source': OpenSourcePage,
  '/enterprise': EnterprisePage,
} as const

const render = (path: keyof typeof PAGES) => renderToStaticMarkup(createElement(PAGES[path]))

/** True when an internal path is a page in this app (route groups ignored) or a docs page. */
function resolves(path: string): boolean {
  if (path.startsWith('/docs/')) return Boolean(getDocPage(path.slice('/docs/'.length)))
  if (['/login', '/', '/sitemap.xml'].includes(path)) return true
  const segments = path.replace(/^\//, '')
  return ['app', 'app/(marketing)'].some((root) => existsSync(`${root}/${segments}/page.tsx`))
}

describe('Phase 5 pages', () => {
  for (const path of Object.keys(PAGES) as Array<keyof typeof PAGES>) {
    describe(path, () => {
      const html = render(path)

      it('has one h1, FAQ structured data and no em dashes', () => {
        expect(html.match(/<h1[\s>]/g)?.length).toBe(1)
        expect(html).toContain('"@type":"FAQPage"')
        expect(html).toContain('"@type":"BreadcrumbList"')
        expect(html).not.toMatch(/[—–]/)
        expect(html).not.toMatch(/\bbeta\b|production-ready|learn more/i)
      })

      it('links only to internal pages that exist', () => {
        const hrefs = [...html.matchAll(/href="(\/[^"#?]*)/g)].map((m) => m[1])
        expect(hrefs.length).toBeGreaterThan(3)
        const broken = [...new Set(hrefs)].filter((href) => !resolves(href))
        expect(broken).toEqual([])
      })

      it('is in the sitemap and llms.txt list, with no interim redirect', () => {
        expect(PUBLIC_PAGES.some((page) => page.path === path)).toBe(true)
        expect(existsSync('lib/seo/interim-redirects.ts')).toBe(false)
        expect(readFileSync('next.config.ts', 'utf8')).not.toContain(`source: "${path}"`)
      })
    })
  }

  it('/deployment: every option with its install guides, and air-gapped as its own section', () => {
    const html = render('/deployment')
    for (const id of ['air-gapped', 'on-premises', 'kubernetes', 'private-cloud', 'multi-cloud-and-hybrid']) {
      expect(html, id).toContain(`id="${id}"`)
      expect(html, id).toContain(`href="#${id}"`)
    }
    for (const href of ['/install', '/docs/self-hosting/kubernetes', '/docs/self-hosting/air-gapped', '/docs/self-hosting/aws']) expect(html).toContain(`href="${href}"`)
    expect(html).toContain('Signed offline bundle')
    expect(html).toContain('No licence server')
    expect(html).toContain('./bundle.sh verify')
  })

  it('/security: off-by-default outbound calls, pinned and signed supply chain, private disclosure', () => {
    const html = render('/security')
    for (const fact of ['GALLERY_INDEX_URL', 'FONTS_REMOTE=on', 'Sigstore cosign', 'SBOM', 'Pinned dependencies', 'pinned by digest', 'pinned to a commit']) expect(html, fact).toContain(fact)
    expect(html).toContain('href="mailto:support@usertasks.com?subject=Security"')
    expect(html).toContain(`href="${REPOSITORY_URL}/security/advisories/new"`)
    expect(html).toContain(`href="${REPOSITORY_URL}/blob/main/SECURITY.md"`)
    for (const id of ['architecture-and-data-flow', 'identity', 'access-control', 'audit-and-monitoring', 'ai-controls', 'supply-chain', 'disclosure']) expect(html, id).toContain(`id="${id}"`)
  })

  it('/open-source: licence, free vs paid, run from source, contributing and governance', () => {
    const html = render('/open-source')
    expect(html).toContain('Apache-2.0')
    expect(html).toContain(`href="${REPOSITORY_URL}/blob/main/LICENSE"`)
    expect(html).toContain(`href="${REPOSITORY_URL}/blob/main/CONTRIBUTING.md"`)
    expect(html).toContain(`git clone ${REPOSITORY_URL}.git usertasks`)
    expect(html).toContain('npm run setup:local')
    expect(html).toContain('How the project is run')
    for (const href of ['/sharepoint', '/extensions/infrastructure', '/extensions/processing', '/extensions/support']) expect(html).toContain(`href="${href}"`)
  })

  it('/open-source follows a fork\'s repository override', () => {
    vi.stubEnv('NEXT_PUBLIC_REPOSITORY_URL', 'https://github.com/example/fork')
    const html = render('/open-source')
    expect(html).toContain('git clone https://github.com/example/fork.git usertasks')
    expect(html).not.toContain(REPOSITORY_URL)
    vi.stubEnv('NEXT_PUBLIC_REPOSITORY_URL', '')
  })

  it('/enterprise: community edition beside enterprise, and "Talk to us"', () => {
    const html = render('/enterprise')
    expect(html).toContain('Community edition')
    expect(html).toContain('Enterprise')
    expect(html).toMatch(/href="\/contact"[^>]*>Talk to us/)
    expect(html).not.toMatch(/\$\d/)
  })
})
