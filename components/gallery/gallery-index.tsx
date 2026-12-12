import Link from "next/link"
import { Download, FileCheck2, Fingerprint, GitPullRequest, KeyRound, Play, ShieldAlert, ShieldCheck, Upload, UsersRound } from "lucide-react"
import { SectionHeading, Snippet } from "@/components/marketing/marketing-ui"
import { UseCaseShell } from "@/components/marketing/use-case-page"
import { publicBaseUrl } from "@/lib/deployment"
import { GALLERY_PACKAGES, GALLERY_SIGNING, getGalleryPackage, type GalleryCard } from "@/lib/gallery/site"
import { featuredRank, galleryCounts, isNew, newestRelease, sortItems } from "@/lib/gallery/browse"
import { communityBrowseItem, officialBrowseItems } from "@/lib/gallery/browse-items"
import { GalleryBrowser } from "./gallery-browser"
import { CardStrip as FeaturedStrip, renderBrowseCards } from "./browse-cards"

export const GALLERY_TITLE = "Workflow package gallery"
export const GALLERY_DESCRIPTION = "The UserTasks gallery is where the community uploads and shares solutions: ready-made workflow packages for HR, finance, IT, sales, workplace and compliance, Workday and SAP integrations, and packages that need no integrations at all. Install in minutes on any UserTasks instance."

import { repositoryUrl } from "@/lib/site-links"
import { Button, FaqAccordion, GradientText, Heading, Hero, Section, Split, TextLink } from "@/components/site"
export { repositoryUrl }

const FAQS = [
  { question: "What is in a package?", answer: "A .utpkg file holds a workflow and everything it uses: sub-workflows, decision tables, data tables with sample rows, REST integrations with their API references and response models, email templates and AI agents. It is a signed ZIP in the same config-as-code layout the CLI and GitHub sync use." },
  { question: "Do packages contain credentials?", answer: "No. Every secret is removed when a package is built and becomes a requirement. The install wizard (or the CLI) asks for base URLs, API tokens and the people who receive each task, or installs the package incomplete until you finish setup." },
  { question: "Can I change a package after installing it?", answer: "Yes. Installed assets are ordinary workflows, tables and integrations in your workspace. Edit them in the designer; installing a newer version later upgrades in place and flags anything you changed so you can keep it." },
  { question: "Does it work on a self-hosted instance?", answer: "Yes. Packages install the same way on every UserTasks instance, from Automations → Packages (drag the file in, or Browse gallery), the REST API or the CLI. Browse gallery on a self-hosted instance shows the Official packages it ships with plus, once an administrator turns them on with GALLERY_INDEX_URL, the Community packages from usertasks.com (self-hosted installs make no outbound calls by default)." },
  { question: "What is the difference between Official and Community packages?", answer: "Official packages are built by the UserTasks team from the sources in the repository and signed with the UserTasks Gallery key. Community packages are shared by UserTasks users: every one passes the same automatic checks (valid workflows and node settings, no secrets, placeholder hosts, size limits) and a moderator approves it before it is listed. Review a community package before running it, as you would any code from the internet." },
  { question: "What does No integrations needed mean?", answer: "The package uses only built-in features: forms, task forms, data tables with sample rows, decision tables, SLAs and escalations, email templates, schedules, sub-workflows and retention policies. It has no third-party API and asks for nothing on install, so it works as soon as it is installed." },
]

