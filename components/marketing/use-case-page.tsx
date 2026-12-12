import Link from "next/link"
import { ExternalLink } from "lucide-react"
import { CheckList, MarketingFooter, MarketingHeader, SectionHeading, Shot, Snippet, USE_CASE_ICONS } from "@/components/marketing/marketing-ui"
import { UseCaseDiagramSvg } from "@/components/marketing/use-case-diagram"
import { Button, CtaBand, FaqAccordion, Heading, Hero, Section, Split, Stack, Text } from "@/components/site"
import { publicBaseUrl } from "@/lib/deployment"
import { getGalleryPackage, needLabel, triggerLabel } from "@/lib/gallery/site"
import { getUseCase, type UseCase } from "@/lib/use-cases"

/** Page shell shared by the use-case index and detail pages (and the gallery pages): the site nav, a white page and the site footer. */
export function UseCaseShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mkt relative min-h-screen bg-(color:--site-bg) text-(color:--site-fg)">
      {/* Fixed backdrop so overscroll never shows the app body background. */}
      <div className="pointer-events-none fixed inset-0 -z-10 bg-(color:--site-bg)" aria-hidden="true" />
      <MarketingHeader />
      {children}
      <MarketingFooter />
    </div>
  )
}

/** A use case as a site card (icon, area, title, summary); the whole card is the link. */
export function UseCaseCard({ useCase }: { useCase: UseCase }) {
  const Icon = USE_CASE_ICONS[useCase.icon]
  return (
    <Link href={`/use-cases/${useCase.slug}`} className="s-card s-card-link h-full grid-rows-[auto_auto_auto_1fr_auto]">
      <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
      <span className="s-small font-semibold text-(color:--site-accent-ink)">{useCase.eyebrow}</span>
      <h3 className="s-heading" data-size="h4">{useCase.title}</h3>
      <span className="s-small">{useCase.summary}</span>
      <span className="mt-2 text-sm font-semibold text-(color:--site-link)">Read the use case</span>
    </Link>
  )
}

/** Small label above an in-card heading (sentence case, accent ink). */
function CardLabel({ children }: { children: React.ReactNode }) {
  return <p className="s-small font-semibold text-(color:--site-accent-ink)">{children}</p>
}

function ProblemSolution({ useCase }: { useCase: UseCase }) {
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <article className="s-panel s-stack">
        <CardLabel>The problem</CardLabel>
        <Heading size="h3">{useCase.problem.title}</Heading>
        <Text>{useCase.problem.body}</Text>
        <ul className="s-points text-sm">
          {useCase.problem.points.map((point) => <li key={point}>{point}</li>)}
        </ul>
      </article>
      <article className="s-panel s-stack">
        <CardLabel>How UserTasks solves it</CardLabel>
        <Heading size="h3">{useCase.solution.title}</Heading>
        <Text>{useCase.solution.body}</Text>
        <CheckList items={useCase.solution.points} />
      </article>
    </div>
  )
}

const BUILDING_BLOCKS = [
  { href: "/workflows", label: "Complex workflows" },
  { href: "/connectors", label: "Integrations and AI" },
  { href: "/forms", label: "Forms and attachments" },
  { href: "/documents", label: "Document actions" },
  { href: "/media", label: "Images, audio and video" },
  { href: "/gallery", label: "Package gallery" },
  { href: "/deploy-anywhere", label: "Deploy anywhere" },
]

