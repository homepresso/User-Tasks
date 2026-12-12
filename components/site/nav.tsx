import Link from 'next/link'
import type { ReactNode } from 'react'
import {
  ArrowLeftRight, ArrowRight, ArrowUpRight, BookOpen, Bot, Briefcase, Building2, ChevronDown, Clapperboard, ClipboardList, Code2, Database, FileCode2, FileText,
  GitFork, Inbox, LayoutGrid, Mail, Menu, Network, Play, Plug, Puzzle, Server, ShieldCheck, SquareTerminal, Terminal, Workflow, X, type LucideIcon,
} from 'lucide-react'
import { Wordmark } from '@/components/brand/logo'
import { CTA, MENU_GROUPS, NAV, NAV_LABELS, NAV_MIGRATE, NAV_PLATFORM, NAV_RESOURCES, NAV_RUN, type NavFeature } from '@/lib/site-copy'
import { repositoryUrl } from '@/lib/site-links'
import { NavArt } from './nav-art'
import { NavController } from './nav-controller'
import { Button } from './primitives'
import './site.css'
import './nav.css'

type MenuLink = { label: string; href: string; description: string }
type MenuId = keyof typeof NAV_LABELS.menus

/** Icons are presentation, so they live here, keyed by destination. */
const ICONS: Record<string, LucideIcon> = {
  '/forms': ClipboardList, '/workflows': Workflow, '/tasks-and-approvals': Inbox, '/data-and-reports': Database, '/connectors': Plug, '/ai-assistants': Bot,
  '/documents': FileText, '/media': Clapperboard, '/extensions': Puzzle,
  '/sharepoint': Server, '/infopath': FileCode2, '/sharepoint-workflow-migration': Workflow, '/nintex-alternative': ArrowLeftRight,
  '/deployment': Network, '/security': ShieldCheck, '/install': Terminal, '/open-source': GitFork, '/enterprise': Building2,
  '/docs': BookOpen, '/use-cases': Briefcase, '/gallery': LayoutGrid, '/docs/api': Code2, '/docs/cli': SquareTerminal, '/contact': Mail,
}

function NavLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return /^https?:/.test(href) ? <a href={href} className={className}>{children}</a> : <Link href={href} className={className}>{children}</Link>
}

/** An icon link with a title and a one-line description. */
function MenuItem({ item }: { item: MenuLink }) {
  const Icon = ICONS[item.href] ?? ArrowRight
  return (
    <Link href={item.href} className="s-mega-link">
      <span className="s-mega-icon"><Icon size={17} aria-hidden="true" /></span>
      <span className="s-mega-text">
        <span className="s-mega-title">{item.label}</span>
        <span className="s-mega-desc">{item.description}</span>
      </span>
    </Link>
  )
}

function MenuList({ items, columns }: { items: MenuLink[]; columns: 1 | 2 | 3 }) {
  return <ul className="s-mega-list" data-cols={columns}>{items.map((item) => <li key={item.href}><MenuItem item={item} /></li>)}</ul>
}

/** The dark card on the right of a mega menu: glow, a column of checked rows, then the text and its action. */
function FeatureCard({ feature }: { feature: NavFeature }) {
  return (
    <Link href={feature.href} className="s-mega-feature">
      <span className="s-mega-feature-art" aria-hidden="true">
        {feature.steps.map((step, index) => (
          <span key={index} className="s-mega-step"><span className="s-mega-step-check">✓</span>{step}</span>
        ))}
      </span>
      <span className="s-mega-feature-text">
        <span className="s-mega-eyebrow">{feature.eyebrow}</span>
        <span className="s-mega-feature-title">{feature.title}</span>
        <span className="s-mega-feature-desc">{feature.description}</span>
        <span className="s-mega-feature-action">
          {feature.href.includes('#demo') && <Play size={13} aria-hidden="true" fill="currentColor" />}
          {feature.action}
          <ArrowRight size={13} aria-hidden="true" data-arrow="" />
        </span>
      </span>
    </Link>
  )
}

/** One bar menu: its trigger and the panel it opens, in one list item so hover spans both. */
function Mega({ id, children }: { id: MenuId; children: ReactNode }) {
  const label = NAV_LABELS.menus[id]
  return (
    <li className="s-nav-item" data-s-item={id}>
      <button type="button" className="s-nav-trigger" aria-expanded="false" aria-controls={`s-menu-${id}`} data-s-trigger={id}>
        {label}<ChevronDown size={14} aria-hidden="true" />
      </button>
      <div id={`s-menu-${id}`} className="s-mega" role="region" aria-label={`${label} menu`}>
        <div className="s-mega-card">{children}</div>
      </div>
    </li>
  )
}

function SourceCard({ repo }: { repo: string }) {
  return (
    <a href={repo} className="s-mega-source">
      <span className="s-mega-source-label"><GitFork size={15} aria-hidden="true" />{NAV_RESOURCES.source.label}</span>
      <span className="s-mega-source-desc">{NAV_RESOURCES.source.description}</span>
      <ArrowUpRight size={15} aria-hidden="true" />
    </a>
  )
}

/** A phone-menu accordion section (native details, so it works without JavaScript). */
function SheetGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="s-sheet-group">
      <summary>{title}<ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="s-sheet-body">{children}</div>
    </details>
  )
}

function SheetLinks({ items }: { items: Array<{ label: string; href: string }> }) {
  return <ul className="s-sheet-links">{items.map((item) => <li key={item.href}><NavLink href={item.href}>{item.label}</NavLink></li>)}</ul>
}

