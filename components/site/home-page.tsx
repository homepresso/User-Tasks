import type { ScreenshotName } from '@/lib/docs/screenshot-names'
import { CTA, HOME_AGENTS, HOME_BUILD, HOME_DEPLOY, HOME_HERO, HOME_MODERNISE, HOME_OPEN_SOURCE, HOME_PROOF, HOME_SECURITY } from '@/lib/site-copy'
import { repositoryUrl } from '@/lib/site-links'
import { ProductDemo } from '@/components/marketing/demo/product-demo'
import { CodeBlock } from './code-block'
import { CtaBand } from './cta-band'
import { FaqAccordion } from './faq'
import { FeatureGrid, OptionRail } from './feature-grid'
import { Hero } from './hero'
import { SiteFooter } from './footer'
import { SiteNav } from './nav'
import { Button, Heading, InlineList, Note, Section, SectionHeader, SiteRoot, Split, Stack, Text, TextLink, WithGradientEnding } from './primitives'
import { RowList } from './row-list'
import { Screenshot } from './screenshot'
import { Tabs } from './tabs'

/**
 * The homepage (`/`), in the nine approved sections: nav, hero with the
 * interactive walkthrough, deploy anywhere, security and control, build
 * business apps, replace what is retired, agents, open source, then use
 * cases, questions and the closing call to action. All copy comes from
 * lib/site-copy/home.ts. Server-rendered; the client islands are the
 * walkthrough (ProductDemo, unchanged from the old homepage), the tabs and
 * the copy button.
 */
