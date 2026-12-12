"use client"

import { isPending } from "@/lib/apps/optimistic"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowDown, Check, Clock3, Copy, Mail, Paperclip, Phone, ExternalLink } from "lucide-react"
import type { AppWidget, CardField, WidgetConfig } from "@/lib/apps/schema"
import { formatCardField, timeOf } from "@/lib/apps/field-format"
import { formatAbsolute, formatRelative } from "@/lib/format/date"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { WidgetEmpty, filtersActive } from "./empty-state"
import { useAppRuntime } from "../runtime"
import { Empty, TONE, WidgetError, WidgetSkeleton, useWidgetData, type DataOf, type WidgetContext } from "./kit"
import { cellText, FormattedValue, IconOrColorValue } from "./data-widgets"
import { HTML_PREVIEW_SANDBOX, htmlPreviewDoc } from "@/lib/apps/html-preview"
import { QrValue } from "./qr-value"
import { GalleryValue, LinkChips } from "./gallery-value"
import { linkItems } from "@/lib/apps/link-items"
import { ConversationReplyBox, type PendingReply } from "./conversation-reply-box"
import { TimelineView } from "./timeline-view"

/** Record details and conversation / timeline widgets over an API reference (lib/services/app-reference-widgets.ts). */

const SAFE_URL = /^(https:\/\/|\/(?!\/))/i

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <button type="button" aria-label={`Copy ${label}`} title="Copy" className="inline-flex size-6 shrink-0 items-center justify-center rounded text-fg-subtle hover:bg-subtle hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]"
      onClick={async () => { try { await navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500) } catch { /* clipboard permission */ } }} data-copy-value>
      {done ? <Check className="size-3.5 text-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </button>
  )
}

/** The fields a record details field's format reads (its zone, second line, avatar, tone rules), as the server sent them. */
function detailsRow(def: CardField, f: { zone?: unknown; reads?: Record<string, unknown> }): Record<string, unknown> | null {
  const row: Record<string, unknown> = { ...(f.reads ?? {}) }
  if (def.time_zone_field && f.zone !== undefined) row[def.time_zone_field] = f.zone
  return Object.keys(row).length ? row : null
}

/** One field's value by its format: links, email, phone, images, badges, times — text otherwise. */
function FieldValue({ field, value, row }: { field: CardField; value: unknown; row?: Record<string, unknown> | null }) {
  const text = cellText(value)
  if (!text) return field.empty_text ? <span className="text-fg-subtle" data-empty-text>{field.empty_text}</span> : <span className="text-fg-subtle">—</span>
  switch (field.format) {
    case "link": return SAFE_URL.test(text) ? <a href={text} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-1 text-primary-text hover:underline"><span className="truncate">{text.replace(/^https:\/\//, "")}</span><ExternalLink className="size-3 shrink-0" aria-hidden /></a> : <>{text}</>
    case "email": return /^[^\s@]+@[^\s@]+$/.test(text) ? <a href={`mailto:${text}`} className="inline-flex max-w-full items-center gap-1 text-primary-text hover:underline"><Mail className="size-3 shrink-0" aria-hidden /><span className="truncate">{text}</span></a> : <>{text}</>
    case "phone": return <a href={`tel:${text.replace(/[^\d+]/g, "")}`} className="inline-flex items-center gap-1 text-primary-text hover:underline"><Phone className="size-3 shrink-0" aria-hidden />{text}</a>
    // eslint-disable-next-line @next/next/no-img-element -- an external https image from the API
    case "gallery": return <GalleryValue value={value} label={field.label ?? field.key} />
    case "links": return <LinkChips items={linkItems(value)} />
    case "qr": return <QrValue text={text} label={field.label ?? field.key} />
    case "icon": case "color": return <IconOrColorValue raw={value} format={field} label={field.label ?? field.key} />
    case "html": return <iframe title={field.label ?? field.key} sandbox={HTML_PREVIEW_SANDBOX} srcDoc={htmlPreviewDoc(text)} referrerPolicy="no-referrer" className="h-[28rem] w-full resize-y rounded-md border border-border" style={{ backgroundColor: "#fff" }} data-html-preview />
    case "image": return SAFE_URL.test(text) ? <img src={text} alt={field.label ?? field.key} className="max-h-40 max-w-full rounded-md border border-border object-cover" loading="lazy" referrerPolicy="no-referrer" /> : <>{text}</>
    default: {
      const { key, label, icon, copy, ...format } = field
      void icon; void copy
      return <FormattedValue column={{ key }} raw={value} format={format.format ? format : undefined} label={label ?? key} row={row} />
    }
  }
}

