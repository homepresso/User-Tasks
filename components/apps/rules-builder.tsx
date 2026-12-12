"use client"

import { ColumnPicker, LevelPicker } from '@/components/integrations/column-picker'
import { columnNameFor as sharedColumnNameFor, levelFields } from '@/lib/data-sources/result-table'
import { INSTANCE_ACTIONS, INSTANCE_ACTION_LABELS, INSTANCE_DATASETS } from "@/lib/instance-admin/schema"

import { useMemo, useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { AlertTriangle, ArrowDown, ArrowUp, Bug, Play, Plus, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { VariableInput } from "@/components/automations/variable-input"
import { GroupEditor } from "@/components/forms/designer/data-table-properties"
import { serverQuery } from "@/lib/server-read"
import { testAppRuleActionAction, updateApp } from "@/app/actions/apps"
import { inferSchema, trimSample, valueAtPath } from "@/lib/response-schema"
import { resultPathOptions } from "@/lib/forms/reference-results"
import type { DataTableConditionGroup } from "@/lib/forms/data-table"
import {
  ACTION_GROUPS, ACTION_LABELS, MAX_OUTPUT_COLUMNS, ON_ERROR, READABLE_CONTROLS, RESULT_ACTIONS, SETTABLE_CONTROLS, RULE_TRIGGERS, SERVER_ACTIONS, TRIGGER_LABELS, TRIGGER_PAYLOAD, describeTrigger, inferVariableType, mapRuleOutput, newRuleId, outputOf, renameVariableInRules, ruleProblems, setActionOutput,
  type AppRule, type DebugEntry, type LeafAction, type RuleAction, type RuleActionType, type RuleEvent, type RuleOutput, type RuleTrigger,
} from "@/lib/apps/rules"
import { VAR_NAME_RE, VAR_TYPES, VAR_TYPE_LABELS, type ParamDecl, type VariableDecl, type VarType } from "@/lib/apps/variables"
import type { ParamMap, ValueSource } from "@/lib/apps/params"
import type { AppDetail, AppWidget, OpenMode, PageFilter } from "@/lib/apps/schema"
import { catalogEntry, widgetsRaising } from "@/lib/apps/widgets"
import { CLICK_DATA, NAMED_ONLY } from "@/lib/apps/widget-events"
import { cn } from "@/lib/utils"
import { ObjectPicker } from "./object-picker"
import { WorkflowTaskActionEditor } from "@/components/workflows/workflow-task-action-editor"
import { newTaskActionConfig } from "@/lib/tasks/task-action-config"
import { ConditionRows } from "./condition-rows"
import { FormParamsEditor, OpenModeEditor } from "./widget-settings"
import { AppDeclsProvider, ParamRows, ValueSourceEditor, scopePlaceholders, useAppDecls, type AppDecls } from "./value-source"
import { BUTTON_RULE_PREFIX } from "@/lib/apps/button-rules"
import { derivedRulesOf, moveButtonToRules, pageButtons, widgetName } from "@/lib/apps/button-rule-links"
import { RuleSentence } from "./rule-sentence"
import { DERIVED_KEY, DerivedRuleView, RulesList } from "./rules-list"

/**
 * The builder's Variables and Rules dialogs (lib/apps/variables.ts,
 * lib/apps/rules.ts): parameters and variables of the page (saved with the
 * page) and of the app (saved at once); rules as "When … If … Then …" —
 * the form rules' condition builder and template inputs — with validation,
 * and a debug panel: the last events, evaluated conditions and action
 * results of the live preview, plus "Run with a sample event".
 */

/* ── Variables & parameters ─────────────────────────────────────────── */

function DeclList<T extends ParamDecl | VariableDecl>({ kind, list, onChange, page, onRename }: { kind: "param" | "variable"; list: T[]; onChange: (l: T[]) => void; page: boolean; onRename?: (from: string, to: string) => void }) {
  const set = (i: number, patch: Partial<T>) => onChange(list.map((d, j) => (j === i ? { ...d, ...patch } : d)))
  const add = () => {
    let n = list.length + 1
    while (list.some((d) => d.name === `${kind === "param" ? "param" : "var"}${n}`)) n++
    const base = { name: `${kind === "param" ? "param" : "var"}${n}`, type: "text" as VarType, default: null }
    onChange([...list, (kind === "param" ? { ...base, required: false } : { ...base, url: false }) as unknown as T])
  }
  return (
    <div className="space-y-1.5" data-decl-list={kind}>
      {list.map((d, i) => (
        <div key={i} className="grid grid-cols-[1fr_7rem_1fr_auto_auto] items-center gap-1.5" data-decl-row={d.name}>
          <Input size="sm" aria-label="Name" value={d.name} onChange={(e) => { const name = e.target.value.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40); onRename?.(d.name, name); set(i, { name } as Partial<T>) }} />
          <Select size="sm" aria-label="Type" value={d.type} onChange={(e) => set(i, { type: e.target.value as VarType } as Partial<T>)} options={VAR_TYPES.map((t) => ({ value: t, label: VAR_TYPE_LABELS[t] }))} />
          <Input size="sm" aria-label="Default" placeholder="Default (or {{sys.user.id}})" value={d.default === null || d.default === undefined ? "" : typeof d.default === "object" ? JSON.stringify(d.default) : String(d.default)}
            onChange={(e) => set(i, { default: e.target.value === "" ? null : e.target.value } as Partial<T>)} />
          {kind === "param"
            ? <Switch checked={(d as ParamDecl).required} onCheckedChange={(v) => set(i, { required: v } as unknown as Partial<T>)} label="Required" />
            : page ? <Switch checked={(d as VariableDecl).url} onCheckedChange={(v) => set(i, { url: v } as unknown as Partial<T>)} label="In URL" /> : <span />}
          <IconButton size="sm" label={`Remove ${d.name}`} icon={<Trash2 />} onClick={() => onChange(list.filter((_, j) => j !== i))} />
        </div>
      ))}
      {!list.length && <p className="text-xs text-fg-muted">None yet.</p>}
      <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={add} data-add-decl={kind}>{kind === "param" ? "Add parameter" : "Add variable"}</Button>
    </div>
  )
}

/**
 * Track renames of declarations while the dialog is open: original name →
 * current name (a chain of keystrokes "v" → "va" → "var" stays one rename).
 */
export function trackRename(renames: Record<string, string>, originals: readonly string[], from: string, to: string): Record<string, string> {
  const orig = Object.keys(renames).find((k) => renames[k] === from) ?? (originals.includes(from) ? from : null)
  if (!orig) return renames
  return { ...renames, [orig]: to }
}

/** The renames to apply to rules: still declared under the new name, and an actual change. */
export function effectiveRenames(renames: Record<string, string>, final: ReadonlyArray<{ name: string }>): Array<[string, string]> {
  const names = new Set(final.map((d) => d.name))
  return Object.entries(renames).filter(([from, to]) => from !== to && VAR_NAME_RE.test(to) && names.has(to))
}

/** Rules with every rename applied (two steps through temporary names, so swaps work). */
export function applyRenames<T extends AppRule>(rules: readonly T[], renames: ReadonlyArray<[string, string]>): T[] {
  let out = [...rules]
  renames.forEach(([from], i) => { out = renameVariableInRules(out, from, `__rename_${i}`) })
  renames.forEach(([, to], i) => { out = renameVariableInRules(out, `__rename_${i}`, to) })
  return out
}

export function VariablesDialog({ open, onOpenChange, params, variables, onChange, app, onAppSaved }: {
  open: boolean; onOpenChange: (o: boolean) => void
  params: ParamDecl[]; variables: VariableDecl[]
  /** `renames`: page and app variables renamed (old → new), for the page's own rules. */
  onChange: (p: ParamDecl[], v: VariableDecl[], renames: Array<[string, string]>) => void
  app: AppDetail; onAppSaved: () => void
}) {
  const [scope, setScope] = useState<"page" | "app">("page")
  const [p, setP] = useState(params)
  const [v, setV] = useState(variables)
  const [ap, setAp] = useState(app.params ?? [])
  const [av, setAv] = useState(app.variables ?? [])
  const [pageRenames, setPageRenames] = useState<Record<string, string>>({})
  const [appRenames, setAppRenames] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Start from the current declarations each time the dialog opens (adjusted while rendering).
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) { setWasOpen(open); if (open) { setP(params); setV(variables); setAp(app.params ?? []); setAv(app.variables ?? []); setPageRenames({}); setAppRenames({}); setError(null) } }
  const apply = async () => {
    setError(null)
    // A renamed variable is renamed in the rules that use it too (B5).
    const appRen = effectiveRenames(appRenames, av)
    const pageRen = effectiveRenames(pageRenames, v)
    const appRules = appRen.length ? applyRenames(app.rules ?? [], appRen) : null
    if (JSON.stringify(ap) !== JSON.stringify(app.params ?? []) || JSON.stringify(av) !== JSON.stringify(app.variables ?? []) || appRules) {
      setBusy(true)
      const r = await updateApp(app.id, { params: ap, variables: av, ...(appRules ? { rules: appRules } : {}) })
      setBusy(false)
      if (!r.ok) { setError(r.error); return }
      onAppSaved()
    }
    onChange(p, v, [...pageRen, ...appRen])
    onOpenChange(false)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" title="Parameters and variables" description="Parameters come in from the URL (?p.name=…), from whatever opens the page (a button, menu entry or rule) or from the embed URL. Variables hold values while the app is open; rules and widgets set them. Use them anywhere as {{param.name}} / {{var.name}}, with system values like {{sys.user.name}} and {{sys.today}}.">
        <DialogBody className="space-y-3">
          <div role="tablist" className="flex gap-1">
            {(["page", "app"] as const).map((s) => <Button key={s} role="tab" aria-selected={scope === s} size="sm" variant={scope === s ? "primary" : "ghost"} onClick={() => setScope(s)}>{s === "page" ? "This page" : "Whole app"}</Button>)}
          </div>
          <div className="grid items-start gap-x-8 gap-y-3 xl:grid-cols-2">
          <section className="min-w-0 space-y-1.5"><h3 className="text-sm font-semibold text-fg">Parameters</h3>
            {scope === "page" ? <DeclList kind="param" list={p} onChange={setP} page /> : <DeclList kind="param" list={ap} onChange={setAp} page={false} />}
          </section>
          <section className="min-w-0 space-y-1.5"><h3 className="text-sm font-semibold text-fg">Variables</h3>
            {scope === "page"
              ? <DeclList kind="variable" list={v} onChange={setV} page onRename={(from, to) => setPageRenames((r) => trackRename(r, variables.map((d) => d.name), from, to))} />
              : <DeclList kind="variable" list={av} onChange={setAv} page={false} onRename={(from, to) => setAppRenames((r) => trackRename(r, (app.variables ?? []).map((d) => d.name), from, to))} />}
            <p className="text-2xs text-fg-muted">Renaming a variable renames it in the rules that use it (this page’s and the app’s rules).</p>
            <p className="text-2xs text-fg-muted">{scope === "page" ? "Page variables start from their default each visit; “In URL” keeps the value in the address so the view can be shared." : "App variables are kept while the person moves between pages (this browser tab)."}</p>
          </section>
          </div>
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={busy} onClick={() => void apply()} data-apply-variables>Apply</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ── Rules ──────────────────────────────────────────────────────────── */

interface Ctx {
  app: string
  widgets: AppWidget[]
  filters: readonly PageFilter[]
  pages: Array<{ slug: string; title: string; filters?: Array<{ id: string; label: string }> }>
  /** What this scope's rules may use (app rules: the app's declarations only). */
  decls: AppDecls
  tables: Array<{ id: string; name: string; columns: Array<{ key: string; name: string }> }>
  /** Which rules are edited: page rules may create page or app variables, app rules app variables. */
  ruleScope: "page" | "app"
  /** Declare a variable inline; resolves to an error message or null. */
  declare: (scope: "page" | "app", decl: VariableDecl) => Promise<string | null>
  /** Every declared variable name (page and app), so a new one doesn't clash. */
  taken: readonly string[]
  /** The widgets a trigger may name: this page's (app rules too — an app rule's widget matches by id on whichever page is open). */
  triggerWidgets: AppWidget[]
}

/** The "+ New variable…" option of variable pickers. */
const NEW_VARIABLE = "__new_variable__"

/**
 * Create a variable without leaving the Rules dialog (B5): name, type
 * (inferred from what stores into it) and, for page rules, page or app.
 */
function NewVariableForm({ ctx, suggestedType, onCreated, onCancel }: { ctx: Ctx; suggestedType: VarType; onCreated: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState("")
  const [type, setType] = useState<VarType>(suggestedType)
  const [scope, setScope] = useState<"page" | "app">(ctx.ruleScope)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const create = async () => {
    const n = name.trim()
    if (!VAR_NAME_RE.test(n)) { setError("Use letters, numbers and _ (start with a letter or _), up to 40 characters"); return }
    if (ctx.taken.includes(n)) { setError(`“${n}” already exists — choose it from the list`); return }
    setBusy(true)
    const err = await ctx.declare(scope, { name: n, type, default: null, url: false } as VariableDecl)
    setBusy(false)
    if (err) { setError(err); return }
    onCreated(n)
  }
  return (
    <div className="space-y-1 rounded-md border border-primary bg-primary-wash p-2" data-new-variable>
      <div className="grid grid-cols-[1fr_8rem] gap-1">
        <Input size="sm" aria-label="New variable name" placeholder="Variable name, e.g. customer" value={name} autoFocus
          onChange={(e) => setName(e.target.value.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40))}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void create() } if (e.key === "Escape") onCancel() }} />
        <Select size="sm" aria-label="New variable type" value={type} onChange={(e) => setType(e.target.value as VarType)} options={VAR_TYPES.map((t) => ({ value: t, label: VAR_TYPE_LABELS[t] }))} />
      </div>
      {ctx.ruleScope === "page"
        ? <Select size="sm" aria-label="Where the variable lives" value={scope} onChange={(e) => setScope(e.target.value as "page" | "app")} options={[{ value: "page", label: "This page (resets each visit)" }, { value: "app", label: "Whole app (kept between pages)" }]} />
        : <p className="text-2xs text-fg-muted">App rules use app variables (kept between pages).</p>}
      {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
      <div className="flex gap-1">
        <Button size="sm" loading={busy} onClick={() => void create()} data-create-variable>Create variable</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

/** The widgets a trigger can name: the catalogue's events (F6 — only widgets that really raise it). */
export function widgetTypesFor(trigger: RuleTrigger): string[] | undefined {
  const types = widgetsRaising(trigger)
  return types.length ? types : undefined
}

/** What a widget's click carries besides value / row / card (lib/apps/widget-events.ts CLICK_DATA). */
const clickData = (type: string | undefined) => (type ? CLICK_DATA[type] ?? [] : [])

/** Event keys a form parameter can take from the rule's trigger: the clicked row's columns (grids / tables / lists), the click's own data, value and label (F6). */
export function eventKeysFor(trigger: AppRule["when"] | undefined, widgets: readonly AppWidget[]): string[] {
  const base = ["id", "row.id", "card.id", "value", "label"]
  if (!trigger) return base
  const w = trigger.widget ? widgets.find((x) => x.id === trigger.widget) : undefined
  const cols = w && (w.type === "data_grid" || w.type === "table_view") ? (((w.config as { columns?: string[] }).columns) ?? []).map((c) => `row.${c}`) : []
  // Card clicks: the card's outputs and template keys (lib/apps/card-click.ts).
  const tpl = w && (w.type === "card_view" || w.type === "kanban") ? (w.config as { template?: { title?: string; subtitle?: string | null; badge?: string | null; fields?: Array<{ key: string }> } | null }).template : null
  const card = tpl ? ["card.key", "card.title", "card.subtitle", "card.badge", ...[tpl.title, tpl.subtitle, tpl.badge, ...(tpl.fields ?? []).map((f) => f.key)].filter((k): k is string => !!k).map((k) => `card.${k}`)] : []
  return [...new Set([...base, ...clickData(w?.type), ...cols, ...card])].slice(0, 60)
}

/**
 * The {{event.*}} tokens a trigger's chosen widget adds to the token picker:
 * a card view / Kanban card's outputs and template keys, and — for a data
 * table source — every column as event.card.<column> / event.row.<column>;
 * a grid / table's columns as event.row.<column> (lib/apps/card-click.ts).
 */
export function triggerWidgetTokens(trigger: AppRule["when"] | undefined, widgets: readonly AppWidget[], tables: ReadonlyArray<{ id: string; columns: ReadonlyArray<{ key: string; name: string }> }> = []): Array<{ name: string; group: string; label?: string }> {
  if (!trigger?.widget) return []
  const w = widgets.find((x) => x.id === trigger.widget)
  if (!w) return []
  const c = w.config as { source?: string; table_id?: unknown; columns?: string[]; template?: { title?: string; subtitle?: string | null; description?: string | null; image?: string | null; badge?: string | null; footer?: string | null; fields?: Array<{ key: string; label?: string | null }> } | null }
  const group = `Clicked ${w.title || w.id}`
  const out: Array<{ name: string; group: string; label?: string }> = []
  const cols = typeof c.table_id === "string" && (c.source ?? "table") === "table" ? (tables.find((t) => t.id === c.table_id)?.columns ?? []) : []
  if (trigger.type === "card_click") {
    for (const k of ["id", "key", "title", "subtitle", "description", "image", "badge", "footer"]) out.push({ name: `event.card.${k}`, group, label: `Card ${k}` })
    for (const f of c.template?.fields ?? []) if (f.key) { out.push({ name: `event.card.${f.key}`, group, label: f.label || f.key }); out.push({ name: `event.card.${f.key}_text`, group, label: `${f.label || f.key} (as shown)` }) }
    for (const k of [c.template?.title, c.template?.subtitle, c.template?.description, c.template?.badge, c.template?.footer]) if (k) out.push({ name: `event.card.${k}`, group, label: k })
    for (const col of cols) { out.push({ name: `event.row.${col.key}`, group, label: col.name }) }
  } else if (trigger.type === "row_click" || trigger.type === "row_action") {
    for (const k of c.columns ?? []) out.push({ name: `event.row.${k}`, group, label: k })
    for (const col of cols) out.push({ name: `event.row.${col.key}`, group, label: col.name })
  }
  const seen = new Set<string>()
  return out.filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true))).slice(0, 80)
}

