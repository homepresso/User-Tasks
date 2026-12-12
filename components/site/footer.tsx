import './site.css'
import Link from 'next/link'
import { Wordmark } from '@/components/brand/logo'
import { CTA, FOOTER, MENU_GROUPS, MIGRATE_MENU, NAV, PLATFORM_MENU, RESOURCES_MENU, RUN_IT_MENU } from '@/lib/site-copy'
import { repositoryUrl } from '@/lib/site-links'

type FooterLink = { label: string; href: string }
const pick = (menu: FooterLink[], hrefs: string[]): FooterLink[] => hrefs.map((href) => menu.find((item) => item.href === href)).filter((item): item is FooterLink => Boolean(item)).map(({ label, href }) => ({ label, href }))

/** The public site's footer: tagline, five link columns (the nav menus' lists) and the legal line. */
export function SiteFooter() {
  const repo = repositoryUrl()
  const columns: Array<{ title: string; links: Array<{ label: string; href: string }> }> = [
    { title: MENU_GROUPS.platform, links: PLATFORM_MENU.map(({ label, href }) => ({ label, href })) },
    { title: MENU_GROUPS.migrate, links: MIGRATE_MENU.map(({ label, href }) => ({ label, href })) },
    { title: MENU_GROUPS.run, links: [...pick(RUN_IT_MENU, ['/deployment', '/security', '/install']), CTA.try] },
    { title: MENU_GROUPS.resources, links: pick(RESOURCES_MENU, ['/docs', '/use-cases', '/gallery', '/docs/api', '/docs/cli']) },
    { title: MENU_GROUPS.company, links: [...pick(RUN_IT_MENU, ['/open-source', '/enterprise']), FOOTER.support, { label: FOOTER.contact, href: CTA.talkShort.href }, { label: NAV.github.label, href: repo }] },
  ]
  return (
    <footer className="site s-footer">
      <div className="s-container">
        <div className="s-footer-cols">
          <div style={{ display: 'grid', gap: 'var(--site-space-4)', alignContent: 'start', maxWidth: '22rem' }}>
            <Wordmark size={28} tone="light" />
            <p style={{ margin: 0 }}>{FOOTER.tagline}</p>
          </div>
          {columns.map((column) => (
            <div key={column.title}>
              <h2>{column.title}</h2>
              <ul>{column.links.map((link) => <li key={link.label}>{/^https?:/.test(link.href) ? <a href={link.href}>{link.label}</a> : <Link href={link.href}>{link.label}</Link>}</li>)}</ul>
            </div>
          ))}
        </div>
        <div className="s-footer-legal">
          <p style={{ margin: 0 }}>© {new Date().getFullYear()} {FOOTER.legal}</p>
          <p style={{ margin: 0, display: 'flex', gap: 'var(--site-space-5)' }}><Link href={CTA.signIn.href}>{CTA.signIn.label}</Link><a href="/sitemap.xml">{FOOTER.sitemap}</a></p>
        </div>
      </div>
    </footer>
  )
}
