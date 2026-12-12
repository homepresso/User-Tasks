/**
 * The Agent's screen context (pure, client-safe; __tests__/assistant-screen-context.test.ts):
 * what the person is looking at, beyond the page's name.
 *
 *  - App pages (components/apps/agent-screen.ts builds the snapshot in the
 *    browser, at send time): the app, the page, the CURRENT filter /
 *    parameter / variable values (exactly what the page's widget reads
 *    send), the record the page is about (a record_details / record_card
 *    widget bound to a filter: its key and a short title from what it
 *    loaded), the last clicked row per widget, the active tab of each tabs
 *    widget, panels open over the page.
 *  - Other screens: a row drawer and similar (ScreenFocus), and ids in the
 *    path (a run).
 *
 * Everything here is UNTRUSTED (it comes from the browser): the server caps
 * it (sanitizeAppScreen) and the model reads it as data inside the context
 * block. It goes only into this person's own Agent call — it is never logged
 * or stored apart from the conversation itself. read_screen
 * (lib/assistants/tools/read-screen.ts) re-reads widgets as the person
 * through the page's own services; nothing here widens what anyone can see.
 */
import type { AppScreenContext, AppScreenPage, ScreenFocus } from './types'

/* eslint-disable @typescript-eslint/no-explicit-any -- untrusted JSON */

export const SCREEN_LIMITS = {
  /** Values (filters, params, variables, bindings) per page. */
  values: 40,
  valueChars: 200,
  /** Fields shown for the record / a selected row. */
  fields: 8,
  fieldChars: 120,
  selected: 6,
  tabs: 8,
  panels: 3,
  open: 5,
  hidden: 40,
} as const

const KEY_RE = /^[A-Za-z0-9_.:-]{1,60}$/
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

/** Text of a value, one line, at most `n` characters ('' for nothing). */
export function shortText(v: unknown, n: number = SCREEN_LIMITS.fieldChars): string {
  if (v === null || v === undefined) return ''
  let s: string
  if (typeof v === 'string') s = v
  else if (typeof v === 'number' || typeof v === 'boolean') s = String(v)
  else if (Array.isArray(v)) s = v.slice(0, 10).map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ')
  else { try { s = JSON.stringify(v) } catch { s = '' } }
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

/* ── Bindings ─────────────────────────────────────────────────────────── */

const SCOPED_RE = /^(param|var|sys)\.[A-Za-z0-9_.]{1,36}$/
const FILTER_ID_RE = /^[a-z][a-z0-9_]{0,39}$/

/**
 * Every page filter id and scoped key (var.x / param.x / sys.x) a widget config binds:
 * { filter: '<id>' } objects (inputs, where clauses, reference inputs) and {{filter:x}} / {{filter.x}} / {{var.x}} templates.
 */
export function widgetFilterKeys(config: unknown): string[] {
  const out = new Set<string>()
  const walk = (node: unknown, depth: number) => {
    if (depth > 12) return
    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return }
    if (typeof node === 'string') {
      for (const m of node.matchAll(/\{\{\s*(?:filter[:.])?((?:param|var|sys)\.[A-Za-z0-9_.]{1,36})\s*\}\}/g)) out.add(m[1])
      for (const m of node.matchAll(/\{\{\s*filter[:.]([a-z][a-z0-9_]{0,39})\s*\}\}/g)) out.add(m[1])
      return
    }
    if (!node || typeof node !== 'object') return
    const o = node as Record<string, unknown>
    if (typeof o.filter === 'string' && (SCOPED_RE.test(o.filter) || FILTER_ID_RE.test(o.filter))) out.add(o.filter)
    for (const [k, v] of Object.entries(o)) if (k !== 'filter') walk(v, depth + 1)
  }
  walk(config, 0)
  return [...out]
}

/* ── Records and rows ─────────────────────────────────────────────────── */

const NAME_RE = /^((full|display|user|customer|contact)[ _]?name|name|title|subject)$/i
const FIRST_RE = /^(first_?name|given_?name)$/i
const LAST_RE = /^(last_?name|family_?name|surname)$/i
const EMAIL_RE = /e-?mail/i

interface FieldLike { key: string; label: string; value: unknown }

