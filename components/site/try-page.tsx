import Link from 'next/link'
import { HOME_PROOF, TRY_FAQS, TRY_FORM, TRY_HERO, TRY_INCLUDES, TRY_LIMITS, TRY_META, TRY_NEXT } from '@/lib/site-copy'
import { Hero } from './hero'
import { PageJsonLd } from './page-json-ld'
import { loginHref } from '@/lib/signup-link'
import { FaqAccordion } from './faq'
import { FeatureGrid, OptionRail } from './feature-grid'
import { SiteFooter } from './footer'
import { SiteNav } from './nav'
import { Actions, Heading, Section, SectionHeader, SiteRoot, Split, Stack, Text } from './primitives'
import { TrySignupForm } from './try-signup-form'

/**
 * /try: Try UserTasks, the free online sandbox for evaluation. The sign-up
 * form first, beside what the sandbox is for; then what you get, the path to
 * running it yourself, and common questions. Copy: lib/site-copy/try.ts.
 */
export function TryPage({ email, next = null, redirect = null }: { email: string; next?: string | null; redirect?: string | null }) {
  return (
    <SiteRoot>
      <PageJsonLd path={TRY_META.path} name={TRY_META.title} description={TRY_META.description} crumb="Try it online" faqs={TRY_FAQS} />
      <SiteNav />
      <main id="main">
        <Hero label="Create your sandbox workspace" crumbs={['Try it online']} heading={TRY_HERO.heading} intro={TRY_HERO.intro} after={(
          <Stack>
            <Heading level={2} size="h4">{TRY_LIMITS.heading}</Heading>
            <Text small>{TRY_LIMITS.intro}</Text>
            <ul className="s-points">{TRY_LIMITS.items.map((item) => <li key={item}><Text small>{item}</Text></li>)}</ul>
          </Stack>
        )} aside={(
            <div className="s-panel" id="sign-up">
              <Stack gap="lg">
                <Stack>
                  <Heading level={2} size="h3">{TRY_FORM.heading}</Heading>
                  <Text small>{TRY_FORM.signIn} <Link href={loginHref(redirect)} className="s-link">{TRY_FORM.signInLink}</Link></Text>
                </Stack>
                {next === 'infopath' && <p className="s-panel-note" data-testid="start-infopath-note">{TRY_FORM.infopathNote}</p>}
                <TrySignupForm defaultEmail={email} next={next} redirect={redirect} />
              </Stack>
            </div>
        )} />

        <Section label={TRY_INCLUDES.heading}>
          <SectionHeader heading={TRY_INCLUDES.heading} />
          <FeatureGrid items={TRY_INCLUDES.items} cols={4} />
        </Section>

        <Section tone="dark" label={TRY_NEXT.heading}>
          <SectionHeader heading={TRY_NEXT.heading} intro={TRY_NEXT.intro} split />
          <OptionRail items={TRY_NEXT.steps} />
          <div className="s-follow"><Actions links={[{ ...TRY_NEXT.deploy }, { ...TRY_NEXT.talk }]} /></div>
        </Section>

        <Section label={HOME_PROOF.faqHeading}>
          <Split ratio="wide-right">
            <Heading>{HOME_PROOF.faqHeading}</Heading>
            <FaqAccordion faqs={TRY_FAQS} />
          </Split>
        </Section>
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
