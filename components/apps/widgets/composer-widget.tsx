"use client"

import { useEffect, useMemo, useRef } from "react"
import { Eraser, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AppWidget, WidgetConfig } from "@/lib/apps/schema"
import { HTML_PREVIEW_SANDBOX, htmlPreviewDoc } from "@/lib/apps/html-preview"
import { cn } from "@/lib/utils"
import { useAppRuntime } from "../runtime"
import { InputWidget } from "./input-widget"
import { AppIconGlyph } from "../app-icon"
import { Empty, WidgetError, WidgetSkeleton, useWidgetData, type WidgetContext } from "./kit"

/**
 * The Composer widget: draft fields (Input-widget controls bound to page / app
 * variables) beside a live preview read from an API reference with the
 * draft's values. The preview re-reads when a field is committed (leaving it,
 * Enter, a choice) — so typing doesn't call the API on every key. Starters
 * fill the fields; with persist the draft is kept for the browser session
 * and Clear empties it. Sending is a Buttons widget using {{var.<name>}}.
 */

type Preview = { kind: "html" | "text" | "push" | "sms"; html: string | null; text: string | null; subject: string | null; title: string | null; body: string | null }
type ComposerData = { type: "composer"; preview: Preview | null; name: string | null; cached: boolean; reason?: string }

const text = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))

/** The draft's values as sent to the preview read: var.<name> → text (bounded). */
export function draftValues(fields: ReadonlyArray<{ variable: string | null }>, vars: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of fields) if (f.variable && vars?.[f.variable] !== undefined && vars[f.variable] !== null) out[`var.${f.variable}`] = text(vars[f.variable]).slice(0, 20_000)
  return out
}

const plain = (v: unknown) => text(v).replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n").trim()

/** A preview straight from the draft (no reference): the named variables as plain text. Null when the preview reads a reference or names nothing. */
export function draftPreview(p: NonNullable<WidgetConfig<"composer">["preview"]>, vars: Record<string, unknown> | undefined): Preview | null {
  if (p.reference_id || !(p.title_from || p.body_from || p.text_from || p.subject_from)) return null
  const v = (name: string | null | undefined, max: number) => (name && vars?.[name] !== undefined && vars[name] !== null ? plain(vars[name]).slice(0, max) || null : null)
  return { kind: p.kind ?? "text", html: null, text: v(p.text_from, 20_000), subject: v(p.subject_from, 500), title: v(p.title_from, 300), body: v(p.body_from, 4000) }
}

