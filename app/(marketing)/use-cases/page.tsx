import type { Metadata } from 'next'
import { CtaBand } from '@/components/site/cta-band'
import { PAGE_CLOSES } from '@/lib/site-copy/closing'
import { pageMetadata } from '@/lib/seo/site'
import { USE_CASES_INDEX } from '@/lib/seo/public-pages'
import Link from 'next/link'
import { Button, Heading, Hero, Lead, Section } from '@/components/site'
import { UseCaseCard, UseCaseShell } from '@/components/marketing/use-case-page'
import { GalleryTeaser } from '@/components/gallery/gallery-teaser'
import { publicBaseUrl } from '@/lib/deployment'
import { USE_CASES, useCasesInGroup } from '@/lib/use-cases'

const TITLE = USE_CASES_INDEX.title
const DESCRIPTION = USE_CASES_INDEX.description

export const metadata: Metadata = pageMetadata({ path: '/use-cases', title: `${TITLE} | UserTasks`, description: DESCRIPTION, socialTitle: TITLE })

export default function UseCasesIndex() {
  const baseUrl = publicBaseUrl()
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': `${baseUrl}/use-cases#webpage`,
    url: `${baseUrl}/use-cases`,
    name: TITLE,
    description: DESCRIPTION,
    isPartOf: { '@id': `${baseUrl}/#website` },
    mainEntity: {
      '@type': 'ItemList',
      itemListElement: USE_CASES.map((useCase, index) => ({ '@type': 'ListItem', position: index + 1, name: useCase.title, url: `${baseUrl}/use-cases/${useCase.slug}` })),
    },
  }
  return (
    <UseCaseShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />
      <main id="main">
        <Hero
          crumbs={['Use cases']}
          heading="What teams build on UserTasks"
          intro="One headless engine for human tasks, approvals, AI agents and integrations, driven from the API, MCP and CLI, in your own UI or ours."
        />

        <Section label="Platform use cases">
          <h2 className="sr-only">Platform use cases</h2>
          <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
            {useCasesInGroup('platform').map((useCase) => <UseCaseCard key={useCase.slug} useCase={useCase} />)}
          </div>
        </Section>

        <Section id="forms" tone="muted" label="Surveys, questionnaires and sign-offs">
          <GroupHeader id="forms-use-cases" label="Surveys, questionnaires and sign-offs" title="Forms that do more than collect answers" link={{ href: '/gallery/controls', label: 'The form controls' }}>
            Ratings, sliders, Likert matrices, editable tables, signatures, PDF viewing and charts from the gallery&apos;s official form controls, wired to data tables, decision tables, SLAs and reports. Each one is a ready-made package that needs no integration.
          </GroupHeader>
          <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
            {useCasesInGroup('forms').map((useCase) => <UseCaseCard key={useCase.slug} useCase={useCase} />)}
          </div>
        </Section>

        <Section id="media" label="Images, audio and video">
          <GroupHeader id="media-use-cases" label="Images, audio and video" title="Recordings, photos and video in the process" link={{ href: '/media', label: 'The media steps' }}>
            Transcribe, analyse and redact media with your own AI provider key, and keep a person on every decision that matters. Each one has a ready-made package in the gallery.
          </GroupHeader>
          <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
            {useCasesInGroup('media').map((useCase) => <UseCaseCard key={useCase.slug} useCase={useCase} />)}
          </div>
        </Section>

        <Section tone="muted" label="Building blocks">
          <ul className="grid gap-5 md:grid-cols-2">
            {BUILDING_BLOCKS.map((block) => (
              <li key={block.href} className="min-w-0">
                <Link href={block.href} className="s-card s-card-link h-full grid-rows-[auto_auto_1fr_auto]">
                  <span className="s-small font-semibold text-(color:--site-accent-ink)">{block.eyebrow}</span>
                  <span className="s-heading" data-size="h3">{block.title}</span>
                  <span className="s-small">{block.body}</span>
                  <span className="mt-2 text-sm font-semibold text-(color:--site-link)">Explore</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>

        <Section label="Package gallery">
          <GalleryTeaser eyebrow="Or start from a package" title="Ready-made workflows for each of these" />
          <div className="mt-12 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="s-text">Not sure where to start?</span> <Button href="/docs/concepts" variant="text">Read the concepts</Button>
          </div>
        </Section>
        <CtaBand heading={PAGE_CLOSES.useCases.heading} intro={PAGE_CLOSES.useCases.intro} actions={[PAGE_CLOSES.useCases.primary, PAGE_CLOSES.useCases.secondary]} />
      </main>
    </UseCaseShell>
  )
}

const BUILDING_BLOCKS = [
  { href: '/workflows', eyebrow: 'Workflows', title: 'Build complex workflows visually', body: 'Branches, parallel paths, loops, sub-workflows, rules, people, SLAs and error paths, tested, versioned and migrated live.' },
  { href: '/connectors', eyebrow: 'Integrations and AI', title: 'Connect to any system and any AI', body: 'Connectors, any REST or OData API, databases, webhooks, MCP both ways and agents on the models you choose.' },
  { href: '/forms', eyebrow: 'Forms', title: 'Forms that start and drive your workflows', body: 'Grid forms with lookups and file uploads on tasks, workflow starts and their own pages with QR codes.' },
  { href: '/documents', eyebrow: 'Documents', title: 'Read, compare and transform documents', body: 'Word, Excel, PowerPoint and PDF in the run: redlines, conversion, extraction to tables and redaction.' },
  { href: '/media', eyebrow: 'Images, audio and video', title: 'Transcribe, analyse and redact media', body: 'Calls and meetings to text with speakers and subtitles, photo and video analysis, blurred faces and bleeped personal data, with your own AI key.' },
  { href: '/deploy-anywhere', eyebrow: 'Deploy anywhere', title: 'Run it where your data lives', body: 'Self-hosted on your own servers, in your own AWS, Azure or Google Cloud account, on Kubernetes or fully air-gapped.' },
]

/** A group's heading (with its small area label and intro) beside a text link to the related page. */
function GroupHeader({ id, label, title, link, children }: { id: string; label: string; title: string; link: { href: string; label: string }; children: React.ReactNode }) {
  return (
    <div className="s-header" data-split="">
      <div className="s-stack">
        <p className="s-small font-semibold text-(color:--site-accent-ink)">{label}</p>
        <Heading id={id}>{title}</Heading>
      </div>
      <div className="s-stack">
        <Lead>{children}</Lead>
        <Button href={link.href} variant="text">{link.label}</Button>
      </div>
    </div>
  )
}
