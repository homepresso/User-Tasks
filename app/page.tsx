import { HOME_METADATA, HomeLanding } from "@/components/marketing/home-landing"

/**
 * `/` for signed-out visitors on the cloud apex: a static page (ISR), cached
 * by the CDN (s-maxage), with no database or session work (pen test SC-F4).
 *
 * The proxy (lib/landing-gate.ts) rewrites every `/` request that needs a
 * decision — a session cookie (signed in: /home), a workspace address
 * (acme.usertasks.com opens the app) or self-hosted mode (setup or /login) —
 * to app/landing-gate, which does what this page used to do on every hit.
 */
export const revalidate = 3600

export const metadata = HOME_METADATA

export default function Home() {
  return <HomeLanding />
}
