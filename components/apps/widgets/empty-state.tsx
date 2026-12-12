"use client"

import { useState, type ReactNode } from "react"
import { Inbox, Search } from "lucide-react"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Tooltip } from "@/components/ui/tooltip"
import { EMPTY_ACTION_BUTTON } from "@/lib/apps/button-rules"
import type { ActionButton, EmptyState } from "@/lib/apps/schema"
import { cn } from "@/lib/utils"
import { AppIconGlyph } from "../app-icon"
import { buttonStyle } from "./action-buttons"
import { Empty, useAppDispatch, type WidgetContext } from "./kit"

/** Is a page filter set (any non-empty value)? */
export function filtersActive(filters: Record<string, unknown>): boolean {
  return Object.values(filters).some((v) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length))
}

/**
 * What a data widget shows with no rows. Without a configured `empty` it is
 * the built-in message (`fallback`, exactly as before); with one: its icon,
 * title, text — filtered_text while a filter or the search is set — and one
 * button, dispatched like a Buttons widget button (index EMPTY_ACTION_BUTTON,
 * so a workflow start with inputs / prompt runs its derived page rule and page
 * rules can react to it). The server already dropped a button this viewer may
 * not see or use (lib/apps/governance.ts presentLayout).
 */
export function WidgetEmpty({ empty, fallback, filtered, icon, context, widgetId }: {
  empty: EmptyState | null | undefined
  fallback: string
  filtered: boolean
  icon?: ReactNode
  context: WidgetContext
  widgetId?: string
}) {
  if (!empty || (!empty.title && !empty.text && !empty.filtered_text && !empty.icon && !empty.action)) return <Empty text={fallback} icon={icon} />
  return <ConfiguredEmpty empty={empty} fallback={fallback} filtered={filtered} context={context} widgetId={widgetId} />
}

function ConfiguredEmpty({ empty, fallback, filtered, context, widgetId }: { empty: EmptyState; fallback: string; filtered: boolean; context: WidgetContext; widgetId?: string }) {
  const dispatch = useAppDispatch(context)
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const text = (filtered ? empty.filtered_text || empty.text : empty.text) || (empty.title ? null : fallback)
  const b = empty.action as (ActionButton & { hidden_now?: boolean }) | null | undefined
  const shown = b && !b.hidden_now ? b : null
  const press = async () => {
    if (!shown || shown.disabled_reason) return
    setNote(null)
    const r = await dispatch({ type: "button_click", widget: widgetId ?? "", index: EMPTY_ACTION_BUTTON, label: shown.label, action: shown.action, mode: shown.open_mode ?? null })
    if (r.note) setNote(r.note)
  }
  const button = shown && (
    <button type="button" onClick={() => (shown.confirm ? setConfirming(true) : void press())} aria-disabled={shown.disabled_reason ? true : undefined}
      style={buttonStyle(shown)}
      className={cn("app-action-btn inline-flex h-9 items-center justify-center gap-2 rounded-[var(--app-radius-control,6px)] border px-3 text-ui font-medium transition-[filter] hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)] focus-visible:ring-offset-2",
        shown.disabled_reason && "cursor-not-allowed opacity-50")}
      data-empty-action={shown.action.kind}>
      {shown.icon && <AppIconGlyph name={shown.icon} className="size-4" />}
      <span>{shown.label}</span>
    </button>
  )
  return (
    <div className="flex h-full min-h-24 flex-col items-center justify-center gap-2 px-3 py-4 text-center" data-widget-empty data-empty-configured>
      <span className="app-state-icon inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-subtle text-fg-subtle [&_svg]:size-5" aria-hidden>
        {empty.icon ? <AppIconGlyph name={empty.icon} /> : filtered ? <Search /> : <Inbox />}
      </span>
      {empty.title && <p className="text-sm font-semibold text-fg">{empty.title}</p>}
      {text && <p className="max-w-prose text-ui text-fg-muted">{text}</p>}
      {button && (shown!.disabled_reason ? <Tooltip content={shown!.disabled_reason}>{button}</Tooltip> : button)}
      {note && <p role="status" className="text-xs text-fg-muted">{note}</p>}
      {shown?.confirm && (
        <ConfirmDialog open={confirming} onOpenChange={setConfirming} title={shown.confirm.title} description={shown.confirm.message ?? ""} confirmLabel={shown.label}
          onConfirm={() => { setConfirming(false); void press() }} />
      )}
    </div>
  )
}
