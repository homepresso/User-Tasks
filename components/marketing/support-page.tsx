import { GradientText, Heading, Section, SiteRoot, Split, Stack, Text } from "@/components/site/primitives"
import { CtaBand } from "@/components/site/cta-band"
import { PAGE_CLOSES } from "@/lib/site-copy/closing"
import { Hero } from "@/components/site/hero"
import Link from "next/link"
import { BookOpen, Building2, GitFork, GraduationCap, Landmark, Mail, Phone, Server, Users } from "lucide-react"
import { CheckList, DocLinks, FaqList, MarketingFooter, MarketingHeader, SectionHeading } from "@/components/marketing/marketing-ui"
import { publicBaseUrl } from "@/lib/deployment"
import { repositoryUrl } from "@/lib/site-links"
import { breadcrumbNode, faqNode, jsonLdHtml, webPageNode } from "@/lib/seo/site"
import {
  CONSULTING, SUPPORT_CONTACT_HREF, SUPPORT_FAQS, SUPPORT_INCLUDES, SUPPORT_PAGE, SUPPORT_PLANS, SUPPORT_UPDATED,
  supportServiceNodes, type SupportPlan, type SupportPlanId,
} from "@/lib/seo/support"

/**
 * /support: the paid support plans and consulting (lib/seo/support.ts).
 * States only the owner's facts: four plans (three monthly USD prices, the
 * public sector on request), email support with phone support when needed,
 * and consultants from $250 an hour. No response times or SLAs.
 */

const PLAN_ICONS: Record<SupportPlanId, typeof Users> = { smb: Users, "mid-market": Building2, enterprise: Server, "public-sector": Landmark }
const INCLUDE_ICONS = [Mail, Phone]

function PlanPrice({ plan }: { plan: SupportPlan }) {
  if (!plan.price) {
    return (
      <div>
        <p className="s-heading" data-size="h2">Contact us</p>
        <p className="mt-1 text-sm text-(color:--site-fg-body)">Priced on request</p>
      </div>
    )
  }
  return (
    <div>
      <p className="s-heading" data-size="h2">{plan.price.amount}<span className="ml-1 text-base font-semibold tracking-normal text-(color:--site-fg-muted)">{plan.price.currency}</span></p>
      <p className="mt-1 text-sm text-(color:--site-fg-body)">{plan.price.unit}</p>
    </div>
  )
}

function PlanCard({ plan }: { plan: SupportPlan }) {
  const Icon = PLAN_ICONS[plan.id]
  const headingId = `plan-${plan.id}-title`
  return (
    <article aria-labelledby={headingId} className="s-card h-full grid-rows-[auto_auto_auto_1fr_auto] p-6" data-reveal data-support-plan={plan.id}>
      <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
      <h3 id={headingId} className="s-heading" data-size="h3">{plan.name}</h3>
      <div className="mt-2 border-t border-(color:--site-line) pt-4"><PlanPrice plan={plan} /></div>
      <div><CheckList items={SUPPORT_INCLUDES.map((item) => item.title)} /></div>
      <div className="pt-6">
        <Link href={SUPPORT_CONTACT_HREF} className="s-button w-full" data-variant="primary" data-size="lg" data-testid={`support-cta-${plan.id}`}>
          {plan.cta}<span className="s-sr-only"> about the {plan.name} plan</span>
        </Link>
      </div>
    </article>
  )
}

/** Mini-cards under the hero copy: each plan and its price at a glance. */
function HeroOverview() {
  return (
    <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-4">
      {SUPPORT_PLANS.map((plan) => {
        const Icon = PLAN_ICONS[plan.id]
        return (
          <li key={plan.id} className="grid">
            <a href={`#plan-${plan.id}`} className="flex h-full flex-col rounded-(--site-radius-lg) border border-(color:--site-dark-line) bg-(color:--site-dark-bg-raised) p-5 text-(color:--site-dark-fg-body) no-underline transition-colors hover:border-(color:--site-dark-fg-muted)">
              <span className="flex items-center gap-2 font-semibold text-(color:--site-dark-fg)"><Icon size={17} className="text-(color:--site-accent)" aria-hidden="true" />{plan.name}</span>
              <span className="mt-4 text-2xl font-semibold tracking-tight text-(color:--site-dark-fg)">
                {plan.price ? <>{plan.price.amount} <span className="text-sm font-semibold text-(color:--site-dark-fg-body)">USD {plan.price.unit}</span></> : <>Contact us <span className="text-sm font-semibold text-(color:--site-dark-fg-body)">for a quote</span></>}
              </span>
            </a>
          </li>
        )
      })}
    </ul>
  )
}

