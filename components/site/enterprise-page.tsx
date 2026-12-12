import { ENTERPRISE_CLOSE, ENTERPRISE_EDITIONS, ENTERPRISE_EXTENSIONS, ENTERPRISE_FAQS, ENTERPRISE_HERO, ENTERPRISE_META, ENTERPRISE_SUPPORT, HOME_PROOF } from '@/lib/site-copy'
import { CtaBand } from './cta-band'
import { DefinitionList } from './definition-list'
import { EditionColumns } from './edition-columns'
import { FaqAccordion } from './faq'
import { FeatureGrid } from './feature-grid'
import { SiteFooter } from './footer'
import { SiteNav } from './nav'
import { Hero } from './hero'
import { PageJsonLd } from './page-json-ld'
import { Button, Heading, Section, SectionHeader, SiteRoot, Split, Stack } from './primitives'

/**
 * /enterprise: the community edition beside enterprise (extensions and
 * support) as two columns, straight under the hero; the extensions as linked
 * cells; support and services on dark; "Talk to us"; questions. No prices.
 * Copy: lib/site-copy/enterprise.ts.
 */
export function EnterprisePage() {
  const { community, enterprise } = ENTERPRISE_EDITIONS
  return (
    <SiteRoot>
      <PageJsonLd path={ENTERPRISE_META.path} name={ENTERPRISE_META.title} description={ENTERPRISE_META.description} crumb="Enterprise" faqs={ENTERPRISE_FAQS} />
      <SiteNav />
      <main id="main">
        <Hero crumbs={['Enterprise']} heading={ENTERPRISE_HERO.heading} intro={ENTERPRISE_HERO.intro} actions={[ENTERPRISE_HERO.primary, ENTERPRISE_HERO.secondary]} />
        <Section tone="muted" label={ENTERPRISE_EDITIONS.heading}>
          <SectionHeader heading={ENTERPRISE_EDITIONS.heading} />
          <EditionColumns columns={[community, enterprise]} emphasis={enterprise.name} />
        </Section>

        <Section label={ENTERPRISE_EXTENSIONS.heading}>
          <SectionHeader heading={ENTERPRISE_EXTENSIONS.heading} intro={ENTERPRISE_EXTENSIONS.intro} split />
          <FeatureGrid items={ENTERPRISE_EXTENSIONS.items} cols={3} />
        </Section>

        <Section tone="dark" label={ENTERPRISE_SUPPORT.heading}>
          <Split ratio="wide-right">
            <Stack gap="lg">
              <Heading>{ENTERPRISE_SUPPORT.heading}</Heading>
              <Button href={ENTERPRISE_SUPPORT.link.href} variant="text">{ENTERPRISE_SUPPORT.link.label}</Button>
            </Stack>
            <DefinitionList items={ENTERPRISE_SUPPORT.items} />
          </Split>
        </Section>

        <Section label={HOME_PROOF.faqHeading}>
          <Split ratio="wide-right">
            <Heading>{HOME_PROOF.faqHeading}</Heading>
            <FaqAccordion faqs={ENTERPRISE_FAQS} />
          </Split>
        </Section>
        <CtaBand label={ENTERPRISE_CLOSE.heading} heading={ENTERPRISE_CLOSE.heading} intro={ENTERPRISE_CLOSE.intro || undefined} actions={[ENTERPRISE_CLOSE.primary, ENTERPRISE_CLOSE.secondary]} />
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
