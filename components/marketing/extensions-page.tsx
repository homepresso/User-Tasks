import Link from "next/link"
import { CtaBand } from "@/components/site/cta-band"
import { PAGE_CLOSES } from "@/lib/site-copy/closing"
import { ArrowRight, Cpu, FileKey2, GitBranch, Headset, Layers, LifeBuoy, Puzzle, Server, ShieldCheck, WifiOff } from "lucide-react"
import { ExtensionsBrowser } from "@/components/marketing/extensions-browser"
import { DocLinks, FaqList, MarketingFooter, MarketingHeader } from "@/components/marketing/marketing-ui"
import { publicBaseUrl } from "@/lib/deployment"
import { breadcrumbNode, faqNode, jsonLdHtml, webPageNode } from "@/lib/seo/site"
import {
  EXTENSIONS, EXTENSIONS_FAQS, EXTENSIONS_PAGE, EXTENSIONS_UPDATED, LICENSING_FACTS, STATUS_LABEL,
  extensionProductNode, type Extension, type ExtensionId, type ExtensionStatus,
} from "@/lib/seo/extensions"
import { SHAREPOINT_TRIAL } from "@/lib/seo/sharepoint-facts"
import { CATALOGUE, EXTENSION_CATEGORIES, catalogueItemNode, type CatalogueIcon, type CatalogueItem } from "@/lib/seo/extensions-catalogue"
import { SUPPORT_PAGE } from "@/lib/seo/support"
import { GradientText, Heading, Section, SiteRoot, Split, Stack, Text } from "@/components/site/primitives"
import { Hero } from "@/components/site/hero"

/**
 * /extensions and /extensions/<id>: the paid extensions to the open-source
 * core (lib/seo/extensions.ts). SharePoint keeps its own page, /sharepoint;
 * the index lists it with the others and links there. Each extension's
 * badge, calls to action and structured-data offer follow its one `status`
 * field, so flipping "Coming soon" to "Available" is a one-line change.
 */

const ICONS: Record<ExtensionId, typeof Server> = { sharepoint: Server, infrastructure: Layers, processing: Cpu }

const TRADEMARKS = "UserTasks is an independent open-source project and is not affiliated with or endorsed by Microsoft or Nintex. SharePoint, SharePoint Designer, InfoPath, Microsoft 365, Microsoft Entra ID, Azure and AD FS are trademarks of the Microsoft group of companies; Nintex, Amazon S3, Google Cloud Storage and other product names are trademarks of their respective owners."

/** "Available" or "Coming soon", from the extension's status field. */
export function StatusBadge({ status, tone = "light" }: { status: ExtensionStatus; tone?: "light" | "dark" }) {
  const available = status === "available"
  const style = available
    ? tone === "dark" ? "bg-(color:--site-accent)/15 text-(color:--site-accent) ring-(color:--site-accent)/35" : "bg-(color:--site-accent-wash) text-(color:--site-accent-ink) ring-(color:--site-accent)/40"
    : tone === "dark" ? "bg-(color:--site-dark-bg-raised) text-(color:--site-dark-fg-body) ring-(color:--site-dark-line)" : "bg-(color:--site-bg-muted) text-(color:--site-fg-body) ring-(color:--site-line-strong)"
  return <span data-extension-status={status} className={`inline-flex items-center rounded-(--site-radius-sm) px-2 py-0.5 text-xs font-semibold leading-4 ring-1 ${style}`}>{STATUS_LABEL[status]}</span>
}

/** The call to action for an extension: its page (and trial) when available, early access while coming soon. */
function primaryAction(extension: Extension, onIndex: boolean): { href: string; label: string } {
  if (extension.status === "available") {
    if (extension.id === "sharepoint") return onIndex ? { href: extension.href, label: "See the SharePoint extension" } : { href: SHAREPOINT_TRIAL.path, label: `Start a ${SHAREPOINT_TRIAL.days}-day free trial` }
    return onIndex ? { href: extension.href, label: `See the ${extension.name} extension` } : { href: "/contact", label: "Buy or ask a question" }
  }
  return { href: "/contact", label: extension.status === "early-access" ? "Talk to us about this add-on" : "Get notified when it’s available" }
}

function Price({ extension, size = "md" }: { extension: Extension; size?: "md" | "lg" }) {
  return (
    <div>
      <p className="s-heading" data-size={size === "lg" ? "h1" : "h2"}>{extension.price.amount}<span className="ml-1 text-base font-semibold tracking-normal text-(color:--site-fg-muted)">{extension.price.currency}</span></p>
      <p className="mt-1 text-sm text-(color:--site-fg-body)">{extension.price.unit}</p>
    </div>
  )
}

const CATALOGUE_ICONS: Record<CatalogueIcon, typeof Server> = { server: Server, layers: Layers, cpu: Cpu, lifebuoy: LifeBuoy, headset: Headset, puzzle: Puzzle }

const CATEGORY_LABEL = Object.fromEntries(EXTENSION_CATEGORIES.map((category) => [category.id, category.label])) as Record<string, string>

