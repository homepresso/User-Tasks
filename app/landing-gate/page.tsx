import { redirect } from "next/navigation"
import { getSessionUserFast } from "@/lib/supabase/server"
import { HOME_METADATA, HomeLanding } from "@/components/marketing/home-landing"
import { isCloud } from "@/lib/deployment"
import { enforceHostWorkspace } from "@/lib/workspace-host"
import { redirectToSetupIfNeeded } from "@/lib/setup/server"

/**
 * The dynamic half of `/` (lib/landing-gate.ts): the proxy rewrites `/` here
 * when the request carries a session cookie, names a workspace address, or
 * the instance is self-hosted. Everyone else gets the static app/page.tsx.
 */
export const dynamic = "force-dynamic"

export const metadata = HOME_METADATA

export default async function LandingGate() {
  // A workspace address (acme.usertasks.com) opens the app, never the landing page.
  if ((await enforceHostWorkspace()).kind === "member") redirect("/home")
  if (await getSessionUserFast()) {
    redirect("/home")
  }
  if (!isCloud()) {
    // A brand-new self-hosted install: create the admin account first.
    await redirectToSetupIfNeeded()
    redirect("/login")
  }
  // A stale or signed-out session cookie on the cloud apex: the landing page.
  return <HomeLanding />
}
