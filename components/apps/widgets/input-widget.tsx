"use client"

import { useState } from "react"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { AddressAutocomplete } from "@/components/address/address-autocomplete"
import type { AppWidget, WidgetConfig } from "@/lib/apps/schema"
import { useAppRuntime } from "../runtime"
import { Empty, type WidgetContext } from "./kit"
import { ReferencePicker } from "../prompt-dialog"
import { RichTextField } from "@/components/forms/rich-text-field"
import { richTextAllow, richTextToMarkdown, sanitizeRichText } from "@/lib/forms/rich-text"

/**
 * The Input widget (R1 controls): a text, long text, number, date, choice
 * or yes / no input bound to a page or app variable. Typing sets the
 * variable when the person leaves the field or presses Enter (choices, dates
 * and switches at once), which raises "variable changed" for rules; rules
 * fill it with "Set a control's value" (it shows the variable) and read it
 * with "Read a control's value" or {{var.<name>}}. Values are browser data:
 * server actions only take them through their template slots.
 */

const asText = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))

export function InputWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"input">
  const runtime = useAppRuntime()
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const name = c.variable
  if (!name) return <Empty text="Choose the variable this input sets (widget settings)." />
  const current = (runtime?.scope.var as Record<string, unknown> | undefined)?.[name]
  const shown = draft ?? asText(current)
  const commit = (v: unknown) => {
    setDraft(null)
    if (!runtime) return
    setError(runtime.setVariable(name, v === "" ? null : v))
  }
  // max_length (text / textarea): a counter near the limit; longer text is not set.
  const count = [...shown].length
  const over = !!c.max_length && count > c.max_length
  const commitLimited = (v: string) => { if (c.max_length && [...v].length > c.max_length) { setError(`At most ${c.max_length.toLocaleString("en-US")} characters`); return } commit(v) }
  const counter = c.max_length && (c.kind === "text" || c.kind === "textarea") && (c.show_counter || count >= c.max_length * 0.8)
    ? <span className={over ? "num text-2xs font-medium text-danger" : count >= c.max_length * 0.8 ? "num text-2xs text-warning" : "num text-2xs text-fg-muted"} aria-live="polite" data-input-counter>{count.toLocaleString("en-US")} / {c.max_length.toLocaleString("en-US")}</span>
    : null
  const id = `app-input-${widget.id}`
  const label = c.label?.trim() || widget.title?.trim() || name
  const common = { id, "aria-describedby": c.help || error ? `${id}-help` : undefined, "aria-invalid": error ? true : undefined, disabled: !runtime, "data-app-input": name } as const
  let control
  switch (c.kind) {
    case "textarea":
      control = <Textarea {...common} rows={3} value={shown} placeholder={c.placeholder ?? undefined} maxLength={Math.max(2000, (c.max_length ?? 0) + 1)} onChange={(e) => setDraft(e.target.value)} onBlur={() => { if (draft !== null) commitLimited(draft) }} />
      break
    case "rich_text":
      // The variable is set when focus leaves the editor (not on every key: rules on "variable changed" run once).
      control = (
        <div onBlur={(e) => { if (draft !== null && !e.currentTarget.contains(e.relatedTarget as Node | null)) commit(c.output === "markdown" ? richTextToMarkdown(draft, c.markdown ?? {}) : sanitizeRichText(draft, richTextAllow(c))) }}>
          <RichTextField id={id} value={draft ?? (c.output === "markdown" ? sanitizeRichText(asText(current), richTextAllow(c)) : asText(current))} placeholder={c.placeholder ?? undefined} config={{ max_length: c.max_length, toolbar: c.toolbar ?? "basic", ...(c.colors?.length ? { colors: c.colors } : {}), ...(c.tables ? { tables: true } : {}) }} tokens={c.tokens} disabled={!runtime}
            onChange={(h) => setDraft(h)} />
        </div>
      )
      break
    case "reference":
      control = c.options_reference?.reference_id
        ? <ReferencePicker id={id} field={{ name, label, kind: "reference", multiple: c.multiple, placeholder: c.placeholder, options_reference: c.options_reference } as never} value={shown} set={(v) => commit(v)} source={{ app: context.app, page: context.page, filters: context.filters as Record<string, unknown> }} />
        : <p className="text-xs text-fg-muted">Choose the picker’s API reference (widget settings).</p>
      break
    case "date":
      control = <Input {...common} size="sm" type="date" value={shown.slice(0, 10)} onChange={(e) => commit(e.target.value)} />
      break
    case "select":
      control = <Select {...common} size="sm" value={shown} onChange={(e) => commit(e.target.value)} options={[{ value: "", label: c.placeholder || "Choose…" }, ...c.options.map((o) => ({ value: o.value, label: o.label || o.value }))]} />
      break
    case "address": {
      const sys = runtime?.scope.sys
      const objectVar = `${name}_address`
      control = <AddressAutocomplete id={id} label={label} value={shown} placeholder={c.placeholder ?? undefined} disabled={!runtime} describedBy={common["aria-describedby"]}
        target={sys?.app.id && sys.page.id ? { kind: "session", body: { app: sys.app.id, page: sys.page.id, field_key: name } } : { kind: "none", reason: "Address suggestions appear in the running app" }}
        onChange={(text) => setDraft(text)}
        onBlur={() => { if (draft !== null) commit(draft) }}
        onPick={(address) => {
          if (!runtime) return
          if (address) { setDraft(null); setError(runtime.setVariable(name, address.formatted)) }
          // The picked address into `<variable>_address` when that variable is declared (an error there is ignored).
          runtime.setVariable(objectVar, address)
        }}
        data-testid={`app-input-address-${name}`} />
      break
    }
    case "toggle":
      return (
        <div className="flex h-full flex-col justify-center gap-0.5" data-widget-input={c.kind}>
          <Switch checked={current === true || current === "true"} onCheckedChange={(v) => commit(v)} label={label} disabled={!runtime} data-app-input={name} />
          {(c.help || error) && <p id={`${id}-help`} className={error ? "text-2xs text-danger" : "text-2xs text-fg-muted"} role={error ? "alert" : undefined}>{error ?? c.help}</p>}
        </div>
      )
    default:
      control = <Input {...common} size="sm" type={c.kind === "number" ? "number" : "text"} inputMode={c.kind === "number" ? "decimal" : undefined} value={shown} placeholder={c.placeholder ?? undefined} maxLength={Math.max(2000, (c.max_length ?? 0) + 1)}
        onChange={(e) => setDraft(e.target.value)} onBlur={() => { if (draft !== null) commitLimited(draft) }}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitLimited(draft ?? shown) } if (e.key === "Escape") setDraft(null) }} />
  }
  return (
    <div className="flex h-full flex-col justify-center gap-1" data-widget-input={c.kind}>
      <div className="flex items-baseline justify-between gap-2"><label htmlFor={id} className="text-xs font-medium text-fg">{label}</label>{counter}</div>
      {control}
      {(c.help || error) && <p id={`${id}-help`} className={error ? "text-2xs text-danger" : "text-2xs text-fg-muted"} role={error ? "alert" : undefined}>{error ?? c.help}</p>}
    </div>
  )
}