export function RecordDetailsWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"record_details">
  const query = useWidgetData(widget, context)
  const runtime = useAppRuntime()
  const data = query.data as DataOf<"record_details"> | undefined
  // Publish: the loaded record's fields into page variables, so related widgets bind to them ({{filter:var.user_id}}).
  const published = data?.type === "record_details" ? JSON.stringify(data.published) : ""
  useEffect(() => {
    if (!runtime || !published) return
    for (const [name, value] of Object.entries(JSON.parse(published) as Record<string, string>)) runtime.setVariable(name, value)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- set again only when the published values change
  }, [published])
  if (query.isPending) return <WidgetSkeleton type="list" />
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />
  if (!data || data.type !== "record_details") return <Empty text={(query.data as { reason?: string } | undefined)?.reason ?? "No data."} />
  if (!data.found) return <WidgetEmpty empty={c.empty} filtered={filtersActive(context.filters)} context={context} widgetId={widget.id} fallback={c.empty_text || "Choose a record to see its details."} />
  const fieldOf = (key: string) => c.sections.flatMap((s) => s.fields).find((f) => f.key === key) ?? { key }
  const badgeTone = data.badge ? formatCardField({ key: "badge", format: "badge", tones: c.badge_tones }, data.badge).tone ?? "neutral" : null
  return (
    <div className="space-y-4" data-widget-record-details>
      {(data.title || data.badge) && (
        <div className="flex flex-wrap items-center gap-2">
          {data.title && <h3 className="min-w-0 text-base font-semibold text-fg">{data.title}</h3>}
          {data.badge && <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", TONE[badgeTone ?? "neutral"])}>{data.badge.replace(/_/g, " ")}</span>}
        </div>
      )}
      {data.sections.map((s, i) => (
        <section key={i} className="space-y-2" aria-label={s.title ?? undefined}>
          {s.title && <h4 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{s.title}</h4>}
          <dl className={cn("grid gap-x-6 gap-y-3", s.columns === 1 ? "grid-cols-1" : s.columns === 3 ? "grid-cols-1 @md:grid-cols-2 @2xl:grid-cols-3" : "grid-cols-1 @md:grid-cols-2")}>
            {s.fields.map((f) => {
              const def = fieldOf(f.key) as CardField
              const text = cellText(f.value)
              return (
                <div key={f.key} className="min-w-0" data-record-field={f.key}>
                  <dt className="text-xs text-fg-muted">{f.label}</dt>
                  <dd className="mt-0.5 flex min-w-0 items-center gap-1 break-words text-sm text-fg">
                    <span className="min-w-0">{f.value !== null && typeof f.value === "object" && !Array.isArray(f.value) ? <pre className="max-h-40 overflow-auto rounded bg-subtle p-1.5 text-2xs">{JSON.stringify(f.value, null, 2)}</pre> : <FieldValue field={{ ...def, label: f.label }} value={f.value} row={detailsRow(def, f as { zone?: unknown; reads?: Record<string, unknown> })} />}</span>
                    {def.copy && text && <CopyButton text={text} label={f.label} />}
                  </dd>
                </div>
              )
            })}
          </dl>
        </section>
      ))}
    </div>
  )
}

/* ── Conversation / timeline ─────────────────────────────────────────── */

function When({ at, timeZone }: { at: unknown; timeZone?: string }) {
  const d = timeOf(at)
  if (!d) return null
  const opts = timeZone ? { timeZone } : {}
  let rel: string, abs: string
  try { rel = formatRelative(d, opts); abs = formatAbsolute(d, opts) } catch { rel = formatRelative(d); abs = formatAbsolute(d) }
  return <Tooltip content={abs}><time dateTime={d.toISOString()} className="whitespace-nowrap text-2xs text-fg-subtle">{rel}</time></Tooltip>
}