export function ComposerWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"composer">
  const runtime = useAppRuntime()
  const vars = runtime?.scope.var as Record<string, unknown> | undefined
  const draft = useMemo(() => draftValues(c.fields, vars), [c.fields, vars])
  // Without a reference the preview is drawn here from the draft (no read).
  const local = c.preview ? draftPreview(c.preview, vars) : null
  const fromDraft = !!c.preview && !c.preview.reference_id && !!(c.preview.title_from || c.preview.body_from || c.preview.text_from || c.preview.subject_from)
  const query = useWidgetData(widget, context, c.preview && !fromDraft ? { draft } : undefined)
  const storageKey = `composer:${context.app}:${context.page}:${widget.id}`

  // persist: restore the draft once per page view, then keep it as it changes.
  const restored = useRef(false)
  useEffect(() => {
    if (!c.persist || !runtime || restored.current || typeof window === "undefined") return
    restored.current = true
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "{}") as Record<string, unknown>
      for (const f of c.fields) if (f.variable && saved[f.variable] !== undefined) runtime.setVariable(f.variable, saved[f.variable])
    } catch { /* storage unavailable */ }
  }, [c.persist, c.fields, runtime, storageKey])
  const draftKey = JSON.stringify(draft)
  useEffect(() => {
    if (!c.persist || !restored.current || typeof window === "undefined") return
    try { window.sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(Object.entries(draft).map(([k, v]) => [k.slice(4), v])))) } catch { /* storage full */ }
  }, [c.persist, draftKey, storageKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const setAll = (values: Record<string, unknown>) => { for (const [k, v] of Object.entries(values)) runtime?.setVariable(k, v) }
  const clear = () => {
    setAll(Object.fromEntries(c.fields.filter((f) => f.variable).map((f) => [f.variable!, null])))
    try { window.sessionStorage.removeItem(storageKey) } catch { /* ignore */ }
  }
  if (!c.fields.length) return <Empty text="Add the draft's fields in the widget settings." />
  const fields = (
    <div className="grid grid-cols-2 gap-3" data-composer-fields>
      {c.fields.map((f, i) => (
        <div key={`${f.variable ?? "f"}-${i}`} className={f.width === "half" ? "col-span-2 sm:col-span-1" : "col-span-2"}>
          <InputWidget widget={{ id: `${widget.id}-f${i}`, type: "input", w: 6, h: 2, title: null, config: f } as AppWidget} context={context} />
        </div>
      ))}
    </div>
  )
  const data = query.data as ComposerData | undefined
  const preview = !c.preview ? null : (
    <section className="flex min-h-48 flex-col gap-2 rounded-lg border border-border bg-subtle/40 p-3" aria-label={c.preview.label || "Preview"} data-composer-preview={c.preview.kind}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{c.preview.label || "Preview"}</h4>
        {!fromDraft && <Button size="sm" variant="ghost" leadingIcon={<RefreshCw />} onClick={() => void query.refetch()} disabled={query.isFetching}>{query.isFetching ? "Updating…" : "Refresh"}</Button>}
      </div>
      {fromDraft ? <PreviewBody data={{ type: "composer", preview: local, name: null, cached: false, reason: "Fill in the draft to see the preview." }} appName={c.preview.app_name} icon={c.preview.icon} />
        : query.isPending ? <WidgetSkeleton type="list" /> : query.error ? <WidgetError error={query.error} retry={() => void query.refetch()} /> : <PreviewBody data={data} />}
    </section>
  )
  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-widget-composer>
      {(c.starters?.length || c.persist) ? (
        <div className="flex flex-wrap items-center gap-1.5" data-composer-starters>
          {c.starters?.length ? <span className="text-xs text-fg-muted">{c.starters_label || "Start from"}</span> : null}
          {c.starters?.map((s, i) => <Button key={i} size="sm" variant="secondary" onClick={() => { setAll(s.values); for (const [f, v] of Object.entries(s.filters ?? {})) context.setFilter?.(f, v) }} data-composer-starter={i}>{s.label}</Button>)}
          <Button size="sm" variant="ghost" className="ml-auto" leadingIcon={<Eraser />} onClick={clear} data-composer-clear>Clear</Button>
        </div>
      ) : null}
      <div className={cn("grid min-h-0 flex-1 gap-4", c.layout === "side" && c.preview ? "lg:grid-cols-2" : "grid-cols-1")}>
        <div className="min-w-0 overflow-y-auto">{fields}</div>
        {preview}
      </div>
    </div>
  )
}

/** The preview as its kind draws it: a sandboxed email frame, text, a phone push card or an SMS bubble. */
export function PreviewBody({ data, appName, icon }: { data: ComposerData | undefined; appName?: string | null; icon?: string | null }) {
  const p = data?.preview
  if (!p) return <p className="text-sm text-fg-muted">{data?.reason ?? "Fill in the draft to see the preview."}</p>
  if (p.kind === "push") return (
    <div className="mx-auto w-full max-w-xs rounded-2xl bg-panel p-3 shadow-md ring-1 ring-border" data-preview-push>
      <p className="flex items-center gap-1 text-2xs uppercase tracking-wide text-fg-subtle">{icon && <AppIconGlyph name={icon} className="size-3" />}{appName ? `${appName} · now` : "Notification · now"}</p>
      <p className="mt-1 truncate text-sm font-semibold text-fg">{p.title || "Title"}</p>
      <p className="mt-0.5 line-clamp-4 whitespace-pre-line text-sm text-fg-muted">{p.body || p.text || "Message"}</p>
    </div>
  )
  if (p.kind === "sms") return (
    <div className="flex justify-start" data-preview-sms>
      <p className="max-w-[85%] whitespace-pre-line rounded-2xl rounded-bl-sm bg-panel px-3 py-2 text-sm text-fg ring-1 ring-border">{p.body || p.text || "Message"}</p>
    </div>
  )
  if (p.kind === "text") return <div className="space-y-1" data-preview-text>{p.subject && <p className="text-sm font-semibold text-fg">{p.subject}</p>}<pre className="whitespace-pre-wrap break-words font-sans text-sm text-fg">{p.text ?? p.body ?? ""}</pre></div>
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1" data-preview-html>
      {p.subject && <p className="text-sm text-fg"><span className="text-fg-muted">Subject: </span><span className="font-medium">{p.subject}</span></p>}
      {p.html
        ? <iframe title="Email preview" sandbox={HTML_PREVIEW_SANDBOX} srcDoc={htmlPreviewDoc(p.html)} referrerPolicy="no-referrer" className="min-h-72 w-full flex-1 rounded-md border border-border" style={{ backgroundColor: "#fff" }} />
        : <pre className="whitespace-pre-wrap text-sm text-fg">{p.text ?? ""}</pre>}
    </div>
  )
}
