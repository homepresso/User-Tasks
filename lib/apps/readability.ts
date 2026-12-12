/**
 * App readability checks (pure, client-safe): what makes an app hard to
 * follow for the person who opens it in the builder — the app-wide
 * companions of the page Checks (lib/apps/lint.ts):
 *
 *  - rules without a name, or named like an id ("click-users_grid");
 *  - pages without a real title, visible pages without an icon;
 *  - hidden pages nothing opens (no menu entry, button, tile, click target
 *    or rule navigates there);
 *  - buttons / rules that start a workflow with inputs it does not declare,
 *    or without a required input;
 *  - hidden page filters nothing sets (no default, no navigation or rule
 *    passes a value) — the widgets bound to them never narrow.
 *
 * Returned by apps_create / apps_update / apps_page_create /
 * apps_page_update / apps_apply_spec (lib/services/app-readability.ts) and
 * listed in the builder's Checks ("Across the app").
 */

import type { ReadabilityCheck } from '@/lib/workflow-readability'
import { isPlaceholderLabel } from './labels'
import { BUTTON_RULE_PREFIX, ROW_RULE_PREFIX } from './button-rules'

export type AppReadabilityCode = 'rule_unnamed' | 'rule_named_by_id' | 'page_missing_title' | 'page_missing_icon' | 'hidden_page_unreachable' | 'workflow_inputs_mismatch' | 'filter_never_set'

export interface AppReadabilityCheck extends ReadabilityCheck {
  code: AppReadabilityCode
  /** The page it is about (slug); absent for app-level rules. */
  page?: string
  widget?: string
  rule?: string
}

type Json = Record<string, unknown>
export interface ReadabilityPage {
  slug: string
  title: string
  icon?: string | null
  hidden?: boolean
  layout?: { widgets?: unknown[]; rules?: unknown[]; options?: { hidden?: boolean } | null } | null
  filters?: Array<{ id: string; label?: string; hidden?: boolean; default?: unknown }> | null
}
export interface ReadabilityApp {
  menu?: unknown[] | null
  rules?: unknown[] | null
  pages: ReadabilityPage[]
}
/** Workflows the app starts: their declared start inputs (user_variables). */
export type WorkflowInputs = Record<string, { name: string; variables: Array<{ name: string; required?: boolean; defaultValue?: unknown }> }>

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const quote = (s: string) => `“${s}”`

/** Every object inside a value (depth first), with the nearest widget id. */
function walk(value: unknown, visit: (o: Json, widget: string | undefined) => void, widget?: string) {
  if (Array.isArray(value)) { for (const v of value) walk(v, visit, widget); return }
  if (!isObj(value)) return
  const w = typeof value.id === 'string' && typeof value.type === 'string' && 'config' in value ? value.id : widget
  visit(value, w)
  for (const v of Object.values(value)) walk(v, visit, w)
}

/** A name that reads like an id: no spaces, joined with - or _ ("click-users_grid"). */
export function isIdLikeName(name: string, id?: string): boolean {
  const t = name.trim()
  return (!!id && t === id) || (!/\s/.test(t) && /[-_]/.test(t) && /^[A-Za-z0-9_-]+$/.test(t))
}

const generated = (id: string) => id.startsWith(BUTTON_RULE_PREFIX) || id.startsWith(ROW_RULE_PREFIX)