export function ConversationWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"conversation">
  const query = useWidgetData(widget, context)
  const scroller = useRef<HTMLDivElement>(null)
  const [atEnd, setAtEnd] = useState(true)
  // Replies shown at once as "Sending…" (several when sent quickly one after another, in the background).
  const [pendings, setPendings] = useState<PendingReply[]>([])
  const data = query.data as DataOf<"conversation"> | undefined
  const count = (data?.type === "conversation" ? data.items.length : 0) + pendings.length
  // Newest at the bottom: start there, and follow new messages while the reader is at the end.
  const merged = !!(data as { merged?: boolean } | undefined)?.merged
  // A merged timeline is newest first (read from the top); a thread starts at the newest message, at the bottom.
  useLayoutEffect(() => { const el = scroller.current; if (el && atEnd && !merged) el.scrollTop = el.scrollHeight }, [count]) // eslint-disable-line react-hooks/exhaustive-deps
  if (query.isPending) return <WidgetSkeleton type="list" />
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />
  if (!data || data.type !== "conversation") return <Empty text={(query.data as { reason?: string } | undefined)?.reason ?? "No data."} />
  // A reply box (mode chat): at the bottom, also under an empty thread.
  const replyBox = c.reply && data.mode !== "timeline"
    ? <ConversationReplyBox widget={widget} reply={c.reply} context={context} refetch={() => query.refetch()} onPending={(p, done) => { setPendings((l) => (p ? [...l.filter((x) => x.id !== p.id), p] : l.filter((x) => x.id !== done))); if (p) setAtEnd(true) }} />
    : null
  const emptyState = <WidgetEmpty empty={c.empty} filtered={filtersActive(context.filters)} context={context} widgetId={widget.id} fallback={c.empty_text || (data.mode === "timeline" ? "No history yet." : "No messages yet.")} />
  if (!data.items.length && !replyBox) return emptyState
  if (!data.items.length && !pendings.length) return <div className="flex h-full min-h-0 flex-col"><div className="min-h-0 flex-1 overflow-y-auto">{emptyState}</div>{replyBox}</div>
  // A history timeline: its own gutter, labels, tones, date headings and scroll (timeline-view.tsx).
  if (data.mode === "timeline") return <TimelineView widget={widget} context={context} data={data} />
  const jump = () => { const el = scroller.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }) }
  return (
    <div className="flex h-full min-h-0 flex-col">
     <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto scrollbar-thin pr-1" onScroll={(e) => { const el = e.currentTarget; setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < 40) }}
        role="log" aria-label={widget.title || "Conversation"} data-widget-conversation={data.mode}>
        {(
          <ul className="space-y-3 py-1">
            {data.items.map((m) => (
              <li key={m.id} className={cn("flex", m.side === "right" ? "justify-end" : "justify-start", isPending(m) && "opacity-90")} data-message-side={m.side} data-message-pending={isPending(m) || undefined}>
                <div className={cn("max-w-[85%] space-y-1", m.side === "right" && "items-end text-right")}>
                  <div className={cn("flex items-baseline gap-2 text-xs", m.side === "right" && "justify-end")}>
                    {m.sender && <span className="font-medium text-fg">{m.sender}</span>}
                    {m.role && <span className="text-fg-subtle">{m.role}</span>}
                    <When at={m.at} timeZone={c.time_zone} />
                  </div>
                  <div className={cn("whitespace-pre-line break-words rounded-2xl px-3 py-2 text-left text-sm",
                    m.side === "right" ? "rounded-br-sm bg-primary text-primary-fg" : "rounded-bl-sm border border-border bg-subtle text-fg")} data-message-body>
                    {m.body || <span className="italic opacity-70">(no text)</span>}
                  </div>
                  {m.attachments.length > 0 && (
                    <ul className={cn("flex flex-wrap gap-1", m.side === "right" && "justify-end")}>
                      {m.attachments.map((a, i) => (
                        <li key={i}><a href={a.url} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-56 items-center gap-1 rounded-md border border-border bg-panel px-2 py-0.5 text-xs text-primary-text hover:underline"><Paperclip className="size-3 shrink-0" aria-hidden /><span className="truncate">{a.name}</span></a></li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            ))}
            {pendings.map((pending) => (
              <li key={pending.id} className="flex justify-end" data-message-side="right" data-message-pending aria-live="polite">
                <div className="max-w-[85%] space-y-1 text-right">
                  {/* Shown as a normal message straight away; only a small status line says it is still on its way. */}
                  <div className="whitespace-pre-line break-words rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-left text-sm text-primary-fg" data-message-body>
                    {pending.body || <span className="italic">({pending.files.length} attached)</span>}
                  </div>
                  <div className="flex items-center justify-end gap-1 text-2xs text-fg-subtle"><Clock3 className="size-3" aria-hidden /><span>Sending…</span></div>
                  {pending.files.length > 0 && <ul className="flex flex-wrap justify-end gap-1">{pending.files.map((n, i) => <li key={i} className="inline-flex max-w-56 items-center gap-1 rounded-md border border-border bg-panel px-2 py-0.5 text-xs text-fg-muted"><Paperclip className="size-3 shrink-0" aria-hidden /><span className="truncate">{n}</span></li>)}</ul>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {!atEnd && (
        <button type="button" onClick={jump} className="absolute bottom-2 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-elevated px-3 py-1 text-xs font-medium text-fg shadow-elev-2 hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" data-jump-latest>
          <ArrowDown className="size-3" aria-hidden /> Jump to latest
        </button>
      )}
     </div>
      {replyBox}
    </div>
  )
}
