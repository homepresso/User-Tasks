/**
 * App chart sizing and label helpers, without recharts: imported statically
 * by widgets that load the charts themselves on demand (chart-view.tsx).
 */
import { useLayoutEffect, useRef, useState } from "react"
import type { DateRangeValue } from "@/lib/apps/schema"

export function useBoxSize(min = 100) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 300, height: 200 })
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const update = () => setSize({ width: Math.max(80, Math.floor(el.clientWidth)), height: Math.max(min, Math.floor(el.clientHeight)) })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [min])
  return { box, ...size }
}
/** Back-compat for the trend widgets. */
export function useBoxHeight(min = 120) {
  const { box, height } = useBoxSize(min)
  return { box, height }
}

/** A time bucket key → its date range (click-through to a date range filter). */
export function bucketRange(key: string, interval: string): DateRangeValue {
  const start = new Date(interval === "month" ? `${key}-01T00:00:00Z` : `${key}T00:00:00Z`)
  if (Number.isNaN(start.getTime())) return { preset: "all" }
  const end = new Date(start)
  if (interval === "month") end.setUTCMonth(end.getUTCMonth() + 1)
  else end.setUTCDate(end.getUTCDate() + (interval === "week" ? 7 : 1))
  end.setUTCDate(end.getUTCDate() - 1)
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) }
}

/** A long ISO-ish label → a short one ("2026-11-01" → "Nov 1"). */
export function shortLabel(label: string): string {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(label)
  if (!m) return label.length > 14 ? `${label.slice(0, 13)}…` : label
  const d = new Date(`${m[1]}-${m[2]}-${m[3] ?? "01"}T00:00:00Z`)
  return d.toLocaleDateString("en-US", m[3] ? { month: "short", day: "numeric", timeZone: "UTC" } : { month: "short", year: "2-digit", timeZone: "UTC" })
}

/** Axis layout for n categories across a width: short labels thin out level; longer ones rotate when crowded (and thin). */
export function axisLayout(n: number, width: number, longest: number): { angle: number; height: number; interval: number } {
  const per = width / Math.max(1, n)
  const need = Math.min(longest, 14) * 6.5 + 8
  if (per >= need) return { angle: 0, height: 24, interval: 0 }
  // Short labels (dates like "Nov 4", short names) stay level and thin out: every k-th tick, never rotated.
  if (longest <= 7) return { angle: 0, height: 24, interval: Math.ceil((need * 1.5) / Math.max(per, 1)) - 1 }
  const rotatedNeed = 16
  const interval = per >= rotatedNeed ? 0 : Math.ceil(rotatedNeed / per) - 1
  return { angle: -35, height: Math.min(64, 18 + Math.min(longest, 14) * 4), interval }
}

