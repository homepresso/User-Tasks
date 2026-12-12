import { DocLinks, MarketingFooter, MarketingHeader } from "@/components/marketing/marketing-ui"
import { SharePointTrialForm } from "@/components/marketing/sharepoint-trial-form"
import { SHAREPOINT_PRICE, SHAREPOINT_TRIAL } from "@/lib/seo/sharepoint-facts"
import { breadcrumbNode, faqNode, jsonLdHtml, webPageNode } from "@/lib/seo/site"
import { publicBaseUrl } from "@/lib/deployment"
import { Button, FactsLine, GradientText, Heading, Section, Split, Stack, Text } from "@/components/site/primitives"
import { Hero } from "@/components/site/hero"
import { FaqAccordion } from "@/components/site/faq"

const INCLUDED = [
  "Every feature of the SharePoint extension, on one farm",
  "The UserTasks button, generated forms inside SharePoint, list-event workflows",
  "InfoPath and SharePoint Designer 2010 importers",
  "Works on air-gapped farms: copy a request code, paste the licence back",
]

export const TRIAL_FAQS: Array<{ question: string; answer: string }> = [
  { question: "What do I need for the SharePoint trial?", answer: "A SharePoint Server 2016, 2019 or Subscription Edition farm, self-hosted UserTasks next to it (Docker or Kubernetes), a work email address and the farm ID. Get the farm ID by running (Get-SPFarm).Id in SharePoint Management Shell on a farm server." },
  { question: "How do I install the trial licence?", answer: "If UserTasks can reach usertasks.com, start the trial from Settings → Extensions and it installs itself. Otherwise sign in as an instance admin, open Settings → Licence and upload the .licence file from the email, or paste the licence text." },
  { question: "What happens when the trial ends?", answer: "The extension stops 24 hours after the trial expires, with warnings from 7 days before. Lists that use UserTasks forms go back to SharePoint's own forms and workflows started by SharePoint events pause. Nothing is deleted, and adding a licence puts the same forms back and resumes the paused workflows." },
  { question: "Can I have more than one trial?", answer: "There is one trial per farm and one per company email domain. Asking again for the same farm sends the same licence again. To try a second farm, contact us." },
]

/** /sharepoint/trial: why, what's included, the form (or "Contact us" until trials are switched on), the terms. */
export function SharePointTrialPage({ available, defaultCode = "" }: { available: boolean; defaultCode?: string }) {
  const baseUrl = publicBaseUrl()
  const jsonLd = [
    webPageNode(baseUrl, SHAREPOINT_TRIAL.path, { name: SHAREPOINT_TRIAL.title, description: SHAREPOINT_TRIAL.description }),
    breadcrumbNode(baseUrl, [{ name: "SharePoint on-premises", path: "/sharepoint" }, { name: "Free trial", path: SHAREPOINT_TRIAL.path }]),
    faqNode(TRIAL_FAQS),
  ]
  return (
    <div className="site">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(jsonLd) }} />
      <MarketingHeader />
      <main id="main">
        <Hero
          label="Introduction"
          crumbs={[{ label: "SharePoint on-premises", href: "/sharepoint" }, "Free trial"]}
          heading={<>Try UserTasks on <GradientText>your own SharePoint farm.</GradientText></>}
          intro="Replace SharePoint 2010 workflows and InfoPath forms on SharePoint Server 2016, 2019 and Subscription Edition. Fill in the form and you get a signed trial licence for your farm straight away."
          after={(
            <>
              <FactsLine facts={[`${SHAREPOINT_TRIAL.days}-day free trial · No card`, ...INCLUDED]} />
              <Stack>
                <Text small>Self-hosted UserTasks · Air-gapped</Text>
                <Text small>After the trial: {SHAREPOINT_PRICE.amount} {SHAREPOINT_PRICE.currency} {SHAREPOINT_PRICE.unit}, including {SHAREPOINT_PRICE.includes}.</Text>
              </Stack>
            </>
          )}
          aside={(
            <section aria-label="Start your trial" className="s-panel">
              {available ? (
                <Stack gap="lg">
                  <Stack>
                    <Heading level={2} size="h3">Start your {SHAREPOINT_TRIAL.days}-day trial</Heading>
                    <Text small>Already running self-hosted UserTasks? You can also start it from Settings → Extensions.</Text>
                  </Stack>
                  <SharePointTrialForm defaultCode={defaultCode} />
                </Stack>
              ) : (
                <div data-testid="trial-unavailable">
                  <Stack gap="lg">
                    <Stack>
                      <Heading level={2} size="h3">Trials aren&apos;t available yet</Heading>
                      <Text small>Self-serve trials open soon. Tell us about your farm and we&apos;ll set one up for you.</Text>
                    </Stack>
                    <Button href="/contact" size="lg" className="w-full">Contact us</Button>
                  </Stack>
                </div>
              )}
            </section>
          )}
        />

        <Section label="Questions">
          <Split ratio="wide-right">
            <Heading>Questions</Heading>
            <FaqAccordion faqs={TRIAL_FAQS} />
          </Split>
        </Section>

        <Section id="terms" tone="muted" label="Trial terms">
          <Split ratio="wide-right">
            <Heading>Trial terms</Heading>
            <div>
              <ul className="s-points">
                <li>The trial is free, for evaluation, for {SHAREPOINT_TRIAL.days} days from when the licence is issued, on the one SharePoint farm you name.</li>
                <li>One trial per farm and per company email domain. We may refuse or end trials that misuse this.</li>
                <li>We keep your name, work email, company, farm ID and (when UserTasks sent the request) its instance ID and address, to issue the licence, contact you about the trial and prevent repeat trials. We don&apos;t sell them.</li>
                <li>When the trial ends the extension stops 24 hours after expiry. Lists go back to SharePoint&apos;s own forms and SharePoint-triggered workflows pause; your data stays in your own systems and nothing is deleted.</li>
                <li>The trial comes as is, without support commitments. A paid licence ({SHAREPOINT_PRICE.amount} {SHAREPOINT_PRICE.currency} per farm per year) includes updates and support.</li>
              </ul>
              <DocLinks links={[
                { href: "/sharepoint", label: "UserTasks for SharePoint" },
                { href: "/docs/sharepoint/trial", label: "Trial guide" },
                { href: "/install", label: "Install self-hosted UserTasks" },
                { href: "/contact", label: "Contact us" },
              ]} />
            </div>
          </Split>
        </Section>
      </main>
      <MarketingFooter />
    </div>
  )
}
