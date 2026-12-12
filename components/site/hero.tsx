import type { ReactNode } from 'react'
import Link from 'next/link'
import type { Link as CopyLink } from '@/lib/site-copy'
import { Actions, FactsLine, Heading, Lead } from './primitives'

export type Crumb = { label: string; href?: string }

/** The small trail above a page's headline: UserTasks / Section / Page. The last item is the current page. */
export function Breadcrumb({ trail }: { trail: Array<string | Crumb> }) {
  const items: Crumb[] = [{ label: 'UserTasks', href: '/' }, ...trail.map((item) => (typeof item === 'string' ? { label: item } : item))]
  return (
    <nav aria-label="Breadcrumb" className="s-crumbs">
      <ol>
        {items.map((item, index) => (
          <li key={index} aria-current={index === items.length - 1 ? 'page' : undefined}>
            {item.href && index < items.length - 1 ? <Link href={item.href}>{item.label}</Link> : item.label}
          </li>
        ))}
      </ol>
    </nav>
  )
}

/**
 * The hero every public page opens with: the dark splash background (warm
 * glow, fading grid, violet glow; CSS only), an optional breadcrumb, the
 * headline (Inter, with GradientText on key words only), the lead, the calls
 * to action (primary amber, secondary outline, then text links), an optional
 * line of facts with check marks, and an optional `aside` (a form card on the
 * right from 1024px) and `children` (a screenshot or demo under the copy).
 */
export function Hero({ crumbs, heading, intro, actions = [], after, facts, aside, size = 'h1', label = 'Introduction', children }: {
  crumbs?: Array<string | Crumb>
  heading: ReactNode
  intro?: ReactNode
  actions?: CopyLink[]
  /** Anything between the calls to action and the facts (a text link, jump links). */
  after?: ReactNode
  facts?: readonly ReactNode[]
  aside?: ReactNode
  size?: 'display' | 'h1'
  label?: string
  children?: ReactNode
}) {
  return (
    <section className="s-section s-splash" data-tone="hero" aria-label={label}>
      <div className="s-container">
        {crumbs && <Breadcrumb trail={crumbs} />}
        <div className="s-hero-grid" data-aside={aside ? '' : undefined}>
          <div className="s-hero-copy">
            <Heading level={1} size={size}>{heading}</Heading>
            {intro && <Lead>{intro}</Lead>}
            {actions.length > 0 && <Actions size="lg" links={actions} />}
            {after}
            {facts && facts.length > 0 && <FactsLine facts={facts} />}
          </div>
          {aside && <div className="s-hero-aside">{aside}</div>}
        </div>
        {children && <div className="s-hero-below">{children}</div>}
      </div>
    </section>
  )
}