/** The trigger's widget picker: the widgets that raise it, with their titles and ids (app rules: this page's, matched by id on any page). */
export function triggerWidgetOptions(trigger: RuleTrigger, widgets: readonly AppWidget[], scope: "page" | "app" = "page"): Array<{ value: string; label: string }> | null {
  const types = widgetTypesFor(trigger)
  if (!types) return null
  const list = widgets.filter((x) => types.includes(x.type))
  return [
    { value: "", label: scope === "app" ? "Any widget (any page)" : "Any widget" },
    ...list.map((x) => ({ value: x.id, label: `${x.title || catalogEntry(x.type).title} (${x.id})${scope === "app" ? " · this page" : ""}${NAMED_ONLY.has(x.type) ? " — named only" : ""}` })),
  ]
}

const L = ({ children }: { children: ReactNode }) => <span className="block text-2xs font-medium text-fg-muted">{children}</span>

function TemplateInput({ value, onChange, placeholders, placeholder, label }: { value: string; onChange: (v: string) => void; placeholders: Array<{ name: string; group: string; label?: string }>; placeholder?: string; label: string }) {
  return <div aria-label={label} data-template-input={label}><VariableInput value={value} extraVariables={placeholders} placeholder={placeholder ?? "A value, {{var.x}}, {{event.row.id}} or {{= expression }}"} onChange={onChange} /></div>
}

/**
 * Filters to set on the page being opened: the usual way to open a record page
 * (a hidden "user" filter = {{event.row._id}}; the page's widgets read {{filter:user}}).
 * Lists the target page's own filters when known; otherwise any filter id.
 */
function PageFilterValues({ page, value, onChange, placeholders }: { page: { title: string; filters?: Array<{ id: string; label: string }> } | undefined; value: Record<string, string>; onChange: (v: Record<string, string>) => void; placeholders: Array<{ name: string; group: string; label?: string }> }) {
  const keys = page?.filters?.map((f) => ({ value: f.id, label: f.label === f.id ? f.id : `${f.label} (${f.id})` }))
  const none = page?.filters && page.filters.length === 0 && !Object.keys(value).length
  return (
    <div className="space-y-1">
      <L>Filters to set on that page</L>
      {none ? <span className="block text-2xs text-fg-muted">{page!.title} has no page filters. Add one (it can be hidden) for the page to take a value such as a record id.</span>
        : <KeyValues value={value} onChange={onChange} keyLabel="Filter" placeholders={placeholders} keys={keys} />}
    </div>
  )
}