export function GalleryIndexPage({ communityCards = [] }: { communityCards?: GalleryCard[] }) {
  const baseUrl = publicBaseUrl()
  const official = officialBrowseItems()
  const items = [...official, ...communityCards.map(communityBrowseItem)]
  const counts = galleryCounts(items)
  const reference = newestRelease(official)
  const cards = renderBrowseCards(items, reference)
  // Four solutions, then the first featured form control and workflow action.
  const picks = sortItems(official.filter((i) => featuredRank(i.slug) !== null), "featured")
  const featured = [...picks.filter((i) => i.kind === "solution").slice(0, 4), ...(["control", "action"] as const).flatMap((k) => picks.filter((i) => i.kind === k).slice(0, 1))]
  const fresh = sortItems(official.filter((i) => isNew(i, reference)), "newest").slice(0, 3)
  const areas = Object.keys(counts.categories).length
  const repo = repositoryUrl()
  const example = (getGalleryPackage("expense-claims") ?? GALLERY_PACKAGES[0])?.file.file_name ?? "expense-claims-1.0.0.utpkg"
  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        "@id": `${baseUrl}/gallery#webpage`,
        url: `${baseUrl}/gallery`,
        name: GALLERY_TITLE,
        description: GALLERY_DESCRIPTION,
        isPartOf: { "@id": `${baseUrl}/#website` },
        mainEntity: {
          "@type": "ItemList",
          numberOfItems: GALLERY_PACKAGES.length,
          itemListElement: GALLERY_PACKAGES.map((pkg, index) => ({ "@type": "ListItem", position: index + 1, name: pkg.title, url: `${baseUrl}/gallery/${pkg.slug}` })),
        },
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "UserTasks", item: baseUrl },
          { "@type": "ListItem", position: 2, name: "Gallery", item: `${baseUrl}/gallery` },
        ],
      },
      { "@type": "FAQPage", mainEntity: FAQS.map((faq) => ({ "@type": "Question", name: faq.question, acceptedAnswer: { "@type": "Answer", text: faq.answer } })) },
    ],
  }

  return (
    <UseCaseShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <main id="main">
        <Hero
          crumbs={["Gallery"]}
          heading={<>Install a working process in minutes. <GradientText>Share yours.</GradientText></>}
          intro={(
            <span data-testid="gallery-intro">
              The gallery is where the UserTasks community uploads and shares solutions. Start from {counts.kinds.solution - counts.community} official solutions across {areas} areas{counts.community ? ` and ${counts.community} from the community` : ""}, {counts.kinds.control} form controls and {counts.kinds.action} workflow actions. Each solution is a complete workflow with its forms, rules, data, integrations and emails: Workday, SAP S/4HANA, ServiceNow and Salesforce flows, or packages that need no integrations at all.
            </span>
          )}
          after={(
            <>
              <div className="s-actions">
                {/* The site Button's markup, kept as a Link so the e2e hook (data-testid) stays on the anchor. */}
                <Link href="/gallery/share" data-testid="share-cta" className="s-button" data-variant="primary" data-size="lg"><Upload size={16} aria-hidden="true" />Share your solution</Link>
                <Button href="/docs/packages" variant="secondary" size="lg">How packages work</Button>
              </div>
              <dl className="m-0 grid grid-cols-2 gap-x-8 gap-y-3 sm:flex sm:flex-wrap" data-testid="gallery-stats">
                {[
                  { n: counts.kinds.solution, label: "solutions" },
                  { n: counts.kinds.control, label: "form controls" },
                  { n: counts.kinds.action, label: "workflow actions" },
                  { n: counts.native, label: "need no integrations" },
                ].map((stat) => (
                  <div key={stat.label} className="flex items-baseline gap-1.5">
                    <dt className="sr-only">{stat.label}</dt>
                    <dd className="num s-heading m-0" data-size="h3">{stat.n}</dd>
                    <span aria-hidden="true" className="s-small">{stat.label}</span>
                  </div>
                ))}
              </dl>
            </>
          )}
        />
        {/* The search, type tabs and results stay in the gallery browser, in the band under the hero. */}
        <GalleryBrowser
          items={items}
          cards={cards}
          searchLabel="Search the gallery"
          placeholder="Search: onboarding, invoice, signature…"
          noun={{ one: "item", many: "items" }}
          hero={null}
          featured={(
            <section aria-labelledby="featured-heading" className="s-section" data-tone="muted">
              <div className="s-container grid gap-12">
                <FeaturedStrip id="featured" headingId="featured-heading" eyebrow="Featured" title="Popular starting points" items={featured} reference={reference}>
                  Hand-picked solutions, controls and actions that show what the platform does best.
                </FeaturedStrip>
                {fresh.length > 1 && <FeaturedStrip id="new" eyebrow="New" title="Just added" items={fresh} reference={reference} />}
              </div>
            </section>
          )}
        />

        <Section tone="muted" label="How it works">
          <SectionHeading eyebrow="How it works" title="Download, install, connect, run" />
          <ol className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
            {[
              { icon: Download, title: "Download", body: "Pick a package and download its .utpkg file: one signed ZIP with the workflow and everything it uses." },
              { icon: FileCheck2, title: "Install", body: "Drag the file onto Automations → Packages (or pick it from Browse gallery there), or run usertasks packages install. The file is verified before anything is written." },
              { icon: KeyRound, title: "Connect", body: "Give the base URLs and tokens of your systems and pick who receives each task. Or keep it incomplete and finish later." },
              { icon: Play, title: "Run", body: "Start it from the Run dialog, your portal, the API, a webhook or its schedule. Adapt the rules and tables to your policy." },
            ].map(({ icon: Icon, title, body }, i) => (
              <li key={title} className="s-card">
                <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
                <p className="s-small font-semibold text-(color:--site-accent-ink)">Step {i + 1}</p>
                <h3 className="s-heading" data-size="h4">{title}</h3>
                <p className="s-small">{body}</p>
              </li>
            ))}
          </ol>
          <div className="mt-8 max-w-3xl">
            <Snippet language="shell" code={`curl -fLO ${baseUrl}/gallery/${example}
usertasks packages inspect ${example}
usertasks packages install ${example}`} />
          </div>
        </Section>

        <Section id="signing" label="Signed packages, verifiable downloads">
          <div className="grid gap-12 lg:grid-cols-[1fr_420px]">
            <div>
              <SectionHeading eyebrow="Trust" title="Signed packages, verifiable downloads">
                Official packages are built from the sources in the UserTasks repository and signed with the UserTasks Gallery ed25519 key. Community packages carry their author&apos;s signature when they have one, and their checksum either way. The signature covers a SHA-256 checksum of the manifest, which lists the hash of every file, so any change breaks verification.
              </SectionHeading>
            </div>
            <div className="s-panel self-start text-sm text-(color:--site-fg-body)">
              {GALLERY_SIGNING.signed ? (
                <>
                  <p className="flex items-center gap-2 font-semibold text-(color:--site-fg)"><ShieldCheck size={16} className="text-(color:--site-accent-ink)" aria-hidden="true" /> Signed by {GALLERY_SIGNING.key_name}</p>
                  <p className="mt-3 text-xs text-(color:--site-fg-muted)">Key fingerprint (SHA-256, first 16 bytes)</p>
                  <p className="mt-1 break-all font-mono text-xs text-(color:--site-fg)" data-testid="gallery-fingerprint">{GALLERY_SIGNING.fingerprint}</p>
                  <p className="mt-3 text-xs leading-5 text-(color:--site-fg-muted)">The install wizard shows <em>Signed by a trusted key</em> for it. Instances on an older release can add it to <code className="font-mono">PACKAGE_TRUSTED_FINGERPRINTS</code>.</p>
                </>
              ) : (
                <>
                  <p className="flex items-center gap-2 font-semibold text-(color:--site-fg)"><ShieldAlert size={16} className="text-(color:--site-accent-ink)" aria-hidden="true" /> Preview builds</p>
                  <p className="mt-2 text-xs leading-5 text-(color:--site-fg-muted)">{GALLERY_SIGNING.note} Each package page lists its file SHA-256 and package checksum.</p>
                </>
              )}
              <p className="mt-4 flex flex-wrap items-center gap-2 border-t border-(color:--site-line) pt-3 text-xs text-(color:--site-fg-muted)"><Fingerprint size={13} aria-hidden="true" /> Machine-readable list: <a href="/gallery/index.json" className="s-link">/gallery/index.json</a></p>
            </div>
          </div>
        </Section>

        <Section id="share" tone="muted" label="Share your solution">
          <SectionHeading eyebrow="Community" title="Share your solution">
            Built something others could use? Share it with the community. Every package is checked automatically and approved by a moderator before it is listed as Community.
          </SectionHeading>
          <div className="grid gap-5 md:grid-cols-2">
            <div className="s-card">
              <span className="s-card-icon"><UsersRound size={19} aria-hidden="true" /></span>
              <h3 className="s-heading" data-size="h4">Upload on usertasks.com</h3>
              <p className="s-small">Sign in, upload the .utpkg you built in Automations → Packages, and add a title, description, category, tags, screenshots and a licence (Apache-2.0 by default). We validate it straight away; a moderator reviews it and you get an email with the decision.</p>
              <Button href="/gallery/share" variant="text" className="mt-2">Share your solution</Button>
            </div>
            <div className="s-card">
              <span className="s-card-icon"><GitPullRequest size={19} aria-hidden="true" /></span>
              <h3 className="s-heading" data-size="h4">Contribute an official package</h3>
              <p className="s-small">Official packages are sources in the repository: add a folder to <code className="font-mono">gallery/packages</code> (gallery.json, README and the config-as-code assets) and open a pull request. CI validates and verifies it, and maintainers sign the release.</p>
              {repo
                ? <Button href={`${repo}/blob/main/CONTRIBUTING.md#gallery-packages`} variant="text" className="mt-2">Contributing guide</Button>
                : <p className="s-small mt-2">The public repository link appears here once it is launched.</p>}
            </div>
          </div>
        </Section>

        <Section label="About packages">
          <Split ratio="wide-right">
            <div className="s-stack">
              <Heading>About packages</Heading>
              <p className="s-text">Build your own: <TextLink href="/docs/packages">Packages documentation</TextLink></p>
            </div>
            <FaqAccordion faqs={FAQS} />
          </Split>
        </Section>
      </main>
    </UseCaseShell>
  )
}