export function HomePage() {
  const repo = repositoryUrl()
  return (
    <SiteRoot>
      <SiteNav />
      <main id="main">
        {/* 2. Hero, with the walkthrough in the prominent spot right under it. */}
        <Hero size="display" heading={<WithGradientEnding text={HOME_HERO.heading} accent={HOME_HERO.headingAccent} />} intro={HOME_HERO.intro} actions={[HOME_HERO.primary, HOME_HERO.secondary]} after={<div><TextLink href={HOME_HERO.tertiary.href}>{HOME_HERO.tertiary.label}</TextLink></div>} facts={HOME_HERO.facts}>
          <p className="s-demo-caption">{HOME_HERO.walkthroughCaption}</p>
          <div className="s-glow"><ProductDemo /></div>
        </Hero>

        {/* 3. Deploy anywhere. */}
        <Section id="deploy" label="Deploy anywhere">
          <SectionHeader heading={HOME_DEPLOY.heading} intro={HOME_DEPLOY.intro} split />
          <OptionRail items={HOME_DEPLOY.options} />
          <div className="s-follow" data-gap="sm">
            <Note>{HOME_DEPLOY.sameEverywhere} {HOME_DEPLOY.outbound}</Note>
            <Text small>{HOME_DEPLOY.tryFirst.lead} <TextLink href={HOME_DEPLOY.tryFirst.href}>{HOME_DEPLOY.tryFirst.label}</TextLink></Text>
          </div>
        </Section>

        {/* 4. Security and control. */}
        <Section tone="muted" id="security" label="Security and control">
          <SectionHeader heading={HOME_SECURITY.heading} intro={HOME_SECURITY.intro} />
          <FeatureGrid items={HOME_SECURITY.capabilities} cols={3} />
          <div className="s-follow"><Button href={HOME_SECURITY.link.href} variant="text">{HOME_SECURITY.link.label}</Button></div>
        </Section>

        {/* 5. Build business apps: a sentence and a real screenshot per tab. */}
        <Section id="platform" label="Build business apps">
          <SectionHeader heading={HOME_BUILD.heading} intro={HOME_BUILD.intro} />
          <Tabs
            label="What you can build"
            items={HOME_BUILD.tabs.map((tab) => ({
              title: tab.title,
              panel: <>
                <Stack>
                  <Heading level={3}>{tab.title}</Heading>
                  <Text>{tab.body}</Text>
                  {tab.href && <Button href={tab.href} variant="text">{tab.linkLabel}</Button>}
                </Stack>
                <Screenshot name={tab.shot as ScreenshotName} alt={tab.alt} crop sizes="(min-width: 1216px) 800px, (min-width: 1024px) 60vw, 100vw" />
              </>,
            }))}
          />
        </Section>

        {/* 6. Replace what is retired, build on what you keep. */}
        <Section tone="dark" id="modernise" label="Replace what is retired">
          <SectionHeader heading={HOME_MODERNISE.heading} intro={HOME_MODERNISE.intro} split />
          <RowList rows={HOME_MODERNISE.rows} />
        </Section>

        {/* 7. Agents. */}
        <Section id="agents" label="Agents">
          <SectionHeader heading={HOME_AGENTS.heading} intro={HOME_AGENTS.intro} />
          <Split ratio="wide-right">
            <Stack gap="lg">
              <Stack><Heading level={3}>{HOME_AGENTS.build.title}</Heading><Text>{HOME_AGENTS.build.body}</Text></Stack>
              <Stack><Heading level={3}>{HOME_AGENTS.work.title}</Heading><Text>{HOME_AGENTS.work.body}</Text></Stack>
            </Stack>
            <Screenshot
              name="assistant-plan"
              alt="The agent panel beside the home page, with a build plan for a leave request process: a data table, two forms and a workflow, waiting for a person to choose Build all"
              crop
              sizes="(min-width: 1216px) 640px, (min-width: 960px) 52vw, 100vw"
            />
          </Split>
          <div className="s-follow">
            <Text small>{HOME_AGENTS.providers.lead} {HOME_AGENTS.providers.names.join(', ')}.</Text>
            <Note>{HOME_AGENTS.providers.local}</Note>
            <Text small>{HOME_AGENTS.governance}</Text>
            <Button href={HOME_AGENTS.link.href} variant="text">{HOME_AGENTS.link.label}</Button>
          </div>
        </Section>

        {/* 8. Open source, built for developers. */}
        <Section tone="muted" id="open-source" label="Open source">
          <Split ratio="wide-right">
            <Stack gap="lg">
              <Heading>{HOME_OPEN_SOURCE.heading}</Heading>
              {HOME_OPEN_SOURCE.body.map((paragraph) => <Text key={paragraph}>{paragraph}</Text>)}
              <InlineList label="Developer documentation" items={HOME_OPEN_SOURCE.links.map((link) => <TextLink key={link.href} href={link.href}>{link.label}</TextLink>)} />
              {repo && <Button href={repo} variant="text">{HOME_OPEN_SOURCE.github}</Button>}
            </Stack>
            <CodeBlock code={HOME_OPEN_SOURCE.snippet} />
          </Split>
        </Section>

        {/* 9. Proof: use cases and common questions, then the close. */}
        <Section id="use-cases" label="Use cases and common questions">
          <Split>
            <Stack gap="lg">
              <SectionHeader heading={HOME_PROOF.useCases.heading} intro={HOME_PROOF.useCases.intro} />
              <ul className="s-row-links" data-size="body">
                {HOME_PROOF.useCases.items.map((item) => <li key={item.href}><TextLink href={item.href}>{item.label}</TextLink></li>)}
              </ul>
              <Button href={HOME_PROOF.useCases.all.href} variant="text">{HOME_PROOF.useCases.all.label}</Button>
            </Stack>
            <Stack gap="lg">
              <Heading id="faq">{HOME_PROOF.faqHeading}</Heading>
              <FaqAccordion faqs={HOME_PROOF.faqs} />
            </Stack>
          </Split>
        </Section>

        <CtaBand heading={HOME_PROOF.close.heading} intro={HOME_PROOF.close.intro} actions={[HOME_PROOF.close.primary, HOME_PROOF.close.secondary, CTA.talk]} />
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
