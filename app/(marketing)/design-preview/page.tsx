import type { ScreenshotName } from '@/lib/docs/screenshot-names'
import { pageMetadata } from '@/lib/seo/site'
import { CTA, HOME_AGENTS, HOME_BUILD, HOME_DEPLOY, HOME_HERO, HOME_MODERNISE, HOME_OPEN_SOURCE, HOME_PROOF, HOME_SECURITY } from '@/lib/site-copy'
import {
  Actions, Button, CodeBlock, FactsLine, FaqAccordion, FeatureGrid, Heading, InlineList, Lead, Note, OptionRail, RowList,
  Screenshot, Section, SectionHeader, SiteFooter, SiteNav, SiteRoot, Split, Stack, Tabs, Text, TextLink,
} from '@/components/site'

/**
 * /design-preview: the Phase 2 design system on one page, for the owner to
 * review the look before the homepage rebuild. Cloud mode only (the marketing
 * layout 404s elsewhere), noindex, and not in the sitemap. Uses the real
 * homepage copy from lib/site-copy.
 */
export const metadata = pageMetadata({
  path: '/design-preview',
  title: 'Design preview | UserTasks',
  description: 'Internal preview of the public site design system.',
  noindex: true,
})

const SWATCHES: Array<[string, string]> = [
  ['--site-n-950', 'Charcoal 950'], ['--site-n-850', 'Charcoal 850'], ['--site-n-700', 'Neutral 700'], ['--site-n-500', 'Neutral 500'],
  ['--site-n-300', 'Neutral 300'], ['--site-n-200', 'Neutral 200'], ['--site-n-50', 'Neutral 50'], ['--site-n-0', 'White'],
  ['--site-accent', 'Accent'], ['--site-accent-hover', 'Accent hover'], ['--site-accent-ink', 'Accent ink (text on white)'],
]

