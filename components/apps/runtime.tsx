"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { PromptDialog } from "./prompt-dialog"
import { derivedButtonRules } from "@/lib/apps/button-rules"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { serverQuery } from "@/lib/server-read"
import { revealRunSecretAction, runAppRuleActionAction, storePromptFilesAction } from "@/app/actions/apps"
import { SecretRevealDialog, revealText, type RevealState } from "./secret-reveal-dialog"
import { encodeEventValue, type AppEvent } from "@/lib/apps/events"
import { eventParams, resolveParams } from "@/lib/apps/params"
import { decodeFilterValue, filterParam, type FilterValues } from "@/lib/apps/widgets"
import { actionAt, APP_RULE_LIMITS, listens as rulesListen, runRules, timerRules, WRITE_ACTIONS, type AppRule, type DebugEntry, type EngineEnv, type LeafAction, type RuleAction, type RuleEvent, type RuleOutcome, type RuleTrigger } from "@/lib/apps/rules"
import { optimisticWidgets, resolveOptimistic, type ApplyOptions } from "@/lib/apps/optimistic"
import { toCard } from "@/lib/apps/card-map"
import { applyOptimistic, invalidateSources, registerWidgetSources, sourcesOf } from "./optimistic-cache"
import { APP_RUN_FINISHED_EVENT, pageMounted, trackBackgroundRun, trayDeps, type RunFinishedDetail } from "./action-tray"
import {
  coerceValue, encodeValue, initialVariables, isTemplate, paramsFromQuery, resolveParamValues, resolveTemplate, systemVariables, templateText, urlVariablesFromQuery, varKey,
  withinBudget, type AppScope, type ParamProblem, type TypedValue, type Viewer,
} from "@/lib/apps/variables"
import type { AppDetail, AppPage, OpenMode, PageFilter } from "@/lib/apps/schema"
import type { PanelTarget } from "@/lib/apps/panels"
import { useOpenTarget, type OpenHooks } from "./panels"
import { downloadReportCsv } from "./widgets/kit"
import { askFresh } from "./widgets/fresh"
import { APP_PAGE_REFRESHED_EVENT, type PageRefreshedDetail } from "./page-refresh"
import { previewArgsOf } from "@/lib/apps/versions"
import { useAgentAppScreen } from "./agent-screen"

/**
 * The page runtime of app parameters, variables, system variables and app
 * rules (lib/apps/variables.ts, lib/apps/rules.ts):
 *
 *  - parameters: the app's and the page's, from the URL (?p.<name>=) — or,
 *    for a page opened in a panel, from the opener — typed and validated;
 *  - variables: app variables live for the session (sessionStorage, across
 *    pages); page variables in memory, or in the URL (?v.<name>=) when
 *    declared `url`;
 *  - system variables: the viewer (apps.viewer), dates in their timezone,
 *    workspace, app, page, URL, device, app role;
 *  - widget state: hidden widgets, disabled buttons, last clicked row / card /
 *    segment / tab per widget ({{widget.<id>.selected}}, .tab, .value);
 *  - rules: app rules then page rules, run for every event a widget raises
 *    (useAppDispatch), for filter / parameter / variable changes, page load,
 *    timers (only while the page is visible), forms submitted and panels
 *    closed from targets the app opened; browser actions run here, server
 *    actions through the app actions endpoint (server action
 *    runAppRuleActionAction → lib/services/app-rule-actions.ts);
 *  - a debug log (the builder's rule debug panel).
 */

export interface AppRuntime {
  scope: AppScope
  getScope: () => AppScope
  /** Filter values with template defaults resolved. */
  filters: FilterValues
  hidden: ReadonlySet<string>
  disabled: ReadonlyMap<string, ReadonlySet<number> | "all">
  /** `named`: only rules that name this widget count (F6 wave 3 widgets). */
  listens: (type: RuleTrigger, widget?: string | null, named?: boolean) => boolean
  /** A widget event (after the widget's own actions ran). */
  raiseWidgetEvent: (event: AppEvent) => void
  /** Run the rules for an event; resolves with how each matching rule ended (a reply box keeps its draft when it failed). */
  raise: (event: RuleEvent) => Promise<RuleOutcome[]>
  /** A button / row action / reply whose rule is running (until its run is handed to the background): pending state, no double submit. */
  busy: (widget: string, button?: number | null) => boolean
  /** Set a variable from outside rules (widgets); raises "variable changed". */
  setVariable: (name: string, value: unknown) => string | null
  /** Hooks for targets the app opens (form submitted / panel closed rules). */
  openHooks: OpenHooks
  debug: DebugEntry[]
  clearDebug: () => void
  problems: ParamProblem[]
  rules: AppRule[]
}

const RuntimeContext = createContext<AppRuntime | null>(null)
export const useAppRuntime = () => useContext(RuntimeContext)

const appVarStore = new Map<string, Record<string, TypedValue>>()
const storeKey = (app: string) => `ut:apps:vars:${app}`
function loadAppVars(app: string): Record<string, TypedValue> | null {
  if (appVarStore.has(app)) return appVarStore.get(app)!
  try { const raw = window.sessionStorage.getItem(storeKey(app)); return raw ? JSON.parse(raw) : null } catch { return null }
}
function saveAppVars(app: string, v: Record<string, TypedValue>) {
  appVarStore.set(app, v)
  try { window.sessionStorage.setItem(storeKey(app), JSON.stringify(v)) } catch { /* storage unavailable */ }
}