function KeyValues({ value, onChange, keyLabel, placeholders, keys }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void; keyLabel: string; placeholders: Array<{ name: string; group: string; label?: string }>; keys?: Array<{ value: string; label: string }> }) {
  const entries = Object.entries(value)
  const set = (list: Array<[string, string]>) => onChange(Object.fromEntries(list.filter(([k]) => k)))
  return (
    <div className="space-y-1">
      {entries.map(([k, v], i) => (
        <div key={i} className="grid grid-cols-[9rem_1fr_auto] items-start gap-1">
          {keys?.length ? <Select size="sm" aria-label={keyLabel} value={k} onChange={(e) => set(entries.map((x, j) => (j === i ? [e.target.value, x[1]] : x)))} options={[{ value: k, label: k || "Choose…" }, ...keys.filter((o) => o.value !== k)]} />
            : <Input size="sm" aria-label={keyLabel} value={k} onChange={(e) => set(entries.map((x, j) => (j === i ? [e.target.value.replace(/[^A-Za-z0-9_.-]/g, ""), x[1]] : x)))} />}
          <TemplateInput label={`${keyLabel} ${k}`} value={v} onChange={(nv) => set(entries.map((x, j) => (j === i ? [x[0], nv] : x)))} placeholders={placeholders} />
          <IconButton size="sm" label="Remove" icon={<X />} onClick={() => set(entries.filter((_, j) => j !== i))} />
        </div>
      ))}
      <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => onChange({ ...value, [keys?.find((o) => !(o.value in value))?.value ?? `input${entries.length + 1}`]: "" })}><Plus size={11} /> {keyLabel}</button>
    </div>
  )
}

/**
 * A new action with sensible defaults. "Set variable(s)" targets `variable`
 * (else the first declared one) — never a made-up name: with no variables the
 * builder asks to create one first (B5: the old "var1" default was undeclared).
 */
export function newAction(type: RuleActionType, ctx: Pick<Ctx, "filters" | "decls" | "pages"> & { widgets?: Ctx["widgets"] }, variable?: string): RuleAction {
  const v = variable ?? ctx.decls.variables[0]?.name
  switch (type) {
    case "set_variable": return v ? { type, values: [{ name: v, value: "" }] } : { type: "noop" }
    case "set_filter": return { type, filter: ctx.filters[0]?.id ?? "filter_1", value: "" }
    case "clear_filters": return { type, filters: [] }
    case "open_target": return { type, target: { kind: "form", form_id: "00000000-0000-4000-8000-000000000000" }, open_mode: { mode: "panel_right", width: "md", motion: "auto", resizable: true } }
    case "close_panel": return { type, all: false }
    case "navigate": return { type, page_slug: ctx.pages[0]?.slug ?? "home" }
    case "refresh": return { type, widgets: [] }
    case "set_visibility": return { type, widgets: [], visible: "hide" }
    case "set_enabled": return { type, widget: "", enabled: false }
    case "message": return { type, text: "Done.", tone: "success" }
    case "set_control": return { type, widget: ctx.widgets?.find((w) => SETTABLE_CONTROLS.has(w.type))?.id ?? "", value: "" }
    case "read_control": return { type, widget: ctx.widgets?.find((w) => READABLE_CONTROLS.has(w.type))?.id ?? "" }
    case "confirm": return { type, title: "Are you sure?", message: "", then: [], else: [] }
    case "call_reference": return { type, reference_id: "00000000-0000-4000-8000-000000000000", inputs: {}, allow_viewers: false, result_var: null }
    case "table_lookup": return { type, table_id: "00000000-0000-4000-8000-000000000000", limit: 1, result_var: null }
    case "table_create": return { type, table_id: "00000000-0000-4000-8000-000000000000", values: {} }
    case "table_update": return { type, table_id: "00000000-0000-4000-8000-000000000000", row_id: "{{event.row.id}}", values: {} }
    case "start_workflow": return { type, workflow_id: "00000000-0000-4000-8000-000000000000", inputs: {} }
    case "task_action": return { type, ...newTaskActionConfig(), target: { by: "record", workflow_id: "00000000-0000-4000-8000-000000000000", step: null, variable: "ticket_id", value: ctx.filters[0] ? `{{filter.${ctx.filters[0].id}}}` : "{{event.row.id}}" } }
    case "instance_read": return { type, dataset: "workspace", params: { workspace_id: "{{param.workspace}}" }, result_var: null }
    case "instance_action": return { type, action: "unlock_user", inputs: { user_id: "{{param.user}}", reason: "" } }
    case "copy": return { type, text: "" }
    case "download_report": return { type, report_id: "00000000-0000-4000-8000-000000000000" }
    default: return { type: "noop" }
  }
}

const EMPTY_ID = "00000000-0000-4000-8000-000000000000"
const idOrNull = (v: string) => (v === EMPTY_ID ? null : v)

/** Paths a sample offers: everything (for the part to keep), and inside a list's first item (for columns). */
export function samplePaths(sample: unknown, part: string | null | undefined): { parts: Array<{ path: string; type: string }>; columns: Array<{ path: string; type: string }> } {
  const parts = resultPathOptions(inferSchema(sample), { max: 120 }).filter((o) => !o.path.includes("[0]")).map((o) => ({ path: o.path, type: o.type }))
  const at = part ? valueAtPath(sample, part) : sample
  const item = Array.isArray(at) ? at[0] : at
  const columns = item && typeof item === "object" ? resultPathOptions(inferSchema(item), { max: 120 }).filter((o) => o.type !== "object" && o.type !== "array").map((o) => ({ path: o.path, type: o.type })) : []
  return { parts, columns }
}

/** A column name from a path ("customer.name" → "name", taken: "customer_name") — shared with the level / column picker. */
export const columnNameFor = sharedColumnNameFor

/**
 * "Store the output in" → keep part of it (R1): a path into the result, the
 * columns of a list to keep (each from a path in the item), replace or add
 * to a list — with Test for API references and table lookups: a real read
 * with sample values whose paths can be clicked.
 */
