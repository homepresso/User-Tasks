import type { ReactNode } from 'react'
import Link from 'next/link'
import { ArrowRight, Check } from 'lucide-react'
import type { Link as CopyLink } from '@/lib/site-copy'
import './site.css'

/**
 * Base building blocks of the public site (site revamp, Phase 2). Styles in
 * site.css, values in tokens.css. Server components; Tabs is the one client
 * island (tabs.tsx). Copy comes from lib/site-copy, never hard-coded here.
 */

export type Tone = 'light' | 'muted' | 'dark'

/** An in-page anchor from a heading: "Multi-cloud and hybrid" → "multi-cloud-and-hybrid". */
export const anchorId = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

/** Root of every public page: applies the tokens and base type. */
export function SiteRoot({ children }: { children: ReactNode }) {
  return <div className="site">{children}</div>
}

/** A full-width band with a centred container. `tone` switches every token inside it. */
export function Section({ id, tone = 'light', tight = false, label, children }: { id?: string; tone?: Tone; tight?: boolean; label?: string; children: ReactNode }) {
  return (
    <section id={id} className="s-section" data-tone={tone} data-tight={tight || undefined} aria-label={label}>
      <div className="s-container">{children}</div>
    </section>
  )
}

type Level = 1 | 2 | 3 | 4
type Size = 'display' | 'h1' | 'h2' | 'h3' | 'h4'

/** A heading; `size` sets the look, `level` the document outline. */
export function Heading({ level = 2, size, id, children }: { level?: Level; size?: Size; id?: string; children: ReactNode }) {
  const Tag = `h${level}` as const
  return <Tag id={id} className="s-heading" data-size={size ?? (level === 1 ? 'h1' : `h${level}`)}>{children}</Tag>
}

/**
 * Amber-to-pink text for the homepage hero's closing words only. A plain
 * span, so screen readers read the heading as one sentence; falls back to the
 * solid accent (and the system colour in forced-colours mode).
 */
export function GradientText({ children }: { children: ReactNode }) {
  return <span className="s-gradient-text">{children}</span>
}

/** `text` with its closing `accent` words in GradientText (the whole text when `accent` is not its ending). */
export function WithGradientEnding({ text, accent }: { text: string; accent: string }) {
  if (!accent || !text.endsWith(accent)) return <>{text}</>
  return <>{text.slice(0, text.length - accent.length)}<GradientText>{accent}</GradientText></>
}

export function Lead({ children }: { children: ReactNode }) {
  return <p className="s-lead">{children}</p>
}

export function Text({ children, small = false }: { children: ReactNode; small?: boolean }) {
  return <p className={small ? 's-small' : 's-text'}>{children}</p>
}

/** Heading plus an optional intro, left-aligned. `split` puts the intro beside the heading on wide screens. */
export function SectionHeader({ heading, intro, level = 2, size, split = false, children }: { heading: ReactNode; intro?: ReactNode; level?: Level; size?: Size; split?: boolean; children?: ReactNode }) {
  return (
    <div className="s-header" data-split={split || undefined}>
      <Heading level={level} size={size}>{heading}</Heading>
      {(intro || children) && <div className="s-stack">{intro && <Lead>{intro}</Lead>}{children}</div>}
    </div>
  )
}

export type ButtonVariant = 'primary' | 'secondary' | 'text'

const isExternal = (href: string) => /^https?:/.test(href)

/** A link drawn as a button. Primary: the one accent; secondary: outlined; text: an accent-coloured link with an arrow. */
export function Button({ href, variant = 'primary', size, arrow, children, className }: { href: string; variant?: ButtonVariant; size?: 'lg'; arrow?: boolean; children: ReactNode; className?: string }) {
  const showArrow = arrow ?? variant === 'text'
  const content = <>{children}{showArrow && <ArrowRight size={16} aria-hidden="true" data-arrow="" />}</>
  const props = { className: ['s-button', className].filter(Boolean).join(' '), 'data-variant': variant, 'data-size': size }
  return isExternal(href) ? <a href={href} {...props}>{content}</a> : <Link href={href} {...props}>{content}</Link>
}

/** Buttons from copy links: the first primary, the second secondary, the rest text links. */
export function Actions({ links, size }: { links: CopyLink[]; size?: 'lg' }) {
  return (
    <div className="s-actions">
      {links.map((link, index) => <Button key={link.href + link.label} href={link.href} size={index < 2 ? size : undefined} variant={index === 0 ? 'primary' : index === 1 ? 'secondary' : 'text'}>{link.label}</Button>)}
    </div>
  )
}

export function TextLink({ href, children }: { href: string; children: ReactNode }) {
  return isExternal(href) ? <a href={href} className="s-link">{children}</a> : <Link href={href} className="s-link">{children}</Link>
}

/** `text` with each `terms` occurrence (such as "Apache-2.0") kept on one line, so a heading never breaks at its hyphen. */
export function KeepTogether({ text, terms = ['Apache-2.0'] }: { text: string; terms?: string[] }) {
  const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`)
  return <>{text.split(pattern).map((part, index) => terms.includes(part) ? <span key={index} className="s-nowrap">{part}</span> : part)}</>
}

/** One line of short facts, each with a check mark (every hero and page uses this one). Never pills. */
export function FactsLine({ facts }: { facts: readonly ReactNode[] }) {
  return <ul className="s-facts" aria-label="Key facts">{facts.map((fact, index) => <li key={index}><Check size={15} aria-hidden="true" />{fact}</li>)}</ul>
}

/** Plain inline list (provider names, link rows). */
export function InlineList({ items, label }: { items: ReactNode[]; label?: string }) {
  return <ul className="s-inline" aria-label={label}>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
}

/** A short highlighted statement with an accent rule on the left. */
export function Note({ children }: { children: ReactNode }) {
  return <p className="s-note">{children}</p>
}

export function Split({ ratio, children }: { ratio?: 'wide-left' | 'wide-right'; children: ReactNode }) {
  return <div className="s-split" data-ratio={ratio}>{children}</div>
}

export function Stack({ gap, children }: { gap?: 'lg'; children: ReactNode }) {
  return <div className="s-stack" data-gap={gap}>{children}</div>
}
