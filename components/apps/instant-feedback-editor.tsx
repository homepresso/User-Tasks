"use client"

import { createContext, useContext } from "react"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import { backgroundBlocked, runsInBackground, suggestTargets, type OptimisticConfig, type RunMode } from "@/lib/apps/optimistic"

/**
 * The builder's "Instant feedback" section of a start_workflow button / row
 * action (lib/apps/optimistic.ts): what the page shows at once (insert /
 * update / remove a row of a widget, or set variables), whether the run goes
 * to the background, and the toast shown meanwhile. One change of each kind
 * here; lists of changes are kept as saved (app spec).
 */

export interface PageWidgetsInfo { widgets: ReadonlyArray<{ id: string; type: string; title?: string | null; config?: unknown }>; current: string | null }
export const PageWidgetsContext = createContext<PageWidgetsInfo>({ widgets: [], current: null })

export interface InstantFeedbackValue {
  optimistic?: OptimisticConfig | null
  run?: RunMode | null
  wait?: boolean | null
  pending_message?: string | null
  on_result?: ReadonlyArray<{ reveal?: unknown; open_page?: unknown; confirm?: unknown; rerun_inputs?: unknown }> | null
}

type Kind = "none" | "insert" | "update" | "remove"
const first = <T,>(v: T | T[] | undefined | null): T | null => (v === undefined || v === null ? null : Array.isArray(v) ? v[0] ?? null : v)
const lines = (m: Record<string, string> | undefined) => Object.entries(m ?? {}).map(([k, v]) => `${k}=${v}`).join("\n")
const parse = (t: string) => Object.fromEntries(t.split("\n").map((l) => { const at = l.indexOf("="); return at > 0 ? [l.slice(0, at).trim(), l.slice(at + 1).trim()] : null }).filter((x): x is [string, string] => !!x && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(x[0])))

export function InstantFeedbackEditor({ value, onChange, row = false }: { value: InstantFeedbackValue; onChange: (patch: Partial<Omit<InstantFeedbackValue, "on_result">>) => void; /** A row action: keys default to {{row._id}}. */ row?: boolean }) {
  const { widgets, current } = useContext(PageWidgetsContext)
  const o = value.optimistic ?? {}
  const ins = first(o.insert), upd = first(o.update), rem = first(o.remove)
  const kind: Kind = upd ? "update" : rem ? "remove" : ins ? "insert" : "none"
  const targets = suggestTargets(widgets, { widget: row ? current : null })
  const options = (targets.length ? targets : widgets.map((w) => ({ id: w.id, type: w.type }))).map((w) => ({ value: w.id, label: `${widgets.find((x) => x.id === w.id)?.title || w.id} (${w.type.replace(/_/g, " ")})` }))
  const defaultWidget = (row && current) || targets[0]?.id || widgets[0]?.id || ""
  const defaultKey = row ? "{{row._id}}" : "{{filter.id}}"
  const put = (next: OptimisticConfig) => {
    const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as OptimisticConfig
    onChange({ optimistic: Object.keys(clean).length ? clean : null })
  }
  const setKind = (k: Kind) => {
    const widget = ins?.widget ?? upd?.widget ?? rem?.widget ?? defaultWidget
    const key = upd?.key ?? rem?.key ?? defaultKey
    const base: OptimisticConfig = { ...(o.vars ? { vars: o.vars } : {}) }
    if (k === "insert") base.insert = { widget, row: ins?.row ?? {} }
    if (k === "update") base.update = { widget, key, set: upd?.set ?? {} }
    if (k === "remove") base.remove = { widget, key }
    put(base)
  }
  const background = runsInBackground(value)
  const blocked = backgroundBlocked(value)
  const widgetOf = ins?.widget ?? upd?.widget ?? rem?.widget ?? ""
  const setWidget = (w: string) => put({ ...o, ...(ins ? { insert: { ...ins, widget: w } } : {}), ...(upd ? { update: { ...upd, widget: w } } : {}), ...(rem ? { remove: { ...rem, widget: w } } : {}) })
  return (
    <fieldset className="space-y-1.5 rounded-md border border-border p-2" data-instant-feedback>
      <legend className="px-1 text-xs font-medium text-fg">Instant feedback</legend>
      <Select size="sm" aria-label="Show at once" value={kind} onChange={(e) => setKind(e.target.value as Kind)}
        options={[
          { value: "none", label: "Show nothing at once (refresh when done)" },
          { value: "insert", label: "Add a row at once (new …)" },
          { value: "update", label: "Change the row at once (status, values)" },
          { value: "remove", label: "Remove the row at once (resolved, deleted)" },
        ]} />
      {kind === "none" && targets.length > 0 && (
        <Button size="sm" variant="ghost" onClick={() => setKind(row ? "update" : "insert")} data-instant-suggest>
          Suggest: {row ? "change the clicked row" : `add the new row to ${targets[0].id}`}
        </Button>
      )}
      {kind !== "none" && (
        <>
          <Select size="sm" aria-label="In the widget" value={widgetOf} onChange={(e) => setWidget(e.target.value)} options={options.length ? options : [{ value: widgetOf, label: widgetOf || "No widgets" }]} />
          {(kind === "update" || kind === "remove") && (
            <Input size="sm" aria-label="Row key" className="font-mono text-xs" value={(upd ?? rem)?.key ?? ""} placeholder={defaultKey}
              onChange={(e) => put(kind === "update" ? { ...o, update: { ...upd!, key: e.target.value || defaultKey } } : { ...o, remove: { ...rem!, key: e.target.value || defaultKey } })} />
          )}
          {kind === "insert" && (
            <Textarea rows={3} aria-label="New row values" className="font-mono text-xs" placeholder={"title={{prompt.title}}\nstatus=open"} value={lines(ins?.row)}
              onChange={(e) => put({ ...o, insert: { ...ins!, row: parse(e.target.value) } })} />
          )}
          {kind === "update" && (
            <Textarea rows={2} aria-label="New values" className="font-mono text-xs" placeholder={"status=banned"} value={lines(upd?.set)}
              onChange={(e) => put({ ...o, update: { ...upd!, set: parse(e.target.value) } })} />
          )}
        </>
      )}
      <Textarea rows={1} aria-label="Variables set at once" className="font-mono text-xs" placeholder={"Variables at once (optional), e.g. t_status=resolved"} value={lines(o.vars)}
        onChange={(e) => { const vars = parse(e.target.value); put({ ...o, vars: Object.keys(vars).length ? vars : undefined }) }} />
      <Switch checked={background} onCheckedChange={(v) => onChange({ run: v ? "background" : "wait", ...(v ? { wait: null } : {}) })}
        label="Run in the background (free at once; the outcome shows when the run ends, even on another page)" />
      {blocked && <p className="text-2xs text-warning" role="status">{blocked}</p>}
      <Input size="sm" aria-label="Message while it runs" value={value.pending_message ?? ""} placeholder="Message while it runs (default “Saving…”)" onChange={(e) => onChange({ pending_message: e.target.value || null })} />
      <p className="text-2xs text-fg-muted">Rolled back with the run’s result_message when the run fails or sets result_ok to false. Values: {row ? "{{row.<field>}}, " : ""}{"{{prompt.<field>}}, {{var.x}}, {{sys.user.name}}"}.</p>
    </fieldset>
  )
}