function OutputShape({ action, output, ctx, onChange }: { action: RuleAction; output: RuleOutput; ctx: Ctx; onChange: (o: RuleOutput) => void }) {
  const cols = Object.entries(output.columns ?? {})
  const [open, setOpen] = useState(!!(output.path || cols.length || output.mode))
  const [sampleText, setSampleText] = useState("")
  const [test, setTest] = useState<{ loading?: boolean; error?: string; result?: unknown; notice?: string | null } | null>(null)
  const testable = action.type === "call_reference" || action.type === "table_lookup"
  const setCols = (list: Array<[string, string]>) => onChange({ ...output, columns: list.length ? Object.fromEntries(list.filter(([k]) => k)) : null })
  const run = async () => {
    setTest({ loading: true })
    let sample: Record<string, unknown> = {}
    try { sample = sampleText.trim() ? JSON.parse(sampleText) : {} } catch { setTest({ error: "Sample values must be JSON, e.g. { \"event\": { \"row\": { \"id\": \"…\" } } }" }); return }
    const r = await testAppRuleActionAction(ctx.app, { action, sample })
    setTest(r.ok ? { result: r.data.result, notice: r.data.notice } : { error: r.error })
  }
  const preview = test?.result !== undefined ? trimSample(mapRuleOutput(test.result, { ...output, mode: undefined })) : undefined
  const varType = ctx.decls.variables.find((v) => v.name === output.var)?.type
  return (
    <div className="space-y-1 rounded-md border border-dashed border-border p-1.5" data-output-shape>
      <button type="button" className="text-2xs font-medium text-primary-text" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "▾" : "▸"} Keep part of it{output.path || cols.length ? ` (${[output.path, cols.length ? `${cols.length} column${cols.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")})` : ""}</button>
      {open && (
        <div className="space-y-1.5">
          <Input size="sm" aria-label="Part of the output to keep" placeholder="The whole output — or a path, e.g. data.items or customer" value={output.path ?? ""} data-output-path
            onChange={(e) => onChange({ ...output, path: e.target.value.replace(/[^A-Za-z0-9_.[\]-]/g, "").slice(0, 200) || null })} />
          {test?.result !== undefined && <LevelPicker sample={test.result} value={output.path} onChange={(p) => onChange({ ...output, path: output.path === p || !p ? null : p })} label="Click a part to keep" />}
          <L>Columns to keep (a list becomes rows of these; one item, a record)</L>
          <ColumnPicker groups={[{ fields: test?.result !== undefined ? levelFields(test.result, output.path) : [] }]} max={MAX_OUTPUT_COLUMNS} freeText
            value={cols.map(([name, path]) => ({ name, path: path || name }))}
            onChange={(list) => setCols(list.map((c) => [c.name, c.path]))}
            emptyText="Test to pick columns from a real answer — or type their paths." />
          <Select size="sm" aria-label="Replace or add" value={output.mode ?? "replace"} onChange={(e) => onChange({ ...output, mode: e.target.value === "append" ? "append" : undefined })}
            options={[{ value: "replace", label: "Replace the variable’s value" }, { value: "append", label: "Add to the list (keeps its rows)" }]} />
          {output.mode === "append" && varType && varType !== "list" && <p role="alert" className="text-2xs text-danger">Adding needs a list variable — {output.var} is {varType}.</p>}
          {testable && (
            <div className="space-y-1 rounded border border-border p-1.5" data-output-test>
              <div className="flex items-center gap-1"><L>Test with sample values (read only)</L><Button size="sm" variant="secondary" className="ml-auto" leadingIcon={<Play />} loading={test?.loading} onClick={() => void run()} data-run-output-test>Test</Button></div>
              <Textarea rows={2} aria-label="Sample values (JSON)" className="font-mono text-2xs" placeholder='{ "event": { "row": { "id": "…" } }, "var": { "customer": "Acme" } }' value={sampleText} onChange={(e) => setSampleText(e.target.value)} />
              {test?.error && <p role="alert" className="text-2xs text-danger">{test.error}</p>}
              {test?.notice && <p className="text-2xs text-fg-muted">{test.notice}</p>}
              {preview !== undefined && <details><summary className="cursor-pointer text-2xs text-fg-muted">What {output.var} would hold</summary><pre className="max-h-40 overflow-auto rounded bg-subtle p-1.5 text-2xs" data-output-preview>{JSON.stringify(preview, null, 2)}</pre></details>}
            </div>
          )}
          {SERVER_ACTIONS.has(action.type) && <p className="text-2xs text-fg-muted">The part and the columns are picked on the server: the rest of the answer never reaches the browser. {"{{result}}"} is what was kept.</p>}
        </div>
      )}
    </div>
  )
}

function ActionEditor({ action, onChange, onRemove, onMove, ctx, placeholders, nested = false, trigger }: {
  action: RuleAction; onChange: (a: RuleAction) => void; onRemove: () => void; onMove?: (d: number) => void; ctx: Ctx
  placeholders: Array<{ name: string; group: string; label?: string }>; nested?: boolean
  /** The rule's trigger (event keys a form parameter may take). */
  trigger?: AppRule["when"]
}) {
  const a = action
  const eventKeys = eventKeysFor(trigger, ctx.triggerWidgets)
  const tableCols = (id: string) => (ctx.tables.find((t) => t.id === id)?.columns ?? []).map((c) => ({ value: c.key, label: c.name }))
  const set = (patch: Record<string, unknown>) => onChange({ ...a, ...patch } as RuleAction)
  // Inline "Create variable": for a set_variable row (its index), another row ("add") or the result.
  const [creating, setCreating] = useState<number | "add" | "result" | null>(null)
  const varOptions = ctx.decls.variables.map((d) => ({ value: d.name, label: d.label || d.name }))
  const out = outputOf(a)
  const newVarOption = { value: NEW_VARIABLE, label: "+ New variable…" }
  let body: ReactNode = null
  switch (a.type) {
    case "set_variable":
      body = (
        <div className="space-y-1">
          {a.values.map((row, i) => (
            <div key={i} className="space-y-1">
              <div className="grid grid-cols-[9rem_1fr_auto] items-start gap-1">
                <Select size="sm" aria-label="Variable" value={row.name} onChange={(e) => { if (e.target.value === NEW_VARIABLE) setCreating(i); else set({ values: a.values.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) }) }}
                  options={[...(ctx.decls.variables.some((d) => d.name === row.name) ? [] : [{ value: row.name, label: `${row.name} (not declared)` }]), ...varOptions, newVarOption]} />
                <TemplateInput label={`Value of ${row.name}`} value={row.value} onChange={(v) => set({ values: a.values.map((x, j) => (j === i ? { ...x, value: v } : x)) })} placeholders={placeholders} />
                <IconButton size="sm" label="Remove" icon={<X />} disabled={a.values.length < 2} onClick={() => set({ values: a.values.filter((_, j) => j !== i) })} />
              </div>
              {creating === i && <NewVariableForm ctx={ctx} suggestedType="text" onCancel={() => setCreating(null)} onCreated={(name) => { setCreating(null); set({ values: a.values.map((x, j) => (j === i ? { ...x, name } : x)) }) }} />}
            </div>
          ))}
          {creating === "add" && <NewVariableForm ctx={ctx} suggestedType="text" onCancel={() => setCreating(null)} onCreated={(name) => { setCreating(null); set({ values: [...a.values, { name, value: "" }] }) }} />}
          <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => {
            const next = ctx.decls.variables.find((d) => !a.values.some((x) => x.name === d.name))?.name
            if (next) set({ values: [...a.values, { name: next, value: "" }] })
            else setCreating("add")
          }}><Plus size={11} /> Another variable</button>
        </div>
      )
      break
    case "set_filter":
      body = <div className="grid grid-cols-[9rem_1fr] gap-1"><Select size="sm" aria-label="Filter" value={a.filter} onChange={(e) => set({ filter: e.target.value })} options={ctx.filters.map((f) => ({ value: f.id, label: f.label }))} /><TemplateInput label="Filter value" value={a.value} onChange={(v) => set({ value: v })} placeholders={placeholders} /></div>
      break
    case "clear_filters":
      body = <div className="flex flex-wrap gap-2">{ctx.filters.map((f) => <label key={f.id} className="flex items-center gap-1 text-xs"><input type="checkbox" checked={a.filters.includes(f.id)} onChange={(e) => set({ filters: e.target.checked ? [...a.filters, f.id] : a.filters.filter((x) => x !== f.id) })} />{f.label}</label>)}<span className="text-2xs text-fg-muted">None ticked: every filter.</span></div>
      break
    case "open_target": {
      const t = a.target
      const setT = (nt: typeof t) => set({ target: nt })
      body = (
        <div className="space-y-1.5">
          <Select size="sm" aria-label="What to open" value={t.kind} onChange={(e) => {
            const k = e.target.value
            setT(k === "form" ? { kind: "form", form_id: EMPTY_ID } : k === "page" ? { kind: "page", page_slug: ctx.pages[0]?.slug ?? "home" } : k === "report" ? { kind: "report", report_id: EMPTY_ID } : k === "record" ? { kind: "record", table_id: EMPTY_ID, row_id: "{{event.row.id}}" } : k === "workflow" ? { kind: "workflow", workflow_id: EMPTY_ID } : { kind: "url", url: "https://" })
          }} options={[["form", "A form (new submission)"], ["page", "A page of this app"], ["report", "A report"], ["record", "A data table record"], ["workflow", "A workflow’s start form"], ["url", "A web address"]].map(([value, label]) => ({ value, label }))} />
          {t.kind === "form" && <><ObjectPicker app={ctx.app} kind="form" label="Form" value={idOrNull(t.form_id)} onChange={(v) => setT({ ...t, form_id: v ?? EMPTY_ID })} />
            <FormParamsEditor app={ctx.app} formId={idOrNull(t.form_id)} value={t.params} onChange={(params) => setT({ ...t, params })} filters={ctx.filters} eventKeys={eventKeys} /></>}
          {t.kind === "page" && <>
            <Select size="sm" aria-label="Page" value={t.page_slug} onChange={(e) => setT({ ...t, page_slug: e.target.value })} options={ctx.pages.map((p) => ({ value: p.slug, label: p.title }))} />
            <PageFilterValues page={t.app ? undefined : ctx.pages.find((p) => p.slug === t.page_slug)} value={t.filters ?? {}} onChange={(filters) => setT({ ...t, filters: Object.keys(filters).length ? filters : undefined })} placeholders={placeholders} />
            <L>Page parameters to pass</L><ParamRows value={t.params} onChange={(params) => setT({ ...t, params })} filters={ctx.filters} />
          </>}
          {t.kind === "report" && <ObjectPicker app={ctx.app} kind="report" label="Report" value={idOrNull(t.report_id)} onChange={(v) => setT({ ...t, report_id: v ?? EMPTY_ID })} />}
          {t.kind === "record" && <><ObjectPicker app={ctx.app} kind="table" label="Data table" value={idOrNull(t.table_id)} onChange={(v) => setT({ ...t, table_id: v ?? EMPTY_ID })} /><TemplateInput label="Row id" value={t.row_id ?? ""} onChange={(v) => setT({ ...t, row_id: v || null })} placeholders={placeholders} placeholder="Row id (empty: a new record)" /></>}
          {t.kind === "workflow" && <ObjectPicker app={ctx.app} kind="workflow" label="Workflow" value={idOrNull(t.workflow_id)} onChange={(v) => setT({ ...t, workflow_id: v ?? EMPTY_ID })} />}
          {t.kind === "url" && <TemplateInput label="Address" value={t.url} onChange={(v) => setT({ ...t, url: v })} placeholders={placeholders} placeholder="https://… or /path, with {{placeholders}}" />}
          <L>Open in</L><OpenModeEditor value={a.open_mode as OpenMode | null | undefined} onChange={(m) => set({ open_mode: m })} />
        </div>
      )
      break
    }
    case "close_panel": body = <Switch checked={a.all} onCheckedChange={(v) => set({ all: v })} label="Close every open panel (otherwise the top one)" />; break
    case "navigate":
      body = <div className="space-y-1"><Select size="sm" aria-label="Page" value={a.page_slug} onChange={(e) => set({ page_slug: e.target.value })} options={ctx.pages.map((p) => ({ value: p.slug, label: p.title }))} /><PageFilterValues page={a.app ? undefined : ctx.pages.find((p) => p.slug === a.page_slug)} value={a.filters ?? {}} onChange={(filters) => set({ filters: Object.keys(filters).length ? filters : undefined })} placeholders={placeholders} /><L>Page parameters</L><ParamRows value={a.params} onChange={(params) => set({ params })} filters={ctx.filters} /></div>
      break
    case "refresh": case "set_visibility":
      body = (
        <div className="space-y-1">
          {a.type === "set_visibility" && <Select size="sm" aria-label="Show or hide" value={a.visible} onChange={(e) => set({ visible: e.target.value })} options={[{ value: "hide", label: "Hide" }, { value: "show", label: "Show" }, { value: "toggle", label: "Toggle" }]} />}
          <div className="flex max-h-28 flex-wrap gap-x-3 gap-y-1 overflow-y-auto">{ctx.widgets.map((w) => <label key={w.id} className="flex items-center gap-1 text-xs"><input type="checkbox" checked={a.widgets.includes(w.id)} onChange={(e) => set({ widgets: e.target.checked ? [...a.widgets, w.id] : a.widgets.filter((x) => x !== w.id) })} />{w.title || catalogEntry(w.type).title} <span className="text-fg-subtle">{w.id}</span></label>)}</div>
          {a.type === "refresh" && <span className="text-2xs text-fg-muted">None ticked: every widget.</span>}
        </div>
      )
      break
    case "set_enabled": {
      const btnWidget = ctx.widgets.find((w) => w.id === a.widget)
      const buttons = btnWidget?.type === "actions" ? ((btnWidget.config as { buttons: Array<{ label: string }> }).buttons) : []
      body = (
        <div className="grid grid-cols-3 gap-1">
          <Select size="sm" aria-label="Buttons widget" value={a.widget} onChange={(e) => set({ widget: e.target.value })} options={[{ value: "", label: "Choose…" }, ...ctx.widgets.filter((w) => w.type === "actions").map((w) => ({ value: w.id, label: w.title || w.id }))]} />
          <Select size="sm" aria-label="Button" value={a.button === null || a.button === undefined ? "" : String(a.button)} onChange={(e) => set({ button: e.target.value === "" ? null : Number(e.target.value) })} options={[{ value: "", label: "Every button" }, ...buttons.map((b, i) => ({ value: String(i), label: b.label }))]} />
          <Select size="sm" aria-label="Enable or disable" value={a.enabled ? "1" : "0"} onChange={(e) => set({ enabled: e.target.value === "1" })} options={[{ value: "0", label: "Disable" }, { value: "1", label: "Enable" }]} />
        </div>
      )
      break
    }
    case "message":
      body = (
        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-1">
            <Select size="sm" aria-label="Show as" value={a.display ?? "toast"} data-message-display onChange={(e) => set({ display: e.target.value === "toast" ? undefined : e.target.value })}
              options={[{ value: "toast", label: "A short note (toast)" }, { value: "banner", label: "A banner at the top of the page" }, { value: "dialog", label: "A dialog with OK (waits)" }]} />
            <Select size="sm" aria-label="Tone" value={a.tone} onChange={(e) => set({ tone: e.target.value })} options={[{ value: "info", label: "Information" }, { value: "success", label: "Success" }, { value: "warning", label: "Warning" }, { value: "danger", label: "Problem" }]} />
          </div>
          {(a.display === "banner" || a.display === "dialog") && <TemplateInput label="Message title" value={a.title ?? ""} onChange={(v) => set({ title: v || null })} placeholders={placeholders} placeholder="Title (optional), e.g. Credit check for {{var.customer.name}}" />}
          <TemplateInput label="Message" value={a.text} onChange={(v) => set({ text: v })} placeholders={placeholders} placeholder="The message, with {{var.x}}, {{result.name}} or {{= expression }}" />
          {a.display === "dialog" && <p className="text-2xs text-fg-muted">The next action runs after the person presses OK.</p>}
        </div>
      )
      break
    case "set_control": {
      const settable = ctx.widgets.filter((w) => SETTABLE_CONTROLS.has(w.type))
      const target = ctx.widgets.find((w) => w.id === a.widget)
      body = (
        <div className="space-y-1">
          <div className="grid grid-cols-[11rem_1fr] items-start gap-1">
            <Select size="sm" aria-label="Control" value={a.widget} onChange={(e) => set({ widget: e.target.value })} data-control-widget
              options={[{ value: "", label: settable.length ? "Choose a control…" : "No Input, Heading or Rich text widget on this page" }, ...settable.map((w) => ({ value: w.id, label: `${w.title || catalogEntry(w.type).title} (${w.id})` }))]} />
            <TemplateInput label="Control value" value={a.value} onChange={(v) => set({ value: v })} placeholders={placeholders} placeholder="The value, e.g. {{event.row.name}} or {{var.customer.email}}" />
          </div>
          <p className="text-2xs text-fg-muted">{target?.type === "input" ? `Sets the input’s variable ${(target.config as { variable?: string | null }).variable ?? "(choose one in its settings)"} — rules on that variable run next.` : target ? "Replaces the widget’s text until the page reloads." : "An Input sets its variable; a Heading or Rich text widget shows the text."}</p>
        </div>
      )
      break
    }
    case "read_control": {
      const readable = ctx.widgets.filter((w) => READABLE_CONTROLS.has(w.type) || catalogEntry(w.type).events?.some((e) => e === "row_click" || e === "card_click" || e === "segment_click" || e === "tab_changed"))
      body = (
        <div className="space-y-1">
          <Select size="sm" aria-label="Control" value={a.widget} onChange={(e) => set({ widget: e.target.value })} data-control-widget
            options={[{ value: "", label: readable.length ? "Choose a control…" : "No control on this page" }, ...readable.map((w) => ({ value: w.id, label: `${w.title || catalogEntry(w.type).title} (${w.id})` }))]} />
          <p className="text-2xs text-fg-muted">Its value: an Input’s value, a Heading or Rich text widget’s text, or the last row / card / segment / tab clicked. Store it below (or read {"{{result}}"} in the next action).</p>
        </div>
      )
      break
    }
    case "copy": body = <TemplateInput label="Text to copy" value={a.text} onChange={(v) => set({ text: v })} placeholders={placeholders} />; break
    case "download_report": body = <ObjectPicker app={ctx.app} kind="report" label="Report" value={idOrNull(a.report_id)} onChange={(v) => set({ report_id: v ?? EMPTY_ID })} />; break
    case "confirm":
      body = (
        <div className="space-y-1.5">
          <TemplateInput label="Question" value={a.title} onChange={(v) => set({ title: v })} placeholders={placeholders} />
          <TemplateInput label="Details" value={a.message} onChange={(v) => set({ message: v })} placeholders={placeholders} placeholder="More detail (optional)" />
          <Input size="sm" aria-label="Confirm button" placeholder="Confirm button (Continue)" value={a.confirm_label ?? ""} onChange={(e) => set({ confirm_label: e.target.value || null })} />
          {nested ? null : (["then", "else"] as const).map((branch) => (
            <div key={branch} className="space-y-1 rounded-md border-l-2 border-primary pl-2">
              <L>{branch === "then" ? "If they confirm" : "Otherwise"}</L>
              <ActionList list={a[branch]} onChange={(l) => set({ [branch]: l })} ctx={ctx} placeholders={placeholders} nested trigger={trigger} />
            </div>
          ))}
        </div>
      )
      break
    case "call_reference":
      body = (
        <div className="space-y-1.5">
          <ObjectPicker app={ctx.app} kind="reference" label="API reference" value={idOrNull(a.reference_id)} onChange={(v) => set({ reference_id: v ?? EMPTY_ID })} />
          <L>Inputs (declared reference inputs only)</L><KeyValues value={a.inputs} onChange={(inputs) => set({ inputs })} keyLabel="Input" placeholders={placeholders} />
          {a.results_path && <Input size="sm" aria-label="Results path" placeholder="Keep only this part of the response (e.g. data.customer)" value={a.results_path ?? ""} onChange={(e) => set({ results_path: e.target.value || null })} />}
          {a.results_path && <p className="text-2xs text-fg-muted">Older “results path”: prefer “Store the output in” → Keep part of it, below.</p>}
          <Switch checked={a.allow_viewers} onCheckedChange={(v) => set({ allow_viewers: v })} label="Allow app viewers without integration access (needs Manage references; audited)" />
        </div>
      )
      break
    case "table_lookup":
      body = (
        <div className="space-y-1.5">
          <ObjectPicker app={ctx.app} kind="table" label="Data table" value={idOrNull(a.table_id)} onChange={(v) => set({ table_id: v ?? EMPTY_ID })} />
          <TemplateInput label="Row id" value={a.row_id ?? ""} onChange={(v) => set({ row_id: v || null })} placeholders={placeholders} placeholder="A row id (optional) — or filter below" />
          <L>Rows where</L>
          {a.filter
            ? <GroupEditor group={a.filter as DataTableConditionGroup} depth={0} columns={tableCols(a.table_id)} placeholders={placeholders} onChange={(g) => set({ filter: g ?? null })} />
            : <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => set({ filter: { match: "all", conditions: [{ column: tableCols(a.table_id)[0]?.value ?? "", operator: "eq", value: "" }] } })}><Plus size={11} /> Add a filter</button>}
          <div className="flex items-center gap-2"><L>At most</L><Input size="sm" type="number" min={1} max={50} className="w-20" aria-label="Limit" value={a.limit} onChange={(e) => set({ limit: Math.min(50, Math.max(1, Number(e.target.value) || 1)) })} /><span className="text-2xs text-fg-muted">1: the row itself; more: a list.</span></div>
        </div>
      )
      break
    case "table_create": case "table_update":
      body = (
        <div className="space-y-1.5">
          <ObjectPicker app={ctx.app} kind="table" label="Data table" value={idOrNull(a.table_id)} onChange={(v) => set({ table_id: v ?? EMPTY_ID })} />
          {a.type === "table_update" && <TemplateInput label="Row id" value={a.row_id} onChange={(v) => set({ row_id: v })} placeholders={placeholders} />}
          <L>Column values</L><KeyValues value={a.values} onChange={(values) => set({ values })} keyLabel="Column" placeholders={placeholders} keys={tableCols(a.table_id)} />
        </div>
      )
      break
    case "start_workflow":
      body = <div className="space-y-1.5">
        <Select size="sm" aria-label="Workflow: what to do" value="start_workflow" onChange={(e) => { if (e.target.value !== "start_workflow") onChange({ ...newAction("task_action", ctx), operation: e.target.value } as RuleAction) }}
          options={[{ value: "start_workflow", label: "Start a workflow" }, { value: "complete", label: "Complete a workflow task (with an outcome)" }, { value: "claim", label: "Claim a workflow task" }, { value: "reassign", label: "Reassign a workflow task" }]} />
        <ObjectPicker app={ctx.app} kind="workflow" label="Workflow" value={idOrNull(a.workflow_id)} onChange={(v) => set({ workflow_id: v ?? EMPTY_ID })} /><L>Inputs</L><KeyValues value={a.inputs} onChange={(inputs) => set({ inputs })} keyLabel="Input" placeholders={placeholders} />
        <Select size="sm" aria-label="How it runs" value={a.run === "background" ? "background" : a.wait ? "wait" : "queue"} onChange={(e) => set({ wait: e.target.value === "wait" || undefined, run: e.target.value === "background" ? "background" : undefined })}
          options={[{ value: "queue", label: "Start it and go on (queued; the result isn’t read)" }, { value: "wait", label: "Wait for the result (the next actions read {{result.status}} and the variables below)" }, { value: "background", label: "In the background: go on at once; the next actions run when it ends (with its result)" }]} />
        {(a.wait || a.run === "background") && <Input size="sm" aria-label="Result variables" defaultValue={(a.result_variables ?? []).join(", ")} placeholder="Run variables to return, e.g. result_code, message" onBlur={(e) => set({ result_variables: e.target.value.split(",").map((x) => x.trim()).filter((x) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(x)).slice(0, 10) })} />}
      </div>
      break
    case "task_action":
      body = <WorkflowTaskActionEditor value={a} placeholders={placeholders} recordHint={ctx.filters[0] ? `{{filter.${ctx.filters[0].id}}}` : "{{event.row.id}}"}
        onChange={(c) => onChange({ ...a, ...c } as RuleAction)} onStartWorkflow={() => onChange(newAction("start_workflow", ctx))} />
      break
    case "instance_read":
      body = (
        <div className="space-y-1.5">
          <Select size="sm" aria-label="Dataset" value={a.dataset} onChange={(e) => set({ dataset: e.target.value })} options={INSTANCE_DATASETS.map((d) => ({ value: d, label: d.replace(/_/g, " ") }))} />
          <L>Parameters (workspace_id, user_id, status, q, days, sort, dir, limit)</L><KeyValues value={a.params} onChange={(params) => set({ params })} keyLabel="Parameter" placeholders={placeholders} />
          <p className="text-2xs text-fg-muted">Only UserTasks instance admins get data; anyone else gets an access message.</p>
        </div>
      )
      break
    case "instance_action":
      body = (
        <div className="space-y-1.5">
          <Select size="sm" aria-label="Action" value={a.action} onChange={(e) => set({ action: e.target.value })} options={INSTANCE_ACTIONS.map((x) => ({ value: x, label: INSTANCE_ACTION_LABELS[x] }))} />
          <L>Inputs (reason is required; user_id, workspace_id, invitation_id, email, role, extension_id, days)</L><KeyValues value={a.inputs} onChange={(inputs) => set({ inputs })} keyLabel="Input" placeholders={placeholders} />
          <p className="text-2xs text-fg-muted">Instance admins only. Recorded in the instance admin trail and in the workspace’s own audit log as “UserTasks support (on behalf)”.</p>
        </div>
      )
      break
    default: body = null
  }
  const server = SERVER_ACTIONS.has(a.type)
  return (
    <div className="space-y-1.5 rounded-md border border-border p-2" data-rule-action={a.type}>
      <div className="flex items-center gap-1">
        <span className="flex-1 text-xs font-semibold text-fg">{ACTION_LABELS[a.type]}{server && <span className="ml-1 rounded bg-subtle px-1 text-2xs font-normal text-fg-muted">server</span>}</span>
        {onMove && <><IconButton size="sm" label="Move up" icon={<ArrowUp />} onClick={() => onMove(-1)} /><IconButton size="sm" label="Move down" icon={<ArrowDown />} onClick={() => onMove(1)} /></>}
        <IconButton size="sm" label="Remove action" icon={<Trash2 />} onClick={onRemove} />
      </div>
      {body}
      {a.type !== "noop" && (
        <div className="grid grid-cols-2 gap-1">
          <Select size="sm" aria-label="Store the output in" value={out?.var ?? ""} data-output-var onChange={(e) => { if (e.target.value === NEW_VARIABLE) setCreating("result"); else onChange(setActionOutput(a, e.target.value ? { ...(out ?? {}), var: e.target.value } : null)) }}
            options={[{ value: "", label: "Don’t store the output" }, ...(out && !ctx.decls.variables.some((d) => d.name === out.var) ? [{ value: out.var, label: `Store in ${out.var} (not declared)` }] : []), ...ctx.decls.variables.map((v) => ({ value: v.name, label: `Store in ${v.label || v.name}` })), newVarOption]} />
          {!nested && <Select size="sm" aria-label="If it fails" value={a.on_error ?? "stop"} onChange={(e) => set({ on_error: e.target.value === "stop" ? undefined : e.target.value })} options={ON_ERROR.map((o) => ({ value: o, label: o === "stop" ? "If it fails: stop the rule" : o === "continue" ? "If it fails: continue" : "If it fails: run the on-error actions" }))} />}
        </div>
      )}
      {a.type !== "noop" && <ConditionRows label="Only when" value={a.when as never} onChange={(v) => set({ when: v ?? undefined })} />}
      {out && RESULT_ACTIONS.has(a.type) && <OutputShape action={a} output={out} ctx={ctx} onChange={(o) => onChange(setActionOutput(a, o))} />}
      {creating === "result" && <NewVariableForm ctx={ctx} suggestedType={inferVariableType(a as RuleAction & { limit?: number })} onCancel={() => setCreating(null)} onCreated={(name) => { setCreating(null); onChange(setActionOutput(a, { ...(out ?? {}), var: name })) }} />}
    </div>
  )
}