export function SupportPage() {
  const baseUrl = publicBaseUrl()
  const path = SUPPORT_PAGE.path
  const repoUrl = repositoryUrl()
  const jsonLd = [
    webPageNode(baseUrl, path, { name: SUPPORT_PAGE.title, description: SUPPORT_PAGE.description, updated: SUPPORT_UPDATED }),
    breadcrumbNode(baseUrl, [{ name: "Extensions", path: "/extensions" }, { name: SUPPORT_PAGE.eyebrow, path }]),
    ...supportServiceNodes(baseUrl),
    faqNode(SUPPORT_FAQS),
  ]

  return (
    <SiteRoot>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(jsonLd) }} />
      <MarketingHeader tone="night" />
      <main id="main">
        <Hero
          crumbs={[{ label: "Extensions", href: "/extensions" }, "Support"]}
          heading={<>Support from the team that <GradientText>builds UserTasks.</GradientText></>}
          intro={<>Paid support plans for teams running UserTasks: <strong className="text-(color:--site-dark-fg)">email support, and phone support when needed.</strong> Plans are priced per month in USD, and consultants are on hand from $250 an hour.</>}
          actions={[{ href: "#plans", label: "Compare the plans" }, { href: SUPPORT_CONTACT_HREF, label: "Talk to us" }]}
          facts={["Email support, and phone support when needed", "Monthly plans, priced in USD", `Consultants from ${CONSULTING.rate.amount} USD ${CONSULTING.rate.unit}`]}
        >
          <HeroOverview />
        </Hero>

        <Section id="plans" tone="muted" label="Support plans">
          <SectionHeading eyebrow="Support plans" title={<span id="plans-title">Four plans, priced per month.</span>} align="center">
            Every plan includes email support, and phone support when needed. Public sector plans are quoted on request.
          </SectionHeading>
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {SUPPORT_PLANS.map((plan) => <div key={plan.id} id={`plan-${plan.id}`} className="scroll-mt-24"><PlanCard plan={plan} /></div>)}
          </div>
          <p className="mt-8 text-center text-sm text-(color:--site-fg-body)">{SUPPORT_PAGE.detailsNote}</p>
        </Section>

        <Section label="What's included">
          <Split ratio="wide-right">
            <Stack>
              <Heading id="included-title">Email, and the phone when needed</Heading>
              <Text>{SUPPORT_PAGE.definition}</Text>
            </Stack>
            <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2">
              {SUPPORT_INCLUDES.map((item, index) => {
                const Icon = INCLUDE_ICONS[index % INCLUDE_ICONS.length]
                return (
                  <li key={item.title} className="s-card" data-reveal>
                    <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
                    <h3 className="s-heading" data-size="h4">{item.title}</h3>
                    <p className="s-small">{item.body}</p>
                  </li>
                )
              })}
            </ul>
          </Split>
        </Section>

        <Section id="consulting" tone="muted" label="Consulting">
          <div className="mx-auto max-w-4xl rounded-(--site-radius-xl) border border-(color:--site-line) bg-(color:--site-bg) shadow-(--site-shadow-frame)">
            <div className="grid gap-8 p-6 sm:p-10 md:grid-cols-[1fr_1.2fr]">
              <div>
                <Heading id="consulting-title" size="h3">Consultants on hand</Heading>
                <div className="mt-4"><p className="s-heading" data-size="h1"><span className="text-base font-semibold tracking-normal text-(color:--site-fg-muted)">from </span>{CONSULTING.rate.amount}<span className="ml-1 text-base font-semibold tracking-normal text-(color:--site-fg-muted)">{CONSULTING.rate.currency}</span></p></div>
                <p className="mt-1 text-sm text-(color:--site-fg-body)">{CONSULTING.rate.unit}</p>
                <Link href={SUPPORT_CONTACT_HREF} className="s-button mt-6 w-full" data-variant="primary" data-size="lg" data-testid="consulting-cta">Talk to us about consulting</Link>
              </div>
              <div>
                <p className="m-0 text-sm leading-6 text-(color:--site-fg-body)">{CONSULTING.summary} Tell us what you are working on and we&rsquo;ll talk it through with you.</p>
                <CheckList items={CONSULTING.areas} />
              </div>
            </div>
          </div>
        </Section>

        <Section label="Paid support is optional">
          <SectionHeading eyebrow="Open source" title={<span id="community-title">Paid support is optional.</span>}>
            UserTasks is open source under Apache-2.0 and free to run. The documentation, tutorials and install guides are free for everyone, so you can run the open-source edition without a plan.
          </SectionHeading>
          <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-4">
            {[
              { href: "/docs", label: "Documentation", icon: BookOpen, external: false },
              { href: "/docs/tutorials", label: "Tutorials", icon: GraduationCap, external: false },
              { href: "/open-source", label: "Open source", icon: GitFork, external: false },
              ...(repoUrl ? [{ href: repoUrl, label: "Source code on GitHub", icon: GitFork, external: true }] : [{ href: "/install", label: "Install guide", icon: Server, external: false }]),
            ].map((item) => {
              const Icon = item.icon
              const className = "s-card s-card-link h-full"
              const body = <><span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span><span className="s-heading" data-size="h4">{item.label}</span></>
              return <li key={item.href} className="grid">{item.external ? <a href={item.href} className={className}>{body}</a> : <Link href={item.href} className={className}>{body}</Link>}</li>
            })}
          </ul>
        </Section>

        <FaqList faqs={SUPPORT_FAQS} />

        <Section tight label="More">
          <DocLinks links={[
            { href: "/extensions", label: "All extensions" },
            { href: "/install", label: "Install UserTasks" },
            { href: "/deploy-anywhere", label: "Deploy anywhere" },
            { href: SUPPORT_CONTACT_HREF, label: "Contact us" },
          ]} />
        </Section>
        <CtaBand heading={PAGE_CLOSES.support.heading} intro={PAGE_CLOSES.support.intro} actions={[PAGE_CLOSES.support.primary, PAGE_CLOSES.support.secondary]} />
      </main>
      <MarketingFooter />
    </SiteRoot>
  )
}
