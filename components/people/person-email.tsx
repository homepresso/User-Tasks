"use client"

import { useState } from "react"
import { Check, Copy, Mail } from "lucide-react"
import { Popover } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

/*
 * A person's email address next to their name in the run views (Process
 * view, run header, Timeline). The server only sends an address to viewers
 * who may see members' details (lib/services/member-emails.ts), so these
 * render nothing when it is absent.
 *
 * Wide layouts show the address as compact secondary text; every layout has
 * the mail button, which opens a small card with the address, Copy and an
 * email link (on a narrow screen that card is the only place it shows).
 */

interface EmailPerson { name: string; email?: string | null }

/** The card behind the mail button: name, address, Copy, Send email. */
export function PersonEmailButton({ person, className }: { person: EmailPerson; className?: string }) {
  const [copied, setCopied] = useState(false)
  const email = person.email
  if (!email) return null
  async function copy() {
    try {
      await navigator.clipboard.writeText(email!)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard blocked */ }
  }
  return (
    <Popover
      width={260}
      aria-label={`${person.name}’s email`}
      trigger={(p) => (
        <button
          type="button"
          {...p}
          aria-label={`Email of ${person.name}: ${email}`}
          title={email}
          onClick={(e) => { e.stopPropagation(); p.onClick() }}
          className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-subtle hover:bg-subtle hover:text-fg focus-visible:outline-2 focus-visible:outline-primary", className)}
          data-person-email-button=""
        >
          <Mail className="size-3.5" aria-hidden />
        </button>
      )}
    >
      <div className="space-y-2 text-xs" data-person-email-card="" onClick={(e) => e.stopPropagation()}>
        <p className="font-medium text-fg">{person.name}</p>
        <p className="break-all text-fg-muted" data-person-email={email}>{email}</p>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void copy()} className="inline-flex items-center gap-1 rounded-sm px-1.5 py-1 text-primary-text hover:bg-subtle" data-copy-email="">
            {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
            {copied ? "Copied" : "Copy email"}
          </button>
          <a href={`mailto:${email}`} className="inline-flex items-center gap-1 rounded-sm px-1.5 py-1 text-primary-text hover:bg-subtle">
            <Mail className="size-3.5" aria-hidden /> Send email
          </a>
        </div>
      </div>
    </Popover>
  )
}

/**
 * The address as secondary text (hidden below `sm`, truncated) plus the mail
 * button. `inline`: beside the name; otherwise a line of its own.
 */
export function PersonEmail({ person, inline = true, className }: { person: EmailPerson; inline?: boolean; className?: string }) {
  if (!person.email) return null
  return (
    <span className={cn(inline ? "inline-flex" : "flex", "min-w-0 items-center gap-1 text-xs text-fg-muted", className)} data-person-email={person.email}>
      <span className="hidden min-w-0 truncate sm:inline" title={person.email}>{person.email}</span>
      <PersonEmailButton person={person} />
    </span>
  )
}

/** Name and email together for plain-text tooltips: "Priya Shah (priya@example.com)". */
export function nameWithEmail(person: EmailPerson): string {
  return person.email ? `${person.name} (${person.email})` : person.name
}