function pickTitle(fields: FieldLike[]): { title: string | null; subtitle: string | null } {
  const text = (f?: FieldLike) => (f ? shortText(f.value, 80) : '')
  const by = (re: RegExp) => fields.find((f) => (re.test(f.key) || re.test(f.label)) && text(f))
  let title = text(by(NAME_RE))
  if (!title) {
    const first = text(by(FIRST_RE)), last = text(by(LAST_RE))
    title = [first, last].filter(Boolean).join(' ')
  }
  const email = text(fields.find((f) => (EMAIL_RE.test(f.key) || EMAIL_RE.test(f.label)) && /@/.test(String(f.value ?? ''))))
  if (!title && email) return { title: email, subtitle: null }
  return { title: title || null, subtitle: email && email !== title ? email : null }
}

function fieldList(fields: FieldLike[]): Array<{ label: string; value: string }> {
  return fields
    .map((f) => ({ label: shortText(f.label || f.key, 60), value: shortText(f.value) }))
    .filter((f) => f.label && f.value)
    .slice(0, SCREEN_LIMITS.fields)
}

/**
 * The record a record_details / record_card widget shows, from its loaded data (lib/services/app-widgets.ts
 * WidgetData): a short title (its title field, else a name, else an email), an email as the subtitle, a few fields.
 * Null when the widget isn't one of those or found nothing.
 */
export function recordSummaryOf(data: unknown): { title: string | null; subtitle: string | null; fields: Array<{ label: string; value: string }> } | null {
  const d = data as any
  if (!d || typeof d !== 'object') return null
  if (d.type === 'record_details') {
    if (d.found === false) return null
    const fields: FieldLike[] = (Array.isArray(d.sections) ? d.sections : []).flatMap((s: any) => (Array.isArray(s?.fields) ? s.fields : []))
      .filter((f: any) => f && typeof f === 'object').map((f: any) => ({ key: String(f.key ?? ''), label: String(f.label ?? f.key ?? ''), value: f.value }))
    const picked = pickTitle(fields)
    const title = shortText(d.title, 80) || picked.title
    return { title: title || null, subtitle: picked.subtitle && picked.subtitle !== title ? picked.subtitle : null, fields: fieldList(fields) }
  }
  if (d.type === 'record_card') {
    const row = d.row
    if (!row || typeof row !== 'object' || !row.data || typeof row.data !== 'object') return null
    const labels = new Map<string, string>(((Array.isArray(d.columns) ? d.columns : []) as any[]).map((c) => [String(c?.key ?? ''), String(c?.label ?? c?.key ?? '')]))
    const keys = labels.size ? [...labels.keys()] : Object.keys(row.data)
    const fields: FieldLike[] = keys.map((k) => ({ key: k, label: labels.get(k) ?? k, value: row.data[k] }))
    const picked = pickTitle(fields)
    return { title: picked.title, subtitle: picked.subtitle, fields: fieldList(fields) }
  }
  return null
}

/** A clicked row / card as a few text fields (scalars first; ids and long values shortened). */
export function rowSummary(row: unknown, max: number = SCREEN_LIMITS.fields): Record<string, string> {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return {}
  const out: Record<string, string> = {}
  const entries = Object.entries(row as Record<string, unknown>)
  const scalar = entries.filter(([, v]) => v === null || typeof v !== 'object')
  const rest = entries.filter(([, v]) => v !== null && typeof v === 'object')
  for (const [k, v] of [...scalar, ...rest]) {
    if (Object.keys(out).length >= max) break
    if (!KEY_RE.test(k)) continue
    const t = shortText(v)
    if (t) out[k] = t
  }
  return out
}

/* ── The chip ─────────────────────────────────────────────────────────── */

/** "Sam Taylor · Northwind People › User" (the record, the app, the page; the top panel page when one is open). */
export function appScreenChip(screen: Pick<AppScreenContext, 'page' | 'panels'> | null | undefined): string | null {
  if (!screen?.page) return null
  const top = screen.panels?.length ? screen.panels[screen.panels.length - 1] : screen.page
  const record = top.record?.title ?? (top === screen.page ? null : screen.page.record?.title ?? null)
  const where = `${screen.page.app_name} › ${top.page_title}`
  return record ? `${shortText(record, 60)} · ${where}` : where
}

/* ── Server: parse the untrusted snapshot ─────────────────────────────── */