function ActionList({ list, onChange, ctx, placeholders, nested = false, trigger }: { list: RuleAction[]; onChange: (l: RuleAction[]) => void; ctx: Ctx; placeholders: Array<{ name: string; group: string; label?: string }>; nested?: boolean; trigger?: AppRule["when"] }) {
  // "Set variable(s)" with nothing declared yet: create the variable first (never a made-up name).
  const [creating, setCreating] = useState(false)
  return (
    <div className="space-y-1.5">
      {list.map((a, i) => (
        <ActionEditor key={i} action={a} ctx={ctx} placeholders={placeholders} nested={nested} trigger={trigger}
          onChange={(n) => onChange(list.map((x, j) => (j === i ? n : x)))}
          onRemove={() => onChange(list.filter((_, j) => j !== i))}
          onMove={(d) => { const n = [...list]; const [x] = n.splice(i, 1); n.splice(Math.max(0, Math.min(n.length, i + d)), 0, x); onChange(n) }} />
      ))}
      {creating && <NewVariableForm ctx={ctx} suggestedType="text" onCancel={() => setCreating(false)} onCreated={(name) => { setCreating(false); onChange([...list, newAction("set_variable", ctx, name)]) }} />}
      <select aria-label="Add an action" className="w-full rounded-md border border-border bg-panel px-2 py-1 text-xs" value="" data-add-rule-action
        onChange={(e) => {
          const t = e.target.value as RuleActionType
          if (!t) return
          if (t === "set_variable" && !ctx.decls.variables.length) { setCreating(true); return }
          onChange([...list, newAction(t, ctx)])
        }}>
        <option value="">+ Add an action…</option>
        {ACTION_GROUPS.map((g) => <optgroup key={g.label} label={g.label}>{g.types.filter((t) => !(nested && t === "confirm")).map((t) => <option key={t} value={t}>{ACTION_LABELS[t]}</option>)}</optgroup>)}
      </select>
    </div>
  )
}

