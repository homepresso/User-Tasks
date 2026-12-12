"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import Link from "next/link"
import { ArrowDown } from "lucide-react"
import type { AppWidget, WidgetConfig } from "@/lib/apps/schema"
import { timeOf } from "@/lib/apps/field-format"
import { formatAbsolute, formatRelative, formatTime } from "@/lib/format/date"
import { groupTimelineByDay, type TimelineRow } from "@/lib/apps/timeline"
import { filterParam } from "@/lib/apps/widgets"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { appIcon } from "../app-icon"
import { useContentBudget, type DataOf, type WidgetContext } from "./kit"
import "./timeline.css"

/**
 * The conversation widget's timeline (mode "timeline", and the merged
 * timeline over several sources): a gutter column the dots / icons sit
 * fully inside, the line centred through them; title (text-sm medium),
 * meta (text-xs muted: source, time — right of the title when there is
 * room, under it otherwise), details clamped to 2–3 lines with "more";
 * dot colours from `tones`; Today / Yesterday / date headings with
 * `group_by_date`. It scrolls inside the widget (the card's height, or
 * the phone budget) with a fade at the clipped edges. Spacing follows the
 * app's density (timeline.css, [data-app-density]). Labels / icons / tones
 * are worked out on the server (lib/apps/timeline.ts).
 */

type Data = DataOf<"conversation">
type Item = Data["items"][number] & { tone?: string | null; link?: { page: string; app?: string; filters?: Record<string, string> } }

function When({ at, timeZone, clock }: { at: unknown; timeZone?: string; clock: boolean }) {
  const d = timeOf(at)
  if (!d) return null
  const opts = timeZone ? { timeZone } : {}
  let shown: string, abs: string
  try { shown = clock ? formatTime(d, opts) : formatRelative(d, opts); abs = formatAbsolute(d, opts) } catch { shown = clock ? formatTime(d) : formatRelative(d); abs = formatAbsolute(d) }
  return <Tooltip content={abs}><time dateTime={d.toISOString()} className="whitespace-nowrap tabular-nums">{shown}</time></Tooltip>
}

/** Details clamped to the density's lines (timeline.css), with "more" / "less" when they overflow. */
function Details({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [over, setOver] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || open) return
    const check = () => setOver(el.scrollHeight - el.clientHeight > 1)
    check()
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check)
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [text, open])
  return (
    <div className="mt-1">
      <p ref={ref} className={cn("tl-details whitespace-pre-line break-words text-sm text-fg-muted", !open && "tl-clamp")} data-timeline-details>{text}</p>
      {(over || open) && (
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="mt-0.5 rounded text-xs font-medium text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" data-timeline-more>
          {open ? "Less" : "More"}
        </button>
      )}
    </div>
  )
}

function Title({ item, context }: { item: Item; context: WidgetContext }) {
  const text = item.title ?? item.sender ?? "Event"
  const link = item.link
  if (!link || !(link.app || context.appSlug)) return <span className="tl-title text-sm font-medium text-fg" data-timeline-title>{text}</span>
  const qs = new URLSearchParams(Object.entries(link.filters ?? {}).filter(([, v]) => v).map(([k, v]) => [filterParam(k), v])).toString()
  return (
    <Link href={`${context.base ?? "/apps"}/${link.app ?? context.appSlug}/${link.page}${qs ? `?${qs}` : ""}`}
      className="tl-title rounded text-sm font-medium text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" data-timeline-title data-timeline-link>
      {text}
    </Link>
  )
}

