"use client"

import { useState } from "react"
import Link from "next/link"
import { PlaneTakeoff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogBody, DialogContent } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { InlineNotice } from "@/components/ui/inline-notice"
import { untilLabel, useOutOfOffice, useTurnOffOutOfOffice } from "@/hooks/use-out-of-office"
import { toastError } from "@/lib/toast"
import { OutOfOfficeForm } from "./out-of-office-form"

/**
 * Out of office from Home and My tasks: a toolbar button next to Queue rules
 * ("Away until 12 Dec" while it is on) that opens a quick dialog (on / off,
 * dates, message, delegate) with a link to the full page (routing rules,
 * other delegations).
 */
export function OutOfOfficeButton() {
  const [open, setOpen] = useState(false)
  const { data } = useOutOfOffice()
  const active = Boolean(data?.active)
  return (
    <>
      {active
        ? <Button size="sm" variant="secondary" leadingIcon={<PlaneTakeoff />} onClick={() => setOpen(true)} aria-haspopup="dialog" data-out-of-office-button="on">
            {data?.ends_at ? `Away ${untilLabel(data.ends_at)}` : "Away"}
          </Button>
        : <IconButton size="sm" label="Out of office" icon={<PlaneTakeoff />} onClick={() => setOpen(true)} aria-haspopup="dialog" data-out-of-office-button />}
      {open && <OutOfOfficeDialog open={open} onOpenChange={setOpen} />}
    </>
  )
}

/**
 * The quick out-of-office dialog (on / off, dates, message, delegate) with a
 * link to the full page. Without `user`, the signed-in person's own; with
 * `user`, someone they manage (the person panel on the org chart) — the
 * service decides whether they may (lib/services/delegations.ts: their
 * manager or an admin), audits the change and tells the person.
 */
export function OutOfOfficeDialog({ open, onOpenChange, user }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  user?: { id: string; name: string } | null
}) {
  const { data, error } = useOutOfOffice(user?.id ?? null, { enabled: open })
  const settingsHref = user ? `/settings/out-of-office?user=${encodeURIComponent(user.id)}` : "/settings/out-of-office"
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" title={user ? `Out of office: ${user.name}` : "Out of office"}
        description={user ? "While they're away, their new tasks can go to someone else. They're told about the change." : "While you're away, new tasks can go to someone else."}>
        <DialogBody className="max-h-[75vh] space-y-3 overflow-y-auto" data-out-of-office-dialog={user?.id ?? "me"}>
          {error ? <InlineNotice tone="danger" message={error instanceof Error ? error.message : "Could not load out of office"} />
            : !data ? <Skeleton className="h-40 w-full" />
            : <OutOfOfficeForm view={data} compact onSaved={() => onOpenChange(false)} />}
          <p className="text-xs text-fg-muted">
            Routing rules (e.g. tasks from one workflow to a particular person) and other delegations: <Link href={settingsHref} className="underline" onClick={() => onOpenChange(false)}>Out of office settings</Link>
          </p>
        </DialogBody>
      </DialogContent>
    </Dialog>
  )
}

/**
 * "You're out of office" on Home and My tasks while it is on: until when,
 * who gets new tasks, and a one-click Turn off.
 */
export function OutOfOfficeBanner({ className }: { className?: string }) {
  const { data } = useOutOfOffice()
  const turnOff = useTurnOffOutOfOffice()
  const [busy, setBusy] = useState(false)
  if (!data?.active) return null
  const delegate = data.delegate ? (data.delegate.display_name || data.delegate.email) : null
  const rules = data.delegations.filter((d) => d.active && d.conditions.length).length
  return (
    <div className={className} data-out-of-office-banner>
      <InlineNotice tone="warning" title={`You're out of office ${untilLabel(data.ends_at)}`}
        actions={<>
          <Button size="sm" variant="ghost" asChild><Link href="/settings/out-of-office">Settings</Link></Button>
          <Button size="sm" variant="secondary" loading={busy} data-out-of-office-banner-off onClick={async () => {
            setBusy(true)
            const error = await turnOff()
            setBusy(false)
            if (error) toastError("Could not turn out of office off", error)
          }}>Turn off</Button>
        </>}>
        {delegate ? `New tasks go to ${delegate}` : "New tasks still come to you (no delegate set)"}
        {rules ? `, except where ${rules === 1 ? "a routing rule sends them" : `your ${rules} routing rules send them`} elsewhere.` : "."}
      </InlineNotice>
    </div>
  )
}
