/**
 * Edition status, stated the same way everywhere: UserTasks is self-hosted;
 * usertasks.com is Try UserTasks, a free sandbox for evaluation. No "beta",
 * "production-ready" or "UserTasks Cloud" wording, and never a fake schema
 * field: structured data says it in description text only.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SiteNav } from '@/components/site'
import { SharePointPage } from '@/components/marketing/sharepoint-page'
import { getDocPage } from '@/lib/docs/registry'
import { buildLlmsFullTxt, buildLlmsTxt } from '@/lib/seo/llms'
import { SHAREPOINT_KEY_FACTS } from '@/lib/seo/sharepoint-facts'
import { EDITION_STATUS, siteGraph } from '@/lib/seo/site'
import { SEO_PAGES } from '@/lib/seo-pages'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '/' }))
vi.mock('next/image', () => ({ default: ({ src, alt }: { src: unknown; alt: string }) => createElement('img', { src: String((src as { src?: string })?.src ?? src), alt }) }))

const BASE = 'https://usertasks.com'
const OLD_WORDING = /\bbeta\b|production-ready|UserTasks Cloud|cloud edition|\bour cloud\b|Start free/i

describe('edition status: self-hosted, with a sandbox for evaluation', () => {
  beforeEach(() => {
    vi.stubEnv('DEPLOYMENT_MODE', 'cloud')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('draws no edition badge in the header', () => {
    const html = renderToStaticMarkup(createElement(SiteNav))
    expect(html).not.toContain('data-edition=')
  })

  it('on /sharepoint: no edition badges and no old wording', () => {
    const html = renderToStaticMarkup(SharePointPage())
    expect(html).not.toContain('data-edition=')
    expect(html).not.toMatch(OLD_WORDING)
    expect(SHAREPOINT_KEY_FACTS.find((fact) => fact.label === 'Deployment')!.value).toMatch(/^Self-hosted next to the farm/)
  })

  it('guides that compare the sandbox and self-hosted say what each is for', () => {
    for (const slug of ['on-premises-workflow-automation', 'open-source-workflow-engine']) {
      const comparison = SEO_PAGES.find((page) => page.slug === slug)!.comparison!
      expect(comparison.columns, slug).toContain('Try UserTasks sandbox')
      const purpose = comparison.rows.find((row) => row[0] === 'What it is for')
      expect(purpose, slug).toBeDefined()
      expect(purpose!.join(' ')).toMatch(/Evaluation/)
      expect(JSON.stringify(comparison)).not.toMatch(OLD_WORDING)
    }
  })

  it('says it in the docs: self-hosting overview and the sandbox quickstart', () => {
    expect(getDocPage('self-hosting')!.body).toMatch(/UserTasks is self-hosted/)
    expect(getDocPage('quickstart/cloud')!.body).toMatch(/The sandbox is for evaluation/)
    expect(getDocPage('quickstart/cloud')!.body).not.toMatch(OLD_WORDING)
  })

  it('tells AI assistants the same, and keeps the status out of schema fields', () => {
    for (const text of [buildLlmsTxt(BASE), buildLlmsFullTxt(BASE)]) {
      expect(text).toContain('Status: UserTasks is self-hosted')
      expect(text).toContain('free hosted sandbox for evaluation')
    }
    expect(EDITION_STATUS.short).toBe('UserTasks is self-hosted; Try UserTasks is a free sandbox for evaluation.')
    const software = siteGraph(BASE, { description: 'x' }).find((node) => node['@type'] === 'SoftwareApplication')!
    expect(JSON.stringify(software)).not.toMatch(/"(releaseStatus|availability|beta)"\s*:/i)
    expect(JSON.stringify(software)).not.toMatch(OLD_WORDING)
    expect((software.offers as { description: string }).description).toMatch(/Apache-2\.0.*self-host.*sandbox/)
  })
})