/** One gallery card: icon, status, name, one line, price and where it goes. */
function CatalogueCard({ item }: { item: CatalogueItem }) {
  const Icon = CATALOGUE_ICONS[item.icon]
  const headingId = `extension-card-${item.id}`
  return (
    <article aria-labelledby={headingId} className="s-card h-full grid-rows-[auto_auto_auto_1fr_auto] p-6" data-extension={item.id} data-extension-category={item.category}>
      <div className="flex items-start justify-between gap-3">
        <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
        <StatusBadge status={item.status} />
      </div>
      <p className="m-0 mt-2 text-xs font-medium text-(color:--site-fg-muted)">{CATEGORY_LABEL[item.category]}</p>
      <h3 id={headingId} className="s-heading" data-size="h3">
        <Link href={item.href} className="text-inherit no-underline outline-none after:absolute after:inset-0 after:rounded-(--site-radius-lg) focus-visible:after:ring-2 focus-visible:after:ring-(color:--site-accent-ink)" data-testid={`extension-cta-${item.id}`}>{item.name}</Link>
      </h3>
      <p className="s-small">{item.summary}</p>
      <div className="mt-4 flex items-end justify-between gap-3 border-t border-(color:--site-line) pt-5">
        <div data-extension-price>
          {item.price ? (
            <p className="s-heading" data-size="h3">
              {item.price.from && <span className="mr-1 text-sm font-semibold text-(color:--site-fg-muted)">from</span>}
              {item.price.amount}<span className="text-sm font-semibold text-(color:--site-fg-muted)">/{item.price.per}</span>
              <span className="ml-1 text-xs font-semibold text-(color:--site-fg-muted)">{item.price.currency}</span>
            </p>
          ) : <p className="s-heading" data-size="h3">Contact us</p>}
          {item.price?.detail && <p className="m-0 text-xs text-(color:--site-fg-muted)">{item.price.detail}</p>}
        </div>
        <span aria-hidden="true" className="inline-flex items-center gap-1 text-sm font-semibold text-(color:--site-link)">Details <ArrowRight size={14} /></span>
      </div>
    </article>
  )
}

const LICENSING_ICONS = [GitBranch, WifiOff, FileKey2, ShieldCheck]

export function ExtensionsPage() {
  const baseUrl = publicBaseUrl()
  const path = EXTENSIONS_PAGE.path
  const jsonLd = [
    webPageNode(baseUrl, path, { name: EXTENSIONS_PAGE.title, description: EXTENSIONS_PAGE.description, updated: EXTENSIONS_UPDATED, type: "CollectionPage" }),
    breadcrumbNode(baseUrl, [{ name: EXTENSIONS_PAGE.eyebrow, path }]),
    {
      "@type": "ItemList",
      "@id": `${baseUrl}${path}#extensions`,
      name: "UserTasks extensions",
      itemListElement: CATALOGUE.map((item, index) => ({ "@type": "ListItem", position: index + 1, item: catalogueItemNode(baseUrl, item) })),
    },
    faqNode(EXTENSIONS_FAQS),
  ]
  const browserItems = CATALOGUE.map((item) => ({ key: item.id, category: item.category, text: [item.name, item.summary, CATEGORY_LABEL[item.category], ...item.keywords].join(" ").toLowerCase() }))

  return (
    <SiteRoot>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(jsonLd) }} />
      <MarketingHeader />
      <main id="main">
        <Hero
          crumbs={["Extensions"]}
          heading={<>An open-source core. <GradientText>Extensions when you need more.</GradientText></>}
          intro={<>UserTasks is open source under <strong className="text-(color:--site-dark-fg)">Apache-2.0</strong> and complete on its own. Extensions add what some organizations need on top: integrations such as SharePoint Server, platform add-ons for your own infrastructure and runners, and services from the team that builds UserTasks.</>}
          facts={["Core: Apache-2.0, free to run", "Licences verified offline, air-gapped ready", "Prices in USD"]}
        />

        <Section id="extensions" label="Extensions catalogue">
          <h2 className="s-sr-only">Extensions catalogue</h2>
          <ExtensionsBrowser items={browserItems} cards={CATALOGUE.map((item) => <CatalogueCard key={item.id} item={item} />)} categories={EXTENSION_CATEGORIES.map(({ id, label }) => ({ id, label }))} />
        </Section>

        <Section tone="muted" label="What an extension is">
          <Split ratio="wide-right">
            <Stack>
              <Heading id="summary-title">What an extension is</Heading>
              <Text>{EXTENSIONS_PAGE.definition}</Text>
              <Text>Support plans and consulting are listed here too. <Link href={SUPPORT_PAGE.path} className="s-link">See the support plans</Link>.</Text>
            </Stack>
            <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2">
              {LICENSING_FACTS.map((fact, index) => {
                const Icon = LICENSING_ICONS[index % LICENSING_ICONS.length]
                return (
                  <li key={fact} className="s-card" data-reveal>
                    <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
                    <p className="s-small">{fact}</p>
                  </li>
                )
              })}
            </ul>
          </Split>
        </Section>

        <FaqList faqs={EXTENSIONS_FAQS} />

        <Section tight label="More about extensions">
          <DocLinks links={[
            { href: "/sharepoint", label: "SharePoint extension" },
            { href: SUPPORT_PAGE.path, label: "Support plans" },
            { href: "/docs/self-hosting/licensing", label: "Licences for paid extensions (docs)" },
            { href: "/docs/developers/extensions", label: "How extensions work (docs)" },
            { href: "/open-source", label: "Open source" },
            { href: "/contact", label: "Contact us" },
          ]} />
          <p className="mt-8 text-xs leading-5 text-(color:--site-fg-muted)">{TRADEMARKS}</p>
        </Section>
        <CtaBand heading={PAGE_CLOSES.extensions.heading} intro={PAGE_CLOSES.extensions.intro} actions={[PAGE_CLOSES.extensions.primary, PAGE_CLOSES.extensions.secondary]} />
      </main>
      <MarketingFooter />
    </SiteRoot>
  )
}