export function UseCasePage({ useCase }: { useCase: UseCase }) {
  const baseUrl = publicBaseUrl()
  const url = `${baseUrl}/use-cases/${useCase.slug}`
  const related = useCase.related.map(getUseCase).filter((item): item is UseCase => Boolean(item))
  const pkg = useCase.gallery ? getGalleryPackage(useCase.gallery) : undefined
  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebPage", "@id": `${url}#webpage`, url, name: useCase.metaTitle, description: useCase.description, isPartOf: { "@id": `${baseUrl}/#website` }, about: { "@id": `${baseUrl}/#software` } },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "UserTasks", item: baseUrl },
          { "@type": "ListItem", position: 2, name: "Use cases", item: `${baseUrl}/use-cases` },
          { "@type": "ListItem", position: 3, name: useCase.eyebrow, item: url },
        ],
      },
      { "@type": "FAQPage", mainEntity: useCase.faqs.map((faq) => ({ "@type": "Question", name: faq.question, acceptedAnswer: { "@type": "Answer", text: faq.answer } })) },
    ],
  }

  const actions = [
    { href: "/login", label: "Get started" },
    ...(pkg ? [{ href: `/gallery/${pkg.slug}`, label: "Install the package" }] : []),
    { href: useCase.features[0].href, label: "Read the docs" },
  ]

  // The bands below the hero alternate plain and muted, whichever optional ones a use case has.
  const bands: Array<{ key: string; id?: string; label: string; render: () => React.ReactNode }> = [
    { key: "problem", label: "The problem and the solution", render: () => <ProblemSolution useCase={useCase} /> },
    {
      key: "architecture", label: "Architecture", render: () => (
        <>
          <SectionHeading eyebrow="Architecture" title="How the pieces fit" />
          <figure className="m-0">
            <div tabIndex={0} className="overflow-x-auto rounded-(--site-radius-lg) border border-(color:--site-line) bg-(color:--site-bg) p-3 shadow-(--site-shadow-frame) sm:p-5">
              <UseCaseDiagramSvg id={`uc-${useCase.slug}`} diagram={useCase.diagram} />
            </div>
            <figcaption className="s-caption max-w-3xl">{useCase.diagram.desc}</figcaption>
          </figure>
        </>
      ),
    },
  ]
  if (useCase.timeline || useCase.mapping) {
    bands.push({
      key: "context", label: useCase.timeline?.title ?? useCase.mapping?.title ?? "Context", render: () => (
        <Stack gap="lg">
          {useCase.timeline && (
            <div>
              <SectionHeading eyebrow="Timeline" title={useCase.timeline.title}>{useCase.timeline.body}</SectionHeading>
              <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {useCase.timeline.events.map((event) => (
                  <li key={event.date} className="s-card">
                    <p className="s-heading" data-size="h4">{event.date}</p>
                    <p className="s-small">{event.text}</p>
                  </li>
                ))}
              </ol>
              <p className="s-small mt-5">
                Sources:{" "}
                {useCase.timeline.sources.map((source, index) => (
                  <span key={source.href}>
                    {index > 0 && " · "}
                    <a href={source.href} rel="noopener noreferrer" className="s-link inline-flex items-center gap-1">{source.label}<ExternalLink size={12} aria-hidden="true" /></a>
                  </span>
                ))}
              </p>
            </div>
          )}
          {useCase.mapping && (
            <div className={useCase.timeline ? "mt-12" : undefined}>
              <SectionHeading eyebrow="Concept map" title={useCase.mapping.title}>{useCase.mapping.body}</SectionHeading>
              <div tabIndex={0} className="overflow-x-auto rounded-(--site-radius-lg) border border-(color:--site-line) bg-(color:--site-bg)">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead className="bg-(color:--site-bg-muted) text-(color:--site-fg-muted)">
                    <tr><th scope="col" className="px-5 py-3 font-semibold">{useCase.mapping.from}</th><th scope="col" className="px-5 py-3 font-semibold">In UserTasks</th></tr>
                  </thead>
                  <tbody>
                    {useCase.mapping.rows.map((row) => (
                      <tr key={row.from} className="border-t border-(color:--site-line) align-top">
                        <th scope="row" className="w-2/5 px-5 py-3.5 font-semibold text-(color:--site-fg)">{row.from}</th>
                        <td className="px-5 py-3.5 leading-6 text-(color:--site-fg-body)">
                          {row.to}
                          {row.href && <> <Link href={row.href} className="s-link whitespace-nowrap">Docs</Link></>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Stack>
      ),
    })
  }
  bands.push(
    {
      key: "features", label: "Key features", render: () => (
        <>
          <SectionHeading eyebrow="Key features" title="What you will use" />
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {useCase.features.map((feature) => (
              <li key={feature.title} className="min-w-0">
                <Link href={feature.href} className="s-card s-card-link h-full">
                  <span className="s-heading" data-size="h4">{feature.title}</span>
                  <span className="s-small">{feature.body}</span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      ),
    },
    {
      key: "practice", label: "In practice", render: () => (
        <Split>
          <div className="min-w-0">
            <SectionHeading eyebrow="In practice" title={useCase.snippet.title}>{useCase.snippet.body}</SectionHeading>
            <div><Snippet code={useCase.snippet.code} language={useCase.snippet.language} /></div>
          </div>
          <figure className="m-0 min-w-0 lg:pt-10">
            <Shot name={useCase.screenshot.name} alt={useCase.screenshot.alt} sizes="(min-width: 1024px) 540px, 100vw" />
            <figcaption className="s-caption">{useCase.screenshot.caption}</figcaption>
          </figure>
        </Split>
      ),
    },
  )
  if (useCase.steps) {
    const steps = useCase.steps
    bands.push({
      key: "steps", label: useCase.stepsHeading?.title ?? "A migration path that holds up", render: () => (
        <>
          <SectionHeading eyebrow={useCase.stepsHeading?.eyebrow ?? "Plan"} title={useCase.stepsHeading?.title ?? "A migration path that holds up"} />
          <ol className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
            {steps.map((step, index) => (
              <li key={step.title} className="s-card">
                <span className="s-small font-semibold text-(color:--site-accent-ink)">Step {index + 1}</span>
                <h3 className="s-heading" data-size="h4">{step.title}</h3>
                <p className="s-small">{step.body}</p>
              </li>
            ))}
          </ol>
        </>
      ),
    })
  }
  if (pkg) {
    bands.push({
      key: "package", label: "Ready-made package", render: () => (
        <div className="s-panel flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="s-stack max-w-3xl">
            <CardLabel>Ready-made package</CardLabel>
            <Heading size="h3">{pkg.title}</Heading>
            <Text>{pkg.summary}</Text>
            <Text small>{triggerLabel(pkg.trigger)} · needs {pkg.needs.map(needLabel).join(", ")} · about {pkg.setup_minutes} minutes to set up · signed, free to install</Text>
          </div>
          <Button href={`/gallery/${pkg.slug}`} size="lg" className="shrink-0">See the package</Button>
        </div>
      ),
    })
  }
  bands.push(
    {
      key: "faq", label: "Frequently asked questions", render: () => (
        <Split ratio="wide-right">
          <Heading>Frequently asked questions</Heading>
          <FaqAccordion faqs={useCase.faqs} />
        </Split>
      ),
    },
    {
      key: "related", label: "Related use cases", render: () => (
        <>
          <Heading>Related use cases</Heading>
          <div className="mt-8 grid gap-5 md:grid-cols-3">
            {related.map((item) => <UseCaseCard key={item.slug} useCase={item} />)}
          </div>
          <div className="s-actions mt-8">
            <span className="s-small font-semibold text-(color:--site-fg)">Building blocks:</span>
            {BUILDING_BLOCKS.map((block) => <Button key={block.href} href={block.href} variant="text">{block.label}</Button>)}
          </div>
        </>
      ),
    },
  )

  return (
    <UseCaseShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <main id="main">
        <Hero
          crumbs={[{ label: "Use cases", href: "/use-cases" }, useCase.eyebrow]}
          heading={useCase.title}
          intro={useCase.description}
          actions={actions}
          after={useCase.disclaimer ? <p className="s-small max-w-3xl">{useCase.disclaimer}</p> : undefined}
        />

        {bands.map((band, index) => (
          <Section key={band.key} tone={index % 2 === 1 ? "muted" : "light"} label={band.label}>
            {band.render()}
          </Section>
        ))}

        <CtaBand
          heading="Build it on an engine you control."
          intro="Open source under Apache-2.0. Use the cloud, or self-host it next to your own systems."
          actions={[
            { href: "/login", label: "Get started" },
            { href: "/docs/quickstart/cloud", label: "Quickstart" },
            { href: "/contact", label: "Talk to us" },
          ]}
        />
      </main>
    </UseCaseShell>
  )
}
