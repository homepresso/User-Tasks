import type { CSSProperties, ReactNode } from "react"
import Link from "next/link"
import { Check, GitCompareArrows, History, RotateCcw, Undo2 } from "lucide-react"
import { CheckList, DocLinks, FaqList, FeatureCard, InlineCode, MarketingFooter, MarketingHeader, SectionHeading, Snippet } from "@/components/marketing/marketing-ui"
import { TopologyDiagram } from "@/components/topology/topology-diagram"
import { AREAS, AREA_LABEL, DEPLOY_ANYWHERE, getTopology } from "@/lib/topologies"
import { Button, GradientText, Heading, InlineList, Lead, Note, Section } from "@/components/site/primitives"
import { Hero } from "@/components/site/hero"
import { CtaBand } from "@/components/site/cta-band"

/**
 * /deploy-anywhere: the five deployment topologies, the "start on Supabase,
 * move each area whenever you're ready" story and the provider grid. Server-rendered, data
 * from lib/topologies.ts (the same source as the docs diagrams). Provider
 * names are plain text: no third-party logos.
 */

const SITE_URL = "https://usertasks.com"

const THEME = {
  "--theme-card-bg": "var(--mkt-white)",
  "--theme-card-text": "var(--mkt-ink)",
  "--theme-surface": "var(--mkt-canvas)",
  "--theme-surface-border": "var(--mkt-line)",
  "--theme-muted-text": "var(--mkt-muted)",
} as CSSProperties

const NAV = [
  { id: "supabase", label: "Supabase only" },
  { id: "hybrid", label: "Hybrid" },
  { id: "single-cloud", label: "Single cloud" },
  { id: "multi-cloud", label: "Multi-cloud" },
  { id: "on-premises", label: "On-premises" },
]

const STEPS = [
  { title: "Deploy on Supabase", body: "One project gives you the database, auth, storage, realtime and scheduling. No provider settings: every area starts on its default." },
  { title: "Move areas when you're ready", body: "If you'd like to use other services, move files to your bucket, email to your domain, secrets to your vault or sign-in to your IdP. One switch per area with the Infrastructure add-on; the app keeps running." },
  { title: "Settle where it suits you", body: "Stay on Supabase, stop at hybrid, or carry on to a single cloud, several clouds, or a network with no internet at all. The database moves last." },
]

const SAFETY = [
  { icon: GitCompareArrows, title: "Pre-flight checks", body: "The target is probed before anything changes: reachable, writable, configured. A failed check stops the switch." },
  { icon: History, title: "Backup and step log", body: "Settings and every row a switch touches are backed up; each step is recorded as it starts and finishes." },
  { icon: RotateCcw, title: "Idempotent steps", body: "If a step fails, fix the cause and run the same command again. The provider setting is written last." },
  { icon: Undo2, title: "Rollback", body: "usertasks-admin rollback restores settings and undoes data changes where it can: URLs, accounts, pg_cron jobs, data keys." },
]

const SWITCH_SNIPPET = `usertasks-admin status
usertasks-admin switch storage --to s3 --dry-run
usertasks-admin switch storage --to s3 --yes
usertasks-admin switch email --to ses --yes
usertasks-admin history`

const FAQS = [
  { question: "Should I stay on Supabase?", answer: "Supabase is an excellent platform and our recommended way to run UserTasks. Supabase only is a complete topology, and hybrid (Supabase for the database with some areas in your own cloud account) is the most common setup. If you'd like to use other services, the Infrastructure add-on ($9,000 USD per deployment per year) moves each area whenever you're ready." },
  { question: "Can I switch back?", answer: "Yes. Every switch takes a backup and records its steps; usertasks-admin rollback restores the settings and undoes its data changes where possible. Moving the database never writes to the source, so pointing the app back is always possible." },
  { question: "Which clouds are supported?", answer: "AWS, Microsoft Azure and Google Cloud, through their own services and identities where it matters (managed identity, IAM roles, service accounts), plus any PostgreSQL, S3-compatible store, SMTP relay, OIDC or SAML identity provider and Redis-compatible cache." },
  { question: "Does it run without internet access?", answer: "Yes. The on-premises reference profile runs on a network with no route out, and its smoke test fails if the app can reach the internet: PostgreSQL, built-in auth or Keycloak, MinIO, SSE realtime, the worker and an SMTP relay." },
]