/**
 * The public site's top bar, used by every marketing page: a glassy dark bar
 * with the Platform, Migrate, Run it and Resources mega menus and Docs; Sign
 * in, Talk to us and Try it online on the right. Below 1024px a Menu button
 * opens a full-height sheet with the same groups as an accordion.
 *
 * Everything is server-rendered, so every link is in the HTML. NavController
 * (a small client island) adds the behaviour: hover with a close delay, click,
 * Enter, Space or ArrowDown to open, arrow keys and wrapping Tab inside the
 * open panel, Escape to close with focus back on the trigger, click-outside,
 * and the frosted bar once the page scrolls. Without JavaScript, hover and
 * keyboard focus still open the panels (nav.css). No badges, no announcement bar.
 */
export function SiteNav() {
  const repo = repositoryUrl()
  const github = { label: NAV.github.label, href: repo }
  return (
    <header className="site s-nav" data-s-nav="">
      <a href="#main" className="s-skip">{NAV.skip}</a>
      <div className="s-nav-glass" aria-hidden="true" />
      <nav aria-label="Main" className="s-container s-nav-inner">
        <Link href="/" aria-label={NAV_LABELS.home} className="s-nav-home"><Wordmark size={28} tone="light" /></Link>
        <ul className="s-nav-links">
          <Mega id="platform">
            <div className="s-mega-grid" data-layout="feature">
              <div>
                <ul className="s-mega-tiles">
                  {NAV_PLATFORM.tiles.map((tile) => (
                    <li key={tile.href}>
                      <Link href={tile.href} className="s-mega-tile">
                        <NavArt kind={tile.art} className="s-mega-tile-art" />
                        <span className="s-mega-title">{tile.label}<ArrowRight size={13} aria-hidden="true" data-arrow="" /></span>
                        <span className="s-mega-outcome">{tile.outcome}</span>
                        <span className="s-mega-desc">{tile.description}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
                <div className="s-mega-more" role="group" aria-label={NAV_LABELS.more}><MenuList items={NAV_PLATFORM.more} columns={3} /></div>
              </div>
              <FeatureCard feature={NAV_PLATFORM.feature} />
            </div>
          </Mega>
          <Mega id="migrate">
            <div className="s-mega-grid" data-layout="feature">
              <MenuList items={NAV_MIGRATE.links} columns={2} />
              <FeatureCard feature={NAV_MIGRATE.feature} />
            </div>
          </Mega>
          <Mega id="run">
            <div className="s-mega-grid" data-layout="feature">
              <MenuList items={NAV_RUN.links} columns={2} />
              <FeatureCard feature={NAV_RUN.feature} />
            </div>
          </Mega>
          <Mega id="resources">
            <div className="s-mega-pad">
              <MenuList items={NAV_RESOURCES.links} columns={3} />
              <SourceCard repo={repo} />
            </div>
          </Mega>
          <li><Link href="/docs" className="s-nav-link">{NAV_LABELS.docs}</Link></li>
        </ul>
        <div className="s-nav-right">
          <a href={CTA.signIn.href} className="s-nav-link s-nav-secondary">{CTA.signIn.label}</a>
          <Button href={CTA.talkShort.href} variant="secondary" className="s-nav-secondary s-nav-talk">{CTA.talkShort.label}</Button>
          <Button href={CTA.try.href}>{CTA.try.label}</Button>
          <button type="button" className="s-nav-toggle" aria-expanded="false" aria-controls="s-mobile-menu" aria-label={NAV_LABELS.openMenu} data-s-toggle="" data-label-open={NAV_LABELS.openMenu} data-label-close={NAV_LABELS.closeMenu}>
            <Menu size={18} aria-hidden="true" className="s-nav-toggle-open" />
            <X size={18} aria-hidden="true" className="s-nav-toggle-close" />
          </button>
          <div className="s-sheet" id="s-mobile-menu">
            <div className="s-sheet-inner">
              <SheetGroup title={MENU_GROUPS.platform}>
                <ul className="s-sheet-tiles">
                  {NAV_PLATFORM.tiles.map((tile) => (
                    <li key={tile.href}>
                      <Link href={tile.href} className="s-sheet-tile">
                        <NavArt kind={tile.art} className="s-sheet-tile-art" />
                        <span className="s-mega-title">{tile.label}</span>
                        <span className="s-mega-outcome">{tile.outcome}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
                <SheetLinks items={NAV_PLATFORM.more} />
              </SheetGroup>
              <SheetGroup title={MENU_GROUPS.migrate}><SheetLinks items={NAV_MIGRATE.links} /></SheetGroup>
              <SheetGroup title={MENU_GROUPS.run}><SheetLinks items={NAV_RUN.links} /></SheetGroup>
              <SheetGroup title={MENU_GROUPS.resources}><SheetLinks items={[...NAV_RESOURCES.links, github]} /></SheetGroup>
              <div className="s-sheet-actions">
                <Button href={CTA.try.href} size="lg">{CTA.try.label}</Button>
                <Button href={CTA.talkShort.href} variant="secondary" size="lg">{CTA.talkShort.label}</Button>
                <a href={CTA.signIn.href} className="s-sheet-signin">{CTA.signIn.label}</a>
              </div>
            </div>
          </div>
        </div>
      </nav>
      <NavController />
    </header>
  )
}