/**
 * "When a button is clicked": one picker of every button on the page by its
 * label (“Approve” · Toolbar), plus "any button in <widget>" and "any
 * button" — instead of a widget id and a position.
 */
function ButtonTriggerPicker({ when, widgets, scope, onChange }: { when: AppRule["when"]; widgets: readonly AppWidget[]; scope: "page" | "app"; onChange: (widget: string | null, button: number | null) => void }) {
  const buttons = pageButtons(widgets)
  const holders = widgets.filter((x) => x.type === "actions" || x.type === "tiles")
  const value = `${when.widget ?? ""}|${when.button ?? ""}`
  const options = [
    { value: "|", label: scope === "app" ? "Any button (any page)" : "Any button on the page" },
    ...buttons.map((b) => ({ value: `${b.widget}|${b.index}`, label: `“${b.label}” · ${b.widgetName}` })),
    ...holders.map((x) => ({ value: `${x.id}|`, label: `Any button in ${widgetName(x)}` })),
  ]
  if (!options.some((o) => o.value === value)) options.push({ value, label: when.widget ? `${when.widget}${when.button !== null && when.button !== undefined ? `, button ${when.button + 1}` : ""} (not on this page)` : value })
  return (
    <div className="space-y-1">
      <Select size="sm" aria-label="Which button" value={value} data-rule-trigger-button
        onChange={(e) => { const [wid, b] = e.target.value.split("|"); onChange(wid || null, b === "" || b === undefined ? null : Number(b)) }} options={options} />
      {!buttons.length && <p className="text-2xs text-fg-muted">No buttons on this page yet — add a Buttons widget, or keep “Any button”.</p>}
      {scope === "app" && <p className="text-2xs text-fg-muted">App rules run on every page: a chosen button matches the button in that place of the widget with that id on whichever page is open.</p>}
    </div>
  )
}

