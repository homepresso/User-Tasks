import type { Metadata } from 'next'
import { pageMetadata } from '@/lib/seo/site'
import { CONTACT_PAGE } from '@/lib/seo/public-pages'
import { ContactForm } from '@/components/marketing/contact-form'
import { MarketingFooter, MarketingHeader } from '@/components/marketing/marketing-ui'
import { Heading, Hero, Stack, Text } from '@/components/site'

export const metadata: Metadata = pageMetadata({ path: '/contact', title: 'Contact UserTasks | Workflow automation, migration and on-premises', description: CONTACT_PAGE.description, socialTitle: CONTACT_PAGE.title })

/** /contact: the site hero with the topics as its facts line, and the form as a white card beside it (below it on narrow screens). */
export default function ContactPage() {
  return (
    <div className="min-h-screen bg-(color:--site-bg) text-(color:--site-fg)">
      <MarketingHeader />
      <main id="main">
        <Hero
          crumbs={['Contact']}
          heading="Let's talk about the process you need to run"
          intro="Tell us what you are automating, replacing, or deploying. We can discuss workflow architecture, BPM, K2 or Nintex migration, integrations, private networking, and on-premises requirements."
          facts={['Workflow and BPM design', 'Private and on-premises deployment', 'Migration and product evaluation']}
          aside={(
            <div className="s-panel">
              <Stack gap="lg">
                <Stack>
                  <Heading level={2} size="h3">Send us a message</Heading>
                  <Text small>Complete the form and the UserTasks team will follow up.</Text>
                </Stack>
                <ContactForm />
              </Stack>
            </div>
          )}
        />
      </main>
      <MarketingFooter cta={false} />
    </div>
  )
}
