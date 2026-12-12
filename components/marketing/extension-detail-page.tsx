import Image, { type StaticImageData } from "next/image"
import Link from "next/link"
import { Hero } from "@/components/site/hero"
import { CheckList, DocLinks, FaqList, MarketingFooter, MarketingHeader, SectionHeading, Snippet } from "@/components/marketing/marketing-ui"
import { StatusBadge } from "@/components/marketing/extensions-page"
import { ScreenshotFrame } from "@/components/marketing/screenshot-frame"
import { publicBaseUrl } from "@/lib/deployment"
import { breadcrumbNode, faqNode, jsonLdHtml, webPageNode } from "@/lib/seo/site"
import { EXTENSIONS, EXTENSIONS_PAGE, EXTENSIONS_UPDATED, STATUS_LABEL, extensionProductNode, type Extension } from "@/lib/seo/extensions"
import { detailFaqs, extensionDetail, type DetailId } from "@/lib/seo/extension-details"
import infrastructureSetupWizard from "@/public/screenshots/extensions/infrastructure-setup-wizard.webp"
import infrastructureStoragePlan from "@/public/screenshots/extensions/infrastructure-storage-plan.webp"
import infrastructureDatabaseSwitch from "@/public/screenshots/extensions/infrastructure-database-switch.webp"
import infrastructureSwitchLog from "@/public/screenshots/extensions/infrastructure-switch-log.webp"
import processingSettingsCard from "@/public/screenshots/extensions/processing-settings-card.webp"
import { GradientText, Heading, Section, Split, Stack, Text } from "@/components/site/primitives"
import { DefinitionList } from "@/components/site/definition-list"

/**
 * /extensions/infrastructure and /extensions/processing: the product page of
 * a platform add-on (copy: lib/seo/extension-details.ts; name, status, price
 * and structured data: lib/seo/extensions.ts). The call to action follows the
 * one `status` field: "Request early access" (to /contact with a subject)
 * until the Enterprise edition is published, then the extension's purchase
 * path. Screenshots are real UI from a self-hosted install.
 */

const IMAGES: Record<string, StaticImageData> = {
  "infrastructure-setup-wizard.webp": infrastructureSetupWizard,
  "infrastructure-storage-plan.webp": infrastructureStoragePlan,
  "infrastructure-database-switch.webp": infrastructureDatabaseSwitch,
  "infrastructure-switch-log.webp": infrastructureSwitchLog,
  "processing-settings-card.webp": processingSettingsCard,
}


const TRADEMARKS = "Microsoft Entra ID, Microsoft 365, Exchange, Azure and AD FS are trademarks of the Microsoft group of companies; Amazon S3, Google Cloud Storage, MinIO, Kubernetes, KEDA, Prometheus and other product names are trademarks of their respective owners."

/** The call to action: early access (or coming soon) asks us; available opens the purchase path. */
export function detailAction(extension: Extension, subject: string): { href: string; label: string } {
  if (extension.status === "available") return { href: `/contact?subject=${encodeURIComponent(`${extension.name} add-on: buy`)}`, label: "Buy or ask a question" }
  return { href: `/contact?subject=${encodeURIComponent(subject)}`, label: extension.status === "early-access" ? "Talk to us about this add-on" : "Get notified when it’s available" }
}

function statusNote(extension: Extension): string {
  if (extension.status === "available") return "Available in the Enterprise edition. UserTasks itself is open source and free to self-host; the extension is the paid part."
  return `${STATUS_LABEL[extension.status]}: the Enterprise edition is being prepared for release, so the ${extension.name} add-on can't be bought or downloaded yet. Talk to us about it and we'll be in touch.`
}

function HowToNode(baseUrl: string, path: string, name: string, steps: Array<{ title: string; body: string }>): Record<string, unknown> {
  return {
    "@type": "HowTo",
    "@id": `${baseUrl}${path}#setup`,
    name,
    step: steps.map((step, index) => ({ "@type": "HowToStep", position: index + 1, name: step.title, text: step.body })),
  }
}

