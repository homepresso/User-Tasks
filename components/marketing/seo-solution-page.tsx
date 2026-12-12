import type { CSSProperties } from 'react'
import { CtaBand } from '@/components/site/cta-band'
import { PAGE_CLOSES } from '@/lib/site-copy/closing'
import Link from 'next/link'
import { ArrowRight, Check, CalendarClock, ExternalLink, FileStack, GitBranch, ListChecks, Repeat, Server, Workflow, Layers } from 'lucide-react'
import { seoPageJsonLd, type SeoPage } from '@/lib/seo-pages'
import { CheckList, DocLinks, MarketingFooter, MarketingHeader, SectionHeading } from '@/components/marketing/marketing-ui'
import { ProductHero } from '@/components/marketing/product-hero'
import { publicBaseUrl } from '@/lib/deployment'
import { displayDate, jsonLdHtml } from '@/lib/seo/site'
import { CTA } from '@/lib/site-copy'
import { Heading, Section, Split, Text } from '@/components/site/primitives'

/**
 * Solution and guide pages (lib/seo-pages.ts): the shared dark hero with an
 * "In short" definition card, sections as alternating bands, an optional dated timeline with sources, an
 * optional table, steps, an FAQ with question headings and visible answers,
 * and further reading. Everything is server-rendered so crawlers and answer
 * engines read the same text people do.
 */

const ICONS: Record<string, typeof Workflow> = {
  'workflow-automation': Workflow,
  'bpm-workflow-automation': Layers,
  'on-premises-workflow-automation': Server,
  'sharepoint-workflow-migration': ListChecks,
  'infopath-migration-guide': FileStack,
  'open-source-workflow-engine': GitBranch,
  'nintex-alternative': Repeat,
}

const THEME = {
  '--theme-card-bg': 'var(--mkt-white)',
  '--theme-card-text': 'var(--mkt-ink)',
  '--theme-surface': 'var(--mkt-canvas)',
  '--theme-surface-border': 'var(--mkt-line)',
  '--theme-muted-text': 'var(--mkt-muted)',
} as CSSProperties