function useMobile(): boolean {
  const [m, setM] = useState(false)
  useEffect(() => {
    const q = window.matchMedia("(max-width: 640px)")
    const u = () => setM(q.matches)
    u(); q.addEventListener("change", u)
    return () => q.removeEventListener("change", u)
  }, [])
  return m
}

const TONE_BOX: Record<string, string> = {
  danger: "border-danger bg-danger-wash text-danger", warning: "border-warning bg-warning-wash text-warning",
  success: "border-success bg-success-wash text-success", info: "border-border bg-elevated text-fg",
}

const text = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))

/** Where an action sits in its rule (then.N, then.N.then.M / else.M, on_error.N) — by identity. */
export function actionPath(rule: AppRule, action: unknown): string | null {
  for (const [i, a] of rule.then.entries()) {
    if (a === action) return `then.${i}`
    if (a.type === "confirm") {
      const t = a.then.indexOf(action as never); if (t >= 0) return `then.${i}.then.${t}`
      const e = a.else.indexOf(action as never); if (e >= 0) return `then.${i}.else.${e}`
    }
  }
  const o = rule.on_error_actions.indexOf(action as never)
  return o >= 0 ? `on_error.${o}` : null
}

/** An app event (lib/apps/events.ts) → the rule event it triggers. */
export function ruleEventOf(e: AppEvent): RuleEvent {
  switch (e.type) {
    // F6: the click's extra data (label, count, series, column, cell…) as {{event.*}}; it never overrides widget / value / row / card.
    case "row_click": return { type: "row_click", widget: e.widget, ...(e.named ? { named: true } : {}), payload: { ...(e.extra ?? {}), widget: e.widget, value: e.value === null ? null : encodeEventValue(e.value), row: e.row ?? {} } }
    case "card_click": return { type: "card_click", widget: e.widget, ...(e.named ? { named: true } : {}), payload: { ...(e.extra ?? {}), widget: e.widget, value: e.value === null ? null : encodeEventValue(e.value), card: e.card ?? {}, row: e.row ?? e.card ?? {} } }
    case "segment_click": return { type: "segment_click", widget: e.widget, ...(e.named ? { named: true } : {}), payload: { ...(e.extra ?? {}), widget: e.widget, value: e.value === null ? null : encodeEventValue(e.value) } }
    case "button_click": return { type: "button_click", widget: e.widget, button: e.index, payload: { widget: e.widget, index: e.index, label: e.label } }
    case "form_submitted": return { type: "form_submitted", widget: e.widget, form_id: e.form, payload: { widget: e.widget, form_id: e.form, submission_id: e.submission_id ?? null, values: e.values ?? {} } }
    case "tab_changed": return { type: "tab_changed", widget: e.widget, payload: { widget: e.widget, tab: e.tab } }
    case "filter_changed": return { type: "filter_changed", filter: e.filter, payload: { filter: e.filter, value: e.value === null ? null : encodeEventValue(e.value) } }
  }
}

