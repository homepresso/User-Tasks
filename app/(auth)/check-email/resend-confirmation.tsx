"use client"

import { useState } from "react"
import { resendConfirmationAction } from "@/app/actions/auth"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Field } from "@/components/ui/field"
import { InlineNotice } from "@/components/ui/inline-notice"

/** "Send the link again" on the check-your-email screen (rate-limited on the server; never says whether the account exists). */
export function ResendConfirmation({ defaultEmail }: { defaultEmail: string }) {
  const [email, setEmail] = useState(defaultEmail)
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; message: string } | null>(null)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    const result = await resendConfirmationAction(email)
    setLoading(false)
    setNotice(result.ok
      ? { tone: "success", message: "If that address is waiting for confirmation, a new link is on its way." }
      : { tone: "danger", message: result.error })
  }

  return (
    <form onSubmit={handleSubmit} className="mb-4 space-y-3">
      {notice && <InlineNotice tone={notice.tone} message={notice.message} />}
      <Field label="Didn’t get it?">
        <Input id="resend-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" required autoComplete="email" />
      </Field>
      <Button type="submit" variant="secondary" loading={loading}>Send the link again</Button>
    </form>
  )
}