export default function DesignPreview() {
  return (
    <SiteRoot>
      <SiteNav />
      <main id="main">
        <Section tight label="About this page">
          <Stack>
            <Heading level={1} size="h2">Design preview</Heading>
            <Text>Phase 2 of the site revamp: tokens, type and the base components, filled with the approved homepage copy. Not indexed and not linked from the site.</Text>
          </Stack>
        </Section>

        <Section tone="muted" label="Tokens">
          <Split>
            <Stack gap="lg">
              <Heading size="h3">Colour</Heading>
              <ul className="s-swatches">
                {SWATCHES.map(([token, name]) => <li key={token} className="s-swatch"><span style={{ background: `var(${token})` }} /><code>{name}</code></li>)}
              </ul>
            </Stack>
            <Stack gap="lg">
              <Heading size="h3">Type: Inter and JetBrains Mono</Heading>
              <Heading level={3} size="display">Display 68</Heading>
              <Heading level={3} size="h1">Heading 1 at 52</Heading>
              <Heading level={3} size="h2">Heading 2 at 40</Heading>
              <Heading level={3} size="h3">Heading 3 at 22</Heading>
              <Heading level={4}>Heading 4 at 17</Heading>
              <Lead>Lead text at 19 for section intros, with a comfortable line height.</Lead>
              <Text>Body text at 17. Specific nouns over adjectives: runs with no outbound network access.</Text>
              <Text small>Small text at 15 for captions and secondary lines.</Text>
              <div className="s-actions"><Button href="#">Primary button</Button><Button href="#" variant="secondary">Secondary button</Button><Button href="#" variant="text">Text link</Button></div>
            </Stack>
          </Split>
        </Section>

        <Section tone="dark" label="Hero">
          <Stack gap="lg">
            <div style={{ maxWidth: '50rem', display: 'grid', gap: 'var(--site-space-6)' }}>
              <Heading level={2} size="display">{HOME_HERO.heading}</Heading>
              <Lead>{HOME_HERO.intro}</Lead>
              <Actions size="lg" links={[HOME_HERO.primary, HOME_HERO.secondary]} />
              <TextLink href={HOME_HERO.tertiary.href}>{HOME_HERO.tertiary.label}</TextLink>
              <FactsLine facts={HOME_HERO.facts} />
            </div>
            <div style={{ marginTop: 'var(--site-space-8)' }}>
              <Screenshot name="workflows-process-viewer" url="tasks.example.com/workflows" alt="The process view of a completed purchase request run in swimlanes" crop priority sizes="(min-width: 1216px) 1140px, 100vw" />
            </div>
          </Stack>
        </Section>

        <Section id="deploy" label="Deploy anywhere">
          <SectionHeader heading={HOME_DEPLOY.heading} intro={HOME_DEPLOY.intro} split />
          <OptionRail items={HOME_DEPLOY.options} />
          <div style={{ marginTop: 'var(--site-space-12)', display: 'grid', gap: 'var(--site-space-4)' }}>
            <Note>{HOME_DEPLOY.sameEverywhere} {HOME_DEPLOY.outbound}</Note>
            <Text small>{HOME_DEPLOY.tryFirst.lead} <TextLink href={HOME_DEPLOY.tryFirst.href}>{HOME_DEPLOY.tryFirst.label}</TextLink></Text>
          </div>
        </Section>

        <Section tone="muted" id="security" label="Security and control">
          <SectionHeader heading={HOME_SECURITY.heading} intro={HOME_SECURITY.intro} />
          <FeatureGrid items={HOME_SECURITY.capabilities} cols={3} />
          <div style={{ marginTop: 'var(--site-space-8)' }}><Button href={HOME_SECURITY.link.href} variant="text">{HOME_SECURITY.link.label}</Button></div>
        </Section>

        <Section id="platform" label="Build business apps">
          <SectionHeader heading={HOME_BUILD.heading} intro={HOME_BUILD.intro} />
          <Tabs
            label="What you can build"
            items={HOME_BUILD.tabs.map((tab) => ({
              title: tab.title,
              panel: <>
                <Stack><Heading level={3}>{tab.title}</Heading><Text>{tab.body}</Text>{tab.href && <Button href={tab.href} variant="text">{tab.linkLabel}</Button>}</Stack>
                <Screenshot name={tab.shot as ScreenshotName} alt={tab.alt} crop />
              </>,
            }))}
          />
        </Section>

        <Section tone="dark" id="modernise" label="Replace what is retired">
          <SectionHeader heading={HOME_MODERNISE.heading} intro={HOME_MODERNISE.intro} split />
          <RowList rows={HOME_MODERNISE.rows} />
        </Section>

        <Section id="agents" label="Agents">
          <SectionHeader heading={HOME_AGENTS.heading} intro={HOME_AGENTS.intro} />
          <Split>
            <Stack><Heading level={3}>{HOME_AGENTS.build.title}</Heading><Text>{HOME_AGENTS.build.body}</Text></Stack>
            <Stack><Heading level={3}>{HOME_AGENTS.work.title}</Heading><Text>{HOME_AGENTS.work.body}</Text></Stack>
          </Split>
          <div style={{ marginTop: 'var(--site-space-12)', display: 'grid', gap: 'var(--site-space-5)' }}>
            <Text small>{HOME_AGENTS.providers.lead} {HOME_AGENTS.providers.names.join(', ')}.</Text>
            <Note>{HOME_AGENTS.providers.local}</Note>
            <Text small>{HOME_AGENTS.governance}</Text>
            <Button href={HOME_AGENTS.link.href} variant="text">{HOME_AGENTS.link.label}</Button>
          </div>
        </Section>

        <Section tone="muted" id="open-source" label="Open source">
          <Split ratio="wide-right">
            <Stack gap="lg">
              <Heading>{HOME_OPEN_SOURCE.heading}</Heading>
              {HOME_OPEN_SOURCE.body.map((paragraph) => <Text key={paragraph}>{paragraph}</Text>)}
              <InlineList label="Developer documentation" items={HOME_OPEN_SOURCE.links.map((link) => <TextLink key={link.href} href={link.href}>{link.label}</TextLink>)} />
            </Stack>
            <CodeBlock code={HOME_OPEN_SOURCE.snippet} />
          </Split>
        </Section>

        <Section id="use-cases" label="Use cases and questions">
          <Split>
            <Stack gap="lg">
              <SectionHeader heading={HOME_PROOF.useCases.heading} intro={HOME_PROOF.useCases.intro} />
              <ul className="s-row-links" style={{ fontSize: 'var(--site-body)' }}>
                {HOME_PROOF.useCases.items.map((item) => <li key={item.href}><TextLink href={item.href}>{item.label}</TextLink></li>)}
              </ul>
              <Button href={HOME_PROOF.useCases.all.href} variant="text">{HOME_PROOF.useCases.all.label}</Button>
            </Stack>
            <Stack gap="lg">
              <Heading>{HOME_PROOF.faqHeading}</Heading>
              <FaqAccordion faqs={HOME_PROOF.faqs} />
            </Stack>
          </Split>
        </Section>

        <Section tone="dark" label="Get started">
          <div style={{ maxWidth: '44rem', display: 'grid', gap: 'var(--site-space-6)' }}>
            <Heading size="h1">{HOME_PROOF.close.heading}</Heading>
            <Lead>{HOME_PROOF.close.intro}</Lead>
            <Actions size="lg" links={[HOME_PROOF.close.primary, HOME_PROOF.close.secondary]} />
            <TextLink href={CTA.talk.href}>{CTA.talk.label}</TextLink>
          </div>
        </Section>
      </main>
      <SiteFooter />
    </SiteRoot>
  )
}