export function ExtensionDetailPage({ extension }: { extension: Extension }) {
  const id = extension.id as DetailId
  const detail = extensionDetail(id)
  const baseUrl = publicBaseUrl()
  const path = extension.href
  const action = detailAction(extension, detail.contactSubject)
  const others = EXTENSIONS.filter((other) => other.id !== extension.id)
  const [lead, ...gallery] = detail.screenshots
  const faqs = detailFaqs(detail, extension.status === "available")
  const jsonLd = [
    webPageNode(baseUrl, path, { name: extension.page.title, description: extension.page.description, updated: EXTENSIONS_UPDATED }),
    breadcrumbNode(baseUrl, [{ name: EXTENSIONS_PAGE.eyebrow, path: EXTENSIONS_PAGE.path }, { name: extension.name, path }]),
    extensionProductNode(baseUrl, extension),
    HowToNode(baseUrl, path, `Set up the UserTasks ${extension.name} add-on`, detail.setup),
    faqNode(faqs),
  ]

  return (
    <div className="site" data-extension-detail={id}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(jsonLd) }} />
      <MarketingHeader tone="night" />
      <main id="main">
        <Hero
          crumbs={[{ label: "Extensions", href: EXTENSIONS_PAGE.path }, extension.name]}
          heading={<>{extension.name}. <GradientText>{extension.tagline}</GradientText></>}
          intro={<>{extension.summary} <strong className="text-(color:--site-dark-fg)">{detail.heroAudience}, on self-hosted UserTasks.</strong></>}
          actions={[action, { href: "#how-it-works", label: "How it works" }]}
          facts={[`${extension.price.amount} USD ${extension.price.unit}`, "Self-hosted: the Enterprise edition", "Licence verified offline"]}
        >
          {lead && <div className="s-glow mx-auto w-full max-w-4xl"><ScreenshotFrame><div className="s-frame-crop"><Image src={IMAGES[lead.file]} alt={lead.alt} sizes="(min-width: 960px) 896px, 100vw" priority placeholder="blur" className="h-auto w-full" /></div></ScreenshotFrame></div>}
        </Hero>

        <Section tone="muted" tight label="Status">
          <div className="flex flex-wrap items-center gap-4">
            <StatusBadge status={extension.status} />
            <p id="status-title" className="m-0 min-w-[16rem] flex-1 text-sm leading-6 text-(color:--site-fg-body)" data-testid="status-note">{statusNote(extension)} {detail.selfHosted}</p>
            <Link href={action.href} className="s-button" data-variant="primary" data-testid="status-cta">{action.label}</Link>
          </div>
        </Section>

        <Section label="Who it's for">
          <Split ratio="wide-right">
            <Stack>
              <Heading id="who-title">Who it&rsquo;s for</Heading>
              <Text>{extension.audience}</Text>
            </Stack>
            <CheckList items={detail.who} />
          </Split>
        </Section>

        <Section id="how-it-works" tone="muted" label="How it works">
          <SectionHeading eyebrow="How it works" title={<span id="how-title">{id === "infrastructure" ? "One service at a time, tested, copied and verified." : "The web app queues. Workers process."}</span>} />
          <ol className="m-0 grid list-none gap-4 p-0 md:grid-cols-2">
            {detail.howItWorks.map((item, index) => (
              <li key={item.title} className="s-card" data-reveal>
                <span className="s-card-icon font-semibold" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                <h3 className="s-heading" data-size="h4">{item.title}</h3>
                <p className="s-small">{item.body}</p>
              </li>
            ))}
          </ol>
          <div className="mt-12">
            <Heading level={3} size="h4">Key capabilities</Heading>
            <div className="md:[&_.s-checks]:grid-cols-2">
              <CheckList items={extension.capabilities} />
            </div>
          </div>
        </Section>

        {detail.screenshots.length > 0 && (
          <Section label="In the product">
            <SectionHeading eyebrow="In the product" title={<span id="screens-title">{id === "infrastructure" ? "What a move looks like." : "Where you see it."}</span>}>Screenshots from a self-hosted UserTasks install.</SectionHeading>
            <div className={`grid gap-10 ${gallery.length ? "lg:grid-cols-2" : ""}`}>
              {(gallery.length ? gallery : [lead]).map((shot) => (
                <figure key={shot.file} className="m-0" data-reveal data-screenshot={shot.file}>
                  <div className="s-glow"><ScreenshotFrame><Image src={IMAGES[shot.file]} alt={shot.alt} sizes="(min-width: 1024px) 50vw, 100vw" placeholder="blur" className="h-auto w-full" /></ScreenshotFrame></div>
                  <figcaption className="s-caption">{shot.caption}</figcaption>
                </figure>
              ))}
            </div>
          </Section>
        )}

        <Section id="setup" tone="muted" label="Setup">
          <SectionHeading eyebrow="Setup" title={<span id="setup-title">Get it running.</span>}>{detail.selfHosted}</SectionHeading>
          <ol className="m-0 grid max-w-4xl list-none gap-8 p-0">
            {detail.setup.map((step, index) => (
              <li key={step.title} className="grid gap-3 sm:grid-cols-[3rem_1fr]" data-setup-step={index + 1}>
                <span className="s-card-icon font-semibold" aria-hidden="true">{index + 1}</span>
                <div className="min-w-0">
                  <h3 className="s-heading" data-size="h4">{step.title}</h3>
                  <p className="mt-1 text-sm leading-6 text-(color:--site-fg-body)">{step.body}</p>
                  {step.code && <div className="mt-3"><Snippet code={step.code} wrap /></div>}
                </div>
              </li>
            ))}
          </ol>
        </Section>

        <Section label="What stays free in the core">
          <Split ratio="wide-right">
            <Stack>
              <Heading id="free-title">What stays free in the core</Heading>
              <Text>UserTasks is open source under Apache-2.0. The add-on is the paid part; this stays free without it.</Text>
            </Stack>
            <CheckList items={detail.free} />
          </Split>
        </Section>

        <Section tone="muted" label="Security and licensing">
          <Split ratio="wide-right">
            <div className="s-sticky-head">
              <Heading id="security-title">Checked on your server, verified offline.</Heading>
            </div>
            <DefinitionList items={detail.security} />
          </Split>
        </Section>

        <Section id="pricing" label="Pricing">
          <SectionHeading eyebrow="Pricing" title={<span id="pricing-title">One price per deployment.</span>} align="center" />
          <div className="mx-auto max-w-3xl rounded-(--site-radius-xl) border border-(color:--site-line) bg-(color:--site-bg) shadow-(--site-shadow-frame)">
            <div className="grid gap-8 p-6 sm:p-10 md:grid-cols-[1fr_1.2fr]">
              <div>
                <p className="m-0 flex items-center gap-2 text-sm font-semibold text-(color:--site-fg)">{extension.name} add-on <StatusBadge status={extension.status} /></p>
                <div className="mt-3"><p className="s-heading" data-size="h1">{extension.price.amount}<span className="ml-1 text-base font-semibold tracking-normal text-(color:--site-fg-muted)">{extension.price.currency}</span></p></div>
                <p className="mt-1 text-sm text-(color:--site-fg-body)">{extension.price.unit}</p>
                <Link href={action.href} className="s-button mt-6 w-full" data-variant="primary" data-size="lg" data-testid="pricing-cta">{action.label}</Link>
                <p className="s-caption">{statusNote(extension)}</p>
              </div>
              <CheckList items={[
                "Self-hosted UserTasks only: the Enterprise edition, on your servers, on premises or air-gapped.",
                "One image with every paid extension; this licence unlocks this add-on, with no reinstall for the next one.",
                "A signed licence file, verified offline: no call home.",
                "Per deployment, per year, in USD.",
              ]} />
            </div>
          </div>
        </Section>

        <FaqList faqs={faqs} />

        <Section label="The other extensions">
          <DocLinks links={[...detail.docs, { href: "/extensions", label: "All extensions" }]} />
          <div className="mt-12">
            <Heading id="others-title" size="h3">The other extensions</Heading>
          </div>
          <ul className="m-0 mt-6 grid list-none gap-4 p-0 md:grid-cols-2">
            {others.map((other) => (
              <li key={other.id} className="grid">
                <Link href={other.href} className="s-card s-card-link h-full">
                  <span className="flex flex-wrap items-center gap-2"><span className="s-heading" data-size="h4">{other.name}</span> <StatusBadge status={other.status} /></span>
                  <span className="s-small">{other.tagline}</span>
                  <span className="text-sm font-semibold text-(color:--site-fg)">{other.price.amount} USD {other.price.unit}</span>
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-8 text-xs leading-5 text-(color:--site-fg-muted)">{TRADEMARKS}</p>
        </Section>
      </main>
      <MarketingFooter />
    </div>
  )
}