function RuleEditor({ rule, onChange, ctx, problems }: { rule: AppRule; onChange: (r: AppRule) => void; ctx: Ctx; problems: string[] }) {
  const w = rule.when
  const setWhen = (patch: Partial<AppRule["when"]>) => onChange({ ...rule, when: { ...w, ...patch } })
  const placeholders = [...scopePlaceholders(ctx.decls, ctx.filters, TRIGGER_PAYLOAD[w.type].filter((p) => !p.includes("<"))), ...triggerWidgetTokens(w, ctx.triggerWidgets, ctx.tables)]
  const subjects = placeholders.map((p) => ({ value: p.name, label: `${p.group}: ${p.label ?? p.name}` }))
  const widgetTypes = widgetTypesFor(w.type)
  const widgetOptions = triggerWidgetOptions(w.type, ctx.triggerWidgets, ctx.ruleScope)
  const btnWidget = w.widget ? ctx.triggerWidgets.find((x) => x.id === w.widget) : null
  const rowActions = btnWidget?.type === "data_grid" || btnWidget?.type === "card_view" ? ((btnWidget.config as { row_actions?: Array<{ label: string }> }).row_actions ?? []) : []
  // A conversation's reply box: Send (0) and its extra actions (1–3).
  const replySends = btnWidget?.type === "conversation" ? (() => { const r = (btnWidget.config as { reply?: { send_label?: string | null; extra_actions?: Array<{ label: string }> } | null }).reply; return r ? [r.send_label || "Send", ...(r.extra_actions ?? []).map((x) => x.label)] : [] })() : []
  const [creatingVar, setCreatingVar] = useState(false)
  return (
    <div className="space-y-3" data-rule-editor={rule.id}>
      {problems.map((p, i) => <p key={i} role="alert" className="flex items-start gap-1 text-2xs text-warning"><AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />{p}</p>)}
      <div className="grid grid-cols-[1fr_auto] items-end gap-2">
        <label className="space-y-0.5"><L>Name</L><Input size="sm" value={rule.name ?? ""} placeholder="e.g. Row clicked → check credit" onChange={(e) => onChange({ ...rule, name: e.target.value || null })} data-rule-name /></label>
        <Switch checked={rule.enabled} onCheckedChange={(v) => onChange({ ...rule, enabled: v })} label="On" />
      </div>
      <div className="rounded-lg border border-border bg-subtle/50 p-2" data-rule-plain-words>
        <p className="mb-1 text-2xs font-semibold text-fg-muted">In plain words</p>
        <RuleSentence rule={rule} ctx={{ widgets: ctx.triggerWidgets, filters: ctx.filters }} />
      </div>
      <fieldset className="space-y-1.5 rounded-lg border border-border p-2">
        <legend className="px-1 text-2xs font-semibold text-primary-text">When</legend>
        <Select size="sm" aria-label="Trigger" value={w.type} data-rule-trigger onChange={(e) => onChange({ ...rule, when: { type: e.target.value as RuleTrigger, ...(e.target.value === "timer" ? { interval_s: 60 } : {}) } })}
          options={RULE_TRIGGERS.map((t) => ({ value: t, label: TRIGGER_LABELS[t] }))} />
        {w.type === "button_click" && <ButtonTriggerPicker when={w} widgets={ctx.triggerWidgets} scope={ctx.ruleScope} onChange={(widget, button) => setWhen({ widget, button })} />}
        {widgetOptions && w.type !== "button_click" && <Select size="sm" aria-label="Widget" value={w.widget ?? ""} data-rule-trigger-widget onChange={(e) => setWhen({ widget: e.target.value || null, button: null })}
          options={w.widget && !widgetOptions.some((o) => o.value === w.widget) ? [...widgetOptions, { value: w.widget, label: `${w.widget} (not on this page)` }] : widgetOptions} />}
        {widgetOptions && w.type !== "button_click" && widgetOptions.length === 1 && <p className="text-2xs text-fg-muted">No widget on this page raises this yet — add one, or keep “Any widget”.</p>}
        {ctx.ruleScope === "app" && widgetOptions && w.type !== "button_click" && <p className="text-2xs text-fg-muted">App rules run on every page: a chosen widget matches the widget with that id on whichever page is open.</p>}
        {widgetTypes && !w.widget && ctx.triggerWidgets.some((x) => widgetTypes.includes(x.type) && NAMED_ONLY.has(x.type)) && <p className="text-2xs text-fg-muted">Widgets marked “named only” (task lists, recent items, people, goals…) raise this only for a rule that chooses them.</p>}
        {w.widget && clickData(ctx.triggerWidgets.find((x) => x.id === w.widget)?.type).length > 0 && <p className="text-2xs text-fg-muted">This widget’s click also carries: {clickData(ctx.triggerWidgets.find((x) => x.id === w.widget)?.type).map((k) => `{{event.${k}}}`).join(", ")}</p>}
        {w.type === "reply_sent" && replySends.length > 0 && <Select size="sm" aria-label="Way to send" value={w.button === null || w.button === undefined ? "" : String(w.button)} onChange={(e) => setWhen({ button: e.target.value === "" ? null : Number(e.target.value) })} options={[{ value: "", label: "Any way to send" }, ...replySends.map((l, i) => ({ value: String(i), label: l }))]} />}
        {w.type === "row_action" && rowActions.length > 0 && <Select size="sm" aria-label="Row action" value={w.button === null || w.button === undefined ? "" : String(w.button)} onChange={(e) => setWhen({ button: e.target.value === "" ? null : Number(e.target.value) })} options={[{ value: "", label: "Any action" }, ...rowActions.map((a, i) => ({ value: String(i), label: a.label }))]} />}
        {w.type === "variable_changed" && <Select size="sm" aria-label="Parameter or variable" value={w.variable ?? ""} onChange={(e) => { if (e.target.value === NEW_VARIABLE) setCreatingVar(true); else setWhen({ variable: e.target.value || null }) }}
          options={[{ value: "", label: "Any" }, ...ctx.decls.variables.map((v) => ({ value: `var.${v.name}`, label: `Variable: ${v.label || v.name}` })), ...ctx.decls.params.map((p) => ({ value: `param.${p.name}`, label: `Parameter: ${p.label || p.name}` })), { value: NEW_VARIABLE, label: "+ New variable…" }]} />}
        {w.type === "variable_changed" && creatingVar && <NewVariableForm ctx={ctx} suggestedType="text" onCancel={() => setCreatingVar(false)} onCreated={(name) => { setCreatingVar(false); setWhen({ variable: `var.${name}` }) }} />}
        {w.type === "filter_changed" && <Select size="sm" aria-label="Filter" value={w.filter ?? ""} onChange={(e) => setWhen({ filter: e.target.value || null })} options={[{ value: "", label: "Any filter" }, ...ctx.filters.map((f) => ({ value: f.id, label: f.label }))]} />}
        {w.type === "form_submitted" && <ObjectPicker app={ctx.app} kind="form" label="Form" value={w.form_id ?? null} clearLabel="Any form the app opened" onChange={(v) => setWhen({ form_id: v })} />}
        {w.type === "reference_returned" && <ObjectPicker app={ctx.app} kind="reference" label="API reference" value={w.reference_id ?? null} clearLabel="Any API reference" onChange={(v) => setWhen({ reference_id: v })} />}
        {w.type === "component_event" && <label className="block space-y-0.5"><L>Event name</L><Input size="sm" value={w.event ?? ""} placeholder="Any event the component raises (e.g. node_selected)" data-rule-trigger-event
          onChange={(e) => { const v = e.target.value.trim(); setWhen({ event: /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(v) ? v : null }) }} /><span className="block text-2xs text-fg-muted">The names the component declares (its manifest’s events) — {"{{event.detail}}"} holds what it sent.</span></label>}
        {w.type === "timer" && <div className="flex items-center gap-2"><L>Every</L><Input size="sm" type="number" min={30} max={3600} className="w-24" aria-label="Seconds" value={w.interval_s ?? 60} onChange={(e) => setWhen({ interval_s: Math.min(3600, Math.max(30, Number(e.target.value) || 30)) })} /><span className="text-2xs text-fg-muted">seconds (at least 30; only while the page is visible)</span></div>}
        <p className="text-2xs text-fg-muted">This event carries: {TRIGGER_PAYLOAD[w.type].map((p) => `{{${p}}}`).join(", ")}</p>
      </fieldset>
      <fieldset className="space-y-1.5 rounded-lg border border-border p-2">
        <legend className="px-1 text-2xs font-semibold text-primary-text">If</legend>
        {rule.if
          ? <GroupEditor group={rule.if as DataTableConditionGroup} depth={0} columns={subjects} placeholders={placeholders} onChange={(g) => onChange({ ...rule, if: (g ?? null) as AppRule["if"] })} />
          : <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => onChange({ ...rule, if: { match: "all", conditions: [{ column: subjects[0]?.value ?? "event.value", operator: "is_set" }] } })} data-rule-add-condition><Plus size={11} /> Add a condition (otherwise: always)</button>}
      </fieldset>
      <fieldset className="space-y-1.5 rounded-lg border border-border p-2">
        <legend className="px-1 text-2xs font-semibold text-primary-text">Then</legend>
        <ActionList list={rule.then} onChange={(then) => onChange({ ...rule, then })} ctx={ctx} placeholders={placeholders} trigger={rule.when} />
        <p className="text-2xs text-fg-muted">Actions run in order. A later action reads the previous one’s result as {"{{result}}"} (e.g. {"{{result.name}}"}); store results in variables to use them anywhere. Server actions run from the saved page.</p>
      </fieldset>
      <details className="rounded-lg border border-border p-2">
        <summary className="cursor-pointer text-2xs font-semibold text-fg">On error ({rule.on_error_actions.length})</summary>
        <div className="mt-1.5 space-y-1"><p className="text-2xs text-fg-muted">Run when an action set to “run the on-error actions” fails ({"{{event.error.message}}"}).</p>
          <ActionList list={rule.on_error_actions} onChange={(l) => onChange({ ...rule, on_error_actions: l as LeafAction[] })} ctx={ctx} placeholders={[...placeholders, { name: "event.error.message", group: "Error", label: "Why it failed" }]} nested /></div>
      </details>
    </div>
  )
}

export function DebugPanel({ debug, onClear, onSimulate, rules }: { debug: DebugEntry[]; onClear: () => void; onSimulate?: (e: RuleEvent) => void; rules: AppRule[] }) {
  const [rule, setRule] = useState("")
  const [payload, setPayload] = useState('{ "row": { "id": "" } }')
  const [err, setErr] = useState<string | null>(null)
  const chosen = rules.find((r) => r.id === rule) ?? rules[0]
  const simulate = () => {
    if (!chosen || !onSimulate) return
    let p: Record<string, unknown> = {}
    try { p = payload.trim() ? JSON.parse(payload) : {} } catch { setErr("The sample payload isn’t valid JSON"); return }
    setErr(null)
    const w = chosen.when
    onSimulate({ type: w.type, widget: w.widget ?? null, button: w.button ?? null, variable: w.variable ?? null, filter: w.filter ?? null, form_id: w.form_id ?? null, reference_id: w.reference_id ?? null, payload: p })
  }
  return (
    <section className="space-y-2" aria-label="Rule debug" data-rule-debug>
      <div className="flex items-center gap-2"><Bug className="size-4 text-fg-muted" aria-hidden /><h3 className="flex-1 text-sm font-semibold text-fg">Debug</h3><Button size="sm" variant="ghost" onClick={onClear}>Clear</Button></div>
      {onSimulate && rules.length > 0 && (
        <div className="space-y-1 rounded-md border border-border p-2">
          <L>Run with a sample event</L>
          <Select size="sm" aria-label="Rule to trigger" value={chosen?.id ?? ""} onChange={(e) => setRule(e.target.value)} options={rules.map((r) => ({ value: r.id, label: `${r.name || r.id}: ${describeTrigger(r.when)}` }))} />
          <Textarea rows={2} aria-label="Sample event payload (JSON)" value={payload} onChange={(e) => setPayload(e.target.value)} className="font-mono text-2xs" />
          {err && <p role="alert" className="text-2xs text-danger">{err}</p>}
          <Button size="sm" variant="secondary" leadingIcon={<Play />} onClick={simulate} data-rule-simulate>Run</Button>
        </div>
      )}
      <ol className="max-h-72 space-y-0.5 overflow-y-auto font-mono text-2xs" data-rule-debug-log>
        {debug.map((e, i) => (
          <li key={i} style={{ paddingLeft: e.depth * 12 }} className={cn(e.kind === "error" ? "text-danger" : e.kind === "skipped" ? "text-warning" : e.kind === "event" ? "font-semibold text-fg" : "text-fg-muted")}>
            <span className="text-fg-subtle">{e.at.slice(11, 19)}</span> {e.kind === "event" ? "▶" : e.kind === "condition" ? "?" : e.kind === "action" ? "✓" : "!"} {e.text}{e.path ? ` [${e.path}]` : ""}
            {e.data !== undefined && e.data !== null && (Array.isArray(e.data) ? e.data.length > 0 : true) && <details className="ml-4"><summary className="cursor-pointer">data</summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify(e.data, null, 1).slice(0, 2000)}</pre></details>}
          </li>
        ))}
        {!debug.length && <li className="text-fg-muted">Interact with the preview (click rows, buttons, change filters) or run a sample event — events, conditions and action results show here.</li>}
      </ol>
    </section>
  )
}

