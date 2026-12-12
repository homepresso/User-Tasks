"use client"

import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { CheckCircle, Hand, XCircle } from "lucide-react"
import { Badge, StatusPill } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogBody, DialogClose, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { useSubmitGuard } from "@/hooks/use-submit-guard"
import { usePermissions } from "@/lib/permissions-context"
import { AWAITING_ACCEPTANCE_LABEL, QUEUED_STATUS, type QueueAction } from "@/lib/tasks/unified-list"
import { cn } from "@/lib/utils"

/**
 * Queued tasks in the unified task list (My tasks page, Home): the status
 * pill and the inline Accept / Decline (Claim for a team's unclaimed task)
 * buttons. Hold, redirect, escalate and completing stay on the task page.
 */

/** Query keys refreshed after a response: the task lists, Home, the task page and notifications (nav badges follow). */
const REFRESH_KEYS = [["tasks"], ["home"], ["task-detail"], ["task-tree"], ["notifications"]] as const

/** Sent as the comment when someone declines from a list without a reason. */
export const DECLINE_NO_REASON = "Declined without a reason."

/** The list's status pill: Queued (warning, it waits for you) or the task's own status. */
export function TaskStatusPill({ status }: { status: string }) {
  return status === QUEUED_STATUS ? <StatusPill status={status} tone="warning" /> : <StatusPill status={status} />
}

/** "Waiting for you to accept": a task assigned to me (or my collaboration) that awaits my acceptance. */
export function AwaitingAcceptanceChip({ className }: { className?: string }) {
  // Wraps in a narrow status column instead of truncating (the words are the point).
  return <Badge tone="warning" dot className={cn("h-auto min-h-5 whitespace-normal py-0.5 leading-tight [&>span:last-child]:whitespace-normal", className)} data-awaiting-acceptance="">{AWAITING_ACCEPTANCE_LABEL}</Badge>
}

/**
 * A row's status in the task lists: the chip while it waits for my
 * acceptance, Queued for a team task to claim, else the task's own status.
 */
export function TaskListStatus({ status, action }: { status: string; action?: QueueAction | null }) {
  if (action === "accept") return <AwaitingAcceptanceChip />
  return <TaskStatusPill status={action === "claim" ? QUEUED_STATUS : status} />
}

/** "Team" marker for a team's unclaimed task. */
export function TeamTaskBadge({ team }: { team?: string | null }) {
  return <Badge tone="neutral">{team ? `${team} team` : "Team task"}</Badge>
}

/**
 * One response from a list row, through the same server actions (and their
 * authz) as the task page: Accept / Decline (respondToTask), Claim
 * (claimTask). Decline's reason is optional here; the service records a
 * comment, so an empty one is sent as DECLINE_NO_REASON. Resolves to the
 * status message; throws the action's error.
 */
export async function respondFromList(task: { id: string; title: string }, response: QueueAction | "decline", reason?: string): Promise<string> {
  if (response === "claim") {
    const { claimTask } = await import("@/app/actions/home")
    const result = await claimTask(task.id)
    if (!result.ok) throw new Error(result.error)
    return `Claimed “${task.title}”.`
  }
  const { respondToTask } = await import("@/app/actions/task-queue")
  const result = response === "decline"
    ? await respondToTask(task.id, "rejected", reason?.trim() || DECLINE_NO_REASON)
    : await respondToTask(task.id, "accepted")
  if (!result.success) throw new Error(result.error)
  return response === "decline" ? `Declined “${task.title}”.` : `Accepted “${task.title}”.`
}

export function QueuedTaskActions({ task, action, className, onDone }: {
  task: { id: string; title: string }
  action: QueueAction
  className?: string
  /** After a successful response (e.g. a status message); lists refresh on their own. */
  onDone?: (message: string) => void
}) {
  const { can } = usePermissions()
  const queryClient = useQueryClient()
  const guard = useSubmitGuard()
  const [busy, setBusy] = useState<"accept" | "claim" | "decline" | null>(null)
  const [declineOpen, setDeclineOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [error, setError] = useState<string | null>(null)

  if (!can("tasks.complete")) return null

  function refresh() {
    for (const queryKey of REFRESH_KEYS) void queryClient.invalidateQueries({ queryKey: [...queryKey] })
  }

  async function accept() {
    await guard.run(async () => {
      setBusy(action)
      setError(null)
      try {
        onDone?.(await respondFromList(task, action))
        refresh()
      } catch (e) {
        setError(e instanceof Error ? e.message : "That didn’t work")
      }
      setBusy(null)
    })
  }

  async function decline() {
    await guard.run(async () => {
      setBusy("decline")
      setError(null)
      try {
        const message = await respondFromList(task, "decline", reason)
        setDeclineOpen(false)
        setReason("")
        onDone?.(message)
        refresh()
      } catch (e) {
        setError(e instanceof Error ? e.message : "That didn’t work")
      }
      setBusy(null)
    })
  }

  return (
    <span className={cn("inline-flex flex-wrap items-center gap-1.5", className)} data-queued-actions={action} onClick={(e) => e.stopPropagation()}>
      <Button size="sm" variant="primary" leadingIcon={action === "claim" ? <Hand /> : <CheckCircle />}
        loading={busy === action} disabled={busy !== null} onClick={() => void accept()} data-queue-action={action}>
        {action === "claim" ? "Claim" : "Accept"}
      </Button>
      {action === "accept" && (
        <Button size="sm" variant="ghost" leadingIcon={<XCircle />} disabled={busy !== null}
          onClick={() => { setError(null); setDeclineOpen(true) }} data-queue-action="decline">
          Decline
        </Button>
      )}
      {error && !declineOpen && <span role="alert" className="text-xs text-danger">{error}</span>}

      <Dialog open={declineOpen} onOpenChange={(open) => { if (!open) setDeclineOpen(false) }}>
        <DialogContent size="sm" title="Decline task" description={task.title}>
          <DialogBody className="space-y-2">
            <label htmlFor={`decline-${task.id}`} className="block text-ui text-fg">Let the assigner know why you’re declining this task <span className="text-fg-muted">(optional)</span>:</label>
            <Textarea id={`decline-${task.id}`} value={reason} onChange={(e) => setReason(e.target.value)} rows={3} autoFocus
              placeholder="e.g. This should go to the finance team…" />
            {error && <p role="alert" className="text-xs text-danger">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary" size="sm">Cancel</Button>
            </DialogClose>
            <Button size="sm" variant="danger" loading={busy === "decline"} disabled={busy !== null} onClick={() => void decline()} data-decline-confirm="">
              Decline task
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}
