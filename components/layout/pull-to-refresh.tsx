"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { ArrowDown, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { pullDistance, PULL_THRESHOLD } from "@/lib/mobile/pull-to-refresh"
import { PHONE_MEDIA_QUERY } from "@/lib/mobile/breakpoint"

/**
 * Pull to refresh on phones. Only #main scrolls in the dashboard shell, so the
 * browser's own gesture never fires; this one does the same job: pull down
 * at the top of the page, let go past the threshold, and every query on the
 * page refetches (plus a router refresh). Touch screens below md only; never
 * inside dialogs, sheets, canvases or anything marked data-no-pull-refresh.
 * The lists' Refresh buttons stay the accessible way to do the same.
 */
export function PullToRefresh() {
  const router = useRouter()
  const queryClient = useQueryClient()
  const [pull, setPull] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const start = useRef<{ y: number; x: number; active: boolean } | null>(null)
  const pullRef = useRef(0)

  useEffect(() => {
    const phoneQuery = window.matchMedia(PHONE_MEDIA_QUERY)
    const touch = window.matchMedia("(pointer: coarse)")
    const phone = { get matches() { return phoneQuery.matches && touch.matches } }
    const mainEl = () => document.getElementById("main")

    const onStart = (e: TouchEvent) => {
      if (!phone.matches || refreshingRef.current || e.touches.length !== 1) return
      const main = mainEl()
      const target = e.target as Element | null
      if (!main || !target || !main.contains(target) || main.scrollTop > 0) return
      if (target.closest("[role=dialog], [data-no-pull-refresh], .react-flow, canvas, input, textarea, select, [contenteditable=true]")) return
      start.current = { y: e.touches[0].clientY, x: e.touches[0].clientX, active: false }
    }
    const onMove = (e: TouchEvent) => {
      const s = start.current
      if (!s) return
      const dy = e.touches[0].clientY - s.y
      const dx = e.touches[0].clientX - s.x
      // A sideways swipe (a card strip) or an upward scroll is not a pull.
      if (!s.active && (Math.abs(dx) > Math.abs(dy) || dy <= 0)) { start.current = null; return }
      if ((mainEl()?.scrollTop ?? 0) > 0) { start.current = null; setPullBoth(0); return }
      if (!s.active) setDragging(true)
      s.active = true
      setPullBoth(pullDistance(dy))
    }
    const onEnd = () => {
      const s = start.current
      start.current = null
      if (!s?.active) return
      setDragging(false)
      if (pullRef.current >= PULL_THRESHOLD) void refresh()
      else setPullBoth(0)
    }
    document.addEventListener("touchstart", onStart, { passive: true })
    document.addEventListener("touchmove", onMove, { passive: true })
    document.addEventListener("touchend", onEnd, { passive: true })
    document.addEventListener("touchcancel", onEnd, { passive: true })
    return () => {
      document.removeEventListener("touchstart", onStart)
      document.removeEventListener("touchmove", onMove)
      document.removeEventListener("touchend", onEnd)
      document.removeEventListener("touchcancel", onEnd)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listeners read refs
  }, [])

  const refreshingRef = useRef(false)
  function setPullBoth(value: number) {
    pullRef.current = value
    setPull(value)
  }
  async function refresh() {
    refreshingRef.current = true
    setRefreshing(true)
    setPullBoth(PULL_THRESHOLD)
    const minimum = new Promise((resolve) => setTimeout(resolve, 600))
    router.refresh()
    await Promise.allSettled([queryClient.invalidateQueries({ refetchType: "active" }), minimum])
    refreshingRef.current = false
    setRefreshing(false)
    setPullBoth(0)
  }

  const shown = pull > 4 || refreshing
  const ready = pull >= PULL_THRESHOLD
  return (
    <>
      <div
        aria-hidden
        className={cn(
          "pointer-events-none fixed inset-x-0 top-[calc(var(--theme-topbar-height)+env(safe-area-inset-top))] z-40 flex justify-center md:hidden",
          !shown && "invisible",
        )}
        style={{ transform: `translateY(${Math.max(0, pull - 36)}px)`, transition: dragging ? "none" : "transform var(--ds-dur-base) var(--ds-ease-standard)" }}
        data-pull-to-refresh={refreshing ? "refreshing" : ready ? "ready" : shown ? "pulling" : undefined}
      >
        <span className="mt-2 flex size-9 items-center justify-center rounded-full border border-border bg-elevated text-fg shadow-elev-2">
          {refreshing ? <Loader2 className="size-4 animate-spin" /> : <ArrowDown className={cn("size-4 transition-transform duration-[var(--ds-dur-fast)]", ready && "rotate-180")} />}
        </span>
      </div>
      <p role="status" aria-live="polite" className="sr-only">{refreshing ? "Refreshing…" : ""}</p>
    </>
  )
}