/**
 * What rules of a scope may use: page rules the app's and the page's
 * declarations, app rules only the app's (they run on every page; B5: app
 * rules were checked against page variables too).
 */
export function rulesScopeDecls(scope: "page" | "app", app: { params?: readonly ParamDecl[]; variables?: readonly VariableDecl[] }, page: AppDecls): AppDecls {
  return scope === "app"
    ? { params: [...(app.params ?? [])], variables: [...(app.variables ?? [])] }
    : { params: [...(app.params ?? []), ...page.params], variables: [...(app.variables ?? []), ...page.variables] }
}

export function RulesDialog({ open, onOpenChange, rules, onChange, app, widgets, filters, pageDecls, pageUnreadable, onDeclarePageVariable, debug, onClearDebug, onSimulate, onAppSaved, focusRule, focusScope = "page", onWidgetsChange }: {
  open: boolean; onOpenChange: (o: boolean) => void
  /** Open on this rule (a widget's On click / a button's "When it is clicked" → Edit in Rules). */
  focusRule?: string | null
  /** Where `focusRule` is: this page's rules (default) or the app's. */
  focusScope?: "page" | "app"
  /** The page's widgets changed here ("Move into Rules": a button's older steps become a rule) — applied with the rules. */
  onWidgetsChange?: (widgets: AppWidget[]) => void
  rules: AppRule[]; onChange: (r: AppRule[]) => void
  app: AppDetail; widgets: AppWidget[]; filters: readonly PageFilter[]
  /** This page's own parameters and variables (the app's come from `app`). */
  pageDecls: AppDecls
  /** Stored page rules that could not be read (a newer version saved them, or they are damaged). */
  pageUnreadable?: string[]
  /** Declare a page variable (saved with the page). */
  onDeclarePageVariable: (decl: VariableDecl) => void
  debug: DebugEntry[]; onClearDebug: () => void; onSimulate?: (e: RuleEvent) => void; onAppSaved: () => void
}) {
  const [scope, setScope] = useState<"page" | "app">("page")
  // App variables created here, until the saved app comes back with them.
  const [newAppVars, setNewAppVars] = useState<VariableDecl[]>([])
  const appVars = useMemo(() => [...(app.variables ?? []), ...newAppVars.filter((n) => !(app.variables ?? []).some((v) => v.name === n.name))], [app.variables, newAppVars])
  const decls = useMemo(() => rulesScopeDecls(scope, { params: app.params, variables: appVars }, pageDecls), [scope, app.params, appVars, pageDecls])
  const taken = useMemo(() => [...appVars, ...pageDecls.variables].map((v) => v.name), [appVars, pageDecls.variables])
  const declare = async (where: "page" | "app", decl: VariableDecl): Promise<string | null> => {
    if (where === "page") { onDeclarePageVariable(decl); return null }
    const r = await updateApp(app.id, { variables: [...appVars, decl] })
    if (!r.ok) return r.error
    setNewAppVars((l) => [...l, decl])
    onAppSaved()
    return null
  }
  const [pageDraft, setPageDraft] = useState(rules)
  const [appDraft, setAppDraft] = useState(app.rules ?? [])
  const [widgetsDraft, setWidgetsDraft] = useState(widgets)
  const [sel, setSel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) { setWasOpen(open); if (open) { setPageDraft(rules); setAppDraft(app.rules ?? []); setWidgetsDraft(widgets); setError(null); if (focusRule) { setScope(focusScope); setSel(focusRule) } } }
  const pickers = useQuery({ queryKey: ["apps", "pickers", app.id], enabled: open, staleTime: 60_000, queryFn: async () => (await serverQuery("apps.pickers", { app: app.id })) as { tables: Ctx["tables"] } })
  const list = scope === "page" ? pageDraft : appDraft
  const setList = scope === "page" ? setPageDraft : setAppDraft
  // Rules a widget's own settings imply (older button steps, row actions, reply boxes): listed read-only on the page tab.
  const derived = useMemo(() => (scope === "page" ? derivedRulesOf(widgetsDraft) : []), [scope, widgetsDraft])
  const derivedCurrent = sel?.startsWith(DERIVED_KEY) ? derived.find((r) => `${DERIVED_KEY}${r.id}` === sel) ?? null : null
  const current = derivedCurrent ? null : list.find((r) => r.id === sel) ?? list[0] ?? null
  const ctx: Ctx = { app: app.id, widgets: scope === "page" ? widgetsDraft : [], filters: scope === "page" ? filters : [], pages: app.pages.map((p) => ({ slug: p.slug, title: p.title, filters: p.filters })), decls, tables: pickers.data?.tables ?? [], ruleScope: scope, declare, taken, triggerWidgets: widgetsDraft }
  const phraseCtx = useMemo(() => ({ widgets: widgetsDraft, filters }), [widgetsDraft, filters])
  /** "Move into Rules": the button runs its rules; its steps become a page rule (the same behaviour), selected. */
  const moveDerived = (r: AppRule) => {
    if (r.when.widget == null || r.when.button == null) return
    const moved = moveButtonToRules(widgetsDraft, [...pageDraft, ...appDraft], r.when.widget, r.when.button)
    if (!moved) return
    setWidgetsDraft(moved.widgets)
    setPageDraft([...pageDraft, moved.rules[moved.rules.length - 1]])
    setSel(moved.id)
  }
  const movable = (r: AppRule) => !!onWidgetsChange && r.id.startsWith(BUTTON_RULE_PREFIX) && ["actions", "tiles"].includes(widgetsDraft.find((x) => x.id === r.when.widget)?.type ?? "") && !r.id.endsWith("-empty")
  const problems = useMemo(() => ruleProblems(list, {
    params: decls.params.map((p) => p.name), vars: decls.variables.map((v) => v.name), varTypes: new Map(decls.variables.map((v) => [v.name, v.type])), filters: ctx.filters.map((f) => f.id),
    widgets: new Map(ctx.widgets.map((w) => [w.id, { type: w.type }])), pages: ctx.pages.map((p) => p.slug),
  }).filter((p) => scope === "page" || !/is not on this page/.test(p.message)), [list, decls, ctx.filters, ctx.widgets, ctx.pages, scope])
  const add = (trigger: RuleTrigger = "page_loaded") => {
    // Unique across page and app rules (the actions endpoint tells them apart by id).
    const id = newRuleId([...pageDraft, ...appDraft].map((r) => r.id))
    setList([...list, { id, name: null, enabled: true, when: { type: trigger, ...(trigger === "timer" ? { interval_s: 60 } : {}) }, then: [], on_error_actions: [] }])
    setSel(id)
  }
  const apply = async () => {
    setError(null)
    if (JSON.stringify(appDraft) !== JSON.stringify(app.rules ?? [])) {
      setBusy(true)
      const r = await updateApp(app.id, { rules: appDraft })
      setBusy(false)
      if (!r.ok) { setError(r.error); return }
      onAppSaved()
    }
    if (onWidgetsChange && widgetsDraft !== widgets) onWidgetsChange(widgetsDraft)
    onChange(pageDraft)
    onOpenChange(false)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" title="App rules" description="Everything the page does when something happens — buttons clicked, rows clicked, the page loading — in one place. When something happens, if conditions hold, then run actions in order.">
        <DialogBody>
          <AppDeclsProvider value={decls}>
          <div className="mb-2 flex gap-1" role="tablist">
            {(["page", "app"] as const).map((s) => <Button key={s} role="tab" aria-selected={scope === s} size="sm" variant={scope === s ? "primary" : "ghost"} onClick={() => { setScope(s); setSel(null) }}>{s === "page" ? `This page (${pageDraft.length})` : `Whole app (${appDraft.length})`}</Button>)}
          </div>
          {((scope === "page" ? pageUnreadable : app.rules_unreadable) ?? []).length > 0 && (
            <div role="alert" className="mb-2 rounded-md border border-warning bg-warning-wash px-3 py-2 text-xs text-warning" data-rules-unreadable>
              <p className="font-semibold">Some saved rules could not be read and are not shown — {scope === "page" ? "saving this page" : "changing the app rules"} removes them:</p>
              <ul className="ml-4 list-disc">{(scope === "page" ? pageUnreadable : app.rules_unreadable)!.map((u, i) => <li key={i}>{u}</li>)}</ul>
              <p>They were probably saved by a newer version of UserTasks.</p>
            </div>
          )}
          <div className="grid gap-3 lg:grid-cols-[15rem_minmax(0,1fr)_18rem] 2xl:grid-cols-[18rem_minmax(0,1fr)_24rem] 2xl:gap-5">
            <RulesList rules={list} derived={derived} ctx={phraseCtx} selected={derivedCurrent ? sel : current?.id ?? null} onSelect={setSel} onChange={setList} onAdd={add} canAdd={list.length < 50} />
            <div className="min-w-0">
              {derivedCurrent
                ? <DerivedRuleView rule={derivedCurrent} ctx={phraseCtx} onMove={movable(derivedCurrent) ? () => moveDerived(derivedCurrent) : undefined} />
                : current
                ? <RuleEditor key={`${scope}:${current.id}`} rule={current} ctx={ctx} problems={problems.filter((p) => p.rule === current.id).map((p) => `${p.path ? `${p.path}: ` : ""}${p.message}`)} onChange={(n) => setList(list.map((r) => (r.id === current.id ? n : r)))} />
                : <div className="space-y-1 rounded-md border border-dashed border-border p-4 text-sm text-fg-muted" data-rules-intro>
                    <p className="font-medium text-fg">Rules read like a sentence.</p>
                    <p><strong>When</strong> “Approve” is clicked, <strong>if</strong> the amount is over USD 5,000, <strong>then</strong> ask for a note, start the approval workflow and show “Sent for approval”.</p>
                    <p>Pick a starting point on the left, or add a rule for a button from its settings (“When it is clicked”).</p>
                  </div>}
            </div>
            <DebugPanel debug={debug} onClear={onClearDebug} onSimulate={scope === "page" ? onSimulate : undefined} rules={scope === "page" ? pageDraft : []} />
          </div>
          </AppDeclsProvider>
          {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <span className="mr-auto text-2xs text-fg-muted">Page rules are saved with the page; app rules when you apply.</span>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={busy} onClick={() => void apply()} data-apply-rules>Apply</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { useAppDecls }
