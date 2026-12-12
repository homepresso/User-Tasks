import type { ReactNode } from "react"
import "./marketing-tokens.css"
import Image from "next/image"
import { Bot, Captions, Car, Check, FileSignature, GraduationCap, HardHat, Headset, HeartPulse, IdCard, ImageUp, Inbox, Layers, ListChecks, Plug, Route, Scale, ShieldCheck, Smile, Ticket } from "lucide-react"
import { CopyButton } from "@/components/docs/copy-button"
import { SCREENSHOTS } from "@/lib/docs/screenshots"
import type { ScreenshotName } from "@/lib/docs/screenshot-names"
import type { UseCaseIcon } from "@/lib/use-cases"
import { ScreenshotFrame } from "@/components/marketing/screenshot-frame"
import { LanguageTag } from "@/components/docs/copy-button"
import { Button, FaqAccordion, Heading, Section, SiteFooter, SiteNav, Split } from "@/components/site"
import { HOME_PROOF } from "@/lib/site-copy"

const FAQ_HEADING = HOME_PROOF.faqHeading

/**
 * Shared building blocks of the older marketing pages (product, use-case and
 * SEO pages). Each one draws the site design system's look (components/site:
 * Inter headings, charcoal and white, the amber accent), so these pages and
 * the new ones read as one product.
 */

export const USE_CASE_ICONS: Record<UseCaseIcon, typeof Inbox> = {
  inbox: Inbox,
  shield: ShieldCheck,
  bot: Bot,
  plug: Plug,
  list: ListChecks,
  route: Route,
  layers: Layers,
  scale: Scale,
  captions: Captions,
  car: Car,
  headset: Headset,
  id: IdCard,
  image: ImageUp,
  smile: Smile,
  heart: HeartPulse,
  graduation: GraduationCap,
  hardhat: HardHat,
  ticket: Ticket,
  signature: FileSignature,
}

/** `eyebrow` is accepted for older callers but no longer rendered (no eyebrow labels on the public site). */
export function SectionHeading({ title, children, as: Tag = "h2", align = "left" }: { eyebrow: string; title: ReactNode; children?: ReactNode; as?: "h1" | "h2"; align?: "left" | "center" }) {
  return (
    <div className="s-header" data-align={align === "center" ? "center" : undefined} data-reveal>
      <Tag className="s-heading" data-size={Tag === "h1" ? "h1" : "h2"}>{title}</Tag>
      {children && <p className="s-lead">{children}</p>}
    </div>
  )
}

export function Shot({ name, alt, sizes, priority = false }: { name: ScreenshotName; alt: string; sizes: string; priority?: boolean }) {
  return (
    <div className="s-glow" data-reveal>
      <ScreenshotFrame>
        <Image src={SCREENSHOTS[name]} alt={alt} sizes={sizes} priority={priority} placeholder="blur" className="h-auto w-full" />
      </ScreenshotFrame>
    </div>
  )
}

/** `wrap`: long one-line commands wrap instead of scrolling sideways (a hidden scrollbar looks cut off). */
export function Snippet({ code, language = "shell", wrap = false }: { code: string; language?: string; wrap?: boolean }) {
  return (
    <div className="overflow-hidden rounded-xl bg-(color:--mkt-code-bg)">
      <div className="flex items-center justify-between border-b border-(color:--mkt-white)/[0.08] px-4 py-1">
        <LanguageTag lang={language} />
        <CopyButton text={code} />
      </div>
      <pre tabIndex={0} className={`${wrap ? "whitespace-pre-wrap break-all" : "overflow-x-auto"} p-4 font-mono text-ui leading-6 text-(color:--mkt-code-text)`}><code className="font-mono">{code}</code></pre>
    </div>
  )
}

/**
 * Header and footer of every public page: the site revamp's SiteNav and
 * SiteFooter (components/site). The old props are accepted and ignored:
 * `tone` (the new bar is always dark) and `cta` (the closing call to action
 * is now part of each page's own content).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept for existing call sites
export function MarketingHeader(_props: { tone?: "paper" | "night" }) {
  return <SiteNav />
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept for existing call sites
export function MarketingFooter(_props: { cta?: boolean }) {
  return <SiteFooter />
}

/** Check-mark list used beside screenshots (the same marks as the hero's facts line). */
export function CheckList({ items }: { items: ReactNode[] }) {
  return (
    <ul className="s-checks">
      {items.map((item, index) => (
        <li key={index}><Check size={16} aria-hidden="true" /><span>{item}</span></li>
      ))}
    </ul>
  )
}

/** Row of "read more" text links (the site's text-link button). */
export function DocLinks({ links }: { links: Array<{ href: string; label: string }> }) {
  return (
    <div className="s-actions s-doc-links">
      {links.map((link) => <Button key={link.href} href={link.href} variant="text">{link.label}</Button>)}
    </div>
  )
}

/** Inline code on the cream pages. */
export function InlineCode({ children }: { children: ReactNode }) {
  return <code className="rounded bg-(color:--mkt-ink)/[0.06] px-1 py-0.5 font-mono text-[0.85em] text-(color:--mkt-ink-soft)">{children}</code>
}

/** The site's FAQ block, as on the new pages (the questions also go into the page's FAQPage JSON-LD). */
export function FaqList({ faqs }: { faqs: Array<{ question: string; answer: string }> }) {
  return (
    <Section label={FAQ_HEADING}>
      <Split ratio="wide-right">
        <Heading>{FAQ_HEADING}</Heading>
        <FaqAccordion faqs={faqs} />
      </Split>
    </Section>
  )
}

/** One card in a grid of building blocks. */
export function FeatureCard({ icon: Icon, title, children }: { icon: typeof Inbox; title: string; children: ReactNode }) {
  return (
    <article className="s-card" data-reveal>
      <span className="s-card-icon"><Icon size={19} aria-hidden="true" /></span>
      <h3 className="s-heading" data-size="h4">{title}</h3>
      <p className="s-small">{children}</p>
    </article>
  )
}
