import { FACTS_LINE, HOME_PROOF, OPEN_SOURCE_CONTRIBUTE, OPEN_SOURCE_FAQS, OPEN_SOURCE_FREE_VS_PAID, OPEN_SOURCE_GOVERNANCE, OPEN_SOURCE_HERO, OPEN_SOURCE_LICENCE, OPEN_SOURCE_META, OPEN_SOURCE_RUN } from '@/lib/site-copy'
import { withRepositoryUrl } from '@/lib/site-links'
import { CodeBlock } from './code-block'
import { DefinitionList } from './definition-list'
import { FaqAccordion } from './faq'
import { FeatureGrid, OptionRail } from './feature-grid'
import { SiteFooter } from './footer'
import { SiteNav } from './nav'
import { Hero } from './hero'
import { PageJsonLd } from './page-json-ld'
import { Button, Heading, InlineList, KeepTogether, Lead, Note, Section, SectionHeader, SiteRoot, Split, Stack, Text, TextLink } from './primitives'

/**
 * /open-source: the licence in plain words; what is free beside what is
 * paid (the free platform as one panel, the paid extensions as linked
 * cells, support as a line); running it from source; contributing as three
 * steps; how the project is run; questions. Repository links follow
 * repositoryUrl(), so a fork's site points at the fork.
 * Copy: lib/site-copy/open-source.ts.
 */
export function OpenSourcePage() {
  const repo = (href: string) => withRepositoryUrl(href)
  const { free, paid, support } = OPEN_SOURCE_FREE_VS_PAID
  return (
    <SiteRoot>
      <PageJsonLd path={OPEN_SOURCE_META.path} name={OPEN_SOURCE_META.title} description={OPEN_SOURCE_META.description} crumb="Open source" faqs={OPEN_SOURCE_FAQS} />
      <SiteNav />
      <main id="main">
        <Hero crumbs={['Open source']} heading={OPEN_SOURCE_HERO.heading} intro={OPEN_SOURCE_HERO.intro} actions={[{ ...OPEN_SOURCE_HERO.primary, href: repo(OPEN_SOURCE_HERO.primary.href) }, OPEN_SOURCE_HERO.secondary]} facts={FACTS_LINE} />

        <Section label={OPEN_SOURCE_LICENCE.heading}>
          <Split>
            <Stack>
              <Heading><KeepTogether text={OPEN_SOURCE_LICENCE.heading} /></Heading>
              {OPEN_SOURCE_LICENCE.intro && <Text>{OPEN_SOURCE_LICENCE.intro}</Text>}
              <div><TextLink href={repo(OPEN_SOURCE_LICENCE.link.href)}>{OPEN_SOURCE_LICENCE.link.label}</TextLink></div>
            </Stack>
            <ul className="s-points">{OPEN_SOURCE_LICENCE.points.map((point) => <li key={point}><Text>{point}</Text></li>)}</ul>
          </Split>
        </Section>

        <Section tone="muted" label={OPEN_SOURCE_FREE_VS_PAID.heading}>
          <SectionHeader heading={OPEN_SOURCE_FREE_VS_PAID.heading} intro={OPEN_SOURCE_FREE_VS_PAID.intro} />
          <Split ratio="wide-left">
            <div className="s-panel">
              <Stack>
                <Heading level={3}>{free.title}</Heading>
                <Text>{free.body}</Text>
              </Stack>
            </div>
            <Stack gap="lg">
              <FeatureGrid items={paid} cols={1} />
              <Text small><TextLink href={support.href}>{support.title}</TextLink>: {support.body}</Text>
            </Stack>
          </Split>
        </Section>

        <Section tone="dark" label={OPEN_SOURCE_RUN.heading}>
          <Split ratio="wide-right">
            <Stack gap="lg">
              <Heading>{OPEN_SOURCE_RUN.heading}</Heading>
              {OPEN_SOURCE_RUN.intro && <Lead>{OPEN_SOURCE_RUN.intro}</Lead>}
              <Note>{OPEN_SOURCE_RUN.note}</Note>
            </Stack>
            <Stack gap="lg">
              <CodeBlock code={repo(OPEN_SOURCE_RUN.snippet)} />
              <InlineList items={OPEN_SOURCE_RUN.links.map((link) => <TextLink key={link.href} href={link.href}>{link.label} <span aria-hidden="true">→</span></TextLink>)} />
            </Stack>
          </Split>
        </Section>

        <Section label={OPEN_SOURCE_CONTRIBUTE.heading}>
          <SectionHeader heading={OPEN_SOURCE_CONTRIBUTE.heading} intro={OPEN_SOURCE_CONTRIBUTE.intro} split />
          <OptionRail items={OPEN_SOURCE_CONTRIBUTE.steps} />
          <div className="s-follow">
            <div className="s-actions">
              {OPEN_SOURCE_CONTRIBUTE.links.map((link, index) => <Button key={link.href} href={repo(link.href)} variant={index === 0 ? 'secondary' : 'text'}>{link.label}</Button>)}
            </div>
          </div>
        </Section>

        <Section tone="muted" label={OPEN_SOURCE_GOVERNANCE.heading}>
          <Split ratio="wide-right">
            <div className="s-sticky-head">
              <Heading>{OPEN_SOURCE_GOVERNANCE.heading}</Heading>
              {OPEN_SOURCE_GOVERNANCE.intro && <Text>{OPEN_SOURCE_GOVERNANCE.intro}</Text>}
              <div className="s-actions">
                {OPEN_SOURCE_GOVERNANCE.links.map((link) => <Button key={link.href} href={repo(link.href)} variant="text">{link.label}</Button>)}
              </div>
            </div>
            <DefinitionList items={OPEN_SOURCE_GOVERNANCE.points} />
          </Split>
        </Section>

        <Section label={HOME_PROOF.faqHeading}>
          <Split ratio="wide-right">
            <Heading>{HOME_PROOF.faqHeading}</Heading>
            <FaqAccordion faqs={OPEN_SOURCE_FAQS} />
          </Split>
        </Section>
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