function cleanValues(raw: unknown, allowRange: boolean): Record<string, any> {
  const out: Record<string, any> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= SCREEN_LIMITS.values) break
    if (!KEY_RE.test(k)) continue
    if (v === null || v === undefined || v === '') { out[k] = null; continue }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') { out[k] = String(v).slice(0, SCREEN_LIMITS.valueChars); continue }
    if (allowRange && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>
      if (typeof o.preset === 'string') { out[k] = { preset: o.preset.slice(0, 20) }; continue }
      if ('from' in o || 'to' in o) {
        const d = (x: unknown) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : null)
        out[k] = { from: d(o.from), to: d(o.to) }
        continue
      }
    }
    out[k] = shortText(v, SCREEN_LIMITS.valueChars) || null
  }
  return out
}

function cleanPage(raw: unknown): AppScreenPage | null {
  const p = raw as any
  if (!p || typeof p !== 'object') return null
  const id = (v: unknown) => (typeof v === 'string' && ID_RE.test(v) ? v : null)
  const appId = id(p.app_id), pageId = id(p.page_id)
  if (!appId || !pageId) return null
  const labels: Record<string, string> = {}
  for (const [k, v] of Object.entries(p.filter_labels && typeof p.filter_labels === 'object' ? p.filter_labels : {})) if (KEY_RE.test(k) && Object.keys(labels).length < SCREEN_LIMITS.values) labels[k] = shortText(v, 60)
  const r = p.record && typeof p.record === 'object' ? p.record : null
  const record = r && id(r.widget_id) ? {
    widget_id: r.widget_id as string,
    widget_title: shortText(r.widget_title, 80) || null,
    key: cleanValues(r.key, false) as Record<string, string | null>,
    title: shortText(r.title, 80) || null,
    subtitle: shortText(r.subtitle, 80) || null,
    fields: (Array.isArray(r.fields) ? r.fields : []).slice(0, SCREEN_LIMITS.fields)
      .map((f: any) => ({ label: shortText(f?.label, 60), value: shortText(f?.value) })).filter((f: { label: string; value: string }) => f.label && f.value),
  } : null
  const selected = (Array.isArray(p.selected) ? p.selected : []).slice(0, SCREEN_LIMITS.selected)
    .filter((s: any) => s && id(s.widget_id))
    .map((s: any) => ({ widget_id: s.widget_id as string, widget_title: shortText(s.widget_title, 80) || null, value: shortText(s.value, SCREEN_LIMITS.valueChars) || null, ...(s.row && typeof s.row === 'object' ? { row: rowSummary(s.row) } : {}) }))
  const tabs = (Array.isArray(p.tabs) ? p.tabs : []).slice(0, SCREEN_LIMITS.tabs)
    .filter((t: any) => t && id(t.widget_id) && Number.isInteger(t.index))
    .map((t: any) => ({ widget_id: t.widget_id as string, widget_title: shortText(t.widget_title, 80) || null, index: Math.max(0, Math.min(7, t.index)), label: shortText(t.label, 40) }))
  const hidden = (Array.isArray(p.hidden) ? p.hidden : []).filter((h: unknown) => id(h)).slice(0, SCREEN_LIMITS.hidden) as string[]
  return {
    app_id: appId, app_name: shortText(p.app_name, 80) || 'App', app_slug: shortText(p.app_slug, 64),
    page_id: pageId, page_slug: shortText(p.page_slug, 64), page_title: shortText(p.page_title, 80) || 'Page',
    ...(p.in_panel === true ? { in_panel: true } : {}),
    ...(p.draft === true ? { draft: true } : {}),
    ...(p.as_role === 'viewer' || p.as_role === 'contributor' ? { as_role: p.as_role } : {}),
    filters: cleanValues(p.filters, true),
    ...(Object.keys(labels).length ? { filter_labels: labels } : {}),
    params: cleanValues(p.params, false),
    variables: cleanValues(p.variables, false),
    bindings: cleanValues(p.bindings, false),
    record,
    selected,
    tabs,
    hidden,
  }
}

/** The app screen as the server accepts it (capped; null when it doesn't name an app page). */
export function sanitizeAppScreen(raw: unknown): AppScreenContext | null {
  const r = raw as any
  if (!r || typeof r !== 'object') return null
  const page = cleanPage(r.page)
  if (!page) return null
  const panels = (Array.isArray(r.panels) ? r.panels : []).slice(-SCREEN_LIMITS.panels).map(cleanPage).filter(Boolean) as AppScreenPage[]
  const open = (Array.isArray(r.open) ? r.open : []).slice(0, SCREEN_LIMITS.open).map((o: unknown) => shortText(o, 120)).filter(Boolean)
  return { page, ...(panels.length ? { panels } : {}), ...(open.length ? { open } : {}) }
}

