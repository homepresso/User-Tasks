import type { Metadata } from 'next'
import Link from 'next/link'
import { Check } from 'lucide-react'
import { Wordmark } from '@/components/brand/logo'
import { PublicThemeReset } from '@/components/layout/public-theme-reset'
import { TextLink, WithGradientEnding } from '@/components/site/primitives'
import { APP_NAME, TITLE_TEMPLATE } from '@/lib/page-title'
import { themeVars } from '@/lib/theme/to-css'
import { defaultWorkspaceTheme, presetToWorkspaceTheme, USERTASKS_SITE_PRESET_ID } from '@/lib/theme/presets'
import { isCloud } from '@/lib/deployment'
import { NAV_LABELS } from '@/lib/site-copy/nav'
import { signInBrand } from '@/lib/site-copy/sign-in'
import './auth.css'

export const metadata: Metadata = {
  title: { template: TITLE_TEMPLATE, default: `Sign in · ${APP_NAME}` },
}

/**
 * The website's light palette (the UserTasks preset: amber primary buttons
 * with dark text, amber-ink links, Inter), whatever the visitor's workspace
 * and whatever the platform default theme is.
 */
const SITE_LIGHT = themeVars(presetToWorkspaceTheme(USERTASKS_SITE_PRESET_ID) ?? defaultWorkspaceTheme(), 'light') as React.CSSProperties

/**
 * Signed-out pages in the website's look (components/site): a dark brand
 * panel with the hero splash (warm and violet glows, the fading grid), the
 * light wordmark, an Inter headline ending in GradientText, a short line and
 * a few points; beside it a plain white panel with the form. Phones get a
 * compact dark header (wordmark and one line), then the form.
 *
 * Cloud (usertasks.com) is the Try UserTasks sandbox and says so; a
 * self-hosted install's copy is neutral (lib/site-copy/sign-in.ts). A
 * workspace theme never reaches these pages.
 */
export default function AuthLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const cloud = isCloud()
  const brand = signInBrand(cloud)
  const wordmark = <Wordmark size={30} tone="light" />
  return (
    <div
      // The site palette, set here so the first paint is right even after a
      // client-side navigation from a dark workspace (PublicThemeReset then
      // clears <html>). data-ds-scope re-derives the design tokens from it.
      data-ds-scope
      className="ut-auth"
      style={SITE_LIGHT}
    >
      <PublicThemeReset headings="sans" />
      <aside className="site s-on-dark s-splash ut-auth-brand" aria-label={cloud ? 'About Try UserTasks' : 'About UserTasks'} data-testid="auth-brand">
        <div className="ut-auth-id">
          {cloud ? <Link href="/" aria-label={NAV_LABELS.home} className="ut-auth-home">{wordmark}</Link> : <p className="ut-auth-home">{wordmark}</p>}
          <p className="ut-auth-tagline">{brand.tagline}</p>
        </div>

        <div className="ut-auth-message">
          {/* A paragraph, not a heading: each page's own h1 (Sign in, Reset your password) is its title. */}
          <p className="s-heading" data-size="h1">
            <WithGradientEnding text={brand.heading} accent={brand.headingAccent} />
          </p>
          <p className="s-lead">{brand.intro}</p>
          <ul className="s-checks">
            {brand.points.map((point) => <li key={point}><Check size={16} aria-hidden="true" />{point}</li>)}
          </ul>
        </div>

        <div className="ut-auth-foot">
          <p className="s-small">{brand.footnote}</p>
          {brand.link && <TextLink href={brand.link.href}>{brand.link.label}</TextLink>}
        </div>
      </aside>

      <main className="ut-auth-main">
        <div className="ut-auth-form">{children}</div>
      </main>
    </div>
  )
}