export function appReadabilityChecks(app: ReadabilityApp, workflows: WorkflowInputs = {}): AppReadabilityCheck[] {
  const out: AppReadabilityCheck[] = []
  const pages = Array.isArray(app.pages) ? app.pages : []
  const hiddenOf = (p: ReadabilityPage) => Boolean(p.hidden ?? p.layout?.options?.hidden)

  // Rules.
  const ruleChecks = (rules: unknown[] | null | undefined, page?: ReadabilityPage) => {
    for (const r of Array.isArray(rules) ? rules : []) {
      if (!isObj(r) || typeof r.id !== 'string' || generated(r.id)) continue
      const name = typeof r.name === 'string' ? r.name.trim() : ''
      const where = page ? `Page ${quote(page.title || page.slug)}` : 'App rules'
      const hint = page ? `apps_page_update { page_id: "${page.slug}", layout: { …, rules: [{ id: "${r.id}", name, … }] } }` : `apps_update { rules: [{ id: "${r.id}", name, … }] }`
      if (!name) out.push({ code: 'rule_unnamed', severity: 'warning', page: page?.slug, rule: r.id, message: `${where}: rule ${quote(r.id)} has no name — say what it does (“Open the claim when a row is clicked”).`, hint })
      else if (isIdLikeName(name, r.id)) out.push({ code: 'rule_named_by_id', severity: 'warning', page: page?.slug, rule: r.id, message: `${where}: rule ${quote(name)} is named like an id — use a sentence a builder can read (“Show the user’s tasks when a user is picked”).`, hint })
    }
  }
  ruleChecks(app.rules)
  for (const p of pages) ruleChecks(p.layout?.rules, p)

  // Titles and icons.
  const visible = pages.filter((p) => !hiddenOf(p))
  for (const p of pages) {
    const t = (p.title ?? '').trim()
    if (!t || isPlaceholderLabel(t) || /^(page|new page|untitled|untitled page)\s*\d*$/i.test(t) || isIdLikeName(t)) {
      out.push({ code: 'page_missing_title', severity: 'warning', page: p.slug, message: `Page ${quote(t || p.slug)} needs a real title — it is the menu label and the page heading.`, hint: `apps_page_update { page_id: "${p.slug}", title }` })
    }
  }
  if (visible.length > 1) {
    const noIcon = visible.filter((p) => !p.icon)
    {
      for (const p of noIcon) out.push({ code: 'page_missing_icon', severity: 'info', page: p.slug, message: `Page ${quote(p.title || p.slug)} has no icon — icons make the menu quicker to scan.`, hint: `apps_page_update { page_id: "${p.slug}", icon }` })
    }
  }

  // Where each page is opened from, which filters get a value, which workflows start with which inputs.
  const opened = new Map<string, Set<string>>() // page slug → pages (or "menu"/"app") that open it
  const filterSet = new Map<string, Set<string>>() // `${slug}:${filter}` → sources
  const starts: Array<{ page?: string; widget?: string; rule?: string; workflow: string; inputs: string[]; label: string }> = []
  const note = (map: Map<string, Set<string>>, key: string, from: string) => { if (!map.has(key)) map.set(key, new Set()); map.get(key)!.add(from) }
  const scan = (value: unknown, from: string, here?: string) => walk(value, (o, widget) => {
    const target = typeof o.page_slug === 'string' ? o.page_slug : (typeof o.page === 'string' && ('filter' in o || 'filters' in o || o.kind === 'page') ? o.page : null)
    if (target && typeof o.app !== 'string') {
      note(opened, target, from)
      if (isObj(o.filters)) for (const k of Object.keys(o.filters)) note(filterSet, `${target}:${k}`, from)
      if (typeof o.filter === 'string') note(filterSet, `${target}:${o.filter}`, from)
    }
    if ((o.type === 'set_filter' || o.kind === 'set_filter') && typeof o.filter === 'string' && here) note(filterSet, `${here}:${o.filter}`, from)
    if ((o.type === 'start_workflow' || o.kind === 'start_workflow') && typeof o.workflow_id === 'string') {
      starts.push({ page: here, widget, workflow: o.workflow_id, inputs: isObj(o.inputs) ? Object.keys(o.inputs) : [], label: typeof o.label === 'string' ? o.label : '' })
    }
  })
  scan(app.menu, 'menu')
  scan(app.rules, 'app')
  for (const p of pages) {
    scan(p.layout?.widgets, p.slug, p.slug)
    for (const r of Array.isArray(p.layout?.rules) ? p.layout!.rules! : []) {
      const before = starts.length
      scan(r, p.slug, p.slug)
      if (isObj(r) && typeof r.id === 'string') for (const s of starts.slice(before)) s.rule = r.id
    }
  }
  // Buttons carry their label beside the action.
  for (const p of pages) walk(p.layout?.widgets, (o) => {
    if (isObj(o.action) && (o.action as Json).kind === 'start_workflow' && typeof o.label === 'string') {
      const s = starts.find((x) => x.workflow === (o.action as Json).workflow_id && !x.label && x.page === p.slug)
      if (s) s.label = o.label
    }
  })

  for (const p of pages) {
    if (!hiddenOf(p)) continue
    const from = [...(opened.get(p.slug) ?? [])].filter((f) => f !== p.slug)
    if (!from.length) out.push({ code: 'hidden_page_unreachable', severity: 'warning', page: p.slug, message: `Hidden page ${quote(p.title || p.slug)} is not opened from anywhere — no menu entry, button, tile, click or rule goes there.`, hint: 'add an open_page button / click target / navigate rule on another page (apps_page_update), or show the page in the menu' })
  }
  for (const p of pages) {
    for (const f of Array.isArray(p.filters) ? p.filters : []) {
      if (!f?.hidden || (f.default !== undefined && f.default !== null && f.default !== '')) continue
      if (filterSet.get(`${p.slug}:${f.id}`)?.size) continue
      out.push({ code: 'filter_never_set', severity: 'warning', page: p.slug, message: `Page ${quote(p.title || p.slug)}: hidden filter ${quote(f.label || f.id)} is never set — nothing opens the page with it and it has no default, so the widgets bound to it never narrow.`, hint: `pass it when opening the page ({ kind: "open_page", page_slug: "${p.slug}", filters: { ${f.id}: "{{…}}" } } or a navigate rule's filters), or give it a default` })
    }
  }
  for (const s of starts) {
    const wf = workflows[s.workflow]
    if (!wf) continue
    const declared = new Set(wf.variables.map((v) => v.name))
    const sent = new Set(s.inputs.map((k) => k.split('.')[0]))
    const unknown = [...sent].filter((k) => !declared.has(k))
    const missing = wf.variables.filter((v) => v.required && (v.defaultValue === undefined || v.defaultValue === null || v.defaultValue === '') && !sent.has(v.name)).map((v) => v.name)
    if (!unknown.length && !missing.length) continue
    const who = s.rule ? `rule ${quote(s.rule)}` : s.label ? `button ${quote(s.label)}` : 'a button'
    const parts = [
      unknown.length ? `sends ${unknown.map(quote).join(', ')}, which ${quote(wf.name)} does not declare` : '',
      missing.length ? `leaves out the required ${missing.map(quote).join(', ')}` : '',
    ].filter(Boolean)
    out.push({ code: 'workflow_inputs_mismatch', severity: 'warning', page: s.page, widget: s.widget, rule: s.rule, message: `${s.page ? `Page ${quote(pages.find((p) => p.slug === s.page)?.title || s.page)}: ` : ''}${who} ${parts.join(' and ')} (its inputs: ${wf.variables.map((v) => v.name).join(', ') || 'none'}).`, hint: 'match the action\'s inputs to the workflow\'s user_variables (workflows_get_definition lists them)' })
  }
  return out.slice(0, 40)
}