function Diagram({ id }: { id: string }) {
  const topology = getTopology(id)
  return topology ? <TopologyDiagram topology={topology} className="mt-8 block" /> : null
}

function TopologySection({ id, tone, title, when, points, diagram, docs, children }: { id: string; tone: "light" | "muted"; title: string; when: string; points: string[]; diagram?: string; docs: Array<{ href: string; label: string }>; children?: ReactNode }) {
  return (
    <Section id={id} tone={tone} label={title}>
      <div className="grid gap-8 lg:grid-cols-[1fr_1.1fr] lg:items-end">
        <div className="s-stack">
          <Heading>{title}</Heading>
          <Lead>{when}</Lead>
        </div>
        <CheckList items={points} />
      </div>
      {diagram && <Diagram id={diagram} />}
      {children}
      {docs.length > 0 && <DocLinks links={docs} />}
    </Section>
  )
}

function CloudCard({ id, href }: { id: string; href: string }) {
  const topology = getTopology(id)
  if (!topology) return null
  const items = topology.zones.flatMap((zone) => zone.items)
  return (
    <article className="s-card">
      <h3 className="s-heading" data-size="h3">{topology.name.replace("Single cloud: ", "")}</h3>
      <p className="s-small">{topology.hosting}</p>
      <dl className="mt-2 divide-y divide-(color:--site-line) text-sm">
        {[...topology.builtIn, ...items].map((item) => (
          <div key={item.area} className="flex justify-between gap-4 py-1.5">
            <dt className="shrink-0 text-(color:--site-fg-muted)">{AREA_LABEL[item.area]}</dt>
            <dd className="text-right font-medium text-(color:--site-fg)">{item.service}</dd>
          </div>
        ))}
      </dl>
      <Button href={href} variant="text" className="mt-2">The {topology.name.replace("Single cloud: ", "")} guide</Button>
    </article>
  )
}

const BADGES = [
  { key: "onPrem", label: "On-prem" },
  { key: "aws", label: "AWS" },
  { key: "azure", label: "Azure" },
  { key: "gcp", label: "Google Cloud" },
] as const

