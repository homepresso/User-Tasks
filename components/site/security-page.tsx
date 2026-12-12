import { HOME_PROOF, SECURITY_BOUNDARY, SECURITY_DISCLOSURE, SECURITY_FAQS, SECURITY_HERO, SECURITY_META, SECURITY_SECTIONS, SECURITY_SSO_NOTE } from '@/lib/site-copy'
import { withRepositoryUrl } from '@/lib/site-links'
import { BoundaryDiagram } from './boundary-diagram'
import { DefinitionList } from './definition-list'
import { FaqAccordion } from './faq'
import { SiteFooter } from './footer'
import { SiteNav } from './nav'
import { Hero } from './hero'
import { PageJsonLd } from './page-json-ld'
import { anchorId, Button, Heading, InlineList, Lead, Note, Section, SectionHeader, SiteRoot, Split, Text, TextLink } from './primitives'

/**
 * /security: dark hero with jump links to each area; the data-flow picture
 * (what runs inside your environment, what stays off); then each area as a
 * sticky heading beside a definition list, alternating light and muted; the
 * disclosure contact on dark; questions. Every statement maps to the claims
 * register (content/messaging.md). Copy: lib/site-copy/security.ts.
 */
export function SecurityPage() {
  const policy = withRepositoryUrl(SECURITY_DISCLOSURE.policy.href)
  const report = withRepositoryUrl(SECURITY_DISCLOSURE.link.href)
  return (
    <SiteRoot>
      <PageJsonLd path={SECURITY_META.path} name={SECURITY_META.title} description={SECURITY_META.description} crumb="Security" faqs={SECURITY_FAQS} />
      <SiteNav />
      <main id="main">
        <Hero crumbs={['Security']} heading={SECURITY_HERO.heading} intro={SECURITY_HERO.intro} actions={[SECURITY_HERO.primary, SECURITY_HERO.secondary]} after={(
          <nav aria-label="On this page" className="s-jump">
            <InlineList items={[...SECURITY_SECTIONS.map((section) => <a key={section.heading} href={`#${anchorId(section.heading)}`}>{section.heading}</a>), <a key="disclosure" href="#disclosure">{SECURITY_DISCLOSURE.heading}</a>]} />
          </nav>
        )} />

        <Section label={SECURITY_BOUNDARY.heading}>
          <SectionHeader heading={SECURITY_BOUNDARY.heading} intro={SECURITY_BOUNDARY.intro} split />
          <BoundaryDiagram inside={SECURITY_BOUNDARY.inside} outside={SECURITY_BOUNDARY.outside} never={SECURITY_BOUNDARY.never} />
        </Section>

        {SECURITY_SECTIONS.map((section, index) => (
          <Section key={section.heading} id={anchorId(section.heading)} tone={index % 2 === 0 ? 'muted' : 'light'} tight label={section.heading}>
            <Split ratio="wide-right">
              <div className="s-sticky-head">
                <Heading>{section.heading}</Heading>
                {section.intro && <Text>{section.intro}</Text>}
                {section.heading === 'Identity' && <Note>{SECURITY_SSO_NOTE}</Note>}
              </div>
              <DefinitionList items={section.points} />
            </Split>
          </Section>
        ))}

        <Section tone="dark" id="disclosure" label={SECURITY_DISCLOSURE.heading}>
          <div className="s-close">
            <Heading>{SECURITY_DISCLOSURE.heading}</Heading>
            <Lead>{SECURITY_DISCLOSURE.intro}</Lead>
            <Text>{SECURITY_DISCLOSURE.emailLabel} <a className="s-link" href={`mailto:${SECURITY_DISCLOSURE.email}?subject=Security`}>{SECURITY_DISCLOSURE.email}</a>. {SECURITY_DISCLOSURE.emailNote}</Text>
            <div className="s-actions">
              <Button href={report}>{SECURITY_DISCLOSURE.link.label}</Button>
              <TextLink href={policy}>{SECURITY_DISCLOSURE.policy.label}</TextLink>
            </div>
          </div>
        </Section>

        <Section label={HOME_PROOF.faqHeading}>
          <Split ratio="wide-right">
            <Heading>{HOME_PROOF.faqHeading}</Heading>
            <FaqAccordion faqs={SECURITY_FAQS} />
          </Split>
        </Section>
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
