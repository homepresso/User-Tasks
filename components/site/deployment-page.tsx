import { DEPLOYMENT_AIR_GAPPED, DEPLOYMENT_FAQS, DEPLOYMENT_HERO, DEPLOYMENT_META, DEPLOYMENT_OPTIONS, DEPLOYMENT_SAME, DEPLOYMENT_TRY, HOME_PROOF } from '@/lib/site-copy'
import { CodeBlock } from './code-block'
import { DefinitionList } from './definition-list'
import { FaqAccordion } from './faq'
import { OptionRail } from './feature-grid'
import { SiteFooter } from './footer'
import { SiteNav } from './nav'
import { Hero } from './hero'
import { PageJsonLd } from './page-json-ld'
import { anchorId, Button, Heading, Note, Section, SectionHeader, SiteRoot, Split, Stack, Text, TextLink } from './primitives'
import { RowList } from './row-list'

/**
 * /deployment: every way to run UserTasks. The hero's rail doubles as the
 * page's contents (air-gapped first); then each option as a row with how it
 * works and its install guides; the air-gapped subsection on dark with the
 * isolated-side commands; one product everywhere; the sandbox; questions.
 * Copy: lib/site-copy/deployment.ts.
 */
export function DeploymentPage() {
  const rail = [
    { title: DEPLOYMENT_AIR_GAPPED.heading, body: DEPLOYMENT_AIR_GAPPED.summary, href: `#${anchorId(DEPLOYMENT_AIR_GAPPED.heading)}` },
    ...DEPLOYMENT_OPTIONS.map((option) => ({ title: option.title, body: option.body, href: `#${anchorId(option.title)}` })),
  ]
  return (
    <SiteRoot>
      <PageJsonLd path={DEPLOYMENT_META.path} name={DEPLOYMENT_META.title} description={DEPLOYMENT_META.description} crumb="Deployment" faqs={DEPLOYMENT_FAQS} />
      <SiteNav />
      <main id="main">
        <Hero crumbs={['Deployment']} heading={DEPLOYMENT_HERO.heading} intro={DEPLOYMENT_HERO.intro} actions={[DEPLOYMENT_HERO.primary, DEPLOYMENT_HERO.secondary]} />
        <Section tone="muted" tight label="Where it runs">
          <OptionRail items={rail} headingLevel={2} />
        </Section>

        <Section label="Deployment options">
          <RowList rows={DEPLOYMENT_OPTIONS.map((option) => ({ id: anchorId(option.title), title: option.title, body: option.body, points: option.how, links: option.links }))} />
        </Section>

        <Section tone="dark" id={anchorId(DEPLOYMENT_AIR_GAPPED.heading)} label={DEPLOYMENT_AIR_GAPPED.heading}>
          <SectionHeader heading={DEPLOYMENT_AIR_GAPPED.heading} intro={DEPLOYMENT_AIR_GAPPED.intro} split />
          <Split ratio="wide-left">
            <DefinitionList items={DEPLOYMENT_AIR_GAPPED.points} />
            <Stack gap="lg">
              <Note>{DEPLOYMENT_AIR_GAPPED.steps}</Note>
              <CodeBlock label={DEPLOYMENT_AIR_GAPPED.snippetLabel} code={DEPLOYMENT_AIR_GAPPED.snippet} />
              {DEPLOYMENT_AIR_GAPPED.links.map((link) => <Button key={link.href} href={link.href} variant="text">{link.label}</Button>)}
            </Stack>
          </Split>
        </Section>

        <Section label={DEPLOYMENT_SAME.heading}>
          <Split>
            <Heading>{DEPLOYMENT_SAME.heading}</Heading>
            <ul className="s-points">{DEPLOYMENT_SAME.points.map((point) => <li key={point}><Text>{point}</Text></li>)}</ul>
          </Split>
        </Section>

        <Section tone="muted" label={DEPLOYMENT_TRY.heading} tight>
          <div className="s-close">
            <Heading size="h3">{DEPLOYMENT_TRY.heading}</Heading>
            <Text>{DEPLOYMENT_TRY.intro} <TextLink href={DEPLOYMENT_TRY.link.href}>{DEPLOYMENT_TRY.link.label}</TextLink></Text>
          </div>
        </Section>

        <Section label={HOME_PROOF.faqHeading}>
          <Split ratio="wide-right">
            <Heading>{HOME_PROOF.faqHeading}</Heading>
            <FaqAccordion faqs={DEPLOYMENT_FAQS} />
          </Split>
        </Section>
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
