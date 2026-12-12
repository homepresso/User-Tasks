import type { Faq } from '@/lib/site-copy'
import { publicBaseUrl } from '@/lib/deployment'
import { breadcrumbNode, faqNode, jsonLdHtml, webPageNode } from '@/lib/seo/site'

/**
 * Structured data for a public page: the WebPage, its breadcrumb under the
 * home page and, when the page shows questions, the FAQPage. The site graph
 * (organisation, product) comes from the marketing layout.
 */
export function PageJsonLd({ path, name, description, crumb, faqs }: { path: string; name: string; description: string; crumb: string; faqs?: Faq[] }) {
  const baseUrl = publicBaseUrl()
  const nodes = [
    webPageNode(baseUrl, path, { name, description }),
    breadcrumbNode(baseUrl, [{ name: crumb, path }]),
    ...(faqs?.length ? [faqNode(faqs)] : []),
  ]
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(nodes) }} />
}