export function DeployAnywherePage() {
  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        "@id": `${SITE_URL}/${DEPLOY_ANYWHERE.slug}#webpage`,
        url: `${SITE_URL}/${DEPLOY_ANYWHERE.slug}`,
        name: DEPLOY_ANYWHERE.title,
        description: DEPLOY_ANYWHERE.description,
        isPartOf: { "@id": `${SITE_URL}/#website` },
        about: { "@id": `${SITE_URL}/#software` },
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "UserTasks", item: SITE_URL },
          { "@type": "ListItem", position: 2, name: DEPLOY_ANYWHERE.eyebrow, item: `${SITE_URL}/${DEPLOY_ANYWHERE.slug}` },
        ],
      },
      {
        "@type": "FAQPage",
        mainEntity: FAQS.map((faq) => ({ "@type": "Question", name: faq.question, acceptedAnswer: { "@type": "Answer", text: faq.answer } })),
      },
    ],
  }

  return (
    <div className="mkt relative min-h-screen bg-(color:--mkt-paper) text-(color:--mkt-ink)" style={THEME}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <MarketingHeader tone="night" />

      <main id="main">
        {/* Hero */}
        <Hero
          crumbs={["Deploy anywhere"]}
          heading=<>Start on Supabase. <GradientText>Move each piece when you’re ready.</GradientText></>
          intro={<>UserTasks splits its infrastructure into eleven areas (database, auth, storage, realtime, scheduler, email, secrets, KMS, cache, log export and directory sync), and each one has its own provider. Supabase is an excellent platform and our recommended way to run UserTasks: deploy on it with nothing else to configure. If you&rsquo;d like to use other services, move areas to <strong className="text-(color:--site-dark-fg)">AWS</strong>, <strong className="text-(color:--site-dark-fg)">Azure</strong>, <strong className="text-(color:--site-dark-fg)">Google Cloud</strong> or <strong className="text-(color:--site-dark-fg)">your own servers</strong> whenever you&rsquo;re ready, one checked, reversible switch at a time with the Infrastructure add-on.</>}
          actions={[{ href: "/docs/topologies", label: "Choose your topology" }, { href: "/docs/self-hosting/choose", label: "Self-hosting guide" }]}
          facts={["Built for your own servers", "Supabase, AWS, Azure, Google Cloud or your own servers", "Air-gapped from a signed bundle"]}
          after={(
            <nav aria-label="Topologies on this page" className="s-jump">
              <InlineList items={NAV.map((item) => <a key={item.id} href={`#${item.id}`}>{item.label}</a>)} />
            </nav>
          )}
        />

        {/* The path */}
        <Section tone="muted" label="The path every install takes">
          <SectionHeading eyebrow="The path every install takes" title="Zero configuration on day one. Your infrastructure on day ninety.">
            You never have to pick your final topology up front. Each area moves on its own, with the app running in between, so you can check every step before you take the next.
          </SectionHeading>
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2 lg:items-start">
            <ol className="grid gap-4">
              {STEPS.map((step, index) => (
                <li key={step.title} className="s-card">
                  <div className="flex gap-4">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-(color:--site-fg) text-sm font-bold text-(color:--site-bg)">{index + 1}</span>
                    <div className="grid gap-1">
                      <h3 className="s-heading" data-size="h4">{step.title}</h3>
                      <p className="s-small">{step.body}</p>
                    </div>
                  </div>
                </li>
              ))}
            </ol>
            <div className="s-stack">
              <Snippet code={SWITCH_SNIPPET} />
              <p className="s-small">
                <InlineCode>status</InlineCode> shows every area&apos;s provider and health; the switch commands plan, then move files to S3 and email to SES; <InlineCode>history</InlineCode> lists every switch with its rollback id. The same command for every area. <Link href="/docs/self-hosting/switching-providers" className="s-link">How a switch runs</Link>
              </p>
            </div>
          </div>
        </Section>

        <TopologySection
          id="supabase" tone="light" title="Supabase only"
          when="The default, and a complete topology in its own right: one Supabase project, Resend for email, and the app wherever you like to run Node.js."
          points={["Live in minutes, with nothing beyond the app to operate", "Supabase handles database backups and failover", "Any area can move later, whenever you’re ready"]}
          diagram="supabase"
          docs={[{ href: "/docs/topologies/supabase", label: "Supabase only" }]}
        />

        <TopologySection
          id="hybrid" tone="muted" title="Hybrid: Supabase plus your cloud"
          when="Keep the Supabase database, and put the areas your security team cares about under your own account: files in your bucket, email from your domain, credentials in your vault, sign-in through your IdP."
          points={["Worked examples for AWS (S3, SES, Secrets Manager), Google Cloud (Cloud Storage, Cloud Scheduler, Secret Manager) and Azure (Blob, Entra ID, Communication Services, Key Vault)", "Native identities (task roles, managed identity, service accounts) instead of keys", "The most common place to stop"]}
          diagram="hybrid-aws"
          docs={[{ href: "/docs/topologies/hybrid", label: "Hybrid examples for AWS, Google Cloud and Azure" }]}
        />

        <TopologySection
          id="single-cloud" tone="light" title="Single cloud: AWS, Azure or Google Cloud"
          when="One cloud for everything: one IAM model, one audit trail, one region. The database moves last, after auth, realtime and the scheduler."
          points={["AWS, Azure and Google Cloud reference profiles with smoke tests, plus Terraform and Bicep", "AWS with IAM everywhere: RDS and ElastiCache IAM auth, S3, SES, Secrets Manager, KMS, CloudWatch Logs", "Realtime and scheduling built into the app, with no broker to run"]}
          docs={[]}
        >
          <div className="mt-8 grid gap-4 lg:grid-cols-3">
            <CloudCard id="aws" href="/docs/topologies/aws" />
            <CloudCard id="azure" href="/docs/topologies/azure" />
            <CloudCard id="gcp" href="/docs/topologies/google-cloud" />
          </div>
        </TopologySection>

        <TopologySection
          id="multi-cloud" tone="muted" title="Multi-cloud"
          when="When the services you must use already live in different places. Every area is configured on its own, so any combination works, with a few rules that keep it fast."
          points={["Keep the app next to its database", "Keep secrets in the app’s cloud; other clouds’ keys become references", "Serve public files from the bucket or a CDN to avoid paying egress twice"]}
          diagram="multi-cloud"
          docs={[{ href: "/docs/topologies/multi-cloud", label: "Multi-cloud rules and example" }]}
        />

        <TopologySection
          id="on-premises" tone="light" title="On-premises and air-gapped"
          when="Everything inside your network, with no SaaS and no outbound internet. The reference profile runs on a network with no route out, and its smoke test proves the app can’t reach the internet."
          points={["PostgreSQL, built-in auth with Keycloak or AD FS, MinIO, SMTP, Valkey", "Vault Transit for keys, syslog or Splunk for logs, LDAP for the directory", "Docker Compose or Kubernetes with the same image"]}
          diagram="on-prem"
          docs={[{ href: "/docs/topologies/on-premises", label: "On-premises and air-gapped" }, { href: "/docs/self-hosting/install", label: "Install step by step" }, { href: "/on-premises-workflow-automation", label: "On-premises workflow automation" }]}
        />

        {/* Area grid */}
        <Section id="areas" tone="muted" label="Eleven areas, one choice each">
            <SectionHeading eyebrow="Eleven areas, one choice each" title="Pick the service for each area.">
              Each area is independent within a few rules: the database moves last, SSE realtime works with any database, files stored outside Supabase Storage become <code className="font-mono text-base">storage://</code> references. Provider names are shown as text; every option below exists today.
            </SectionHeading>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {AREAS.map((area) => {
                const has = (key: (typeof BADGES)[number]["key"]) => area.options.some((option) => option[key])
                return (
                  <Link key={area.id} href={area.docs} className="s-card text-inherit no-underline">
                    <div className="flex items-baseline justify-between gap-3">
                      <h3 className="s-heading" data-size="h4">{area.label}</h3>
                      {area.variable
                        ? <code className="truncate font-mono text-2xs text-(color:--site-fg-muted)">{area.variable}</code>
                        : <span className="text-2xs text-(color:--site-fg-muted)">per workspace</span>}
                    </div>
                    <p className="s-small">{area.summary}</p>
                    <InlineList label={`${area.label} options`} items={area.options.map((option) => <span key={option.name} className="font-medium text-(color:--site-fg)">{option.name}</span>)} />
                    <div className="mt-2 border-t border-(color:--site-line) pt-3">
                      <ul className="s-inline" aria-label="Runs on">
                        {BADGES.map((badge) => (
                          <li key={badge.key} className={`inline-flex items-center gap-1 text-xs ${has(badge.key) ? "font-semibold text-(color:--site-fg)" : "text-(color:--site-fg-muted)"}`}>
                            {has(badge.key) && <Check size={12} className="text-(color:--site-accent-ink)" aria-hidden="true" />}{badge.label}{!has(badge.key) && <span className="sr-only"> (not available)</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </Link>
                )
              })}
            </div>
        </Section>

        {/* Safety */}
        <Section label="Every switch is checked, backed up and reversible">
          <SectionHeading eyebrow="Infrastructure add-on · usertasks-admin switch" title="Every switch is checked, backed up and reversible." />
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {SAFETY.map(({ icon, title, body }) => <FeatureCard key={title} icon={icon} title={title}>{body}</FeatureCard>)}
          </div>
          <div className="mt-8">
            <Note>Release gates run the standalone, on-premises, Azure and Google Cloud profiles end to end, and a full move of a seeded Supabase install onto plain PostgreSQL: sign-in with migrated passwords, files, jobs, log export and the row-level security snapshot included.</Note>
          </div>
        </Section>

        {/* Fast execution */}
        <Section tone="dark" label="The same fast execution engine, wherever it runs">
          <div className="s-close">
            <Heading>The same fast execution engine, wherever it runs.</Heading>
            <Lead>
              Topology changes the services around the engine, not the engine. Workflows, tasks, the API, the MCP server and the CLI behave identically on every one of them. Keep the app next to its database and you keep the speed. <Link href="/docs/performance" className="s-link">How we measure it</Link>
            </Lead>
          </div>
        </Section>

        <FaqList faqs={FAQS} />

        <CtaBand
          heading="Find your topology in five questions."
          intro="The decision guide maps your constraints (residency, one cloud, no internet, existing vendors) to a topology, with the switch sequence to get there from Supabase."
          actions={[{ href: "/docs/topologies", label: "Choose your topology" }, { href: "/docs/services", label: "Choosing each service" }, { href: "/docs/self-hosting/install", label: "Install step by step" }]}
        />
      </main>

      <MarketingFooter />
    </div>
  )
}
