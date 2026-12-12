import type { Metadata } from "next"
import { HomePage } from "@/components/site/home-page"
import { publicBaseUrl } from "@/lib/deployment"
import { HOME_AGENTS, HOME_BUILD, HOME_DEPLOY, HOME_META, HOME_PROOF, HOME_SECURITY } from "@/lib/site-copy"
import { repositoryUrl } from "@/lib/site-links"
import { jsonLdHtml, pageMetadata, siteGraph } from "@/lib/seo/site"

/**
 * The cloud home page (`/`): metadata, JSON-LD and the page. Rendered
 * statically by app/page.tsx (signed-out visitors on the apex, cached with
 * s-maxage) and dynamically by app/landing-gate (requests the proxy sends
 * there: a session cookie, a workspace address, self-hosted mode).
 * Everything here is derived from the copy in lib/site-copy/home.ts.
 */

export const HOME_METADATA: Metadata = {
  ...pageMetadata({ path: HOME_META.path, title: HOME_META.title, description: HOME_META.description, socialTitle: HOME_META.socialTitle }),
  robots: { index: true, follow: true, googleBot: { index: true, follow: true, "max-image-preview": "large", "max-snippet": -1, "max-video-preview": -1 } },
}

/** The SoftwareApplication feature list: the homepage's own section items, so it never drifts from the page. */
export const HOME_FEATURES: string[] = [
  ...HOME_DEPLOY.options.map((option) => `${option.title} deployment`),
  ...HOME_SECURITY.capabilities.map((capability) => capability.title),
  ...HOME_BUILD.tabs.map((tab) => tab.title),
  HOME_AGENTS.build.title,
  HOME_AGENTS.work.title,
  "REST API, TypeScript SDK, MCP server and CLI",
  "Config as code",
]

export function homeJsonLd(baseUrl: string, repoUrl: string | null) {
  return [
    ...siteGraph(baseUrl, { description: HOME_META.description, repoUrl, featureList: HOME_FEATURES }),
    { "@type": "WebPage", "@id": `${baseUrl}/#webpage`, url: baseUrl, name: HOME_META.title, description: HOME_META.description, inLanguage: "en", isPartOf: { "@id": `${baseUrl}/#website` }, about: { "@id": `${baseUrl}/#software` } },
    { "@type": "FAQPage", "@id": `${baseUrl}/#faq`, mainEntity: HOME_PROOF.faqs.map((faq) => ({ "@type": "Question", name: faq.question, acceptedAnswer: { "@type": "Answer", text: faq.answer } })) },
    // codeRepository belongs to SoftwareSourceCode, not SoftwareApplication.
    ...(repoUrl
      ? [{ "@type": "SoftwareSourceCode", "@id": `${baseUrl}/#source`, name: "UserTasks", codeRepository: repoUrl, license: "https://www.apache.org/licenses/LICENSE-2.0", programmingLanguage: "TypeScript", targetProduct: { "@id": `${baseUrl}/#software` } }]
      : []),
  ]
}

export function HomeLanding() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(homeJsonLd(publicBaseUrl(), repositoryUrl())) }} />
      <HomePage />
    </>
  )
}
