"use client"

import { useQuery } from "@tanstack/react-query"
import { InlineNotice } from "@/components/ui/inline-notice"
import { unwrapAction } from "@/lib/action-result"

/**
 * In assignee pickers: "Ana is out of office until 12 Dec: the task goes to
 * Ben" with Ana's message. Nothing while the person is not away.
 */
export function AwayNotice({ userId, name }: { userId: string | null | undefined; name?: string | null }) {
  const { data } = useQuery({
    queryKey: ["out-of-office", "away", userId ?? ""],
    queryFn: async () => {
      const { awayStatusAction } = await import("@/app/actions/delegations")
      return unwrapAction(await awayStatusAction([String(userId)]))
    },
    enabled: Boolean(userId),
    staleTime: 60_000,
  })
  const away = userId ? data?.[userId] : undefined
  if (!away) return null
  const until = away.until ? ` until ${new Date(away.until).toLocaleDateString(undefined, { day: "numeric", month: "short" })}` : ""
  const delegate = away.delegate ? (away.delegate.display_name || away.delegate.email) : null
  return (
    <InlineNotice tone="warning" title={`${name || "This person"} is out of office${until}`} data-away-notice>
      {delegate ? `New tasks for them go to ${delegate} (unless the step doesn't allow delegation).` : "They have no delegate: the task stays with them."}
      {away.message ? ` “${away.message}”` : ""}
    </InlineNotice>
  )
}