export function SeoSolutionPage({ page }: { page: SeoPage }) {
  const Icon = ICONS[page.slug] ?? Workflow
  const updated = displayDate(page.updated)
  // Bands alternate muted and light in page order, whichever optional parts a page has.
  let band = 0
  const tone = (): 'light' | 'muted' => (band++ % 2 === 0 ? 'muted' : 'light')

  return (
    <div className="mkt relative min-h-screen bg-(color:--mkt-paper) text-(color:--mkt-ink)" style={THEME}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(seoPageJsonLd(page, publicBaseUrl())) }} />
      <MarketingHeader tone="night" />
      <main id="main">
        <ProductHero
          crumb={page.eyebrow}
          eyebrow={page.eyebrow}
          icon={Icon}
          title={page.title}
          intro={page.intro}
          primary={page.related ? { href: page.related.href, label: page.related.label } : { href: CTA.try.href, label: CTA.try.label }}
          secondary={page.related ? { href: CTA.try.href, label: CTA.try.label } : { href: '/docs', label: 'Read the docs' }}
          visual={
            <div className="s-panel s-light">
              <div className="s-stack" style={{ gap: 'var(--site-space-3)' }}>
                <p className="s-label m-0 text-(color:--site-accent-ink)">In short</p>
                <p className="s-lead max-w-4xl">{page.definition}</p>
              </div>
              <ul className="mt-6 grid gap-x-8 gap-y-3 text-sm leading-6 text-(color:--site-fg-body) sm:grid-cols-2 lg:grid-cols-4">
                {page.outcomes.map((outcome) => <li key={outcome} className="flex items-start gap-2"><Check size={16} className="mt-1 shrink-0 text-(color:--site-accent-ink)" aria-hidden="true" />{outcome}</li>)}
              </ul>
              <p className="s-caption mt-5 flex items-center gap-2"><CalendarClock size={14} aria-hidden="true" />Last updated <time dateTime={page.updated}>{updated}</time></p>
            </div>
          }
        />

        {page.facts && (
          <section aria-labelledby="key-facts" className="s-section" data-tone="light" data-tight="">
            <div className="s-container">
              <Heading id="key-facts" size="h3">Key facts</Heading>
              <dl className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {page.facts.map((fact) => (
                  <div key={fact.label} className="s-card">
                    <dt className="font-semibold text-(color:--site-fg)">{fact.label}</dt>
                    <dd className="s-small m-0">{fact.value}{fact.source && <> <a href={fact.source.href} rel="noopener" className="s-link">Source</a></>}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </section>
        )}

        {page.sections.map((section) => (
          <Section key={section.title} tone={tone()} tight label={section.title}>
            <Split ratio="wide-right">
              <div className="s-sticky-head" data-reveal>
                <Heading>{section.title}</Heading>
                <Text>{section.body}</Text>
              </div>
              <CheckList items={section.points} />
            </Split>
          </Section>
        ))}

        {page.timeline && (
          <Section tone={tone()} label={page.timeline.title}>
            <SectionHeading eyebrow="Dates and sources" title={page.timeline.title}>{page.timeline.body}</SectionHeading>
            <ol className="grid gap-3">
              {page.timeline.events.map((event) => (
                <li key={`${event.date}-${event.text}`} className="grid gap-1 rounded-(--site-radius-lg) border border-(color:--site-line) bg-(color:--site-bg) p-4 sm:grid-cols-[11rem_1fr] sm:gap-6">
                  <span className="font-semibold text-(color:--site-accent-ink)">{event.date}</span>
                  <span className="text-sm leading-6 text-(color:--site-fg-body)">{event.text}</span>
                </li>
              ))}
            </ol>
            <div className="s-follow" data-gap="sm">
              <p className="s-small">Sources:</p>
              <ul className="grid gap-1 text-sm">
                {page.timeline.sources.map((source) => <li key={source.href}><a href={source.href} rel="noopener" className="s-link inline-flex items-center gap-1">{source.label} <ExternalLink size={12} aria-hidden="true" /></a></li>)}
              </ul>
            </div>
          </Section>
        )}

        {page.comparison && (
          <Section tone={tone()} label={page.comparison.title}>
            <SectionHeading eyebrow="Side by side" title={page.comparison.title}>{page.comparison.body}</SectionHeading>
            <div tabIndex={0} className="overflow-x-auto rounded-(--site-radius-lg) border border-(color:--site-line) bg-(color:--site-bg)">
              <table className="w-full min-w-[36rem] text-left text-sm">
                <thead className="bg-(color:--site-bg-muted) text-(color:--site-fg)">
                  <tr>{page.comparison.columns.map((column, index) => <th key={index} scope="col" className="px-4 py-3 font-semibold">{column || <span className="sr-only">Capability</span>}</th>)}</tr>
                </thead>
                <tbody>
                  {page.comparison.rows.map((row) => (
                    <tr key={row[0]} className="border-t border-(color:--site-line) align-top">
                      {row.map((cell, index) => index === 0
                        ? <th key={index} scope="row" className="px-4 py-3 font-semibold text-(color:--site-fg)">{cell}</th>
                        : <td key={index} className="px-4 py-3 text-(color:--site-fg-body)">{cell}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {page.comparison.note && <p className="s-caption">{page.comparison.note}</p>}
          </Section>
        )}

        {page.alternatives && (
          <Section id="compare" tone={tone()} label={page.alternatives.title}>
            <SectionHeading eyebrow="Your options" title={page.alternatives.title}>{page.alternatives.body}</SectionHeading>
            <div tabIndex={0} className="overflow-x-auto rounded-(--site-radius-lg) border border-(color:--site-line) bg-(color:--site-bg)">
              <table className="w-full min-w-[56rem] text-left text-sm">
                <thead className="bg-(color:--site-bg-muted) text-(color:--site-fg)">
                  <tr>{page.alternatives.columns.map((column, index) => <th key={index} scope="col" className="px-4 py-3 align-bottom font-semibold">{column || <span className="sr-only">Capability</span>}</th>)}</tr>
                </thead>
                <tbody>
                  {page.alternatives.rows.map((row) => (
                    <tr key={row[0]} className="border-t border-(color:--site-line) align-top">
                      {row.map((cell, index) => index === 0
                        ? <th key={index} scope="row" className="px-4 py-3 font-semibold text-(color:--site-fg)">{cell}</th>
                        : <td key={index} className="px-4 py-3 leading-6 text-(color:--site-fg-body)">{cell}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="s-follow" data-gap="sm">
              {page.alternatives.note && <p className="s-caption m-0">{page.alternatives.note}</p>}
              <ul className="grid gap-1 text-xs">
                {page.alternatives.sources.map((source) => <li key={source.href}><a href={source.href} rel="noopener" className="s-link inline-flex items-center gap-1">{source.label} <ExternalLink size={11} aria-hidden="true" /></a></li>)}
              </ul>
            </div>
          </Section>
        )}

        <Section tone={tone()} label={page.stepsTitle ?? 'Move from evaluation to a working process'}>
          <SectionHeading eyebrow={page.howTo ? 'Step by step' : 'Implementation path'} title={page.stepsTitle ?? 'Move from evaluation to a working process'} />
          <ol className={`grid gap-4 md:grid-cols-2 ${page.steps.length % 3 === 0 ? 'lg:grid-cols-3' : page.steps.length === 5 ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
            {page.steps.map((step, index) => (
              <li key={step.title} className="s-card" data-reveal>
                <span className="flex size-8 items-center justify-center rounded-full bg-(color:--site-fg) text-sm font-semibold text-(color:--site-bg)">{index + 1}</span>
                <h3 className="s-heading mt-2" data-size="h4">{step.title}</h3>
                <p className="s-small">{step.body}</p>
              </li>
            ))}
          </ol>
          {page.related && (
            <div className="s-follow">
              <Link href={page.related.href} className="s-card text-inherit no-underline">
                <span className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <span className="grid gap-1">
                    <span className="s-heading" data-size="h3">{page.related.label}</span>
                    <span className="s-small">{page.related.body}</span>
                  </span>
                  <span className="s-button shrink-0" data-variant="text">Open<ArrowRight size={16} aria-hidden="true" data-arrow="" /></span>
                </span>
              </Link>
            </div>
          )}
        </Section>

        <Section id="faq" label="Frequently asked questions">
          <Split ratio="wide-right">
            <Heading>Frequently asked questions</Heading>
            <div className="border-t border-(color:--site-line)">
              {page.faqs.map((faq) => (
                <article key={faq.question} className="grid gap-2 border-b border-(color:--site-line) py-6">
                  <h3 className="s-heading" data-size="h4">{faq.question}</h3>
                  <p className="s-text">{faq.answer}</p>
                </article>
              ))}
            </div>
          </Split>
        </Section>

        <Section tone="muted" tight label="Read next">
          <Heading size="h3">Read next</Heading>
          <DocLinks links={page.links} />
          {page.disclaimer && <div className="mt-8 max-w-3xl"><p className="s-caption">{page.disclaimer}</p></div>}
        </Section>
        <CtaBand heading={PAGE_CLOSES.solutions.heading} intro={PAGE_CLOSES.solutions.intro} actions={[PAGE_CLOSES.solutions.primary, PAGE_CLOSES.solutions.secondary]} />
      </main>
      <MarketingFooter />
    </div>
  )
}
