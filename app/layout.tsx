import type { Metadata, Viewport } from "next"
import localFont from "next/font/local"
import Script from "next/script"
import { QueryProvider } from "@/components/providers/query-provider"
import { publicBaseUrl } from "@/lib/deployment"
import { buildPublicConfig, isBuildPrerender, PUBLIC_CONFIG_PATH, publicConfigScript } from "@/lib/config/public"
import "./globals.css"
import { SITE_META } from "@/lib/site-copy/shared"

// Fonts ship with the app (app/_fonts, SIL Open Font License 1.1 — see
// app/_fonts/LICENSES.md), so builds never download from Google: no flaky
// network step in CI, and source builds work on air-gapped networks.

// UI face (docs/design/ui-polish-spec.md §2.1): Inter, variable with the
// optical-size axis, so 11–13px UI text and 22–28px titles each get the
// right cut. A workspace theme's own font still wins (--theme-font-sans).
const inter = localFont({
  src: "./_fonts/inter-latin-opsz-wght.woff2",
  weight: "100 900",
  display: "swap",
  variable: "--font-sans",
})

// Code, IDs, field keys and expressions: narrow and unambiguous (0/O, 1/l).
const jetbrainsMono = localFont({
  src: "./_fonts/jetbrains-mono-latin-wght.woff2",
  weight: "400 500",
  display: "swap",
  // Not preloaded: code text is rarely in the first view, and preloading it
  // competes with the page's CSS for the first paint (Lighthouse, Phase 6).
  preload: false,
  variable: "--font-mono",
})

// Editorial display serif — public brand moments only (marketing heroes, the
// docs hero, login and the form Submitted page). In-app headings use Inter.
const fraunces = localFont({
  src: "./_fonts/fraunces-latin-wght.woff2",
  weight: "500 700",
  display: "swap",
  // Not preloaded: only a few public headings use it (see the mono note).
  preload: false,
  variable: "--font-display",
})

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  // The phone's status bar / browser chrome matches the top bar (the default theme's light and dark
  // top bar: UserTasks' near-black bar in both modes, which is also the website's dark nav); in the
  // app, components/layout/theme-color-sync.tsx follows the workspace theme instead.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#0B0E13" },
    { media: "(prefers-color-scheme: dark)", color: "#0B0E13" },
  ],
}

export const metadata: Metadata = {
  // Absolute base for Open Graph/Twitter image URLs in link previews.
  metadataBase: new URL(publicBaseUrl()),
  // The product name; the dashboard and auth layouts add the "%s · UserTasks"
  // template (lib/page-title), and the landing page (app/page.tsx), docs and
  // marketing pages carry their own full titles.
  title: "UserTasks",
  description: SITE_META.description,
  openGraph: {
    title: SITE_META.title,
    description: SITE_META.description,
    siteName: "UserTasks",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: SITE_META.title,
    description: SITE_META.description,
  },
  // Icons come from the app/icon.svg + app/apple-icon.png file conventions
  // (public/favicon.ico covers clients that request it directly). Setting
  // `icons` here would replace them; the dashboard layout sets it only for a
  // workspace theme's custom favicon.
  verification: process.env.GOOGLE_SITE_VERIFICATION
    ? { google: process.env.GOOGLE_SITE_VERIFICATION }
    : undefined,
}

// Theme bootstrap — restores the last workspace theme's colours from
// sessionStorage BEFORE React hydrates (the dashboard layout server-renders the
// authoritative theme CSS; this keeps pages outside it from flashing). React 19 warns about raw
// <script> tags inside component trees, so we use next/script with strategy
// "beforeInteractive" which Next.js injects into the initial HTML stream before
// any hydration. Requires an `id` per Next's inline-script rules. Signed-out
// pages (login, signup, invite, OAuth consent…) skip the cache and stay on the
// light default: a cached dark workspace theme turned their text light-on-light.
// Every page defaults to Inter headings, the signed-out pages included (the
// website's look; no serif headlines).
// The public docs' light/dark choice (components/docs/theme-toggle.tsx) is
// restored here too, so a docs page paints in the reader's theme at once.
const THEME_BOOTSTRAP = `try{var dt=localStorage.getItem('docs-theme');if(dt==='dark'||dt==='light')document.documentElement.setAttribute('data-docs-theme',dt)}catch(e){}try{var a=/^\\/(login|signup|forgot-password|reset-password|check-email|invite|oauth|auth)(\\/|$)/.test(location.pathname);if(a||/^\\/p(\\/|$)/.test(location.pathname))throw 0;var c=sessionStorage.getItem('theme_css_cache');if(c){var v=JSON.parse(c),r=document.documentElement;for(var k in v)r.style.setProperty(k,v[k])}var t=sessionStorage.getItem('theme_id')||'usertasks-site';document.documentElement.setAttribute('data-theme',t);document.documentElement.setAttribute('data-theme-mode',sessionStorage.getItem('theme_mode')||'light');document.documentElement.setAttribute('data-theme-headings',sessionStorage.getItem('theme_headings')||'sans')}catch(e){document.documentElement.setAttribute('data-theme','usertasks-site');document.documentElement.setAttribute('data-theme-mode','light');document.documentElement.setAttribute('data-theme-headings','sans')}`

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // Runtime public config (Supabase URL/anon key, SSO flags) for the browser
  // data client — replaces build-time NEXT_PUBLIC_* values. Pages prerendered
  // at build time inline the build's values and refresh them from
  // /api/config/public in the background; one prerendered without them (a
  // Docker image built with no Supabase args) loads that object before
  // hydration instead.
  const publicConfig = buildPublicConfig()
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable} ${fraunces.variable}`} suppressHydrationWarning>
      <body className="font-sans antialiased" suppressHydrationWarning>
        <Script
          id="theme-bootstrap"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }}
        />
        {publicConfig.supabaseUrl ? (
          <Script
            id="public-config"
            strategy="beforeInteractive"
            dangerouslySetInnerHTML={{ __html: publicConfigScript(publicConfig, { refresh: isBuildPrerender() }) }}
          />
        ) : (
          <Script id="public-config" strategy="beforeInteractive" src={`${PUBLIC_CONFIG_PATH}?format=js`} />
        )}
        <QueryProvider>{children}</QueryProvider>
      </body>
    </html>
  )
}