function Entry({ item, context, timeZone, clock, first, last }: { item: Item; context: WidgetContext; timeZone?: string; clock: boolean; first: boolean; last: boolean }) {
  const Icon = item.icon ? appIcon(item.icon) : null
  const tone = item.tone ?? "neutral"
  const source = item.sender && item.title ? item.sender : null
  return (
    <li className="tl-item" data-timeline-item data-tone={tone} data-first={first || undefined} data-last={last || undefined}>
      <div className="tl-gutter" aria-hidden>
        <span className="tl-line" />
        <span className="tl-dot-wrap">
          {Icon ? <span className="tl-dot tl-dot-icon" data-timeline-icon={item.icon}><Icon className="tl-icon" aria-hidden /></span> : <span className="tl-dot tl-dot-plain" />}
        </span>
      </div>
      <div className="tl-body min-w-0">
        <div className="flex flex-col gap-y-0.5 @sm:flex-row @sm:items-baseline @sm:gap-x-3">
          <div className="min-w-0 flex-1 break-words leading-5"><Title item={item} context={context} /></div>
          <div className="flex shrink-0 items-baseline gap-1.5 text-xs leading-5 text-fg-muted" data-timeline-meta>
            {source && <span className="truncate">{source}</span>}
            {source && timeOf(item.at) && <span aria-hidden>·</span>}
            <When at={item.at} timeZone={timeZone} clock={clock} />
          </div>
        </div>
        {(item.details || item.body) && <Details text={(item.details || item.body) as string} />}
      </div>
    </li>
  )
}

/** first / last of each run of items (a heading starts a new run: the line stops at the day's ends). */
function runs<T>(rows: Array<TimelineRow<T>>): Array<TimelineRow<T> & { first?: boolean; last?: boolean }> {
  return rows.map((r, i) => r.kind === "heading" ? r : { ...r, first: i === 0 || rows[i - 1].kind === "heading", last: i === rows.length - 1 || rows[i + 1].kind === "heading" })
}

export function TimelineView({ widget, context, data }: { widget: AppWidget; context: WidgetContext; data: Data }) {
  const c = widget.config as WidgetConfig<"conversation">
  const budget = useContentBudget()
  const scroller = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ top: false, bottom: false })
  const merged = !!(data as { merged?: boolean }).merged
  const grouped = !!((data as { group_by_date?: boolean }).group_by_date ?? c.group_by_date)
  const items = data.items as Item[]
  const measure = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const top = el.scrollTop > 2
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 2
    setEdges((cur) => (cur.top === top && cur.bottom === bottom ? cur : { top, bottom }))
  }, [])
  // A merged timeline reads newest first from the top; a single source is oldest at the top and opens at its newest (the bottom).
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && !merged) el.scrollTop = el.scrollHeight
    measure()
  }, [items.length, merged, measure])
  useEffect(() => {
    const el = scroller.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [measure])
  const rows = runs<Item>(grouped ? groupTimelineByDay(items, { timeZone: c.time_zone }) : items.map((item) => ({ kind: "item" as const, item })))
  const fade = "1.5rem"
  const mask = edges.top || edges.bottom
    ? `linear-gradient(to bottom, ${edges.top ? "transparent" : "#000"} 0, #000 ${edges.top ? fade : "0px"}, #000 calc(100% - ${edges.bottom ? fade : "0px"}), ${edges.bottom ? "transparent" : "#000"} 100%)`
    : undefined
  const style: CSSProperties = { ...(Number.isFinite(budget) ? { maxHeight: budget } : {}), ...(mask ? { maskImage: mask, WebkitMaskImage: mask } : {}) }
  const jump = () => { const el = scroller.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }) }
  return (
    <div className="relative flex h-full min-h-0 flex-col" data-widget-timeline>
      <div ref={scroller} onScroll={measure} style={style} tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--theme-primary)]"
        role="log" aria-label={widget.title || "History"} data-widget-conversation="timeline" data-fade-top={edges.top || undefined} data-fade-bottom={edges.bottom || undefined}>
        <ol className="tl-list" data-grouped={grouped || undefined}>
          {rows.map((r, i) => r.kind === "heading" ? (
            <li key={`h:${r.key}:${i}`} className="tl-heading" data-timeline-heading={r.key}>
              <span className="text-xs font-semibold text-fg-muted">{r.label}</span>
            </li>
          ) : (
            <Entry key={r.item.id} item={r.item} context={context} timeZone={c.time_zone} clock={grouped} first={!!r.first} last={!!r.last} />
          ))}
        </ol>
      </div>
      {!merged && edges.bottom && (
        <button type="button" onClick={jump} className="absolute bottom-2 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-elevated px-3 py-1 text-xs font-medium text-fg shadow-elev-2 hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" data-jump-latest>
          <ArrowDown className="size-3" aria-hidden /> Jump to latest
        </button>
      )}
    </div>
  )
}