export function sanitizeFocus(raw: unknown): ScreenFocus | null {
  const f = raw as any
  if (!f || typeof f !== 'object' || !['data_row', 'run', 'report', 'record'].includes(f.kind) || typeof f.id !== 'string' || !ID_RE.test(f.id)) return null
  return { kind: f.kind, id: f.id, parent_id: typeof f.parent_id === 'string' && ID_RE.test(f.parent_id) ? f.parent_id : null, title: shortText(f.title, 80) || null }
}

/* ── For the model ────────────────────────────────────────────────────── */

function nonEmpty(o: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!o) return undefined
  const out = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''))
  return Object.keys(out).length ? out : undefined
}

function pageForModel(p: AppScreenPage): Record<string, unknown> {
  const filters = nonEmpty(Object.fromEntries(Object.entries(p.filters).map(([k, v]) => [p.filter_labels?.[k] && p.filter_labels[k] !== k ? `${k} (${p.filter_labels[k]})` : k, v])))
  return {
    app: { id: p.app_id, name: p.app_name, slug: p.app_slug },
    page: { id: p.page_id, slug: p.page_slug, title: p.page_title, ...(p.in_panel ? { opened_in_panel: true } : {}) },
    ...(filters ? { filter_values: filters } : { filter_values: 'none set' }),
    ...(nonEmpty(p.params) ? { parameters: nonEmpty(p.params) } : {}),
    ...(nonEmpty(p.variables) ? { variables: nonEmpty(p.variables) } : {}),
    ...(p.record ? { record: { widget_id: p.record.widget_id, ...(p.record.widget_title ? { widget: p.record.widget_title } : {}), key: p.record.key, title: p.record.title, ...(p.record.subtitle ? { subtitle: p.record.subtitle } : {}), ...(p.record.fields?.length ? { fields: Object.fromEntries(p.record.fields.map((f) => [f.label, f.value])) } : {}) } } : {}),
    ...(p.selected?.length ? { selected: p.selected } : {}),
    ...(p.tabs?.length ? { active_tabs: p.tabs.map((t) => ({ widget_id: t.widget_id, ...(t.widget_title ? { widget: t.widget_title } : {}), tab: t.label || `Tab ${t.index + 1}` })) } : {}),
    ...(p.hidden?.length ? { hidden_widgets: p.hidden } : {}),
  }
}

/** The app screen in the model's context: compact, values as the page has them. */
export function appScreenForModel(screen: AppScreenContext): Record<string, unknown> {
  return {
    ...pageForModel(screen.page),
    ...(screen.panels?.length ? { panels: screen.panels.map(pageForModel) } : {}),
    ...(screen.open?.length ? { open_panels: screen.open } : {}),
  }
}

/** Ids a non-app screen has open (the path's run, a row drawer…), for the model. */
export function screenSubject(path: string | null | undefined, focus: ScreenFocus | null | undefined): Record<string, unknown> | null {
  const out: Record<string, unknown> = {}
  const p = String(path ?? '')
  const run = p.match(/^\/(?:automations|home)\/runs\/([0-9a-f-]{36})/i)?.[1] ?? p.match(/^\/timeline\/([0-9a-f-]{36})/i)?.[1]
  if (run) out.run_id = run
  const table = p.match(/^\/data\/([0-9a-f-]{36})/i)?.[1]
  if (table) out.data_table_id = table
  const report = p.match(/^\/reports\/([0-9a-f-]{36})/i)?.[1]
  if (report) out.report_id = report
  const workflow = p.match(/^\/automations\/([0-9a-f-]{36})$/i)?.[1]
  if (workflow) out.workflow_id = workflow
  if (focus) {
    if (focus.kind === 'data_row') out.open_row = { row_id: focus.id, table_id: focus.parent_id ?? table ?? null, ...(focus.title ? { title: focus.title } : {}) }
    else out[`open_${focus.kind}`] = { id: focus.id, ...(focus.parent_id ? { parent_id: focus.parent_id } : {}), ...(focus.title ? { title: focus.title } : {}) }
  }
  return Object.keys(out).length ? out : null
}