export function AppRuntimeProvider({ app, page, values, setValue, preview = false, given, embed = false, base = "/apps", children }: {
  app: AppDetail
  page: AppPage
  values: FilterValues
  setValue?: (id: string, v: FilterValues[string]) => void
  preview?: boolean
  /** A page opened in a panel: its parameters from the opener (else the URL's ?p.<name>=). */
  given?: Record<string, string> | null
  embed?: boolean
  base?: string
  children: (rt: AppRuntime) => ReactNode
}) {
  const sp = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const client = useQueryClient()
  const opener = useOpenTarget()
  const mobile = useMobile()
  const inPanel = !!given
  const appParams = useMemo(() => app.params ?? [], [app.params])
  const pageParams = useMemo(() => page.layout.params ?? [], [page.layout.params])
  const pageVarDecls = useMemo(() => page.layout.variables ?? [], [page.layout.variables])
  const appVarDecls = useMemo(() => app.variables ?? [], [app.variables])
  const rules = useMemo(() => [...(app.rules ?? []), ...(page.layout.rules ?? []), ...derivedButtonRules(page.layout)], [app.rules, page.layout])
  // Page rules for the actions endpoint: the saved ones AND the ones the page's buttons / row actions
  // imply (derivedButtonRules) — the server looks those up on the page, not among the app's rules.
  const pageRuleIds = useMemo(() => new Set([...(page.layout.rules ?? []), ...derivedButtonRules(page.layout)].map((r) => r.id)), [page.layout])

  const viewerQ = useQuery({
    queryKey: ["apps", "viewer", app.id],
    queryFn: async () => (await serverQuery("apps.viewer", { app: app.id })) as { user: Viewer; workspace: { id: string; name: string | null } },
    staleTime: 300_000, retry: false,
  })
  const query = useMemo(() => Object.fromEntries([...sp.entries()].filter(([k]) => !k.startsWith("f.") && !k.startsWith("v.") && k !== "panel" && k !== "edit").map(([k, v]) => [k, v.slice(0, 400)])), [sp])
  const sys = useMemo(() => systemVariables({
    user: viewerQ.data?.user ?? null, workspace: viewerQ.data?.workspace ?? null,
    app: { id: app.id, slug: app.slug, name: app.name }, page: { id: page.id, slug: page.slug, name: page.title },
    query, mobile, app_role: app.app_role,
  }), [viewerQ.data, app.id, app.slug, app.name, page.id, page.slug, page.title, query, mobile, app.app_role])

  // Parameters: declared names only, typed.
  const givenParams = useMemo(() => (given ? { ...given } : paramsFromQuery([...appParams, ...pageParams], (k) => sp.get(k))), [given, sp, appParams, pageParams])
  const baseScope = useMemo<AppScope>(() => ({ param: {}, var: {}, sys, filter: {} }), [sys])
  const { values: paramValues, problems } = useMemo(() => resolveParamValues([...appParams, ...pageParams], givenParams, baseScope), [appParams, pageParams, givenParams, baseScope])

  // Variables.
  const [appVars, setAppVars] = useState<Record<string, TypedValue>>(() => ({ ...initialVariables(appVarDecls, baseScope), ...(typeof window !== "undefined" ? loadAppVars(app.id) ?? {} : {}) }))
  const [pageVars, setPageVars] = useState<Record<string, TypedValue>>(() => ({ ...initialVariables(pageVarDecls, { ...baseScope, param: paramValues }), ...(inPanel ? {} : urlVariablesFromQuery(pageVarDecls, (k) => sp.get(k))) }))
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [disabled, setDisabled] = useState<Map<string, Set<number> | "all">>(new Map())
  const [widgetState, setWidgetState] = useState<Record<string, Record<string, unknown>>>({})
  const [debug, setDebug] = useState<DebugEntry[]>([])
  const [confirm, setConfirm] = useState<{ title: string; message: string; label: string; resolve: (ok: boolean) => void } | null>(null)
  const [prompt, setPrompt] = useState<{ config: Extract<LeafAction, { type: "prompt" }>; resolve: (v: Record<string, string> | null) => void; row?: Record<string, unknown> | null; workflowId?: string | null } | null>(null)
  // sticky: the "Saving…" toast of a write in flight (replaced by the outcome, never timed out).
  const [toast, setToast] = useState<{ text: string; tone: string; sticky?: boolean } | null>(null)
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set())
  const mounted = useRef(true)
  // "Show a message" as a banner (top of the page, until dismissed) or a dialog (OK; the rule waits for it).
  const [banners, setBanners] = useState<Array<{ id: number; title: string | null; text: string; tone: string }>>([])
  const [notice, setNotice] = useState<{ title: string | null; text: string; tone: string; resolve: () => void } | null>(null)
  // A run's one-time secret (reveal_secret): only in this dialog's state, dropped when it closes.
  const [reveal, setReveal] = useState<RevealState | null>(null)
  const bannerSeq = useRef(0)

  // Filters: template defaults resolved against params / variables / system.
  const filters = useMemo<FilterValues>(() => {
    const s: AppScope = { param: paramValues, var: { ...appVars, ...pageVars }, sys, filter: {} }
    return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, isTemplate(v) ? (templateText(v, s) || null) : v]))
  }, [values, paramValues, appVars, pageVars, sys])

  const scope = useMemo<AppScope>(() => ({ param: paramValues, var: { ...appVars, ...pageVars }, sys, filter: filters as Record<string, unknown>, widget: widgetState }), [paramValues, appVars, pageVars, sys, filters, widgetState])
  const scopeRef = useRef(scope)
  const varsRef = useRef({ app: appVars, page: pageVars })
  useEffect(() => { scopeRef.current = scope; varsRef.current = { app: appVars, page: pageVars } })
  const getScope = useCallback(() => scopeRef.current, [])

  const log = useCallback((e: DebugEntry) => setDebug((d) => [...d, e].slice(-APP_RULE_LIMITS.debug)), [])

  /** Set a variable synchronously in the ref (later actions read it) and in state. */
  const assign = useCallback((name: string, value: unknown): { changed: boolean; previous?: unknown; error?: string } => {
    const pageDecl = pageVarDecls.find((d) => d.name === name)
    const decl = pageDecl ?? appVarDecls.find((d) => d.name === name)
    if (!decl) return { changed: false, error: `Unknown variable “${name}” (declare it on the page or the app)` }
    const typed = coerceValue(decl.type, value)
    if (typed === undefined) return { changed: false, error: `“${text(value).slice(0, 40)}” is not a valid ${decl.type} for ${name}` }
    // Variables kept in the address stay small (8 KB); in-memory ones may hold more (lib/apps/variables.ts).
    if (pageDecl?.url && !withinBudget(typed)) return { changed: false, error: `The value is too large for ${name}, which is kept in the address — keep part of it, or turn off “In URL”` }
    const cur = varsRef.current
    const previous = pageDecl ? cur.page[name] : cur.app[name]
    if (JSON.stringify(previous ?? null) === JSON.stringify(typed ?? null)) return { changed: false, previous }
    if (pageDecl) {
      const next = { ...cur.page, [name]: typed }
      varsRef.current = { ...cur, page: next }
      setPageVars(next)
    } else {
      const next = { ...cur.app, [name]: typed }
      varsRef.current = { ...cur, app: next }
      setAppVars(next)
      saveAppVars(app.id, next)
    }
    scopeRef.current = { ...scopeRef.current, var: { ...varsRef.current.app, ...varsRef.current.page } }
    return { changed: true, previous }
  }, [pageVarDecls, appVarDecls, app.id])

  // URL-persisted page variables.
  useEffect(() => {
    if (inPanel || preview) return
    const shared = pageVarDecls.filter((d) => d.url)
    if (!shared.length) return
    const next = new URLSearchParams(sp.toString())
    let changed = false
    for (const d of shared) {
      const v = encodeValue(pageVars[d.name])
      if ((next.get(varKey(d.name)) ?? "") !== v) { changed = true; if (v) next.set(varKey(d.name), v.slice(0, 2000)); else next.delete(varKey(d.name)) }
    }
    if (changed) router.replace(`${pathname}?${next.toString()}`, { scroll: false })
  }, [pageVars]) // eslint-disable-line react-hooks/exhaustive-deps

  // Hooks for targets the app opens: stable, calling the latest raise (set in an effect below).
  const raiseRef = useRef<(e: RuleEvent) => Promise<unknown>>(async () => [])
  const openHooks = useMemo<OpenHooks>(() => ({
    onSubmitted: (r) => { void raiseRef.current({ type: "form_submitted", form_id: r.form_id, payload: { form_id: r.form_id, submission_id: r.submission_id, values: r.values } }) },
    onClosed: (t) => { void raiseRef.current({ type: "panel_closed", payload: { kind: t.t, id: t.t === "page" ? t.slug : t.t === "record" ? t.table : t.id } }) },
  }), [])
  /** A control's current value (read_control): an Input's variable, a Heading / Rich text widget's text, a clicked widget's last row / card / segment / tab. */
  const readControl = useCallback((id: string, s: AppScope): unknown => {
    const w = page.layout.widgets.find((x) => x.id === id)
    if (!w) throw new Error(`No widget ${id} on this page`)
    const state = (s.widget?.[id] ?? {}) as { text?: unknown; value?: unknown; selected?: unknown; tab?: unknown }
    const c = w.config as Record<string, unknown>
    if (w.type === "input") return c.variable ? (s.var as Record<string, unknown>)[c.variable as string] ?? null : null
    if (w.type === "heading") return typeof state.text === "string" ? state.text : templateText(String(c.text ?? ""), s)
    if (w.type === "text") return typeof state.text === "string" ? state.text : templateText(String(c.html ?? ""), s).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
    if (w.type === "tabs") return state.tab ?? null
    return state.selected ?? state.value ?? null
  }, [page.layout.widgets])
  const controlOf = useCallback((id: string) => {
    const w = page.layout.widgets.find((x) => x.id === id)
    return w ? { type: w.type, variable: w.type === "input" ? ((w.config as { variable?: string | null }).variable ?? null) : null } : null
  }, [page.layout.widgets])
  const runClient = useCallback(async (action: LeafAction | Extract<RuleAction, { type: "confirm" }>, s: AppScope, rule?: AppRule): Promise<unknown> => {
    const tpl = (t: string | null | undefined) => (t ? resolveTemplate(t, s) : null)
    // The whole event (row / card values by column and as row.<col> / card.<col>, plus value, label…): F6.
    const ctxFor = () => ({ filters: s.filter as Record<string, unknown>, scope: s, event: eventParams(s.event as Record<string, unknown> | undefined) })
    switch (action.type) {
      case "noop": return null
      case "set_filter": {
        const def = page.filters.find((f) => f.id === action.filter) as PageFilter | undefined
        if (!def) throw new Error(`No filter ${action.filter} on this page`)
        const v = decodeFilterValue(def.kind, text(tpl(action.value)))
        setValue?.(action.filter, v)
        return v
      }
      case "clear_filters":
        for (const f of page.filters) if (!action.filters.length || action.filters.includes(f.id)) setValue?.(f.id, null)
        return null
      case "open_target": {
        const t = action.target
        let target: PanelTarget
        const mode: OpenMode = (action.open_mode as OpenMode | null | undefined) ?? { mode: t.kind === "page" ? "navigate" : t.kind === "report" || t.kind === "record" ? "panel_right" : "modal", width: "md", motion: "auto" }
        if (t.kind === "url") {
          const url = text(tpl(t.url))
          if (!/^(https:\/\/|mailto:|\/(?!\/))/i.test(url)) throw new Error("Only https://, mailto: or /paths can be opened")
          if (mode.mode === "navigate" && url.startsWith("/")) router.push(url); else window.open(url, "_blank", "noopener,noreferrer")
          return url
        }
        if (t.kind === "form") target = { t: "form", id: t.form_id, params: resolveParams(t.params, ctxFor()) }
        else if (t.kind === "page") {
          const f = Object.fromEntries(Object.entries(t.filters ?? {}).map(([k, v]) => [k, text(tpl(v))]).filter(([, v]) => v))
          const p = resolveParams(t.params, ctxFor())
          target = { t: "page", slug: t.page_slug, ...(Object.keys(f).length ? { filters: f } : {}), ...(Object.keys(p).length ? { params: p } : {}), ...(t.app ? { app: t.app } : {}) }
        } else if (t.kind === "report") target = { t: "report", id: t.report_id }
        else if (t.kind === "record") target = { t: "record", table: t.table_id, row: t.row_id ? text(tpl(t.row_id)) || null : null }
        else target = { t: "workflow", id: t.workflow_id }
        const m = embed && mode.mode === "navigate" ? { ...mode, mode: "tab" as const } : mode
        opener?.open(target, m, action.title ? text(tpl(action.title)) : undefined, openHooks)
        return target.t === "form" ? { form_id: target.id, params: target.params ?? {} } : target
      }
      case "close_panel": opener?.close?.(action.all); return null
      case "navigate": {
        // A background run's rest after the person left the page: never pull them back.
        if (!mounted.current) return null
        const qs = new URLSearchParams([
          ...Object.entries(action.filters ?? {}).map(([k, v]) => [filterParam(k), text(tpl(v))] as [string, string]).filter(([, v]) => v),
          ...Object.entries(resolveParams(action.params, ctxFor())).map(([k, v]) => [`p.${k}`, v] as [string, string]),
        ]).toString()
        router.push(`${base}/${action.app || app.slug}/${action.page_slug}${qs ? `?${qs}` : ""}`)
        return null
      }
      case "refresh":
        // The page was left (a background run's rest): every widget reading what this page shows is read fresh where it is now.
        if (!mounted.current) { invalidateSources(client, sourcesOf(app.id, page.id, action.widgets.length ? action.widgets : page.layout.widgets.map((w) => w.id)), action.widgets.length ? null : app.id); return null }
        askFresh(app.id, action.widgets)
        if (!action.widgets.length) await client.invalidateQueries({ queryKey: ["apps", "widget", app.id] })
        else await Promise.all(action.widgets.map((w) => client.invalidateQueries({ predicate: (q) => q.queryKey[0] === "apps" && q.queryKey[1] === "widget" && q.queryKey[4] === w })))
        return null
      case "set_visibility":
        setHidden((h) => { const n = new Set(h); for (const w of action.widgets) { const hide = action.visible === "hide" || (action.visible === "toggle" && !n.has(w)); if (hide) n.add(w); else n.delete(w) } return n })
        return null
      case "set_enabled":
        setDisabled((d) => {
          const n = new Map(d)
          const cur = n.get(action.widget)
          if (action.button === null || action.button === undefined) { if (action.enabled) n.delete(action.widget); else n.set(action.widget, "all"); return n }
          const set = new Set(cur === "all" || !cur ? [] : cur)
          if (action.enabled) set.delete(action.button); else set.add(action.button)
          if (set.size) n.set(action.widget, set); else n.delete(action.widget)
          return n
        })
        return null
      case "message": {
        const msg = templateText(action.text, s)
        const title = action.title ? templateText(action.title, s) || null : null
        // The page was left: the action tray's toast.
        if (!mounted.current) { if (msg.trim()) trayDeps.toast({ tone: action.tone === "danger" ? "error" : action.tone === "success" ? "success" : "info", title: title ?? msg, body: title ? msg : null }); return msg }
        if (action.display === "banner") {
          const id = ++bannerSeq.current
          // The same message again replaces the earlier one; at most three at a time.
          setBanners((b) => [...b.filter((x) => x.text !== msg || x.title !== title), { id, title, text: msg, tone: action.tone }].slice(-3))
        } else if (action.display === "dialog") {
          await new Promise<void>((resolve) => setNotice({ title, text: msg, tone: action.tone, resolve }))
        } else setToast({ text: title ? `${title}: ${msg}` : msg, tone: action.tone })
        return msg
      }
      case "prompt": {
        if (!mounted.current) return null
        const config = { ...action, title: templateText(action.title, s), message: action.message ? templateText(action.message, s) : null, fields: action.fields.map((f) => ({ ...f, default: f.default ? templateText(f.default, s) : f.default })) }
        // The row a row action was clicked on: {{row.x}} in an email preview's inputs.
        const row = (s.event as { row?: unknown } | null | undefined)?.row
        // The workflow the rule starts after the prompt: file fields upload to its start (its attachments inputs).
        const starts = (rule?.then ?? []).find((a) => (a as { type?: string }).type === "start_workflow") as { workflow_id?: string } | undefined
        const values = await new Promise<Record<string, string> | null>((resolve) => setPrompt({ config, resolve, row: row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : null, workflowId: starts?.workflow_id ?? null }))
        // File fields with a destination: the server sends the uploads to the connector's storage (saved config) — the value becomes the URLs (kept + new).
        const dest = values ? action.fields.filter((f) => f.kind === "file" && f.destination && values[f.name]) : []
        if (values && dest.length && rule) {
          if (preview) throw new Error("Uploading files runs from the saved page — save, then try it on the page")
          const path = actionPath(rule, action)
          if (!path) throw new Error("The prompt could not be found in its saved rule")
          for (const f of dest) {
            const r = await storePromptFilesAction(app.id, { page: pageRuleIds.has(rule.id) ? page.id : null, rule_id: rule.id, path, field: f.name, file_ids: values[f.name].split(",").filter(Boolean), values: Object.fromEntries(Object.entries(values).filter(([k]) => k !== f.name)), ...(previewArgsOf(app).draft || previewArgsOf(app).as_role ? { preview: previewArgsOf(app) } : {}) })
            if (!r.ok) throw new Error(r.error)
            let kept: string[] = []
            try { kept = values[`${f.name}_kept`] ? JSON.parse(values[`${f.name}_kept`]) as string[] : [] } catch { kept = [] }
            values[`${f.name}_files`] = values[f.name]
            values[f.name] = JSON.stringify([...kept, ...r.data.urls])
          }
        }
        return values
      }
      case "confirm":
        if (!mounted.current) return false
        return new Promise<boolean>((resolve) => setConfirm({ title: templateText(action.title, s), message: templateText(action.message, s), label: action.confirm_label || "Continue", resolve }))
      case "copy": {
        const t = templateText(action.text, s)
        try { await navigator.clipboard?.writeText(t) } catch { /* clipboard permission */ }
        setToast({ text: "Copied.", tone: "success" })
        return t
      }
      case "download_report": await downloadReportCsv(action.report_id, "report"); return null
      case "reveal_secret": {
        // The value goes to the dialog only — never the rule's results, the debug panel, a toast or a variable.
        const runId = templateText(action.run_id, s).trim()
        if (!runId) throw new Error("The run didn’t start, so there is no secret to show")
        const r = await revealRunSecretAction(runId, action.variable)
        if (!r.ok) throw new Error(r.error)
        await new Promise<void>((resolve) => setReveal({ title: templateText(action.title, s) || "Copy it now", message: action.message ? templateText(action.message, s) : "", value: revealText(r.data.value, action.snippet), copyLabel: action.copy_label || "Copy", resolve }))
        return { revealed: action.variable }
      }
      case "set_control": {
        // Heading / Rich text: their text (Inputs are set by the engine through their variable).
        const w = page.layout.widgets.find((x) => x.id === action.widget)
        if (!w) throw new Error(`No widget ${action.widget} on this page`)
        if (w.type === "input") throw new Error(`The input ${action.widget} has no variable — choose one in its settings`)
        if (w.type !== "heading" && w.type !== "text") throw new Error(`${action.widget} can’t be set (use an Input, Heading or Rich text widget)`)
        const v = text(tpl(action.value)).slice(0, 4000)
        const state = { ...(scopeRef.current.widget?.[w.id] ?? {}), text: v }
        setWidgetState((ws) => ({ ...ws, [w.id]: { ...(ws[w.id] ?? {}), text: v } }))
        scopeRef.current = { ...scopeRef.current, widget: { ...(scopeRef.current.widget ?? {}), [w.id]: state } }
        return v
      }
      case "read_control": return readControl(action.widget, s)
      default: throw new Error(`${action.type} runs on the server`)
    }
  }, [page.filters, page.layout.widgets, page.id, setValue, router, opener, embed, base, app, client, openHooks, readControl, preview, pageRuleIds])

  const runServer = useCallback(async (rule: AppRule, path: string, slots: Record<string, string>, eventKey?: string): Promise<unknown> => {
    if (preview) throw new Error("Server actions run from the saved page — save, then try it on the page")
    // One key per user action (a reply's Send) and action: a repeat of the same send replays instead of running twice.
    const key = eventKey ? `${eventKey}-${path}`.slice(0, 100) : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    // Editors previewing the draft run the draft's rule; everyone else the published one.
    const args = previewArgsOf(app)
    // Immediate feedback for a write: "Saving…" (or the action's pending_message; "" for none) until the outcome replaces it.
    const act = actionAt(rule, path) as (RuleAction & { pending_message?: string | null }) | null
    const pendingText = act && WRITE_ACTIONS.has(act.type) && act.pending_message !== "" ? (act.pending_message ? templateText(act.pending_message, scopeRef.current) : "Saving…") : null
    const pendingToast = pendingText ? { text: pendingText, tone: "info", sticky: true } : null
    if (pendingToast && mounted.current) setToast(pendingToast)
    const clearPending = () => { if (pendingToast) setToast((t) => (t === pendingToast ? null : t)) }
    try {
      const r = await runAppRuleActionAction(app.id, { page: pageRuleIds.has(rule.id) ? page.id : null, rule_id: rule.id, path, values: slots, idempotency_key: key, ...(args.draft || args.as_role ? { preview: args } : {}) })
      if (!r.ok) { clearPending(); throw new Error(r.error) }
      const result = (r.data as { result: unknown }).result
      // A background run: the action tray shows it from here.
      if ((result as { background?: boolean } | null)?.background) clearPending()
      return result
    } catch (e) { clearPending(); throw e }
  }, [preview, app, page.id, pageRuleIds])

  /** Optimistic changes of a write (lib/apps/optimistic.ts): variables and the target widgets' cached reads, at once. */
  const optimistic = useCallback<NonNullable<EngineEnv["optimistic"]>>((config, s) => {
    const resolved = resolveOptimistic(config, (t) => resolveTemplate(t, s), `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`)
    const previous: Array<[string, unknown]> = []
    for (const [name, value] of Object.entries(resolved.vars)) {
      const before = varsRef.current.page[name] ?? varsRef.current.app[name]
      const r = assign(name, value)
      if (r.changed) previous.push([name, before ?? null])
    }
    const options = new Map<string, ApplyOptions>()
    for (const id of optimisticWidgets(config)) {
      const w = page.layout.widgets.find((x) => x.id === id)
      if (w?.type === "card_view") options.set(id, { card: (record, cid) => toCard(record, cid, w.config as never, [], { rowKeys: "all" }) as unknown as Record<string, unknown> })
    }
    const cache = applyOptimistic(client, { app: app.id, page: page.id, ops: resolved.ops, options })
    return {
      done: () => cache.done(),
      fail: (message: string) => {
        cache.fail()
        for (const [name, before] of previous.reverse()) assign(name, before)
        const text = message || "That didn’t work"
        if (mounted.current) setToast({ text, tone: "danger" })
        else trayDeps.toast({ tone: "error", title: "That didn’t work", body: text })
      },
    }
  }, [assign, client, app.id, page.id, page.layout.widgets])

  /** A background run: tracked by the action tray (for the whole tab); resolves with the finished run's result. */
  const awaitRun = useCallback<NonNullable<EngineEnv["awaitRun"]>>((started, info) => {
    const targets = optimisticWidgets((info.action as { optimistic?: never }).optimistic)
    const origin = info.event.widget ? [info.event.widget] : []
    const ids = targets.length || origin.length ? [...targets, ...origin] : page.layout.widgets.map((w) => w.id)
    const label = typeof info.event.payload?.label === "string" && info.event.payload.label ? info.event.payload.label : (info.rule.name || "Action").replace(/\s*\((button|tile|row action|reply box)\)$/, "")
    return trackBackgroundRun(client, { ticket: started.ticket, label, app: app.id, page: page.id, rule: info.rule.id, widget: info.event.widget ?? null, button: info.event.button ?? null, sources: sourcesOf(app.id, page.id, ids) })
  }, [client, app.id, page.id, page.layout.widgets])

  const env = useMemo<EngineEnv>(() => ({ scope: getScope, setVariable: assign, runClient, runServer, controlOf, log, optimistic, awaitRun }), [getScope, assign, runClient, runServer, controlOf, log, optimistic, awaitRun])
  const raise = useCallback(async (event: RuleEvent) => {
    // The control that raised it shows its pending state until the rule is done or its run went to the background.
    const busyKey = event.widget && (event.type === "button_click" || event.type === "row_action" || event.type === "reply_sent") ? `${event.widget}:${event.button ?? ""}` : null
    if (busyKey) setBusyKeys((b) => new Set(b).add(busyKey))
    const outcomes: RuleOutcome[] = []
    try { await runRules(rules, event, env, 0, outcomes) } finally {
      if (busyKey) setBusyKeys((b) => { const n = new Set(b); n.delete(busyKey); return n })
      // A waited write's "Saving…" left behind (no message replaced it): gone now.
      setToast((t) => (t?.sticky ? null : t))
    }
    return outcomes
  }, [rules, env])

  useEffect(() => { raiseRef.current = raise }, [raise])

  const raiseWidgetEvent = useCallback((e: AppEvent) => {
    if (e.type === "row_click" || e.type === "card_click" || e.type === "segment_click" || e.type === "tab_changed") {
      const v = e.type === "tab_changed" ? { tab: e.tab } : { value: e.value === null ? null : encodeEventValue(e.value), selected: e.type === "row_click" ? e.row ?? null : e.type === "card_click" ? e.card ?? null : null }
      setWidgetState((w) => ({ ...w, [e.widget]: { ...(w[e.widget] ?? {}), ...v } }))
      scopeRef.current = { ...scopeRef.current, widget: { ...(scopeRef.current.widget ?? {}), [e.widget]: { ...(scopeRef.current.widget?.[e.widget] ?? {}), ...v } } }
    }
    if (e.type === "filter_changed") return // raised from the filter values themselves
    void raise(ruleEventOf(e))
  }, [raise])

  const setVariable = useCallback((name: string, value: unknown) => {
    const r = assign(name, value)
    if (r.changed) void raise({ type: "variable_changed", variable: `var.${name}`, payload: { name, value, previous: r.previous ?? null } })
    return r.error ?? null
  }, [assign, raise])

  // Filter and parameter changes.
  const prevFilters = useRef<FilterValues | null>(null)
  useEffect(() => {
    const prev = prevFilters.current
    prevFilters.current = filters
    if (!prev) return
    for (const k of new Set([...Object.keys(prev), ...Object.keys(filters)])) {
      if (JSON.stringify(prev[k] ?? null) === JSON.stringify(filters[k] ?? null)) continue
      const enc = (v: FilterValues[string]) => (v === null || v === undefined ? null : encodeEventValue(v))
      void raise({ type: "filter_changed", filter: k, payload: { filter: k, value: enc(filters[k]), previous: enc(prev[k]) } })
    }
  }, [filters, raise])
  const prevParams = useRef<Record<string, TypedValue> | null>(null)
  useEffect(() => {
    const prev = prevParams.current
    prevParams.current = paramValues
    if (!prev) return
    for (const k of Object.keys(paramValues)) {
      if (JSON.stringify(prev[k] ?? null) === JSON.stringify(paramValues[k] ?? null)) continue
      void raise({ type: "variable_changed", variable: `param.${k}`, payload: { name: k, value: paramValues[k], previous: prev[k] ?? null } })
    }
  }, [paramValues, raise])

  // Page loaded: once, after the viewer's profile (system variables) settles.
  const loaded = useRef(false)
  useEffect(() => {
    if (loaded.current || viewerQ.isPending) return
    loaded.current = true
    void raise({ type: "page_loaded", payload: { page: page.slug } })
  }, [viewerQ.isPending, raise, page.slug])

  // Page refreshed (the app header's Refresh, after the widgets read again): the page's "Page refreshed" rules.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<PageRefreshedDetail>).detail
      if (d?.app === app.id) void raise({ type: "page_refreshed", payload: { page: page.slug, at: d.at } })
    }
    window.addEventListener(APP_PAGE_REFRESHED_EVENT, on)
    return () => window.removeEventListener(APP_PAGE_REFRESHED_EVENT, on)
  }, [app.id, page.slug, raise])

  // Timers: bounded, only while the page is visible.
  useEffect(() => {
    const timers = timerRules(rules).map(({ rule, ms }) => setInterval(() => {
      if (document.visibilityState !== "visible") return
      void runRules([rule], { type: "timer", payload: { at: new Date().toISOString() } }, env)
    }, ms))
    return () => timers.forEach(clearInterval)
  }, [rules, env])

  useEffect(() => { if (!toast || toast.sticky) return; const t = setTimeout(() => setToast(null), 4000); return () => clearTimeout(t) }, [toast])

  // On screen: background runs started here finish here (their rules' rest); the page's widgets' sources for cross-page invalidation.
  useEffect(() => { mounted.current = true; const off = pageMounted(page.id); return () => { mounted.current = false; off() } }, [page.id])
  useEffect(() => { registerWidgetSources(app.id, page.id, page.layout.widgets) }, [app.id, page.id, page.layout.widgets])
  // "Background run finished": this page's own runs (every rule), and other pages' runs of this app (app rules).
  const appRuleIds = useMemo(() => new Set((app.rules ?? []).map((r) => r.id)), [app.rules])
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<RunFinishedDetail>).detail
      if (!d || d.app !== app.id) return
      const r = d.result
      const event: RuleEvent = { type: "run_finished", widget: d.widget, button: d.button, payload: { run_id: r.run_id ?? null, status: r.status ?? null, ok: !r.error && r.status !== "failed" && r.result_ok !== false && r.result_ok !== "false", message: r.result_message ?? null, error: r.error ?? null, result: r, widget: d.widget, index: d.button, label: d.label, rule: d.rule } }
      if (d.page === page.id) void runRules(rules, event, env)
      else void runRules(rules.filter((x) => appRuleIds.has(x.id)), event, env)
    }
    window.addEventListener(APP_RUN_FINISHED_EVENT, on)
    return () => window.removeEventListener(APP_RUN_FINISHED_EVENT, on)
  }, [app.id, page.id, rules, env, appRuleIds])

  const rt = useMemo<AppRuntime>(() => ({
    scope, getScope, filters, hidden, disabled, listens: (type, widget, named) => rulesListen(rules, type, widget, named), raiseWidgetEvent, raise, setVariable,
    busy: (widget, button) => busyKeys.has(`${widget}:${button ?? ""}`),
    openHooks, debug, clearDebug: () => setDebug([]), problems, rules,
  }), [scope, getScope, filters, hidden, disabled, rules, raiseWidgetEvent, raise, setVariable, busyKeys, openHooks, debug, problems])
  // The Agent sees this page's current values, record, selections and tabs (components/apps/agent-screen.ts).
  useAgentAppScreen({ app, page, scope, filters, hidden, inPanel, preview })

  return (
    <RuntimeContext.Provider value={rt}>
      {problems.length > 0 && !preview && (
        <p role="alert" className="rounded-md border border-warning bg-warning-wash px-3 py-1.5 text-xs text-warning" data-param-problems>{problems.map((p) => p.message).join(" · ")}</p>
      )}
      {banners.length > 0 && (
        <div className="space-y-1.5" data-app-banners>
          {banners.map((b) => (
            <div key={b.id} role={b.tone === "danger" || b.tone === "warning" ? "alert" : "status"} data-app-banner={b.tone}
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${TONE_BOX[b.tone] ?? TONE_BOX.info}`}>
              <div className="min-w-0 flex-1">{b.title && <p className="font-semibold">{b.title}</p>}<p className="whitespace-pre-line">{b.text}</p></div>
              <button type="button" aria-label="Dismiss" className="shrink-0 rounded px-1 text-base leading-none opacity-70 hover:opacity-100" onClick={() => setBanners((l) => l.filter((x) => x.id !== b.id))}>×</button>
            </div>
          ))}
        </div>
      )}
      {/* eslint-disable-next-line react-hooks/refs -- rt.getScope reads a ref, but only in event handlers and rule runs, never while rendering */}
      {children(rt)}
      {toast && (
        <div role="status" aria-live="polite" data-app-toast={toast.tone}
          className={`fixed bottom-4 left-1/2 z-[1000] -translate-x-1/2 rounded-lg border px-4 py-2 text-sm shadow-elev-3 ${TONE_BOX[toast.tone] ?? TONE_BOX.info}`}>
          {toast.text}
        </div>
      )}
      <PromptDialog prompt={prompt?.config ?? null} onDone={(v) => { prompt?.resolve(v); setPrompt(null) }} source={{ app: app.id, page: page.id, filters: filters as Record<string, unknown>, row: prompt?.row ?? null, draft: preview, workflowId: prompt?.workflowId ?? null }} />
      <ConfirmDialog open={!!confirm} onOpenChange={(o) => { if (!o && confirm) { confirm.resolve(false); setConfirm(null) } }}
        title={confirm?.title ?? ""} description={confirm?.message ?? ""} confirmLabel={confirm?.label ?? "Continue"}
        onConfirm={() => { confirm?.resolve(true); setConfirm(null) }} />
      <SecretRevealDialog state={reveal} onClose={() => setReveal(null)} />
      <Dialog open={!!notice} onOpenChange={(o) => { if (!o && notice) { notice.resolve(); setNotice(null) } }}>
        <DialogContent size="sm" title={notice?.title || (notice?.tone === "danger" ? "Something went wrong" : notice?.tone === "warning" ? "Please note" : notice?.tone === "success" ? "Done" : "Message")}>
          <DialogBody><p className="whitespace-pre-line text-sm text-fg" data-app-message-dialog={notice?.tone}>{notice?.text}</p></DialogBody>
          <DialogFooter><Button autoFocus onClick={() => { notice?.resolve(); setNotice(null) }}>OK</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </RuntimeContext.Provider>
  )
}
