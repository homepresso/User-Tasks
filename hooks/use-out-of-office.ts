"use client"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { unwrapAction } from "@/lib/action-result"
import type { OutOfOfficeView } from "@/lib/services/delegations"

/** Query key of a person's out of office (null user = the signed-in person). */
export const outOfOfficeKey = (userId: string | null = null) => ["out-of-office", userId ?? "me"] as const

/** The signed-in person's (or someone they manage's) out of office, delegate and rules. */
export function useOutOfOffice(userId: string | null = null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: outOfOfficeKey(userId),
    queryFn: async () => {
      const { getOutOfOfficeAction } = await import("@/app/actions/delegations")
      return unwrapAction(await getOutOfOfficeAction(userId)) as OutOfOfficeView
    },
    staleTime: 60_000,
    enabled: options.enabled !== false,
  })
}

/** Refresh every out-of-office view and the task lists (tasks moved / came back). */
export function useRefreshOutOfOffice() {
  const queryClient = useQueryClient()
  return () => {
    for (const queryKey of [["out-of-office"], ["tasks"], ["home"], ["nav-counts"]]) void queryClient.invalidateQueries({ queryKey })
  }
}

/** One click: turn the signed-in person's out of office off. Returns an error message, or null. */
export function useTurnOffOutOfOffice() {
  const refresh = useRefreshOutOfOffice()
  return async (userId: string | null = null): Promise<string | null> => {
    const { turnOffOutOfOfficeAction } = await import("@/app/actions/delegations")
    const result = await turnOffOutOfOfficeAction(userId)
    refresh()
    return result.ok ? null : result.error
  }
}

/** "until 12 Dec" / "until you turn it off" for a person's own banner. */
export function untilLabel(endsAt: string | null | undefined): string {
  if (!endsAt) return "until you turn it off"
  return `until ${new Date(endsAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`
}
