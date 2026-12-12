import { Suspense } from "react"
import { pageMetadata } from "@/lib/page-title"
import { SignInLinkForm } from "./sign-in-link-form"

export const metadata = pageMetadata("Finish signing in")

/**
 * Where an emailed sign-in link lands: built-in auth's `?token=`, or
 * Supabase's `?token_hash=…&redirect_to=…` (supabase/templates/magic_link.html).
 */
export default function SignInLinkPage() {
  return (
    <Suspense>
      <SignInLinkForm />
    </Suspense>
  )
}
